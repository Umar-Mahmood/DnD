// Dungeon map renderer (F-057): layout (dungeon-gen.js) -> RGBA pixels.
//
// Pure JavaScript on typed arrays, no canvas and no native code, so it runs
// unchanged in a browser Web Worker (preview, PNG export) and in a Node
// worker thread (the scene image). All the art is drawn from code here:
// textured floors per theme, walls with a lit top, an outline, cross-hatched
// rock, ambient occlusion and a drop shadow, doors, stairs, props and light.
//
// How it stays fast: the floor/rock outline is turned into a signed distance
// field on a coarse sample grid (a few samples per cell; exact distances to
// the outline segments, sign by scanline parity), and every pixel reads it
// with bilinear interpolation. One SDF gives the wall band, the outline, the
// AO and (sampled again, offset toward the light) the shadow. A 60 x 60 map
// at 46 px per cell is ~7.6 M pixels and renders in well under a second.
//
// Worker mode: `new Worker('/js/modules/dungeon-render.js', { type: 'module' })`,
// post { id, recipe, cellPx } -> { id, width, height, pixels (ArrayBuffer RGBA), summary }.

import { generateDungeon, summarize, ROCK, CORRIDOR } from './dungeon-gen.js';
import { hashSeed } from './generators-engine.js';

/** Default cell size: the long side stays around 2800 px (36–70 px per cell). */
export function defaultCellPx(cols, rows) {
  return Math.max(36, Math.min(70, Math.floor(2800 / Math.max(cols, rows))));
}

const PALETTES = {
  crypt: { floor: [122, 118, 112], mortar: [50, 48, 47], wall: [146, 142, 136], rock: [27, 26, 30], hatch: [70, 68, 74], outline: [14, 13, 16], pattern: 0, rough: 0.025, tint: [0, 0, 0] },
  cave: { floor: [108, 93, 76], mortar: [60, 50, 40], wall: [122, 106, 88], rock: [30, 25, 22], hatch: [48, 41, 35], outline: [18, 14, 12], pattern: 4, rough: 0.11, tint: [0, 0, 0] },
  sewer: { floor: [112, 86, 68], mortar: [48, 38, 32], wall: [126, 110, 96], rock: [26, 24, 22], hatch: [58, 52, 46], outline: [14, 12, 10], pattern: 2, rough: 0.03, tint: [-14, 8, -6] },
  keep: { floor: [130, 122, 104], mortar: [62, 56, 46], wall: [160, 150, 130], rock: [32, 30, 26], hatch: [76, 70, 60], outline: [18, 16, 13], pattern: 1, rough: 0.06, tint: [0, 0, 0] },
  lab: { floor: [62, 58, 78], mortar: [150, 120, 64], wall: [112, 106, 132], rock: [20, 18, 28], hatch: [58, 52, 76], outline: [10, 8, 16], pattern: 3, rough: 0.02, tint: [0, 0, 0] },
};

// ------------------------------------------------------------------ noise

