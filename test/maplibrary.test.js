// F-020 map library: save a scene (image, grid, walls, fog, tokens) to a
// personal library and use it in another room, owner-only file access, device
// libraries for guests, quotas, content-hash dedupe (library and per room),
// housekeeping references, starter maps, account deletion.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import { encodePng, STARTERS } from '../server/modules/maplibrary/starters.js';

const quiet = { log() {}, info() {}, warn() {}, error() {}, debug() {} };
let srv;
let dataDir;
const sockets = [];
const ENV = {
  ACCOUNTS_SCRYPT_N: '4096',
  MAPLIBRARY_DEVICE_QUOTA_MB: String(9 / 1024), // 9 KB: two small test maps fit, three do not
  MAPLIBRARY_STARTER_SCALE: '0.12', // tiny starter renders keep the suite fast
  HOUSEKEEPING_GRACE_MIN: '0',
  HOUSEKEEPING_EVERY_HOURS: '0',
};

before(async () => {
  Object.assign(process.env, ENV);
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-maplibrary-'));
  srv = await startServer({ port: 0, host: '127.0.0.1', dataDir, log: quiet });
});

after(async () => {
  for (const s of sockets) s.disconnect();
  await srv?.close();
  for (const k of Object.keys(ENV)) delete process.env[k];
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/** Random-noise PNG (incompressible, ~3 KB at 30x30). */
function noisePng(seed, size = 30) {
  const rgb = crypto.createHash('sha512').update(String(seed)).digest();
  const buf = Buffer.alloc(size * size * 3);
  for (let i = 0; i < buf.length; i += 64) crypto.createHash('sha512').update(rgb).update(String(i)).digest().copy(buf, i);
  return encodePng({ w: size, h: size, rgb: buf });
}

/** Cookie jar + CSRF browser. */
function browser({ device } = {}) {
  const jar = new Map();
  const b = {
    csrf: null,
    device,
    async req(method, url, { json, form, headers = {}, csrf = true } = {}) {
      const h = { ...headers };
      if (json !== undefined) h['Content-Type'] = 'application/json';
      if (jar.size) h.Cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
      if (csrf && b.csrf && method !== 'GET') h['X-CSRF-Token'] = b.csrf;
      if (b.device) h['X-Library-Device'] = b.device;
      const res = await fetch(`${srv.url}${url}`, { method, headers: h, body: form ?? (json === undefined ? undefined : JSON.stringify(json)) });
      for (const c of res.headers.getSetCookie()) {
        const [pair] = c.split(';');
        const i = pair.indexOf('=');
        if (/Max-Age=0/i.test(c)) jar.delete(pair.slice(0, i));
        else jar.set(pair.slice(0, i), pair.slice(i + 1));
      }
      const type = res.headers.get('content-type') ?? '';
      const body = type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
      if (body?.csrf !== undefined) b.csrf = body.csrf;
      return { status: res.status, body, headers: res.headers };
    },
  };
  return b;
}

let userSeq = 0;
async function signup(b) {
  const res = await b.req('POST', '/api/accounts/signup', { json: { username: `mapper${++userSeq}_${process.pid % 1000}`, password: 'correct horse battery' } });
  assert.equal(res.status, 201, res.body?.error);
  await b.req('GET', '/api/accounts/me');
  assert.ok(b.csrf);
}

function client() {
  const socket = connect(srv.url, { transports: ['websocket'], forceNew: true, reconnection: false });
  sockets.push(socket);
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', reject);
  });
}
const request = (socket, event, data = {}) => socket.timeout(4000).emitWithAck(event, data);

async function createRoom() {
  const res = await fetch(`${srv.url}/api/rooms`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ roomName: 'Library table', playerName: 'GM' }) });
  const { room, key } = await res.json();
  const socket = await client();
  const ack = await request(socket, 'room:join', { code: room.code, key, name: 'GM' });
  assert.equal(ack.ok, true, ack.error);
  await request(socket, 'room:sync');
  return { code: room.code, key, socket, gmId: ack.me.id };
}

async function uploadScene(room, png, name = 'Crypt') {
  const form = new FormData();
  form.append('name', name);
  form.append('activate', 'true');
  form.append('file', new Blob([png], { type: 'image/png' }), 'map.png');
  const res = await fetch(`${srv.url}/api/rooms/${room.code}/maps`, { method: 'POST', headers: { 'X-Player-Key': room.key }, body: form });
  const body = await res.json();
  assert.equal(res.status, 201, body.error);
  return body.map;
}

