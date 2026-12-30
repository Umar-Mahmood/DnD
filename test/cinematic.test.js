// F-055 Cinematic mode: script validation, timeline/sync maths, GM-only
// control, no spoilers before play, audience targeting, skip + watcher status,
// late joiners, auto-end, persistence and backup.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import {
  cleanScript, timeline, frameAt, runtime, scaleFor, watchers, easeInOut, LIMITS, PRE_ROLL, POST_ROLL, TYPE_RATE, PUSH_IN,
} from '../public/js/modules/cinematic-logic.js';

const quiet = { log() {}, info() {}, warn() {}, error() {} };
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
let srv;
let dataDir;
const clients = [];

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-cine-'));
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
async function ok(socket, event, data) {
  const res = await request(socket, event, data);
  assert.equal(res.ok, true, `${event}: ${res.error}`);
  return res;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lastOf = (socket, event) => [...socket.seen].reverse().find((e) => e.event === event)?.data;
const got = (socket, event) => socket.seen.filter((e) => e.event === event).map((e) => e.data);

async function uploadImage(code, key, url = `/api/rooms/${code}/cinematic/image`) {
  const form = new FormData();
  form.append('file', new Blob([PNG], { type: 'image/png' }), 'art.png');
  const res = await fetch(`${srv.url}${url}`, { method: 'POST', headers: { 'X-Player-Key': key }, body: form });
  return { status: res.status, body: await res.json() };
}

async function table() {
  const res = await fetch(`${srv.url}/api/rooms`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ roomName: 'Saltmarsh', playerName: 'DM' }) });
  const { room, key: gmKey } = await res.json();
  const gm = await client();
  await ok(gm, 'room:join', { code: room.code, name: 'DM', key: gmKey });
  await ok(gm, 'room:sync');
  const form = new FormData();
  form.append('name', 'Harbour');
  form.append('activate', 'true');
  form.append('file', new Blob([PNG], { type: 'image/png' }), 'map.png');
  const map = (await (await fetch(`${srv.url}/api/rooms/${room.code}/maps`, { method: 'POST', headers: { 'X-Player-Key': gmKey }, body: form })).json()).map;
  const p1 = await client();
  const j1 = await ok(p1, 'room:join', { code: room.code, name: 'Alice' });
  await ok(p1, 'room:sync');
  const p2 = await client();
  const j2 = await ok(p2, 'room:join', { code: room.code, name: 'Bram' });
  await ok(p2, 'room:sync');
  await sleep(30);
  return { code: room.code, gm, gmKey, map, p1, p1Id: j1.me.id, p1Key: j1.key, p2, p2Id: j2.me.id };
}

const SCRIPT = (mapId, extra = {}) => ({
  name: 'Chapter II',
  mapId,
  fadeIn: 1,
  fadeOut: 1,
  shots: [
    { x: 100, y: 100, w: 800, hold: 3, title: 'Chapter II', subtitle: 'The Drowned Crypt SECRET-TITLE', narration: 'The tide recedes.' },
    { x: 500, y: 300, w: 400, travel: 2, hold: 2, transition: 'pan' },
    { x: 0, y: 0, w: 1000, travel: 1, hold: 1, transition: 'fade' },
  ],
  ...extra,
});

// ------------------------------------------------------------------- pure

test('cinematic module loads', async () => {
  const health = await (await fetch(`${srv.url}/api/health`)).json();
  assert.ok(health.modules.includes('cinematic'));
  assert.deepEqual(health.failed, []);
});