function hash2(ix, iy, seed) {
  let h = (Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(seed, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967295;
}

function valueNoise(x, y, seed, period = 0) {
  let ix = Math.floor(x);
  let iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  let ix1 = ix + 1;
  let iy1 = iy + 1;
  if (period) {
    ix = ((ix % period) + period) % period;
    iy = ((iy % period) + period) % period;
    ix1 = (ix + 1) % period;
    iy1 = (iy + 1) % period;
  }
  const a = hash2(ix, iy, seed);
  const b = hash2(ix1, iy, seed);
  const d = hash2(ix, iy1, seed);
  const e = hash2(ix1, iy1, seed);
  return a + (b - a) * sx + (d - a) * sy + (a - b - d + e) * sx * sy;
}

/** 256 x 256 tileable fbm texture, values ~0..1. */
function makeTexture(seed) {
  const N = 256;
  const tex = new Float32Array(N * N);
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      let sum = 0;
      let amp = 0.5;
      let f = 16;
      for (let o = 0; o < 4; o++) {
        sum += amp * valueNoise((x / N) * f, (y / N) * f, seed + o * 31, f);
        f *= 2;
        amp *= 0.5;
      }
      tex[y * N + x] = sum / 0.9375;
    }
  }
  return tex;
}

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const smooth = (e0, e1, v) => {
  const t = clamp01((v - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
};

// ------------------------------------------------------------------ SDF

/**
 * Signed distance (cells, + on floor) on a grid of K samples per cell.
 * `loops` give the sign (scanline parity) and the distance; `extra` only the distance.
 */
function buildSdf(L, K, loops, extra, maxD) {
  const SW = L.cols * K + 1;
  const SH = L.rows * K + 1;
  const sdf = new Float32Array(SW * SH);
  // Buckets: per cell, the segments within maxD of it.
  const { cols, rows } = L;
  const buckets = Array.from({ length: cols * rows }, () => []);
  const all = [...loops, ...extra];
  const pad = Math.ceil(maxD);
  for (const s of all) {
    const x0 = Math.max(0, Math.floor(Math.min(s[0], s[2])) - pad);
    const x1 = Math.min(cols - 1, Math.floor(Math.max(s[0], s[2])) + pad);
    const y0 = Math.max(0, Math.floor(Math.min(s[1], s[3])) - pad);
    const y1 = Math.min(rows - 1, Math.floor(Math.max(s[1], s[3])) + pad);
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) buckets[y * cols + x].push(s);
  }
  // Rows of crossings for the parity test: every non-horizontal loop segment.
  const vert = loops.filter((s) => s[1] !== s[3]);
  const crossing = [];
  for (let j = 0; j < SH; j++) {
    const y = j / K + 1e-4;
    crossing.length = 0;
    for (const s of vert) {
      const ya = Math.min(s[1], s[3]);
      const yb = Math.max(s[1], s[3]);
      if (y < ya || y >= yb) continue;
      crossing.push(s[0] + ((y - s[1]) / (s[3] - s[1])) * (s[2] - s[0]));
    }
    crossing.sort((a, b) => a - b);
    let c = 0;
    const cy = Math.min(rows - 1, Math.floor(j / K));
    for (let i = 0; i < SW; i++) {
      const x = i / K + 1e-4;
      while (c < crossing.length && crossing[c] < x) c++;
      const inside = (c & 1) === 1;
      const cx = Math.min(cols - 1, Math.floor(i / K));
      const px = i / K;
      const py = j / K;
      let best = maxD * maxD;
      for (const s of buckets[cy * cols + cx]) {
        const dx = s[2] - s[0];
        const dy = s[3] - s[1];
        const len2 = dx * dx + dy * dy;
        let t = len2 ? ((px - s[0]) * dx + (py - s[1]) * dy) / len2 : 0;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        const ex = s[0] + t * dx - px;
        const ey = s[1] + t * dy - py;
        const d2 = ex * ex + ey * ey;
        if (d2 < best) best = d2;
      }
      const d = Math.sqrt(best);
      sdf[j * SW + i] = inside ? d : -d;
    }
  }
  return { sdf, SW, SH };
}

// ------------------------------------------------------------------ main

/**
 * Render a layout. Returns { width, height, cellPx, data: Uint8ClampedArray RGBA }.
 * opts.cellPx: pixels per cell (default defaultCellPx).
 */
export function renderDungeon(L, opts = {}) {
  const C = Math.max(4, Math.min(140, Math.round(opts.cellPx ?? defaultCellPx(L.cols, L.rows))));
  const W = L.cols * C;
  const H = L.rows * C;
  const out = new Uint8ClampedArray(W * H * 4);
  const floorMask = new Uint8Array(W * H); // 255 on the floor: light falls on the floor, not into the rock
  const P = PALETTES[L.theme] ?? PALETTES.crypt;
  const seed = hashSeed(`render|${L.seed}|${L.theme}`) & 0x7fffffff;
  const tex = makeTexture(seed);
  const K = Math.max(2, Math.min(8, Math.round(C / 6)));
  const MAXD = 1.25;
  const { sdf, SW, SH } = buildSdf(L, K, L.boundary, L.extra ?? [], MAXD);

  // Per-sample low-frequency noise and "wet" (sewer channels).
  const low = new Float32Array(SW * SH);
  const wet = new Float32Array(SW * SH);
  const sewer = L.theme === 'sewer';
  for (let j = 0; j < SH; j++) {
    for (let i = 0; i < SW; i++) {
      const x = i / K;
      const y = j / K;
      low[j * SW + i] = valueNoise(x * 0.55, y * 0.55, seed + 7) * 0.65 + valueNoise(x * 1.7, y * 1.7, seed + 9) * 0.35;
      if (sewer) {
        const cx = Math.min(L.cols - 1, Math.floor(x));
        const cy = Math.min(L.rows - 1, Math.floor(y));
        wet[j * SW + i] = L.cells[cy * L.cols + cx] === CORRIDOR ? 1 : 0;
      }
    }
  }

  // Per-column / per-row lookups.
  const step = C / K;
  const sh = 0.17 * C; // shadow offset toward the light (top left)
  const colI = new Int32Array(W), colF = new Float32Array(W), colS = new Int32Array(W), colSF = new Float32Array(W);
  const colC = new Int32Array(W), colL = new Float32Array(W), colT = new Int32Array(W);
  for (let x = 0; x < W; x++) {
    const fx = (x + 0.5) / step;
    colI[x] = Math.min(SW - 2, Math.floor(fx));
    colF[x] = fx - colI[x];
    const fs = Math.max(0, (x + 0.5 - sh) / step);
    colS[x] = Math.min(SW - 2, Math.floor(fs));
    colSF[x] = fs - colS[x];
    colC[x] = Math.floor(x / C);
    colL[x] = (x + 0.5) / C - colC[x];
    colT[x] = Math.floor(((x + 0.5) * 64) / C) & 255;
  }
  const rowI = new Int32Array(H), rowF = new Float32Array(H), rowS = new Int32Array(H), rowSF = new Float32Array(H);
  const rowC = new Int32Array(H), rowL = new Float32Array(H), rowT = new Int32Array(H);
  for (let y = 0; y < H; y++) {
    const fy = (y + 0.5) / step;
    rowI[y] = Math.min(SH - 2, Math.floor(fy));
    rowF[y] = fy - rowI[y];
    const fs = Math.max(0, (y + 0.5 - sh) / step);
    rowS[y] = Math.min(SH - 2, Math.floor(fs));
    rowSF[y] = fs - rowS[y];
    rowC[y] = Math.floor(y / C);
    rowL[y] = (y + 0.5) / C - rowC[y];
    rowT[y] = Math.floor(((y + 0.5) * 64) / C) & 255;
  }

  const [fr, fg, fb] = P.floor;
  const [mr, mg, mb] = P.mortar;
  const [wr, wg, wb] = P.wall;
  const [rr, rg, rb] = P.rock;
  const [hr, hg, hb] = P.hatch;
  const [or, og, ob] = P.outline;
  const pattern = P.pattern;
  const rough = P.rough;
  const built = L.theme !== 'cave';
  const WB = built ? 0.2 : 0.16; // wall band width (cells)
  const px = 1 / C; // one pixel in cells
  const hatchP = Math.max(4, Math.round(C * 0.16));
  const hatchW = Math.max(1, Math.round(C * 0.035));
  const keep = L.theme === 'keep';
  const cave = L.theme === 'cave';
  const lab = L.theme === 'lab';
  const cols = L.cols;
  const cells = L.cells;

  for (let y = 0; y < H; y++) {
    const j = rowI[y], fy = rowF[y], js = rowS[y], fys = rowSF[y];
    const cy = rowC[y], ly = rowL[y], ty = rowT[y] << 8, ty2 = ((rowT[y] + 101) & 255) << 8;
    const r0 = j * SW, r1 = r0 + SW, s0 = js * SW, s1 = s0 + SW;
    let o = y * W * 4;
    for (let x = 0; x < W; x++, o += 4) {
      const i = colI[x], fx = colF[x];
      // Bilinear SDF + gradient.
      const a = sdf[r0 + i], b = sdf[r0 + i + 1], c = sdf[r1 + i], dd = sdf[r1 + i + 1];
      const k = a - b - c + dd;
      const g = tex[ty + colT[x]];
      const g2 = tex[ty2 + ((colT[x] + 57) & 255)];
      let d = a + (b - a) * fx + (c - a) * fy + k * fx * fy;
      d += (g - 0.5) * rough * 2;
      const n = low[r0 + i] + (low[r0 + i + 1] - low[r0 + i]) * fx + (low[r1 + i] - low[r0 + i]) * fy + (low[r0 + i] - low[r0 + i + 1] - low[r1 + i] + low[r1 + i + 1]) * fx * fy;
      let R, G, B;
      if (d > -2 * px) {
        // ---------------- floor
        const cx = colC[x], lx = colL[x];
        let tone = 1, mort = 0;
        if (pattern === 0) { // crypt: 2 x 2 staggered flagstones per cell
          const v = ly * 2;
          const row = cy * 2 + (v | 0);
          let u = lx * 2 + (row & 1) * 0.5;
          const col = cx * 2 + Math.floor(u);
          u -= Math.floor(u);
          const fv = v - (v | 0);
          const e = Math.min(u, 1 - u, fv, 1 - fv) * 0.5;
          mort = e < 0.016 ? 1 : e < 0.03 ? 0.4 : 0;
          tone = 0.84 + hash2(col, row, seed) * 0.26 + (u < 0.08 || fv < 0.08 ? 0.05 : 0) - (u > 0.92 || fv > 0.92 ? 0.05 : 0);
        } else if (pattern === 1) { // keep: big worn slabs, some split in two
          const h = hash2(cx, cy, seed);
          let u = lx, v = ly;
          if (h < 0.35) v = (ly * 2) % 1; else if (h > 0.8) u = (lx * 2) % 1;
          const e = Math.min(u, 1 - u, v, 1 - v) * (h < 0.35 || h > 0.8 ? 0.5 : 1);
          mort = e < 0.014 ? 1 : e < 0.028 ? 0.35 : 0;
          const half = h < 0.35 ? (ly < 0.5 ? 0 : 1) : h > 0.8 ? (lx < 0.5 ? 0 : 1) : 0;
          tone = 0.82 + hash2(cx * 2 + half, cy, seed + 1) * 0.28 + (e < 0.05 ? 0.03 : 0);
          if (Math.abs(g2 - 0.5) < 0.012) tone *= 0.7; // cracks
        } else if (pattern === 2) { // sewer: running-bond bricks
          const v = ly * 4;
          const row = cy * 4 + (v | 0);
          let u = lx * 2 + (row & 1) * 0.5;
          const col = cx * 2 + Math.floor(u);
          u -= Math.floor(u);
          const fv = v - (v | 0);
          const e = Math.min(u * 0.5, (1 - u) * 0.5, fv * 0.25, (1 - fv) * 0.25);
          mort = e < 0.012 ? 1 : e < 0.022 ? 0.4 : 0;
          tone = 0.82 + hash2(col, row, seed) * 0.3;
        } else if (pattern === 3) { // lab: polished checker with bronze seams and corner inlays
          const e = Math.min(lx, 1 - lx, ly, 1 - ly);
          const ux = lx < 0.5 ? lx : 1 - lx;
          const uy = ly < 0.5 ? ly : 1 - ly;
          mort = e < 0.018 || ux + uy < 0.09 ? 1 : 0;
          tone = ((cx + cy) & 1 ? 0.78 : 1) * (0.94 + g2 * 0.12) + (Math.abs(lx - ly) < 0.06 ? 0.04 : 0);
        } else { // cave: rough rock floor with cracks and grit
          tone = 0.74 + n * 0.42 + (g2 - 0.5) * 0.16;
          if (Math.abs(g - 0.5) < 0.018) tone *= 0.72;
        }
        R = fr * tone; G = fg * tone; B = fb * tone;
        if (mort) { R += (mr - R) * mort; G += (mg - G) * mort; B += (mb - B) * mort; }
        // Mottling and grain.
        const mott = 0.84 + n * 0.3 + (g - 0.5) * 0.16;
        R *= mott; G *= mott; B *= mott;
        if (keep && n > 0.55) { const m = smooth(0.55, 0.72, n) * smooth(0.3, 0.65, g2) * 0.55; R += (64 - R) * m; G += (98 - G) * m; B += (48 - B) * m; }
        if (P.tint[1] && n > 0.5) { const m = (n - 0.5) * 1.2; R += P.tint[0] * m; G += P.tint[1] * m; B += P.tint[2] * m; }
        if (sewer) {
          const wv = wet[r0 + i] + (wet[r0 + i + 1] - wet[r0 + i]) * fx + (wet[r1 + i] - wet[r0 + i]) * fy + (wet[r0 + i] - wet[r0 + i + 1] - wet[r1 + i] + wet[r1 + i + 1]) * fx * fy;
          if (wv > 0.5 && d > 0.2) {
            const depth = smooth(0.2, 0.42, d);
            const rip = (g2 - 0.5) * 18;
            R = 34 + 18 * (1 - depth) + rip; G = 60 + 22 * (1 - depth) + rip; B = 52 + 12 * (1 - depth) + rip * 0.6;
            if (d < 0.24) { R = R * 0.6 + 120 * 0.4; G = G * 0.6 + 130 * 0.4; B = B * 0.6 + 110 * 0.4; } // foam line
          } else if (wv > 0.5 && d > 0.17) { R *= 0.55; G *= 0.55; B *= 0.55; } // ledge lip
        }
        // Ambient occlusion + drop shadow from the wall band.
        const sa = sdf[s0 + colS[x]], sb = sdf[s0 + colS[x] + 1], sc = sdf[s1 + colS[x]], sd = sdf[s1 + colS[x] + 1];
        const sfx = colSF[x];
        const sv = sa + (sb - sa) * sfx + (sc - sa) * fys + (sa - sb - sc + sd) * sfx * fys;
        const ao = 0.58 + 0.42 * smooth(0, 0.5, d);
        const shadow = 1 - 0.34 * (1 - smooth(-0.12, 0.08, sv));
        const f = ao * shadow;
        R *= f; G *= f; B *= f;
        if (d < 2 * px) {
          // Blend into the wall at the edge (antialiasing): fall through below with cov.
          const cov = clamp01((d * C + 0.5) / 2 + 0.25);
          const wr2 = or, wg2 = og, wb2 = ob;
          R = wr2 + (R - wr2) * cov; G = wg2 + (G - wg2) * cov; B = wb2 + (B - wb2) * cov;
        }
      } else {
        // ---------------- wall band and rock
        const gx = (b - a) + k * fy;
        const gy = (c - a) + k * fx;
        const gl = Math.sqrt(gx * gx + gy * gy) + 1e-6;
        // Light from the top left: faces whose outward normal (toward the floor) points there are lit.
        const lit = (-gx - gy) / (gl * 1.4142);
        if (d > -WB) {
          const t = 0.78 + g * 0.32 + lit * 0.22 + (n - 0.5) * 0.2;
          R = wr * t; G = wg * t; B = wb * t;
          if (built) {
            // Masonry joints along the band.
            const jv = ((colT[x] + rowT[y]) & 31) < 2 && g2 > 0.5;
            if (jv) { R *= 0.8; G *= 0.8; B *= 0.8; }
          }
          const ow = Math.max(1.2 * px, 0.032);
          if (d > -ow) { const m = 0.85; R += (or - R) * m; G += (og - G) * m; B += (ob - B) * m; } // inner outline
          else if (d < -WB + ow * 0.8) { R *= 0.45; G *= 0.45; B *= 0.45; } // outer edge
        } else {
          const t = 0.7 + n * 0.5 + (g - 0.5) * 0.3;
          R = rr * t; G = rg * t; B = rb * t;
          if (built) {
            const fade = 1 - smooth(-1.05, -0.35, d); // hatch near the walls, solid void beyond
            const hpos = (x + y + ((g2 * 6) | 0)) % hatchP;
            if (hpos < hatchW && fade < 0.999) {
              const m = (1 - fade) * (0.55 + g2 * 0.45);
              R += (hr - R) * m; G += (hg - G) * m; B += (hb - B) * m;
            }
          } else {
            const m = 1 - smooth(-0.6, -0.16, d);
            R *= 1 - m * 0.45; G *= 1 - m * 0.45; B *= 1 - m * 0.45;
          }
        }
      }
      out[o] = R; out[o + 1] = G; out[o + 2] = B; out[o + 3] = 255;
      if (d > 0) floorMask[o >> 2] = d > 0.06 ? 255 : (d / 0.06) * 255;
    }
  }
  void cave; void lab; void cols; void cells; void ROCK;

  const ctx = createPainter(out, W, H, C, seed, P, floorMask);
  for (const s of L.stairs) drawStairs(ctx, s);
  for (const p of L.props) drawProp(ctx, p, L.theme);
  for (const d of L.doors) drawDoor(ctx, d, P);
  ctx.applyGlows();
  return { width: W, height: H, cellPx: C, data: out };
}

// ------------------------------------------------------------------ painter

function createPainter(img, W, H, C, seed, P, mask) {
  const glows = [];
  const col = [0, 0, 0, 0];
  /** Rotated rounded box (disc when hw = hh = rad). All in px. paint(u, v, sd, col) fills col. */
  function box(cx, cy, hw, hh, rot, rad, paint, soft = 1) {
    const c = Math.cos(rot);
    const s = Math.sin(rot);
    const ex = Math.abs(c) * hw + Math.abs(s) * hh + soft + 1;
    const ey = Math.abs(s) * hw + Math.abs(c) * hh + soft + 1;
    const x0 = Math.max(0, Math.floor(cx - ex));
    const x1 = Math.min(W - 1, Math.ceil(cx + ex));
    const y0 = Math.max(0, Math.floor(cy - ey));
    const y1 = Math.min(H - 1, Math.ceil(cy + ey));
    rad = Math.min(rad, hw, hh);
    for (let y = y0; y <= y1; y++) {
      const dy = y + 0.5 - cy;
      for (let x = x0; x <= x1; x++) {
        const dx = x + 0.5 - cx;
        const u = dx * c + dy * s;
        const v = -dx * s + dy * c;
        const qx = Math.abs(u) - hw + rad;
        const qy = Math.abs(v) - hh + rad;
        const sd = Math.sqrt(Math.max(qx, 0) ** 2 + Math.max(qy, 0) ** 2) + Math.min(Math.max(qx, qy), 0) - rad;
        if (sd > soft) continue;
        const cov = clamp01(0.5 - sd / soft);
        col[3] = 1;
        if (paint(u, v, sd, col) === false) continue;
        const a = cov * col[3];
        if (a <= 0) continue;
        const o = (y * W + x) * 4;
        img[o] += (col[0] - img[o]) * a;
        img[o + 1] += (col[1] - img[o + 1]) * a;
        img[o + 2] += (col[2] - img[o + 2]) * a;
      }
    }
  }
  const shadowPaint = (alpha) => (u, v, sd, c) => { c[0] = 0; c[1] = 0; c[2] = 0; c[3] = alpha; };
  /** Shadow + body. */
  function solid(cx, cy, hw, hh, rot, rad, paint, { lift = 0.08, alpha = 0.42 } = {}) {
    const off = lift * C;
    box(cx + off, cy + off * 1.2, hw, hh, rot, rad, shadowPaint(alpha), Math.max(1.5, C * 0.06));
    box(cx, cy, hw, hh, rot, rad, paint);
  }
  const glow = (x, y, r, rgb, k) => glows.push({ x, y, r, rgb, k });
  function applyGlows() {
    for (const gl of glows) {
      const x0 = Math.max(0, Math.floor(gl.x - gl.r));
      const x1 = Math.min(W - 1, Math.ceil(gl.x + gl.r));
      const y0 = Math.max(0, Math.floor(gl.y - gl.r));
      const y1 = Math.min(H - 1, Math.ceil(gl.y + gl.r));
      const r2 = gl.r * gl.r;
      for (let y = y0; y <= y1; y++) {
        const dy = y + 0.5 - gl.y;
        for (let x = x0; x <= x1; x++) {
          const dx = x + 0.5 - gl.x;
          const d2 = dx * dx + dy * dy;
          if (d2 >= r2) continue;
          const t = 1 - Math.sqrt(d2) / gl.r;
          const m = mask[y * W + x];
          if (!m) continue;
          const f = t * t * gl.k * (m / 255);
          const o = (y * W + x) * 4;
          // Screen-like add: brightens dark pixels more than light ones.
          img[o] += (255 - img[o]) * f * gl.rgb[0];
          img[o + 1] += (255 - img[o + 1]) * f * gl.rgb[1];
          img[o + 2] += (255 - img[o + 2]) * f * gl.rgb[2];
        }
      }
    }
  }
  /** Tiny deterministic RNG per prop. */
  const rngOf = (v) => {
    let a = (hashSeed(`p${v}`) ^ seed) >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };
  const noise = (x, y) => valueNoise(x, y, seed + 3);
  return { box, solid, glow, applyGlows, rngOf, noise, C, P };
}

/** A lit stone/wood/metal colour: base * (shade) with light from the top left. */
function shadeCol(c, base, u, v, r, sd, rim, C, extra = 1) {
  const lit = r > 0 ? clamp01(0.5 - (u + v) / (r * 2.8)) : 0.5;
  let t = (0.72 + lit * 0.5) * extra;
  if (rim && sd > -rim) t *= 0.62;
  c[0] = base[0] * t; c[1] = base[1] * t; c[2] = base[2] * t;
}

function drawStairs(ctx, s) {
  const { box, C } = ctx;
  const cx = (s.x + s.w / 2) * C;
  const cy = (s.y + s.h / 2) * C;
  const vertical = s.dir === 'N' || s.dir === 'S';
  const hw = (s.w / 2) * C - C * 0.06;
  const hh = (s.h / 2) * C - C * 0.06;
  const len = vertical ? hh * 2 : hw * 2;
  const steps = 8;
  const sign = s.dir === 'S' || s.dir === 'E' ? 1 : -1; // + = going down toward +axis
  box(cx + C * 0.05, cy + C * 0.07, hw, hh, 0, 1, (u, v, sd, c) => { c[0] = c[1] = c[2] = 0; c[3] = 0.45; }, C * 0.06);
  box(cx, cy, hw, hh, 0, 1, (u, v, sd, c) => {
    const along = (vertical ? v : u) * sign + len / 2; // 0 at the top step
    const across = vertical ? u : v;
    const w = vertical ? hw : hh;
    const t = along / len; // 0..1, deeper as t grows
    const k = Math.floor(t * steps);
    const ft = t * steps - k;
    let b = s.kind === 'down' ? 1 - (k / steps) * 0.72 : 0.42 + (k / steps) * 0.25;
    if (s.kind !== 'down') b = 1 - ((steps - 1 - k) / steps) * 0.5;
    if (ft > 0.82) b *= 0.55; // step nose shadow
    else if (ft < 0.12) b *= 1.12;
    if (Math.abs(across) > w - C * 0.08) b *= 0.6; // side rails
    c[0] = 150 * b; c[1] = 144 * b; c[2] = 134 * b;
  });
}

function drawDoor(ctx, d, P) {
  const { box, solid, C } = ctx;
  if (d.type === 'secret') return;
  const cx = (d.x + 0.5) * C;
  const cy = (d.y + 0.5) * C;
  const rot = d.axis === 'h' ? 0 : Math.PI / 2;
  const post = (sx, sy) => solid(sx, sy, C * 0.12, C * 0.12, 0, C * 0.03, (u, v, sd, c) => shadeCol(c, P.wall, u, v, C * 0.12, sd, C * 0.025, C, 1.05), { lift: 0.05 });
  const ex = d.axis === 'h' ? C * 0.5 : 0;
  const ey = d.axis === 'h' ? 0 : C * 0.5;
  if (d.type === 'arch') {
    box(cx, cy, C * 0.5, C * 0.05, rot, 0, (u, v, sd, c) => { c[0] = P.wall[0] * 0.7; c[1] = P.wall[1] * 0.7; c[2] = P.wall[2] * 0.7; c[3] = 0.8; });
    post(cx - ex, cy - ey);
    post(cx + ex, cy + ey);
    return;
  }
  const locked = d.type === 'locked';
  const hw = C * 0.47;
  const hh = C * 0.12;
  solid(cx, cy, hw, hh, rot, C * 0.02, (u, v, sd, c) => {
    const plank = ((u + hw) / (C * 0.16)) % 1;
    let t = 0.9 + (plank < 0.12 ? -0.3 : 0) + ctx.noise((u + cx) * 0.4 / C * 8, (v + cy) * 2 / C) * 0.2;
    if (sd > -C * 0.025) t *= 0.55;
    let r = 122, g = 82, b = 48;
    if (locked && (Math.abs(Math.abs(u) - hw * 0.55) < C * 0.04)) { r = 70; g = 70; b = 74; t = 0.9; }
    if (locked && Math.abs(u) < C * 0.06 && Math.abs(v) < C * 0.07) { r = 40; g = 38; b = 36; t = 1; }
    c[0] = r * t; c[1] = g * t; c[2] = b * t;
  }, { lift: 0.05, alpha: 0.5 });
  post(cx - ex, cy - ey);
  post(cx + ex, cy + ey);
}

const STONE = [150, 146, 140];
const BONE = [216, 206, 182];
const WOOD = [128, 88, 52];
const IRON = [62, 64, 68];

function drawProp(ctx, p, theme) {
  const { box, solid, glow, rngOf, C, P } = ctx;
  const x = p.x * C;
  const y = p.y * C;
  const rot = p.r === 1 ? Math.PI / 2 : p.r || 0;
  const hw = (p.w / 2) * C;
  const hh = (p.h / 2) * C;
  const rnd = rngOf(p.v);
  const stoneish = theme === 'lab' ? [126, 120, 146] : theme === 'cave' ? [128, 112, 94] : STONE;
  const disc = (cx, cy, r, base, opts = {}) => solid(cx, cy, r, r, 0, r, (u, v, sd, c) => shadeCol(c, base, u, v, r, sd, opts.rim ?? r * 0.18, C), opts);
  switch (p.k) {
    case 'pillar': {
      const r = C * 0.32;
      solid(x, y, r, r, 0, r, (u, v, sd, c) => {
        shadeCol(c, stoneish, u, v, r, sd, C * 0.03, C);
        if (Math.abs(sd + r * 0.35) < C * 0.018) { c[0] *= 0.8; c[1] *= 0.8; c[2] *= 0.8; }
      }, { lift: 0.14, alpha: 0.5 });
      break;
    }
    case 'pillarBroken': {
      const r = C * 0.27;
      solid(x, y, r, r, 0, r * 0.6, (u, v, sd, c) => shadeCol(c, stoneish, u, v, r, sd, C * 0.03, C, 0.95), { lift: 0.08 });
      for (let i = 0; i < 4; i++) {
        const a = rnd() * 6.283;
        const d = C * (0.38 + rnd() * 0.2);
        const s = C * (0.05 + rnd() * 0.06);
        solid(x + Math.cos(a) * d, y + Math.sin(a) * d, s, s * 0.8, rnd() * 3, s * 0.4, (u, v, sd, c) => shadeCol(c, stoneish, u, v, s, sd, 0, C, 0.9), { lift: 0.03 });
      }
      break;
    }
    case 'sarcophagus': case 'coffin': {
      const wood = p.k === 'coffin';
      const base = wood ? [104, 70, 44] : stoneish;
      solid(x, y, hw * 0.95, hh * 0.95, rot, C * (wood ? 0.12 : 0.05), (u, v, sd, c) => {
        shadeCol(c, base, u, v, Math.max(hw, hh), sd, C * 0.03, C);
        const inner = sd < -C * 0.09;
        if (inner) { c[0] *= 1.08; c[1] *= 1.08; c[2] *= 1.08; }
        if (!wood && inner && (Math.abs(u) < C * 0.025 || Math.abs(v + hh * 0.3) < C * 0.025)) { c[0] *= 0.7; c[1] *= 0.7; c[2] *= 0.7; }
        if (wood && inner && Math.abs(u) < C * 0.012) { c[0] *= 0.75; c[1] *= 0.75; c[2] *= 0.75; }
      }, { lift: 0.08 });
      break;
    }
    case 'altar': case 'statue': {
      if (p.k === 'statue') {
        solid(x, y, C * 0.38, C * 0.38, 0, C * 0.04, (u, v, sd, c) => shadeCol(c, stoneish, u, v, C * 0.38, sd, C * 0.03, C, 0.85), { lift: 0.06 });
        disc(x, y, C * 0.24, [Math.min(255, stoneish[0] * 1.15), Math.min(255, stoneish[1] * 1.15), Math.min(255, stoneish[2] * 1.15)], { lift: 0.12 });
        break;
      }
      solid(x, y, hw, hh, rot, C * 0.04, (u, v, sd, c) => {
        shadeCol(c, stoneish, u, v, Math.max(hw, hh), sd, C * 0.03, C);
        if (sd < -C * 0.1 && sd > -C * 0.14) { c[0] *= 0.78; c[1] *= 0.78; c[2] *= 0.78; }
      }, { lift: 0.08 });
      const ax = Math.cos(rot) * hw * 0.7;
      const ay = Math.sin(rot) * hw * 0.7;
      for (const s of [-1, 1]) {
        box(x + ax * s, y + ay * s, C * 0.05, C * 0.05, 0, C * 0.05, (u, v, sd, c) => { c[0] = 240; c[1] = 230; c[2] = 196; });
        glow(x + ax * s, y + ay * s, C * 1.1, [1, 0.72, 0.38], 0.3);
      }
      break;
    }
    case 'urn': {
      disc(x, y, C * 0.17, [156, 92, 58], { lift: 0.06 });
      box(x, y, C * 0.07, C * 0.07, 0, C * 0.07, (u, v, sd, c) => { c[0] = 30; c[1] = 20; c[2] = 16; });
      break;
    }
    case 'bones': {
      for (let i = 0; i < 6; i++) {
        const bx = x + (rnd() - 0.5) * C * 0.6;
        const by = y + (rnd() - 0.5) * C * 0.6;
        const l = C * (0.09 + rnd() * 0.1);
        box(bx, by, l, C * 0.022, rnd() * 3.14, C * 0.022, (u, v, sd, c) => shadeCol(c, BONE, u, v, l, sd, 0, C));
      }
      if (rnd() < 0.6) skull(ctx, x + (rnd() - 0.5) * C * 0.3, y + (rnd() - 0.5) * C * 0.3);
      break;
    }
    case 'skull': skull(ctx, x, y); break;
    case 'candles': {
      for (let i = 0; i < 3; i++) {
        const cx = x + (rnd() - 0.5) * C * 0.35;
        const cy = y + (rnd() - 0.5) * C * 0.35;
        box(cx, cy, C * 0.045, C * 0.045, 0, C * 0.045, (u, v, sd, c) => { c[0] = 236; c[1] = 226; c[2] = 192; });
        box(cx, cy, C * 0.018, C * 0.018, 0, C * 0.018, (u, v, sd, c) => { c[0] = 255; c[1] = 190; c[2] = 90; });
      }
      glow(x, y, C * 1.3, [1, 0.7, 0.35], 0.32);
      break;
    }
    case 'boulder': case 'stalagmite': {
      const r = C * (p.k === 'boulder' ? 0.34 + rnd() * 0.1 : 0.24);
      const ph = rnd() * 6.283;
      const base = p.k === 'boulder' ? [118, 104, 88] : [136, 120, 100];
      const sh = (u, v) => r * (0.1 * Math.sin(3 * Math.atan2(v, u) + ph) + 0.06 * Math.sin(5 * Math.atan2(v, u) + ph * 2));
      box(x + C * 0.08, y + C * 0.1, r * 1.1, r * 1.1, 0, r * 1.1, (u, v, sd, c) => { if (sd > sh(u, v)) return false; c[0] = c[1] = c[2] = 0; c[3] = 0.45; }, C * 0.06);
      box(x, y, r * 1.15, r * 1.15, 0, r * 1.15, (u, v, sd, c) => {
        const e = sd - sh(u, v) + r * 0.15;
        if (e > 0.5) return false;
        shadeCol(c, base, u, v, r, e, C * 0.03, C);
        if (p.k === 'stalagmite' && Math.abs((Math.sqrt(u * u + v * v) / r) * 3 % 1 - 0.5) < 0.08) { c[0] *= 0.86; c[1] *= 0.86; c[2] *= 0.86; }
        c[3] = clamp01(0.5 - e);
      });
      break;
    }
    case 'mushrooms': {
      const hue = rnd() < 0.5 ? [120, 214, 196] : [196, 132, 226];
      for (let i = 0; i < 6; i++) {
        const r = C * (0.04 + rnd() * 0.05);
        disc(x + (rnd() - 0.5) * C * 0.5, y + (rnd() - 0.5) * C * 0.5, r, hue, { lift: 0.03 });
      }
      glow(x, y, C * 0.9, [hue[0] / 400, hue[1] / 400, hue[2] / 400], 0.35);
      break;
    }
    case 'crystal': {
      for (let i = 0; i < 4; i++) {
        const a = rnd() * 6.283;
        const l = C * (0.1 + rnd() * 0.12);
        const cx = x + Math.cos(a) * l * 0.6;
        const cy = y + Math.sin(a) * l * 0.6;
        solid(cx, cy, l, C * 0.04, a, C * 0.01, (u, v, sd, c) => { const t = 0.8 + (u / l) * 0.25; c[0] = 120 * t; c[1] = 220 * t; c[2] = 240 * t; c[3] = 0.9; }, { lift: 0.04, alpha: 0.3 });
      }
      glow(x, y, C * 1.2, [0.3, 0.75, 0.9], 0.3);
      break;
    }
    case 'pool': case 'puddle': {
      const r = p.k === 'pool' ? hw : C * (0.18 + rnd() * 0.12);
      const ph = rnd() * 6.283;
      box(x, y, r * 1.1, r * 1.1, 0, r * 1.1, (u, v, sd, c) => {
        const a = Math.atan2(v, u);
        const e = sd + r * 0.1 - r * (0.07 * Math.sin(3 * a + ph) + 0.05 * Math.sin(5 * a + ph));
        if (e > 0.5) return false;
        const depth = clamp01(-e / (r * 0.7));
        c[0] = 52 - depth * 30; c[1] = 86 - depth * 46; c[2] = 98 - depth * 44;
        if (e > -C * 0.03) { c[0] = 120; c[1] = 140; c[2] = 140; }
        c[3] = clamp01(0.5 - e) * (p.k === 'puddle' ? 0.6 : 0.95);
      });
      if (p.k === 'pool') glow(x - r * 0.3, y - r * 0.3, r * 0.6, [0.4, 0.6, 0.7], 0.12);
      break;
    }
    case 'rubble': {
      const n = 5 + Math.floor(rnd() * 5);
      for (let i = 0; i < n; i++) {
        const s = C * (0.04 + rnd() * 0.08);
        solid(x + (rnd() - 0.5) * C * 0.6, y + (rnd() - 0.5) * C * 0.6, s, s * (0.6 + rnd() * 0.4), rnd() * 3, s * 0.35, (u, v, sd, c) => shadeCol(c, P.wall, u, v, s, sd, 0, C, 0.9), { lift: 0.03, alpha: 0.35 });
      }
      break;
    }
    case 'crate': {
      solid(x, y, hw * 0.9, hh * 0.9, rot + (rnd() - 0.5) * 0.3, C * 0.02, (u, v, sd, c) => {
        let t = 0.9 + ctx.noise(u * 0.5, v * 4 / C) * 0.15;
        if (((v + hh) / (C * 0.21)) % 1 < 0.1) t *= 0.7;
        if (Math.abs(Math.abs(u) - Math.abs(v)) < C * 0.03) t *= 0.78;
        if (sd > -C * 0.05) t *= 0.7;
        c[0] = WOOD[0] * t; c[1] = WOOD[1] * t; c[2] = WOOD[2] * t;
      }, { lift: 0.1 });
      break;
    }
    case 'barrel': {
      const r = C * 0.3;
      solid(x, y, r, r, 0, r, (u, v, sd, c) => {
        shadeCol(c, WOOD, u, v, r, sd, 0, C);
        if (Math.abs(sd + C * 0.035) < C * 0.02 || Math.abs(sd + r * 0.55) < C * 0.02) { c[0] = 58; c[1] = 56; c[2] = 54; }
      }, { lift: 0.1 });
      break;
    }
    case 'sack': {
      const r = C * 0.18;
      solid(x, y, r * 1.2, r, p.r || 0, r, (u, v, sd, c) => shadeCol(c, [158, 134, 94], u, v, r, sd, 0, C), { lift: 0.05 });
      break;
    }
    case 'grate': {
      solid(x, y, hw * 0.85, hh * 0.85, 0, C * 0.02, (u, v, sd, c) => {
        const bar = ((u + hw) / (C * 0.11)) % 1 < 0.38 || sd > -C * 0.06;
        const t = bar ? 1 : 0.25;
        c[0] = IRON[0] * t + 8; c[1] = IRON[1] * t + 8; c[2] = IRON[2] * t + 8;
      }, { lift: 0.02, alpha: 0.3 });
      break;
    }
    case 'table': case 'workbench': {
      solid(x, y, hw * 0.92, hh * 0.9, rot, C * 0.03, (u, v, sd, c) => {
        let t = 0.95 + ctx.noise(u * 4 / C, v * 0.4) * 0.12;
        if (((v + hh) / (C * 0.2)) % 1 < 0.08) t *= 0.75;
        if (sd > -C * 0.04) t *= 0.68;
        c[0] = (WOOD[0] - 8) * t; c[1] = (WOOD[1] - 6) * t; c[2] = (WOOD[2] - 4) * t;
      }, { lift: 0.12 });
      const ax = Math.cos(rot);
      const ay = Math.sin(rot);
      const items = p.k === 'workbench' || theme === 'lab' ? 3 : 2;
      for (let i = 0; i < items; i++) {
        const along = (rnd() - 0.5) * hw * 1.4;
        const ix = x + ax * along;
        const iy = y + ay * along + (rnd() - 0.5) * C * 0.1;
        if (theme === 'lab' || p.k === 'workbench') flask(ctx, ix, iy, rnd);
        else box(ix, iy, C * 0.11, C * 0.08, rnd() * 3, C * 0.01, (u, v, sd, c) => { c[0] = 222; c[1] = 210; c[2] = 178; });
      }
      break;
    }
    case 'bookshelf': {
      solid(x, y, hw, hh, rot, C * 0.02, (u, v, sd, c) => {
        if (sd > -C * 0.05) { c[0] = 64; c[1] = 42; c[2] = 28; return; }
        const k = Math.floor((u + hw) / (C * 0.075));
        const h = hash2(k, Math.round(x + y), 77);
        const pal = [[120, 40, 36], [44, 70, 110], [60, 96, 52], [140, 110, 50], [90, 60, 100]];
        const b = pal[Math.floor(h * pal.length) % pal.length];
        const t = 0.65 + h * 0.4 - (((u + hw) / (C * 0.075)) % 1 < 0.15 ? 0.3 : 0);
        c[0] = b[0] * t; c[1] = b[1] * t; c[2] = b[2] * t;
      }, { lift: 0.14, alpha: 0.5 });
      break;
    }
    case 'rack': {
      solid(x, y, hw, hh * 0.5, rot, C * 0.02, (u, v, sd, c) => shadeCol(c, WOOD, u, v, hw, sd, 0, C, 0.85), { lift: 0.08 });
      for (let i = 0; i < 4; i++) {
        const along = (-0.75 + i * 0.5) * hw;
        box(x + Math.cos(rot) * along, y + Math.sin(rot) * along, C * 0.02, C * 0.22, rot, C * 0.01, (u, v, sd, c) => { c[0] = 170; c[1] = 172; c[2] = 176; });
      }
      break;
    }
    case 'beam': {
      const a = typeof p.r === 'number' && p.r !== 1 ? p.r : rot;
      solid(x, y, C * 0.1, C * 0.9, a, C * 0.02, (u, v, sd, c) => {
        const t = 0.8 + ctx.noise(u * 6 / C, v * 0.6 / C) * 0.35;
        c[0] = 106 * t; c[1] = 74 * t; c[2] = 46 * t;
        if (sd > -C * 0.02) { c[0] *= 0.6; c[1] *= 0.6; c[2] *= 0.6; }
      }, { lift: 0.06 });
      break;
    }
    case 'brazier': {
      const r = C * 0.26;
      solid(x, y, r, r, 0, r, (u, v, sd, c) => {
        if (sd > -C * 0.06) { shadeCol(c, IRON, u, v, r, sd, 0, C); return; }
        const t = 0.7 + ctx.noise(u * 9 / C + x, v * 9 / C + y) * 0.6;
        c[0] = 240 * t; c[1] = 120 * t; c[2] = 40 * t;
      }, { lift: 0.1 });
      glow(x, y, C * 2.4, [1, 0.62, 0.28], 0.42);
      break;
    }
    case 'runes': {
      const R = hw;
      box(x, y, R + 2, R + 2, 0, R + 2, (u, v, sd, c) => {
        const d = Math.sqrt(u * u + v * v);
        const ring = Math.abs(d - R * 0.92) < C * 0.03 || Math.abs(d - R * 0.72) < C * 0.02;
        const a = Math.atan2(v, u);
        const glyph = d > R * 0.74 && d < R * 0.9 && Math.abs(((a / 6.283) * 18 + 18) % 1 - 0.5) < 0.12 && Math.abs(d - R * 0.82) < C * 0.05;
        const star = Math.abs(Math.cos(a * 2.5) * R * 0.7 - d) < C * 0.02 && d < R * 0.72;
        if (!(ring || glyph || star)) return false;
        c[0] = 196; c[1] = 150; c[2] = 255; c[3] = 0.85;
      });
      glow(x, y, R * 1.6, [0.55, 0.4, 1], 0.32);
      break;
    }
    case 'papers': {
      for (let i = 0; i < 3; i++) box(x + (rnd() - 0.5) * C * 0.3, y + (rnd() - 0.5) * C * 0.3, C * 0.1, C * 0.075, rnd() * 3, C * 0.005, (u, v, sd, c) => { c[0] = 224; c[1] = 214; c[2] = 186; });
      break;
    }
    case 'flask': flask(ctx, x, y, rnd); break;
    case 'cage': {
      solid(x, y, hw * 0.85, hh * 0.85, 0, C * 0.04, (u, v, sd, c) => {
        const bar = sd > -C * 0.05 || ((u + hw) / (C * 0.12)) % 1 < 0.25;
        if (!bar) return false;
        c[0] = 96; c[1] = 98; c[2] = 104;
      }, { lift: 0.08, alpha: 0.3 });
      break;
    }
    case 'moss': {
      const r = C * (0.3 + rnd() * 0.25);
      box(x, y, r, r, 0, r, (u, v, sd, c) => { c[0] = 70; c[1] = 104; c[2] = 52; c[3] = 0.35 * clamp01(-sd / r + 0.2); }, C * 0.2);
      break;
    }
    case 'torch': case 'lamp': {
      const lab = p.k === 'lamp';
      box(x, y, C * 0.08, C * 0.08, 0, C * 0.08, (u, v, sd, c) => { c[0] = 40; c[1] = 34; c[2] = 30; });
      box(x, y, C * 0.05, C * 0.05, 0, C * 0.05, (u, v, sd, c) => (lab ? ((c[0] = 190), (c[1] = 170), (c[2] = 255)) : ((c[0] = 255), (c[1] = 196), (c[2] = 90))));
      glow(x, y, C * 2.6, lab ? [0.55, 0.5, 1] : [1, 0.66, 0.3], 0.38);
      break;
    }
    default: break;
  }
}

function skull(ctx, x, y) {
  const { box, C } = ctx;
  const r = C * 0.085;
  box(x, y, r, r * 1.1, 0, r, (u, v, sd, c) => shadeCol(c, BONE, u, v, r, sd, 0, C));
  for (const s of [-1, 1]) box(x + s * r * 0.4, y - r * 0.1, r * 0.22, r * 0.22, 0, r * 0.22, (u, v, sd, c) => { c[0] = 40; c[1] = 34; c[2] = 30; });
}

function flask(ctx, x, y, rnd) {
  const { box, glow, C } = ctx;
  const pal = [[90, 220, 120], [90, 160, 255], [240, 90, 90], [230, 200, 90]];
  const col = pal[Math.floor(rnd() * pal.length) % pal.length];
  const r = C * 0.065;
  box(x, y, r, r, 0, r, (u, v, sd, c) => {
    const hl = u < -r * 0.2 && v < -r * 0.2;
    c[0] = hl ? 240 : col[0]; c[1] = hl ? 240 : col[1]; c[2] = hl ? 240 : col[2];
  });
  glow(x, y, C * 0.45, [col[0] / 300, col[1] / 300, col[2] / 300], 0.25);
}

// ------------------------------------------------------------------ worker mode

if (typeof self !== 'undefined' && typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  self.onmessage = (ev) => {
    const { id, recipe, cellPx } = ev.data ?? {};
    try {
      const layout = generateDungeon(recipe);
      const img = renderDungeon(layout, { cellPx });
      self.postMessage({ id, width: img.width, height: img.height, cellPx: img.cellPx, pixels: img.data.buffer, summary: summarize(layout) }, [img.data.buffer]);
    } catch (err) {
      self.postMessage({ id, error: String(err?.message ?? err) });
    }
  };
}