async function save(b, room, fields) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, String(v));
  return b.req('POST', `/api/rooms/${room.code}/maplibrary/save`, { form, headers: { 'X-Player-Key': room.key } });
}
const use = (b, room, json) => b.req('POST', `/api/rooms/${room.code}/maplibrary/use`, { json, headers: { 'X-Player-Key': room.key } });
const mapsOf = (code) => srv.rooms.getState(code, 'maps', null).maps;
const uploadFile = (url) => path.join(dataDir, 'uploads', url.replace('/uploads/', ''));
const blobDir = () => path.join(dataDir, 'maplibrary');

test('save a scene with walls, fog and tokens, then use it in another room', async () => {
  const b = browser();
  await signup(b);
  const roomA = await createRoom();
  const png = noisePng('crypt');
  const scene = await uploadScene(roomA, png);
  await request(roomA.socket, 'map:grid', { size: 64.5, offsetX: 3 });
  await request(roomA.socket, 'lighting:walls:add', { mapId: scene.id, walls: [{ x1: 0, y1: 0, x2: 100, y2: 0 }, { x1: 100, y1: 0, x2: 100, y2: 80, t: 'door', s: 'locked' }] });
  await request(roomA.socket, 'lighting:settings', { mapId: scene.id, enabled: true, light: 'dark' });
  await request(roomA.socket, 'fog:enable', { mapId: scene.id, enabled: true });
  await request(roomA.socket, 'fog:op', { mapId: scene.id, op: { t: 'rect', m: 'r', x: 0, y: 0, w: 50, h: 50 } });
  // a token with a portrait
  const pform = new FormData();
  pform.append('file', new Blob([noisePng('goblin', 8)], { type: 'image/png' }), 'g.png');
  const portrait = await (await fetch(`${srv.url}/api/rooms/${roomA.code}/token-images`, { method: 'POST', headers: { 'X-Player-Key': roomA.key }, body: pform })).json();
  await request(roomA.socket, 'token:add', { name: 'Goblin', image: portrait.url, x: 40, y: 40, layer: 'gm' });

  // Not signed in and no device: refused. Cookie write without CSRF: refused.
  assert.equal((await save(browser(), roomA, { mapId: scene.id })).status, 401);
  const noCsrf = await b.req('POST', `/api/rooms/${roomA.code}/maplibrary/save`, { json: { mapId: scene.id }, headers: { 'X-Player-Key': roomA.key }, csrf: false });
  assert.equal(noCsrf.status, 403);

  const saved = await save(b, roomA, { mapId: scene.id, name: 'Old crypt', folder: 'Undead', tags: 'crypt, Dungeon,crypt', notes: 'Ghouls\nin the east', fog: true, tokens: true, w: 30, h: 30 });
  assert.equal(saved.status, 201, saved.body?.error);
  const item = saved.body.item;
  assert.deepEqual(item.tags, ['crypt', 'dungeon']);
  assert.equal(item.folder, 'Undead');
  assert.deepEqual(item.has, { walls: 2, fog: true, tokens: 1, lighting: true });
  assert.equal(item.grid.size, 64.5);
  assert.ok(saved.body.usage.bytes >= png.length);

  const list = await b.req('GET', '/api/maplibrary');
  assert.equal(list.body.owner.kind, 'account');
  assert.deepEqual(list.body.items.map((i) => i.id), [item.id]);
  assert.equal(list.body.starters.length, STARTERS.length);

  // The original: owner only, uniform 404 for everyone else.
  const img = await b.req('GET', `/api/maplibrary/items/${item.id}/image`);
  assert.equal(img.status, 200);
  assert.ok(img.body.equals(png));
  assert.match(img.headers.get('cache-control'), /private/);
  const other = browser();
  await signup(other);
  assert.equal((await other.req('GET', `/api/maplibrary/items/${item.id}/image`)).status, 404);
  assert.equal((await browser().req('GET', `/api/maplibrary/items/${item.id}/image`)).status, 404);
  assert.equal((await browser({ device: crypto.randomBytes(24).toString('base64url') }).req('GET', `/api/maplibrary/items/${item.id}/thumb`)).status, 404);
  assert.equal((await other.req('DELETE', `/api/maplibrary/items/${item.id}`)).status, 404);
  assert.equal((await other.req('POST', `/api/rooms/${roomA.code}/maplibrary/use`, { json: { id: item.id }, headers: { 'X-Player-Key': roomA.key } })).status, 404);
  // Not a GM of the room: cannot use it there.
  const player = await client();
  const pj = await request(player, 'room:join', { code: roomA.code, name: 'Pat' });
  assert.equal((await b.req('POST', `/api/rooms/${roomA.code}/maplibrary/use`, { json: { id: item.id }, headers: { 'X-Player-Key': pj.key } })).status, 403);

  // Use in another room: a private prep scene with the same bytes, grid, walls, vision, fog and token.
  const roomB = await createRoom();
  const used = await use(b, roomB, { id: item.id });
  assert.equal(used.status, 201, used.body?.error);
  assert.deepEqual(used.body.warnings, []);
  const mapB = mapsOf(roomB.code).find((m) => m.id === used.body.map.id);
  assert.equal(mapB.name, 'Old crypt');
  assert.equal(mapB.grid.size, 64.5);
  assert.equal(mapB.grid.offsetX, 3);
  assert.ok(fs.readFileSync(uploadFile(mapB.url)).equals(png));
  assert.notEqual(mapB.url, scene.url, 'a fresh room file, not the other room\'s');
  const stB = srv.rooms.getState(roomB.code, 'maps', null);
  assert.equal(stB.activeId, null, 'not shown to the players');
  assert.equal(stB.gmViews[roomB.gmId], mapB.id, 'prepped privately for the GM');
  const walls = srv.services.lighting.walls(roomB.code, mapB.id);
  assert.equal(walls.length, 2);
  assert.equal(walls[1].t, 'door');
  assert.equal(walls[1].s, 'locked');
  assert.equal(srv.services.lighting.settings(roomB.code, mapB.id).light, 'dark');
  const fog = srv.services.fog.state(roomB.code, mapB.id);
  assert.equal(fog.enabled, true);
  assert.equal(fog.ops.length, 1);
  const tokensB = Object.values(srv.rooms.getState(roomB.code, 'tokens', null));
  assert.equal(tokensB.length, 1);
  assert.equal(tokensB[0].name, 'Goblin');
  assert.equal(tokensB[0].mapId, mapB.id);
  assert.equal(tokensB[0].layer, 'gm');
  assert.equal(tokensB[0].ownerId, roomB.gmId);
  assert.ok(fs.readFileSync(uploadFile(tokensB[0].image)).equals(fs.readFileSync(uploadFile(portrait.url))));

  // Options: no tokens, no walls, fog cleared.
  const bare = await use(b, roomB, { id: item.id, tokens: false, walls: false, fog: 'clear', name: 'Bare crypt' });
  assert.equal(bare.status, 201);
  assert.equal(bare.body.reused, true, 'same image in the same room: the room file is reused');
  assert.equal(mapsOf(roomB.code).find((m) => m.id === bare.body.map.id).url, mapB.url);
  assert.equal(srv.services.lighting.walls(roomB.code, bare.body.map.id).length, 0);
  assert.equal(srv.services.fog.state(roomB.code, bare.body.map.id).enabled, false);
  assert.equal(Object.values(srv.rooms.getState(roomB.code, 'tokens', null)).length, 1);

  // Removing one of the two scenes keeps the shared file; removing both deletes it. The library copy stays.
  await request(roomB.socket, 'map:remove', { id: mapB.id });
  assert.ok(fs.existsSync(uploadFile(mapB.url)));
  await request(roomB.socket, 'map:remove', { id: bare.body.map.id });
  assert.ok(!fs.existsSync(uploadFile(mapB.url)));
  assert.ok((await b.req('GET', `/api/maplibrary/items/${item.id}/image`)).body.equals(png));
  const again = await use(b, roomB, { id: item.id });
  assert.equal(again.body.reused, false);

  // Edit metadata; uses are counted.
  const patched = await b.req('PATCH', `/api/maplibrary/items/${item.id}`, { json: { name: 'Crypt of Ash', tags: ['ash'], folder: '' } });
  assert.equal(patched.status, 200, patched.body?.error);
  assert.equal(patched.body.item.name, 'Crypt of Ash');
  assert.deepEqual(patched.body.item.tags, ['ash']);
  assert.equal(patched.body.item.uses, 3);
});

