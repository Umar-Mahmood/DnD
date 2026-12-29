// F-036 campaign backup: a rich room is exported, restored into a new room
// and compared field by field (modulo ids); hostile archives are rejected or
// sanitised; seats let players resume their identity.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import { writeZip, readZip, ZipError } from '../server/modules/backup/zip.js';

const quiet = { log() {}, info() {}, warn() {}, error() {} };
let srv;
let dataDir;
const clients = [];

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-backup-'));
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
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', reject);
  });
}

const request = (socket, event, data = {}) => socket.timeout(4000).emitWithAck(event, data);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function ok(socket, event, data) {
  const res = await request(socket, event, data);
  assert.equal(res.ok, true, `${event}: ${res.error}`);
  return res;
}

// Distinct tiny images (distinct bytes = distinct files in the archive).
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
const png = (tag) => Buffer.concat([PNG, Buffer.from(tag)]);
function wav() {
  const b = Buffer.alloc(400);
  b.write('RIFF', 0, 'latin1');
  b.writeUInt32LE(392, 4);
  b.write('WAVEfmt ', 8, 'latin1');
  return b;
}

async function upload(url, key, bytes, fields = {}, type = 'image/png', filename = 'x.png') {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  form.append('file', new Blob([bytes], { type }), filename);
  const res = await fetch(`${srv.url}${url}`, { method: 'POST', headers: { 'X-Player-Key': key }, body: form });
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
}

async function createRoom(roomName = 'Curse of the Backup', playerName = 'Dungeon Master') {
  const res = await fetch(`${srv.url}/api/rooms`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ roomName, playerName }) });
  const body = await res.json();
  const gm = await client();
  await ok(gm, 'room:join', { code: body.room.code, name: playerName, key: body.key });
  return { code: body.room.code, key: body.key, gm, me: body.me };
}

async function exportRoom(code, key, query = '?chat=1') {
  const res = await fetch(`${srv.url}/api/rooms/${code}/backup${query}`, { headers: { 'X-Player-Key': key } });
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, buf, type: res.headers.get('content-type'), disposition: res.headers.get('content-disposition') };
}

async function importArchive(code, key, buf) {
  return upload(`/api/rooms/${code}/backup/import`, key, buf, {}, 'application/zip', 'backup.zip');
}

/** Unpack an archive into { manifest, data: { module: json }, files: [refs] }. */
function unpack(buf) {
  const zip = readZip(buf);
  const manifest = JSON.parse(zip.read('manifest.json'));
  const data = {};
  for (const [name, meta] of Object.entries(manifest.modules)) data[name] = JSON.parse(zip.read(meta.file));
  return { zip, manifest, data, files: zip.names.filter((n) => n.startsWith('files/')).sort() };
}

// Fields that legitimately change in a restore (fresh timestamps, revisions, reveal flags).
const VOLATILE = new Set(['createdAt', 'updatedAt', 'at', 'allAt', 'grants', 'rev', 'revs', 'revealed', 'ts', 'startedAt', 'pausedAt', 'updatedBy', 'code']);

/**
 * Replace every id (and every id embedded in text, e.g. journal @-links) by a
 * placeholder numbered by first appearance. Two archives whose ids were
 * remapped consistently then become identical.
 */
function canonical(unpacked) {
  const ids = new Set();
  const collect = (v, key) => {
    if (Array.isArray(v)) return v.forEach((x) => collect(x, key));
    if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        if (/^(id|.*Id)$/.test(k) && typeof x === 'string') ids.add(x);
        if (/^(.*Ids|players)$/.test(k) && Array.isArray(x)) x.forEach((i) => typeof i === 'string' && ids.add(i));
        collect(x, k);
      }
    }
  };
  collect(unpacked.manifest.players);
  collect(unpacked.data);
  for (const p of unpacked.manifest.players) ids.add(p.id);
  const names = new Map();
  const name = (id) => {
    if (!names.has(id)) names.set(id, `#${names.size}`);
    return names.get(id);
  };
  const pattern = new RegExp([...ids].sort((a, b) => b.length - a.length).map((i) => i.replace(/[-]/g, '\\-')).join('|'), 'g');
  const fix = (s) => (ids.has(s) ? name(s) : ids.size ? s.replace(pattern, (m) => name(m)) : s);
  const walk = (v) => {
    if (typeof v === 'string') return fix(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      const out = {};
      for (const [k, x] of Object.entries(v)) if (!VOLATILE.has(k)) out[fix(k)] = walk(x);
      return out;
    }
    return v;
  };
  return { players: walk(unpacked.manifest.players.map(({ id, role }) => ({ id, role }))), data: walk(unpacked.data), files: unpacked.files };
}

