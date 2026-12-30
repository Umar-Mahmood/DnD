// Grid modes (F-035): pure geometry for square, hex and gridless scenes.
//
// Shared by the server (compendium/encounter spawn layouts, packs stamping,
// maps validation) and the browser (grid layer, tokens, ruler, templates,
// walls, grid calibration). No DOM, no Node APIs, so node:test imports it
// directly (test/gridmodes.test.js). It is NOT listed in index.json.
//
// Grid record (maps module, per scene): { type, size, offsetX, offsetY, ... }
//   type    'square' (default; old scenes have no type) | 'hex-pointy' |
//           'hex-flat' | 'none' (gridless)
//   size    square: cell side. hex: distance between neighbouring hex centres
//           (= the hex's flat-to-flat width), so "one cell = 5 ft" means the
//           same thing in every mode. gridless: scale, px per square (5 ft).
//   offset  square: where a grid line crosses. hex: top-left corner of the
//           bounding box of hex (0, 0).
//
// Hex maths works in a "pointy frame": a flat-top grid is a pointy-top grid
// with x and y swapped (a reflection maps the lattice onto itself), so every
// function swaps in, computes pointy-top, and swaps out. Coordinates are axial
// (q, r): in the pointy frame, q runs along a row and r down the rows; hex
// (q, r) has its centre at
//   x = ox + s/2 + s * (q + r/2),   y = oy + R + 1.5 R r,   R = s / sqrt(3)
// (R = circumradius = corner distance).

export const GRID_TYPES = Object.freeze(['square', 'hex-pointy', 'hex-flat', 'none']);
export const GRID_TYPE_LABELS = Object.freeze({
  square: 'Square',
  'hex-pointy': 'Hex (pointy-top, rows)',
  'hex-flat': 'Hex (flat-top, columns)',
  none: 'Gridless',
});

const SQRT3 = Math.sqrt(3);
const DEFAULT_SIZE = 70;

/** The grid's type; anything unknown (old scenes) is 'square'. */
export function gridType(grid) {
  return GRID_TYPES.includes(grid?.type) ? grid.type : 'square';
}
export const isHex = (grid) => gridType(grid).startsWith('hex');
export const isGridless = (grid) => gridType(grid) === 'none';
export const isSquare = (grid) => gridType(grid) === 'square';
/** What one cell is called in UI text. */
export const cellWord = (grid, n = 1) => (isHex(grid) ? (n === 1 ? 'hex' : 'hexes') : n === 1 ? 'square' : 'squares');

const sizeOf = (grid) => (Number(grid?.size) > 0 ? Number(grid.size) : DEFAULT_SIZE);

/** Frame constants: s, R, origin in the pointy frame, and whether to swap axes. */
function frame(grid) {
  const s = sizeOf(grid);
  const flat = gridType(grid) === 'hex-flat';
  const ox = Number(flat ? grid?.offsetY : grid?.offsetX) || 0;
  const oy = Number(flat ? grid?.offsetX : grid?.offsetY) || 0;
  return { s, R: s / SQRT3, ox, oy, flat };
}
const swapIn = (f, x, y) => (f.flat ? [y, x] : [x, y]);
const out = (f, x, y) => (f.flat ? { x: y, y: x } : { x, y });

// ------------------------------------------------------------ hex lattice
/** Round fractional axial coordinates to the hex containing them (cube rounding). */
export function hexRound(qf, rf) {
  const sf = -qf - rf;
  let q = Math.round(qf);
  let r = Math.round(rf);
  const s = Math.round(sf);
  const dq = Math.abs(q - qf);
  const dr = Math.abs(r - rf);
  const ds = Math.abs(s - sf);
  if (dq > dr && dq > ds) q = -r - s;
  else if (dr > ds) r = -q - s;
  // -0 would make keys like "-0,0"; normalise.
  return { q: q + 0, r: r + 0 };
}

/** Fractional axial coordinates of a world point. */
export function pixelToHexFrac(grid, x, y) {
  const f = frame(grid);
  const [px, py] = swapIn(f, x, y);
  const r = (py - f.oy - f.R) / (1.5 * f.R);
  const q = (px - f.ox - f.s / 2) / f.s - r / 2;
  return { q, r };
}

/** The hex containing world point (x, y). */
export function pixelToHex(grid, x, y) {
  const { q, r } = pixelToHexFrac(grid, x, y);
  return hexRound(q, r);
}

/** World centre of hex (q, r). */
export function hexToPixel(grid, q, r) {
  const f = frame(grid);
  return out(f, f.ox + f.s / 2 + f.s * (q + r / 2), f.oy + f.R + 1.5 * f.R * r);
}

