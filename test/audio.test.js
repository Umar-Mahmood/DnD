import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import { sniffAudio } from '../server/modules/audio/sniff.js';
import {
  positionAt, musicHandoverAt, musicLoops, stepIndex, shuffleOrder, clockOffset, driftCorrection,
  formatDuration, effectiveGain, SYNTH_LOOPS, SYNTH_SFX, synthTrack,
} from '../public/js/modules/audio-logic.js';

const quiet = { log() {}, info() {}, warn() {}, error() {} };
let srv;
let dataDir;
const clients = [];

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-audio-'));
  srv = await startServer({ port: 0, host: '127.0.0.1', dataDir, log: quiet });
});

after(async () => {
  for (const c of clients) c.disconnect();
  await srv.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function client() {
  const socket = connect(srv.url, { transports: ['websocket'], forceNew: true, reconnection: false });
  clients.push(socket);
  socket.seen = [];
  socket.onAny((event, data) => socket.seen.push({ event, data }));
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', reject);
  });
}

const request = (socket, event, data = {}) => socket.timeout(3000).emitWithAck(event, data);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const leaked = (socket, marker) => JSON.stringify(socket.seen).includes(marker);
const lastOf = (socket, event) => [...socket.seen].reverse().find((e) => e.event === event)?.data;

function nextEvent(socket, event, predicate = () => true, ms = 3000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`Timed out waiting for ${event}`));
    }, ms);
    function handler(data) {
      if (!predicate(data)) return;
      clearTimeout(timer);
      socket.off(event, handler);
      resolve(data);
    }
    socket.on(event, handler);
  });
}

// ---------------------------------------------------------------- samples

const MP3_FRAME = Buffer.from([0xff, 0xfb, 0x90, 0x64]);
const mp3 = (n = 400) => Buffer.concat([
  Buffer.from('ID3'), Buffer.from([3, 0, 0, 0, 0, 0, 10]), Buffer.alloc(10, 0x41), MP3_FRAME, Buffer.alloc(n),
]);
const rawMp3 = () => Buffer.concat([MP3_FRAME, Buffer.alloc(300)]);
const ogg = () => Buffer.concat([Buffer.from('OggS'), Buffer.from([0, 2]), Buffer.alloc(120)]);
function wav() {
  const b = Buffer.alloc(200);
  b.write('RIFF', 0, 'latin1');
  b.writeUInt32LE(192, 4);
  b.write('WAVEfmt ', 8, 'latin1');
  return b;
}
function m4a() {
  const b = Buffer.alloc(200);
  b.writeUInt32BE(32, 0);
  b.write('ftypM4A ', 4, 'latin1');
  return b;
}
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

async function upload(code, key, { bytes = mp3(), name = 'Track', category = 'music', duration } = {}) {
  const form = new FormData();
  form.append('name', name);
  form.append('category', category);
  if (duration !== undefined) form.append('duration', String(duration));
  form.append('file', new Blob([bytes], { type: 'audio/mpeg' }), 'x.mp3');
  const res = await fetch(`${srv.url}/api/rooms/${code}/audio`, { method: 'POST', headers: key ? { 'X-Player-Key': key } : {}, body: form });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function getFile(url, headers = {}) {
  const res = await fetch(srv.url + url, { headers });
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, buf, type: res.headers.get('content-type'), range: res.headers.get('content-range') };
}

async function uploadScene(code, key, name) {
  const form = new FormData();
  form.append('name', name);
  form.append('activate', 'false');
  form.append('file', new Blob([PNG], { type: 'image/png' }), 'map.png');
  const res = await fetch(`${srv.url}/api/rooms/${code}/maps`, { method: 'POST', headers: { 'X-Player-Key': key }, body: form });
  assert.equal(res.status, 201);
  return (await res.json()).map;
}

