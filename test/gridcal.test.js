// F-026 grid calibration + F-056 auto grid detection.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import { detectGrid, downsample, toGray, gridFromBox, fitSquares, suggestCell, analysisSize, NO_GRID_CONFIDENCE } from '../public/js/modules/gridcal-detect.js';
import { makeMap, gridMatches } from './gridcal-synth.js';

/** What the browser does: scale the image to the analysis size (here a box/area filter, any factor). */
function prepare(gray, W, H) {
  const { w, h } = analysisSize(W, H);
  if (w === W && h === H) return { gray, w, h };
  const f = W / w;
  if (Number.isInteger(f) && H / h === f) return downsample(gray, W, H, f);
  return areaResample(gray, W, H, w, h);
}

/** Area-average resample for non-integer factors (like a canvas drawImage downscale). */
function areaResample(src, W, H, w, h) {
  const fx = W / w;
  const fy = H / h;
  const out = new Uint8Array(w * h);
  const rowAcc = new Float64Array(w);
  for (let y = 0; y < h; y++) {
    rowAcc.fill(0);
    const ya = y * fy;
    const yb = ya + fy;
    for (let sy = Math.floor(ya); sy < Math.min(H, Math.ceil(yb)); sy++) {
      const wy = Math.min(yb, sy + 1) - Math.max(ya, sy);
      const o = sy * W;
      for (let x = 0; x < w; x++) {
        const xa = x * fx;
        const xb = xa + fx;
        let acc = 0;
        for (let sx = Math.floor(xa); sx < Math.min(W, Math.ceil(xb)); sx++) acc += src[o + sx] * (Math.min(xb, sx + 1) - Math.max(xa, sx));
        rowAcc[x] += acc * wy;
      }
    }
    for (let x = 0; x < w; x++) out[y * w + x] = Math.round(rowAcc[x] / (fx * fy));
  }
  return { gray: out, w, h };
}

function detectMap(c, seed) {
  const g = makeMap({ ...c, seed });
  const a = prepare(g, c.w, c.h);
  return detectGrid(a.gray, a.w, a.h, { width: c.w, height: c.h });
}

// 20 varied gridded maps: cell sizes 25–200 px (fractional too), offsets,
// line widths 1–4 px, dark and light lines, faint lines (15–25% opacity),
// pixel noise, furniture, long walls, dungeons with the grid only on the
// floor, dashed lines, and sizes up to 3000 px (downscaled before analysis).
const GRIDDED = [
  { w: 1400, h: 1000, grid: { size: 70, offsetX: 0, offsetY: 0 }, shapes: 20 },
  { w: 1500, h: 1100, grid: { size: 50, offsetX: 13, offsetY: 31 }, shapes: 40, noise: 10 },
  { w: 2000, h: 1400, grid: { size: 100, offsetX: 47.5, offsetY: 12.25, width: 2 }, shapes: 30 },
  { w: 1200, h: 900, grid: { size: 33.33, offsetX: 5, offsetY: 20, alpha: 0.25 }, shapes: 25, noise: 8 },
  { w: 1800, h: 1200, grid: { size: 72.5, offsetX: 30, offsetY: 60, alpha: 0.2 }, shapes: 60, noise: 15 },
  { w: 1600, h: 1600, grid: { size: 128, offsetX: 64, offsetY: 64, width: 3 }, shapes: 15 },
  { w: 1000, h: 700, grid: { size: 25, offsetX: 3, offsetY: 7 }, shapes: 10, noise: 5 },
  { w: 1400, h: 1000, background: 'dungeon', grid: { size: 70, offsetX: 35, offsetY: 10, mask: true, value: 255, alpha: 0.3 }, shapes: 10 },
  { w: 2400, h: 1600, grid: { size: 150, offsetX: 75, offsetY: 140, width: 4, value: 255, alpha: 0.4 }, shapes: 30, noise: 10 },
  { w: 1400, h: 1000, grid: { size: 60, offsetX: 20, offsetY: 40, dash: 6 }, shapes: 30, walls: 6 },
  { w: 1200, h: 1200, background: 'flat', grid: { size: 40, offsetX: 0, offsetY: 0, alpha: 0.6 }, shapes: 50 },
  { w: 3000, h: 2000, grid: { size: 140.8, offsetX: 10, offsetY: 100, width: 2.5 }, shapes: 80, noise: 12 },
  { w: 1400, h: 1000, grid: { size: 70, offsetX: 69, offsetY: 1, alpha: 0.15 }, shapes: 30, noise: 20 },
  { w: 1100, h: 1500, grid: { size: 55, offsetX: 27.5, offsetY: 27.5 }, shapes: 20, walls: 10 },
  { w: 1400, h: 1000, background: 'gradient', grid: { size: 87.5, offsetX: 40, offsetY: 9 }, shapes: 10 },
  { w: 900, h: 600, grid: { size: 90, offsetX: 45, offsetY: 30, width: 1.5 }, shapes: 10, noise: 6 },
  { w: 1400, h: 1000, background: 'dungeon', grid: { size: 50, offsetX: 10, offsetY: 10, value: 0, alpha: 0.5 }, shapes: 20 },
  { w: 2560, h: 1440, grid: { size: 64, offsetX: 32, offsetY: 0 }, shapes: 100, noise: 10, walls: 8 },
  { w: 1600, h: 1000, grid: { size: 200, offsetX: 100, offsetY: 50, width: 2 }, shapes: 20 },
  { w: 1300, h: 1300, grid: { size: 65, offsetX: 12, offsetY: 50, value: 255, alpha: 0.35 }, shapes: 40, noise: 25 },
];

