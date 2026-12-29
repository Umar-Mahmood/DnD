// F-042 platform hardening: HTTP rate limits, compression, housekeeping
// (orphaned files, storage usage), core room APIs (invoke, deleteRoom, seats),
// health, security headers, socket payload cap, graceful shutdown, logging.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { Writable } from 'node:stream';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import { createRateLimiter } from '../server/core/ratelimit.js';
import { negotiate } from '../server/core/compression.js';
import { createLogger } from '../server/core/log.js';

const quiet = { log() {}, info() {}, warn() {}, error() {}, debug() {} };
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let srv;
let dataDir;
const sockets = [];

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-hardening-'));
  srv = await startServer({ port: 0, host: '127.0.0.1', dataDir, log: quiet });
});

after(async () => {
  for (const s of sockets) s.disconnect();
  await srv?.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function client(url = srv.url) {
  const socket = connect(url, { transports: ['websocket'], forceNew: true, reconnection: false });
  sockets.push(socket);
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', reject);
  });
}
const request = (socket, event, data = {}) => socket.timeout(4000).emitWithAck(event, data);

async function createRoom(base = srv.url, headers = {}) {
  const res = await fetch(`${base}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ roomName: 'Hardening', playerName: 'GM' }),
  });
  return { status: res.status, ...(await res.json()) };
}

async function join(code, name, key, url = srv.url) {
  const socket = await client(url);
  const ack = await request(socket, 'room:join', { code, name, key });
  assert.equal(ack.ok, true, ack.error);
  await request(socket, 'room:sync');
  return { socket, key: key ?? ack.key, me: ack.me };
}

const imageForm = (fields = {}) => {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, String(v));
  form.append('file', new Blob([PNG], { type: 'image/png' }), 'img.png');
  return form;
};
const post = (url, form, key, headers = {}) => fetch(srv.url + url, { method: 'POST', headers: { 'X-Player-Key': key, ...headers }, body: form });

/** Raw GET (no automatic decompression) -> { status, headers, body: Buffer }. */
function rawGet(url, headers = {}, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

const uploadFile = (url) => path.join(dataDir, 'uploads', path.basename(url));
function age(file, ms = 2 * 3600 * 1000) {
  const t = new Date(Date.now() - ms);
  fs.utimesSync(file, t, t);
}

// ------------------------------------------------------------------ rate limits

test('createRateLimiter: fixed window with Retry-After seconds', () => {
  const l = createRateLimiter({ windowMs: 10_000, max: 2 });
  assert.equal(l.hit('a', 0).allowed, true);
  assert.equal(l.hit('a', 1).allowed, true);
  const third = l.hit('a', 2000);
  assert.equal(third.allowed, false);
  assert.equal(third.retryAfter, 8);
  assert.equal(l.hit('b', 2000).allowed, true, 'keys are independent');
  assert.equal(l.hit('a', 10_001).allowed, true, 'a new window opens');
});

test('core /api limits: writes per IP, uploads per player, reads per IP; 429 + Retry-After + JSON', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-hardening-rl-'));
  const s = await startServer({ port: 0, host: '127.0.0.1', dataDir: dir, log: quiet, httpLimits: { write: { max: 4 }, upload: { max: 2 }, read: { max: 3 } } });
  try {
    // Writes, per client address (behind a loopback proxy).
    const statuses = [];
    let limited;
    for (let i = 0; i < 6; i++) {
      const res = await fetch(`${s.url}/api/does-not-exist`, { method: 'POST', headers: { 'X-Forwarded-For': '198.51.100.1' } });
      statuses.push(res.status);
      if (res.status === 429) limited = res;
    }
    assert.deepEqual(statuses, [404, 404, 404, 404, 429, 429]);
    assert.ok(Number(limited.headers.get('retry-after')) > 0);
    assert.deepEqual(await limited.json(), { ok: false, error: 'Too many requests, please slow down' });
    assert.equal((await fetch(`${s.url}/api/does-not-exist`, { method: 'POST', headers: { 'X-Forwarded-For': '198.51.100.2' } })).status, 404, 'other clients unaffected');
    assert.equal((await fetch(`${s.url}/api/does-not-exist`, { method: 'POST' })).status, 404, 'loopback is exempt from per-IP limits');

    // Reads, per IP.
    const reads = [];
    for (let i = 0; i < 4; i++) reads.push((await fetch(`${s.url}/api/health`, { headers: { 'X-Forwarded-For': '198.51.100.3' } })).status);
    assert.deepEqual(reads, [200, 200, 200, 429]);

    // Uploads, per player (applies to local clients too).
    const room = await createRoom(s.url);
    const up = [];
    for (let i = 0; i < 3; i++) {
      const res = await fetch(`${s.url}/api/rooms/${room.room.code}/token-images`, { method: 'POST', headers: { 'X-Player-Key': room.key }, body: imageForm() });
      up.push(res.status);
    }
    assert.deepEqual(up, [201, 201, 429]);
  } finally {
    await s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('room lookups are rate limited per client address', async () => {
  const { room } = await createRoom();
  const statuses = [];
  for (let i = 0; i < 62; i++) statuses.push((await fetch(`${srv.url}/api/rooms/${room.code}`, { headers: { 'X-Forwarded-For': '192.0.2.50' } })).status);
  assert.equal(statuses.filter((x) => x === 200).length, 60);
  assert.equal(statuses.at(-1), 429);
});

test('fog player-view uploads are limited per room', async () => {
  const { room, key } = await createRoom();
  const statuses = [];
  // No map exists: each request fails validation after the limiter, until the limiter answers 429.
  for (let i = 0; i < 31; i++) statuses.push((await post(`/api/rooms/${room.code}/fog/view`, imageForm({ mapId: 'm_nope', rev: 0 }), key)).status);
  assert.equal(statuses.slice(0, 30).includes(429), false);
  assert.equal(statuses[30], 429);
});

// ------------------------------------------------------------------ compression

test('negotiate prefers br, honours q=0', () => {
  assert.equal(negotiate('gzip, deflate, br'), 'br');
  assert.equal(negotiate('gzip'), 'gzip');
  assert.equal(negotiate('br;q=0, gzip;q=0.5'), 'gzip');
  assert.equal(negotiate('identity'), null);
  assert.equal(negotiate(''), null);
});

test('text responses are compressed (br / gzip); images and small bodies are not; conditional GETs still 304', async () => {
  const raw = fs.readFileSync(path.join(process.cwd(), 'public', 'js', 'core', 'app.js'));
  const br = await rawGet(`${srv.url}/js/core/app.js`, { 'Accept-Encoding': 'br, gzip' });
  assert.equal(br.headers['content-encoding'], 'br');
  assert.match(br.headers.vary, /Accept-Encoding/i);
  assert.deepEqual(zlib.brotliDecompressSync(br.body), raw);
  assert.ok(br.body.length < raw.length);

  const gz = await rawGet(`${srv.url}/js/core/app.js`, { 'Accept-Encoding': 'gzip' });
  assert.equal(gz.headers['content-encoding'], 'gzip');
  assert.deepEqual(zlib.gunzipSync(gz.body), raw);

  const plain = await rawGet(`${srv.url}/js/core/app.js`);
  assert.equal(plain.headers['content-encoding'], undefined);
  assert.deepEqual(plain.body, raw);

  // Big JSON (SRD) is compressed; its ETag still yields a 304.
  const srd = await rawGet(`${srv.url}/api/compendium/srd`, { 'Accept-Encoding': 'gzip' });
  assert.equal(srd.headers['content-encoding'], 'gzip');
  assert.ok(Array.isArray(JSON.parse(zlib.gunzipSync(srd.body)).monsters ?? []));
  const again = await rawGet(`${srv.url}/api/compendium/srd`, { 'Accept-Encoding': 'gzip', 'If-None-Match': srd.headers.etag });
  assert.equal(again.status, 304);

  // Small JSON stays plain; so do HEAD requests.
  const health = await rawGet(`${srv.url}/api/rooms/NOPE00`, { 'Accept-Encoding': 'gzip' });
  assert.equal(health.headers['content-encoding'], undefined);
  assert.equal(JSON.parse(health.body).ok, false);
  const head = await rawGet(`${srv.url}/js/core/app.js`, { 'Accept-Encoding': 'gzip' }, 'HEAD');
  assert.equal(head.headers['content-encoding'], undefined);

  // Images pass through untouched.
  const { room, key } = await createRoom();
  const { url } = await (await post(`/api/rooms/${room.code}/token-images`, imageForm(), key)).json();
  const img = await rawGet(srv.url + url, { 'Accept-Encoding': 'br, gzip' });
  assert.equal(img.headers['content-encoding'], undefined);
  assert.deepEqual(img.body, PNG);
});

// ------------------------------------------------------------------ headers & health

test('security headers, no-store API answers and a sandboxed /uploads', async () => {
  const page = await fetch(`${srv.url}/`);
  for (const h of ['content-security-policy', 'x-content-type-options', 'x-frame-options', 'referrer-policy', 'cross-origin-opener-policy', 'permissions-policy']) {
    assert.ok(page.headers.get(h), h);
  }
  assert.match(page.headers.get('content-security-policy'), /form-action 'self'/);
  const api = await fetch(`${srv.url}/api/rooms/NOPE00`);
  assert.equal(api.headers.get('cache-control'), 'no-store');

  const { room, key } = await createRoom();
  const upRes = await post(`/api/rooms/${room.code}/token-images`, imageForm(), key);
  const upBody = await upRes.json();
  assert.equal(upRes.status, 201, JSON.stringify(upBody));
  const img = await fetch(srv.url + upBody.url);
  assert.match(img.headers.get('content-security-policy'), /sandbox/);
});

test('health reports modules, the database and module checks', async () => {
  const res = await fetch(`${srv.url}/api/health`);
  assert.equal(res.status, 200);
  const h = await res.json();
  assert.equal(h.ok, true);
  assert.equal(h.status, 'ok');
  assert.deepEqual(h.failed, []);
  assert.ok(h.modules.includes('housekeeping'));
  assert.equal(h.checks.db.ok, true);
  assert.equal(typeof h.checks.rooms.loaded, 'number');
  assert.equal(h.checks.housekeeping.ok, true);
  assert.ok(h.checks.housekeeping.dirs.includes('uploads'));
  assert.ok(h.checks.housekeeping.dirs.includes('handouts'));
  assert.ok(h.checks.housekeeping.dirs.includes('audio'));
  assert.equal(h.checks.housekeeping.dirs.includes('backups'), false);
  assert.equal(typeof h.uptime, 'number');
});

// ------------------------------------------------------------------ socket payload

test('oversized socket payloads close the connection', async () => {
  const socket = await client();
  const closed = new Promise((resolve) => socket.once('disconnect', resolve));
  socket.emit('chat:send', { text: 'x'.repeat(300 * 1024) });
  assert.match(String(await closed), /transport close|transport error|parse error/);
});

// ------------------------------------------------------------------ core room APIs

test('rooms.invoke runs a handler with client validation (GM check, payload) and a virtual socket', async () => {
  const { room, key } = await createRoom();
  const alice = await join(room.code, 'Alice');
  const r = srv.rooms.getRoom(room.code);
  const gm = [...r.players.values()].find((p) => p.role === 'gm');
  const player = r.players.get(alice.me.id);

  const got = new Promise((resolve) => alice.socket.once('chat:message', resolve));
  const res = await srv.rooms.invoke('chat:send', r, player, { text: 'hello from invoke' });
  assert.equal(typeof res, 'object');
  assert.equal((await got).text, 'hello from invoke');

  await assert.rejects(srv.rooms.invoke('chat:clear', r, player, {}), /permission|GM|allowed/i, 'GM-only handlers refuse players');
  await srv.rooms.invoke('chat:clear', room.code, gm, {}); // a room code works too
  await assert.rejects(srv.rooms.invoke('no:such:event', r, gm, {}), /not registered/);
  assert.equal(srv.rooms.hasHandler('chat:send'), true);
  assert.equal(srv.rooms.hasHandler('no:such:event'), false);
  void key;
});

test('seats: addSeat makes an unclaimable identity; resetPlayerKey issues a working key and revokes the old', async () => {
  const { room } = await createRoom();
  const seat = srv.rooms.addSeat(room.code, 'Borin');
  assert.equal(seat.role, 'player');
  const twin = srv.rooms.addSeat(room.code, 'borin');
  assert.equal(twin.name, 'borin (2)', 'names stay unique');
  assert.equal(srv.rooms.addSeat(room.code, '').name, 'Player', 'bad names fall back');

  const k1 = srv.rooms.resetPlayerKey(room.code, seat.id);
  const a = await join(room.code, 'Borin', k1);
  assert.equal(a.me.id, seat.id);
  const k2 = srv.rooms.resetPlayerKey(room.code, seat.id);
  assert.equal(srv.rooms.authenticate(room.code, k1), null, 'old key revoked');
  assert.equal(srv.rooms.authenticate(room.code, k2).id, seat.id);
  assert.throws(() => srv.rooms.resetPlayerKey(room.code, 'p_nobody'), /not found/i);
});

test('rooms.deleteRoom: refuses occupied rooms, wipes rows, disconnects, emits room:deleted, modules forget the room', async () => {
  const { room, key } = await createRoom();
  const code = room.code;
  const gm = await join(code, 'GM', key);
  const sheet = await request(gm.socket, 'sheets:create', { name: 'Doomed', data: {}, ownerId: null });
  assert.equal(sheet.ok, true, sheet.error);
  assert.equal(srv.services.sheets.list?.(code)?.length ?? 1, 1);

  assert.equal(srv.rooms.deleteRoom(code), false, 'someone is connected');
  const seen = new Promise((resolve) => srv.events.once('room:deleted', resolve));
  const told = new Promise((resolve) => gm.socket.once('room:deleted', resolve));
  const gone = new Promise((resolve) => gm.socket.once('disconnect', resolve));
  assert.equal(srv.rooms.deleteRoom(code, { force: true }), true);
  assert.equal((await seen).roomCode, code);
  assert.equal((await told).code, code);
  await gone;
  assert.equal(srv.rooms.getRoom(code), null);
  for (const t of ['room_state', 'room_players', 'sheets']) {
    assert.equal(srv.db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE room_code = ?`).get(code).n, 0, t);
  }
  assert.equal((await fetch(`${srv.url}/api/rooms/${code}`)).status, 404);
  assert.equal(srv.rooms.deleteRoom('../etc'), false, 'invalid codes are ignored');
});

