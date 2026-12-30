// F-045 token vision, walls & doors + F-060 party vision: geometry unit tests,
// leak tests (tokens and walls behind walls are never sent to players),
// movement blocking, doors, sharing/conditions, fog interplay, persistence.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import * as G from '../public/js/modules/lighting-geometry.js';

// ======================================================= geometry (pure)
const box = { x: 0, y: 0, w: 1000, h: 1000 };
const vis = (x, y, walls, r = Infinity) => G.computeVisibility(x, y, r, G.buildWallIndex(walls), { bounds: box });
const W = (id, x1, y1, x2, y2, t = 'wall', s) => ({ id, x1, y1, x2, y2, t, ...(s ? { s } : {}) });

test('geometry: walls block sight, range clips, doors/windows/one-way/illusion behave', () => {
  const wall = [W('a', 500, 0, 500, 1000)];
  let p = vis(100, 500, wall);
  assert.equal(G.polyContains(p, 400, 100), true);
  assert.equal(G.polyContains(p, 600, 500), false, 'behind the wall');
  assert.deepEqual([...p.seen], ['a']);

  p = vis(100, 500, [], 200);
  assert.equal(G.polyContains(p, 290, 500), true);
  assert.equal(G.polyContains(p, 310, 500), false, 'outside the range');
  assert.equal(G.computeVisibility(100, 500, 0, G.buildWallIndex([])).pts.length, 0, 'no range, no polygon');

  assert.equal(G.polyContains(vis(100, 500, [W('d', 500, 0, 500, 1000, 'door', 'closed')]), 600, 500), false);
  assert.equal(G.polyContains(vis(100, 500, [W('d', 500, 0, 500, 1000, 'door', 'locked')]), 600, 500), false);
  assert.equal(G.polyContains(vis(100, 500, [W('d', 500, 0, 500, 1000, 'door', 'open')]), 600, 500), true);
  assert.equal(G.polyContains(vis(100, 500, [W('w', 500, 0, 500, 1000, 'window')]), 600, 500), true, 'windows let sight through');
  assert.equal(G.polyContains(vis(100, 500, [W('i', 500, 0, 500, 1000, 'illusion')]), 600, 500), false);
  // One-way: drawn bottom -> top, it blocks viewers on its right (x > 500) only.
  const ow = [W('o', 500, 1000, 500, 0, 'oneway')];
  assert.equal(G.polyContains(vis(100, 500, ow), 600, 500), true);
  assert.equal(G.polyContains(vis(900, 500, ow), 400, 500), false);

  // Looking through a doorway gap between two walls.
  const gap = [W('a', 500, 0, 500, 450), W('b', 500, 550, 500, 1000)];
  p = vis(100, 500, gap);
  assert.equal(G.polyContains(p, 700, 500), true, 'straight through the gap');
  assert.equal(G.polyContains(p, 700, 100), false, 'not around the corner');
});

test('geometry: movement blocking', () => {
  const walls = [W('a', 500, 0, 500, 1000), W('d', 0, 600, 400, 600, 'door', 'closed'), W('o', 0, 800, 400, 800, 'door', 'open'), W('i', 600, 0, 600, 1000, 'illusion'), W('n', 700, 0, 700, 1000, 'window')];
  assert.equal(G.moveBlocked(100, 100, 600, 100, walls)?.id, 'a');
  assert.equal(G.moveBlocked(100, 100, 400, 100, walls), null);
  assert.equal(G.moveBlocked(100, 500, 100, 700, walls)?.id, 'd');
  assert.equal(G.moveBlocked(100, 700, 100, 900, walls), null, 'open doors let you through');
  assert.equal(G.moveBlocked(550, 100, 650, 100, walls), null, 'illusions do not block movement');
  assert.equal(G.moveBlocked(650, 100, 750, 100, walls)?.id, 'n', 'windows block movement');
  assert.equal(G.moveBlocked(100, 100, 500, 0, walls)?.id, 'a', 'touching a wall end counts');
});

test('geometry: spatial index matches brute force; 500 walls x 50 tokens is fast', () => {
  let seed = 42;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const walls = [];
  for (let i = 0; i < 500; i++) {
    const x = rnd() * 3000;
    const y = rnd() * 3000;
    walls.push(W(`w${i}`, x, y, x + rnd() * 200 - 100, y + rnd() * 200 - 100, i % 10 === 0 ? 'door' : 'wall', i % 20 === 0 ? 'open' : 'closed'));
  }
  const fast = G.buildWallIndex(walls);
  const brute = G.buildWallIndex(walls, 1e7); // one cell: every ray tests every wall
  const bounds = { x: 0, y: 0, w: 3000, h: 3000 };
  for (let k = 0; k < 10; k++) {
    const x = rnd() * 3000;
    const y = rnd() * 3000;
    const a = G.computeVisibility(x, y, Infinity, fast, { bounds });
    const b = G.computeVisibility(x, y, Infinity, brute, { bounds });
    assert.deepEqual(a.pts, b.pts, 'indexed ray casting must equal brute force');
  }
  const t0 = performance.now();
  for (let k = 0; k < 50; k++) G.computeVisibility(rnd() * 3000, rnd() * 3000, Infinity, fast, { bounds });
  const ms = performance.now() - t0;
  assert.ok(ms < 1500, `50 unlimited polygons over 500 walls took ${ms.toFixed(0)} ms`);
});