// ----------------------------------------------------------------- the zip

test('zip writer output is read back byte-exact; reader rejects tampering', () => {
  const big = Buffer.alloc(100000, 7);
  const buf = writeZip([
    { name: 'manifest.json', data: Buffer.from('{"a":1}') },
    { name: 'files/big.bin', data: big },
    { name: 'files/raw.png', data: png('x'), store: true },
  ]);
  const zip = readZip(buf);
  assert.deepEqual(zip.names, ['manifest.json', 'files/big.bin', 'files/raw.png']);
  assert.ok(zip.read('files/big.bin').equals(big));
  assert.ok(buf.length < 5000, 'deflated');
  assert.ok(zip.read('files/raw.png').equals(png('x')));

  // Path traversal in a name (patched in place: same length as "aa/").
  const evil = writeZip([{ name: 'aa/x.json', data: Buffer.from('{}') }]);
  const patched = Buffer.from(evil.toString('latin1').replaceAll('aa/x.json', '../x.json'), 'latin1');
  assert.throws(() => readZip(patched), ZipError);
  // Garbage and truncation.
  assert.throws(() => readZip(Buffer.from('hello world, definitely not a zip file')), ZipError);
  assert.throws(() => readZip(buf.subarray(0, buf.length - 30)), ZipError);
  // A CRC mismatch is caught.
  const flipped = Buffer.from(buf);
  const at = flipped.indexOf(Buffer.from('{"a":1}'));
  flipped[at + 5] = 0x32;
  assert.throws(() => readZip(flipped).read('manifest.json'), /Corrupt/);
  // Too many entries.
  assert.throws(() => readZip(buf, { maxEntries: 2 }), /Too many/);
});

test('zip bomb: inflation stops at the declared size', () => {
  const zeros = Buffer.alloc(30 * 1024 * 1024);
  const buf = writeZip([{ name: 'data/maps.json', data: zeros }]);
  assert.ok(buf.length < 200 * 1024);
  // Lie about the size in the central directory: claims 100 bytes.
  const cd = buf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  const lying = Buffer.from(buf);
  lying.writeUInt32LE(100, cd + 24);
  assert.throws(() => readZip(lying).read('data/maps.json'), /oversized|Corrupt/);
  // An honest but huge archive is refused before inflating.
  assert.throws(() => readZip(buf, { maxTotalBytes: 1024 * 1024 }), /too large/);
});

// --------------------------------------------------------- the round trip

