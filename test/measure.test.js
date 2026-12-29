import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import { LIMITS } from '../server/modules/measure/index.js';
import {
  measurePath,
  affectedCells,
  containsPoint,
  snapOrigin,
  templateHandle,
  sizeFromReach,
  normAngle,
  formatFeet,
  describeTemplate,
} from '../public/js/modules/measure-geometry.js';

// ------------------------------------------------------------------ geometry
const GRID = { size: 70, offsetX: 0, offsetY: 0, enabled: true };
const at = (col, row) => ({ x: col * 70 + 35, y: row * 70 + 35 });
const key = (cells) => cells.map((c) => `${c.col},${c.row}`).sort();

test('ruler: 5/5/5 counts every square, diagonals included', () => {
  const r = measurePath([at(0, 0), at(3, 0)], { grid: GRID, feetPerSquare: 5, diagonal: '5' });
  assert.equal(r.total, 15);
  assert.equal(measurePath([at(0, 0), at(4, 4)], { grid: GRID, feetPerSquare: 5, diagonal: '5' }).total, 20);
  assert.equal(measurePath([at(0, 0), at(4, 2)], { grid: GRID, feetPerSquare: 5, diagonal: '5' }).total, 20);
  // Points anywhere inside a square measure from that square.
  assert.equal(measurePath([{ x: 1, y: 1 }, { x: 69, y: 69 }], { grid: GRID, feetPerSquare: 5, diagonal: '5' }).total, 0);
});

test('ruler: 5/10/5 alternates diagonals and carries the count over waypoints', () => {
  const opts = { grid: GRID, feetPerSquare: 5, diagonal: '5105' };
  assert.equal(measurePath([at(0, 0), at(1, 1)], opts).total, 5);
  assert.equal(measurePath([at(0, 0), at(2, 2)], opts).total, 15);
  assert.equal(measurePath([at(0, 0), at(3, 3)], opts).total, 20);
  assert.equal(measurePath([at(0, 0), at(4, 4)], opts).total, 30);
  assert.equal(measurePath([at(0, 0), at(5, 2)], opts).total, 30); // 3 straight + 2 diagonals (5 + 10)
  // Two single-diagonal legs cost 5 + 10, not 5 + 5.
  const legs = measurePath([at(0, 0), at(1, 1), at(2, 2)], opts);
  assert.deepEqual(legs.segments, [5, 10]);
  assert.deepEqual(legs.cumulative, [0, 5, 15]);
});

test('ruler: scale and straight-line distance', () => {
  assert.equal(measurePath([at(0, 0), at(3, 0)], { grid: GRID, feetPerSquare: 10, diagonal: '5' }).total, 30);
  const e = measurePath([{ x: 0, y: 0 }, { x: 210, y: 280 }], { grid: GRID, feetPerSquare: 5, diagonal: 'euclid' });
  assert.equal(e.total, 25); // 3-4-5 triangle in squares
  assert.equal(formatFeet(12.345), '12.3');
  assert.equal(formatFeet(30), '30');
});

test('templates: sphere covers the classic 20 ft fireball footprint', () => {
  // 20 ft radius from a grid intersection: 8x8 squares minus 3 per corner = 52.
  const t = { shape: 'sphere', x: 280, y: 280, angle: 0, size: 20 };
  assert.equal(affectedCells(t, GRID, 5).length, 52);
  assert.ok(containsPoint(t, 280 + 279, 280, 70 / 5));
  assert.ok(!containsPoint(t, 280 + 281, 280, 70 / 5));
});

