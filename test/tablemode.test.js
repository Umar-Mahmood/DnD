// F-058 Physical table mode.
//  - scale maths: screen diagonal / credit card -> px per inch -> 1 grid square = N inches;
//  - rotation transforms (board frame <-> screen) and per-side overlay orientation;
//  - camera targets (party / turn / region / map, physical vs fit, dead zone);
//  - settings are cleaned on the server;
//  - the table display is a read-only spectator: every write is refused, players can't
//    read or report table settings, and leak tests (GM prep scene region, GM layer,
//    whispers, private rolls, display metrics) live and on resync;
//  - the display page may be framed by the same origin only; backup round trip.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import {
  CARD_WIDTH_IN, DEFAULTS, ppiFromDiagonal, ppiFromCard, physicalScale, cellInches, resolvePpi,
  normRotation, boardBox, boardToScreen, screenToBoard, mapTopEdge, edgeRotation, edgeLength, initEdges,
  cameraTarget, tokenBounds, partyTokens, insideDeadZone, visibleWorldRect,
  mergeSettings, normalizeSettings, settingsView, cleanRegion, cleanReport,
} from '../public/js/modules/tablemode-logic.js';

const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b}`);

// =================================================================== pure maths

test('scale: diagonal and credit card give px per inch; 1 square = N inches', () => {
  // A 55" 1080p TV: hypot(1920, 1080) / 55 = 40.05 px per inch.
  near(ppiFromDiagonal(55, 1920, 1080), Math.hypot(1920, 1080) / 55);
  near(ppiFromDiagonal(55, 1920, 1080), 40.05, 0.01);
  // Same panel at 4K with devicePixelRatio 2 has the same CSS size, so the same ppi.
  near(ppiFromDiagonal(55, 3840 / 2, 2160 / 2), 40.05, 0.01);
  assert.equal(ppiFromDiagonal(0, 1920, 1080), null);
  assert.equal(ppiFromDiagonal(55, 0, 1080), null);
  assert.equal(ppiFromDiagonal(NaN, 1920, 1080), null);
  assert.equal(ppiFromDiagonal(0.1, 1920, 1080), null, 'absurd ppi is rejected');

  // ID-1 card is 85.6 mm wide.
  near(CARD_WIDTH_IN, 3.3701, 1e-4);
  near(ppiFromCard(3.3701 * 96), 96, 0.01);
  assert.equal(ppiFromCard(-5), null);
  assert.equal(ppiFromCard(2), null);

  // 40 px/in, 70 px squares: scale 40/70, and the round trip says 1 inch per square.
  const s = physicalScale({ ppi: 40, inchesPerCell: 1, gridSize: 70 });
  near(s, 40 / 70);
  near(cellInches({ scale: s, ppi: 40, gridSize: 70 }), 1);
  near(physicalScale({ ppi: 40, inchesPerCell: 1.5, gridSize: 100 }), 0.6);
  // Fractional grids (F-026) work; scale is clamped to the board limits.
  near(physicalScale({ ppi: 96, inchesPerCell: 1, gridSize: 70.25 }), 96 / 70.25);
  assert.equal(physicalScale({ ppi: 600, inchesPerCell: 3, gridSize: 10 }), 8);
  assert.equal(physicalScale({ ppi: 40, gridSize: 0 }), null);

  // A card calibration on the display wins over the GM's diagonal; nothing = uncalibrated.
  assert.deepEqual(resolvePpi({ localPpi: 41, diagonal: 55, screenW: 1920, screenH: 1080 }), { ppi: 41, source: 'card' });
  const d = resolvePpi({ localPpi: null, diagonal: 55, screenW: 1920, screenH: 1080 });
  assert.equal(d.source, 'diagonal');
  near(d.ppi, 40.05, 0.01);
  assert.deepEqual(resolvePpi({ localPpi: 99999, diagonal: 0, screenW: 1920, screenH: 1080 }), { ppi: null, source: null });
});

test('rotation: board box, board <-> screen transforms, map top edge', () => {
  const W = 1920;
  const H = 1080;
  assert.equal(normRotation(-90), 270);
  assert.equal(normRotation(450), 90);
  assert.equal(normRotation(100), 90);
  assert.equal(normRotation('x'), 0);
  assert.deepEqual(boardBox(0, W, H), { w: W, h: H, left: 0, top: 0 });
  assert.deepEqual(boardBox(180, W, H), { w: W, h: H, left: 0, top: 0 });
  // Quarter turns: the board frame is H x W, centred on the screen.
  assert.deepEqual(boardBox(90, W, H), { w: H, h: W, left: (W - H) / 2, top: (H - W) / 2 });
  assert.deepEqual(boardBox(270, W, H), boardBox(90, W, H));

  // Corners: CSS rotate() turns clockwise, so at 90° the board's top-left lands top-right.
  assert.deepEqual(boardToScreen(0, 0, 0, W, H), { x: 0, y: 0 });
  assert.deepEqual(boardToScreen(0, 0, 90, W, H), { x: W, y: 0 });
  assert.deepEqual(boardToScreen(0, 0, 180, W, H), { x: W, y: H });
  assert.deepEqual(boardToScreen(0, 0, 270, W, H), { x: 0, y: H });
  // The board's far corner (w, h) goes to the opposite screen corner.
  const b90 = boardBox(90, W, H);
  assert.deepEqual(boardToScreen(b90.w, b90.h, 90, W, H), { x: 0, y: H });
  // Every rotated board still covers the whole screen exactly.
  for (const r of [0, 90, 180, 270]) {
    const b = boardBox(r, W, H);
    const pts = [[0, 0], [b.w, 0], [0, b.h], [b.w, b.h]].map(([x, y]) => boardToScreen(x, y, r, W, H));
    assert.deepEqual([Math.min(...pts.map((p) => p.x)), Math.max(...pts.map((p) => p.x)), Math.min(...pts.map((p) => p.y)), Math.max(...pts.map((p) => p.y))], [0, W, 0, H], `rotation ${r}`);
    // Round trip for random points.
    for (let i = 0; i < 20; i++) {
      const x = Math.random() * b.w;
      const y = Math.random() * b.h;
      const s = boardToScreen(x, y, r, W, H);
      const back = screenToBoard(s.x, s.y, r, W, H);
      near(back.x, x, 1e-9);
      near(back.y, y, 1e-9);
    }
  }
  assert.equal(mapTopEdge(0), 'top');
  assert.equal(mapTopEdge(90), 'right');
  assert.equal(mapTopEdge(180), 'bottom');
  assert.equal(mapTopEdge(270), 'left');
});

test('rotation: each side reads its overlay upright (text up points to the screen centre)', () => {
  const up = (deg) => {
    const a = (deg * Math.PI) / 180; // CSS rotate (clockwise, y down) of the vector (0, -1)
    return [Math.round(Math.sin(a)) + 0, Math.round(-Math.cos(a)) + 0];
  };
  assert.deepEqual(up(edgeRotation('bottom')), [0, -1]); // sitting at the bottom: up = towards the top
  assert.deepEqual(up(edgeRotation('top')), [0, 1]);
  assert.deepEqual(up(edgeRotation('left')), [1, 0]);
  assert.deepEqual(up(edgeRotation('right')), [-1, 0]);
  assert.equal(edgeLength('left', 1920, 1080), 1080);
  assert.equal(edgeLength('top', 1920, 1080), 1920);
  assert.deepEqual(initEdges({ edges: ['bottom', 'top'], mirrorInit: true }), ['bottom', 'top']);
  assert.deepEqual(initEdges({ edges: ['top', 'left'], mirrorInit: false }), ['top']);
  assert.deepEqual(initEdges({ edges: [], mirrorInit: false }), ['bottom']);
});

test('camera targets: party, turn, region, map; physical vs fit; dead zone', () => {
  const players = [{ id: 'gm', role: 'gm' }, { id: 'p1', role: 'player' }, { id: 'p2', role: 'player' }];
  const tokens = [
    { id: 'a', x: 700, y: 700, size: 1, ownerId: 'p1', mapId: 'm1' },
    { id: 'b', x: 1050, y: 700, size: 1, ownerId: 'p2', mapId: 'm1' },
    { id: 'orc', x: 3000, y: 3000, size: 1, ownerId: 'gm', mapId: 'm1' }, // GM-owned = NPC
    { id: 'npc', x: 5000, y: 5000, size: 1, mapId: 'm1' },
    { id: 'far', x: 9000, y: 9000, size: 1, ownerId: 'p1', mapId: 'm2' },
  ];
  assert.deepEqual(partyTokens(tokens, players).map((t) => t.id), ['a', 'b', 'far']);
  const b = tokenBounds(partyTokens(tokens, players), { mapId: 'm1', gridSize: 70 });
  assert.deepEqual(b, { x: 665, y: 665, w: 420, h: 70, n: 2 });

  const base = { tokens, players, mapId: 'm1', gridSize: 70, view: { w: 1920, h: 1080 }, bounds: { x: 0, y: 0, w: 6000, h: 6000 } };
  // Party, physical: centred on the party, scale = ppi / grid.
  let t = cameraTarget({ ...base, settings: { ...DEFAULTS, camera: 'party' }, ppi: 40 });
  assert.equal(t.mode, 'party');
  assert.equal(t.physical, true);
  near(t.x, 875);
  near(t.y, 700);
  near(t.scale, 40 / 70);
  // Uncalibrated physical falls back to fitting the (padded, at least 8 squares) party box.
  t = cameraTarget({ ...base, settings: { ...DEFAULTS, camera: 'party' }, ppi: null });
  assert.equal(t.physical, false);
  assert.ok(t.rect.w >= 8 * 70 && t.rect.h >= 8 * 70);
  near(t.scale, Math.min((1920 - 48) / t.rect.w, (1080 - 48) / t.rect.h));
  // Turn: the active token; no combat = party.
  const combat = { active: true, turnId: 'e2', entries: [{ id: 'e1', tokenId: 'a' }, { id: 'e2', tokenId: 'orc' }] };
  t = cameraTarget({ ...base, settings: { ...DEFAULTS, camera: 'turn' }, combat, ppi: 40 });
  assert.equal(t.mode, 'turn');
  assert.deepEqual([t.x, t.y], [3000, 3000]);
  t = cameraTarget({ ...base, settings: { ...DEFAULTS, camera: 'turn' }, combat: { active: false }, ppi: 40 });
  assert.equal(t.mode, 'party');
  // Region on this scene; a region on another scene is ignored.
  const region = { mapId: 'm1', x: 100, y: 200, w: 1000, h: 500 };
  t = cameraTarget({ ...base, settings: { ...DEFAULTS, camera: 'region', scaleMode: 'fit', region }, ppi: 40 });
  assert.equal(t.mode, 'region');
  assert.deepEqual([t.x, t.y], [600, 450]);
  near(t.scale, Math.min((1920 - 48) / 1000, (1080 - 48) / 500));
  t = cameraTarget({ ...base, settings: { ...DEFAULTS, camera: 'region', region: { ...region, mapId: 'other' } }, ppi: 40 });
  assert.equal(t.mode, 'party');
  // Map mode, and nothing at all to look at.
  t = cameraTarget({ ...base, settings: { ...DEFAULTS, camera: 'map', scaleMode: 'fit' } });
  assert.deepEqual([t.x, t.y], [3000, 3000]);
  assert.equal(cameraTarget({ ...base, tokens: [], bounds: null, settings: DEFAULTS }), null);

  // Dead zone: small steps inside the central 70% don't move the camera.
  const view = visibleWorldRect({ x: 875, y: 700, scale: 40 / 70, w: 1920, h: 1080 });
  assert.ok(insideDeadZone(view, { x: 800, y: 650, w: 140, h: 70 }));
  assert.ok(!insideDeadZone(view, { x: view.x + 5, y: 650, w: 140, h: 70 }), 'near the edge -> recentre');
});

test('settings are cleaned: unknown keys and bad values ignored, numbers clamped', () => {
  const s = mergeSettings(null, {
    camera: 'evil', rotation: 271, scaleMode: 'fit', minis: 'party', inchesPerCell: 99, diagonal: 5000,
    edges: ['left', 'nope', 'top'], mirrorInit: 'yes', dice: false, diceSeconds: -3, __proto__: { x: 1 }, region: { x: 1 },
  });
  assert.equal(s.camera, DEFAULTS.camera);
  assert.equal(s.rotation, 270);
  assert.equal(s.scaleMode, 'fit');
  assert.equal(s.minis, 'party');
  assert.equal(s.inchesPerCell, 3);
  assert.equal(s.diagonal, 200);
  assert.deepEqual(s.edges, ['top', 'left']);
  assert.equal(s.mirrorInit, DEFAULTS.mirrorInit);
  assert.equal(s.dice, false);
  assert.equal(s.diceSeconds, 2);
  assert.equal(s.region, null, 'merge never takes a region from the payload');
  assert.deepEqual(mergeSettings(s, { edges: [] }).edges, ['bottom']);
  assert.equal(mergeSettings(s, { diagonal: 0 }).diagonal, 0);
  assert.equal(cleanRegion({ x: 0, y: 0, w: 5, h: 500 }, 'm1'), null, 'too small');
  assert.equal(cleanRegion({ x: 0, y: 0, w: 500, h: 500 }, '../x'), null);
  assert.deepEqual(cleanRegion({ x: 1e9, y: -1, w: 500.555, h: 500 }, 'm1'), { mapId: 'm1', x: 1e6, y: -1, w: 500.56, h: 500 });
  assert.equal(settingsView({ ...s, region: { mapId: 'm1', x: 0, y: 0, w: 100, h: 100 } }, 'm2').region, null);
  assert.deepEqual(normalizeSettings({ rotation: 'x', edges: 'top' }).edges, DEFAULTS.edges);
  const r = cleanReport({ w: 1e9, h: 1080, ppi: 9999, source: 'x', view: { x: 1, y: 2, w: -1, h: 3 }, evil: 1 });
  assert.deepEqual(r, { w: 20000, h: 1080, ppi: 600, source: null, hotseat: false, view: null });
});

// =================================================================== server

const quiet = { log() {}, info() {}, warn() {}, error() {}, debug() {} };
let srv;
let dataDir;
const clients = [];

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-tablemode-'));
  srv = await startServer({ port: 0, host: '127.0.0.1', dataDir, log: quiet });
});
after(async () => {
  for (const c of clients) c.disconnect();
  await srv.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function client() {
  const socket = connect(srv.url, { transports: ['websocket'], forceNew: true, reconnection: false });
  socket.seen = [];
  socket.onAny((event, data) => socket.seen.push({ event, data }));
  clients.push(socket);
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', reject);
  });
}
const request = (socket, event, data = {}) => socket.timeout(3000).emitWithAck(event, data);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const seenText = (socket) => JSON.stringify(socket.seen);
const last = (socket, event) => [...socket.seen].reverse().find((e) => e.event === event)?.data;
async function ok(promise) {
  const res = await promise;
  assert.equal(res.ok, true, res.error);
  return res;
}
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

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
async function uploadMap(code, key, name, activate) {
  const form = new FormData();
  form.append('name', name);
  if (activate !== undefined) form.append('activate', String(activate));
  form.append('file', new Blob([PNG], { type: 'image/png' }), 'map.png');
  const res = await fetch(`${srv.url}/api/rooms/${code}/maps`, { method: 'POST', headers: { 'X-Player-Key': key }, body: form });
  assert.equal(res.status, 201);
  return (await res.json()).map;
}
async function room(names = []) {
  const res = await fetch(`${srv.url}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomName: 'Game Night', playerName: 'DM' }),
  });
  const { room: r, key: gmKey } = await res.json();
  const gm = await client();
  const j = await ok(request(gm, 'room:join', { code: r.code, name: 'DM', key: gmKey }));
  await ok(request(gm, 'room:sync'));
  gm.me = j.me;
  const players = {};
  for (const name of names) {
    const s = await client();
    const pj = await ok(request(s, 'room:join', { code: r.code, name }));
    await ok(request(s, 'room:sync'));
    s.me = pj.me;
    players[name] = s;
  }
  return { code: r.code, gm, gmKey, players };
}
/** The GM panel's flow: a spectator link labelled "Table display", joined by the display page. */
async function display(gm) {
  const inv = (await ok(request(gm, 'spectator:invite:create', { label: 'Table display' }))).invite;
  const s = await client();
  const j = await ok(request(s, 'spectator:join', { token: inv.token }));
  await ok(request(s, 'room:sync'));
  s.me = j.me;
  s.token = inv.token;
  return s;
}

