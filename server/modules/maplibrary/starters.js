// Starter maps for the map library (F-020): five original battle maps drawn
// entirely from code (value noise + signed distances), so the library is never
// empty and nothing is copyrighted. Each starter also carries walls/doors that
// match the drawing (lighting module format), a 70 px grid and notes.
//
// renderStarter(id, scale) -> { w, h, rgb } raw RGB; the PNG encoder is reused
// from the onboarding demo map (onboarding/mapgen.js). Rendering is
// deterministic, so the files dedupe by content hash. ~0.3-0.8 s per map, so
// the module renders them once, lazily, in a worker thread (starters-worker.js).

import zlib from 'node:zlib';

export const STARTER_VERSION = 1;
export const CELL = 70;
const c = (n) => n * CELL;

// ------------------------------------------------------------------ helpers

function hash2(ix, iy, seed) {
  let h = (ix * 374761393 + iy * 668265263 + seed * 1442695041) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967295;
}
function vnoise(x, y, seed) {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  const a = hash2(ix, iy, seed);
  const b = hash2(ix + 1, iy, seed);
  const d = hash2(ix, iy + 1, seed);
  const e = hash2(ix + 1, iy + 1, seed);
  return a + (b - a) * sx + (d - a) * sy + (a - b - d + e) * sx * sy;
}
function fbm(x, y, seed, octaves = 3) {
  let sum = 0;
  let amp = 0.5;
  let f = 1;
  for (let i = 0; i < octaves; i++) {
    sum += amp * vnoise(x * f, y * f, seed + i * 17);
    f *= 2.03;
    amp *= 0.5;
  }
  return sum / (1 - 0.5 ** octaves); // ~0..1
}
const mix = (a, b, t) => a + (b - a) * t;
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const smooth = (e0, e1, v) => {
  const t = clamp01((v - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
};
function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const l = dx * dx + dy * dy;
  const t = l ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l)) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
const inBox = (x, y, x0, y0, x1, y1) => x >= x0 && x < x1 && y >= y0 && y < y1;
function inPoly(x, y, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i];
    const [xj, yj] = pts[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function polyDist(x, y, pts) {
  let d = Infinity;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) d = Math.min(d, segDist(x, y, pts[j][0], pts[j][1], pts[i][0], pts[i][1]));
  return d;
}
const set = (px, r, g, b) => {
  px[0] = r;
  px[1] = g;
  px[2] = b;
};
const scaleRgb = (px, k) => {
  px[0] *= k;
  px[1] *= k;
  px[2] *= k;
};
const blend = (px, r, g, b, t) => {
  px[0] = mix(px[0], r, t);
  px[1] = mix(px[1], g, t);
  px[2] = mix(px[2], b, t);
};
/** Additive-ish warm/cool light: multiply channels by (1 + k * tint). */
function glow(px, x, y, lx, ly, radius, strength, [tr, tg, tb]) {
  const r = Math.hypot(x - lx, y - ly);
  if (r >= radius) return;
  const g = (1 - r / radius) ** 2 * strength;
  px[0] *= 1 + g * tr;
  px[1] *= 1 + g * tg;
  px[2] *= 1 + g * tb;
}

// ----------------------------------------------------------------- textures

function planks(x, y, px, seed = 3) {
  const bw = 17.5;
  const row = Math.floor(y / bw);
  const len = 150 + hash2(row, 0, seed) * 90;
  const off = hash2(row, 1, seed) * len;
  const col = Math.floor((x + off) / len);
  const lx = x + off - col * len;
  const ly = y - row * bw;
  const h = hash2(col, row, seed + 2);
  const grain = Math.sin(y / 1.7 + fbm(x / 40, y / 6, seed + 5, 2) * 7) * 0.06;
  let v = 0.78 + h * 0.24 + grain + (fbm(x / 9, y / 3, seed + 9, 2) - 0.5) * 0.12;
  if (ly < 1.4 || lx < 1.6) v *= 0.45;
  set(px, 128 * v, 86 * v, 52 * v);
}

function flagstone(x, y, px, size = 35, [r, g, b] = [118, 108, 94], seed = 5) {
  const row = Math.floor(y / size);
  const xo = x + (row % 2) * (size / 2);
  const col = Math.floor(xo / size);
  const lx = xo - col * size;
  const ly = y - row * size;
  const h = hash2(col, row, seed);
  const v0 = 0.78 + h * 0.22 + (fbm(x / 9, y / 9, seed + 16, 2) - 0.5) * 0.2;
  const edge = Math.min(lx, ly, size - lx, size - ly);
  const v = v0 * (edge < 1.6 ? 0.45 : edge < 3 ? 0.78 : 1) * (lx < 4 || ly < 4 ? 1.05 : 1);
  set(px, r * v, g * v, b * v);
}

function cobble(x, y, px, seed = 7) {
  const s = 22;
  const gx = Math.floor(x / s);
  const gy = Math.floor(y / s);
  let d1 = Infinity;
  let d2 = Infinity;
  let id = 0;
  for (let j = -1; j <= 1; j++) {
    for (let i = -1; i <= 1; i++) {
      const cx = (gx + i + 0.15 + hash2(gx + i, gy + j, seed) * 0.7) * s;
      const cy = (gy + j + 0.15 + hash2(gx + i, gy + j, seed + 1) * 0.7) * s;
      const d = Math.hypot(x - cx, y - cy);
      if (d < d1) {
        d2 = d1;
        d1 = d;
        id = hash2(gx + i, gy + j, seed + 2);
      } else if (d < d2) d2 = d;
    }
  }
  const edge = d2 - d1;
  const v = (0.7 + id * 0.3 + (fbm(x / 7, y / 7, seed + 3, 2) - 0.5) * 0.15) * (edge < 2 ? 0.45 : edge < 4 ? 0.8 : 1);
  set(px, 104 * v, 100 * v, 94 * v);
}