test('templates: cube, line and cone footprints', () => {
  // 10 ft cube centred on a corner: exactly 2x2 squares.
  const cube = { shape: 'cube', x: 140, y: 140, angle: 0, size: 10 };
  assert.deepEqual(key(affectedCells(cube, GRID, 5)), ['1,1', '1,2', '2,1', '2,2']);
  // 30 ft x 5 ft line from the caster's square centre going right: the 6 squares
  // after the caster's own (5e: the point of origin is not included).
  const line = { shape: 'line', x: 35, y: 35, angle: 0, size: 30, width: 5 };
  assert.deepEqual(key(affectedCells(line, GRID, 5)), ['1,0', '2,0', '3,0', '4,0', '5,0', '6,0']);
  // Pointing straight down instead.
  assert.deepEqual(key(affectedCells({ ...line, angle: 90 }, GRID, 5)), ['0,1', '0,2', '0,3', '0,4', '0,5', '0,6']);
  // 15 ft cone from a corner pointing right: widens 1, 2, 3 squares.
  const cone = { shape: 'cone', x: 0, y: 140, angle: 0, size: 15 };
  const cells = affectedCells(cone, GRID, 5);
  const perCol = [0, 1, 2].map((col) => cells.filter((c) => c.col === col).length);
  assert.deepEqual(perCol, [0, 2, 2]);
  assert.ok(!containsPoint(cone, -5, 140, 14), 'nothing behind the apex');
  // Rotating 90° points it down.
  assert.ok(containsPoint({ ...cone, angle: 90 }, 0, 140 + 150, 14));
});

test('templates: snapping, handles and angles', () => {
  assert.deepEqual(snapOrigin('line', 50, 60, GRID, 30, 5), { x: 35, y: 35 });
  assert.deepEqual(snapOrigin('cube', 50, 60, GRID, 10, 5), { x: 70, y: 70 }); // even: corner
  assert.deepEqual(snapOrigin('cube', 50, 60, GRID, 15, 5), { x: 35, y: 35 }); // odd: centre
  assert.deepEqual(snapOrigin('sphere', 20, 50, GRID, 20, 5), { x: 35, y: 35 });
  const h = templateHandle({ shape: 'cube', x: 0, y: 0, angle: 0, size: 10 }, 14);
  assert.deepEqual(h, { x: 70, y: 0 });
  assert.equal(sizeFromReach('cube', 70, 14), 10);
  assert.equal(sizeFromReach('cone', 70, 14), 5);
  assert.equal(normAngle(-90), 270);
  assert.equal(normAngle(720), 0);
  assert.equal(describeTemplate({ shape: 'line', size: 60, width: 5 }), 'Line · 60×5 ft');
});

// --------------------------------------------------------------- integration
const quiet = { log() {}, info() {}, warn() {}, error() {} };
let srv;
let dataDir;
const clients = [];

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-measure-test-'));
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