test('display role is read-only: settings readable, every write refused; players get nothing', async () => {
  const { code, gm, players } = await room(['Ana']);
  const ana = players.Ana;
  const tv = await display(gm);
  assert.equal(tv.me.role, 'spectator');

  // Initial settings arrive on sync and through tablemode:get.
  assert.ok(last(tv, 'tablemode:state')?.settings, 'display gets its settings on sync');
  const got = await ok(request(tv, 'tablemode:get'));
  assert.equal(got.settings.camera, 'party');
  assert.equal(got.displays, undefined, 'display metrics are for the GM only');

  // The display can't change anything: table mode, tokens, chat, rolls...
  for (const [event, data] of [
    ['tablemode:set', { rotation: 90 }],
    ['tablemode:identify', {}],
    ['token:add', { name: 'X', x: 1, y: 1 }],
    ['chat:send', { text: 'hi' }],
    ['dice:roll', { expression: '1d20' }],
    ['spectator:invite:create', {}],
  ]) {
    const r = await request(tv, event, data);
    assert.equal(r.ok, false, `${event} accepted for the display`);
    assert.equal(r.error, 'Spectators can only watch', event);
  }
  // Players can't read, set or report table settings.
  assert.equal((await request(ana, 'tablemode:get')).ok, false);
  assert.equal((await request(ana, 'tablemode:set', { rotation: 90 })).ok, false);
  assert.equal((await request(ana, 'tablemode:report', { w: 1, h: 1 })).ok, false);

  // GM changes reach the display live (cleaned), and nobody else.
  const live = nextEvent(tv, 'tablemode:state', (d) => d.settings.rotation === 180);
  const res = await ok(request(gm, 'tablemode:set', { rotation: 180, scaleMode: 'fit', minis: 'party', diagonal: 55, edges: ['bottom', 'top', 'left'], bogus: 1 }));
  assert.equal(res.settings.bogus, undefined);
  const s = (await live).settings;
  assert.equal(s.scaleMode, 'fit');
  assert.equal(s.minis, 'party');
  assert.equal(s.diagonal, 55);
  assert.deepEqual(s.edges, ['bottom', 'top', 'left']);
  assert.equal(srv.rooms.getState(code, 'tablemode').rotation, 180, 'persisted in room state');
  await wait(100);
  assert.ok(!ana.seen.some((e) => e.event.startsWith('tablemode:')), 'players receive no table mode events');

  // Identify goes to the display only.
  const idf = nextEvent(tv, 'tablemode:identify');
  await ok(request(gm, 'tablemode:identify'));
  await idf;
});