function grass(x, y, px, seed = 11, dry = 0) {
  const n = fbm(x / 70, y / 70, seed);
  const m = fbm(x / 14, y / 14, seed + 4, 2);
  const blade = hash2(Math.floor(x / 3), Math.floor(y / 3), seed + 8);
  const v = 0.72 + n * 0.4 + (m - 0.5) * 0.2 + (blade > 0.8 ? 0.1 : blade < 0.12 ? -0.1 : 0);
  set(px, mix(62, 112, dry) * v, mix(96, 104, dry) * v, mix(42, 50, dry) * v);
}

function dirt(x, y, px, seed = 13) {
  const n = fbm(x / 30, y / 30, seed);
  const pebble = hash2(Math.floor(x / 5), Math.floor(y / 5), seed + 3) > 0.96 ? 0.82 : 1;
  const v = (0.75 + n * 0.4) * pebble;
  set(px, 124 * v, 98 * v, 66 * v);
}

function rock(x, y, px, seed = 17) {
  const n = fbm(x / 50, y / 50, seed);
  const cracks = Math.abs(vnoise(x / 21, y / 21, seed + 4) - 0.5) < 0.03 ? 0.7 : 1;
  const v = (0.55 + n * 0.5) * cracks;
  set(px, 36 * v, 32 * v, 29 * v);
}

function caveFloor(x, y, px, seed = 19) {
  const n = fbm(x / 26, y / 26, seed);
  const gx = Math.floor(x / 12);
  const gy = Math.floor(y / 12);
  let pebble = 1;
  if (hash2(gx, gy, seed + 2) > 0.93) {
    const r = Math.hypot(x - (gx * 12 + 3 + hash2(gx, gy, seed + 3) * 6), y - (gy * 12 + 3 + hash2(gx, gy, seed + 5) * 6));
    if (r < 2.6) pebble = 0.75;
  }
  const v = (0.72 + n * 0.42) * pebble;
  set(px, 98 * v, 92 * v, 88 * v);
}

function water(x, y, depth, px, seed = 23) {
  const ripple = Math.sin(x / 9 + fbm(x / 40, y / 40, seed) * 9) * Math.sin(y / 11 + x / 30);
  const sparkle = ripple > 0.85 ? 0.3 : 0;
  const d = smooth(0, 1, depth);
  set(px, mix(62, 20, d) + sparkle * 110, mix(112, 64, d) + sparkle * 130, mix(116, 88, d) + sparkle * 140);
}

/** Top-down tree canopies on a jittered grid; `allow(cx, cy)` decides where trees grow. Returns true if drawn. */
const allowMemo = new WeakMap();
function trees(x, y, px, allow0, { spacing = 84, seed = 29, chance = 0.75, rMin = 32, rMax = 54 } = {}) {
  let memo = allowMemo.get(allow0);
  if (!memo) allowMemo.set(allow0, (memo = new Map()));
  const allow = (tx, ty, cx, cy) => {
    const k = (tx + 1000) * 4096 + ty + 1000;
    let v = memo.get(k);
    if (v === undefined) memo.set(k, (v = allow0(cx, cy)));
    return v;
  };
  const gx = Math.floor(x / spacing);
  const gy = Math.floor(y / spacing);
  let best = null;
  let shadow = false;
  for (let j = -1; j <= 1; j++) {
    for (let i = -1; i <= 1; i++) {
      const tx = gx + i;
      const ty = gy + j;
      if (hash2(tx, ty, seed) > chance) continue;
      const cx = (tx + 0.2 + hash2(tx, ty, seed + 1) * 0.6) * spacing;
      const cy = (ty + 0.2 + hash2(tx, ty, seed + 2) * 0.6) * spacing;
      if (!allow(tx, ty, cx, cy)) continue;
      const r = rMin + hash2(tx, ty, seed + 3) * (rMax - rMin);
      const wobble = 1 + (vnoise((Math.atan2(y - cy, x - cx) + 4) * 2.2, tx * 7 + ty, seed + 4) - 0.5) * 0.25;
      const d = Math.hypot(x - cx, y - cy) / (r * wobble);
      if (d < 1 && (!best || d < best.d)) best = { d, cx, cy, r, h: hash2(tx, ty, seed + 5) };
      if (Math.hypot(x - cx - r * 0.25, y - cy - r * 0.3) < r * wobble) shadow = true;
    }
  }
  if (!best) {
    if (shadow) scaleRgb(px, 0.58);
    return false;
  }
  const leaf = fbm(x / 9, y / 9, seed + 6, 2);
  const lit = 1.12 - best.d * 0.45 + ((best.cx - x) + (best.cy - y)) / (best.r * 4);
  const v = (0.62 + leaf * 0.45) * lit;
  const hue = best.h;
  set(px, mix(38, 70, hue) * v, mix(84, 96, hue) * v, mix(36, 34, hue) * v);
  if (best.d > 0.93) scaleRgb(px, 0.7);
  return true;
}

function vignette(px, x, y, w, h, k = 0.45) {
  const vx = x / w - 0.5;
  const vy = y / h - 0.5;
  scaleRgb(px, 1 - (vx * vx + vy * vy) * k);
}

// ----------------------------------------------------------------- walls
const W = (x1, y1, x2, y2, t = 'wall', s) => (s ? { x1, y1, x2, y2, t, s } : { x1, y1, x2, y2, t });