/** A room with a GM and two players, all synced. */
async function table() {
  const res = await fetch(`${srv.url}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomName: 'Bard Hall', playerName: 'DM' }),
  });
  const { room, key: gmKey } = await res.json();
  const gm = await client();
  await request(gm, 'room:join', { code: room.code, name: 'DM', key: gmKey });
  await request(gm, 'room:sync');
  const p1 = await client();
  const j1 = await request(p1, 'room:join', { code: room.code, name: 'Alice' });
  await request(p1, 'room:sync');
  const p2 = await client();
  const j2 = await request(p2, 'room:join', { code: room.code, name: 'Bram' });
  await request(p2, 'room:sync');
  await sleep(30);
  return { code: room.code, gm, gmKey, p1, p1Id: j1.me.id, p1Key: j1.key, p2, p2Id: j2.me.id };
}

// ------------------------------------------------------------------ pure

test('audio module loads', async () => {
  const health = await (await fetch(`${srv.url}/api/health`)).json();
  assert.ok(health.modules.includes('audio'));
  assert.deepEqual(health.failed, []);
});

test('sniffAudio accepts MP3/Ogg/WAV/M4A by magic bytes and rejects everything else', () => {
  assert.equal(sniffAudio(mp3())?.ext, 'mp3');
  assert.equal(sniffAudio(rawMp3())?.ext, 'mp3');
  assert.equal(sniffAudio(ogg())?.ext, 'ogg');
  assert.equal(sniffAudio(wav())?.ext, 'wav');
  assert.equal(sniffAudio(m4a())?.mime, 'audio/mp4');
  assert.equal(sniffAudio(PNG), null);
  const webp = Buffer.alloc(64);
  webp.write('RIFF', 0, 'latin1');
  webp.write('WEBPVP8 ', 8, 'latin1');
  assert.equal(sniffAudio(webp), null, 'RIFF but not WAVE');
  assert.equal(sniffAudio(Buffer.from('<html><script>alert(1)</script></html>')), null);
  assert.equal(sniffAudio(Buffer.concat([Buffer.from('ID3'), Buffer.from([3, 0, 0, 0, 0, 0, 10]), Buffer.alloc(10), Buffer.from('<html>evil</html>')])), null, 'ID3 tag followed by no MPEG frame');
  const video = Buffer.alloc(64);
  video.writeUInt32BE(32, 0);
  video.write('ftypqt  ', 4, 'latin1');
  assert.equal(sniffAudio(video), null, 'QuickTime brand is not audio');
  assert.equal(sniffAudio(Buffer.alloc(4)), null);
  assert.equal(sniffAudio('OggS'), null);
});

test('timeline maths: position, hand-over, stepping, shuffle, clock and drift', () => {
  const item = { startedAt: 10_000, pausedAt: null };
  assert.equal(positionAt(item, 15_000), 5);
  assert.equal(positionAt(item, 15_000, { duration: 3, loop: true }), 2);
  assert.equal(positionAt(item, 15_000, { duration: 3 }), 3);
  assert.equal(positionAt({ startedAt: 0, pausedAt: 42 }, 99_999), 42);
  assert.equal(positionAt(item, 5_000), 0, 'never negative');

  const deck = { repeat: 'all', crossfade: 2, shuffle: false };
  const music = { startedAt: 1000, pausedAt: null, playlistId: 'pl' };
  assert.equal(musicHandoverAt(music, deck, 60), 1000 + 58_000, 'hands over a crossfade early');
  assert.equal(musicHandoverAt(music, deck, 3), 1000 + 3000, 'short tracks are not cut');
  assert.equal(musicHandoverAt({ ...music, pausedAt: 4 }, deck, 60), null);
  assert.equal(musicHandoverAt(music, deck, 0), null, 'unknown length');
  assert.equal(musicHandoverAt(music, { ...deck, repeat: 'one' }, 60), null, 'looping');
  assert.equal(musicLoops({ playlistId: null }, deck), true, 'a lone track on repeat loops');

  assert.equal(stepIndex(2, 3, 1, { repeat: 'off' }), -1);
  assert.equal(stepIndex(2, 3, 1, { repeat: 'all' }), 0);
  assert.equal(stepIndex(2, 3, 1, { repeat: 'off', manual: true }), 0);
  assert.equal(stepIndex(0, 3, -1, { repeat: 'all' }), 2);
  assert.equal(stepIndex(0, 0, 1), -1);

  const ord = shuffleOrder(10, Math.random, 7);
  assert.equal(ord[0], 7);
  assert.deepEqual([...ord].sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);

  // The lowest-latency sample wins: server = client + 500.
  assert.equal(clockOffset([{ t0: 0, t1: 400, server: 900 }, { t0: 1000, t1: 1020, server: 1510 }]), 500);
  assert.equal(clockOffset([]), 0);

  assert.deepEqual(driftCorrection(10, 12), { seek: 12, rate: 1 });
  assert.equal(driftCorrection(10, 10.02).rate, 1);
  assert.ok(driftCorrection(10, 10.3).rate > 1, 'behind: speed up a little');
  assert.ok(driftCorrection(10, 9.7).rate < 1, 'ahead: slow down a little');
  assert.equal(driftCorrection(59.9, 0.1, { period: 60 }).seek, null, 'loop wrap is not a big drift');

  assert.equal(formatDuration(187), '3:07');
  assert.equal(formatDuration(3729), '1:02:09');
  assert.equal(effectiveGain({ master: 0.5, music: 0.5, muted: false }, 'music', 0.8), 0.2);
  assert.equal(effectiveGain({ master: 1, music: 1, muted: true }, 'music'), 0);
  assert.ok(SYNTH_LOOPS.length >= 4 && SYNTH_SFX.length >= 4);
  assert.equal(synthTrack('synth:rain').synth, 'rain');
});

// ----------------------------------------------------------------- upload

test('uploads are GM-only, sniffed, size limited, and stored outside /uploads', async () => {
  const t = await table();
  assert.equal((await upload(t.code, t.p1Key)).status, 403, 'players cannot upload');
  assert.equal((await upload(t.code, null)).status, 401);
  const bad = await upload(t.code, t.gmKey, { bytes: PNG });
  assert.equal(bad.status, 415);
  assert.match(bad.body.error, /MP3, Ogg, WAV and M4A/);
  const huge = await upload(t.code, t.gmKey, { bytes: Buffer.concat([mp3(), Buffer.alloc(31 * 1024 * 1024)]) });
  assert.equal(huge.status, 413);

  for (const [bytes, ext] of [[mp3(), 'mp3'], [ogg(), 'ogg'], [wav(), 'wav'], [m4a(), 'm4a']]) {
    const up = await upload(t.code, t.gmKey, { bytes, name: `Song ${ext}`, category: 'ambience', duration: 12.5 });
    assert.equal(up.status, 201, JSON.stringify(up.body));
    assert.equal(up.body.track.category, 'ambience');
    assert.equal(up.body.track.duration, 12.5);
    assert.equal(up.body.track.revealed, false);
    const files = fs.readdirSync(path.join(dataDir, 'audio'));
    assert.ok(files.some((f) => f.endsWith(`.${ext}`)));
  }
  const odd = await upload(t.code, t.gmKey, { name: '', category: 'nonsense', duration: 'x' });
  assert.equal(odd.status, 201);
  assert.equal(odd.body.track.category, 'music', 'unknown category falls back');
  assert.equal(odd.body.track.duration, 0);
  assert.ok(odd.body.track.name.length > 0);
  assert.equal(fs.readdirSync(path.join(dataDir, 'uploads')).filter((f) => /\.(mp3|ogg|wav|m4a)$/.test(f)).length, 0, 'nothing in public uploads');
});

test('a prepped track never reaches players; once played they can stream it', async () => {
  const t = await table();
  const libP = nextEvent(t.gm, 'audio:library', (l) => l.tracks.length === 1);
  const up = await upload(t.code, t.gmKey, { name: 'SECRET_DRAGON_THEME', duration: 90 });
  const track = up.body.track;
  const lib = await libP;
  assert.equal(lib.tracks[0].name, 'SECRET_DRAGON_THEME');
  await request(t.gm, 'audio:playlist:create', { name: 'SECRET_BOSS_LIST', trackIds: [track.id] });
  await request(t.gm, 'audio:track:update', { id: track.id, name: 'SECRET_DRAGON_THEME 2' });
  await sleep(60);
  for (const p of [t.p1, t.p2]) {
    assert.equal(leaked(p, 'SECRET_'), false, 'no names');
    assert.equal(leaked(p, track.id), false, 'not even the id');
    assert.equal(p.seen.some((e) => e.event === 'audio:library'), false, 'players never get the library');
  }

  // The GM token streams it (preview); the member token gets the same 404 as a missing track.
  const gmFile = await getFile(track.url);
  assert.equal(gmFile.status, 200);
  assert.equal(gmFile.type, 'audio/mpeg');
  const memberUrl = (await nextEventAfter(t.p1, 'audio:state', () => request(t.gm, 'audio:layer:add', { trackId: 'synth:rain' }))).mix.layers[0].track;
  assert.equal(memberUrl.kind, 'synth');
  const s = await request(t.p1, 'audio:get');
  assert.equal(s.ok, true);
  assert.equal(s.state.music, null);
  const tokenOf = (url) => new URL(url, srv.url).searchParams.get('t');
  const gmTok = tokenOf(track.url);

  // Play it: now it is revealed and the player's state carries a member-token URL.
  const stateP = nextEvent(t.p1, 'audio:state', (st) => st.music);
  assert.equal((await request(t.gm, 'audio:music:play', { trackId: track.id })).ok, true);
  const st = await stateP;
  assert.equal(st.music.track.name, 'SECRET_DRAGON_THEME 2');
  assert.equal(st.music.pausedAt, null);
  const memTok = tokenOf(st.music.track.url);
  assert.notEqual(memTok, gmTok, 'players never see the GM token');
  assert.equal(leaked(t.p1, gmTok), false);
  assert.equal(leaked(t.p1, 'SECRET_BOSS_LIST'), false, 'playlist names stay with the GM');
  const ok = await getFile(st.music.track.url, { Range: 'bytes=0-3' });
  assert.equal(ok.status, 206, 'range requests work (seeking)');
  assert.equal(ok.range, `bytes 0-3/${mp3().length}`);

  // A second, unplayed upload stays closed to the member token.
  const up2 = await upload(t.code, t.gmKey, { name: 'Unplayed' });
  const id2 = up2.body.track.id;
  assert.equal((await getFile(`/api/rooms/${t.code}/audio/${id2}/file?t=${memTok}`)).status, 404);
  assert.equal((await getFile(`/api/rooms/${t.code}/audio/${id2}/file?t=nope`)).status, 404);
  assert.equal((await getFile(`/api/rooms/${t.code}/audio/${id2}/file`)).status, 404);
  assert.equal((await getFile(`/api/rooms/${t.code}/audio/..%2F..%2Fdnd.db/file?t=${gmTok}`)).status, 404);
});

async function nextEventAfter(socket, event, action) {
  const p = nextEvent(socket, event);
  await action();
  return p;
}

// ------------------------------------------------------------------ music

test('late joiners get the playing position; pause, resume and seek stay in sync', async () => {
  const t = await table();
  const track = (await upload(t.code, t.gmKey, { name: 'Long road', duration: 300 })).body.track;
  await request(t.gm, 'audio:music:play', { trackId: track.id });
  await sleep(400);

  const late = await client();
  await request(late, 'room:join', { code: t.code, name: 'Late Larry' });
  const stP = nextEvent(late, 'audio:state');
  await request(late, 'room:sync');
  const st = await stP;
  const pos = positionAt(st.music, st.now, { duration: 300 });
  assert.ok(pos >= 0.35 && pos < 2, `late joiner starts mid-track (pos ${pos})`);

  const paused = nextEvent(late, 'audio:state', (s) => s.music?.pausedAt != null);
  await request(t.gm, 'audio:music:control', { action: 'pause' });
  const p = await paused;
  assert.ok(p.music.pausedAt >= 0.35);
  const seeked = nextEvent(late, 'audio:state', (s) => s.music?.pausedAt === 120);
  await request(t.gm, 'audio:music:control', { action: 'seek', position: 120 });
  await seeked;
  const resumed = nextEvent(late, 'audio:state', (s) => s.music?.pausedAt === null);
  await request(t.gm, 'audio:music:control', { action: 'resume' });
  const r = await resumed;
  assert.ok(Math.abs(positionAt(r.music, r.now, { duration: 300 }) - 120) < 0.5, 'resumes where it was');

  assert.equal((await request(t.gm, 'audio:music:control', { action: 'seek', position: 9999 })).ok, true, 'seek is clamped');
  assert.equal((await request(t.gm, 'audio:music:control', { action: 'dance' })).ok, false);
  assert.equal((await request(t.p1, 'audio:music:control', { action: 'pause' })).ok, false, 'players cannot control');
  assert.equal((await request(t.p1, 'audio:music:play', { trackId: track.id })).ok, false);
  assert.equal((await request(t.gm, 'audio:music:play', { trackId: 'a_doesnotexist1' })).ok, false);
  assert.equal((await request(t.gm, 'audio:deck', { repeat: 'forever' })).ok, false);
  await request(t.gm, 'audio:music:control', { action: 'stop' });
  const time = await request(t.p1, 'audio:time');
  assert.ok(Math.abs(time.now - Date.now()) < 1000);
});

test('the server advances playlists on its own (repeat off stops at the end, repeat all wraps)', async () => {
  const t = await table();
  const a = (await upload(t.code, t.gmKey, { name: 'First', duration: 0.3 })).body.track;
  const b = (await upload(t.code, t.gmKey, { name: 'Second', duration: 0.3 })).body.track;
  const pl = (await request(t.gm, 'audio:playlist:create', { name: 'Short', trackIds: [a.id, b.id] })).playlist;
  await request(t.gm, 'audio:deck', { crossfade: 0, repeat: 'off', shuffle: false });

  const second = nextEvent(t.p1, 'audio:state', (s) => s.music?.trackId === b.id);
  await request(t.gm, 'audio:music:play', { playlistId: pl.id });
  const s2 = await second;
  assert.equal(s2.music.track.name, 'Second');
  await nextEvent(t.p1, 'audio:state', (s) => s.music === null, 3000);

  await request(t.gm, 'audio:deck', { repeat: 'all' });
  await request(t.gm, 'audio:music:play', { playlistId: pl.id, index: 1 });
  const wrapped = await nextEvent(t.p1, 'audio:state', (s) => s.music?.trackId === a.id, 3000);
  assert.ok(wrapped.music.seq > 1);
  await request(t.gm, 'audio:music:control', { action: 'stop' });

  // Manual next/prev and editing the playlist while it plays.
  await request(t.gm, 'audio:track:update', { id: a.id, duration: 200 });
  await request(t.gm, 'audio:track:update', { id: b.id, duration: 200 });
  await request(t.gm, 'audio:music:play', { playlistId: pl.id });
  await request(t.gm, 'audio:music:control', { action: 'next' });
  assert.equal((await request(t.p1, 'audio:get')).state.music.trackId, b.id);
  await request(t.gm, 'audio:playlist:update', { id: pl.id, trackIds: [b.id, a.id] });
  const lib = await nextEventAfter(t.gm, 'audio:library', () => request(t.gm, 'audio:music:control', { action: 'next' }));
  assert.equal(lib.music.index, 1);
  assert.equal((await request(t.p1, 'audio:get')).state.music.trackId, a.id);
  await request(t.gm, 'audio:music:control', { action: 'prev' });
  assert.equal((await request(t.p1, 'audio:get')).state.music.trackId, b.id);
  assert.equal((await request(t.gm, 'audio:playlist:update', { id: pl.id, trackIds: ['a_missingtrack1'] })).ok, false);

  // The "ended" fallback only counts for the current sequence number.
  const seq = (await request(t.p1, 'audio:get')).state.music.seq;
  assert.equal((await request(t.gm, 'audio:music:ended', { seq: seq - 1 })).ignored, true);
  await request(t.gm, 'audio:playlist:remove', { id: pl.id });
  assert.equal((await request(t.p1, 'audio:get')).state.music.trackId, b.id, 'keeps playing as a lone track');
});

test('shuffle plays every track of the playlist once per lap', async () => {
  const t = await table();
  const ids = [];
  for (let i = 0; i < 5; i++) ids.push((await upload(t.code, t.gmKey, { name: `S${i}`, duration: 100 })).body.track.id);
  const pl = (await request(t.gm, 'audio:playlist:create', { name: 'Mix', trackIds: ids })).playlist;
  await request(t.gm, 'audio:deck', { shuffle: true, repeat: 'all' });
  await request(t.gm, 'audio:music:play', { playlistId: pl.id });
  const heard = [];
  for (let i = 0; i < 5; i++) {
    heard.push((await request(t.p1, 'audio:get')).state.music.trackId);
    await request(t.gm, 'audio:music:control', { action: 'next' });
  }
  assert.deepEqual([...heard].sort(), [...ids].sort());
});

// --------------------------------------------------------------- ambience

test('ambience layers: synth and uploads, volumes, pause, limits', async () => {
  const t = await table();
  const up = (await upload(t.code, t.gmKey, { name: 'Brook', category: 'ambience', duration: 30 })).body.track;
  const added = nextEvent(t.p1, 'audio:state', (s) => s.mix.layers.length === 2);
  const l1 = (await request(t.gm, 'audio:layer:add', { trackId: 'synth:fire', volume: 0.5 })).layer;
  const l2 = (await request(t.gm, 'audio:layer:add', { trackId: up.id })).layer;
  const st = await added;
  assert.deepEqual(st.mix.layers.map((l) => l.track.name), ['Crackling fire', 'Brook']);
  assert.equal(st.mix.scene, null);
  assert.equal(st.mix.layers[0].volume, 0.5);
  assert.ok(st.mix.layers[1].track.url, 'uploaded layer is streamable');
  assert.equal((await getFile(st.mix.layers[1].track.url)).status, 200, 'adding a layer reveals the track');

  const vol = nextEvent(t.p2, 'audio:state', (s) => s.mix.layers[0]?.volume === 0.2);
  await request(t.gm, 'audio:layer:update', { id: l1.id, volume: 0.2 });
  await vol;
  await request(t.gm, 'audio:layer:update', { id: l2.id, paused: true });
  const paused = (await request(t.p2, 'audio:get')).state.mix.layers[1];
  assert.equal(paused.paused, true);
  assert.equal(typeof paused.pausedAt, 'number');
  await request(t.gm, 'audio:layer:update', { id: l2.id, volume: 7 });
  assert.equal((await request(t.p2, 'audio:get')).state.mix.layers[1].volume, 1, 'volume clamped');

  assert.equal((await request(t.p1, 'audio:layer:add', { trackId: 'synth:rain' })).ok, false, 'players cannot add layers');
  assert.equal((await request(t.gm, 'audio:layer:add', { trackId: 'synth:nope' })).ok, false);
  assert.equal((await request(t.gm, 'audio:layer:add', { trackId: { $gt: '' } })).ok, false);
  for (let i = 0; i < 6; i++) assert.equal((await request(t.gm, 'audio:layer:add', { trackId: 'synth:rain' })).ok, true);
  const over = await request(t.gm, 'audio:layer:add', { trackId: 'synth:rain' });
  assert.equal(over.ok, false);
  assert.match(over.error, /At most 8/);

  await request(t.gm, 'audio:layer:remove', { id: l1.id });
  assert.equal((await request(t.p1, 'audio:get')).state.mix.layers.length, 7);
  await request(t.gm, 'audio:mix:clear');
  assert.equal((await request(t.p1, 'audio:get')).state.mix.layers.length, 0);
});

test('scene ambience follows players to their scene and is cleaned up with it', async () => {
  const t = await table();
  const a = await uploadScene(t.code, t.gmKey, 'Tavern');
  const b = await uploadScene(t.code, t.gmKey, 'Crypt');
  await request(t.gm, 'scene:move', { id: a.id });
  await request(t.gm, 'audio:layer:add', { trackId: 'synth:tavern' });

  // The GM previews the crypt, gives it its own ambience and edits it.
  await request(t.gm, 'scene:view', { id: b.id });
  assert.equal((await request(t.gm, 'audio:mix:scene', { mapId: b.id, enabled: true, copy: false })).ok, true);
  const gmView = (await request(t.gm, 'audio:get')).state;
  assert.equal(gmView.mix.scene, b.id);
  assert.equal(gmView.mix.layers.length, 0);
  await request(t.gm, 'audio:layer:add', { trackId: 'synth:dungeon' });

  // Players in the tavern still hear the table mix.
  const p1 = (await request(t.p1, 'audio:get')).state;
  assert.equal(p1.mix.scene, null);
  assert.deepEqual(p1.mix.layers.map((l) => l.track.synth), ['tavern']);

  // Move only Alice to the crypt: her ambience switches, Bram's does not.
  const switched = nextEvent(t.p1, 'audio:state', (s) => s.mix.scene === b.id);
  await request(t.gm, 'scene:move', { id: b.id, playerIds: [t.p1Id] });
  const s1 = await switched;
  assert.deepEqual(s1.mix.layers.map((l) => l.track.synth), ['dungeon']);
  assert.deepEqual((await request(t.p2, 'audio:get')).state.mix.layers.map((l) => l.track.synth), ['tavern']);

  // Duplicating the crypt copies its ambience; deleting it drops it and Alice falls back.
  await request(t.gm, 'scene:duplicate', { id: b.id, name: 'Crypt II' });
  await sleep(50);
  const lib = lastOf(t.gm, 'audio:library');
  assert.equal(Object.keys(lib.mixes).length, 2);
  assert.equal((await request(t.gm, 'audio:mix:scene', { mapId: 'nope', enabled: true })).ok, false);
  assert.equal((await request(t.p1, 'audio:mix:scene', { mapId: a.id, enabled: true })).ok, false);
  await request(t.gm, 'map:remove', { id: b.id });
  await sleep(80);
  const after = (await request(t.p1, 'audio:get')).state;
  assert.equal(after.mix.scene, null);
  assert.deepEqual(after.mix.layers.map((l) => l.track.synth), ['tavern']);
  assert.equal(Object.keys(lastOf(t.gm, 'audio:library').mixes).length, 1);
});

// -------------------------------------------------------------------- sfx

test('effects play once for everyone; deleting a track purges it everywhere', async () => {
  const t = await table();
  const sfxP = Promise.all([t.p1, t.p2, t.gm].map((s) => nextEvent(s, 'audio:sfx')));
  assert.equal((await request(t.gm, 'audio:sfx', { trackId: 'synth:thunder', volume: 0.6 })).ok, true);
  const got = await sfxP;
  for (const e of got) {
    assert.equal(e.track.synth, 'thunder');
    assert.equal(e.volume, 0.6);
    assert.ok(Math.abs(e.at - Date.now()) < 2000);
  }
  assert.equal((await request(t.p1, 'audio:sfx', { trackId: 'synth:thunder' })).ok, false);

  const up = (await upload(t.code, t.gmKey, { name: 'Roar', category: 'sfx', duration: 2 })).body.track;
  const fileSfx = nextEvent(t.p1, 'audio:sfx');
  await request(t.gm, 'audio:sfx', { trackId: up.id });
  const e = await fileSfx;
  assert.equal((await getFile(e.track.url)).status, 200);

  const pl = (await request(t.gm, 'audio:playlist:create', { name: 'P', trackIds: [up.id, 'synth:rain'] })).playlist;
  await request(t.gm, 'audio:layer:add', { trackId: up.id });
  await request(t.gm, 'audio:music:play', { trackId: up.id });
  const filesBefore = fs.readdirSync(path.join(dataDir, 'audio')).length;
  assert.equal((await request(t.gm, 'audio:track:remove', { id: up.id })).ok, true);
  await sleep(80);
  const lib = lastOf(t.gm, 'audio:library');
  assert.equal(lib.tracks.some((x) => x.id === up.id), false);
  assert.deepEqual(lib.playlists.find((p) => p.id === pl.id).trackIds, ['synth:rain']);
  const st = (await request(t.p1, 'audio:get')).state;
  assert.equal(st.music, null);
  assert.equal(st.mix.layers.length, 0);
  assert.equal(fs.readdirSync(path.join(dataDir, 'audio')).length, filesBefore - 1, 'file deleted');
  assert.equal((await getFile(e.track.url)).status, 404);
  assert.equal((await request(t.gm, 'audio:track:remove', { id: 'synth:rain' })).ok, false, 'built-ins stay');
});

test('audio state survives a server restart and the playlist catches up', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-audio-restart-'));
  let s1 = await startServer({ port: 0, host: '127.0.0.1', dataDir: dir, log: quiet });
  try {
    const res = await fetch(`${s1.url}/api/rooms`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ roomName: 'R', playerName: 'DM' }) });
    const { room, key } = await res.json();
    const gm = connect(s1.url, { transports: ['websocket'], forceNew: true, reconnection: false });
    await new Promise((r) => gm.once('connect', r));
    await request(gm, 'room:join', { code: room.code, name: 'DM', key });
    await request(gm, 'room:sync');
    const up = async (name, duration) => {
      const form = new FormData();
      form.append('name', name);
      form.append('duration', String(duration));
      form.append('file', new Blob([mp3()]), 'a.mp3');
      return (await (await fetch(`${s1.url}/api/rooms/${room.code}/audio`, { method: 'POST', headers: { 'X-Player-Key': key }, body: form })).json()).track;
    };
    const a = await up('A', 0.4);
    const b = await up('B', 500);
    const pl = (await request(gm, 'audio:playlist:create', { name: 'L', trackIds: [a.id, b.id] })).playlist;
    await request(gm, 'audio:deck', { crossfade: 0, repeat: 'off' });
    await request(gm, 'audio:layer:add', { trackId: 'synth:wind', volume: 0.3 });
    await request(gm, 'audio:music:play', { playlistId: pl.id });
    gm.disconnect();
    await sleep(20);
    await s1.close();
    await sleep(500); // track A ends while the server is down

    s1 = await startServer({ port: 0, host: '127.0.0.1', dataDir: dir, log: quiet });
    const gm2 = connect(s1.url, { transports: ['websocket'], forceNew: true, reconnection: false });
    await new Promise((r) => gm2.once('connect', r));
    await request(gm2, 'room:join', { code: room.code, name: 'DM', key });
    const stP = new Promise((r) => gm2.once('audio:state', r));
    await request(gm2, 'room:sync');
    const st = await stP;
    assert.equal(st.music.trackId, b.id, 'caught up to the second track');
    assert.equal(st.mix.layers[0].volume, 0.3);
    gm2.disconnect();
  } finally {
    await s1.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