test('display metrics go to the GM only, are cleaned, and vanish on disconnect', async () => {
  const { gm, players } = await room(['Ana']);
  const tv = await display(gm);
  const shown = nextEvent(gm, 'tablemode:displays', (d) => d.displays.length === 1);
  await ok(request(tv, 'tablemode:report', { w: 1920, h: 1080, ppi: 40.05, source: 'diagonal', view: { x: 10, y: 20, w: 3360, h: 1890 }, extra: '<script>' }));
  const d = (await shown).displays[0];
  assert.deepEqual({ w: d.w, h: d.h, ppi: d.ppi, source: d.source, view: d.view }, { w: 1920, h: 1080, ppi: 40.05, source: 'diagonal', view: { x: 10, y: 20, w: 3360, h: 1890 } });
  assert.equal(d.extra, undefined);
  assert.ok(typeof d.id === 'string' && d.id.length >= 4);
  assert.equal((await ok(request(gm, 'tablemode:get'))).displays.length, 1);
  await wait(50);
  assert.ok(!seenText(players.Ana).includes('3360'), 'players never see display metrics');
  const gone = nextEvent(gm, 'tablemode:displays', (x) => x.displays.length === 0);
  tv.disconnect();
  await gone;
});

test('leak: a fixed area on the GM’s prep scene never reaches the display; GM layer, whispers, private rolls neither', async () => {
  const { code, gm, gmKey, players } = await room(['Ana']);
  const ana = players.Ana;
  const main = await uploadMap(code, gmKey, 'Main hall'); // first map: shown to everyone
  await ok(request(gm, 'fog:enable', { mapId: main.id, enabled: false }));
  const tv = await display(gm);

  // GM prepares a secret scene and sets the fixed area while looking at it.
  const secret = await uploadMap(code, gmKey, 'Secret lair XYZZY', false);
  const r = await ok(request(gm, 'tablemode:set', { region: 'view', x: 4321, y: 1234, w: 800, h: 600 }));
  assert.equal(r.settings.region.mapId, secret.id);
  assert.equal(r.settings.camera, 'region');
  // GM-layer token, a whisper to the GM and a GM-only roll.
  await ok(request(gm, 'token:add', { name: 'Hidden Lich QWERTY', x: 100, y: 100, size: 1, color: '#123456', layer: 'gm' }));
  await ok(request(ana, 'chat:send', { text: '/w gm secret plan PLUGH' }));
  await ok(request(gm, 'chat:send', { text: '/gmroll 1d20 # ambush FROBOZZ' }));
  await wait(200);
  // Resync (scene change / reconnect path) too.
  await ok(request(tv, 'room:sync'));
  await wait(100);
  const text = seenText(tv);
  assert.ok(!text.includes(secret.id), 'secret scene id leaked to the display');
  for (const needle of ['4321', 'XYZZY', 'QWERTY', 'PLUGH', 'FROBOZZ']) assert.ok(!text.includes(needle), `${needle} leaked to the display`);
  const view = last(tv, 'tablemode:state').settings;
  assert.equal(view.region, null);
  assert.equal(view.camera, 'region', 'camera mode is fine to know; the display falls back to the party');

  // Back on the players' scene, the area is sent.
  await ok(request(gm, 'scene:view', { id: main.id }));
  const live = nextEvent(tv, 'tablemode:state', (d) => d.settings.region?.mapId === main.id);
  await ok(request(gm, 'tablemode:set', { region: 'view', x: 50, y: 60, w: 700, h: 400 }));
  assert.deepEqual((await live).settings.region, { mapId: main.id, x: 50, y: 60, w: 700, h: 400 });

  // Removing that scene clears the area (and the region camera).
  await ok(request(gm, 'map:remove', { id: main.id }));
  await wait(100);
  const st = srv.rooms.getState(code, 'tablemode');
  assert.equal(st.region, null);
  assert.equal(st.camera, 'party');
  // A region camera without an area is refused.
  assert.equal((await request(gm, 'tablemode:set', { camera: 'region' })).ok, false);
});