/** Walls from a tile map: edges between floor and rock cells, merged into long runs; doors across 1-wide passages. */
function tileWalls(rows, isFloor) {
  const H = rows.length;
  const Wd = rows[0].length;
  const at = (i, j) => (i < 0 || j < 0 || i >= Wd || j >= H ? null : rows[j][i]);
  const kind = (ch) => (ch == null ? null : isFloor(ch) ? 'f' : 'r');
  const walls = [];
  // horizontal edges (between row j-1 and j)
  for (let j = 1; j < H; j++) {
    let start = null;
    for (let i = 0; i <= Wd; i++) {
      const a = kind(at(i, j - 1));
      const b = kind(at(i, j));
      const edge = i < Wd && a && b && a !== b;
      if (edge && start === null) start = i;
      if (!edge && start !== null) {
        walls.push(W(c(start), c(j), c(i), c(j)));
        start = null;
      }
    }
  }
  for (let i = 1; i < Wd; i++) {
    let start = null;
    for (let j = 0; j <= H; j++) {
      const a = kind(at(i - 1, j));
      const b = kind(at(i, j));
      const edge = j < H && a && b && a !== b;
      if (edge && start === null) start = j;
      if (!edge && start !== null) {
        walls.push(W(c(i), c(start), c(i), c(j)));
        start = null;
      }
    }
  }
  return walls;
}

function doorsOf(rows, doors) {
  const out = [];
  rows.forEach((row, j) => {
    [...row].forEach((ch, i) => {
      const d = doors[ch];
      if (!d) return;
      const horizontalPassage = !isOpen(rows[j]?.[i - 1]) && !isOpen(rows[j]?.[i + 1]); // rock left/right: passage runs north-south
      if (horizontalPassage) out.push(W(c(i), c(j + 0.5), c(i + 1), c(j + 0.5), d.t, d.s));
      else out.push(W(c(i + 0.5), c(j), c(i + 0.5), c(j + 1), d.t, d.s));
    });
  });
  return out;
}
const DUNGEON_FLOOR = new Set(['.', 'D', 'L', 'S', 'P', 'C', 'T', 'R']);
const isOpen = (ch) => ch != null && DUNGEON_FLOOR.has(ch);

// ================================================================ starters

// 1. Tavern -------------------------------------------------------------
const TAVERN = (() => {
  const cols = 18;
  const rows = 14;
  const walls = [
    W(c(1), c(1), c(7.5), c(1)),
    W(c(7.5), c(1), c(10), c(1), 'window'),
    W(c(10), c(1), c(17), c(1)),
    W(c(17), c(1), c(17), c(4)),
    W(c(17), c(4), c(17), c(5.5), 'window'),
    W(c(17), c(5.5), c(17), c(12)),
    W(c(17), c(12), c(9.5), c(12)),
    W(c(9.5), c(12), c(8.5), c(12), 'door', 'closed'),
    W(c(8.5), c(12), c(1), c(12)),
    W(c(1), c(12), c(1), c(1)),
    W(c(6), c(1), c(6), c(5)),
    W(c(1), c(5), c(3), c(5)),
    W(c(3), c(5), c(4), c(5), 'door', 'open'),
    W(c(4), c(5), c(6), c(5)),
  ];
  const tables = [[c(4.2), c(8.4)], [c(9), c(3.6)], [c(10.4), c(6.9)], [c(15.2), c(10.2)]];
  const lights = [[c(1.4), c(8.4), 300, 0.9], [c(9), c(6), 260, 0.45], [c(14.6), c(4.4), 220, 0.4], [c(3.5), c(2.6), 200, 0.4]];
  const w = c(cols);
  const h = c(rows);
  function shade(x, y, px) {
    const inside = inBox(x, y, c(1), c(1), c(17), c(12));
    if (!inside) {
      cobble(x, y, px);
      if (y < c(0.8) || x < c(0.6) || x > c(17.4)) {
        const g = fbm(x / 50, y / 50, 41);
        if (g > 0.55) grass(x, y, px);
      }
      // a lantern-lit doorstep
      if (inBox(x, y, c(8.2), c(12), c(9.8), c(12.7))) flagstone(x, y, px, 23, [120, 112, 100]);
    } else if (x < c(6) && y < c(5)) {
      flagstone(x, y, px, 35, [120, 110, 96]); // kitchen
      if (inBox(x, y, c(1.8), c(2), c(4.6), c(2.9))) planks(x * 1.3, y, px, 9), scaleRgb(px, 0.85); // work table
      const cr = Math.hypot(x - c(5.2), y - c(1.8));
      if (cr < 26) set(px, 24, 22, 22), cr > 21 && scaleRgb(px, 2.2), cr < 16 && blend(px, 120, 92, 40, 0.5); // cauldron of stew
    } else {
      planks(x, y, px);
      // hearth rug
      if (inBox(x, y, c(1.7), c(6.9), c(3.3), c(9.9))) {
        const bx = Math.min(x - c(1.7), c(3.3) - x, y - c(6.9), c(9.9) - y);
        const pat = Math.sin(x / 6) * Math.sin(y / 6) > 0.3 ? 0.85 : 1;
        set(px, 132 * pat, 36 * pat, 34 * pat);
        if (bx < 8) set(px, 196, 160, 70);
        if (bx < 3) scaleRgb(px, 0.6);
      }
      // bar counter (L) and the stock behind it
      if (inBox(x, y, c(12.6), c(1), c(13.3), c(7.1)) || inBox(x, y, c(12.6), c(6.4), c(17), c(7.1))) {
        planks(y, x, px, 21);
        scaleRgb(px, 0.75);
        const e = Math.min(Math.abs(x - c(12.6)), Math.abs(y - c(7.1)));
        if (e < 4) scaleRgb(px, 1.35);
      }
      for (const [bx, by] of [[c(16.3), c(1.7)], [c(16.3), c(2.9)], [c(15.1), c(1.7)], [c(16.3), c(4.1)]]) {
        const r = Math.hypot(x - bx, y - by);
        if (r < 25) {
          const ring = Math.abs(r - 17) < 1.8 || r > 23 ? 0.55 : 1;
          const v = (0.85 + fbm(x / 4, y / 4, 53, 2) * 0.2) * ring * (1.1 - r / 60);
          set(px, 120 * v, 78 * v, 44 * v);
        }
      }
      // round tables with stools
      for (const [tx, ty] of tables) {
        const r = Math.hypot(x - tx, y - ty);
        if (r < 36) scaleRgb(px, 0.8);
        if (r < 31) {
          const v = 0.9 + Math.sin(r / 2.2) * 0.05 + fbm(x / 6, y / 6, 61, 2) * 0.1;
          set(px, 112 * v, 72 * v, 40 * v);
          if (r > 28) scaleRgb(px, 0.6);
          if (Math.hypot(x - tx + 8, y - ty + 6) < 6) set(px, 190, 170, 120); // a tankard
        }
        for (let k = 0; k < 4; k++) {
          const a = k * Math.PI / 2 + 0.6;
          const sr = Math.hypot(x - tx - Math.cos(a) * 48, y - ty - Math.sin(a) * 48);
          if (sr < 11) set(px, 92, 60, 34), sr > 9 && scaleRgb(px, 0.6);
        }
      }
      // long table with benches
      if (inBox(x, y, c(6.6), c(9.5), c(11.6), c(10.4))) set(px, 104, 66, 36), scaleRgb(px, 0.9 + fbm(x / 30, y / 5, 63, 2) * 0.2);
      if (inBox(x, y, c(6.8), c(9.1), c(11.4), c(9.35)) || inBox(x, y, c(6.8), c(10.55), c(11.4), c(10.8))) set(px, 84, 54, 30);
      // hearth
      const hr = Math.hypot(x - c(1), y - c(8.4));
      if (hr < 56 && x > c(1)) {
        flagstone(x, y, px, 14, [110, 104, 98], 71);
        if (hr < 30) {
          const f = fbm(x / 6, y / 6 - 3, 73, 3);
          set(px, 255, 120 + f * 120, 30 + f * 40);
          if (hr > 22) scaleRgb(px, 0.6);
        }
      }
      // shadows along the walls
      let d = Infinity;
      for (const wl of walls) d = Math.min(d, segDist(x, y, wl.x1, wl.y1, wl.x2, wl.y2));
      if (d < 34) scaleRgb(px, 1 - (1 - d / 34) * 0.4);
    }
    // the walls themselves
    for (const wl of walls) {
      const d = segDist(x, y, wl.x1, wl.y1, wl.x2, wl.y2);
      if (wl.t === 'wall' && d < 8) {
        flagstone(x * 1.6, y * 1.6, px, 22, [128, 120, 108], 77);
        if (d > 6) scaleRgb(px, 0.55);
      } else if (wl.t === 'window' && d < 5) {
        set(px, 150, 180, 196);
        if (d > 3.5) set(px, 70, 50, 34);
      } else if (wl.t === 'door' && d < 6) {
        set(px, 112, 70, 36);
        if (d > 4.5) scaleRgb(px, 0.6);
      }
    }
    for (const [lx, ly, r, s] of lights) glow(px, x, y, lx, ly, r, s, [0.6, 0.35, 0.08]);
    vignette(px, x, y, w, h, 0.35);
  }
  return {
    id: 's_tavern', name: 'The Gilded Flagon', cols, rows, walls, shade,
    tags: ['tavern', 'town', 'interior', 'social'],
    notes: 'A two-room tavern: taproom with hearth, bar and tables, kitchen in the north-west corner. Front door to the south (closed), kitchen door open, windows north and east.',
  };
})();