const GRIDLESS = [
  { w: 1400, h: 1000, shapes: 40 },
  { w: 1400, h: 1000, noise: 10 },
  { w: 1400, h: 1000, background: 'dungeon', shapes: 20 },
  { w: 1400, h: 1000, background: 'gradient' },
  { w: 1000, h: 1000, background: 'static' },
  { w: 1600, h: 1200, shapes: 60, walls: 12, noise: 8 },
  { w: 2000, h: 1300, background: 'dungeon', rooms: 15, walls: 6 },
  { w: 1200, h: 900, background: 'flat', shapes: 80 },
  { w: 3840, h: 2160, shapes: 120, walls: 10, noise: 6 },
];

test('detects the grid on >= 85% of 20 varied synthetic maps (size within 1%, offset within 4% of a cell)', () => {
  const misses = [];
  GRIDDED.forEach((c, i) => {
    const r = detectMap(c, i + 1);
    if (!(r.found && gridMatches(r, c.grid))) misses.push({ i, truth: c.grid, got: { size: r.size, offsetX: r.offsetX, offsetY: r.offsetY, confidence: r.confidence } });
  });
  const rate = (GRIDDED.length - misses.length) / GRIDDED.length;
  assert.ok(rate >= 0.85, `accuracy ${Math.round(rate * 100)}%: ${JSON.stringify(misses)}`);
  // Today every case passes; keep the margin visible if a tweak regresses one.
  assert.equal(misses.length, 0, `misses: ${JSON.stringify(misses)}`);
});

test('fractional cells are measured to a fraction of a pixel', () => {
  const c = { w: 2000, h: 1500, grid: { size: 71.37, offsetX: 22.4, offsetY: 5.9 }, shapes: 30, noise: 8 };
  const r = detectMap(c, 77);
  assert.ok(r.found);
  assert.ok(Math.abs(r.size - 71.37) < 0.05, `size ${r.size}`);
  // Over the whole map (28 squares) the drift stays under 2 px.
  assert.ok(Math.abs(r.size - 71.37) * (c.w / 71.37) < 2);
  assert.ok(gridMatches(r, c.grid, { sizeTol: 0.001, offTol: 0.02 }));
});

test('maps without a grid report low confidence ("no grid") and a size suggestion', () => {
  GRIDLESS.forEach((c, i) => {
    const r = detectMap(c, 100 + i);
    assert.equal(r.found, false, `gridless map ${i} reported a grid: ${JSON.stringify(r)}`);
    assert.ok(r.confidence < NO_GRID_CONFIDENCE - 0.2, `gridless map ${i} confidence ${r.confidence}`);
    assert.equal(r.suggestion.size, c.w / Math.round(c.w / 70));
  });
});

test('a 4K map is analysed in under 300 ms (downscaled first)', () => {
  const W = 3840;
  const H = 2160;
  const truth = { size: 96.5, offsetX: 40, offsetY: 12 };
  const big = makeMap({ w: W, h: H, grid: { ...truth, width: 2, alpha: 0.4 }, shapes: 150, noise: 10, walls: 6, seed: 4242 });
  // Non-integer factor like the browser canvas: 3840 -> 2048 wide.
  const a = prepare(big, W, H);
  assert.equal(a.w, 2048);
  detectGrid(a.gray, a.w, a.h, { width: W, height: H }); // warm up the JIT once
  const t0 = performance.now();
  const r = detectGrid(a.gray, a.w, a.h, { width: W, height: H });
  const ms = performance.now() - t0;
  assert.ok(ms < 300, `took ${Math.round(ms)} ms`);
  assert.ok(r.found && gridMatches(r, truth), JSON.stringify(r));
});

