// F-057 procedural dungeons: determinism, connectivity (every room reachable,
// also through the lighting walls), walls that match the rendered image, door
// placement, the 60 x 60 performance bound, and the one-click scene (walls,
// vision, fog, GM-only journal key + pins, GM-layer monsters, no leaks).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import { generateDungeon, unreachableRooms, normalizeRecipe, THEMES, ROCK, ROOM, CORRIDOR, DOOR } from '../public/js/modules/dungeon-gen.js';
import { renderDungeon } from '../public/js/modules/dungeon-render.js';
import { encodePng } from '../server/modules/dungeon/png.js';
import { THEME_MONSTERS } from '../server/modules/dungeon/index.js';

const THEME_KEYS = Object.keys(THEMES);
const quiet = { log() {}, info() {}, warn() {}, error() {}, debug() {} };
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const isFloor = (L, x, y) => x >= 0 && y >= 0 && x < L.cols && y < L.rows && L.cells[y * L.cols + x] !== ROCK;

// ------------------------------------------------------------------ pure layout

test('same recipe -> identical layout and identical pixels; another seed differs', () => {
  for (const theme of THEME_KEYS) {
    const r = { seed: 'Same-Seed_1', theme, size: 'medium', density: 'normal' };
    const a = generateDungeon(r);
    const b = generateDungeon({ ...r });
    assert.equal(sha(a.cells), sha(b.cells), theme);
    assert.deepEqual(a.walls, b.walls, theme);
    assert.deepEqual(a.props, b.props, theme);
    assert.deepEqual(a.rooms, b.rooms, theme);
    assert.equal(sha(renderDungeon(a, { cellPx: 12 }).data), sha(renderDungeon(b, { cellPx: 12 }).data), `${theme} pixels`);
    const c = generateDungeon({ ...r, seed: 'other' });
    assert.notEqual(sha(c.cells), sha(a.cells), `${theme} other seed`);
  }
  assert.throws(() => normalizeRecipe({ seed: 'bad seed!' }), /Seed/);
  assert.deepEqual(normalizeRecipe({ seed: 'x', theme: 'nope', size: 'huge', density: 'zzz' }), { seed: 'x', theme: 'crypt', density: 'normal', size: 'huge', cols: 60, rows: 60 });
});

/** BFS over cells where a step between neighbours does not cross a blocking (non-door) wall. */
function reachableThroughWalls(L) {
  const walls = L.walls.filter((w) => w.t === 'wall');
  // Index walls by the cells they touch.
  const near = new Map();
  for (const w of walls) {
    for (let y = Math.floor(Math.min(w.y1, w.y2)) - 1; y <= Math.ceil(Math.max(w.y1, w.y2)); y++) {
      for (let x = Math.floor(Math.min(w.x1, w.x2)) - 1; x <= Math.ceil(Math.max(w.x1, w.x2)); x++) {
        const k = y * L.cols + x;
        if (!near.has(k)) near.set(k, []);
        near.get(k).push(w);
      }
    }
  }
  const cross = (ax, ay, bx, by, w) => {
    const d = (px, py, qx, qy, rx, ry) => (qx - px) * (ry - py) - (qy - py) * (rx - px);
    const d1 = d(w.x1, w.y1, w.x2, w.y2, ax, ay);
    const d2 = d(w.x1, w.y1, w.x2, w.y2, bx, by);
    const d3 = d(ax, ay, bx, by, w.x1, w.y1);
    const d4 = d(ax, ay, bx, by, w.x2, w.y2);
    return d1 * d2 < 0 && d3 * d4 < 0;
  };
  const start = L.room.indexOf(0);
  const seen = new Uint8Array(L.cols * L.rows);
  const q = [start];
  seen[start] = 1;
  for (let h = 0; h < q.length; h++) {
    const c = q[h];
    const x = c % L.cols;
    const y = Math.floor(c / L.cols);
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = x + dx;
      const ny = y + dy;
      if (!isFloor(L, nx, ny)) continue;
      const ni = ny * L.cols + nx;
      if (seen[ni]) continue;
      const blockers = near.get(c) ?? [];
      if (blockers.some((w) => cross(x + 0.5, y + 0.5, nx + 0.5, ny + 0.5, w))) continue;
      seen[ni] = 1;
      q.push(ni);
    }
  }
  return L.rooms.filter((r, i) => !seen[L.room.indexOf(i)]).map((r) => r.n);
}