// 2. Forest clearing ----------------------------------------------------
const FOREST = (() => {
  const cols = 20;
  const rows = 16;
  const w = c(cols);
  const h = c(rows);
  const C = [c(10.5), c(8)];
  const path = [[c(-1), c(13.5)], [c(3.5), c(12)], [c(7), c(9.8)], [c(10), c(8.4)], [c(13.5), c(5.8)], [c(16.8), c(3.4)], [c(21), c(2.2)]];
  const pond = { x: c(15.6), y: c(11.6), rx: c(2.3), ry: c(1.5) };
  const fire = [c(10), c(8.1)];
  const boulders = [[c(6.8), c(6.2), 24], [c(13.2), c(9.6), 18], [c(12.8), c(5.3), 22], [c(4.6), c(9.6), 16]];
  const logs = [[0.4, 66], [2.3, 64], [4.2, 70]];
  const pathDist = (x, y) => {
    let d = Infinity;
    for (let i = 1; i < path.length; i++) d = Math.min(d, segDist(x, y, path[i - 1][0], path[i - 1][1], path[i][0], path[i][1]));
    return d;
  };
  const pondD = (x, y) => Math.hypot((x - pond.x) / pond.rx, (y - pond.y) / pond.ry);
  const clearing = (x, y) => Math.hypot(x - C[0], (y - C[1]) * 1.15) - c(4.3) + (fbm(x / 90, y / 90, 81) - 0.5) * 90;
  const treeOk = (x, y) => clearing(x, y) > 40 && pathDist(x, y) > 60 && pondD(x, y) > 1.35;
  const bushOk = (x, y) => clearing(x, y) > -10 && clearing(x, y) < 70 && pathDist(x, y) > 45 && pondD(x, y) > 1.2;
  function shade(x, y, px) {
    const cl = clearing(x, y);
    grass(x, y, px, 11, clamp01(0.5 - cl / 200) * 0.6);
    if (cl < 0 && hash2(Math.floor(x / 6), Math.floor(y / 6), 83) > 0.988) set(px, 220, 200, 90); // flowers
    const pd = pathDist(x, y) + (fbm(x / 25, y / 25, 85) - 0.5) * 18;
    if (pd < 34) {
      const t = smooth(34, 22, pd);
      const g = [px[0], px[1], px[2]];
      dirt(x, y, px);
      set(px, mix(g[0], px[0], t), mix(g[1], px[1], t), mix(g[2], px[2], t));
    }
    const fr = Math.hypot(x - fire[0], y - fire[1]);
    if (fr < 70) {
      const g = [px[0], px[1], px[2]];
      dirt(x, y, px);
      scaleRgb(px, 0.85);
      const t = smooth(70, 45, fr);
      set(px, mix(g[0], px[0], t), mix(g[1], px[1], t), mix(g[2], px[2], t));
    }
    // pond
    const pq = pondD(x, y) + (fbm(x / 40, y / 40, 87) - 0.5) * 0.18;
    if (pq < 1) water(x, y, 1 - pq, px);
    else if (pq < 1.12) set(px, 92, 86, 62), scaleRgb(px, 0.8 + fbm(x / 5, y / 5, 89, 2) * 0.3);
    // tent
    if (inBox(x, y, c(11.7), c(9.3), c(13.1), c(10.6))) {
      const left = x < c(12.4);
      const v = (left ? 0.95 : 0.75) + fbm(x / 8, y / 8, 91, 2) * 0.1;
      set(px, 176 * v, 156 * v, 116 * v);
      if (Math.abs(x - c(12.4)) < 2) scaleRgb(px, 0.6);
    }
    // logs around the fire
    for (const [a, r] of logs) {
      const cx = fire[0] + Math.cos(a) * r;
      const cy = fire[1] + Math.sin(a) * r;
      const ex = Math.cos(a + Math.PI / 2) * 28;
      const ey = Math.sin(a + Math.PI / 2) * 28;
      const d = segDist(x, y, cx - ex, cy - ey, cx + ex, cy + ey);
      if (d < 10) {
        const v = 0.8 + Math.sin((x * Math.cos(a) + y * Math.sin(a)) / 1.5) * 0.08;
        set(px, 98 * v, 66 * v, 40 * v);
        if (d > 8) scaleRgb(px, 0.6);
      }
    }
    // fire ring
    if (fr < 30) {
      const a = Math.floor(((Math.atan2(y - fire[1], x - fire[0]) + Math.PI) / (2 * Math.PI)) * 11);
      if (fr > 21) set(px, 118, 114, 108), scaleRgb(px, 0.7 + hash2(a, 0, 93) * 0.4);
      else {
        const f = fbm(x / 5, y / 5, 95, 3);
        set(px, 250, 110 + f * 130, 30 + f * 30);
      }
    }
    for (const [bx, by, br] of boulders) {
      const d = Math.hypot(x - bx, y - by) / (br * (1 + (fbm(x / 10, y / 10, 97, 2) - 0.5) * 0.3));
      if (d < 1.25 && d >= 1) scaleRgb(px, 0.7);
      if (d < 1) {
        const v = 0.62 + (1 - d) * 0.3 + ((bx - x) + (by - y)) / (br * 5);
        set(px, 122 * v, 118 * v, 110 * v);
      }
    }
    trees(x, y, px, treeOk);
    trees(x, y, px, bushOk, { spacing: 44, seed: 99, chance: 0.4, rMin: 12, rMax: 19 });
    glow(px, x, y, fire[0], fire[1], 230, 0.8, [0.55, 0.3, 0.05]);
    vignette(px, x, y, w, h, 0.5);
  }
  return {
    id: 's_forest', name: 'Forest Clearing', cols, rows, walls: [], shade,
    tags: ['forest', 'wilderness', 'camp', 'outdoor'],
    notes: 'A campsite in a woodland clearing: fire ring with logs, a tent, boulders and a small pond. A trail crosses from the south-west to the north-east. No walls: trees are decoration only.',
  };
})();