/** The six corners of hex (q, r), clockwise on screen (y down). */
export function hexCorners(grid, q, r) {
  const f = frame(grid);
  const cx = f.ox + f.s / 2 + f.s * (q + r / 2);
  const cy = f.oy + f.R + 1.5 * f.R * r;
  const pts = [];
  for (let i = 0; i < 6; i++) {
    const a = ((60 * i - 30) * Math.PI) / 180;
    pts.push(out(f, cx + f.R * Math.cos(a), cy + f.R * Math.sin(a)));
  }
  return pts;
}

/** Number of hex steps between two hexes. */
export function hexDistance(a, b) {
  const dq = a.q - b.q;
  const dr = a.r - b.r;
  return (Math.abs(dq) + Math.abs(dr) + Math.abs(dq + dr)) / 2;
}

const DIRS = [[1, 0], [1, -1], [0, -1], [-1, 0], [-1, 1], [0, 1]];
export function hexNeighbors(h) {
  return DIRS.map(([dq, dr]) => ({ q: h.q + dq, r: h.r + dr }));
}

/** Every hex within `n` steps of `center` (1, 7, 19, ... hexes). */
export function hexesInRange(center, n) {
  const res = [];
  for (let dq = -n; dq <= n; dq++) {
    for (let dr = Math.max(-n, -dq - n); dr <= Math.min(n, -dq + n); dr++) res.push({ q: center.q + dq, r: center.r + dr });
  }
  return res;
}

export const hexKey = (h) => `${h.q},${h.r}`;

/** Nearest hex corner to (x, y). */
export function nearestHexVertex(grid, x, y) {
  const h = pixelToHex(grid, x, y);
  let best = null;
  let bd = Infinity;
  for (const p of hexCorners(grid, h.q, h.r)) {
    const d = (p.x - x) ** 2 + (p.y - y) ** 2;
    if (d < bd) {
      bd = d;
      best = p;
    }
  }
  return best;
}

/** Nearest hex centre or corner (the hex "half lattice"). */
export function nearestHexPoint(grid, x, y) {
  const h = pixelToHex(grid, x, y);
  const c = hexToPixel(grid, h.q, h.r);
  const v = nearestHexVertex(grid, x, y);
  return (c.x - x) ** 2 + (c.y - y) ** 2 <= (v.x - x) ** 2 + (v.y - y) ** 2 ? c : v;
}

/** A copy of the grid whose hex (0, 0) is centred on the world origin (for lattice vectors). */
function latticeGrid(grid) {
  const s = sizeOf(grid);
  const R = s / SQRT3;
  const flat = gridType(grid) === 'hex-flat';
  return { ...grid, type: gridType(grid), size: s, offsetX: flat ? -R : -s / 2, offsetY: flat ? -s / 2 : -R };
}

/**
 * The grid translation nearest to (dx, dy): whole cells on a square grid, a
 * hex-centre-to-hex-centre vector on a hex grid, unchanged when gridless.
 * Moving things by it keeps everything that was on the grid on the grid.
 */
export function snapDelta(dx, dy, grid) {
  if (isGridless(grid)) return { x: dx, y: dy };
  if (isHex(grid)) {
    const g0 = latticeGrid(grid);
    const h = pixelToHex(g0, dx, dy);
    return hexToPixel(g0, h.q, h.r);
  }
  const s = sizeOf(grid);
  return { x: Math.round(dx / s) * s, y: Math.round(dy / s) * s };
}

/**
 * Offsets normalised into one lattice period (so +/- whole cells do not pile
 * up): square [0, s) x [0, s); hex: one row step down shifts by half a hex.
 */
export function normalizeOffset(grid) {
  const s = sizeOf(grid);
  const mod = (v, m) => ((v % m) + m) % m;
  const r2 = (v) => Math.round(v * 100) / 100;
  let ox = Number(grid?.offsetX) || 0;
  let oy = Number(grid?.offsetY) || 0;
  if (!isHex(grid)) return { offsetX: r2(mod(ox, s)), offsetY: r2(mod(oy, s)) };
  const flat = gridType(grid) === 'hex-flat';
  let [a, b] = flat ? [oy, ox] : [ox, oy]; // pointy frame: a along rows, b across
  const step = 1.5 * (s / SQRT3);
  const k = Math.floor(b / step);
  b -= k * step;
  a = mod(a - (k * s) / 2, s);
  [ox, oy] = flat ? [b, a] : [a, b];
  // Rounding can land on the period itself; fold it back.
  ox = r2(ox);
  oy = r2(oy);
  return { offsetX: ox, offsetY: oy };
}

// ---------------------------------------------------------------- tokens
/** Footprint diameter in cells used for hex clusters: tiny counts as one hex. */
const hexCells = (cells) => Math.max(1, Math.round(Number(cells) || 1));