test('every room is reachable from the entrance, over floor and through the walls', () => {
  for (const theme of THEME_KEYS) {
    for (const size of ['small', 'medium', 'huge']) {
      for (const density of ['sparse', 'dense']) {
        for (const seed of ['a1', 'b2', 'c3']) {
          const L = generateDungeon({ seed, theme, size, density });
          const tag = `${theme}/${size}/${density}/${seed}`;
          assert.ok(L.rooms.length >= 3, `${tag}: ${L.rooms.length} rooms`);
          assert.deepEqual(unreachableRooms(L), [], `${tag} floor`);
          assert.deepEqual(reachableThroughWalls(L), [], `${tag} walls`);
          assert.equal(L.rooms[0].role, 'entrance');
          assert.ok(L.rooms.some((r) => r.role === 'exit'), `${tag} exit`);
          assert.ok(L.walls.length <= 2000, `${tag}: ${L.walls.length} walls (lighting max 2000)`);
          // Map border stays rock, so every wall closes the map.
          for (let x = 0; x < L.cols; x++) assert.ok(!isFloor(L, x, 0) && !isFloor(L, x, L.rows - 1), tag);
        }
      }
    }
  }
});

test('doors sit in a one-cell gap between walls, with matching lighting segments', () => {
  let seen = { door: 0, locked: 0, secret: 0, arch: 0 };
  for (const theme of ['crypt', 'sewer', 'keep', 'lab']) {
    for (const seed of ['d1', 'd2', 'd3', 'd4']) {
      const L = generateDungeon({ seed, theme, size: 'large', density: 'dense' });
      for (const d of L.doors) {
        seen[d.type]++;
        const at = (x, y) => L.cells[y * L.cols + x];
        assert.equal(at(d.x, d.y), DOOR);
        const [ax, ay] = d.axis === 'h' ? [1, 0] : [0, 1]; // along the door
        assert.equal(at(d.x + ax, d.y + ay), ROCK, 'wall on one side');
        assert.equal(at(d.x - ax, d.y - ay), ROCK, 'wall on the other side');
        const a = at(d.x + ay, d.y + ax);
        const b = at(d.x - ay, d.y - ax);
        const sides = [a, b].sort();
        assert.ok(sides.includes(ROOM) && (sides.includes(CORRIDOR) || sides.includes(DOOR)), `room on one side, corridor on the other (${sides})`);
        const roomCell = a === ROOM ? [d.x + ay, d.y + ax] : [d.x - ay, d.y - ax];
        assert.equal(L.room[roomCell[1] * L.cols + roomCell[0]], d.room);
        const w = L.walls.find((s) => s.x1 === d.seg?.[0] && s.y1 === d.seg?.[1] && s.x2 === d.seg?.[2] && s.y2 === d.seg?.[3]);
        if (d.type === 'arch') {
          assert.equal(d.seg, undefined);
          continue;
        }
        assert.ok(w, 'lighting segment for the door');
        if (d.type === 'secret') {
          assert.equal(w.t, 'secret');
        } else {
          assert.equal(w.t, 'door');
          assert.equal(w.s, d.type === 'locked' ? 'locked' : 'closed');
          // Across the middle of the door cell, spanning it exactly.
          assert.equal(Math.abs(w.x2 - w.x1) + Math.abs(w.y2 - w.y1), 1);
          assert.equal((w.x1 + w.x2) / 2, d.x + 0.5);
          assert.equal((w.y1 + w.y2) / 2, d.y + 0.5);
        }
      }
      // Rooms with a single way in never get a secret or locked door on it.
      for (const r of L.rooms) {
        if (r.doors.length !== 1) continue;
        const d = L.doors[r.doors[0]];
        if (!d.loop) assert.ok(!['secret', 'locked'].includes(d.type), `room ${r.n} only door is ${d.type}`);
      }
    }
  }
  for (const [t, n] of Object.entries(seen)) assert.ok(n > 0, `some ${t} doors`);
});

const lum = (img, x, y) => {
  const o = (Math.floor(y) * img.width + Math.floor(x)) * 4;
  return 0.299 * img.data[o] + 0.587 * img.data[o + 1] + 0.114 * img.data[o + 2];
};