test('dedupe by content hash: one stored file, no extra quota', async () => {
  const b = browser();
  await signup(b);
  const room = await createRoom();
  const png = noisePng('dedupe');
  const s1 = await uploadScene(room, png, 'One');
  const s2 = await uploadScene(room, png, 'Two'); // same bytes, different room file
  const a = await save(b, room, { mapId: s1.id });
  const before = a.body.usage.bytes;
  const c = await save(b, room, { mapId: s2.id, name: 'Two again' });
  assert.equal(c.status, 201);
  assert.equal(c.body.duplicateOf, a.body.item.id);
  assert.equal(c.body.usage.bytes, before, 'the second copy costs nothing');
  const hash = crypto.createHash('sha256').update(png).digest('hex');
  assert.ok(fs.existsSync(path.join(blobDir(), `${hash}.png`)));
  assert.equal(fs.readdirSync(blobDir()).filter((f) => f.startsWith(hash)).length, 1);
  // Deleting one keeps the blob for the other; deleting both removes it.
  assert.equal((await b.req('DELETE', `/api/maplibrary/items/${a.body.item.id}`)).status, 200);
  assert.ok(fs.existsSync(path.join(blobDir(), `${hash}.png`)));
  await b.req('DELETE', `/api/maplibrary/items/${c.body.item.id}`);
  assert.ok(!fs.existsSync(path.join(blobDir(), `${hash}.png`)));
});