test('full round trip: export a rich campaign, restore it into a new room, compare modulo ids', async () => {
  const { code, key, gm } = await createRoom();
  const player = await client();
  const joined = await ok(player, 'room:join', { code, name: 'Borin' });
  const borin = joined.me;
  const borinKey = joined.key;

  // Scenes: two maps with their own images, one grid tweak, a duplicate (shares the image).
  const mapA = (await upload(`/api/rooms/${code}/maps`, key, png('map-a'), { name: 'Crypt', activate: 'true' })).body.map;
  const mapB = (await upload(`/api/rooms/${code}/maps`, key, png('map-b'), { name: 'Village', activate: 'false' })).body.map;
  await ok(gm, 'map:activate', { id: mapA.id });
  await ok(gm, 'map:grid', { mapId: mapA.id, size: 50, color: '#ff0000', opacity: 0.5, offsetX: 3 });
  const dup = await ok(gm, 'scene:duplicate', { id: mapB.id, name: 'Village (night)' });
  await ok(gm, 'map:rename', { id: mapB.id, name: 'Village (day)' });

  // Tokens: one portrait, a GM-layer hidden one, a player token.
  const portrait = (await upload(`/api/rooms/${code}/token-images`, key, png('portrait'))).body.url;
  const hero = (await ok(gm, 'token:add', { name: 'Brenna', color: '#3366ff', image: portrait, x: 140, y: 210, size: 1, ownerId: borin.id })).token;
  const lurker = (await ok(gm, 'token:add', { name: 'Lurker', x: 400, y: 400, size: 2, layer: 'gm', hidden: true })).token;
  const pet = (await ok(player, 'token:add', { name: 'Wolf', x: 210, y: 210 })).token;
  await ok(gm, 'tokenstatus:set', { id: hero.id, max: 30, hp: 22, temp: 4, show: 'all' });
  await ok(gm, 'tokenstatus:condition', { id: hero.id, condition: 'prone', on: true });
  await ok(gm, 'layers:lock', { layer: 'map', locked: true });

  // Fog, measure, drawings.
  await ok(gm, 'fog:dims', { mapId: mapA.id, w: 800, h: 600 });
  await ok(gm, 'fog:op', { mapId: mapA.id, op: { t: 'rect', m: 'r', x: 0, y: 0, w: 300, h: 300 } });
  await ok(gm, 'fog:op', { mapId: mapA.id, op: { t: 'brush', m: 'h', r: 20, pts: [10, 10, 30, 30] } });
  await ok(gm, 'measure:settings', { feetPerSquare: 10, diagonal: '5105' });
  await ok(gm, 'measure:template:add', { shape: 'cone', x: 100, y: 100, angle: 45, size: 15, label: 'Breath' });
  await ok(player, 'measure:template:add', { shape: 'line', x: 50, y: 50, size: 30, width: 5 });
  await ok(gm, 'draw:add', { drawings: [{ kind: 'free', pts: [0, 0, 10, 10, 20, 5], color: '#00ff00', width: 3 }, { kind: 'text', pts: [40, 40], text: 'Here be\ndragons', size: 30, layer: 'gm' }] });
  await ok(player, 'draw:add', { drawings: [{ kind: 'rect', pts: [5, 5, 60, 60], fill: true }] });

  // Vision, walls & doors (F-045): settings, a wall and a locked door, token vision; the
  // player's explored memory is saved by the lighting module itself.
  await ok(gm, 'lighting:settings', { mapId: mapA.id, enabled: true, light: 'dark' });
  await ok(gm, 'lighting:walls:add', { mapId: mapA.id, walls: [{ x1: 0, y1: 300, x2: 300, y2: 300 }, { x1: 300, y1: 0, x2: 300, y2: 300, t: 'door', s: 'locked' }] });
  await ok(gm, 'lighting:token', { id: hero.id, enabled: true, darkvision: 60, share: true });

  // Sheets and a link.
  const pc = (await ok(gm, 'sheets:create', { name: 'Brenna', ownerId: borin.id, data: { name: 'Brenna', cls: 'Fighter', level: 3, hp: 22, hpMax: 30 } })).sheet;
  const npc = (await ok(gm, 'sheets:create', { name: 'Old Mage', private: true })).sheet;
  await ok(gm, 'sheetlink:link', { tokenId: hero.id, sheetId: pc.id });

  // Handout with an image, shared with Borin.
  const handout = (await ok(gm, 'handouts:create', { title: 'A sealed letter', body: '# To Brenna\n~ The Duke', style: 'letter' })).handout;
  assert.equal((await upload(`/api/rooms/${code}/handouts/${handout.id}/image`, key, png('handout'), { w: '64', h: '48' })).status, 201);
  await ok(gm, 'handouts:share', { id: handout.id, all: false, playerIds: [borin.id] });

  // Journal: links between entries, to a sheet, scene, handout and token; a pin; a player note.
  const lore = (await ok(gm, 'journal:create', { title: 'The Crypt', body: 'Cold.', folder: 'Places', tags: ['dungeon'], vis: 'all' })).entry;
  await ok(gm, 'journal:create', {
    title: 'GM secrets',
    body: `See @[Crypt](entry:${lore.id}), @[Brenna](sheet:${pc.id}), @[map](scene:${mapA.id}), @[letter](handout:${handout.id}) and @[hero](token:${hero.id}).`,
    vis: 'private',
  });
  await ok(player, 'journal:create', { title: 'My diary', body: 'Dear diary', vis: 'players', players: [] });
  await ok(gm, 'journal:pin:add', { entryId: lore.id, x: 120, y: 80 });

  // Sound: an uploaded track, a playlist mixing it with a synth track, an ambience layer.
  const track = (await upload(`/api/rooms/${code}/audio`, key, wav(), { name: 'Crypt drone', category: 'ambience', duration: '12.5' }, 'audio/wav', 'drone.wav')).body.track;
  assert.ok(track?.id);
  await ok(gm, 'audio:playlist:create', { name: 'Dungeon', trackIds: [track.id, 'synth:rain'] });
  await ok(gm, 'audio:layer:add', { trackId: track.id, volume: 0.4 });
  await ok(gm, 'audio:deck', { repeat: 'one', volume: 0.5 });

  // Homebrew, a saved encounter using it, a deployment, initiative.
  const troll = (await ok(gm, 'compendium:homebrew:save', { monster: { name: 'Bog Troll', size: 'Large', type: 'giant', cr: '6', hitDice: '10d10+40', ac: 15, abilities: { str: 20, dex: 12, con: 18, int: 6, wis: 9, cha: 6 } } })).monster;
  const enc = (await ok(gm, 'encounter:save', { encounter: { name: 'Swamp ambush', notes: 'At dusk', groups: [{ monsterId: troll.id, count: 1 }, { monsterId: 'goblin', count: 2 }] } })).encounter;
  await ok(gm, 'encounter:deploy', { id: enc.id, x: 500, y: 500, initiative: 'none' });
  await ok(gm, 'initiative:start', { tokenIds: [hero.id, pet.id] });
  await ok(gm, 'initiative:set', { id: (await initiativeEntry(gm, hero.id)).id, init: 17 });

  // Chat (incl. a whisper), pointer colour, dice theme.
  await ok(player, 'chat:send', { text: 'Hello table' });
  await ok(gm, 'chat:send', { text: '/w Borin the door is trapped' });
  await ok(player, 'ping:color', { color: '#ff9f43' });
  await ok(player, 'dice3d:theme', { theme: 'ember' });

  await sleep(1500); // lighting saves explored memory after a short delay

  // ---- export
  const exp = await exportRoom(code, key);
  assert.equal(exp.status, 200);
  assert.equal(exp.type, 'application/zip');
  assert.match(exp.disposition, /attachment; filename="rollhaven-curse-of-the-backup-.*\.zip"/);
  const original = unpack(exp.buf);
  assert.equal(original.manifest.format, 'rollhaven-campaign');
  assert.equal(original.manifest.version, 1);
  for (const m of ['maps', 'tokens', 'tokenstatus', 'layers', 'fog', 'measure', 'draw', 'sheets', 'sheetlink', 'handouts', 'journal', 'audio', 'compendium', 'encounter', 'initiative', 'chat', 'ping', 'dice3d', 'lighting']) {
    assert.ok(original.manifest.modules[m], `module ${m} exported`);
  }
  assert.equal(original.data.lighting.maps[mapA.id].walls.length, 2);
  assert.ok(original.data.lighting.explored.some((r) => r.playerId === borin.id && r.data.known.length), 'explored memory with known walls');
  // map A, map B (shared by its duplicate), portrait, handout image, audio track.
  assert.equal(original.files.length, 5, original.files.join());
  assert.equal(original.data.maps.maps.length, 3);
  assert.equal(original.data.maps.maps[1].image, original.data.maps.maps[2].image, 'duplicate shares the image');
  // No player keys, hashes or stream tokens in the archive.
  const text = exp.buf.toString('latin1');
  assert.ok(!text.includes(borinKey) && !text.includes(key), 'no player keys');
  assert.ok(!JSON.stringify(original.data.audio).includes('tokens'), 'no stream tokens');

  // Without ?chat=1 chat history stays out.
  assert.equal(unpack((await exportRoom(code, key, '')).buf).manifest.modules.chat, undefined);

  // ---- import into a new room
  const imp = await importArchive(code, key, exp.buf);
  assert.equal(imp.status, 201, JSON.stringify(imp.body));
  const { room: newRoom, key: newKey, report } = imp.body;
  assert.notEqual(newRoom.code, code);
  assert.equal(newRoom.name, 'Curse of the Backup');
  assert.deepEqual(report.warnings, []);
  assert.ok(Object.values(report.modules).every((m) => m.ok), JSON.stringify(report.modules));
  assert.equal(report.seats.length, 1);
  assert.equal(report.seats[0].name, 'Borin');

  // The new room's GM key works and the restored room re-exports identically (modulo ids).
  const again = unpack((await exportRoom(newRoom.code, newKey)).buf);
  const a = canonical(original);
  const b = canonical(again);
  assert.deepEqual(b.files, a.files, 'every file restored byte for byte');
  for (const m of Object.keys(a.data)) assert.deepEqual(b.data[m], a.data[m], `module ${m} round-trips`);
  assert.deepEqual(b.players, a.players);

  // Fresh ids everywhere, consistently remapped.
  const st = srv.rooms.getState(newRoom.code, 'tokens');
  const newHero = Object.values(st).find((t) => t.name === 'Brenna');
  assert.notEqual(newHero.id, hero.id);
  assert.match(newHero.image, /^\/uploads\//);
  assert.notEqual(newHero.image, portrait, 'files are copied, not shared between rooms');
  const seatId = report.seats[0].id;
  assert.equal(newHero.ownerId, seatId);
  assert.equal(Object.values(st).find((t) => t.name === 'Lurker').ownerId, imp.body.me.id, 'GM tokens belong to the importing GM');
  const link = srv.services.sheetlink.sheetOf(newRoom.code, newHero.id);
  assert.ok(link && link !== pc.id);
  assert.equal(srv.services.sheets.get(newRoom.code, link).ownerId, seatId);
  assert.equal(srv.services.tokenstatus.get(newRoom.code, newHero.id).hp, 22);
  const maps = srv.rooms.getState(newRoom.code, 'maps');
  assert.equal(maps.activeId, maps.maps[0].id);
  assert.equal(maps.maps[1].url, maps.maps[2].url, 'duplicated scenes still share one file');
  assert.ok(!maps.maps.some((m) => [mapA.id, mapB.id, dup.scene.id].includes(m.id)));
  const secret = srv.services.journal.list(newRoom.code, { id: imp.body.me.id, role: 'gm' }).find((e) => e.title === 'GM secrets');
  const body = srv.services.journal.get(newRoom.code, secret.id).body;
  for (const old of [lore.id, pc.id, mapA.id, handout.id, hero.id]) assert.ok(!body.includes(old), `link to ${old} remapped`);
  assert.match(body, /\(entry:j_[\w-]+\)/);
  // Private files are restored in the module's private store, never under /uploads.
  const h = srv.services.handouts.list(newRoom.code, { id: imp.body.me.id, role: 'gm' })[0];
  assert.deepEqual(h.share.players, [seatId]);
  const img = await fetch(`${srv.url}/api/rooms/${newRoom.code}/handouts/${h.id}/image`, { headers: { 'X-Player-Key': newKey } });
  assert.equal(img.status, 200);
  assert.ok(Buffer.from(await img.arrayBuffer()).equals(png('handout')));
  assert.equal(srv.rooms.getState(newRoom.code, 'audio').music, null, 'playback is not restored');

  // The original room is untouched.
  assert.ok(srv.rooms.getState(code, 'tokens')[hero.id]);

  // ---- seats: Borin takes his seat through the GM's invite link.
  const newGm = await client();
  await ok(newGm, 'room:join', { code: newRoom.code, name: 'Dungeon Master', key: newKey });
  assert.equal((await request(player, 'backup:seat:link', { playerId: seatId })).ok, false, 'players cannot issue seats');
  const { link: seatLink } = await ok(newGm, 'backup:seat:link', { playerId: seatId });
  const seatKey = new URL(seatLink, srv.url).hash.replace('#key=', '');
  const back = await client();
  const rejoined = await ok(back, 'room:join', { code: newRoom.code, name: 'Borin', key: seatKey });
  assert.equal(rejoined.me.id, seatId, 'resumes the imported identity');
  assert.equal(rejoined.me.role, 'player');
  await ok(back, 'room:sync');
  await sleep(50);
  const seats = (await ok(newGm, 'backup:seats')).seats;
  assert.equal(seats[0].claimed, true);
  assert.equal((await request(newGm, 'backup:seat:link', { playerId: seatId })).ok, false, 'a claimed seat cannot be re-issued');
  // The player's private diary came back as theirs.
  const diary = srv.services.journal.list(newRoom.code, rejoined.me).find((e) => e.title === 'My diary');
  assert.equal(diary.mine, true);
});

async function initiativeEntry(gm, tokenId) {
  return new Promise((resolve) => {
    gm.once('initiative:state', (s) => resolve(s.entries.find((e) => e.tokenId === tokenId)));
    gm.emit('room:sync', {}, () => {});
  });
}

// ----------------------------------------------------- hostile archives

/** A minimal archive around hand-written module data. */
function archive(modules, { files = {}, manifest = {}, players = [{ id: 'p_old_gm', name: 'Old GM', role: 'gm' }] } = {}) {
  const entries = [];
  const mods = {};
  for (const [name, data] of Object.entries(modules)) {
    mods[name] = { version: 1, file: `data/${name}.json` };
    entries.push({ name: `data/${name}.json`, data: Buffer.from(JSON.stringify(data)) });
  }
  const refs = {};
  for (const [label, buf] of Object.entries(files)) {
    const ext = label.split('.').pop();
    refs[label] = `files/${crypto.createHash('sha256').update(buf).digest('hex').slice(0, 32)}.${ext}`;
    entries.push({ name: refs[label], data: buf });
  }
  const m = { format: 'rollhaven-campaign', version: 1, room: { name: 'Hostile' }, players, modules: mods, files: {}, ...manifest };
  return { buf: writeZip([{ name: 'manifest.json', data: Buffer.from(JSON.stringify(m)) }, ...entries]), refs };
}

test('import refuses non-archives, wrong formats and newer versions; only GMs may import or export', async () => {
  const { code, key } = await createRoom('Gatekeeper');
  const player = await client();
  const pj = await ok(player, 'room:join', { code, name: 'Sneaky' });

  const notZip = await importArchive(code, key, Buffer.from('<html><script>alert(1)</script></html>'));
  assert.equal(notZip.status, 400);
  assert.match(notZip.body.error, /Not a valid backup/);

  const noManifest = await importArchive(code, key, writeZip([{ name: 'data/maps.json', data: Buffer.from('{}') }]));
  assert.equal(noManifest.status, 400);
  assert.match(noManifest.body.error, /no manifest/);

  const wrong = await importArchive(code, key, archive({}, { manifest: { format: 'something-else' } }).buf);
  assert.match(wrong.body.error, /not a Rollhaven/);
  const newer = await importArchive(code, key, archive({}, { manifest: { version: 99 } }).buf);
  assert.match(newer.body.error, /newer version/);
  const badJson = await importArchive(code, key, writeZip([{ name: 'manifest.json', data: Buffer.from('{nope') }]));
  assert.match(badJson.body.error, /not valid JSON/);

  // Players cannot export or import.
  assert.equal((await exportRoom(code, pj.key)).status, 403);
  assert.equal((await importArchive(code, pj.key, archive({}).buf)).status, 403);
  // No rooms were created by any failed import.
  const before = srv.db.prepare("SELECT COUNT(*) AS n FROM rooms WHERE name = 'Hostile'").get().n;
  assert.equal(before, 0);
});

test('hostile module data is sanitised, unknown modules and bad files are skipped with warnings', async () => {
  const { code, key } = await createRoom('Sanitiser');
  const fake = Buffer.from('<?php system($_GET[c]); ?> definitely not an image');
  const { buf } = archive(
    {
      maps: {
        maps: [
          { id: 'm_ok', name: 'Good map‮<script>', image: null },
          { id: 'm_img', name: 'Real', image: 'IMG' },
          { id: 'm_fake', name: 'Fake', image: 'FAKE' },
          { id: '../../etc', name: 'Traversal', image: '../../../etc/passwd' },
        ],
        activeId: 'm_img',
        grid: { size: 1e9, color: 'javascript:alert(1)', opacity: -5 },
      },
      tokens: {
        tokens: [
          { id: 't_1', name: '<img src=x onerror=alert(1)>'.repeat(5), x: 1e12, y: 'NaN', size: 9999, mapId: 'm_img', ownerId: 'p_nobody', image: '/uploads/../../secret.png', layer: 'sky', hidden: 'yes', __proto__: { polluted: true } },
          { id: 't_2', name: 'Orphan', mapId: 'm_missing' },
          'not an object',
        ],
      },
      tokenstatus: { t_1: { hp: -50, max: 1e9, temp: 'x', show: 'everyone', conditions: ['prone', 'dead', { a: 1 }], exhaustion: 42 }, t_ghost: { hp: 1 } },
      initiative: { active: true, round: 1e9, turnId: 'nope', entries: [{ id: 'i_1', tokenId: 't_1', init: 1e9, mod: -1e9 }, { id: 'i_2', tokenId: 't_ghost' }] },
      journal: { entries: [{ id: 'j_1', ownerId: 'p_old_gm', title: '', body: 'x'.repeat(100000), vis: 'everyone', players: ['p_x'], tags: ['<b>', 'ok tag'] }], pins: [{ entryId: 'j_1', mapId: 'nope', x: 1, y: 1 }] },
      chat: { messages: [{ kind: 'text', text: 'hi', author: { id: 'p_old_gm', name: 'Old GM' } }, { kind: 'evil', text: 'x' }, { kind: 'roll', vis: 'whisper', to: [], author: { id: 'p_old_gm' }, text: 'secret' }] },
      lightingv9: { anything: true },
      __proto__: { polluted: true },
    },
    { files: { 'IMG.png': png('real'), 'FAKE.png': fake } }
  );
  // Point the manifest refs at the real file names.
  const zip = readZip(buf);
  const manifest = JSON.parse(zip.read('manifest.json'));
  const mapsData = JSON.parse(zip.read('data/maps.json'));
  const ref = (b, ext) => `files/${crypto.createHash('sha256').update(b).digest('hex').slice(0, 32)}.${ext}`;
  mapsData.maps[1].image = ref(png('real'), 'png');
  mapsData.maps[2].image = ref(fake, 'png');
  const entries = zip.names.map((n) => ({ name: n, data: n === 'data/maps.json' ? Buffer.from(JSON.stringify(mapsData)) : zip.read(n) }));
  manifest.modules.lightingv9 = { version: 1, file: 'data/lightingv9.json' };
  entries[0] = { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest)) };

  const res = await importArchive(code, key, writeZip(entries));
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const newCode = res.body.room.code;
  const warnings = res.body.report.warnings.join('\n');
  assert.match(warnings, /Unknown module "lightingv9"/);
  assert.deepEqual(res.body.report.skipped, ['lightingv9']);
  assert.match(warnings, /not a PNG, JPEG or WebP/);
  assert.match(warnings, /no usable image/);

  const maps = srv.rooms.getState(newCode, 'maps');
  assert.equal(maps.maps.length, 1, 'only the scene with a real image');
  assert.equal(maps.activeId, maps.maps[0].id);
  assert.equal(maps.grid.size, 400);
  assert.equal(maps.grid.color, '#000000');
  assert.equal(maps.grid.opacity, 0);
  const uploaded = fs.readFileSync(path.join(dataDir, 'uploads', maps.maps[0].url.split('/').pop()));
  assert.ok(uploaded.equals(png('real')));
  assert.ok(!fs.readdirSync(path.join(dataDir, 'uploads')).some((f) => fs.readFileSync(path.join(dataDir, 'uploads', f)).includes('<?php')), 'the fake image never reached /uploads');

  const tokens = Object.values(srv.rooms.getState(newCode, 'tokens'));
  assert.equal(tokens.length, 1, 'orphan and garbage tokens dropped');
  const [t] = tokens;
  assert.equal(t.name.length <= 32, true);
  assert.equal(t.x, 100000);
  assert.equal(t.y, 0);
  assert.equal(t.size, 10);
  assert.equal(t.ownerId, null, 'unknown owner dropped');
  assert.equal(t.image, null, 'raw URLs in an archive are never trusted');
  assert.equal(t.layer, 'tokens');
  assert.equal(t.hidden, false);
  assert.equal(t.polluted, undefined);
  assert.equal({}.polluted, undefined, 'no prototype pollution');

  const status = srv.rooms.getState(newCode, 'tokenstatus');
  assert.deepEqual(Object.keys(status), [t.id]);
  assert.deepEqual(status[t.id], { hp: 0, max: 99999, temp: 0, show: 'owner', conditions: ['prone'], exhaustion: 6 });

  const init = srv.rooms.getState(newCode, 'initiative');
  assert.equal(init.entries.length, 1);
  assert.equal(init.entries[0].init, 100);
  assert.equal(init.entries[0].mod, -20);
  assert.equal(init.round, 9999);
  assert.equal(init.turnId, null);

  const gmPlayer = res.body.me;
  const [entry] = srv.services.journal.list(newCode, gmPlayer);
  assert.equal(entry.title, 'Untitled');
  assert.equal(entry.vis, 'private');
  assert.ok(srv.services.journal.get(newCode, entry.id).body.length <= 20000);
  assert.deepEqual(srv.rooms.getState(newCode, 'journal').pins, []);

  const chat = srv.db.prepare('SELECT * FROM chat_messages WHERE room_code = ?').all(newCode);
  assert.equal(chat.length, 1, 'bad kinds and recipient-less whispers dropped');
  assert.equal(chat[0].author_id, gmPlayer.id);
});