test('the rendered image matches the wall layout', () => {
  for (const theme of THEME_KEYS) {
    const L = generateDungeon({ seed: 'img', theme, size: 'medium', density: 'normal' });
    const C = 24;
    const img = renderDungeon(L, { cellPx: C });
    assert.equal(img.width, L.cols * C);
    assert.equal(img.height, L.rows * C);
    // Floor cells are lighter than solid rock (median of cell centres).
    const floor = [];
    const rock = [];
    for (let y = 1; y < L.rows - 1; y++) for (let x = 1; x < L.cols - 1; x++) {
      const v = lum(img, (x + 0.5) * C, (y + 0.5) * C);
      if (isFloor(L, x, y)) floor.push(v);
      else if ([-1, 0, 1].every((dy) => [-1, 0, 1].every((dx) => !isFloor(L, x + dx, y + dy)))) rock.push(v);
    }
    const median = (a) => a.sort((p, q) => p - q)[a.length >> 1];
    assert.ok(median(floor) > median(rock) + 30, `${theme}: floor ${median(floor)} vs rock ${median(rock)}`);
    // Across every wall: one side is floor-bright, the other wall/rock-dark.
    let ok = 0;
    let n = 0;
    for (const w of L.walls) {
      if (w.t !== 'wall') continue;
      const len = Math.hypot(w.x2 - w.x1, w.y2 - w.y1);
      if (len < 0.5) continue;
      const nx = -(w.y2 - w.y1) / len;
      const ny = (w.x2 - w.x1) / len;
      // Three points along the wall (a prop against the wall can hide one).
      let good = false;
      for (const t of [0.25, 0.5, 0.75]) {
        const mx = w.x1 + (w.x2 - w.x1) * t;
        const my = w.y1 + (w.y2 - w.y1) * t;
        const a = lum(img, (mx + nx * 0.32) * C, (my + ny * 0.32) * C);
        const b = lum(img, (mx - nx * 0.32) * C, (my - ny * 0.32) * C);
        if (THEMES[theme].built) {
          // Which side is floor in the layout? (exact cell test)
          const fa = isFloor(L, Math.floor(mx + nx * 0.32), Math.floor(my + ny * 0.32));
          const fb = isFloor(L, Math.floor(mx - nx * 0.32), Math.floor(my - ny * 0.32));
          assert.notEqual(fa, fb, `${theme}: wall between floor and rock`);
          if ((fa ? a - b : b - a) > 12) good = true;
        } else if (Math.abs(a - b) > 12) good = true;
      }
      if (good) ok++;
      n++;
    }
    assert.ok(n > 20, theme);
    assert.ok(ok / n > 0.93, `${theme}: ${ok}/${n} walls have floor on one side and wall on the other`);
  }
});

test('performance: a 60 x 60 dungeon is generated and rendered in under 2 s', () => {
  for (const theme of ['crypt', 'cave']) {
    const t0 = performance.now();
    const L = generateDungeon({ seed: 'perf', theme, size: 'huge', density: 'dense' });
    const img = renderDungeon(L);
    const ms = performance.now() - t0;
    assert.equal(L.cols, 60);
    assert.ok(img.width >= 60 * 36, 'full-size render');
    assert.ok(ms < 2000, `${theme}: ${ms.toFixed(0)} ms`);
  }
});

test('PNG encoder output decodes back to the same pixels', () => {
  const L = generateDungeon({ seed: 'png', theme: 'lab', size: 'small' });
  const img = renderDungeon(L, { cellPx: 8 });
  const png = encodePng(img);
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  const w = png.readUInt32BE(16);
  const h = png.readUInt32BE(20);
  assert.deepEqual([w, h], [img.width, img.height]);
  // Decode IDAT (Up filter) and compare.
  let off = 8;
  const parts = [];
  while (off < png.length) {
    const len = png.readUInt32BE(off);
    const type = png.subarray(off + 4, off + 8).toString();
    if (type === 'IDAT') parts.push(png.subarray(off + 8, off + 8 + len));
    off += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(parts));
  const stride = w * 3;
  const prev = new Uint8Array(stride);
  for (let y = 0; y < h; y++) {
    assert.equal(raw[y * (stride + 1)], 2);
    for (let i = 0; i < stride; i++) {
      const v = (raw[y * (stride + 1) + 1 + i] + prev[i]) & 0xff;
      prev[i] = v;
      const px = Math.floor(i / 3);
      if (y % 7 === 0 && px % 5 === 0) assert.equal(v, img.data[(y * w + px) * 4 + (i % 3)]);
    }
  }
});

test('theme monster lists only name SRD monsters', () => {
  const srd = JSON.parse(fs.readFileSync(new URL('../server/modules/compendium/data/srd-monsters.json', import.meta.url)));
  const ids = new Set((srd.monsters ?? srd).map((m) => m.id));
  for (const [theme, list] of Object.entries(THEME_MONSTERS)) {
    assert.ok(THEMES[theme], theme);
    for (const id of list) assert.ok(ids.has(id), `${theme}: ${id}`);
  }
});

