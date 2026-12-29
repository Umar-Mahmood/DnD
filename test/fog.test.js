import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import { covers, isRevealed } from '../server/modules/fog/geometry.js';

const quiet = { log() {}, info() {}, warn() {}, error() {} };
let srv;
let dataDir;
const clients = [];

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-fog-'));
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

const request = (socket, event, data = {}) => socket.timeout(3000).emitWithAck(event, data);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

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

function collect(socket, event) {
  const seen = [];
  const fn = (d) => seen.push(d);
  socket.on(event, fn);
  return { seen, stop: () => socket.off(event, fn) };
}

// 1x1 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
const imageForm = (fields) => {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, String(v));
  form.append('file', new Blob([PNG], { type: 'image/png' }), 'img.png');
  return form;
};

async function post(url, form, key) {
  const res = await fetch(srv.url + url, { method: 'POST', headers: { 'X-Player-Key': key }, body: form });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function setup() {
  const res = await fetch(`${srv.url}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomName: 'Fog Test', playerName: 'DM' }),
  });
  const { room, key: gmKey } = await res.json();
  const gm = await client();
  await request(gm, 'room:join', { code: room.code, name: 'DM', key: gmKey });
  await request(gm, 'room:sync');
  const alice = await client();
  const aJoin = await request(alice, 'room:join', { code: room.code, name: 'Alice' });
  await request(alice, 'room:sync');

  const playerMap = nextEvent(alice, 'map:state', (s) => s.active);
  const gmMap = nextEvent(gm, 'map:state', (s) => s.active);
  const up = await post(`/api/rooms/${room.code}/maps`, imageForm({ name: 'Crypt' }), gmKey);
  assert.equal(up.status, 201);
  return { room, gm, gmKey, alice, aliceId: aJoin.me.id, aliceKey: aJoin.key, map: up.body.map, playerMap: await playerMap, gmMap: await gmMap };
}

const rect = (m, x, y, w, h) => ({ t: 'rect', m, x, y, w, h });

test('geometry: rect, polygon, brush, reveal-all and ordering', () => {
  assert.equal(covers(rect('r', 0, 0, 10, 10), 5, 5), true);
  assert.equal(covers(rect('r', 0, 0, 10, 10), 11, 5), false);
  const tri = { t: 'poly', m: 'r', pts: [0, 0, 100, 0, 0, 100] };
  assert.equal(covers(tri, 10, 10), true);
  assert.equal(covers(tri, 90, 90), false);
  const stroke = { t: 'brush', m: 'r', r: 5, pts: [0, 0, 100, 0] };
  assert.equal(covers(stroke, 50, 4), true);
  assert.equal(covers(stroke, 50, 6), false);
  assert.equal(covers({ t: 'brush', m: 'r', r: 5, pts: [10, 10] }, 13, 13), true);
  assert.equal(covers({ t: 'all', m: 'r' }, 1e5, -1e5), true);

  assert.equal(isRevealed([], 5, 5), false, 'everything starts fogged');
  const ops = [rect('r', 0, 0, 100, 100), rect('h', 40, 40, 20, 20)];
  assert.equal(isRevealed(ops, 10, 10), true);
  assert.equal(isRevealed(ops, 50, 50), false, 'a later hide wins');
  assert.equal(isRevealed([...ops, { t: 'all', m: 'r' }], 50, 50), true);
});

test('players never get the real map while fogged; the player view is served instead', async () => {
  const { room, gm, gmKey, alice, aliceKey, map, playerMap, gmMap } = await setup();
  assert.equal(gmMap.active.url, map.url, 'GM gets the real map');
  assert.equal(playerMap.active.url, null, 'new maps start fogged: no image for players yet');
  assert.equal(playerMap.active.fogged, true);
  assert.equal(JSON.stringify(playerMap).includes(map.url), false);

  const fogP = await request(alice, 'fog:get');
  assert.deepEqual(fogP.fog, { mapId: map.id, enabled: true, ops: [], rev: 0, w: 0, h: 0 });
  const fogG = await request(gm, 'fog:get');
  assert.equal(fogG.fog.viewRev, -1);
  assert.equal(fogG.fog.defaultEnabled, true);

  // Only the GM may upload a player view, and only for the current revision.
  const asPlayer = await post(`/api/rooms/${room.code}/fog/view`, imageForm({ mapId: map.id, rev: 0 }), aliceKey);
  assert.equal(asPlayer.status, 403);
  const opAck = await request(gm, 'fog:op', { mapId: map.id, op: rect('r', 0, 0, 50, 50) });
  assert.equal(opAck.rev, 1);
  const stale = await post(`/api/rooms/${room.code}/fog/view`, imageForm({ mapId: map.id, rev: 0 }), gmKey);
  assert.equal(stale.body.stale, true);

  const viewForPlayer = nextEvent(alice, 'map:state', (s) => s.active?.url);
  const meta = nextEvent(gm, 'fog:meta', (m) => m.viewRev === 1);
  const view = await post(`/api/rooms/${room.code}/fog/view`, imageForm({ mapId: map.id, rev: 1 }), gmKey);
  assert.equal(view.status, 201);
  const pState = await viewForPlayer;
  assert.match(pState.active.url, /^\/uploads\/[A-Za-z0-9_-]+\.png$/);
  assert.notEqual(pState.active.url, map.url);
  assert.equal((await meta).viewValid, true);
  const dup = await post(`/api/rooms/${room.code}/fog/view`, imageForm({ mapId: map.id, rev: 1 }), gmKey);
  assert.equal(dup.body.stale, true, 'a second GM tab does not replace an up-to-date view');

  // A reveal keeps the (now slightly outdated, but safe) view.
  const keep = collect(alice, 'map:state');
  await request(gm, 'fog:op', { mapId: map.id, op: rect('r', 100, 100, 10, 10) });
  await wait(80);
  keep.stop();
  assert.equal(keep.seen.length, 0);

  // A hide withdraws it: it might show what is now fogged.
  const withdrawn = nextEvent(alice, 'map:state', (s) => s.active && s.active.url === null);
  await request(gm, 'fog:op', { mapId: map.id, op: rect('h', 0, 0, 10, 10) });
  await withdrawn;

  // Fog off: players get the real map and no fog operations.
  const real = nextEvent(alice, 'map:state', (s) => s.active?.url === map.url);
  const off = nextEvent(alice, 'fog:state', (s) => s.enabled === false);
  assert.equal((await request(gm, 'fog:enable', { mapId: map.id, enabled: false })).ok, true);
  await real;
  assert.deepEqual((await off).ops, []);

  // Back on: the real URL disappears again.
  const hidden = nextEvent(alice, 'map:state', (s) => s.active && s.active.url === null);
  await request(gm, 'fog:enable', { mapId: map.id, enabled: true });
  await hidden;

  // Removing the map removes its fog and the player view file.
  const viewFile = path.join(dataDir, 'uploads', path.basename(pState.active.url));
  assert.equal(fs.existsSync(viewFile), true);
  assert.equal((await request(gm, 'map:remove', { id: map.id })).ok, true);
  await wait(50);
  assert.equal(fs.existsSync(viewFile), false);
  assert.equal(srv.rooms.getState(room.code, 'fog').maps[map.id], undefined);
});

test('tokens in fog are not sent to players; party tokens always are', async () => {
  const { gm, alice, aliceId, map } = await setup();
  const added = collect(alice, 'token:added');
  const goblin = (await request(gm, 'token:add', { name: 'Goblin', x: 300, y: 300 })).token;
  const ally = (await request(gm, 'token:add', { name: 'Ally', x: 320, y: 320, ownerId: aliceId })).token;
  const mine = (await request(alice, 'token:add', { name: 'Thalia', x: 340, y: 340 })).token;
  await wait(80);
  assert.deepEqual(added.seen.map((t) => t.id).sort(), [ally.id, mine.id].sort(), 'the goblin in fog is never sent');

  // Sync snapshot is filtered too.
  const snap = nextEvent(alice, 'tokens:state');
  await request(alice, 'room:sync');
  assert.deepEqual((await snap).tokens.map((t) => t.name).sort(), ['Ally', 'Thalia']);

  // GM moves inside fog: nothing reaches the player.
  const moved = collect(alice, 'token:moved');
  await request(gm, 'token:move', { id: goblin.id, x: 310, y: 300 });
  await wait(60);
  assert.equal(moved.seen.length, 0);

  // Revealing the area sends the goblin; moves then arrive normally.
  const appears = nextEvent(alice, 'token:added', (t) => t.id === goblin.id);
  await request(gm, 'fog:op', { mapId: map.id, op: { t: 'poly', m: 'r', pts: [200, 200, 500, 200, 500, 500, 200, 500] } });
  assert.equal((await appears).name, 'Goblin');
  const step = nextEvent(alice, 'token:moved', (m) => m.id === goblin.id);
  await request(gm, 'token:move', { id: goblin.id, x: 400, y: 400 });
  assert.deepEqual(await step, { id: goblin.id, x: 400, y: 400 });

  // Walking into fog removes it from the player's table.
  const leaves = nextEvent(alice, 'token:removed', (t) => t.id === goblin.id);
  await request(gm, 'token:move', { id: goblin.id, x: 900, y: 900 });
  await leaves;

  // Brush reveal brings it back; hiding takes it away; undo brings it back.
  const back = nextEvent(alice, 'token:added', (t) => t.id === goblin.id);
  await request(gm, 'fog:op', { mapId: map.id, op: { t: 'brush', m: 'r', r: 40, pts: [850, 900, 950, 900] } });
  await back;
  const gone = nextEvent(alice, 'token:removed', (t) => t.id === goblin.id);
  await request(gm, 'fog:op', { mapId: map.id, op: rect('h', 880, 880, 40, 40) });
  await gone;
  const undone = nextEvent(alice, 'token:added', (t) => t.id === goblin.id);
  await request(gm, 'fog:undo', { mapId: map.id });
  await undone;

  // Reset fogs everything; reveal all shows everything.
  const reset = nextEvent(alice, 'token:removed', (t) => t.id === goblin.id);
  const resetState = nextEvent(alice, 'fog:state', (s) => s.ops.length === 0);
  await request(gm, 'fog:reset', { mapId: map.id });
  await reset;
  await resetState;
  const all = nextEvent(alice, 'token:added', (t) => t.id === goblin.id);
  await request(gm, 'fog:revealAll', { mapId: map.id });
  await all;

  // The GM always sees every token.
  const gmSnap = nextEvent(gm, 'tokens:state');
  await request(gm, 'fog:reset', { mapId: map.id });
  await request(gm, 'room:sync');
  assert.equal((await gmSnap).tokens.length, 3);
});

test('permissions, validation, limits and persistence', async () => {
  const { room, gm, alice, map } = await setup();
  for (const ev of ['fog:op', 'fog:undo', 'fog:reset', 'fog:revealAll', 'fog:enable', 'fog:settings', 'fog:dims']) {
    const res = await request(alice, ev, { mapId: map.id, op: rect('r', 0, 0, 10, 10), enabled: false, w: 10, h: 10 });
    assert.equal(res.ok, false, `${ev} is GM only`);
  }
  const bad = [
    { t: 'rect', m: 'x', x: 0, y: 0, w: 5, h: 5 },
    { t: 'circle', m: 'r' },
    { t: 'rect', m: 'r', x: 0, y: 0, w: 0, h: 5 },
    { t: 'rect', m: 'r', x: 'a', y: 0, w: 5, h: 5 },
    { t: 'poly', m: 'r', pts: [0, 0, 1, 1] },
    { t: 'poly', m: 'r', pts: [0, 0, 1, 1, 2] },
    { t: 'brush', m: 'r', r: 5, pts: new Array(4000).fill(1) },
    { t: 'all', m: 'r' },
    'nope',
  ];
  for (const op of bad) assert.equal((await request(gm, 'fog:op', { mapId: map.id, op })).ok, false, JSON.stringify(op).slice(0, 60));
  assert.equal((await request(gm, 'fog:op', { mapId: 'm_nothere', op: rect('r', 0, 0, 5, 5) })).ok, false);
  assert.equal((await request(gm, 'fog:undo', { mapId: map.id })).error, 'Nothing to undo');

  // Coordinates are clamped and negative rectangles normalised.
  const ok = nextEvent(gm, 'fog:op');
  await request(gm, 'fog:op', { mapId: map.id, op: { t: 'rect', m: 'r', x: 50, y: 50, w: -20, h: -10, extra: '<script>' } });
  assert.deepEqual((await ok).op, { t: 'rect', m: 'r', x: 30, y: 40, w: 20, h: 10 });

  await request(gm, 'fog:dims', { mapId: map.id, w: 1400, h: 900 });
  assert.equal((await request(gm, 'fog:settings', { defaultEnabled: false })).defaultEnabled, false);

  srv.rooms.flush();
  const row = srv.db.prepare("SELECT json FROM room_state WHERE room_code = ? AND ns = 'fog'").get(room.code);
  const saved = JSON.parse(row.json);
  assert.equal(saved.defaultEnabled, false);
  assert.equal(saved.maps[map.id].ops.length, 1);
  assert.equal(saved.maps[map.id].w, 1400);

  // A reconnecting player gets the fog of the active map on sync.
  const again = await client();
  const aJoin = await request(again, 'room:join', { code: room.code, name: 'Late' });
  assert.ok(aJoin.ok);
  const synced = nextEvent(again, 'fog:state');
  await request(again, 'room:sync');
  const st = await synced;
  assert.equal(st.mapId, map.id);
  assert.equal(st.ops.length, 1);
  assert.equal(st.viewRev, undefined, 'GM-only fields are not sent to players');

  // Deleting the map drops its fog.
  await request(gm, 'map:remove', { id: map.id });
  assert.equal(srv.rooms.getState(room.code, 'fog').maps[map.id], undefined);
});

test('fog requests are rate limited', async () => {
  const { gm, map } = await setup();
  const results = await Promise.all(Array.from({ length: 70 }, (_, i) => request(gm, 'fog:op', { mapId: map.id, op: rect('r', i, i, 5, 5) })));
  assert.ok(results.some((r) => !r.ok && /too fast/.test(r.error)));
});