// 3. Dungeon corridor ---------------------------------------------------
const DUNGEON = (() => {
  // . floor  # rock  O pillar  D door  L locked door  S secret door  P pit trap  C chest  T table  R rubble
  const tiles = [
    '########################',
    '#......##.......##.....#',
    '#..T...##.O...O.##..R..#',
    '#......##.......##.....#',
    '###D#######..#######D###',
    '...............P........',
    '.....R..................',
    '###D###D###L#######S####',
    '##...#...#...####......#',
    '##...#...#...####..C...#',
    '##...#...#...####......#',
    '########################',
  ];
  const rows = tiles.length;
  const cols = tiles[0].length;
  const w = c(cols);
  const h = c(rows);
  const walls = [
    ...tileWalls(tiles, isOpen),
    ...doorsOf(tiles, { D: { t: 'door', s: 'closed' }, L: { t: 'door', s: 'locked' }, S: { t: 'secret', s: 'closed' } }),
  ];
  const torches = [[c(5.5), c(4.85)], [c(9.5), c(4.85)], [c(17.5), c(4.85)], [c(1.5), c(7.15)], [c(14.5), c(7.15)], [c(22.5), c(7.15)], [c(12), c(1.15)]];
  const tileAt = (i, j) => (i < 0 || j < 0 || i >= cols || j >= rows ? null : tiles[j][i]);
  function shade(x, y, px) {
    const i = Math.floor(x / CELL);
    const j = Math.floor(y / CELL);
    const t = tileAt(i, j);
    const lx = x - c(i);
    const ly = y - c(j);
    // distance to the nearest rock cell (floor) / nearest floor cell (rock)
    let dRock = Infinity;
    let dFloor = Infinity;
    for (let b = -1; b <= 1; b++) {
      for (let a = -1; a <= 1; a++) {
        const n = tileAt(i + a, j + b);
        if (n == null) continue;
        const x0 = c(i + a);
        const y0 = c(j + b);
        const dx = Math.max(x0 - x, 0, x - (x0 + CELL));
        const dy = Math.max(y0 - y, 0, y - (y0 + CELL));
        const d = Math.hypot(dx, dy);
        if (isOpen(n) && n !== 'S') dFloor = Math.min(dFloor, d);
        else dRock = Math.min(dRock, d);
      }
    }
    if (t === 'O') {
      const e = Math.min(lx, ly, CELL - lx, CELL - ly);
      flagstone(x, y, px, 35, [128, 122, 112], 31);
      if (e < 6) scaleRgb(px, 0.7 + e * 0.05);
    } else if (!isOpen(t) || t === 'S') {
      rock(x, y, px);
      if (dFloor < 12) blend(px, 96, 88, 78, (1 - dFloor / 12) * 0.85);
      if (dFloor < 2) scaleRgb(px, 0.5);
    } else {
      flagstone(x, y, px);
      if (dRock < 30) scaleRgb(px, 1 - (1 - dRock / 30) * 0.5);
      if (t === 'P') {
        const e = Math.min(lx, ly, CELL - lx, CELL - ly);
        if (e > 7) {
          set(px, 14, 12, 12);
          if (hash2(Math.floor(x / 7), Math.floor(y / 7), 33) > 0.7 && (x % 7) < 2 && (y % 7) < 2) set(px, 150, 146, 140);
        } else if (e > 4) set(px, 70, 64, 58);
      }
      if (t === 'D' || t === 'L') {
        const vertical = !isOpen(tileAt(i - 1, j)) && !isOpen(tileAt(i + 1, j));
        const across = vertical ? Math.abs(ly - CELL / 2) : Math.abs(lx - CELL / 2);
        if (across < 6) {
          const v = 0.85 + Math.sin((vertical ? lx : ly) / 2) * 0.08;
          set(px, 116 * v, 72 * v, 38 * v);
          if (t === 'L' && Math.abs((vertical ? lx : ly) - CELL / 2) < 5) set(px, 170, 160, 140);
        }
      }
      if (t === 'T' && inBox(lx, ly, 6, 14, 64, 56)) set(px, 104, 66, 36), scaleRgb(px, 0.9 + fbm(x / 20, y / 4, 35, 2) * 0.2);
      if (t === 'C' && inBox(lx, ly, 16, 22, 54, 48)) {
        set(px, 120, 78, 36);
        if (Math.abs(ly - 35) < 2 || Math.abs(lx - 35) < 2) set(px, 214, 176, 80);
      }
      if (t === 'C' || (tileAt(i - 1, j) === 'C' && lx < 30)) {
        if (hash2(Math.floor(x / 4), Math.floor(y / 4), 37) > 0.97) set(px, 240, 200, 90); // spilled coins
      }
      if (t === 'R' || hash2(i, j, 39) > 0.9) {
        const gx = Math.floor(x / 14);
        const gy = Math.floor(y / 14);
        if (hash2(gx, gy, 41) > (t === 'R' ? 0.35 : 0.88)) {
          const r = Math.hypot(x - (gx * 14 + 7), y - (gy * 14 + 7));
          if (r < 4 + hash2(gx, gy, 43) * 4) set(px, 112, 104, 96), scaleRgb(px, 0.8 + (gx * 14 + 7 - x) * 0.03);
        }
      }
      if (j >= 8 && i <= 12 && fbm(x / 12, y / 12, 45, 2) > 0.62) set(px, 170, 146, 70), scaleRgb(px, 0.75 + fbm(x / 3, y / 3, 47, 2) * 0.3); // straw in the cells
    }
    for (const [tx, ty] of torches) {
      glow(px, x, y, tx, ty, 220, 0.9, [0.6, 0.32, 0.06]);
      const r = Math.hypot(x - tx, y - ty);
      if (r < 6) blend(px, 255, 210, 110, 1 - r / 6);
    }
    vignette(px, x, y, w, h, 0.4);
  }
  return {
    id: 's_dungeon', name: 'Dungeon Corridor', cols, rows, walls, shade,
    tags: ['dungeon', 'corridor', 'prison', 'interior'],
    notes: 'A torch-lit corridor (open at both ends) with a guard room, a pillared hall and a store room to the north and three prison cells to the south (the east cell door is locked). A pit trap sits in the corridor, and a secret door leads from it to a treasure room.',
  };
})();