/**
 * Where a token centre snaps to.
 *   square   corners for even footprints, cell centres for odd ones (tiny tokens
 *            snap to a half/quarter lattice), exactly as before F-035
 *   hex      odd sizes (medium 1, huge 3 = 7 hexes) on a hex centre; even sizes
 *            (large 2 = 3-hex cluster, gargantuan 4 = 12 hexes) on a hex corner
 *   gridless no snapping
 */
export function snapTokenCenter(x, y, cells, grid) {
  if (isGridless(grid)) return { x, y };
  if (isHex(grid)) {
    const n = hexCells(cells);
    if (n % 2 === 1) {
      const h = pixelToHex(grid, x, y);
      return hexToPixel(grid, h.q, h.r);
    }
    return nearestHexVertex(grid, x, y);
  }
  const size = sizeOf(grid);
  const ox = Number(grid?.offsetX) || 0;
  const oy = Number(grid?.offsetY) || 0;
  const c = Number(cells) > 0 ? Number(cells) : 1;
  const r = (c * size) / 2;
  const step = c < 1 ? size * c : size;
  return {
    x: Math.round((x - r - ox) / step) * step + ox + r,
    y: Math.round((y - r - oy) / step) * step + oy + r,
  };
}

/**
 * Hexes a token covers: the hexes whose centres lie within (n-1)/2 cells of
 * its centre (+ a tenth for float noise). Snapped tokens get 1, 3, 7, 12, 19
 * hexes for sizes 1..5.
 */
export function tokenHexes(grid, x, y, cells) {
  const n = hexCells(cells);
  const s = sizeOf(grid);
  const lim = ((n - 1) / 2 + 0.1) * s;
  const center = pixelToHex(grid, x, y);
  const res = [];
  for (const h of hexesInRange(center, n)) {
    const c = hexToPixel(grid, h.q, h.r);
    if ((c.x - x) ** 2 + (c.y - y) ** 2 <= lim * lim) res.push(h);
  }
  return res;
}

/**
 * Positions for `count` tokens of `cells` footprint packed around (x, y) on a
 * hex grid, nearest first, footprints never overlapping. The first position is
 * (x, y) itself. The layout only depends on (x, y) relative to the lattice, so
 * moving the anchor by snapDelta() moves every position by the same vector.
 */