// ------------------------------------------------------------------ housekeeping

/** A room with a file referenced by each kind of module data, plus orphans. */
async function storageFixture() {
  const { room, key } = await createRoom();
  const code = room.code;
  const gm = await join(code, 'GM', key);
  const up = async (route, fields) => (await (await post(route, imageForm(fields), key)).json());

  const map = (await up(`/api/rooms/${code}/maps`, { name: 'Keep', activate: 'true' })).map;
  const tokenImage = (await up(`/api/rooms/${code}/token-images`)).url;
  const tok = await request(gm.socket, 'token:add', { name: 'Hero', image: tokenImage, x: 0, y: 0 });
  assert.equal(tok.ok, true, tok.error);

  // Fog view: a revision must exist before a view can be uploaded.
  await request(gm.socket, 'fog:dims', { mapId: map.id, w: 100, h: 100 });
  await request(gm.socket, 'fog:op', { mapId: map.id, op: { t: 'rect', m: 'r', x: 0, y: 0, w: 10, h: 10 } });
  const fogRec = srv.rooms.getState(code, 'fog');
  const rev = JSON.stringify(fogRec).match(/"rev":(\d+)/)?.[1] ?? '1';
  const view = await post(`/api/rooms/${code}/fog/view`, imageForm({ mapId: map.id, rev }), key);
  assert.equal(view.status, 201, await view.clone().text());
  const fogView = JSON.stringify(srv.rooms.getState(code, 'fog')).match(/\/uploads\/[A-Za-z0-9_-]+\.(?:png|webp|jpg)/)[0];

  // A sheet that mentions an upload (e.g. a portrait URL in its notes): the data scan keeps it.
  const portrait = (await up(`/api/rooms/${code}/token-images`)).url;
  const sheet = await request(gm.socket, 'sheets:create', { name: 'NPC', data: { notes: `portrait ${portrait}` }, ownerId: null });
  assert.equal(sheet.ok, true, sheet.error);

  // Handout image in the private handouts folder.
  const handout = await request(gm.socket, 'handouts:create', { title: 'Letter' });
  assert.equal(handout.ok, true, handout.error);
  const hres = await post(`/api/rooms/${code}/handouts/${handout.handout.id}/image`, imageForm(), key);
  assert.equal(hres.status, 201, await hres.clone().text());
  const handoutFile = JSON.parse(srv.db.prepare('SELECT data FROM handouts WHERE id = ?').get(handout.handout.id).data).image.file;

  // Orphans: an upload nobody references (e.g. a request that died after the
  // write; token portraits are tracked by the tokens module's own ledger), and
  // one in the handouts folder.
  const orphan = `/uploads/Orph${Math.random().toString(36).slice(2, 14).padEnd(12, 'x')}.png`;
  fs.writeFileSync(uploadFile(orphan), PNG);
  const privateOrphan = path.join(dataDir, 'handouts', 'OrphanOrphanOrphan01.png');
  fs.writeFileSync(privateOrphan, PNG);
  // A backup snapshot folder is never swept.
  const snap = path.join(dataDir, 'backups', code, 'snap-0000000000000.zip');
  fs.mkdirSync(path.dirname(snap), { recursive: true });
  fs.writeFileSync(snap, 'zip');

  return {
    code, key, gm,
    kept: { map: uploadFile(map.url), token: uploadFile(tokenImage), fog: uploadFile(fogView), sheet: uploadFile(portrait), handout: path.join(dataDir, 'handouts', handoutFile) },
    orphan: uploadFile(orphan), privateOrphan, snap,
  };
}