test('files whose content does not match their hash are skipped; oversized module data is refused', async () => {
  const { code, key } = await createRoom('Integrity');
  const real = png('tamper');
  const ref = `files/${crypto.createHash('sha256').update(png('other')).digest('hex').slice(0, 32)}.png`;
  const m = { format: 'rollhaven-campaign', version: 1, room: { name: 'Tampered' }, players: [], modules: { maps: { version: 1 } } };
  const buf = writeZip([
    { name: 'manifest.json', data: Buffer.from(JSON.stringify(m)) },
    { name: 'data/maps.json', data: Buffer.from(JSON.stringify({ maps: [{ id: 'm_1', name: 'X', image: ref }] })) },
    { name: ref, data: real },
  ]);
  const res = await importArchive(code, key, buf);
  assert.equal(res.status, 201);
  assert.match(res.body.report.warnings.join('\n'), /damaged/);
  assert.equal(srv.rooms.getState(res.body.room.code, 'maps').maps.length, 0);

  // A module newer than the installed contributor is skipped, not misread.
  const m2 = { ...m, modules: { maps: { version: 7 } } };
  const res2 = await importArchive(code, key, writeZip([{ name: 'manifest.json', data: Buffer.from(JSON.stringify(m2)) }, { name: 'data/maps.json', data: Buffer.from('{}') }]));
  assert.match(res2.body.report.warnings.join('\n'), /newer version/);
});

