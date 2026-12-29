import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import { parse, parseInline, excerpt } from '../public/js/modules/handouts-format.js';

const quiet = { log() {}, info() {}, warn() {}, error() {} };
let srv;
let dataDir;
const clients = [];

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-handouts-'));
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
  // Record everything the socket receives, to prove what it did *not* get.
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

async function synced(socket, event) {
  const got = nextEvent(socket, event);
  await request(socket, 'room:sync');
  return got;
}

// 1x1 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

async function uploadImage(code, id, key, bytes = PNG) {
  const form = new FormData();
  form.append('w', '640');
  form.append('h', '480');
  form.append('file', new Blob([bytes], { type: 'image/png' }), 'x.png');
  const res = await fetch(`${srv.url}/api/rooms/${code}/handouts/${id}/image`, { method: 'POST', headers: key ? { 'X-Player-Key': key } : {}, body: form });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function getImage(code, id, key) {
  const res = await fetch(`${srv.url}/api/rooms/${code}/handouts/${id}/image`, { headers: key ? { 'X-Player-Key': key } : {} });
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, buf, type: res.headers.get('content-type'), cache: res.headers.get('cache-control') };
}

/** A room with a GM and two players. */
async function table() {
  const res = await fetch(`${srv.url}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomName: 'Letters', playerName: 'DM' }),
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
  p1.seen.length = 0;
  p2.seen.length = 0;
  return { code: room.code, gm, gmKey, p1, p1Id: j1.me.id, p1Key: j1.key, p2, p2Id: j2.me.id, p2Key: j2.key };
}

async function secretHandout(t, marker) {
  const res = await request(t.gm, 'handouts:create', { title: `Map to ${marker}`, body: `The vault is under ${marker}-body`, style: 'letter' });
  assert.equal(res.ok, true, res.error);
  return res.handout;
}

// ---------------------------------------------------------------- module

test('handouts module loads', async () => {
  const health = await (await fetch(`${srv.url}/api/health`)).json();
  assert.ok(health.modules.includes('handouts'));
  assert.deepEqual(health.failed, []);
});

// ------------------------------------------------------------------ leaks

test('a private handout (text and image) never reaches players', async () => {
  const t = await table();
  const h = await secretHandout(t, 'SECRET_PREP_1');
  assert.deepEqual(h.share, { all: false, players: [] });
  const up = await uploadImage(t.code, h.id, t.gmKey);
  assert.equal(up.status, 201, JSON.stringify(up.body));
  assert.equal(up.body.handout.image.rev, 1);
  assert.equal(up.body.handout.image.w, 640);
  await request(t.gm, 'handouts:update', { id: h.id, body: 'Edited SECRET_PREP_1 again' });
  await sleep(80);

  for (const p of [t.p1, t.p2]) {
    assert.equal(leaked(p, 'SECRET_PREP_1'), false, 'no live event');
    assert.equal(leaked(p, h.id), false, 'not even the id');
    const state = await synced(p, 'handouts:state');
    assert.deepEqual(state.handouts, [], 'not in the snapshot');
  }
  // The image route answers 404 (not 403) so players can't probe for handouts.
  assert.equal((await getImage(t.code, h.id, t.p1Key)).status, 404);
  assert.equal((await getImage(t.code, h.id)).status, 401);
  const g = await getImage(t.code, h.id, t.gmKey);
  assert.equal(g.status, 200);
  assert.ok(g.buf.equals(PNG));
  assert.equal(g.type, 'image/png');
  assert.match(g.cache, /private/);
});

test('handout images are not served from the public /uploads route', async () => {
  const t = await table();
  const h = await secretHandout(t, 'SECRET_FILE');
  await uploadImage(t.code, h.id, t.gmKey);
  assert.equal(fs.readdirSync(path.join(dataDir, 'uploads')).length, 0, 'nothing in the public uploads dir');
  const files = fs.readdirSync(path.join(dataDir, 'handouts'));
  assert.ok(files.length >= 1);
  for (const f of files) assert.equal((await fetch(`${srv.url}/uploads/${f}`)).status, 404);
  // Nothing the GM receives contains the stored file name either.
  assert.equal(JSON.stringify(t.gm.seen).includes(files[0].split('.')[0]), false);
});

test('sharing with one player: only that player gets it, without the share list', async () => {
  const t = await table();
  const h = await secretHandout(t, 'SECRET_ONE');
  await uploadImage(t.code, h.id, t.gmKey);
  const got = nextEvent(t.p1, 'handouts:upsert');
  const res = await request(t.gm, 'handouts:share', { id: h.id, all: false, playerIds: [t.p1Id] });
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(res.handout.share, { all: false, players: [t.p1Id] });

  const { handout, reason } = await got;
  assert.equal(reason, 'received');
  assert.equal(handout.title, 'Map to SECRET_ONE');
  assert.equal(handout.share, undefined, 'players never see who else holds it');
  assert.equal(handout.createdAt, undefined);
  assert.equal(typeof handout.receivedAt, 'number');
  assert.equal(handout.image.rev, 1);
  assert.equal(JSON.stringify(handout).includes('.png'), false, 'no file name');

  await sleep(80);
  assert.equal(leaked(t.p2, 'SECRET_ONE'), false);
  assert.equal(leaked(t.p2, h.id), false);
  assert.equal((await getImage(t.code, h.id, t.p2Key)).status, 404);
  const ok = await getImage(t.code, h.id, t.p1Key);
  assert.equal(ok.status, 200);
  assert.ok(ok.buf.equals(PNG));

  assert.equal((await synced(t.p1, 'handouts:state')).handouts.length, 1);
  assert.equal((await synced(t.p2, 'handouts:state')).handouts.length, 0);
});

test('revoking withdraws the handout and its image at once', async () => {
  const t = await table();
  const h = await secretHandout(t, 'SECRET_REVOKE');
  await uploadImage(t.code, h.id, t.gmKey);
  await request(t.gm, 'handouts:share', { id: h.id, all: true, playerIds: [] });
  assert.equal((await getImage(t.code, h.id, t.p2Key)).status, 200);

  const gone1 = nextEvent(t.p1, 'handouts:removed');
  const gone2 = nextEvent(t.p2, 'handouts:removed');
  const res = await request(t.gm, 'handouts:share', { id: h.id, all: false, playerIds: [] });
  assert.equal(res.ok, true);
  assert.equal((await gone1).id, h.id);
  assert.equal((await gone2).id, h.id);
  assert.equal((await getImage(t.code, h.id, t.p1Key)).status, 404);
  assert.deepEqual((await synced(t.p1, 'handouts:state')).handouts, []);

  // Edits after revocation stay with the GM.
  t.p1.seen.length = 0;
  await request(t.gm, 'handouts:update', { id: h.id, body: 'AFTER_REVOKE_MARKER' });
  await uploadImage(t.code, h.id, t.gmKey);
  await sleep(80);
  assert.equal(leaked(t.p1, 'AFTER_REVOKE_MARKER'), false);
  assert.equal(t.p1.seen.filter((e) => e.event.startsWith('handouts:')).length, 0);
});

test('narrowing the share list: the removed player loses it, the kept one is told nothing new', async () => {
  const t = await table();
  const h = await secretHandout(t, 'SECRET_NARROW');
  await request(t.gm, 'handouts:share', { id: h.id, playerIds: [t.p1Id, t.p2Id] });
  const first = (await synced(t.p1, 'handouts:state')).handouts[0].receivedAt;
  await sleep(20);
  const gone = nextEvent(t.p2, 'handouts:removed');
  const kept = nextEvent(t.p1, 'handouts:upsert');
  await request(t.gm, 'handouts:share', { id: h.id, playerIds: [t.p1Id] });
  assert.equal((await gone).id, h.id);
  const k = await kept;
  assert.equal(k.reason, 'updated', 'no second reveal for a player who already had it');
  assert.equal(k.handout.receivedAt, first, 'receivedAt is kept');
});

test('"everyone" includes players who join later', async () => {
  const t = await table();
  const h = await secretHandout(t, 'SECRET_ALL');
  await request(t.gm, 'handouts:share', { id: h.id, all: true });
  const late = await client();
  const j = await request(late, 'room:join', { code: t.code, name: 'Cyra' });
  const state = await synced(late, 'handouts:state');
  assert.equal(state.handouts.length, 1);
  assert.equal((await getImage(t.code, h.id, j.key)).status, 404, 'no image yet: still a uniform 404');
  await uploadImage(t.code, h.id, t.gmKey);
  assert.equal((await getImage(t.code, h.id, j.key)).status, 200);
});

test('updates of a shared handout reach only its holders', async () => {
  const t = await table();
  const h = await secretHandout(t, 'SECRET_UPD');
  await request(t.gm, 'handouts:share', { id: h.id, playerIds: [t.p2Id] });
  t.p1.seen.length = 0;
  const upd = nextEvent(t.p2, 'handouts:upsert', (d) => d.reason === 'updated');
  await request(t.gm, 'handouts:update', { id: h.id, title: 'Revised SECRET_UPD2' });
  const u = await upd;
  assert.equal(u.handout.title, 'Revised SECRET_UPD2');
  assert.equal(u.handout.rev, 2);
  await sleep(50);
  assert.equal(leaked(t.p1, 'SECRET_UPD2'), false);
});

test('show to everyone: shares with all and opens it for the whole table; unshow closes', async () => {
  const t = await table();
  const h = await secretHandout(t, 'SECRET_SHOW');
  const s1 = nextEvent(t.p1, 'handouts:show');
  const s2 = nextEvent(t.p2, 'handouts:show');
  const sg = nextEvent(t.gm, 'handouts:show');
  const u1 = nextEvent(t.p1, 'handouts:upsert');
  const res = await request(t.gm, 'handouts:show', { id: h.id });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.handout.share.all, true);
  assert.equal(res.handout.presenting, true);
  assert.equal((await u1).reason, 'shown', 'no separate seal reveal while shown full screen');
  for (const s of [s1, s2, sg]) assert.equal((await s).id, h.id);

  // A reconnecting player resumes the show.
  const again = await client();
  await request(again, 'room:join', { code: t.code, name: 'Alice', key: t.p1Key });
  const resume = nextEvent(again, 'handouts:show');
  await request(again, 'room:sync');
  assert.equal((await resume).resume, true);

  const un = nextEvent(t.p2, 'handouts:unshow');
  assert.equal((await request(t.gm, 'handouts:unshow')).ok, true);
  assert.equal((await un).id, h.id);
  // Still in the library afterwards.
  assert.equal((await synced(t.p2, 'handouts:state')).handouts.length, 1);
});

test('deleting a handout removes its image file and tells its holders', async () => {
  const t = await table();
  const h = await secretHandout(t, 'SECRET_DEL');
  const up = await uploadImage(t.code, h.id, t.gmKey);
  assert.equal(up.status, 201);
  const before = new Set(fs.readdirSync(path.join(dataDir, 'handouts')));
  await request(t.gm, 'handouts:share', { id: h.id, playerIds: [t.p1Id] });
  t.p2.seen.length = 0;
  const gone = nextEvent(t.p1, 'handouts:removed');
  assert.equal((await request(t.gm, 'handouts:remove', { id: h.id })).ok, true);
  assert.equal((await gone).id, h.id);
  await sleep(80);
  const afterFiles = new Set(fs.readdirSync(path.join(dataDir, 'handouts')));
  assert.equal(afterFiles.size, before.size - 1, 'image file deleted');
  assert.equal(t.p2.seen.some((e) => e.event === 'handouts:removed'), false, 'non-holders hear nothing');
  assert.equal((await getImage(t.code, h.id, t.gmKey)).status, 404);
});

test('replacing an image deletes the old file and bumps the revision', async () => {
  const t = await table();
  const h = await secretHandout(t, 'SECRET_REPL');
  await uploadImage(t.code, h.id, t.gmKey);
  const n = fs.readdirSync(path.join(dataDir, 'handouts')).length;
  const r2 = await uploadImage(t.code, h.id, t.gmKey);
  assert.equal(r2.body.handout.image.rev, 2);
  await sleep(50);
  assert.equal(fs.readdirSync(path.join(dataDir, 'handouts')).length, n);
  const del = await fetch(`${srv.url}/api/rooms/${t.code}/handouts/${h.id}/image`, { method: 'DELETE', headers: { 'X-Player-Key': t.gmKey } });
  assert.equal(del.status, 200);
  assert.equal((await del.json()).handout.image, null);
  await sleep(50);
  assert.equal(fs.readdirSync(path.join(dataDir, 'handouts')).length, n - 1);
});

// ------------------------------------------------------------ permissions

test('players cannot create, edit, share, show or upload', async () => {
  const t = await table();
  const h = await secretHandout(t, 'SECRET_PERM');
  for (const [event, data] of [
    ['handouts:create', { title: 'Mine' }],
    ['handouts:update', { id: h.id, title: 'Hacked' }],
    ['handouts:share', { id: h.id, all: true }],
    ['handouts:show', { id: h.id }],
    ['handouts:unshow', {}],
    ['handouts:remove', { id: h.id }],
  ]) {
    const res = await request(t.p1, event, data);
    assert.equal(res.ok, false, event);
    assert.match(res.error, /GM/);
  }
  assert.equal((await uploadImage(t.code, h.id, t.p1Key)).status, 403);
  const del = await fetch(`${srv.url}/api/rooms/${t.code}/handouts/${h.id}/image`, { method: 'DELETE', headers: { 'X-Player-Key': t.p1Key } });
  assert.equal(del.status, 403);
  await sleep(50);
  assert.equal(leaked(t.p1, 'SECRET_PERM'), false);
});

test('a key from another room cannot read images', async () => {
  const t = await table();
  const other = await table();
  const h = await secretHandout(t, 'SECRET_XROOM');
  await uploadImage(t.code, h.id, t.gmKey);
  await request(t.gm, 'handouts:share', { id: h.id, all: true });
  assert.equal((await getImage(t.code, h.id, other.gmKey)).status, 401);
  assert.equal((await getImage(other.code, h.id, other.gmKey)).status, 404);
});

// ------------------------------------------------------------- validation

test('input is validated and limited', async () => {
  const t = await table();
  assert.match((await request(t.gm, 'handouts:create', { title: '   ' })).error, /Title is required/);
  assert.equal((await request(t.gm, 'handouts:create', { title: { x: 1 } })).ok, false);
  const long = await request(t.gm, 'handouts:create', { title: 'x'.repeat(500), body: 'y'.repeat(13000), style: 'evil' });
  assert.equal(long.ok, true);
  assert.equal(long.handout.title.length, 80);
  assert.equal(long.handout.body.length, 12000);
  assert.equal(long.handout.style, 'parchment', 'unknown styles fall back');
  assert.match((await request(t.gm, 'handouts:create', { title: 'x', body: 'y'.repeat(30000) })).error, /too long/);
  const ctl = await request(t.gm, 'handouts:create', { title: 'A\u0000B‮C', body: 'line\u0007\r\nnext' });
  assert.equal(ctl.handout.title, 'ABC');
  assert.equal(ctl.handout.body, 'line\nnext');

  assert.match((await request(t.gm, 'handouts:update', { id: '../../etc' })).error, /Invalid handout id/);
  assert.equal((await request(t.gm, 'handouts:update', { id: 'h_nope' })).error, 'Handout not found');
  const id = long.handout.id;
  assert.match((await request(t.gm, 'handouts:share', { id, playerIds: 'all' })).error, /Invalid player list/);
  assert.equal((await request(t.gm, 'handouts:share', { id, playerIds: ['p_nobody'] })).error, 'Unknown player');
  const dup = await request(t.gm, 'handouts:share', { id, playerIds: [t.p1Id, t.p1Id] });
  assert.deepEqual(dup.handout.share.players, [t.p1Id]);

  // Not an image
  const bad = await uploadImage(t.code, id, t.gmKey, Buffer.from('<svg onload="alert(1)"></svg>'));
  assert.equal(bad.status, 415);
  // Path tricks in the id
  assert.equal((await getImage(t.code, '..%2F..%2Fdnd.db', t.gmKey)).status, 404, 'uniform 404, no path use');
});

test('socket actions are rate limited', async () => {
  const t = await table();
  const results = await Promise.all(Array.from({ length: 10 }, (_, i) => request(t.gm, 'handouts:create', { title: `Spam ${i}` })));
  assert.ok(results.some((r) => !r.ok && /too fast|slow down/i.test(r.error)), JSON.stringify(results.map((r) => r.error)));
});

// ------------------------------------------------------------ persistence

test('handouts, sharing and images survive a server restart', async () => {
  const t = await table();
  const h = await secretHandout(t, 'SECRET_RESTART');
  await uploadImage(t.code, h.id, t.gmKey);
  await request(t.gm, 'handouts:share', { id: h.id, playerIds: [t.p1Id] });

  for (const c of clients.splice(0)) c.disconnect();
  await srv.close();
  srv = await startServer({ port: 0, host: '127.0.0.1', dataDir, log: quiet });

  const p1 = await client();
  await request(p1, 'room:join', { code: t.code, name: 'Alice', key: t.p1Key });
  const s1 = await synced(p1, 'handouts:state');
  assert.equal(s1.handouts.length, 1);
  assert.equal(s1.handouts[0].body, 'The vault is under SECRET_RESTART-body');
  assert.equal(s1.handouts[0].style, 'letter');
  assert.ok((await getImage(t.code, h.id, t.p1Key)).buf.equals(PNG));

  const p2 = await client();
  await request(p2, 'room:join', { code: t.code, name: 'Bram', key: t.p2Key });
  assert.deepEqual((await synced(p2, 'handouts:state')).handouts, []);
  assert.equal((await getImage(t.code, h.id, t.p2Key)).status, 404);

  const gm = await client();
  await request(gm, 'room:join', { code: t.code, name: 'DM', key: t.gmKey });
  const g = await synced(gm, 'handouts:state');
  assert.deepEqual(g.handouts[0].share, { all: false, players: [t.p1Id] });
});

// -------------------------------------------------------------- formatter

test('format: the markdown subset parses to a block tree', () => {
  const blocks = parse('# Writ\n> one\n> two\n- a\n- b\n2. x\n---\n^ centred\n~ The Baron\nline 1\nline 2\n\npara');
  assert.deepEqual(
    blocks.map((b) => b.type),
    ['h', 'quote', 'ul', 'ol', 'hr', 'center', 'sign', 'p', 'p']
  );
  assert.equal(blocks[1].lines.length, 2);
  assert.equal(blocks[3].start, 2);
  assert.equal(blocks[7].lines.length, 2, 'single newlines are line breaks');
});

test('format: inline marks, and HTML stays plain text', () => {
  assert.deepEqual(parseInline('a **b** *c* ~~d~~ _e_'), [
    { text: 'a ' },
    { text: 'b', b: true },
    { text: ' ' },
    { text: 'c', i: true },
    { text: ' ' },
    { text: 'd', s: true },
    { text: ' ' },
    { text: 'e', i: true },
  ]);
  assert.deepEqual(parseInline('snake_case_name'), [{ text: 'snake_case_name' }]);
  assert.deepEqual(parseInline('**bold ~~struck~~**'), [{ text: 'bold ', b: true }, { text: 'struck', b: true, s: true }]);
  const evil = parse('<img src=x onerror=alert(1)> **<script>**');
  assert.deepEqual(evil[0].lines[0], [{ text: '<img src=x onerror=alert(1)> ' }, { text: '<script>', b: true }]);
  // Only plain data objects come out: nothing that could carry markup.
  for (const span of evil[0].lines[0]) assert.deepEqual(Object.keys(span).filter((k) => !['text', 'b', 'i', 's'].includes(k)), []);
});

test('format: excerpt strips markup', () => {
  assert.equal(excerpt('# Writ\n**Bring** the *gold*'), 'Writ · Bring the gold');
  assert.ok(excerpt('word '.repeat(100), 30).length <= 30);
  assert.equal(excerpt(''), '');
});