// 4. Cave ---------------------------------------------------------------
const CAVE = (() => {
  const cols = 20;
  const rows = 16;
  const w = c(cols);
  const h = c(rows);
  const P = (pts) => pts.map(([a, b]) => [c(a), c(b)]);
  const outline = P([
    [2, 3], [4, 1.6], [7, 2.2], [9, 1.2], [12, 1.8], [14.5, 1.2], [17, 2.4], [18.4, 4.5], [17.6, 6.8], [18.6, 9], [18, 11.6],
    [16.4, 13.6], [13.5, 14.4], [11, 13.4], [9.6, 14.6], [7, 14.2], [4.6, 13], [3, 13.8], [1.4, 12], [2.2, 9.6],
    [-0.5, 9.1], [-0.5, 7.5], [1.6, 7.2], [2.4, 5.2],
  ]);
  const islands = [
    P([[9, 6.4], [11, 6], [12, 7.2], [11.4, 8.8], [9.6, 9], [8.6, 7.8]]),
    P([[14, 9.8], [15.3, 10], [15.4, 11], [14.3, 11.4]]),
  ];
  const polyWalls = (pts) => pts.map((p, k) => {
    const q = pts[(k + 1) % pts.length];
    return W(p[0], p[1], q[0], q[1]);
  }).filter((wl) => !(wl.x1 <= 0 && wl.x2 <= 0));
  const walls = [...polyWalls(outline), ...islands.flatMap(polyWalls)];
  const pool = { x: c(5.6), y: c(10.4), r: c(1.7) };
  const shrooms = [[c(16), c(4)], [c(4.2), c(4.4)], [c(12.4), c(12.4)]];
  // Signed distance to the cave walls, sampled every STEP px and interpolated (33 edges per pixel is slow).
  const STEP = 4;
  const gw = Math.ceil(w / STEP) + 2;
  const gh = Math.ceil(h / STEP) + 2;
  let field = null;
  const exactSd = (x, y) => {
    const inside = inPoly(x, y, outline) && !islands.some((p) => inPoly(x, y, p));
    let d = polyDist(x, y, outline);
    for (const p of islands) d = Math.min(d, polyDist(x, y, p));
    return inside ? -d : d;
  };
  function sdAt(x, y) {
    if (!field) {
      field = new Float32Array(gw * gh);
      for (let j = 0; j < gh; j++) for (let i = 0; i < gw; i++) field[j * gw + i] = exactSd(i * STEP, j * STEP);
    }
    const fx = Math.min(Math.max(x / STEP, 0), gw - 1.001);
    const fy = Math.min(Math.max(y / STEP, 0), gh - 1.001);
    const i = Math.floor(fx);
    const j = Math.floor(fy);
    const tx = fx - i;
    const ty = fy - j;
    const a = field[j * gw + i];
    const b = field[j * gw + i + 1];
    const d = field[(j + 1) * gw + i];
    const e = field[(j + 1) * gw + i + 1];
    return mix(mix(a, b, tx), mix(d, e, tx), ty);
  }
  function shade(x, y, px) {
    const sd = sdAt(x, y) + (fbm(x / 30, y / 30, 51) - 0.5) * 14;
    if (sd > 0) {
      rock(x, y, px, 53);
      if (sd < 14) blend(px, 88, 82, 76, (1 - sd / 14) * 0.85);
      if (sd < 2.5) scaleRgb(px, 0.55);
    } else {
      caveFloor(x, y, px);
      const pr = Math.hypot(x - pool.x, y - pool.y) + (fbm(x / 30, y / 30, 55) - 0.5) * 16;
      if (pr < pool.r) water(x, y, 1 - pr / pool.r, px, 57);
      else if (pr < pool.r + 8) blend(px, 130, 126, 116, 0.5);
      // stalagmites
      const gx = Math.floor(x / 56);
      const gy = Math.floor(y / 56);
      if (hash2(gx, gy, 59) > 0.82) {
        const cx = gx * 56 + 14 + hash2(gx, gy, 61) * 28;
        const cy = gy * 56 + 14 + hash2(gx, gy, 63) * 28;
        const r = Math.hypot(x - cx, y - cy);
        const rr = 6 + hash2(gx, gy, 65) * 7;
        if (Math.hypot(x - cx - 4, y - cy - 5) < rr) scaleRgb(px, 0.65);
        if (r < rr && Math.hypot(cx - pool.x, cy - pool.y) > pool.r + 20) {
          const v = 0.7 + (1 - r / rr) * 0.4;
          set(px, 120 * v, 112 * v, 102 * v);
        }
      }
      const ao = smooth(-36, 0, sd);
      scaleRgb(px, 1 - ao * 0.55);
      for (const [mx, my] of shrooms) {
        const r = Math.hypot(x - mx, y - my);
        if (r < 40) {
          const k = Math.floor(x / 9) * 31 + Math.floor(y / 9);
          const ox = Math.floor(x / 9) * 9 + 4.5;
          const oy = Math.floor(y / 9) * 9 + 4.5;
          if (hash2(k, 0, 67) > 0.6 && Math.hypot(x - ox, y - oy) < 3.4) set(px, 120, 230, 210);
        }
      }
    }
    for (const [mx, my] of shrooms) glow(px, x, y, mx, my, 200, 0.7, [0.05, 0.5, 0.55]);
    glow(px, x, y, pool.x, pool.y, 220, 0.35, [0.05, 0.4, 0.6]);
    vignette(px, x, y, w, h, 0.55);
  }
  return {
    id: 's_cave', name: 'Glowcap Cave', cols, rows, walls, shade,
    tags: ['cave', 'underground', 'natural'],
    notes: 'A natural cavern entered by a tunnel from the west edge. A still pool, stalagmites, two rock pillars (with walls) and clusters of glowing mushrooms. Try lighting set to dark with token vision.',
  };
})();

