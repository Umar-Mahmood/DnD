// QA sweep #2: integration regressions found between sheetlink v2, lighting,
// combat, combat log, backup, accounts/seat links and map library.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import { writeZip, readZip } from '../server/modules/backup/zip.js';

const quiet = { log() {}, info() {}, warn() {}, error() {} };
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
let srv;
let dataDir;
const clients = [];

before(async () => {
  process.env.ACCOUNTS_SCRYPT_N = '4096'; // fast hashes (production: 2^15)
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-qa2-'));
  srv = await startServer({ port: 0, host: '127.0.0.1', dataDir, log: quiet });
});
after(async () => {
  delete process.env.ACCOUNTS_SCRYPT_N;
  for (const c of clients) c.disconnect();
  await srv?.close();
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
const request = (socket, event, data = {}) => socket.timeout(4000).emitWithAck(event, data);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function ok(socket, event, data) {
  const res = await request(socket, event, data);
  assert.equal(res.ok, true, `${event}: ${res.error}`);
  return res;
}

async function createRoom(name = 'QA2') {
  const res = await fetch(`${srv.url}/api/rooms`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ roomName: name, playerName: 'DM' }) });
  const { room, key } = await res.json();
  const gm = await client();
  await ok(gm, 'room:join', { code: room.code, name: 'DM', key });
  await ok(gm, 'room:sync');
  return { code: room.code, key, gm };
}
async function join(code, name, key) {
  const s = await client();
  const j = await ok(s, 'room:join', { code, name, key });
  await ok(s, 'room:sync');
  s.me = j.me;
  s.key = j.key ?? key;
  return s;
}
async function uploadMap(code, key, name = 'Map') {
  const form = new FormData();
  form.append('file', new Blob([PNG], { type: 'image/png' }), 'map.png');
  form.append('name', name);
  form.append('activate', 'true');
  const res = await fetch(`${srv.url}/api/rooms/${code}/maps`, { method: 'POST', headers: { 'X-Player-Key': key }, body: form });
  const body = await res.json();
  assert.equal(body.ok, true, body.error);
  return body.map;
}
async function exportRoom(code, key) {
  const res = await fetch(`${srv.url}/api/rooms/${code}/backup?chat=1`, { headers: { 'X-Player-Key': key } });
  assert.equal(res.status, 200);
  return Buffer.from(await res.arrayBuffer());
}
async function importRoom(code, key, buf) {
  const form = new FormData();
  form.append('file', new Blob([buf], { type: 'application/zip' }), 'backup.zip');
  const res = await fetch(`${srv.url}/api/rooms/${code}/backup/import`, { method: 'POST', headers: { 'X-Player-Key': key }, body: form });
  return { status: res.status, body: await res.json() };
}
/** Re-pack an archive after `edit(data)` changed module documents in place. */
function repack(buf, edit) {
  const zip = readZip(buf);
  const manifest = JSON.parse(zip.read('manifest.json'));
  const data = {};
  for (const [name, meta] of Object.entries(manifest.modules)) data[name] = JSON.parse(zip.read(meta.file));
  edit(data, manifest);
  const entries = [{ name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest)) }];
  for (const [name, meta] of Object.entries(manifest.modules)) entries.push({ name: meta.file, data: Buffer.from(JSON.stringify(data[name])) });
  for (const n of zip.names) if (n.startsWith('files/')) entries.push({ name: n, data: zip.read(n) });
  return writeZip(entries);
}

test('HP changes on a private NPC sheet send nothing to players (no sheets:removed side channel)', async () => {
  const { code, key, gm } = await createRoom();
  await uploadMap(code, key);
  const alice = await join(code, 'Alice');
  const srd = await (await fetch(`${srv.url}/api/compendium/srd`)).json();
  const goblin = srd.monsters.find((m) => m.name === 'Goblin').id;
  const sp = await ok(gm, 'compendium:spawn', { id: goblin, x: 100, y: 100, count: 1, layer: 'gm', sheet: true });
  await wait(100);
  alice.seen.length = 0;
  // Damage through the token (sheetlink mirrors it into the private auto sheet) and directly.
  await ok(gm, 'tokenstatus:adjust', { id: sp.tokens[0].id, delta: -3 });
  await wait(150);
  const sheetEvents = alice.seen.filter((e) => e.event.startsWith('sheets:'));
  assert.deepEqual(sheetEvents, [], 'players get no sheet events for a private NPC sheet');
});