// ------------------------------------------------------------------ server

let srv;
let dataDir;
const sockets = [];

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-dungeon-'));
  srv = await startServer({ port: 0, host: '127.0.0.1', dataDir, log: quiet });
});

after(async () => {
  for (const s of sockets) s.disconnect();
  await srv?.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function client() {
  const socket = connect(srv.url, { transports: ['websocket'], forceNew: true, reconnection: false });
  sockets.push(socket);
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', reject);
  });
}
const request = (socket, event, data = {}) => socket.timeout(8000).emitWithAck(event, data);

async function createRoom() {
  const res = await fetch(`${srv.url}/api/rooms`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ roomName: 'Delve', playerName: 'GM' }) });
  const { room, key } = await res.json();
  const socket = await client();
  const ack = await request(socket, 'room:join', { code: room.code, key, name: 'GM' });
  assert.equal(ack.ok, true, ack.error);
  await request(socket, 'room:sync');
  return { code: room.code, key, socket, gmId: ack.me.id };
}

async function joinPlayer(code, name = 'Ayla') {
  const socket = await client();
  const ack = await request(socket, 'room:join', { code, name });
  assert.equal(ack.ok, true, ack.error);
  const journal = new Promise((resolve) => socket.once('journal:state', resolve));
  const tokens = new Promise((resolve) => socket.once('tokens:state', resolve));
  await request(socket, 'room:sync');
  return { socket, key: ack.key, id: ack.me.id, journal: await journal, tokens: await tokens };
}

