import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import { LIMITS } from '../server/modules/draw/index.js';
import { simplify, decimate, constrain, hitTest, pick, bounds, rectOf } from '../public/js/modules/draw-geometry.js';

// ------------------------------------------------------------------ geometry
test('geometry: simplify drops collinear points and keeps corners', () => {
  const line = [];
  for (let i = 0; i <= 100; i++) line.push(i, 0);
  assert.deepEqual(simplify(line, 0.5), [0, 0, 100, 0]);
  const corner = [0, 0, 50, 0, 100, 0, 100, 50, 100, 100];
  assert.deepEqual(simplify(corner, 0.5), [0, 0, 100, 0, 100, 100]);
  assert.deepEqual(simplify([5, 5], 1), [5, 5]);
});

test('geometry: decimate caps points and keeps both ends', () => {
  const pts = [];
  for (let i = 0; i < 5000; i++) pts.push(i, i * 2);
  const out = decimate(pts, 2000);
  assert.equal(out.length, 4000);
  assert.deepEqual(out.slice(0, 2), [0, 0]);
  assert.deepEqual(out.slice(-2), [4999, 9998]);
});

test('geometry: shift constraints', () => {
  const [x, y] = constrain('line', 0, 0, 100, 8);
  assert.ok(Math.abs(y) < 1e-9 && Math.abs(x - Math.hypot(100, 8)) < 1e-9, '15° snap to horizontal');
  assert.deepEqual(constrain('rect', 0, 0, 30, -80), [80, -80], 'square keeps the drag direction');
  assert.deepEqual(rectOf(10, 10, 0, 0), { x: 0, y: 0, w: 10, h: 10 });
});

test('geometry: hit tests per kind', () => {
  const free = { kind: 'free', width: 4, pts: [0, 0, 100, 0, 100, 100] };
  assert.ok(hitTest(free, 50, 1));
  assert.ok(hitTest(free, 101, 50));
  assert.ok(!hitTest(free, 50, 50));
  assert.ok(hitTest(free, 50, 9, 8), 'tolerance widens the reach');
  const rect = { kind: 'rect', width: 2, pts: [0, 0, 100, 100] };
  assert.ok(hitTest(rect, 0, 50));
  assert.ok(!hitTest(rect, 50, 50), 'an unfilled rectangle is hollow');
  assert.ok(hitTest({ ...rect, fill: true }, 50, 50));
  const ell = { kind: 'ellipse', width: 2, pts: [0, 0, 200, 100] };
  assert.ok(hitTest(ell, 100, 0.5));
  assert.ok(!hitTest(ell, 100, 50));
  assert.ok(hitTest({ ...ell, fill: true }, 100, 50));
  const text = { kind: 'text', size: 20, text: 'Trap\nhere', pts: [10, 10] };
  assert.ok(hitTest(text, 15, 40));
  assert.ok(!hitTest(text, 5, 5));
  assert.equal(bounds(text, (l, size) => l.length * size).w, 80);
  const top = { ...rect, id: 'top', fill: true };
  assert.equal(pick([{ ...rect, id: 'under', fill: true }, top], 50, 50, 0)?.id, 'top');
});

// --------------------------------------------------------------- server setup
const quiet = { info() {}, warn() {}, error() {}, log() {} };
let srv;
let dataDir;
const clients = [];

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-draw-test-'));
  srv = await startServer({ port: 0, host: '127.0.0.1', dataDir, log: quiet });
});

after(async () => {
  for (const c of clients) c.disconnect();
  await srv?.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function client(url = srv.url) {
  const socket = connect(url, { transports: ['websocket'], forceNew: true, reconnection: false });
  clients.push(socket);
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', reject);
  });
}

const request = (socket, event, data = {}) => socket.timeout(3000).emitWithAck(event, data);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

/** Record every event a socket receives, to assert on leaks afterwards. */
function record(socket) {
  const log = [];
  socket.onAny((event, data) => log.push({ event, json: JSON.stringify(data ?? null) }));
  return log;
}

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

async function uploadMap(code, key) {
  const form = new FormData();
  form.append('name', 'Crypt');
  form.append('activate', 'true');
  form.append('file', new Blob([PNG], { type: 'image/png' }), 'map.png');
  const res = await fetch(`${srv.url}/api/rooms/${code}/maps`, { method: 'POST', headers: { 'X-Player-Key': key }, body: form });
  assert.equal(res.status, 201);
  return (await res.json()).map;
}