test('display sees party vision only: tokens the players see, never hidden ones (via spectator filtering)', async () => {
  const { code, gm, gmKey, players } = await room(['Ana']);
  const map = await uploadMap(code, gmKey, 'Crypt');
  await ok(request(gm, 'fog:enable', { mapId: map.id, enabled: false }));
  const tv = await display(gm);
  const ana = players.Ana;
  await ok(request(gm, 'token:add', { name: 'Ana Hero', x: 70, y: 70, size: 1, color: '#336699', ownerId: ana.me.id }));
  // Hidden from the start, and one on the GM layer.
  await ok(request(gm, 'token:add', { name: 'Ghost NOSEE', x: 140, y: 140, size: 1, color: '#999999', hidden: true }));
  await ok(request(gm, 'token:add', { name: 'Trap NOSEE', x: 210, y: 140, size: 1, color: '#999999', layer: 'gm' }));
  await wait(150);
  await ok(request(tv, 'room:sync'));
  await wait(150);
  const text = seenText(tv);
  assert.ok(text.includes('Ana Hero'), 'party token visible on the display');
  assert.ok(!text.includes('NOSEE'), 'hidden token leaked to the display');
});

test('the display page may be framed by the same origin only; other pages stay unframeable', async () => {
  const page = await fetch(`${srv.url}/tabledisplay.html`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'self'/);
  assert.equal(page.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.match(await page.text(), /tabledisplay-page/);
  const table = await fetch(`${srv.url}/table.html`);
  assert.match(table.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(table.headers.get('x-frame-options'), 'DENY');
  const index = await (await fetch(`${srv.url}/js/modules/index.json`)).json();
  assert.ok(index.includes('tablemode'));
});

test('backup: settings round-trip, the fixed area follows its scene', async () => {
  const { code, gm, gmKey } = await room();
  const map = await uploadMap(code, gmKey, 'Arena');
  await ok(request(gm, 'tablemode:set', { rotation: 90, minis: 'all', diagonal: 65, inchesPerCell: 1.25, edges: ['left', 'right'] }));
  await ok(request(gm, 'tablemode:set', { region: 'view', x: 10, y: 20, w: 300, h: 200 }));
  const { buffer } = await srv.services.backup.exportRoom(code);
  const imp = await srv.services.backup.importArchive(buffer, { gmName: 'DM' });
  const s = srv.rooms.getState(imp.room.code, 'tablemode');
  assert.equal(s.rotation, 90);
  assert.equal(s.minis, 'all');
  assert.equal(s.diagonal, 65);
  assert.equal(s.inchesPerCell, 1.25);
  assert.deepEqual(s.edges, ['right', 'left']);
  assert.equal(s.camera, 'region');
  assert.ok(s.region && s.region.mapId !== map.id, 'region mapped to the restored scene');
  assert.deepEqual([s.region.x, s.region.y, s.region.w, s.region.h], [10, 20, 300, 200]);
});