const createScene = (room, body, key = room.key) =>
  fetch(`${srv.url}/api/rooms/${room.code}/dungeon/scene`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Player-Key': key }, body: JSON.stringify(body) })
    .then(async (r) => ({ status: r.status, body: await r.json() }));

test('dungeon:plan returns the room key (GM only)', async () => {
  const room = await createRoom();
  const plan = await request(room.socket, 'dungeon:plan', { recipe: { seed: 'plan1', theme: 'crypt', size: 'medium' }, level: 5, partySize: 4 });
  assert.equal(plan.ok, true, plan.error);
  assert.equal(plan.rooms.length, plan.summary.rooms.length);
  assert.equal(plan.rooms[0].purpose, 'Entrance');
  assert.equal(plan.rooms[0].encounter, undefined, 'no encounter at the entrance');
  const exit = plan.rooms.find((r) => r.role === 'exit');
  assert.ok(exit.encounter, 'the deepest room is guarded');
  assert.ok(['hard', 'deadly'].includes(exit.encounter.difficulty));
  assert.ok(exit.loot?.lines.length, 'treasure hoard in the exit room');
  assert.ok(plan.rooms.some((r) => r.lines?.length), 'dressing from the generators');
  for (const r of plan.rooms) for (const g of r.encounter?.groups ?? []) assert.ok(THEME_MONSTERS.crypt.includes(g.id), g.id);
  // Same recipe + party = same plan.
  const again = await request(room.socket, 'dungeon:plan', { recipe: { seed: 'plan1', theme: 'crypt', size: 'medium' }, level: 5, partySize: 4 });
  assert.deepEqual(again.rooms, plan.rooms);
  const bad = await request(room.socket, 'dungeon:plan', { recipe: { seed: '' } });
  assert.equal(bad.ok, false);
  const p = await joinPlayer(room.code);
  const denied = await request(p.socket, 'dungeon:plan', { recipe: { seed: 'x' } });
  assert.equal(denied.ok, false);
});

test('create scene: image, grid, walls, vision, fog, private journal key with pins, GM-layer monsters', async () => {
  const room = await createRoom();
  const player = await joinPlayer(room.code);
  const recipe = { seed: 'scene1', theme: 'keep', size: 'small', density: 'normal' };

  const denied = await createScene(room, { recipe }, player.key);
  assert.equal(denied.status, 403);

  const res = await createScene(room, { recipe, monsters: true, level: 3, partySize: 4 });
  assert.equal(res.status, 201, res.body.error);
  assert.deepEqual(res.body.warnings, []);
  const L = generateDungeon(recipe);
  const out = res.body;
  assert.equal(out.rooms, L.rooms.length);
  assert.equal(out.walls, L.walls.length);
  assert.equal(out.pins, L.rooms.length);
  assert.equal(out.entries, L.rooms.length + 1);

  // Scene: grid = cell size, image is a PNG of exactly cols x rows cells.
  const maps = srv.rooms.getState(room.code, 'maps', null);
  const map = maps.maps.find((m) => m.id === out.map.id);
  assert.ok(map);
  assert.equal(maps.gmViews[room.gmId], map.id, 'prepped for the GM');
  assert.notEqual(srv.services.maps.viewOf(room.code, srv.rooms.getRoom(room.code).players.get(player.id)), map.id, 'players stay where they were');
  assert.equal(map.grid.size, out.map.grid);
  assert.equal(out.map.width, L.cols * map.grid.size);
  const png = Buffer.from(await (await fetch(`${srv.url}${map.url}`)).arrayBuffer());
  assert.equal(png.readUInt32BE(16), out.map.width);
  assert.equal(png.readUInt32BE(20), out.map.height);
  assert.ok(map.thumb);

  // Walls/doors in pixels, vision + remembered fog on, hand fog off (UX pass: one system at a time).
  const walls = srv.services.lighting.walls(room.code, map.id);
  assert.equal(walls.length, L.walls.length);
  const C = map.grid.size;
  const doorW = walls.filter((w) => w.t === 'door');
  assert.equal(doorW.length, L.walls.filter((w) => w.t === 'door').length);
  for (const w of L.walls) assert.ok(walls.some((s) => s.x1 === w.x1 * C && s.y1 === w.y1 * C && s.x2 === w.x2 * C && s.y2 === w.y2 * C && s.t === w.t), 'wall copied');
  assert.equal(srv.services.lighting.settings(room.code, map.id).enabled, true);
  assert.equal(srv.services.lighting.settings(room.code, map.id).explore, true);
  assert.equal(srv.services.fog.state(room.code, map.id).enabled, false);

  // Journal: GM sees the key, the player gets nothing (GM secrets).
  const list = srv.services.journal.list(room.code, srv.rooms.getRoom(room.code).players.get(room.gmId));
  const mine = list.filter((e) => e.folder?.startsWith('Dungeons/'));
  assert.equal(mine.length, L.rooms.length + 1);
  const playerView = srv.services.journal.list(room.code, srv.rooms.getRoom(room.code).players.get(player.id));
  assert.equal(playerView.filter((e) => e.folder?.startsWith('Dungeons/')).length, 0);
  const pins = srv.services.journal.pins(room.code, srv.rooms.getRoom(room.code).players.get(room.gmId));
  assert.equal(pins.length, L.rooms.length);
  for (const pin of pins) {
    const e = srv.services.journal.get(room.code, pin.entryId);
    const n = Number(/^(\d+)\./.exec(e.title)[1]);
    const r = L.rooms[n - 1];
    assert.equal(pin.x, Math.round(r.cx * C * 10) / 10);
  }
  const overview = mine.find((e) => /overview/.test(e.title));
  assert.ok(srv.services.journal.get(room.code, overview.id).body.includes('(entry:'), 'overview links the rooms');

  // Monsters on the GM layer, inside their rooms; the player never receives them.
  const tokens = Object.values(srv.rooms.getState(room.code, 'tokens', {}).tokens ?? srv.rooms.getState(room.code, 'tokens', {}));
  const onMap = tokens.filter((t) => t.mapId === map.id);
  assert.equal(onMap.length, out.tokens);
  assert.ok(out.tokens > 0, 'some monsters placed');
  for (const t of onMap) {
    assert.equal(t.layer, 'gm');
    const cx = Math.floor(t.x / C);
    const cy = Math.floor(t.y / C);
    assert.ok(isFloor(L, cx, cy), 'monster on the floor');
    assert.ok(L.room[cy * L.cols + cx] >= 0, 'monster in a room');
  }
  const leaked = [];
  player.socket.on('token:added', (t) => leaked.push(t));
  await request(player.socket, 'room:sync');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(leaked.filter((t) => t.mapId === map.id).length, 0);
});

test('create scene: no journal / no monsters on request, cave theme without doors', async () => {
  const room = await createRoom();
  const res = await createScene(room, { recipe: { seed: 'cave1', theme: 'cave', size: 'small' }, journal: false, light: 'bright' });
  assert.equal(res.status, 201, res.body.error);
  assert.equal(res.body.entries, 0);
  assert.equal(res.body.pins, 0);
  assert.equal(res.body.tokens, 0);
  assert.equal(res.body.doors, 0);
  assert.equal(srv.services.lighting.settings(room.code, res.body.map.id).light, 'bright');
  const bad = await createScene(room, { recipe: { seed: 'x' }, light: 'purple' });
  assert.equal(bad.status, 400);
});