function collect(socket, event, ms) {
  const got = [];
  const h = (d) => got.push(d);
  socket.on(event, h);
  return sleep(ms).then(() => {
    socket.off(event, h);
    return got;
  });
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

async function table() {
  const res = await fetch(`${srv.url}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomName: 'Measure Hall', playerName: 'DM' }),
  });
  const { room, key: gmKey } = await res.json();
  const gm = await client();
  const gmJoin = await request(gm, 'room:join', { code: room.code, name: 'DM', key: gmKey });
  const player = await client();
  const pJoin = await request(player, 'room:join', { code: room.code, name: 'Thalia' });
  const state = nextEvent(player, 'measure:state');
  await request(gm, 'room:sync');
  await request(player, 'room:sync');
  return { room, gm, gmKey, gmMe: gmJoin.me, player, playerMe: pJoin.me, playerKey: pJoin.key, state: await state };
}

test('measure module loads and syncs an empty state', async () => {
  const health = await (await fetch(`${srv.url}/api/health`)).json();
  assert.ok(health.modules.includes('measure'));
  const { state } = await table();
  assert.deepEqual(state, { settings: {}, templates: [] });
});

test('the ruler is relayed to the others with name and colour, validated', async () => {
  const { gm, player, playerMe } = await table();
  const seen = nextEvent(gm, 'measure:ruler');
  const echo = collect(player, 'measure:ruler', 300);
  const ack = await request(player, 'measure:ruler', { points: [[10, 20], ['30', 1e9]], color: '#4FB3E8', name: '<b>x</b>' });
  assert.equal(ack.ok, true);
  assert.deepEqual(await seen, { by: playerMe.id, name: 'Thalia', color: '#4fb3e8', points: [[10, 20], [30, 1e5]], end: false });
  assert.equal((await echo).length, 0, 'the sender draws its own ruler');

  const ended = nextEvent(gm, 'measure:ruler', (r) => r.end);
  assert.equal((await request(player, 'measure:ruler', { points: [], end: true })).ok, true);
  assert.equal((await ended).points.length, 0);

  assert.equal((await request(player, 'measure:ruler', { points: [[1, 2]] })).ok, false, 'needs two points');
  assert.equal((await request(player, 'measure:ruler', { points: 'x' })).ok, false);
  assert.equal((await request(player, 'measure:ruler', { points: [[1, 'a'], [2, 2]] })).ok, false);
  const many = Array.from({ length: LIMITS.rulerPoints + 1 }, (_, i) => [i, i]);
  assert.equal((await request(player, 'measure:ruler', { points: many })).ok, false);
  const bad = await request(player, 'measure:ruler', { points: [[0, 0], [1, 1]], color: 'javascript:alert(1)' });
  assert.equal(bad.ok, true, 'a bad colour falls back to the default');
});

test('the ruler stream is rate limited', async () => {
  const { player } = await table();
  const acks = await Promise.all(Array.from({ length: 70 }, (_, i) => request(player, 'measure:ruler', { points: [[0, 0], [i, i]] })));
  assert.ok(acks.some((a) => !a.ok), 'some updates are rejected when flooding');
});

test('templates: place, move, rotate, delete — with permissions and persistence', async () => {
  const { room, gm, player, playerMe, gmKey } = await table();
  const map = await uploadMap(room.code, gmKey);
  // New maps start fogged, and GM templates inside fog are kept from players (QA O6).
  assert.equal((await request(gm, 'fog:enable', { mapId: map.id, enabled: false })).ok, true);

  const added = nextEvent(gm, 'measure:template:added');
  const ack = await request(player, 'measure:template:add', {
    shape: 'cone',
    x: 140,
    y: 140,
    angle: -90,
    size: 15,
    color: '#e5534b',
    label: '  Burning   Hands ',
    ownerId: 'someone-else',
    mapId: 'm_fake',
  });
  assert.equal(ack.ok, true);
  const t = ack.template;
  assert.match(t.id, /^a_/);
  assert.equal(t.ownerId, playerMe.id, 'owner is always the sender');
  assert.equal(t.mapId, map.id, 'templates belong to the active map');
  assert.equal(t.angle, 270);
  assert.equal(t.label, 'Burning Hands');
  assert.equal(t.width, undefined, 'only lines have a width');
  assert.deepEqual(await added, t);

  // Shape-specific fields and validation.
  const line = await request(gm, 'measure:template:add', { shape: 'line', x: 0, y: 0, size: 99999, width: 10 });
  assert.equal(line.template.size, LIMITS.maxFeet);
  assert.equal(line.template.width, 10);
  const cyl = await request(gm, 'measure:template:add', { shape: 'cylinder', x: 0, y: 0, size: 10 });
  assert.equal(cyl.template.height, 20);
  assert.equal((await request(player, 'measure:template:add', { shape: 'hexagon', x: 0, y: 0, size: 5 })).ok, false);
  assert.equal((await request(player, 'measure:template:add', { shape: 'cone', x: 'a', y: 0, size: 5 })).ok, false);
  assert.equal((await request(player, 'measure:template:add', { shape: 'cone', x: 0, y: 0, size: 'big' })).ok, false);

  // Move / rotate: owner yes (echoed to others), other players no.
  const moved = nextEvent(gm, 'measure:template:updated');
  const up = await request(player, 'measure:template:update', { id: t.id, x: 210, y: 70, angle: 45, shape: 'sphere', ownerId: 'x' });
  assert.equal(up.ok, true);
  const m = await moved;
  assert.deepEqual([m.x, m.y, m.angle, m.shape, m.ownerId], [210, 70, 45, 'cone', playerMe.id]);

  const stranger = await request(player, 'measure:template:update', { id: line.template.id, x: 5 });
  assert.equal(stranger.ok, false);
  assert.match(stranger.error, /someone else/);
  assert.equal((await request(player, 'measure:template:remove', { id: line.template.id })).ok, false);
  assert.equal((await request(gm, 'measure:template:update', { id: t.id, size: 30 })).ok, true, 'GM edits any template');
  assert.equal((await request(player, 'measure:template:update', { id: 'nope', x: 1 })).ok, false);

  // Late joiners receive placed templates.
  const late = await client();
  await request(late, 'room:join', { code: room.code, name: 'Late' });
  const lateState = nextEvent(late, 'measure:state');
  await request(late, 'room:sync');
  const snap = await lateState;
  assert.equal(snap.templates.length, 3);
  assert.equal(snap.templates.find((x) => x.id === t.id).size, 30);

  // Delete by owner.
  const removed = nextEvent(gm, 'measure:template:removed');
  assert.equal((await request(player, 'measure:template:remove', { id: t.id })).ok, true);
  assert.deepEqual(await removed, { id: t.id });
});

test('templates: clear — players clear their own, the GM clears the map', async () => {
  const { room, gm, player, gmKey } = await table();
  await uploadMap(room.code, gmKey);
  await request(player, 'measure:template:add', { shape: 'sphere', x: 0, y: 0, size: 20 });
  await request(player, 'measure:template:add', { shape: 'cube', x: 0, y: 0, size: 10 });
  await request(gm, 'measure:template:add', { shape: 'cube', x: 0, y: 0, size: 10 });

  const mine = await request(player, 'measure:template:clear', { mine: false });
  assert.equal(mine.removed, 2, 'a player can only clear their own templates');
  const all = nextEvent(player, 'measure:state');
  assert.equal((await request(gm, 'measure:template:clear', {})).removed, 1);
  assert.equal((await all).templates.length, 0);
});

test('templates: per-player limit holds across all of a player\'s tabs', async () => {
  const { room, player, playerKey } = await table();
  // Spread the adds over several sockets of the same player to stay under the per-socket rate limit.
  const tabs = [player];
  for (let i = 0; i < 3; i++) {
    const tab = await client();
    await request(tab, 'room:join', { code: room.code, name: 'Thalia', key: playerKey });
    tabs.push(tab);
  }
  const acks = [];
  for (let i = 0; i < LIMITS.playerTemplates + 1; i++) {
    acks.push(await request(tabs[i % tabs.length], 'measure:template:add', { shape: 'sphere', x: i, y: 0, size: 5 }));
  }
  assert.equal(acks.filter((a) => a.ok).length, LIMITS.playerTemplates);
  assert.match(acks.at(-1).error, /at most/);
});

test('settings: GM only, per map, validated; templates go with their map', async () => {
  const { room, gm, player, gmKey } = await table();
  const map = await uploadMap(room.code, gmKey);

  const denied = await request(player, 'measure:settings', { feetPerSquare: 10 });
  assert.equal(denied.ok, false);

  const pushed = nextEvent(player, 'measure:state');
  const ok = await request(gm, 'measure:settings', { feetPerSquare: 10, diagonal: '5105' });
  assert.equal(ok.ok, true);
  assert.deepEqual((await pushed).settings[map.id], { feetPerSquare: 10, diagonal: '5105' });

  assert.equal((await request(gm, 'measure:settings', { diagonal: 'manhattan' })).ok, false);
  assert.equal((await request(gm, 'measure:settings', { feetPerSquare: 'x' })).ok, false);
  const clamped = await request(gm, 'measure:settings', { feetPerSquare: 1e9 });
  assert.equal(clamped.settings.feetPerSquare, 1000);

  await request(player, 'measure:template:add', { shape: 'sphere', x: 0, y: 0, size: 20 });
  const after = nextEvent(player, 'measure:state');
  assert.equal((await request(gm, 'map:remove', { id: map.id })).ok, true);
  const s = await after;
  assert.equal(s.templates.length, 0, 'templates are removed with their map');
  assert.equal(s.settings[map.id], undefined);
});

test('templates survive a server restart', async () => {
  const { room, player, playerKey } = await table();
  const { template } = await request(player, 'measure:template:add', { shape: 'line', x: 35, y: 35, angle: 90, size: 60, width: 5, label: 'Lightning Bolt' });
  await srv.close();
  srv = await startServer({ port: 0, host: '127.0.0.1', dataDir, log: quiet });
  const again = await client();
  await request(again, 'room:join', { code: room.code, name: 'Thalia', key: playerKey });
  const state = nextEvent(again, 'measure:state');
  await request(again, 'room:sync');
  const restored = (await state).templates.find((t) => t.id === template.id);
  assert.deepEqual(restored, template);
});