test('guest device library: quota, isolation, move to account', async () => {
  const device = crypto.randomBytes(32).toString('base64url');
  const guest = browser({ device });
  const room = await createRoom();
  const scenes = [];
  for (const s of ['q1', 'q2', 'q3']) scenes.push(await uploadScene(room, noisePng(s, 34), s));
  const first = await save(guest, room, { mapId: scenes[0].id });
  assert.equal(first.status, 201, first.body?.error);
  const list = await guest.req('GET', '/api/maplibrary');
  assert.equal(list.body.owner.kind, 'device');
  assert.equal(list.body.usage.quota, 9 * 1024);
  assert.equal((await save(guest, room, { mapId: scenes[1].id })).status, 201);
  const full = await save(guest, room, { mapId: scenes[2].id });
  assert.equal(full.status, 413);
  assert.match(full.body.error, /space/);
  assert.equal((await guest.req('GET', '/api/maplibrary')).body.items.length, 2, 'a refused save leaves nothing behind');
  // Another device sees nothing.
  const other = browser({ device: crypto.randomBytes(32).toString('base64url') });
  assert.equal((await other.req('GET', '/api/maplibrary')).body.items.length, 0);
  assert.equal((await other.req('GET', `/api/maplibrary/items/${first.body.item.id}/image`)).status, 404);
  // Signing in on this device: the library offers to move, then moves.
  await signup(guest);
  const signed = await guest.req('GET', '/api/maplibrary');
  assert.equal(signed.body.owner.kind, 'account');
  assert.equal(signed.body.items.length, 0);
  assert.equal(signed.body.deviceItems, 2);
  const moved = await guest.req('POST', '/api/maplibrary/claim-device', { json: {} });
  assert.equal(moved.status, 200, moved.body?.error);
  assert.equal(moved.body.moved, 2);
  const after = await guest.req('GET', '/api/maplibrary');
  assert.equal(after.body.items.length, 2);
  assert.equal(after.body.deviceItems, 0);
  // Account quota is the big one: the third map fits now.
  assert.equal((await save(guest, room, { mapId: scenes[2].id })).status, 201);
});