test('a seat link may rejoin without a name and keeps the seat name; a newcomer still needs one', async () => {
  const { code } = await createRoom();
  const alice = await join(code, 'Alice');
  alice.disconnect();
  const again = await client();
  const j = await ok(again, 'room:join', { code, key: alice.key });
  assert.equal(j.me.id, alice.me.id);
  assert.equal(j.me.name, 'Alice');
  const stranger = await client();
  const bad = await request(stranger, 'room:join', { code });
  assert.equal(bad.ok, false, 'a new seat still needs a name');
});

test('hostile archive into a room with lighting + combat log data: sanitised, one open fight at most, new fights are new encounters', async () => {
  const { code, key, gm } = await createRoom('Hostile source');
  const map = await uploadMap(code, key, 'Vault');
  await ok(gm, 'fog:enable', { mapId: map.id, enabled: false });
  await ok(gm, 'lighting:walls:add', { mapId: map.id, walls: [{ x1: 300, y1: 0, x2: 300, y2: 600, t: 'wall' }, { x1: 0, y1: 300, x2: 200, y2: 300, t: 'door' }] });
  await ok(gm, 'lighting:settings', { mapId: map.id, enabled: true });
  const alice = await join(code, 'Alice');
  const at = (await ok(alice, 'token:add', { name: 'Aria', x: 100, y: 100 })).token;
  const ot = (await ok(gm, 'token:add', { name: 'Ogre', x: 150, y: 100 })).token;
  await ok(gm, 'tokenstatus:set', { id: at.id, hp: 20, max: 20 });
  await ok(gm, 'initiative:start', { tokenIds: [at.id, ot.id] });
  await ok(gm, 'tokenstatus:adjust', { id: at.id, delta: -4 });
  await ok(gm, 'initiative:end');
  await wait(100);
  assert.equal(srv.services.combatlog.list(code).length, 1);

  const evil = repack(await exportRoom(code, key), (data) => {
    const lm = Object.values(data.lighting.maps)[0];
    lm.walls.push(
      { id: 'w_huge', x1: 1e12, y1: -1e12, x2: 5, y2: 5, t: 'wall' },
      { id: 'w_nan', x1: 'NaN', y1: null, x2: {}, y2: [], t: 'wall' },
      { id: 'w_type', x1: 0, y1: 0, x2: 10, y2: 10, t: '<script>', s: 'wide-open' },
      { __proto__: { polluted: true }, x1: 1, y1: 1, x2: 2, y2: 2 }
    );
    for (let i = 0; i < 2100; i++) lm.walls.push({ id: `w_${i}`, x1: i, y1: 0, x2: i, y2: 10, t: 'wall' });
    lm.enabled = 'yes';
    data.lighting.explored = [{ mapId: Object.keys(data.lighting.maps)[0], playerId: 'p_nobody', data: { tiles: { '../../x': 'AAAA', '0,0': 'not base64!!' }, known: ['w_huge'], cell: 1e9 } }];
    const enc = data.combatlog.encounters[0];
    const base = JSON.parse(JSON.stringify(enc));
    // Three "open" encounters with future timestamps, weird kinds and fields.
    data.combatlog.encounters = [0, 1, 2].map((n) => ({
      ...JSON.parse(JSON.stringify(base)),
      id: `cl_evil${n}`,
      title: n === 0 ? '<img src=x onerror=alert(1)>' : `Evil ${n}`,
      startedAt: Date.now() + 1e9 + n,
      endedAt: null,
      tokens: { ...base.tokens, t_ghost: { name: 'Ghost', image: '../../../etc/passwd', size: 1e9, color: 'red;background:url(x)' } },
      events: [...base.events.map((e) => ({ ...e, t: 1e15 })), { k: 'pwn', t: 1 }, { k: 'hp', tgt: 't_ghost', dmg: 'lots', seen: ['p_x', 42, { a: 1 }], msg: 'secret' }],
      frames: [{ toks: [{ id: 't_ghost', x: 1e9, y: 'x', hp: -5 }] }],
    }));
  });
  const res = await importRoom(code, key, evil);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal({}.polluted, undefined, 'no prototype pollution');
  const nc = res.body.room.code;

  // Lighting: clamped, capped, typed.
  const L = srv.rooms.getState(nc, 'lighting', null);
  const lm = Object.values(L.maps)[0];
  assert.equal(lm.enabled, false, 'non-boolean enabled is off');
  assert.ok(lm.walls.length <= 2000, 'wall cap');
  for (const w of lm.walls) {
    for (const c of ['x1', 'y1', 'x2', 'y2']) assert.ok(Number.isFinite(w[c]) && Math.abs(w[c]) <= 100000, `${c} clamped`);
    assert.ok(['wall', 'door', 'secret', 'window', 'oneway', 'illusion'].includes(w.t));
  }

  // Combat log: at most one open encounter (none here: the restored tracker is not running).
  const rows = srv.db.prepare('SELECT ended_at, data FROM combatlog_encounters WHERE room_code = ?').all(nc);
  assert.equal(rows.length, 3);
  assert.equal(rows.filter((r) => r.ended_at === null).length, 0, 'stale open encounters are closed on import');
  for (const r of rows) {
    const e = JSON.parse(r.data);
    assert.ok(e.startedAt <= Date.now() && e.events.every((x) => x.t <= Date.now()), 'no future timestamps');
    assert.ok(!e.events.some((x) => x.k === 'pwn' || 'msg' in x), 'unknown kinds and fields dropped');
    for (const m of Object.values(e.tokens)) assert.ok(!m.image || /^\/uploads\/[A-Za-z0-9_-]+\.(png|jpe?g|webp)$/.test(m.image), `safe image ${m.image}`);
  }

  // The restored room works: a new fight is recorded as a NEW encounter.
  const gm2 = await join(nc, 'DM', res.body.key);
  const toks = Object.values(srv.rooms.getState(nc, 'tokens', {}));
  const aria = toks.find((t) => t.name === 'Aria');
  await ok(gm2, 'initiative:start', { tokenIds: toks.map((t) => t.id) });
  await ok(gm2, 'tokenstatus:adjust', { id: aria.id, delta: -2 });
  const liveId = srv.services.combatlog.liveId(nc);
  assert.ok(liveId && !rows.some((r) => JSON.parse(r.data).id === liveId), 'live encounter is a fresh one');
  await ok(gm2, 'initiative:end');
  assert.equal(srv.services.combatlog.list(nc).length, 4);
});