/** A room with a GM and two players; optionally with an active map (fogged by default). */
async function table({ map = false, fog = true } = {}) {
  const res = await fetch(`${srv.url}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomName: 'Sketch Hall', playerName: 'DM' }),
  });
  const { room, key: gmKey } = await res.json();
  const gm = await client();
  const gmJoin = await request(gm, 'room:join', { code: room.code, name: 'DM', key: gmKey });
  if (!fog) await request(gm, 'fog:settings', { defaultEnabled: false });
  const alice = await client();
  const aJoin = await request(alice, 'room:join', { code: room.code, name: 'Alice' });
  const bob = await client();
  const bJoin = await request(bob, 'room:join', { code: room.code, name: 'Bob' });
  const state = nextEvent(alice, 'draw:state');
  await request(gm, 'room:sync');
  await request(alice, 'room:sync');
  await request(bob, 'room:sync');
  let mapRec = null;
  if (map) {
    mapRec = await uploadMap(room.code, gmKey);
    await sleep(50);
  }
  return { room, gm, gmKey, gmMe: gmJoin.me, alice, aliceMe: aJoin.me, aliceKey: aJoin.key, bob, bobMe: bJoin.me, state: await state, map: mapRec };
}

const stroke = (extra = {}) => ({ kind: 'free', color: '#e5534b', width: 4, pts: [10, 10, 20, 15, 30, 12], ...extra });

// ---------------------------------------------------------------- server tests
test('draw module loads and syncs an empty state', async () => {
  const health = await (await fetch(`${srv.url}/api/health`)).json();
  assert.ok(health.modules.includes('draw'));
  assert.deepEqual(health.failed ?? [], []);
  const { state } = await table();
  assert.deepEqual(state, { mapId: null, drawings: [] });
});

test('a drawing is validated, broadcast to everyone and persisted', async () => {
  const { gm, alice, bob, aliceMe } = await table();
  const seenByGM = nextEvent(gm, 'draw:added');
  const seenByBob = nextEvent(bob, 'draw:added');
  const res = await request(alice, 'draw:add', {
    drawings: [stroke({ color: 'javascript:alert(1)', width: 999, layer: 'gm', ownerId: 'someone', evil: '<script>' })],
  });
  assert.equal(res.ok, true, res.error);
  const [d] = (await seenByBob).drawings;
  assert.equal((await seenByGM).drawings[0].id, d.id);
  assert.equal(d.id, res.ids[0]);
  assert.equal(d.ownerId, aliceMe.id, 'players cannot draw in someone else\'s name');
  assert.equal(d.layer, 'map', 'players cannot use the GM layer');
  assert.equal(d.color, '#e8c15a', 'bad colours fall back to the default');
  assert.equal(d.width, LIMITS.maxWidth);
  assert.equal(d.evil, undefined, 'unknown fields are dropped');
  const got = await request(bob, 'draw:get');
  assert.deepEqual(got.drawings.map((x) => x.id), [d.id]);
});

test('bad drawings are rejected', async () => {
  const { alice } = await table();
  const bad = async (drawing, re) => {
    const r = await request(alice, 'draw:add', { drawings: [drawing] });
    assert.equal(r.ok, false, JSON.stringify(drawing).slice(0, 80));
    if (re) assert.match(r.error, re);
  };
  await bad({ kind: 'blob', pts: [0, 0] }, /kind/);
  await bad({ kind: 'line', pts: [0, 0, 1] });
  await bad({ kind: 'rect', pts: [0, 0] });
  await bad({ kind: 'free', pts: [0, 'x'] });
  await bad({ kind: 'free', pts: new Array(LIMITS.freePoints * 2 + 2).fill(1) }, /points/);
  await bad({ kind: 'text', pts: [0, 0], text: '   ' }, /text/);
  await bad({ kind: 'free', pts: [0, 0], id: '../etc' }, /id/);
  const tooMany = await request(alice, 'draw:add', { drawings: new Array(LIMITS.batch + 1).fill(stroke()) });
  assert.equal(tooMany.ok, false);
  const none = await request(alice, 'draw:add', { drawings: [] });
  assert.equal(none.ok, false);
  // Coordinates are clamped, text is cleaned and capped.
  const ok = await request(alice, 'draw:add', {
    drawings: [{ kind: 'text', pts: [1e9, -1e9], text: `a‮b\n${'x'.repeat(500)}\n3\n4\n5\n6\n7\n8\n9\n10`, size: 1 }],
  });
  assert.equal(ok.ok, true, ok.error);
  const [t] = (await request(alice, 'draw:get')).drawings.filter((d) => d.kind === 'text');
  assert.deepEqual(t.pts, [100000, -100000]);
  assert.ok(t.text.length <= LIMITS.textChars && t.text.split('\n').length <= LIMITS.textLines);
  assert.ok(!t.text.includes('‮'));
  assert.equal(t.size, LIMITS.minFont);
});

test('owners and the GM can remove drawings; others cannot', async () => {
  const { gm, alice, bob } = await table();
  const a = (await request(alice, 'draw:add', { drawings: [stroke()] })).ids[0];
  const g = (await request(gm, 'draw:add', { drawings: [stroke({ kind: 'line', pts: [0, 0, 50, 50] })] })).ids[0];

  const denied = await request(bob, 'draw:remove', { ids: [a] });
  assert.equal(denied.ok, false);
  assert.match(denied.error, /own/);
  const denied2 = await request(alice, 'draw:remove', { ids: [a, g] });
  assert.equal(denied2.ok, false, 'a batch with someone else\'s drawing is refused as a whole');

  const gone = nextEvent(bob, 'draw:removed');
  assert.equal((await request(alice, 'draw:remove', { ids: [a] })).removed, 1);
  assert.deepEqual((await gone).ids, [a]);
  const b = (await request(bob, 'draw:add', { drawings: [stroke()] })).ids[0];
  assert.equal((await request(gm, 'draw:remove', { ids: [b, g, 'd_doesnotexist'] })).removed, 2);
  assert.deepEqual((await request(alice, 'draw:get')).drawings, []);
});

test('undo restores a drawing with its id; the GM can restore other people\'s drawings', async () => {
  const { gm, alice, bob, aliceMe } = await table();
  const id = 'd_alicestroke01';
  assert.equal((await request(alice, 'draw:add', { drawings: [stroke({ id })] })).ok, true);
  const dup = await request(alice, 'draw:add', { drawings: [stroke({ id })] });
  assert.equal(dup.ok, false, 'ids cannot be reused while they exist');
  await request(gm, 'draw:clear', {});
  const back = nextEvent(bob, 'draw:added');
  const res = await request(gm, 'draw:add', { drawings: [stroke({ id, ownerId: aliceMe.id })] });
  assert.equal(res.ok, true, res.error);
  const [d] = (await back).drawings;
  assert.equal(d.id, id);
  assert.equal(d.ownerId, aliceMe.id);
  assert.equal((await request(alice, 'draw:remove', { ids: [id] })).removed, 1, 'the owner still owns it');
});

test('clear mine vs GM clear all', async () => {
  const { gm, alice, bob } = await table();
  await request(alice, 'draw:add', { drawings: [stroke(), stroke()] });
  await request(bob, 'draw:add', { drawings: [stroke()] });
  await request(gm, 'draw:add', { drawings: [stroke()] });
  assert.equal((await request(alice, 'draw:clear', {})).removed, 2, 'a player only clears their own');
  assert.equal((await request(bob, 'draw:get')).drawings.length, 2);
  assert.equal((await request(gm, 'draw:clear', { mine: true })).removed, 1);
  await request(alice, 'draw:add', { drawings: [stroke()] });
  const cleared = nextEvent(alice, 'draw:removed');
  assert.equal((await request(gm, 'draw:clear', {})).removed, 2);
  assert.equal((await cleared).ids.length, 2);
  assert.deepEqual((await request(bob, 'draw:get')).drawings, []);
});

test('GM-layer drawings and previews never reach players', async () => {
  const { gm, alice, bob } = await table({ map: true, fog: false });
  const aliceLog = record(alice);
  const bobLog = record(bob);
  const secret = 'Ambush here SECRET-GM-NOTE';
  const res = await request(gm, 'draw:add', {
    drawings: [{ kind: 'text', layer: 'gm', pts: [100, 100], text: secret, size: 30 }, stroke({ layer: 'gm', color: '#123456' })],
  });
  assert.equal(res.ok, true, res.error);
  await request(gm, 'draw:live', { phase: 'start', kind: 'free', layer: 'gm', color: '#123456', pts: [1, 2, 3, 4] });
  // A visible map-layer drawing goes through, proving the players were listening.
  const visible = nextEvent(alice, 'draw:added');
  await request(gm, 'draw:add', { drawings: [stroke()] });
  await visible;
  assert.equal((await request(gm, 'draw:get')).drawings.length, 3, 'the GM sees everything');
  assert.equal((await request(alice, 'draw:get')).drawings.length, 1);
  for (const log of [aliceLog, bobLog]) {
    const all = log.map((e) => e.json).join('\n');
    assert.ok(!all.includes('SECRET-GM-NOTE'), 'GM-layer text leaked');
    assert.ok(!all.includes('#123456'), 'GM-layer stroke or preview leaked');
  }
});

test('fog: GM drawings in fog are withheld until revealed; party drawings always show', async () => {
  const { gm, alice, bob, map } = await table({ map: true });
  const aliceLog = record(alice);
  // Fog is on by default: nothing is revealed yet.
  const hidden = await request(gm, 'draw:add', {
    drawings: [{ kind: 'text', pts: [500, 500], text: 'Hidden FOGGED-NOTE', size: 20 }],
  });
  assert.equal(hidden.ok, true, hidden.error);
  const partyStroke = nextEvent(bob, 'draw:added');
  await request(alice, 'draw:add', { drawings: [stroke({ pts: [500, 500, 520, 520] })] });
  assert.equal((await partyStroke).drawings.length, 1, 'players see each other\'s drawings in fog');
  assert.deepEqual((await request(bob, 'draw:get')).drawings.map((d) => d.kind), ['free']);
  assert.ok(!aliceLog.some((e) => e.json.includes('FOGGED-NOTE')));

  // GM previews on a fogged map stay with the GM too.
  await request(gm, 'draw:live', { phase: 'start', kind: 'line', color: '#abcdef', pts: [500, 500, 600, 600] });

  // Reveal the area: the note arrives live.
  const revealed = nextEvent(alice, 'draw:added', (m) => m.drawings.some((d) => d.text?.includes('FOGGED-NOTE')));
  assert.equal((await request(gm, 'fog:op', { mapId: map.id, op: { t: 'rect', m: 'r', x: 450, y: 450, w: 100, h: 100 } })).ok, true);
  await revealed;
  // Hide it again: it is withdrawn.
  const withdrawn = nextEvent(alice, 'draw:removed', (m) => m.ids.includes(hidden.ids[0]));
  await request(gm, 'fog:op', { mapId: map.id, op: { t: 'rect', m: 'h', x: 0, y: 0, w: 2000, h: 2000 } });
  await withdrawn;
  assert.equal((await request(alice, 'draw:get')).drawings.length, 1);
  assert.ok(!aliceLog.some((e) => e.json.includes('#abcdef')), 'GM preview leaked through fog');
});

test('live previews are relayed and validated, never stored', async () => {
  const { alice, bob, aliceMe } = await table({ map: true, fog: false });
  const got = nextEvent(bob, 'draw:live', (m) => m.phase === 'start');
  const r = await request(alice, 'draw:live', { phase: 'start', kind: 'free', color: '#5fd08a', width: 4, pts: [1, 2, 3, 4], layer: 'gm' });
  assert.equal(r.ok, true, r.error);
  const m = await got;
  assert.equal(m.by, aliceMe.id);
  assert.equal(m.name, 'Alice');
  assert.equal(m.layer, 'map');
  assert.deepEqual(m.pts, [1, 2, 3, 4]);
  assert.equal((await request(alice, 'draw:live', { phase: 'add', kind: 'free', pts: new Array(LIMITS.livePoints * 2 + 2).fill(0) })).ok, false);
  assert.equal((await request(alice, 'draw:live', { phase: 'start', kind: 'text', pts: [0, 0] })).ok, false);
  assert.equal((await request(alice, 'draw:live', { phase: 'nope' })).ok, false);
  const end = nextEvent(bob, 'draw:live', (x) => x.phase === 'end');
  await request(alice, 'draw:live', { phase: 'end' });
  await end;
  assert.deepEqual((await request(bob, 'draw:get')).drawings, []);
});

test('drawings are kept per map, follow the active map and go with a removed map', async () => {
  const { room, gm, gmKey, alice, map } = await table({ map: true, fog: false });
  await request(alice, 'draw:add', { drawings: [stroke()] });
  assert.equal((await request(alice, 'draw:add', { mapId: 'other', drawings: [stroke()] })).ok, false, 'stale map is refused');
  const second = await uploadMap(room.code, gmKey);
  await sleep(50);
  assert.deepEqual((await request(alice, 'draw:get')).drawings, [], 'the new map starts clean');
  await request(alice, 'draw:add', { mapId: second.id, drawings: [stroke(), stroke()] });
  await request(gm, 'map:activate', { id: map.id });
  const first = await request(alice, 'draw:get');
  assert.equal(first.mapId, map.id);
  assert.equal(first.drawings.length, 1);
  await request(gm, 'map:remove', { id: second.id });
  await request(gm, 'map:activate', { id: map.id });
  const all = srv.db
    ? srv.db.prepare('SELECT COUNT(*) AS n FROM draw_shapes WHERE room_code = ?').get(room.code).n
    : null;
  if (all !== null) assert.equal(all, 1, 'drawings of the removed map are deleted');
});

test('per-player limits hold', async () => {
  const { alice } = await table();
  const batch = () => new Array(LIMITS.batch).fill(0).map(() => stroke({ pts: [0, 0] }));
  let added = 0;
  for (let i = 0; i < Math.ceil(LIMITS.playerDrawings / LIMITS.batch); i++) {
    const r = await request(alice, 'draw:add', { drawings: batch() });
    assert.equal(r.ok, true, r.error);
    added += LIMITS.batch;
    await sleep(130); // stay under the rate limit
  }
  assert.equal(added, LIMITS.playerDrawings);
  const over = await request(alice, 'draw:add', { drawings: [stroke()] });
  assert.equal(over.ok, false);
  assert.match(over.error, /at most/);
});

test('drawings survive a server restart', async () => {
  const { room, gmKey, alice } = await table();
  await request(alice, 'draw:add', { drawings: [stroke({ kind: 'ellipse', pts: [0, 0, 40, 20], fill: true })] });
  await srv.close();
  srv = await startServer({ port: 0, host: '127.0.0.1', dataDir, log: quiet });
  const gm = await client();
  await request(gm, 'room:join', { code: room.code, name: 'DM', key: gmKey });
  const state = nextEvent(gm, 'draw:state');
  await request(gm, 'room:sync');
  const { drawings } = await state;
  assert.equal(drawings.length, 1);
  assert.equal(drawings[0].kind, 'ellipse');
  assert.equal(drawings[0].fill, true);
});

test('scenes: drawings follow each viewer\'s scene and are copied when a scene is duplicated', async () => {
  const { room, gm, gmKey, alice, map } = await table({ map: true, fog: false });
  // The GM preps a second scene privately (activate=false keeps players where they are).
  const form = new FormData();
  form.append('name', 'Lair');
  form.append('activate', 'false');
  form.append('file', new Blob([PNG], { type: 'image/png' }), 'lair.png');
  const up = await fetch(`${srv.url}/api/rooms/${room.code}/maps`, { method: 'POST', headers: { 'X-Player-Key': gmKey }, body: form });
  assert.equal(up.status, 201);
  const lair = (await up.json()).map;
  await request(gm, 'scene:view', { id: lair.id });
  await sleep(50);

  const aliceLog = record(alice);
  const res = await request(gm, 'draw:add', { drawings: [{ kind: 'text', pts: [10, 10], text: 'PRIVATE-LAIR-NOTE', size: 20 }] });
  assert.equal(res.ok, true, res.error);
  assert.equal((await request(gm, 'draw:get')).mapId, lair.id);
  const aliceView = await request(alice, 'draw:get');
  assert.equal(aliceView.mapId, map.id, 'Alice still looks at the main scene');
  assert.deepEqual(aliceView.drawings, []);
  await request(gm, 'draw:live', { phase: 'start', kind: 'line', color: '#fedcba', pts: [0, 0, 5, 5] });
  // Removals on another scene are not sent to Alice either.
  const tmp = await request(gm, 'draw:add', { drawings: [stroke()] });
  await request(gm, 'draw:remove', { ids: tmp.ids });
  await sleep(50);
  assert.ok(!aliceLog.some((e) => e.event.startsWith('draw:')), 'Alice got events from a scene she is not on');

  // Duplicate the lair: the copy gets its own drawings.
  const dup = await request(gm, 'scene:duplicate', { id: lair.id });
  assert.equal(dup.ok, true, dup.error);
  await sleep(50);
  const rows = srv.db.prepare('SELECT map_id FROM draw_shapes WHERE room_code = ?').all(room.code).map((r) => r.map_id);
  assert.equal(rows.filter((m) => m === dup.scene.id).length, 1, 'the duplicate has a copy');

  // Moving the players there delivers the drawing.
  const state = nextEvent(alice, 'draw:state', (s) => s.mapId === lair.id);
  await request(gm, 'scene:move', { id: lair.id });
  const moved = await state;
  assert.equal(moved.drawings.length, 1);
  assert.ok(!aliceLog.some((e) => e.event === 'draw:live' && e.json.includes('#fedcba')), 'preview from another scene leaked');
});