test('sweep: referenced files (map, token, fog view, sheet, handout) survive; old orphans go; young ones and backups stay', async () => {
  const f = await storageFixture();
  srv.rooms.flush();
  const all = [...Object.values(f.kept), f.orphan, f.privateOrphan];
  for (const file of all) assert.ok(fs.existsSync(file), file);

  // Young files are protected by the grace period.
  let r = await srv.services.housekeeping.sweep({ dryRun: false });
  assert.equal(r.ok, true, r.error);
  for (const file of all) assert.ok(fs.existsSync(file), `young ${file}`);

  for (const file of [...all, f.snap]) age(file);
  // Dry run: reported, nothing deleted.
  r = await srv.services.housekeeping.sweep({ dryRun: true });
  assert.equal(r.dryRun, true);
  assert.ok(r.orphans.includes(`uploads/${path.basename(f.orphan)}`), JSON.stringify({ r, o: f.orphan }));
  assert.ok(r.orphans.includes(`handouts/${path.basename(f.privateOrphan)}`), JSON.stringify(r));
  for (const file of all) assert.ok(fs.existsSync(file), `dry run kept ${file}`);

  r = await srv.services.housekeeping.sweep({ dryRun: false });
  assert.ok(r.deleted >= 2);
  assert.equal(fs.existsSync(f.orphan), false, 'orphan upload deleted');
  assert.equal(fs.existsSync(f.privateOrphan), false, 'orphan handout image deleted');
  for (const [kind, file] of Object.entries(f.kept)) assert.ok(fs.existsSync(file), `${kind} file kept`);
  assert.ok(fs.existsSync(f.snap), 'backup snapshots are never swept');
});