test('geometry: polygon from visible walls only equals the full one (client prediction)', () => {
  const walls = [W('a', 300, 0, 300, 400), W('b', 300, 600, 300, 1000), W('c', 700, 0, 700, 1000), W('hidden', 800, 100, 900, 900)];
  const full = vis(100, 500, walls);
  const known = walls.filter((w) => full.seen.has(w.id));
  assert.equal(full.seen.has('hidden'), false, 'a wall hidden behind another is never seen');
  const part = vis(100, 500, known);
  for (let x = 0; x <= 1000; x += 37) for (let y = 0; y <= 1000; y += 41) {
    assert.equal(G.polyContains(part, x, y), G.polyContains(full, x, y), `(${x}, ${y})`);
  }
});

test('geometry: explored memory raster, encode/decode, darkvision by species', () => {
  const ex = G.newExplored(10);
  const p = vis(100, 500, [W('a', 500, 0, 500, 1000)]);
  G.explorePolygon(ex, p.pts, box);
  assert.equal(G.isExplored(ex, 10, 50), true);
  assert.equal(G.isExplored(ex, 70, 50), false, 'behind the wall');
  assert.equal(G.isExplored(ex, -5, 50), false, 'clipped to the map');
  const back = G.decodeExplored(JSON.parse(JSON.stringify(G.encodeExplored(ex))));
  for (const [i, j] of [[10, 50], [70, 50], [49, 99], [0, 0]]) assert.equal(G.isExplored(back, i, j), G.isExplored(ex, i, j));
  assert.equal(G.darkvisionOfSpecies('Hill Dwarf'), 60);
  assert.equal(G.darkvisionOfSpecies('Human'), 0);
  assert.equal(G.darkvisionOfSpecies('Drow'), 120);
});

// ===================================================== server integration
const quiet = { log() {}, info() {}, warn() {}, error() {} };
let srv;
let dataDir;
const clients = [];

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-lighting-'));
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
/** A token arriving for a player: token:added, or inside a batched tokens:diff. */
const appears = (socket, id) =>
  Promise.race([nextEvent(socket, 'token:added', (t) => t.id === id), nextEvent(socket, 'tokens:diff', (d) => d.added?.some((t) => t.id === id))]);
const vanishes = (socket, id) =>
  Promise.race([nextEvent(socket, 'token:removed', (t) => t.id === id), nextEvent(socket, 'tokens:diff', (d) => d.removed?.includes(id))]);
function record(socket) {
  const log = [];
  const fn = (event, data) => log.push({ event, data });
  socket.onAny(fn);
  return { log, stop: () => socket.offAny(fn), has: (needle) => JSON.stringify(log).includes(needle) };
}
async function ok(promise) {
  const res = await promise;
  assert.equal(res.ok, true, res.error);
  return res;
}

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
async function uploadMap(code, key, name = 'Dungeon') {
  const form = new FormData();
  form.append('name', name);
  form.append('file', new Blob([PNG], { type: 'image/png' }), 'map.png');
  const res = await fetch(`${srv.url}/api/rooms/${code}/maps`, { method: 'POST', headers: { 'X-Player-Key': key }, body: form });
  assert.equal(res.status, 201);
  return (await res.json()).map;
}

/**
 * A 1000x1000 scene, grid 70 px / 5 ft, fog off, vision on, and a wall along
 * x = 280 from top to bottom with a closed door between y = 210 and 280:
 *   West room (x < 280): the players. East room: the goblin.
 */