test('cleanScript validates and clamps', () => {
  const s = cleanScript(SCRIPT('m_abc', { fadeIn: 99 }));
  assert.equal(s.fadeIn, LIMITS.fade);
  assert.equal(s.shots[0].travel, 0, 'first shot never travels');
  assert.equal(s.shots[0].transition, 'cut');
  assert.equal(s.letterbox, true);
  assert.equal(s.shots[1].imageMode, 'card');
  assert.throws(() => cleanScript({ shots: [] }), /at least one shot/);
  assert.throws(() => cleanScript({ shots: Array.from({ length: LIMITS.shots + 1 }, () => ({})) }), /At most/);
  assert.throws(() => cleanScript({ shots: [{}, { transition: 'wipe' }] }), /transition/);
  assert.throws(() => cleanScript({ shots: [{ image: 'javascript:alert(1)' }] }), /invalid image/);
  assert.throws(() => cleanScript({ shots: [{ image: 'https://evil.example/x.png' }] }), /invalid image/);
  assert.throws(() => cleanScript({ mapId: '../../etc', shots: [{}] }), /Invalid scene/);
  assert.throws(() => cleanScript(null), /Invalid/);
  const t = cleanScript({ name: 'x'.repeat(500), shots: [{ title: 'a\u0000b‮c', hold: -5, w: 1, x: 1e9, narration: 'one\r\n\r\n\r\n\r\ntwo' }] });
  assert.equal(t.name.length, LIMITS.name);
  assert.equal(t.shots[0].title, 'abc', 'control and bidi characters stripped');
  assert.equal(t.shots[0].hold, 0.5);
  assert.equal(t.shots[0].w, 50);
  assert.equal(t.shots[0].x, LIMITS.world);
  assert.equal(t.shots[0].narration, 'one\n\ntwo');
  assert.equal(cleanScript({ shots: [{ image: '/uploads/abcdefgh12.png' }] }).shots[0].image, '/uploads/abcdefgh12.png');
});

test('timeline and frames: pre-roll, fades, glide, dip, cards, narration, post-roll', () => {
  const s = cleanScript(SCRIPT('m_abc'));
  const tl = timeline(s);
  assert.equal(tl.total, 3 + 4 + 2);
  assert.deepEqual(tl.shots.map((x) => [x.start, x.holdStart, x.end]), [[0, 0, 3], [3, 5, 7], [7, 8, 9]]);
  assert.equal(runtime(s), PRE_ROLL + 9 + POST_ROLL);

  const pre = frameAt(s, -PRE_ROLL / 2);
  assert.equal(pre.phase, 'pre');
  assert.ok(pre.black > 0.4 && pre.black < 0.6);
  assert.equal(frameAt(s, 0).black, 1, 'starts from black');
  assert.equal(frameAt(s, 1.5).black, 0, 'faded in');
  // Shot 1 hold: camera on the shot, pushing in slowly, title visible, narration typing.
  const f1 = frameAt(s, 1.5);
  assert.equal(f1.cam.x, 100);
  assert.ok(f1.cam.w < 800 && f1.cam.w > 800 * (1 - PUSH_IN));
  assert.equal(f1.card.title, 'Chapter II');
  assert.equal(f1.card.alpha, 1);
  assert.equal(f1.narration.text, 'The tide recedes.'.slice(0, Math.floor((1.5 - 0.4) * TYPE_RATE)));
  assert.equal(frameAt(s, 0.1).card.alpha < 1, true, 'card fades in');
  // Pan: half way through the travel the camera is half way (eased), log-zoom between.
  const mid = frameAt(s, 4);
  assert.equal(mid.shot, 1);
  assert.equal(easeInOut(0.5), 0.5);
  assert.ok(Math.abs(mid.cam.x - (100 + 500) / 2) < 1);
  assert.ok(mid.cam.w < 800 && mid.cam.w > 400);
  assert.equal(mid.card, null, 'no card on a shot without one');
  // Fade transition: black peaks in the middle, cut happens there.
  const dip = frameAt(s, 7.5);
  assert.equal(dip.black, 1);
  assert.equal(frameAt(s, 7.25).cam.x, 500, 'still the previous shot before the cut');
  assert.equal(frameAt(s, 7.75).cam.x, 0);
  // Fade out + post-roll.
  assert.equal(frameAt(s, 8.999).black > 0.9, true);
  const post = frameAt(s, 9 + POST_ROLL / 2);
  assert.equal(post.phase, 'post');
  assert.ok(post.bars > 0 && post.bars < 1);
  assert.equal(frameAt(s, 9 + POST_ROLL).done, true);
  // Reduced motion: no glide (dip and cut instead), no push-in, narration whole.
  const r = frameAt(s, 4.2, { reduced: true });
  assert.equal(r.cam.x, 500);
  assert.equal(frameAt(s, 1.5, { reduced: true }).cam.w, 800);
  assert.equal(frameAt(s, 0.5, { reduced: true }).narration.text, 'The tide recedes.');
  // Letterbox off.
  assert.equal(frameAt({ ...s, letterbox: false }, 1).bars, 0);
});