test('toGray, gridFromBox, fitSquares, suggestCell', () => {
  const rgba = new Uint8Array([255, 255, 255, 255, 0, 0, 0, 255, 255, 0, 0, 255, 9, 9, 9, 0]);
  assert.deepEqual([...toGray(rgba, 4, 1)], [255, 0, 76, 0]);

  // Box over 3 x 3 squares of 70.5 px starting at (40, 20.5), dragged in any direction.
  const g = gridFromBox({ x0: 40 + 211.5, y0: 20.5 + 211.5, x1: 40, y1: 20.5 }, 3, 3);
  assert.deepEqual({ size: g.size, offsetX: g.offsetX, offsetY: g.offsetY, mismatch: g.mismatch }, { size: 70.5, offsetX: 40, offsetY: 20.5, mismatch: 0 });
  // Offsets are reduced modulo the size.
  assert.equal(gridFromBox({ x0: 150, y0: 75, x1: 200, y1: 125 }).offsetX, 0);
  assert.equal(gridFromBox({ x0: 150, y0: 75, x1: 200, y1: 125 }).offsetY, 25);
  // Non-square boxes report the mismatch so the UI can warn.
  assert.ok(gridFromBox({ x0: 0, y0: 0, x1: 300, y1: 200 }, 3, 3).mismatch > 0.3);
  assert.equal(gridFromBox({ x0: 5, y0: 5, x1: 5, y1: 5 }), null);

  assert.deepEqual(fitSquares(2100, 30), { size: 70, offsetX: 0, offsetY: 0, squares: 30 });
  assert.equal(fitSquares(1000, 0).squares, 1);
  assert.equal(fitSquares(1000, 3).size, 333.33);
  assert.deepEqual(suggestCell(1400), { size: 70, offsetX: 0, offsetY: 0, squares: 20 });
  assert.equal(suggestCell(1000).squares, 14);
});

test('detectGrid handles tiny and blank images without throwing', () => {
  const blank = new Uint8Array(300 * 200).fill(128);
  const r = detectGrid(blank, 300, 200);
  assert.equal(r.found, false);
  assert.equal(r.confidence, 0);
  const tiny = detectGrid(new Uint8Array(4), 2, 2);
  assert.equal(tiny.found, false);
});

// ---------------------------------------------------------------- server
const quiet = { log() {}, info() {}, warn() {}, error() {} };
let srv;
let dataDir;
const clients = [];
before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-gridcal-'));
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
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

test('calibrated grids keep 2 decimals, per scene, and survive a backup round trip', async () => {
  const created = await (await fetch(`${srv.url}/api/rooms`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ roomName: 'Grid', playerName: 'GM' }) })).json();
  const code = created.room.code;
  const key = created.key;
  const gm = await client();
  assert.equal((await request(gm, 'room:join', { code, name: 'GM', key })).ok, true);
  const upload = async (name) => {
    const form = new FormData();
    form.append('name', name);
    form.append('file', new Blob([PNG], { type: 'image/png' }), 'map.png');
    const res = await fetch(`${srv.url}/api/rooms/${code}/maps`, { method: 'POST', headers: { 'X-Player-Key': key }, body: form });
    assert.equal(res.status, 201);
    return (await res.json()).map;
  };
  const a = await upload('A');
  const b = await upload('B');

  const ack = await request(gm, 'map:grid', { mapId: a.id, size: 70.456, offsetX: 12.345, offsetY: -3.3333, enabled: true });
  assert.equal(ack.ok, true);
  const grid = srv.services.maps.gridOf(code, a.id);
  assert.equal(grid.size, 70.46);
  assert.equal(grid.offsetX, 12.35);
  assert.equal(grid.offsetY, -3.33);
  // Per scene: B is untouched.
  assert.equal(srv.services.maps.gridOf(code, b.id).size, 70);
  // Still clamped and validated.
  await request(gm, 'map:grid', { mapId: b.id, size: 9999, offsetX: -1e6 });
  assert.equal(srv.services.maps.gridOf(code, b.id).size, 400);
  assert.equal(srv.services.maps.gridOf(code, b.id).offsetX, -400);
  assert.equal((await request(gm, 'map:grid', { mapId: a.id, size: 'abc' })).ok, false);

  // Backup export -> import keeps the fractional grid.
  const exp = await fetch(`${srv.url}/api/rooms/${code}/backup/export`, { headers: { 'X-Player-Key': key } });
  if (exp.status === 404) return; // backup module not installed
  assert.equal(exp.status, 200);
  const zip = Buffer.from(await exp.arrayBuffer());
  const form = new FormData();
  form.append('file', new Blob([zip], { type: 'application/zip' }), 'backup.zip');
  const imp = await fetch(`${srv.url}/api/backup/import`, { method: 'POST', headers: { 'X-Player-Key': key }, body: form });
  if (imp.status === 404) return;
  const body = await imp.json();
  assert.ok(imp.status < 300, JSON.stringify(body));
  const newCode = body.room?.code ?? body.code;
  const restored = srv.services.maps.state(newCode).maps.find((m) => m.name === 'A');
  assert.equal(restored.grid.size, 70.46);
  assert.equal(restored.grid.offsetX, 12.35);
});

test('client files are served and gridcal is listed', async () => {
  const list = await (await fetch(`${srv.url}/js/modules/index.json`)).json();
  assert.ok(list.includes('gridcal'));
  for (const f of ['/js/modules/gridcal.js', '/js/modules/gridcal-detect.js', '/css/modules/gridcal.css']) {
    assert.equal((await fetch(srv.url + f)).status, 200, f);
  }
});