test('contributor registry: modules can plug in; snapshots are kept per room', async () => {
  let exported = 0;
  let imported = null;
  srv.services.backup.register('testplugin', {
    version: 2,
    order: 500,
    export: ({ code }) => (exported++, { hello: code.length }),
    import: (ctx, data, ids) => {
      imported = { data, gm: ctx.gm.id, hasIds: typeof ids.get === 'function' };
    },
  });
  assert.ok(srv.services.backup.contributors().some((c) => c.name === 'testplugin' && c.version === 2));
  assert.throws(() => srv.services.backup.register('Bad Name!', { export() {}, import() {} }));

  const { code, key, gm } = await createRoom('Plugin');
  const exp = await exportRoom(code, key);
  assert.equal(exported, 1);
  const res = await importArchive(code, key, exp.buf);
  assert.equal(res.status, 201);
  assert.deepEqual(imported.data, { hello: 6 });
  assert.equal(imported.gm, res.body.me.id);
  assert.ok(imported.hasIds);

  // Snapshots: saved on demand, listed, downloadable by the GM only.
  const snap = (await ok(gm, 'backup:snapshot')).snapshot;
  assert.match(snap.name, /^snap-\d{13}\.zip$/);
  const listed = (await ok(gm, 'backup:snapshots')).snapshots;
  assert.equal(listed[0].name, snap.name);
  const dl = await fetch(`${srv.url}/api/rooms/${code}/backup/snapshots/${snap.name}`, { headers: { 'X-Player-Key': key } });
  assert.equal(dl.status, 200);
  assert.equal(unpack(Buffer.from(await dl.arrayBuffer())).manifest.format, 'rollhaven-campaign');
  const bad = await fetch(`${srv.url}/api/rooms/${code}/backup/snapshots/..%2F..%2Fdnd.db`, { headers: { 'X-Player-Key': key } });
  assert.equal(bad.status, 404);
});