export function hexSpawnPositions(x, y, count, cells, grid) {
  const n = hexCells(cells);
  const s0 = snapTokenCenter(x, y, n, grid);
  const shift = { x: x - s0.x, y: y - s0.y };
  const total = Math.max(1, Math.trunc(count) || 1);
  const start = pixelToHex(grid, s0.x, s0.y);
  const round = (v, k) => Math.round(v * k) / k;
  for (let K = Math.ceil(Math.sqrt(total) * n) + 2; ; K += n + 1) {
    const seen = new Set();
    const cand = [];
    for (const h of hexesInRange(start, K)) {
      const pts = n % 2 === 1 ? [hexToPixel(grid, h.q, h.r)] : hexCorners(grid, h.q, h.r);
      for (const p of pts) {
        const key = `${round(p.x, 100)},${round(p.y, 100)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const dx = p.x - s0.x;
        const dy = p.y - s0.y;
        cand.push({ p, d: round(Math.hypot(dx, dy), 1000), a: round(Math.atan2(dy, dx), 1e5) });
      }
    }
    cand.sort((a, b) => a.d - b.d || a.a - b.a);
    const used = new Set();
    const res = [];
    for (const c of cand) {
      const fp = tokenHexes(grid, c.p.x, c.p.y, n).map(hexKey);
      if (fp.some((k) => used.has(k))) continue;
      fp.forEach((k) => used.add(k));
      res.push({ x: c.p.x + shift.x, y: c.p.y + shift.y });
      if (res.length === total) return res;
    }
    if (K > 400) return res; // unreachable for sane counts; never loop forever
  }
}

// ----------------------------------------------------- ruler & templates
/** Hex steps between the hexes containing two world points. */
export function hexStepsBetween(grid, a, b) {
  return hexDistance(pixelToHex(grid, a.x, a.y), pixelToHex(grid, b.x, b.y));
}

/**
 * Hexes whose centre satisfies `inside(x, y)` within `radius` px of (cx, cy).
 * Returns [{ q, r }]; stops after `limit` hexes.
 */
export function hexesWhere(grid, cx, cy, radius, inside, limit = 40000) {
  const s = sizeOf(grid);
  const center = pixelToHex(grid, cx, cy);
  const n = Math.ceil(radius / (s * 0.85)) + 1;
  const res = [];
  for (const h of hexesInRange(center, n)) {
    const c = hexToPixel(grid, h.q, h.r);
    if (inside(c.x, c.y)) {
      res.push(h);
      if (res.length >= limit) break;
    }
  }
  return res;
}

// ---------------------------------------------------------------- drawing
/**
 * Hexes (q, r) whose shapes touch `rect` ({ x, y, w, h }); calls fn(q, r).
 * Returns how many were visited.
 */
export function forEachHexInRect(grid, rect, fn) {
  const f = frame(grid);
  const [ax, ay] = swapIn(f, rect.x, rect.y);
  const [aw, ah] = f.flat ? [rect.h, rect.w] : [rect.w, rect.h];
  const rowStep = 1.5 * f.R;
  const r0 = Math.floor((ay - f.oy - 2 * f.R) / rowStep);
  const r1 = Math.ceil((ay + ah - f.oy) / rowStep);
  let n = 0;
  for (let r = r0; r <= r1; r++) {
    const q0 = Math.floor((ax - f.ox) / f.s - r / 2) - 1;
    const q1 = Math.ceil((ax + aw - f.ox) / f.s - r / 2);
    for (let q = q0; q <= q1; q++) {
      fn(q, r);
      n++;
    }
  }
  return n;
}

/**
 * Trace the hex grid lines covering `rect` into a canvas-like path (anything
 * with moveTo/lineTo). Each hex adds three of its edges (left, upper-left,
 * upper-right in the pointy frame); the visit range has a one-hex margin, so
 * the union is every edge in the rect without drawing any twice.
 */
export function traceHexGrid(path, grid, rect) {
  return forEachHexInRect(grid, rect, (q, r) => {
    const c = hexCorners(grid, q, r);
    path.moveTo(c[2].x, c[2].y);
    path.lineTo(c[3].x, c[3].y);
    path.lineTo(c[4].x, c[4].y);
    path.lineTo(c[5].x, c[5].y);
    path.lineTo(c[0].x, c[0].y);
  });
}

// ------------------------------------------------------ grid calibration
/**
 * Hex grid from a box dragged over the map's printed hexes.
 * Pointy-top: `cols` hexes side by side in one row (left flat side of the
 * first to the right flat side of the last) and `rows` rows (top point to
 * bottom point). Flat-top: the same turned by 90 degrees: `cols` columns
 * across, `rows` hexes down one column. The size comes from the run of
 * touching hexes (the more precise direction); `mismatch` compares it with
 * the other direction.
 */
export function hexGridFromBox(box, cols, rows, type) {
  const flat = type === 'hex-flat';
  const x = Math.min(box.x0, box.x1);
  const y = Math.min(box.y0, box.y1);
  const w = Math.abs(box.x1 - box.x0);
  const h = Math.abs(box.y1 - box.y0);
  // Pointy frame: along = the touching run, across = the staggered rows.
  const [along, across, nAlong, nAcross] = flat ? [h, w, Math.max(1, rows), Math.max(1, cols)] : [w, h, Math.max(1, cols), Math.max(1, rows)];
  if (!(along > 0)) return null;
  const size = along / nAlong;
  const acrossSize = across > 0 ? (across / (1.5 * nAcross + 0.5)) * SQRT3 : size;
  const mismatch = Math.abs(acrossSize - size) / size;
  const grid = { type: flat ? 'hex-flat' : 'hex-pointy', size, offsetX: x, offsetY: y };
  return { size, ...normalizeOffset(grid), mismatch };
}

/** Hex size that fits `n` hexes across a map `width` px wide. */
export function fitHexes(width, n, type) {
  const k = Math.max(1, Math.round(n) || 1);
  // Pointy rows: n hexes = n * s (+ s/2 for the staggered row). Flat columns: s * sqrt3/2 apart.
  const size = type === 'hex-flat' ? width / ((k * 1.5 + 0.5) / SQRT3) : width / (k + 0.5);
  return { size: Math.round(size * 100) / 100, squares: k };
}

/**
 * Change the cell size keeping the cell under (px, py) in place: returns the
 * new { size, offsetX, offsetY } (normalised).
 */
export function resizeAround(grid, size, px, py) {
  if (!isHex(grid)) {
    const s = sizeOf(grid);
    const ox = Number(grid?.offsetX) || 0;
    const oy = Number(grid?.offsetY) || 0;
    const ax = ox + Math.round((px - ox) / s) * s;
    const ay = oy + Math.round((py - oy) / s) * s;
    return { size, ...normalizeOffset({ ...grid, size, offsetX: ax, offsetY: ay }) };
  }
  const h = pixelToHex(grid, px, py);
  const c = hexToPixel(grid, h.q, h.r);
  const moved = hexToPixel({ ...grid, size }, h.q, h.r);
  const next = { ...grid, size, offsetX: (Number(grid.offsetX) || 0) + c.x - moved.x, offsetY: (Number(grid.offsetY) || 0) + c.y - moved.y };
  return { size, ...normalizeOffset(next) };
}