test('a failing reference source aborts the sweep; only data-dir subfolders (not backups/) can be registered', async () => {
  const hk = srv.services.housekeeping;
  const { room, key } = await createRoom();
  const orphan = path.join(dataDir, 'uploads', 'PinnedOrphan0001.png');
  fs.writeFileSync(orphan, PNG);
  void key;
  age(orphan);
  hk.registerRefs('broken-test-source', () => {
    throw new Error('db offline');
  });
  try {
    const r = await hk.sweep({ dryRun: false });
    assert.equal(r.ok, false);
    assert.match(r.error, /broken-test-source/);
    assert.ok(fs.existsSync(orphan), 'nothing deleted');
  } finally {
    hk.registerRefs('broken-test-source', () => []);
  }
  // Registered references keep a file even when no data mentions it.
  hk.registerRefs('pin-test-source', () => [{ file: `/uploads/${path.basename(orphan)}`, room: room.code }]);
  await hk.sweep({ dryRun: false });
  assert.ok(fs.existsSync(orphan), 'kept by a registered reference');
  hk.registerRefs('pin-test-source', () => []);

  assert.throws(() => hk.registerRefs('x', () => [], { dir: os.tmpdir() }), /inside the data dir/);
  assert.throws(() => hk.registerRefs('x', () => [], { dir: path.join(dataDir, 'backups') }), /backups/);
  assert.throws(() => hk.registerRefs('x', () => [], { dir: dataDir }), /inside the data dir/);
});