// 5. Road ---------------------------------------------------------------
const ROAD = (() => {
  const cols = 26;
  const rows = 12;
  const w = c(cols);
  const h = c(rows);
  const roadY = (x) => c(6) + Math.sin(x / 400) * c(1.1) + Math.sin(x / 170) * 10;
  const streamX = (y) => c(18) + Math.sin(y / 90) * 20 + Math.sin(y / 37) * 6;
  const wagon = { x: c(8), y: roadY(c(8)) + c(1.6), a: 0.22, hw: 62, hh: 30 };
  const treeOk = (x, y) => Math.abs(y - roadY(x)) > c(2.6) && Math.abs(x - streamX(y)) > 70 && !(x < c(11) && y > roadY(x) + c(2.3));
  function shade(x, y, px) {
    const ry = roadY(x);
    const dy = y - ry;
    grass(x, y, px, 11, 0.25);
    // wheat field (south-west)
    if (x < c(11) && dy > c(2.4)) {
      const rowv = Math.sin((x + y * 0.3) / 4) * 0.12;
      const v = 0.8 + fbm(x / 40, y / 40, 101) * 0.3 + rowv;
      set(px, 196 * v, 164 * v, 84 * v);
    }
    // road with ruts
    const half = 52 + (fbm(x / 60, 3, 103, 2) - 0.5) * 16;
    if (Math.abs(dy) < half + 8) {
      const g = [px[0], px[1], px[2]];
      dirt(x, y, px, 105);
      if (Math.abs(Math.abs(dy) - 22) < 4) scaleRgb(px, 0.8);
      if (Math.abs(dy) < 6 && fbm(x / 8, y / 8, 107, 2) > 0.55) set(px, g[0], g[1], g[2]);
      const t = smooth(half + 8, half - 6, Math.abs(dy));
      set(px, mix(g[0], px[0], t), mix(g[1], px[1], t), mix(g[2], px[2], t));
    }
    // stream and the stone bridge
    const sx = Math.abs(x - streamX(y));
    const onBridge = sx < 64 && Math.abs(dy) < 50;
    if (!onBridge && sx < 30) water(x, y, 1 - sx / 30, px, 109);
    else if (!onBridge && sx < 36) set(px, 100, 92, 70);
    if (onBridge) {
      flagstone(x, y, px, 18, [130, 124, 114], 111);
      if (Math.abs(dy) > 42) set(px, 150, 144, 132), Math.abs(dy) > 47 && scaleRgb(px, 0.6);
    }
    // fence north of the road
    const fy = roadY(x) - c(2.1);
    if (x > c(1.5) && x < c(12.5)) {
      if (Math.abs(y - fy) < 2.5) set(px, 110, 80, 50);
      if (Math.abs(y - fy) < 6 && (x % 60) < 8) set(px, 92, 64, 38);
    }
    // broken wagon
    const ca = Math.cos(wagon.a);
    const sa = Math.sin(wagon.a);
    const lx = (x - wagon.x) * ca + (y - wagon.y) * sa;
    const ly = -(x - wagon.x) * sa + (y - wagon.y) * ca;
    if (Math.abs(lx) < wagon.hw + 10 && Math.abs(ly) < wagon.hh + 10) scaleRgb(px, 0.75);
    if (Math.abs(lx) < wagon.hw && Math.abs(ly) < wagon.hh) {
      const v = 0.85 + Math.sin(ly / 2.2) * 0.06 + (Math.abs((lx + 200) % 20) < 1.5 ? -0.3 : 0);
      set(px, 124 * v, 84 * v, 46 * v);
      if (Math.abs(lx) > wagon.hw - 4 || Math.abs(ly) > wagon.hh - 4) scaleRgb(px, 0.6);
    }
    for (const [wx, wy] of [[-40, -34], [40, -34], [-40, 34]]) if (Math.abs(lx - wx) < 14 && Math.abs(ly - wy) < 4) set(px, 40, 30, 22);
    const lw = Math.hypot(x - (wagon.x + 96), y - (wagon.y + 30)); // the lost wheel
    if (lw < 20 && (lw > 16 || Math.abs((Math.atan2(y - wagon.y - 30, x - wagon.x - 96) * 6 / Math.PI) % 1) < 0.15 || lw < 4)) set(px, 70, 48, 28);
    // milestone
    const ms = [c(22.6), roadY(c(22.6)) + c(1.2)];
    if (Math.hypot(x - ms[0], y - ms[1]) < 15) set(px, 150, 148, 140), Math.hypot(x - ms[0] + 3, y - ms[1] + 3) < 6 && scaleRgb(px, 1.15);
    trees(x, y, px, treeOk, { spacing: 96, chance: 0.45, rMin: 34, rMax: 58 });
    vignette(px, x, y, w, h, 0.3);
  }
  return {
    id: 's_road', name: 'The King\'s Road', cols, rows, walls: [], shade,
    tags: ['road', 'travel', 'wilderness', 'ambush', 'outdoor'],
    notes: 'A dirt road running west to east between fields, a fence and scattered trees. A broken-down wagon lies on the south verge and a stone bridge crosses a stream to the east. Good for ambushes and travel encounters.',
  };
})();