test('a running fight in the archive stays open once and is resumed by the restored tracker', async () => {
  const { code, key, gm } = await createRoom('Mid-fight');
  await uploadMap(code, key);
  const t = (await ok(gm, 'token:add', { name: 'Bandit', x: 50, y: 50 })).token;
  await ok(gm, 'tokenstatus:set', { id: t.id, hp: 10, max: 10 });
  await ok(gm, 'initiative:start', { tokenIds: [t.id] });
  await ok(gm, 'tokenstatus:adjust', { id: t.id, delta: -1 });
  const res = await importRoom(code, key, await exportRoom(code, key));
  assert.equal(res.status, 201);
  const nc = res.body.room.code;
  const rows = srv.db.prepare('SELECT id, ended_at FROM combatlog_encounters WHERE room_code = ?').all(nc);
  assert.equal(rows.filter((r) => r.ended_at === null).length, 1);
  await join(nc, 'DM', res.body.key); // onSync resumes it
  assert.equal(srv.services.combatlog.liveId(nc), rows[0].id);
  await ok(gm, 'initiative:end');
});

test('GM map state flags library scenes (grid known, no grid-detection prompt); players never see it', async () => {
  const { code, key, gm } = await createRoom('Library');
  const alice = await join(code, 'Alice');
  const lib = await (await fetch(`${srv.url}/api/maplibrary`)).json();
  assert.ok(lib.starters.length > 0);
  // Mark a map as library-sourced the way maplibrary does (rendering starters is slow in tests).
  const map = await uploadMap(code, key, 'From library');
  srv.services.maps.update(code, (s) => {
    s.maps.find((m) => m.id === map.id).libHash = 'abc123';
  });
  gm.seen.length = 0;
  alice.seen.length = 0;
  srv.services.maps.refresh(code);
  await wait(100);
  const gmState = gm.seen.filter((e) => e.event === 'map:state').at(-1)?.data;
  const plState = alice.seen.filter((e) => e.event === 'map:state').at(-1)?.data;
  assert.equal(gmState?.active?.lib, true);
  assert.equal(plState?.active?.lib, undefined);
  assert.ok(!JSON.stringify(alice.seen).includes('abc123'));
});