test('GM storage usage per room, and the GM clean-up action', async () => {
  const f = await storageFixture();
  const usage = await request(f.gm.socket, 'housekeeping:usage');
  assert.equal(usage.ok, true, usage.error);
  assert.ok(usage.usage.files >= 5, JSON.stringify(usage.usage));
  assert.ok(usage.usage.dirs.uploads.files >= 4);
  assert.equal(usage.usage.dirs.handouts.files, 1);
  assert.equal(usage.usage.bytes, Object.values(usage.usage.dirs).reduce((n, d) => n + d.bytes, 0));

  const alice = await join(f.code, 'Alice');
  assert.equal((await request(alice.socket, 'housekeeping:usage')).ok, false, 'GM only');

  const sweep = await request(f.gm.socket, 'housekeeping:sweep');
  assert.equal(sweep.ok, true, sweep.error);
  assert.equal(sweep.result.ok, true);
  assert.equal(typeof sweep.usage.bytes, 'number');
  const again = await request(f.gm.socket, 'housekeeping:sweep');
  assert.equal(again.ok, false, 'server-wide cooldown');
  assert.match(again.error, /few minutes/);
});

test('deleting a room releases the files only it used (others are kept)', async () => {
  const a = await createRoom();
  const b = await createRoom();
  const upA = (await (await post(`/api/rooms/${a.room.code}/token-images`, imageForm(), a.key)).json()).url;
  const upB = (await (await post(`/api/rooms/${b.room.code}/token-images`, imageForm(), b.key)).json()).url;
  // Room A uses its own file and room B's file; room B uses its own.
  srv.rooms.setState(a.room.code, 'test-refs', { urls: [upA, upB] });
  srv.rooms.setState(b.room.code, 'test-refs', { urls: [upB] });
  srv.rooms.flush();
  assert.equal(srv.rooms.deleteRoom(a.room.code), true);
  await sleep(150);
  assert.equal(fs.existsSync(uploadFile(upA)), false, 'only A used it: deleted');
  assert.ok(fs.existsSync(uploadFile(upB)), 'B still uses it: kept');
});