async function setup({ players = 1, vision = true } = {}) {
  const res = await fetch(`${srv.url}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomName: 'Vision Test', playerName: 'DM' }),
  });
  const { room, key: gmKey } = await res.json();
  const gm = await client();
  await request(gm, 'room:join', { code: room.code, name: 'DM', key: gmKey });
  await request(gm, 'room:sync');
  const map = await uploadMap(room.code, gmKey);
  await ok(request(gm, 'fog:enable', { mapId: map.id, enabled: false }));
  await ok(request(gm, 'lighting:dims', { mapId: map.id, w: 1000, h: 1000 }));
  const walls = await ok(
    request(gm, 'lighting:walls:add', {
      mapId: map.id,
      walls: [
        { x1: 280, y1: 0, x2: 280, y2: 210, t: 'wall' },
        { x1: 280, y1: 210, x2: 280, y2: 280, t: 'door' },
        { x1: 280, y1: 280, x2: 280, y2: 1000, t: 'wall' },
      ],
    })
  );
  if (vision) await ok(request(gm, 'lighting:settings', { mapId: map.id, enabled: true }));
  const out = { room, gm, gmKey, map, wallIds: walls.ids, doorId: walls.ids[1], players: [] };
  for (let i = 0; i < players; i++) {
    const s = await client();
    const j = await request(s, 'room:join', { code: room.code, name: `P${i}` });
    await request(s, 'room:sync');
    out.players.push({ socket: s, id: j.me.id, key: j.key, name: `P${i}` });
  }
  return out;
}
const addToken = async (socket, data) => (await ok(request(socket, 'token:add', { name: 'Tok', size: 1, ...data }))).token;

test('tokens behind walls are never sent to players; doors and line of sight decide (live and on sync)', async () => {
  const { room, gm, map, doorId, wallIds, players: [alice] } = await setup();
  const rec = record(alice.socket);
  const hero = await addToken(alice.socket, { name: 'Hero', x: 105, y: 105 });
  const goblin = await addToken(gm, { name: 'SneakyGoblin', x: 455, y: 245 });
  const ally = await addToken(gm, { name: 'Lantern', x: 175, y: 455 });
  await appears(alice.socket, ally.id);
  await wait(50);
  assert.equal(rec.has(goblin.id) || rec.has('SneakyGoblin'), false, 'token behind the wall leaked');

  // The goblin pacing around the other room: still nothing.
  for (const [x, y] of [[525, 105], [665, 385], [945, 945]]) await ok(request(gm, 'token:move', { id: goblin.id, x, y }));
  await ok(request(gm, 'token:update', { id: goblin.id, name: 'SneakyGoblinBoss' }));
  await wait(50);
  assert.equal(rec.has(goblin.id), false, 'moves/updates of an unseen token leaked');

  // Walls: the player knows the wall/door in front of them, not the far ones the GM adds.
  const far = await ok(request(gm, 'lighting:walls:add', { mapId: map.id, walls: [{ x1: 700, y1: 0, x2: 700, y2: 1000, t: 'secret' }] }));
  await wait(50);
  assert.equal(rec.has(far.ids[0]), false, 'a wall nobody has seen leaked');
  assert.equal(rec.has('"secret"'), false);
  const view = rec.log.filter((e) => e.event === 'lighting:sources' || e.event === 'lighting:view').map((e) => e.data);
  const known = new Set(view.flatMap((v) => (v.walls ?? []).map((w) => w.id)));
  assert.ok(known.has(doorId) && known.has(wallIds[0]), 'the visible wall and door are known');

  // Open the door: the goblin (now in line with the doorway) arrives; closing removes it.
  await ok(request(gm, 'token:move', { id: goblin.id, x: 385, y: 315 }));
  const added = appears(alice.socket, goblin.id);
  await ok(request(gm, 'lighting:door', { mapId: map.id, id: doorId, state: 'open' }));
  await added;
  const removed = vanishes(alice.socket, goblin.id);
  await ok(request(gm, 'lighting:door', { mapId: map.id, id: doorId, state: 'locked' }));
  await removed;
  assert.equal(rec.has('locked'), false, 'players never learn that a door is locked');

  // Fresh sync: same answer.
  const s2 = await client();
  await request(s2, 'room:join', { code: room.code, name: 'P0', key: alice.key });
  const snap = nextEvent(s2, 'tokens:state');
  const lv = nextEvent(s2, 'lighting:view');
  await request(s2, 'room:sync');
  assert.deepEqual((await snap).tokens.map((t) => t.name).sort(), ['Hero', 'Lantern']);
  const v = await lv;
  assert.equal(v.enabled, true);
  assert.deepEqual(v.sources.map((s) => s.id), [hero.id]);
  // Seen through the open doorway earlier: known now, but only as a plain wall.
  const farWall = v.walls.find((w) => w.id === far.ids[0]);
  if (farWall) assert.equal(farWall.t, 'wall', 'a secret door reads as a wall');
  assert.equal(JSON.stringify(v).includes('secret'), false);
  assert.equal(v.walls.find((w) => w.id === doorId).s, 'closed', 'locked reads as closed');
  rec.stop();
});

test('the player sees again as their token walks; vision off shows everything', async () => {
  const { gm, map, doorId, players: [alice] } = await setup();
  const hero = await addToken(alice.socket, { name: 'Hero', x: 245, y: 245 });
  const goblin = await addToken(gm, { name: 'Gob', x: 455, y: 245 });
  await ok(request(gm, 'lighting:door', { mapId: map.id, id: doorId, state: 'open' }));
  // Walk through the open doorway; the goblin is in plain sight now anyway.
  await ok(request(alice.socket, 'token:move', { id: hero.id, x: 315, y: 245 }));
  const gone = vanishes(alice.socket, goblin.id);
  // Step back behind the wall (north-west) where the doorway no longer lines up.
  await ok(request(alice.socket, 'token:move', { id: hero.id, x: 245, y: 245 }));
  await ok(request(alice.socket, 'token:move', { id: hero.id, x: 245, y: 35 }));
  await gone;
  // GM turns vision off: the goblin comes back (fog is off too).
  const back = appears(alice.socket, goblin.id);
  const view = nextEvent(alice.socket, 'lighting:view', (v) => v.enabled === false);
  await ok(request(gm, 'lighting:settings', { mapId: map.id, enabled: false }));
  await back;
  await view;
});

test('movement: players cannot move through walls or closed doors; snap-back; GM can', async () => {
  const { gm, map, doorId, players: [alice] } = await setup();
  const hero = await addToken(alice.socket, { name: 'Hero', x: 245, y: 245 });
  const snap = nextEvent(alice.socket, 'token:moved', (m) => m.id === hero.id);
  const res = await request(alice.socket, 'token:move', { id: hero.id, x: 315, y: 245 });
  assert.equal(res.ok, false);
  assert.match(res.error, /door is closed/);
  assert.deepEqual(await snap, { id: hero.id, x: 245, y: 245 }, 'the sender is told where the token really is');

  const res2 = await request(alice.socket, 'token:move', { id: hero.id, x: 315, y: 105 });
  assert.match(res2.error, /wall blocks/);
  // Long jumps are checked along the whole path.
  const res3 = await request(alice.socket, 'token:move', { id: hero.id, x: 945, y: 945 });
  assert.equal(res3.ok, false);

  // Sliding within the room is fine; through an open door too.
  await ok(request(alice.socket, 'token:move', { id: hero.id, x: 175, y: 245 }));
  await ok(request(gm, 'lighting:door', { mapId: map.id, id: doorId, state: 'open' }));
  await ok(request(alice.socket, 'token:move', { id: hero.id, x: 385, y: 245 }));
  // The GM ignores walls.
  await ok(request(gm, 'lighting:door', { mapId: map.id, id: doorId, state: 'closed' }));
  await ok(request(gm, 'token:move', { id: hero.id, x: 105, y: 105 }));
  // Illusions do not block movement, windows do.
  const ill = await ok(request(gm, 'lighting:walls:add', { mapId: map.id, walls: [{ x1: 0, y1: 140, x2: 280, y2: 140, t: 'illusion' }, { x1: 0, y1: 420, x2: 280, y2: 420, t: 'window' }] }));
  assert.equal(ill.ids.length, 2);
  await ok(request(alice.socket, 'token:move', { id: hero.id, x: 105, y: 175 }));
  const res4 = await request(alice.socket, 'token:move', { id: hero.id, x: 105, y: 455 });
  assert.equal(res4.ok, false);
});

test('doors: players open unlocked, known doors next to their tokens only', async () => {
  const { gm, map, doorId, wallIds, players: [alice, bob] } = await setup({ players: 2 });
  const far = await addToken(alice.socket, { name: 'Far', x: 35, y: 945 });
  // Bob has no token: he knows no walls, so the door does not exist for him.
  let res = await request(bob.socket, 'lighting:door', { mapId: map.id, id: doorId });
  assert.equal(res.ok, false);
  assert.match(res.error, /not found/i);
  res = await request(alice.socket, 'lighting:door', { mapId: map.id, id: doorId });
  assert.match(res.error, /next to the door/);
  // Plain walls are not doors.
  res = await request(alice.socket, 'lighting:door', { mapId: map.id, id: wallIds[0] });
  assert.equal(res.ok, false);

  await ok(request(alice.socket, 'token:move', { id: far.id, x: 245, y: 245 }));
  res = await ok(request(alice.socket, 'lighting:door', { mapId: map.id, id: doorId }));
  assert.equal(res.state, 'open');
  res = await ok(request(alice.socket, 'lighting:door', { mapId: map.id, id: doorId }));
  assert.equal(res.state, 'closed');
  // Players cannot lock, and a locked door stays shut.
  await ok(request(alice.socket, 'lighting:door', { mapId: map.id, id: doorId, state: 'locked' }));
  await ok(request(gm, 'lighting:door', { mapId: map.id, id: doorId, state: 'locked' }));
  res = await request(alice.socket, 'lighting:door', { mapId: map.id, id: doorId });
  assert.match(res.error, /locked/);
  // Secret doors are walls to players.
  await ok(request(gm, 'lighting:walls:update', { mapId: map.id, walls: [{ id: doorId, t: 'secret', s: 'closed' }] }));
  res = await request(alice.socket, 'lighting:door', { mapId: map.id, id: doorId });
  assert.equal(res.ok, false);
});

test('F-060: shared vision, party vision, blinded and invisible conditions are server-filtered', async () => {
  const { gm, map, players: [alice, bob] } = await setup({ players: 2 });
  const scout = await addToken(alice.socket, { name: 'Scout', x: 385, y: 105 }); // east room
  const goblin = await addToken(gm, { name: 'Gob', x: 455, y: 455 });
  await addToken(bob.socket, { name: 'Bob', x: 105, y: 105 }); // west room
  const rec = record(bob.socket);
  await wait(50);
  assert.equal(rec.has(goblin.id), false);
  assert.equal(rec.has(scout.id), false, 'other party members out of sight are not sent either');

  // Alice shares her scout's vision: Bob now sees the scout and the goblin.
  const seen = appears(bob.socket, goblin.id);
  const owner = await ok(request(alice.socket, 'lighting:token', { id: scout.id, share: true }));
  assert.equal(owner.vision.share, true);
  await seen;
  // Owners may not change ranges; only the GM can.
  const bad = await request(alice.socket, 'lighting:token', { id: scout.id, range: 1000 });
  assert.equal(bad.ok, false);

  const gone = vanishes(bob.socket, goblin.id);
  await ok(request(alice.socket, 'lighting:token', { id: scout.id, share: false }));
  await gone;

  // Party vision (scene setting) shares every player token's sight.
  const again = appears(bob.socket, goblin.id);
  await ok(request(gm, 'lighting:settings', { mapId: map.id, party: true }));
  await again;

  // A blinded scout sees nothing (Alice keeps her own token).
  const blind = vanishes(alice.socket, goblin.id);
  await ok(request(gm, 'tokenstatus:condition', { id: scout.id, condition: 'blinded', on: true }));
  await blind;
  await ok(request(gm, 'tokenstatus:condition', { id: scout.id, condition: 'blinded', on: false }));
  await appears(alice.socket, goblin.id);

  // Invisible goblin: gone, unless the scout has truesight in range.
  const inv = vanishes(alice.socket, goblin.id);
  await ok(request(gm, 'tokenstatus:condition', { id: goblin.id, condition: 'invisible', on: true }));
  await inv;
  const ts = appears(alice.socket, goblin.id);
  await ok(request(gm, 'lighting:token', { id: scout.id, truesight: 30 }));
  await ts;
  rec.stop();
});

test('dark scenes: only darkvision sees; vision range in feet; the GM view-as matches', async () => {
  const { gm, map, players: [alice] } = await setup();
  const hero = await addToken(alice.socket, { name: 'Hero', x: 35, y: 35 });
  const near = await addToken(gm, { name: 'Near', x: 175, y: 35 }); // 2 squares = 10 ft
  const farT = await addToken(gm, { name: 'FarAway', x: 245, y: 945 });
  await appears(alice.socket, farT.id);

  const gone = vanishes(alice.socket, near.id);
  await ok(request(gm, 'lighting:settings', { mapId: map.id, light: 'dark' }));
  await gone;
  // 60 ft darkvision: the near one, not the far one (~130 ft).
  const back = appears(alice.socket, near.id);
  await ok(request(gm, 'lighting:token', { id: hero.id, darkvision: 60 }));
  await back;

  const as = await ok(request(gm, 'lighting:viewas', { playerId: alice.id }));
  assert.deepEqual(as.tokenIds.sort(), [hero.id, near.id].sort(), 'view-as lists exactly the tokens the player receives');
  assert.equal(as.view.sources[0].id, hero.id);
  const asToken = await ok(request(gm, 'lighting:viewas', { tokenId: hero.id }));
  assert.deepEqual(asToken.tokenIds.sort(), [hero.id, near.id].sort());
  const nope = await request(alice.socket, 'lighting:viewas', { playerId: alice.id });
  assert.equal(nope.ok, false, 'players cannot view as anyone');

  // Bright light with a 15 ft range.
  await ok(request(gm, 'lighting:settings', { mapId: map.id, light: 'bright' }));
  await ok(request(gm, 'lighting:token', { id: hero.id, darkvision: null, range: 15 }));
  const as2 = await ok(request(gm, 'lighting:viewas', { playerId: alice.id }));
  assert.deepEqual(as2.tokenIds.sort(), [hero.id, near.id].sort());
});

test('fog and vision combine: a token must be revealed by both', async () => {
  const { gm, map, players: [alice] } = await setup();
  await addToken(alice.socket, { name: 'Hero', x: 105, y: 105 });
  const goblin = await addToken(gm, { name: 'Gob', x: 175, y: 175 });
  await appears(alice.socket, goblin.id);
  const gone = vanishes(alice.socket, goblin.id);
  await ok(request(gm, 'fog:enable', { mapId: map.id, enabled: true })); // everything fogged
  await gone;
  const back = appears(alice.socket, goblin.id);
  await ok(request(gm, 'fog:op', { mapId: map.id, op: { t: 'rect', m: 'r', x: 0, y: 0, w: 280, h: 280 } }));
  await back;
});

test('explored memory is remembered per player and survives a reconnect; GM reset clears it', async () => {
  const { room, gm, map, players: [alice] } = await setup();
  const hero = await addToken(alice.socket, { name: 'Hero', x: 105, y: 105 });
  await ok(request(gm, 'lighting:token', { id: hero.id, range: 30 })); // 6 squares
  await ok(request(alice.socket, 'token:move', { id: hero.id, x: 105, y: 945 }));
  await wait(1300); // debounced save
  const s2 = await client();
  await request(s2, 'room:join', { code: room.code, name: 'P0', key: alice.key });
  const lv = nextEvent(s2, 'lighting:view');
  await request(s2, 'room:sync');
  const v = await lv;
  const ex = G.decodeExplored(v.explored);
  const at = (x, y) => G.isExplored(ex, Math.floor(x / ex.cell), Math.floor(y / ex.cell));
  assert.equal(at(105, 105), true);
  assert.equal(at(105, 945), true);
  assert.equal(at(700, 500), false, 'never seen behind the wall');

  const reset = nextEvent(s2, 'lighting:view');
  await ok(request(gm, 'lighting:explored:reset', { mapId: map.id }));
  const after = G.decodeExplored((await reset).explored);
  assert.equal(G.isExplored(after, Math.floor(105 / after.cell), Math.floor(105 / after.cell)), false, 'the old spot is forgotten');
  assert.equal(G.isExplored(after, Math.floor(105 / after.cell), Math.floor(945 / after.cell)), true, 'what the token sees now is explored');
  assert.equal(G.isExplored(after, Math.floor(105 / after.cell), Math.floor(420 / after.cell)), false, 'beyond the 30 ft range stays dark');
});

test('walls: GM-only editing, validation, split, persistence per map, copied on duplicate', async () => {
  const { room, gm, map, wallIds, players: [alice] } = await setup();
  const res = await request(alice.socket, 'lighting:walls:add', { mapId: map.id, walls: [{ x1: 0, y1: 0, x2: 10, y2: 10 }] });
  assert.equal(res.ok, false);
  for (const walls of [[{ x1: 0, y1: 0, x2: 0, y2: 0 }], [{ x1: 0, y1: 0, x2: 1, y2: 1, t: 'portal' }], [], 'x']) {
    assert.equal((await request(gm, 'lighting:walls:add', { mapId: map.id, walls })).ok, false);
  }
  assert.equal((await request(gm, 'lighting:walls:add', { mapId: 'nope', walls: [{ x1: 0, y1: 0, x2: 1, y2: 1 }] })).ok, false);
  const split = await ok(request(gm, 'lighting:walls:split', { mapId: map.id, id: wallIds[2], x: 280, y: 600 }));
  assert.equal(split.ids.length, 2);
  const got = await ok(request(gm, 'lighting:get'));
  assert.equal(got.gm.walls.length, 4);
  assert.deepEqual(got.gm.walls.find((w) => w.id === split.ids[1]), { id: split.ids[1], x1: 280, y1: 600, x2: 280, y2: 1000, t: 'wall' });

  const hero = await addToken(gm, { name: 'Npc', x: 105, y: 105 });
  await ok(request(gm, 'lighting:token', { id: hero.id, darkvision: 120, share: true }));
  const dup = await ok(request(gm, 'scene:duplicate', { id: map.id }));
  const copyId = dup.scene.id;
  await request(gm, 'scene:view', { id: copyId });
  const copy = await ok(request(gm, 'lighting:get'));
  assert.equal(copy.gm.mapId, copyId);
  assert.equal(copy.gm.walls.length, 4);
  assert.equal(copy.gm.settings.enabled, true);
  const copiedCfg = Object.values(copy.gm.tokens).find((c) => c.darkvision === 120);
  assert.ok(copiedCfg?.share, 'token vision copied with its token');

  // Removing a scene drops its walls.
  await ok(request(gm, 'scene:view', { id: map.id }));
  await ok(request(gm, 'map:remove', { id: copyId }));
  await wait(30);
  const check = await ok(request(gm, 'lighting:get'));
  assert.equal(check.gm.mapId, map.id);
  assert.equal(check.gm.walls.length, 4);
  void room;
});

// QA P1: polygons are carried over wall edits, token checks are cached per polygon and a
// moving source only re-checks what changed. This drives random moves, wall edits and doors
// and compares what each player holds with a from-scratch recompute after every step.
test('incremental vision equals a from-scratch recompute (random moves, wall edits, doors, party vision)', async () => {
  const { room, gm, map, players } = await setup({ players: 3 });
  const code = room.code;
  const R = srv.rooms.getRoom(code);
  const gmP = [...R.players.values()].find((p) => p.role === 'gm');
  const inv = (ev, player, data) => srv.rooms.invoke(ev, code, player, data);
  let seed = 2024;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const pt = () => 20 + Math.round(rnd() * 960);

  // Client-side token sets, reconstructed from what each player is sent.
  const held = players.map((p) => {
    const set = new Set();
    p.socket.on('token:added', (t) => set.add(t.id));
    p.socket.on('token:removed', ({ id }) => set.delete(id));
    p.socket.on('tokens:diff', (d) => {
      for (const t of d.added ?? []) set.add(t.id);
      for (const id of d.removed ?? []) set.delete(id);
    });
    return set;
  });
  const P = players.map((p) => R.players.get(p.id));
  const heroes = [];
  for (const [i, p] of P.entries()) heroes.push((await inv('token:add', p, { name: `H${i}`, x: 100 + i * 60, y: 500 })).token);
  const npcs = [];
  for (let k = 0; k < 25; k++) npcs.push((await inv('token:add', gmP, { name: 'Npc', x: pt(), y: pt() })).token);
  for (let k = 0; k < 12; k++) {
    const x = pt();
    const y = pt();
    await inv('lighting:walls:add', gmP, { mapId: map.id, walls: [{ x1: x, y1: y, x2: Math.min(999, x + rnd() * 300), y2: rnd() < 0.5 ? y : Math.min(999, y + rnd() * 300), t: k % 4 ? 'wall' : 'door' }] });
  }

  const bounds = { x: 0, y: 0, w: 1000, h: 1000 };
  function expected(i, party) {
    const walls = srv.services.lighting.walls(code, map.id);
    const index = G.buildWallIndex(walls);
    const toks = Object.values(srv.rooms.getState(code, 'tokens', {})).filter((t) => t.mapId === map.id);
    const srcs = toks.filter((t) => (party ? heroes.some((h) => h.id === t.id) : t.ownerId === P[i].id));
    const polys = srcs.map((s) => G.computeVisibility(s.x, s.y, Infinity, index, { bounds }));
    const out = new Set();
    for (const t of toks) {
      if (t.ownerId === P[i].id || srcs.some((s) => s.id === t.id)) {
        out.add(t.id);
        continue;
      }
      const h = 35 * 0.5;
      const samples = [[t.x, t.y], [t.x - h, t.y - h], [t.x + h, t.y - h], [t.x - h, t.y + h], [t.x + h, t.y + h]];
      if (polys.some((poly) => samples.some(([x, y]) => G.pointInPolygon(poly.pts, x, y)))) out.add(t.id);
    }
    return out;
  }

  let party = false;
  for (let step = 0; step < 160; step++) {
    const r = rnd();
    try {
      if (r < 0.45) {
        const k = Math.floor(rnd() * heroes.length);
        await inv('token:move', P[k], { id: heroes[k].id, x: pt(), y: pt() });
      } else if (r < 0.6) {
        await inv('token:move', gmP, { id: npcs[Math.floor(rnd() * npcs.length)].id, x: pt(), y: pt() });
      } else if (r < 0.7) {
        const x = pt();
        const y = pt();
        await inv('lighting:walls:add', gmP, { mapId: map.id, walls: [{ x1: x, y1: y, x2: pt(), y2: pt(), t: rnd() < 0.2 ? 'window' : 'wall' }] });
      } else if (r < 0.78) {
        const walls = srv.services.lighting.walls(code, map.id);
        await inv('lighting:walls:remove', gmP, { mapId: map.id, ids: [walls[Math.floor(rnd() * walls.length)].id] });
      } else if (r < 0.86) {
        const walls = srv.services.lighting.walls(code, map.id);
        const w = walls[Math.floor(rnd() * walls.length)];
        await inv('lighting:walls:update', gmP, { mapId: map.id, walls: [{ id: w.id, x2: pt(), y2: pt() }] });
      } else if (r < 0.95) {
        const doors = srv.services.lighting.walls(code, map.id).filter((w) => w.t === 'door');
        if (doors.length) await inv('lighting:door', gmP, { mapId: map.id, id: doors[Math.floor(rnd() * doors.length)].id, state: rnd() < 0.5 ? 'open' : 'closed' });
      } else {
        party = !party;
        await inv('lighting:settings', gmP, { mapId: map.id, party });
      }
    } catch (err) {
      if (err.status !== 423) throw err; // a move into a wall is refused: fine
    }
    await wait(8);
    for (let i = 0; i < P.length; i++) {
      assert.deepEqual([...held[i]].sort(), [...expected(i, party)].sort(), `player ${i} after step ${step}`);
    }
  }
  void gm;
});

// QA O11: GM templates, drawings, pings/lasers and journal pins are filtered by vision
// (services.visibility = fog + vision), not only by fog, and re-checked when vision changes.
test('vision hides GM templates, drawings, pings, lasers and journal pins behind walls; doors re-check them', async () => {
  const { room, gm, map, doorId, players: [alice] } = await setup();
  const rec = record(alice.socket);
  // The hero looks east along y = 245, straight at the doorway (closed for now).
  await addToken(alice.socket, { name: 'Hero', x: 105, y: 245 });
  await wait(30);

  // Templates: one behind the door, one far away in the dark, one in the hero's room.
  const door = (await ok(request(gm, 'measure:template:add', { shape: 'sphere', x: 455, y: 245, size: 10, label: 'DOORAOE' }))).template;
  const far = (await ok(request(gm, 'measure:template:add', { shape: 'sphere', x: 900, y: 900, size: 10, label: 'DARKAOE' }))).template;
  const lit = (await ok(request(gm, 'measure:template:add', { shape: 'cone', x: 150, y: 500, size: 15, label: 'LITAOE' }))).template;
  // Drawings: GM text notes, behind the door and far away; one in view.
  await ok(request(gm, 'draw:add', { drawings: [{ kind: 'text', size: 20, text: 'DOORNOTE', pts: [430, 235] }] }));
  await ok(request(gm, 'draw:add', { drawings: [{ kind: 'text', size: 20, text: 'DARKNOTE', pts: [880, 880] }] }));
  await ok(request(gm, 'draw:add', { drawings: [{ kind: 'text', size: 20, text: 'LITNOTE', pts: [120, 400] }] }));
  // Journal pins on an entry shared with everyone.
  const entry = (await ok(request(gm, 'journal:create', { title: 'Notes', body: 'x', vis: 'all' }))).entry;
  const pinFar = (await ok(request(gm, 'journal:pin:add', { entryId: entry.id, x: 950, y: 700 }))).pin;
  const pinLit = (await ok(request(gm, 'journal:pin:add', { entryId: entry.id, x: 150, y: 150 }))).pin;
  // Pings and a laser crossing the wall.
  await ok(request(gm, 'ping:send', { x: 900, y: 900 }));
  await ok(request(gm, 'ping:send', { x: 150, y: 150 }));
  await ok(request(gm, 'ping:laser', { points: [[150, 150], [600, 600]] }));
  await wait(200);

  for (const secret of ['DOORAOE', 'DARKAOE', door.id, far.id, 'DOORNOTE', 'DARKNOTE', pinFar.id]) {
    assert.equal(rec.has(secret), false, `${secret} reached the player through the wall`);
  }
  assert.ok(rec.has(lit.id) && rec.has('LITNOTE') && rec.has(pinLit.id), 'what the hero sees is sent');
  const pings = rec.log.filter((e) => e.event === 'ping:show').map((e) => [e.data.x, e.data.y]);
  assert.deepEqual(pings, [[150, 150]], 'only the ping in sight');
  const lasers = rec.log.filter((e) => e.event === 'ping:laser').map((e) => e.data);
  assert.deepEqual(lasers.map((l) => l.points), [[]], 'a laser into the dark only ends the trail');

  // Opening the door brings what is now in sight (batched re-check); the far things stay hidden.
  await ok(request(gm, 'lighting:door', { mapId: map.id, id: doorId, state: 'open' }));
  await nextEvent(alice.socket, 'measure:template:added', (t) => t.id === door.id);
  await nextEvent(alice.socket, 'draw:added', (d) => d.drawings.some((x) => x.text === 'DOORNOTE'));
  // Closing it again: the live template goes, the drawing stays (the area is explored memory now).
  const gone = nextEvent(alice.socket, 'measure:template:removed', (t) => t.id === door.id);
  await ok(request(gm, 'lighting:door', { mapId: map.id, id: doorId, state: 'closed' }));
  await gone;
  await wait(200);
  assert.equal(rec.log.some((e) => e.event === 'draw:removed'), false, 'explored drawings stay');
  assert.equal(rec.has('DARKAOE') || rec.has('DARKNOTE') || rec.has(pinFar.id), false);

  // A GM dragging a template out of sight removes it; into sight adds it.
  const out = nextEvent(alice.socket, 'measure:template:removed', (t) => t.id === lit.id);
  await ok(request(gm, 'measure:template:update', { id: lit.id, x: 700, y: 700 }));
  await out;
  const back = nextEvent(alice.socket, 'measure:template:added', (t) => t.id === lit.id);
  await ok(request(gm, 'measure:template:update', { id: lit.id, x: 120, y: 600 }));
  await back;

  // A reconnect (fresh snapshots) agrees: nothing behind the closed door or in the dark.
  const s2 = await client();
  await request(s2, 'room:join', { code: room.code, name: 'P0', key: alice.key });
  const rec2 = record(s2);
  await request(s2, 'room:sync');
  await wait(100);
  const tpl = rec2.log.find((e) => e.event === 'measure:state').data.templates.map((t) => t.id);
  assert.ok(tpl.includes(lit.id) && !tpl.includes(door.id) && !tpl.includes(far.id));
  const notes = rec2.log.find((e) => e.event === 'draw:state').data.drawings.map((d) => d.text);
  assert.ok(notes.includes('DOORNOTE') && notes.includes('LITNOTE') && !notes.includes('DARKNOTE'));
  assert.equal(rec2.has('DARKAOE') || rec2.has(pinFar.id), false);
});

test('a moving vision source re-checks GM templates, drawings and pins in batches (QA O11)', async () => {
  const { gm, map, doorId, players: [alice] } = await setup();
  const hero = await addToken(alice.socket, { name: 'Hero', x: 105, y: 245 });
  const far = (await ok(request(gm, 'measure:template:add', { shape: 'sphere', x: 900, y: 900, size: 10, label: 'EASTAOE' }))).template;
  await ok(request(gm, 'draw:add', { drawings: [{ kind: 'text', size: 20, text: 'EASTNOTE', pts: [880, 880] }] }));
  const entry = (await ok(request(gm, 'journal:create', { title: 'East', body: 'x', vis: 'all' }))).entry;
  const pin = (await ok(request(gm, 'journal:pin:add', { entryId: entry.id, x: 950, y: 950 }))).pin;
  await ok(request(gm, 'lighting:door', { mapId: map.id, id: doorId, state: 'open' }));
  await wait(200);
  const rec = record(alice.socket);
  assert.equal(rec.has('EASTAOE') || rec.has('EASTNOTE') || rec.has(pin.id), false, 'not in sight yet');

  // Walk through the doorway in small steps (like a drag): everything east arrives, once each.
  const tpl = nextEvent(alice.socket, 'measure:template:added', (t) => t.id === far.id);
  const note = nextEvent(alice.socket, 'draw:added', (d) => d.drawings.some((x) => x.text === 'EASTNOTE'));
  const pinned = nextEvent(alice.socket, 'journal:pin:upsert', (d) => d.pins.some((p) => p.id === pin.id));
  for (let x = 125; x <= 465; x += 20) await ok(request(alice.socket, 'token:move', { id: hero.id, x, y: 245 }));
  await Promise.all([tpl, note, pinned]);
  await wait(200);
  assert.equal(rec.log.filter((e) => e.event === 'measure:template:added' && e.data.id === far.id).length, 1, 'batched: added once');
  assert.equal(rec.log.filter((e) => e.event === 'measure:state').length, 0, 'diffs, not full re-sends');

  // Walking back out and closing the door: the live template goes; drawing and pin stay explored.
  const gone = nextEvent(alice.socket, 'measure:template:removed', (t) => t.id === far.id);
  for (let x = 445; x >= 105; x -= 20) await ok(request(alice.socket, 'token:move', { id: hero.id, x, y: 245 }));
  await ok(request(gm, 'lighting:door', { mapId: map.id, id: doorId, state: 'closed' }));
  await gone;
  await wait(200);
  assert.equal(rec.log.some((e) => e.event === 'draw:removed' || e.event === 'journal:pin:removed'), false);
});