const ALL = [TAVERN, FOREST, DUNGEON, CAVE, ROAD];

/** Public descriptions (no shader). */
export const STARTERS = ALL.map((s) => Object.freeze({
  id: s.id,
  name: s.name,
  tags: s.tags,
  notes: s.notes,
  w: c(s.cols),
  h: c(s.rows),
  grid: { enabled: true, size: CELL, snap: true, color: '#000000', opacity: 0.3, offsetX: 0, offsetY: 0 },
  walls: s.walls.map((wl) => ({ ...wl })),
  lighting: { enabled: false, light: 'bright', explore: true, party: false },
}));

export function renderStarter(id, scale = 1) {
  const s = ALL.find((m) => m.id === id);
  if (!s) throw new Error(`unknown starter ${id}`);
  const W0 = c(s.cols);
  const H0 = c(s.rows);
  const w = Math.max(1, Math.round(W0 * scale));
  const h = Math.max(1, Math.round(H0 * scale));
  const rgb = Buffer.alloc(w * h * 3);
  const px = [0, 0, 0];
  for (let j = 0; j < h; j++) {
    const y = (j + 0.5) / scale;
    for (let i = 0; i < w; i++) {
      s.shade((i + 0.5) / scale, y, px);
      const o = (j * w + i) * 3;
      rgb[o] = px[0] > 255 ? 255 : px[0] < 0 ? 0 : px[0];
      rgb[o + 1] = px[1] > 255 ? 255 : px[1] < 0 ? 0 : px[1];
      rgb[o + 2] = px[2] > 255 ? 255 : px[2] < 0 ? 0 : px[2];
    }
  }
  return { w, h, rgb };
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(body) >>> 0);
  return Buffer.concat([len, body, crc]);
}

/**
 * RGB -> PNG, like onboarding/mapgen.js encodePng but with deflate level 6
 * (level 9 is ~3x slower here for ~3 % smaller files).
 */
export function encodePng({ w, h, rgb }) {
  const stride = w * 3;
  const raw = Buffer.alloc((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    const src = y * stride;
    const dst = y * (stride + 1);
    raw[dst] = 1; // Sub
    for (let i = 0; i < stride; i++) raw[dst + 1 + i] = (rgb[src + i] - (i >= 3 ? rgb[src + i - 3] : 0)) & 0xff;
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

export const THUMB_WIDTH = 320;
/** { image: PNG, thumb: PNG, w, h } for one starter. `scale` < 1 renders a smaller image (tests). */
export function renderStarterFiles(id, scale = 1) {
  const s = STARTERS.find((m) => m.id === id);
  const img = renderStarter(id, scale);
  return {
    image: encodePng(img),
    thumb: encodePng(renderStarter(id, THUMB_WIDTH / s.w)),
    w: img.w,
    h: img.h,
  };
}