// ------------------------------------------------------------------ shutdown

test('graceful shutdown flushes unsaved state, refuses new work and calls service flush hooks', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-hardening-stop-'));
  try {
    const s = await startServer({ port: 0, host: '127.0.0.1', dataDir: dir, log: quiet });
    const { room } = await createRoom(s.url);
    s.rooms.setState(room.code, 'test-unsaved', { v: 42 }); // debounced, not yet written
    let shutdownEvent = false;
    s.events.on('server:shutdown', () => (shutdownEvent = true));
    const flushed = [];
    s.services.testFlush = { flush: (code) => flushed.push(code) };
    const socket = await client(s.url);
    await request(socket, 'room:join', { code: room.code, name: 'Late' });
    const told = new Promise((resolve) => socket.once('server:shutdown', resolve));
    const closing = s.close();
    assert.equal((await told).reconnect, true);
    await closing;
    assert.equal(shutdownEvent, true);
    assert.ok(flushed.includes(room.code), 'service flush(code) called for loaded rooms');

    const s2 = await startServer({ port: 0, host: '127.0.0.1', dataDir: dir, log: quiet });
    assert.deepEqual(s2.rooms.getState(room.code, 'test-unsaved'), { v: 42 });
    await s2.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ logging

test('structured logger: JSON lines with module tag, fields and error', () => {
  const lines = [];
  const sink = new Writable({ write(chunk, _enc, cb) { lines.push(chunk.toString()); cb(); } });
  const log = createLogger({ format: 'json', level: 'info', out: sink, err: sink });
  log.debug('[x] hidden');
  log.info('[rooms] created', { code: 'ABC123' });
  log.error('[http] request failed', new Error('boom'));
  assert.equal(lines.length, 2, 'debug below level is dropped');
  const a = JSON.parse(lines[0]);
  assert.equal(a.level, 'info');
  assert.equal(a.module, 'rooms');
  assert.equal(a.msg, 'created');
  assert.equal(a.code, 'ABC123');
  const b = JSON.parse(lines[1]);
  assert.equal(b.err.message, 'boom');
  assert.ok(b.t);
  const text = [];
  const tlog = createLogger({ format: 'text', out: new Writable({ write(c, _e, cb) { text.push(c.toString()); cb(); } }) });
  tlog.info('[dnd] ready');
  assert.match(text[0], /INFO {2}\[dnd\] ready/);
});