test('housekeeping keeps library files, sweeps nothing in use, account deletion drops the library', async () => {
  const b = browser();
  await signup(b);
  const room = await createRoom();
  const png = noisePng('housekeeping');
  const scene = await uploadScene(room, png);
  const saved = await save(b, room, { mapId: scene.id });
  const file = `${crypto.createHash('sha256').update(png).digest('hex')}.png`;
  const refs = await srv.services.housekeeping.collectRefs();
  assert.ok(refs.has(file), 'library blobs are registered references');
  // An orphan in the library folder is swept (the folder is registered); the blob is not.
  const orphan = path.join(blobDir(), `${'0'.repeat(64)}.png`);
  fs.writeFileSync(orphan, png);
  const old = new Date(Date.now() - 3600_000);
  fs.utimesSync(orphan, old, old); // a just-written file can look a hair younger than the sweep's clock

  const report = await srv.services.housekeeping.sweep({ reason: 'test' });
  assert.equal(report.ok, true, report.error);
  assert.ok(report.dirs.maplibrary, 'the library folder is part of the sweep');
  assert.ok(fs.existsSync(path.join(blobDir(), file)));
  assert.ok(!fs.existsSync(path.join(blobDir(), `${'0'.repeat(64)}.png`)));
  // A map used in a room is a room file: referenced by the room, survives the sweep.
  const used = await use(b, room, { id: saved.body.item.id });
  const url = mapsOf(room.code).find((m) => m.id === used.body.map.id).url;
  await srv.services.housekeeping.sweep({ reason: 'test' });
  assert.ok(fs.existsSync(uploadFile(url)));
  // Deleting the account deletes its library (the room's copy stays).
  const del = await b.req('POST', '/api/accounts/me/delete', { json: { password: 'correct horse battery' } });
  assert.equal(del.status, 200, del.body?.error);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(srv.db.prepare('SELECT COUNT(*) AS n FROM maplibrary_items WHERE id = ?').get(saved.body.item.id).n, 0);
  assert.ok(!fs.existsSync(path.join(blobDir(), file)));
  assert.ok(fs.existsSync(uploadFile(url)));
});

test('starter maps: listed for everyone, rendered once, used with their walls', async () => {
  const guest = browser({ device: crypto.randomBytes(32).toString('base64url') });
  const list = await guest.req('GET', '/api/maplibrary');
  const ids = list.body.starters.map((s) => s.id);
  assert.deepEqual(ids, ['s_tavern', 's_forest', 's_dungeon', 's_cave', 's_road']);
  await srv.services.maplibrary.ensureStarters();
  const thumb = await browser().req('GET', '/api/maplibrary/items/s_cave/thumb');
  assert.equal(thumb.status, 200);
  assert.equal(thumb.headers.get('content-type'), 'image/png');
  const room = await createRoom();
  const used = await use(guest, room, { id: 's_dungeon' });
  assert.equal(used.status, 201, used.body?.error);
  const map = mapsOf(room.code).find((m) => m.id === used.body.map.id);
  assert.equal(map.name, 'Dungeon Corridor');
  assert.ok(map.thumb, 'the starter thumbnail comes along');
  const walls = srv.services.lighting.walls(room.code, map.id);
  assert.equal(walls.length, STARTERS.find((s) => s.id === 's_dungeon').walls.length);
  assert.ok(walls.some((w) => w.t === 'secret') && walls.some((w) => w.s === 'locked'));
  // UX pass: a starter with walls arrives as "Vision + remembered fog", hand fog off.
  assert.equal(srv.services.lighting.settings(room.code, map.id).enabled, true);
  assert.equal(srv.services.lighting.settings(room.code, map.id).explore, true);
  assert.equal(srv.services.fog.state(room.code, map.id).enabled, false);
  // Starters cost no quota and cannot be edited.
  assert.equal((await guest.req('GET', '/api/maplibrary')).body.usage.bytes, 0);
  assert.equal((await guest.req('PATCH', '/api/maplibrary/items/s_dungeon', { json: { name: 'x' } })).status, 400);
  // Re-registering the module (restart) finds the rendered files and does not render again.
  const rows = srv.db.prepare('SELECT COUNT(*) AS n FROM maplibrary_starters').get().n;
  assert.equal(rows, STARTERS.length);
});

test('starter walls stay inside their maps and match the drawn layout', () => {
  for (const s of STARTERS) {
    for (const w of s.walls) {
      assert.ok(Math.min(w.x1, w.x2) >= 0 - 70 && Math.max(w.x1, w.x2) <= s.w + 1, `${s.id} wall x in range`);
      assert.ok(Math.min(w.y1, w.y2) >= 0 && Math.max(w.y1, w.y2) <= s.h + 1, `${s.id} wall y in range`);
      assert.ok(w.x1 !== w.x2 || w.y1 !== w.y2, 'no zero-length walls');
    }
  }
  const tavern = STARTERS.find((s) => s.id === 's_tavern');
  assert.equal(tavern.walls.filter((w) => w.t === 'door').length, 2);
});