test('leak sweep with vision: a creature behind a wall attacks, is caught in an AoE and dies; players and spectators learn nothing about it', async () => {
  const { code, key, gm } = await createRoom('Behind the wall');
  const map = await uploadMap(code, key, 'Corridor');
  await ok(gm, 'fog:enable', { mapId: map.id, enabled: false });
  await ok(gm, 'lighting:dims', { mapId: map.id, w: 2000, h: 1000 });
  await ok(gm, 'lighting:walls:add', { mapId: map.id, walls: [{ x1: 400, y1: -5000, x2: 400, y2: 5000, t: 'wall' }] });
  await ok(gm, 'lighting:settings', { mapId: map.id, enabled: true, light: 'bright' });
  const alice = await join(code, 'Alice');
  const bob = await join(code, 'Bob');
  const inv = await ok(gm, 'spectator:invite:create', {});
  const spec = await client();
  await ok(spec, 'spectator:join', { token: inv.invite.token });
  await ok(spec, 'room:sync');
  const at = (await ok(alice, 'token:add', { name: 'Aria', x: 105, y: 105 })).token;
  const bt = (await ok(bob, 'token:add', { name: 'Brom', x: 175, y: 105 })).token;
  const srd = await (await fetch(`${srv.url}/api/compendium/srd`)).json();
  const sp = await ok(gm, 'compendium:spawn', { id: srd.monsters.find((m) => m.name === 'Goblin').id, x: 700, y: 105, count: 1, layer: 'tokens', hidden: false, sheet: true });
  const gob = sp.tokens[0];
  await ok(gm, 'token:update', { id: gob.id, name: 'WALLGOBLIN' });
  await ok(gm, 'tokenstatus:set', { id: at.id, hp: 30, max: 30 });
  await ok(gm, 'tokenstatus:set', { id: gob.id, show: 'all' });
  await ok(gm, 'initiative:start', { tokenIds: [at.id, bt.id, gob.id] });
  await ok(gm, 'initiative:roll', {});
  const opts = await ok(gm, 'combat:options', { tokenId: gob.id });
  const atk = await ok(gm, 'combat:attack', { attackerId: gob.id, targetIds: [at.id], attackId: opts.attacks[0].id });
  await ok(gm, 'combat:resolve', { messageId: atk.messageId, tokenId: at.id, hit: true });
  await ok(gm, 'combat:apply', { messageId: atk.messageId, tokenId: at.id });
  // A huge sphere on the wall catches both sides.
  const tpl = await ok(gm, 'measure:template:add', { shape: 'sphere', x: 400, y: 105, size: 60 });
  const sv = await ok(gm, 'combat:save', { templateId: tpl.template?.id ?? tpl.id, ability: 'dex', dc: 30, damage: '1d1+99', damageType: 'fire', half: false, label: 'Inferno' });
  assert.ok(sv.message.card.targets.some((t) => t.tokenId === gob.id), 'the goblin is in the area');
  await ok(gm, 'combat:roll', { messageId: sv.messageId, npcs: true });
  await ok(gm, 'combat:applyAll', { messageId: sv.messageId });
  await ok(gm, 'token:move', { id: gob.id, x: 800, y: 300 });
  await ok(gm, 'initiative:next');
  await ok(gm, 'initiative:next');
  await ok(gm, 'initiative:end');
  await wait(200);
  const encs = (await ok(gm, 'combatlog:list')).encounters;
  await ok(gm, 'combatlog:share', { id: encs[0].id, shared: true });
  await ok(alice, 'combatlog:get', { id: encs[0].id });
  await ok(spec, 'combatlog:get', { id: encs[0].id });
  await wait(100);
  for (const [who, s] of [['Alice', alice], ['Bob', bob], ['spectator', spec]]) {
    const text = JSON.stringify(s.seen);
    for (const secret of ['WALLGOBLIN', 'Goblin', gob.id, sp.tokens[0].sheetId].filter(Boolean)) assert.ok(!text.includes(secret), `${who} received ${secret}`);
  }
  // ...but the players did learn about their own side of the fight.
  assert.ok(JSON.stringify(alice.seen).includes('Inferno'));
});

test('ban bypass: a banned seat cannot be re-opened through its account, and the banned account gets no new seat', async () => {
  const { code, gm } = await createRoom('Ban hammer');
  const mallory = await join(code, 'Mallory');
  const u = `mal_${Date.now().toString(36)}`;
  const signup = await fetch(`${srv.url}/api/accounts/signup`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: u, password: 'correct horse battery' }) });
  assert.equal(signup.status, 201);
  const cookie = signup.headers.get('set-cookie').split(';')[0];
  const { csrf } = await signup.json();
  const h = { 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': csrf };
  const claim = await (await fetch(`${srv.url}/api/accounts/tables/claim`, { method: 'POST', headers: h, body: JSON.stringify({ seats: [{ code, key: mallory.key }] }) })).json();
  assert.equal(claim.claimed.length, 1);
  await ok(gm, 'roomsecurity:ban', { playerId: mallory.me.id });
  const open = await fetch(`${srv.url}/api/accounts/tables/${code}/open`, { method: 'POST', headers: h, body: '{}' });
  assert.notEqual(open.status, 200, 'the account cannot hand out the banned seat');
  // The old key no longer works either.
  const again = await client();
  assert.equal((await request(again, 'room:join', { code, key: mallory.key, name: 'Mallory' })).me?.id === mallory.me.id, false);
});