test('sync maths: same server time gives the same frame; scale frames the world width', () => {
  const s = cleanScript(SCRIPT('m_abc'));
  const startedAt = 1_000_000;
  // Two clients with different local clocks but correct offsets compute the same t.
  const serverNow = 1_004_200;
  const a = frameAt(s, (serverNow - startedAt) / 1000);
  const b = frameAt(s, ((serverNow - 5000) + 5000 - startedAt) / 1000);
  assert.deepEqual(a, b);
  assert.equal(scaleFor({ w: 960 }, 1920), 2);
  assert.ok(scaleFor({ w: 1 }, 1920) <= 16);
  const live = { startedAt, script: s, skipped: ['b'] };
  const rows = watchers(live, [{ id: 'a', name: 'A', online: true }, { id: 'b', name: 'B', online: true }], startedAt + 1000);
  assert.deepEqual(rows.map((r) => [r.id, r.skipped, r.finished]), [['a', false, false], ['b', true, false]]);
  assert.equal(watchers(live, [{ id: 'a', name: 'A' }], startedAt + 9001)[0].finished, true);
});

// ------------------------------------------------------------------ server

test('GM-only control; scripts never reach players before play', async () => {
  const { code, gm, gmKey, map, p1, p1Key } = await table();
  assert.equal((await request(p1, 'cinematic:save', { cinematic: SCRIPT(map.id) })).ok, false);
  assert.equal((await request(p1, 'cinematic:list')).ok, false);
  assert.equal((await uploadImage(code, p1Key)).status, 403);
  const img = await uploadImage(code, gmKey);
  assert.equal(img.status, 201);
  assert.match(img.body.url, /^\/uploads\//);

  const saved = (await ok(gm, 'cinematic:save', { cinematic: SCRIPT(map.id, { shots: [{ ...SCRIPT().shots[0], image: img.body.url }] }) })).cinematic;
  assert.match(saved.id, /^cin_/);
  await sleep(50);
  assert.equal(lastOf(gm, 'cinematic:library').cinematics.length, 1);
  assert.ok(!JSON.stringify(p1.seen).includes('SECRET-TITLE'), 'no spoilers');
  assert.ok(!JSON.stringify(p1.seen).includes(img.body.url), 'no image URL before the reveal');
  assert.equal((await ok(p1, 'cinematic:get')).live, null);

  // Validation errors surface to the GM.
  assert.match((await request(gm, 'cinematic:save', { cinematic: { shots: [] } })).error, /at least one shot/);
  assert.match((await request(gm, 'cinematic:save', { cinematic: SCRIPT('m_nope') })).error, /Scene not found/);
  assert.match((await request(gm, 'cinematic:save', { cinematic: { id: 'cin_missing', ...SCRIPT(map.id) } })).error, /not found/);

  // Edit keeps the id.
  const edited = (await ok(gm, 'cinematic:save', { cinematic: { ...SCRIPT(map.id), id: saved.id, name: 'Renamed' } })).cinematic;
  assert.equal(edited.id, saved.id);
  assert.equal(edited.name, 'Renamed');
  assert.equal((await request(p1, 'cinematic:play', { id: saved.id })).ok, false, 'players cannot play');
  assert.equal((await request(p1, 'cinematic:stop')).ok, false);
});

test('play: synced start for the audience, skip, watcher status, stop', async () => {
  const { gm, map, p1, p1Id, p2, p2Id } = await table();
  const c = (await ok(gm, 'cinematic:save', { cinematic: SCRIPT(map.id) })).cinematic;
  const before = Date.now();
  const res = await ok(gm, 'cinematic:play', { id: c.id });
  assert.ok(res.live.startedAt >= before + PRE_ROLL * 1000 - 5, 'starts after the pre-roll so everyone is in sync');
  await sleep(60);
  const s1 = lastOf(p1, 'cinematic:start');
  const s2 = lastOf(p2, 'cinematic:start');
  assert.equal(s1.startedAt, s2.startedAt, 'same server timestamp for everyone');
  assert.equal(s1.script.shots[0].subtitle, 'The Drowned Crypt SECRET-TITLE');
  assert.equal(typeof s1.now, 'number');
  assert.equal(got(gm, 'cinematic:start').length, 0, 'the GM gets the status, not the player');
  let status = lastOf(gm, 'cinematic:status').live;
  assert.equal(status.watchers.length, 2);
  assert.ok(status.watchers.every((w) => w.online && !w.skipped));

  // Skip.
  assert.equal((await ok(p1, 'cinematic:skip')).skipped, true);
  await sleep(40);
  status = lastOf(gm, 'cinematic:status').live;
  assert.deepEqual(status.watchers.find((w) => w.id === p1Id), { id: p1Id, name: 'Alice', online: true, skipped: true, finished: false });
  assert.equal(status.watchers.find((w) => w.id === p2Id).skipped, false);
  assert.equal((await ok(p1, 'cinematic:get')).live, null, 'a skipped viewer is not re-sent the cinematic');
  assert.equal((await ok(gm, 'cinematic:skip')).skipped, false, 'GM skip is a no-op');

  // Stop.
  await ok(gm, 'cinematic:stop');
  await sleep(40);
  assert.equal(lastOf(p2, 'cinematic:end').id, s2.id);
  assert.equal(lastOf(gm, 'cinematic:status').live, null);
  assert.equal((await ok(p2, 'cinematic:get')).live, null);
});

test('chosen players only; late joiners mid-way; auto-end after the runtime', async () => {
  const { code, gm, map, p1, p1Id, p1Key, p2 } = await table();
  const c = (await ok(gm, 'cinematic:save', { cinematic: { name: 'Short', mapId: map.id, fadeIn: 0, fadeOut: 0, shots: [{ x: 1, y: 1, w: 500, hold: 0.5, title: 'ONLY-ALICE' }] } })).cinematic;
  assert.match((await request(gm, 'cinematic:play', { id: c.id, playerIds: [] })).error, /at least one/);
  assert.match((await request(gm, 'cinematic:play', { id: c.id, playerIds: ['p_unknown'] })).error, /not found/);
  await ok(gm, 'cinematic:play', { id: c.id, playerIds: [p1Id] });
  await sleep(60);
  assert.ok(lastOf(p1, 'cinematic:start'));
  assert.ok(!JSON.stringify(p2.seen).includes('ONLY-ALICE'), 'others never get it');
  assert.equal(lastOf(gm, 'cinematic:status').live.watchers.length, 1);

  // Alice reloads mid-cinematic: she gets the same startedAt (starts mid-way).
  const first = lastOf(p1, 'cinematic:start');
  p1.disconnect();
  const again = await client();
  await ok(again, 'room:join', { code, name: 'Alice', key: p1Key });
  await ok(again, 'room:sync');
  await sleep(40);
  assert.equal(lastOf(again, 'cinematic:start').startedAt, first.startedAt);

  // The server ends it by itself after pre-roll + 0.5 s + post-roll.
  await sleep((PRE_ROLL + 0.5 + POST_ROLL) * 1000 + 700);
  assert.ok(lastOf(again, 'cinematic:end'));
  assert.equal(srv.rooms.getState(code, 'cinematic').live, null);
});

test('music cue and move-to-scene go through the audio and scenes modules', async () => {
  const { code, gm, gmKey, p1 } = await table();
  const form = new FormData();
  form.append('name', 'Crypt');
  form.append('activate', 'false');
  form.append('file', new Blob([PNG], { type: 'image/png' }), 'map.png');
  const crypt = (await (await fetch(`${srv.url}/api/rooms/${code}/maps`, { method: 'POST', headers: { 'X-Player-Key': gmKey }, body: form })).json()).map;
  const c = (await ok(gm, 'cinematic:save', { cinematic: SCRIPT(crypt.id, { musicTrackId: 'synth:night' }) })).cinematic;
  const res = await ok(gm, 'cinematic:play', { id: c.id, moveToScene: true });
  assert.deepEqual(res.notes, []);
  await sleep(80);
  assert.equal(srv.rooms.getState(code, 'maps').activeId, crypt.id, 'players moved to the cinematic scene');
  const audio = (await ok(p1, 'audio:get')).state;
  assert.equal(audio.music?.trackId, 'synth:night');
  await ok(gm, 'cinematic:stop');
});

test('cinematics persist, follow scene deletion and survive a backup round trip', async () => {
  const { code, gm, gmKey, map } = await table();
  const img = (await uploadImage(code, gmKey)).body.url;
  await ok(gm, 'cinematic:save', { cinematic: SCRIPT(map.id, { musicTrackId: 'synth:rain', shots: [{ ...SCRIPT().shots[0], image: img, imageMode: 'full' }, SCRIPT().shots[1]] }) });
  await ok(gm, 'cinematic:save', { cinematic: { name: 'Black', shots: [{ hold: 2, title: 'Fin' }] } });

  const exp = await fetch(`${srv.url}/api/rooms/${code}/backup`, { headers: { 'X-Player-Key': gmKey } });
  const zip = Buffer.from(await exp.arrayBuffer());
  const form = new FormData();
  form.append('file', new Blob([zip], { type: 'application/zip' }), 'b.zip');
  const imp = await fetch(`${srv.url}/api/rooms/${code}/backup/import`, { method: 'POST', headers: { 'X-Player-Key': gmKey }, body: form });
  const body = await imp.json();
  assert.equal(imp.status, 201, JSON.stringify(body));
  assert.ok(body.report.modules.cinematic?.ok, JSON.stringify(body.report.modules.cinematic));
  const restored = srv.rooms.getState(body.room.code, 'cinematic');
  assert.equal(restored.list.length, 2);
  assert.equal(restored.live, null);
  const [a, b] = restored.list;
  assert.ok(a.mapId && a.mapId !== map.id, 'scene remapped');
  assert.equal(srv.rooms.getState(body.room.code, 'maps').maps[0].id, a.mapId);
  assert.match(a.shots[0].image, /^\/uploads\//);
  assert.notEqual(a.shots[0].image, img, 'image re-uploaded');
  assert.equal(a.shots[0].imageMode, 'full');
  assert.equal(a.musicTrackId, 'synth:rain');
  assert.equal(b.mapId, null);
  assert.equal(b.shots[0].title, 'Fin');

  // Deleting the scene keeps the cinematic, now over black.
  await ok(gm, 'map:remove', { id: map.id });
  await sleep(30);
  assert.equal(srv.rooms.getState(code, 'cinematic').list[0].mapId, null);
});

test('spectators (stream view) receive a cinematic but cannot skip or control it', async () => {
  const { gm, map } = await table();
  const { invite } = await ok(gm, 'spectator:invite:create', { label: 'OBS' });
  const token = invite.token ?? new URL(invite.url, srv.url).hash.replace('#watch=', '');
  const s = await client();
  await ok(s, 'spectator:join', { token });
  await ok(s, 'room:sync');
  await ok(s, 'cinematic:time');
  const c = (await ok(gm, 'cinematic:save', { cinematic: SCRIPT(map.id) })).cinematic;
  await ok(gm, 'cinematic:play', { id: c.id });
  await sleep(60);
  assert.ok(lastOf(s, 'cinematic:start'), 'the stream plays it');
  assert.equal((await request(s, 'cinematic:skip')).ok, false);
  assert.equal((await request(s, 'cinematic:stop')).ok, false);
  await ok(gm, 'cinematic:play', { id: c.id, stream: false });
  await sleep(60);
  assert.equal((await ok(s, 'cinematic:get')).live, null, 'stream excluded on request');
  await ok(gm, 'cinematic:stop');
});
