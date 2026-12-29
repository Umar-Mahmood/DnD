// Pure geometry for token vision, walls and doors (F-045 / F-060).
// Shared by the server (authority: token filtering, movement blocking,
// explored memory), the client (smooth rendering) and the tests.
// No DOM, no Node APIs (atob/btoa exist in both).
//
// Wall = { id, x1, y1, x2, y2, t, s? }
//   t: 'wall'     blocks sight and movement
//      'door'     s: 'open' | 'closed' | 'locked'; blocks both unless open
//      'secret'   a door players see as a plain wall
//      'window'   blocks movement, not sight
//      'oneway'   blocks movement; blocks sight only for viewers on its left
//                 side (cross(b - a, viewer - a) > 0 in screen coordinates,
//                 i.e. the side a "drawn left to right" wall's top faces)
//      'illusion' blocks sight, not movement (curtains, illusory walls)

export const WALL_TYPES = ['wall', 'door', 'secret', 'window', 'oneway', 'illusion'];
export const DOOR_TYPES = new Set(['door', 'secret']);
export const DOOR_STATES = ['closed', 'open', 'locked'];

const EPS = 1e-9;
const ANGLE_EPS = 1e-4;
const UNIFORM_RAYS = 96;

export const isDoor = (w) => DOOR_TYPES.has(w.t);
export const isOpen = (w) => isDoor(w) && w.s === 'open';

/** Does `w` block the line of sight of a viewer at (sx, sy)? */
export function blocksSight(w, sx, sy) {
  switch (w.t) {
    case 'window':
      return false;
    case 'door':
    case 'secret':
      return w.s !== 'open';
    case 'oneway':
      return (w.x2 - w.x1) * (sy - w.y1) - (w.y2 - w.y1) * (sx - w.x1) > 0;
    default:
      return true; // wall, illusion, unknown types fail closed
  }
}

/** Does `w` stop a token from moving through it? */
export function blocksMove(w) {
  if (w.t === 'illusion') return false;
  if (isDoor(w)) return w.s !== 'open';
  return true;
}

// ------------------------------------------------------------ basic shapes
export function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  let t = len2 ? ((px - x1) * dx + (py - y1) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

/** Closest point on a segment (and its parameter t in [0, 1]). */
export function projectOnSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  const t = len2 ? Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len2)) : 0;
  return { x: x1 + t * dx, y: y1 + t * dy, t };
}

/**
 * Does the movement segment (x0,y0)->(x1,y1) cross segment w? Touching the
 * wall (including its endpoints) counts; starting exactly on it does not, so a
 * token is never stuck.
 */
export function crossesSegment(x0, y0, x1, y1, w) {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const ex = w.x2 - w.x1;
  const ey = w.y2 - w.y1;
  const denom = dx * ey - dy * ex;
  if (Math.abs(denom) < EPS) return false; // parallel (collinear sliding along a wall is allowed)
  const qx = w.x1 - x0;
  const qy = w.y1 - y0;
  const t = (qx * ey - qy * ex) / denom;
  const u = (qx * dy - qy * dx) / denom;
  return t > 1e-7 && t <= 1 + 1e-9 && u >= -1e-9 && u <= 1 + 1e-9;
}

/** First movement-blocking wall crossed on the way from (x0,y0) to (x1,y1), or null. */
export function moveBlocked(x0, y0, x1, y1, walls) {
  if (x0 === x1 && y0 === y1) return null;
  const minX = Math.min(x0, x1);
  const maxX = Math.max(x0, x1);
  const minY = Math.min(y0, y1);
  const maxY = Math.max(y0, y1);
  for (const w of walls) {
    if (!blocksMove(w)) continue;
    if (Math.max(w.x1, w.x2) < minX || Math.min(w.x1, w.x2) > maxX || Math.max(w.y1, w.y2) < minY || Math.min(w.y1, w.y2) > maxY) continue;
    if (crossesSegment(x0, y0, x1, y1, w)) return w;
  }
  return null;
}

/** Even-odd point in polygon; `pts` is a flat [x0, y0, x1, y1, ...] array. */
export function pointInPolygon(pts, x, y) {
  let inside = false;
  const n = pts.length;
  for (let i = 0, j = n - 2; i < n; j = i, i += 2) {
    const xi = pts[i];
    const yi = pts[i + 1];
    const xj = pts[j];
    const yj = pts[j + 1];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function polygonBBox(pts) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < pts.length; i += 2) {
    if (pts[i] < minX) minX = pts[i];
    if (pts[i] > maxX) maxX = pts[i];
    if (pts[i + 1] < minY) minY = pts[i + 1];
    if (pts[i + 1] > maxY) maxY = pts[i + 1];
  }
  return { minX, minY, maxX, maxY };
}

/** A visibility result { pts, bbox } contains (x, y)? (bbox first: cheap) */
export function polyContains(poly, x, y) {
  const b = poly.bbox;
  if (!poly.pts.length || x < b.minX || x > b.maxX || y < b.minY || y > b.maxY) return false;
  return pointInPolygon(poly.pts, x, y);
}

// ------------------------------------------------------------ spatial grid
/**
 * Uniform grid over the walls' bounding box so a ray only tests the walls in
 * the cells it passes through. Build once per wall set (the walls' door state
 * may change later: tests read it live).
 */
export function buildWallIndex(walls, cellSize = 0) {
  // Entries wrap the walls so ray bookkeeping never touches (persisted) wall objects.
  const list = walls.filter((w) => w.t !== 'window').map((w) => ({ w, ray: 0 })); // windows never block sight
  if (!list.length) return { list, cell: 1, cells: new Map(), minX: 0, minY: 0, maxX: 0, maxY: 0, cols: 0 };
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const { w } of list) {
    minX = Math.min(minX, w.x1, w.x2);
    minY = Math.min(minY, w.y1, w.y2);
    maxX = Math.max(maxX, w.x1, w.x2);
    maxY = Math.max(maxY, w.y1, w.y2);
  }
  const span = Math.max(maxX - minX, maxY - minY, 1);
  // ~sqrt(n) cells per side, at least 32 px.
  const cell = cellSize || Math.max(32, span / Math.max(4, Math.ceil(Math.sqrt(list.length) * 1.5)));
  const cols = Math.floor((maxX - minX) / cell) + 1;
  const cells = new Map();
  for (const e of list) {
    const w = e.w;
    // Walk the cells the segment passes through (DDA), so long walls do not fill their whole bbox.
    forEachCellOnSegment(w.x1 - minX, w.y1 - minY, w.x2 - minX, w.y2 - minY, cell, (i, j) => {
      const key = j * cols + i;
      let bucket = cells.get(key);
      if (!bucket) cells.set(key, (bucket = []));
      bucket.push(e);
    });
  }
  return { list, cell, cells, minX, minY, maxX, maxY, cols };
}

function forEachCellOnSegment(x0, y0, x1, y1, cell, fn) {
  let i = Math.floor(x0 / cell);
  let j = Math.floor(y0 / cell);
  const iEnd = Math.floor(x1 / cell);
  const jEnd = Math.floor(y1 / cell);
  const dx = x1 - x0;
  const dy = y1 - y0;
  const stepI = dx > 0 ? 1 : -1;
  const stepJ = dy > 0 ? 1 : -1;
  const tDeltaX = dx ? Math.abs(cell / dx) : Infinity;
  const tDeltaY = dy ? Math.abs(cell / dy) : Infinity;
  let tMaxX = dx ? ((dx > 0 ? (i + 1) * cell : i * cell) - x0) / dx : Infinity;
  let tMaxY = dy ? ((dy > 0 ? (j + 1) * cell : j * cell) - y0) / dy : Infinity;
  fn(i, j);
  let guard = 0;
  while ((i !== iEnd || j !== jEnd) && guard++ < 100000) {
    // Add both neighbours when the segment passes exactly through a corner.
    if (Math.abs(tMaxX - tMaxY) < 1e-12) {
      fn(i + stepI, j);
      fn(i, j + stepJ);
      i += stepI;
      j += stepJ;
      tMaxX += tDeltaX;
      tMaxY += tDeltaY;
    } else if (tMaxX < tMaxY) {
      i += stepI;
      tMaxX += tDeltaX;
    } else {
      j += stepJ;
      tMaxY += tDeltaY;
    }
    if (tMaxX > 1 + tDeltaX && tMaxY > 1 + tDeltaY) break;
    fn(i, j);
  }
}

/** Distance along the unit ray (ox,oy)+(dx,dy)t to segment w, or Infinity. */
function rayHit(ox, oy, dx, dy, w) {
  const ex = w.x2 - w.x1;
  const ey = w.y2 - w.y1;
  const denom = dx * ey - dy * ex;
  if (Math.abs(denom) < 1e-12) return Infinity;
  const qx = w.x1 - ox;
  const qy = w.y1 - oy;
  const t = (qx * ey - qy * ex) / denom;
  if (t <= EPS) return Infinity;
  const u = (qx * dy - qy * dx) / denom;
  if (u < -EPS || u > 1 + EPS) return Infinity;
  return t;
}

let stamp = 0;
/** Nearest blocking wall along a ray, up to `maxT`. Returns { t, wall }. */
function castRay(index, ox, oy, dx, dy, maxT, blocks) {
  let best = maxT;
  let bestWall = null;
  if (!index.list.length) return { t: best, wall: null };
  const s = ++stamp;
  // Clip the ray to the walls' bbox (slab test): no hits outside it.
  let t0 = 0;
  let t1 = maxT;
  for (const [o, d, lo, hi] of [
    [ox, dx, index.minX, index.maxX],
    [oy, dy, index.minY, index.maxY],
  ]) {
    if (Math.abs(d) < 1e-15) {
      if (o < lo - 1e-6 || o > hi + 1e-6) return { t: best, wall: null };
    } else {
      let a = (lo - 1e-6 - o) / d;
      let b = (hi + 1e-6 - o) / d;
      if (a > b) [a, b] = [b, a];
      t0 = Math.max(t0, a);
      t1 = Math.min(t1, b);
    }
  }
  if (t0 > t1) return { t: best, wall: null };

  const { cell, cells, cols, minX, minY } = index;
  const sx = ox + dx * t0 - minX;
  const sy = oy + dy * t0 - minY;
  let i = Math.floor(sx / cell);
  let j = Math.floor(sy / cell);
  const stepI = dx > 0 ? 1 : -1;
  const stepJ = dy > 0 ? 1 : -1;
  const tDeltaX = dx ? Math.abs(cell / dx) : Infinity;
  const tDeltaY = dy ? Math.abs(cell / dy) : Infinity;
  let tMaxX = dx ? t0 + ((dx > 0 ? (i + 1) * cell : i * cell) - sx) / dx : Infinity;
  let tMaxY = dy ? t0 + ((dy > 0 ? (j + 1) * cell : j * cell) - sy) / dy : Infinity;
  const rows = Math.floor((index.maxY - minY) / cell) + 1;
  let guard = 0;
  while (guard++ < 1e6) {
    if (i >= -1 && i <= cols && j >= -1 && j <= rows) {
      const bucket = i >= 0 && i < cols ? cells.get(j * cols + i) : undefined;
      if (bucket) {
        for (const e of bucket) {
          if (e.ray === s) continue;
          e.ray = s;
          const w = e.w;
          if (!blocks(w)) continue;
          const t = rayHit(ox, oy, dx, dy, w);
          if (t < best) {
            best = t;
            bestWall = w;
          }
        }
      }
    }
    const next = Math.min(tMaxX, tMaxY);
    if (next > best || next > t1) break; // anything further away cannot be nearer
    if (tMaxX < tMaxY) {
      i += stepI;
      tMaxX += tDeltaX;
    } else {
      j += stepJ;
      tMaxY += tDeltaY;
    }
  }
  return { t: best, wall: bestWall };
}

/** Distance from (ox, oy) along unit (dx, dy) to the edge of rect (inside it). */
function rayToRect(ox, oy, dx, dy, rect) {
  let t = Infinity;
  if (dx > 1e-15) t = Math.min(t, (rect.x + rect.w - ox) / dx);
  else if (dx < -1e-15) t = Math.min(t, (rect.x - ox) / dx);
  if (dy > 1e-15) t = Math.min(t, (rect.y + rect.h - oy) / dy);
  else if (dy < -1e-15) t = Math.min(t, (rect.y - oy) / dy);
  return Math.max(0, t);
}

/**
 * Visibility polygon of a viewer at (x, y).
 *   radius   vision range in px (Infinity = unlimited, bounded by `bounds`)
 *   index    buildWallIndex(walls)
 *   bounds   { x, y, w, h } world rect for unlimited vision (default: viewer ± 20000)
 * Returns { pts: flat polygon, bbox, seen: Set(wall ids hit by a ray) }.
 */
export function computeVisibility(x, y, radius, index, { bounds = null } = {}) {
  const seen = new Set();
  if (!(radius > 0)) return { pts: [], bbox: polygonBBox([]), seen };
  const finite = Number.isFinite(radius);
  let rect = bounds;
  if (!finite) {
    const pad = 20000;
    rect = bounds
      ? { x: Math.min(bounds.x, x) - 1, y: Math.min(bounds.y, y) - 1, w: 0, h: 0 }
      : { x: x - pad, y: y - pad, w: pad * 2, h: pad * 2 };
    if (bounds) {
      rect.w = Math.max(bounds.x + bounds.w, x) + 1 - rect.x;
      rect.h = Math.max(bounds.y + bounds.h, y) + 1 - rect.y;
    }
  }
  const blocks = (w) => blocksSight(w, x, y);

  // Candidate ray angles: wall endpoints in range (±ε to look past corners) + uniform rays.
  const angles = [];
  for (let k = 0; k < UNIFORM_RAYS; k++) angles.push(-Math.PI + (2 * Math.PI * k) / UNIFORM_RAYS);
  if (!finite) for (const [cx, cy] of [[rect.x, rect.y], [rect.x + rect.w, rect.y], [rect.x, rect.y + rect.h], [rect.x + rect.w, rect.y + rect.h]]) angles.push(Math.atan2(cy - y, cx - x));
  const done = new Set();
  const reach = finite ? radius + 1 : Infinity;
  for (const { w } of index.list) {
    for (const [px, py] of [[w.x1, w.y1], [w.x2, w.y2]]) {
      const key = `${px},${py}`;
      if (done.has(key)) continue;
      done.add(key);
      const d = Math.hypot(px - x, py - y);
      if (d > reach || d < 1e-9) continue;
      const a = Math.atan2(py - y, px - x);
      angles.push(a - ANGLE_EPS, a, a + ANGLE_EPS);
    }
  }
  angles.sort((a, b) => a - b);

  const pts = [];
  let last = NaN;
  for (const a of angles) {
    if (a - last < 1e-9) continue;
    last = a;
    const dx = Math.cos(a);
    const dy = Math.sin(a);
    const maxT = finite ? radius : rayToRect(x, y, dx, dy, rect);
    const hit = castRay(index, x, y, dx, dy, maxT, blocks);
    if (hit.wall) seen.add(hit.wall.id);
    pts.push(x + dx * hit.t, y + dy * hit.t);
  }
  return { pts, bbox: polygonBBox(pts), seen };
}

/**
 * Non-blocking walls (open doors, windows) that are inside a visibility
 * polygon, so viewers learn about them (door icons) too.
 */
export function wallsInside(poly, walls) {
  const out = [];
  for (const w of walls) {
    for (const f of [0.5, 0.15, 0.85, 0.02, 0.98]) {
      if (polyContains(poly, w.x1 + (w.x2 - w.x1) * f, w.y1 + (w.y2 - w.y1) * f)) {
        out.push(w);
        break;
      }
    }
  }
  return out;
}

// ------------------------------------------------------ explored memory
// Sparse bitmap of `cell`-px cells, in TILE x TILE tiles: { cell, tiles: Map(key -> Uint8Array) }.
export const TILE = 64;
const TILE_BYTES = (TILE * TILE) / 8;

export function newExplored(cell) {
  return { cell, tiles: new Map() };
}

function tileOf(ex, ti, tj, create) {
  const key = `${ti},${tj}`;
  let t = ex.tiles.get(key);
  if (!t && create) ex.tiles.set(key, (t = new Uint8Array(TILE_BYTES)));
  return t;
}

export function isExplored(ex, i, j) {
  const t = tileOf(ex, Math.floor(i / TILE), Math.floor(j / TILE), false);
  if (!t) return false;
  const li = i - Math.floor(i / TILE) * TILE;
  const lj = j - Math.floor(j / TILE) * TILE;
  const bit = lj * TILE + li;
  return (t[bit >> 3] & (1 << (bit & 7))) !== 0;
}

/** Mark cells i0..i1 of row j. Returns the set of touched tile keys (or adds to `touched`). */
export function markSpan(ex, j, i0, i1, touched, maxTiles = Infinity) {
  const tj = Math.floor(j / TILE);
  const lj = j - tj * TILE;
  for (let i = i0; i <= i1; ) {
    const ti = Math.floor(i / TILE);
    const end = Math.min(i1, ti * TILE + TILE - 1);
    const key = `${ti},${tj}`;
    if (!ex.tiles.has(key) && ex.tiles.size >= maxTiles) {
      i = end + 1;
      continue;
    }
    const t = tileOf(ex, ti, tj, true);
    let changed = false;
    for (let k = i; k <= end; k++) {
      const bit = lj * TILE + (k - ti * TILE);
      const m = 1 << (bit & 7);
      if (!(t[bit >> 3] & m)) {
        t[bit >> 3] |= m;
        changed = true;
      }
    }
    if (changed) touched?.add(key);
    i = end + 1;
  }
  return touched;
}

/**
 * Mark every cell whose centre is inside the polygon, clipped to `clip`
 * ({ x, y, w, h } world rect, optional). Returns touched tile keys.
 */
export function explorePolygon(ex, pts, clip = null, maxTiles = Infinity) {
  const touched = new Set();
  if (pts.length < 6) return touched;
  const c = ex.cell;
  const b = polygonBBox(pts);
  let minX = b.minX;
  let maxX = b.maxX;
  let minY = b.minY;
  let maxY = b.maxY;
  if (clip) {
    minX = Math.max(minX, clip.x);
    minY = Math.max(minY, clip.y);
    maxX = Math.min(maxX, clip.x + clip.w);
    maxY = Math.min(maxY, clip.y + clip.h);
    if (minX > maxX || minY > maxY) return touched;
  }
  const j0 = Math.ceil(minY / c - 0.5);
  const j1 = Math.floor(maxY / c - 0.5);
  const iLo = Math.ceil(minX / c - 0.5);
  const iHi = Math.floor(maxX / c - 0.5);
  const n = pts.length;
  const xs = [];
  for (let j = j0; j <= j1; j++) {
    const yc = (j + 0.5) * c;
    xs.length = 0;
    for (let a = 0, p = n - 2; a < n; p = a, a += 2) {
      const ya = pts[a + 1];
      const yp = pts[p + 1];
      if (ya > yc !== yp > yc) xs.push(pts[a] + ((yc - ya) * (pts[p] - pts[a])) / (yp - ya));
    }
    xs.sort((u, v) => u - v);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const i0 = Math.max(iLo, Math.ceil(xs[k] / c - 0.5));
      const i1 = Math.min(iHi, Math.floor(xs[k + 1] / c - 0.5));
      if (i0 <= i1) markSpan(ex, j, i0, i1, touched, maxTiles);
    }
  }
  return touched;
}

const toB64 = (bytes) => {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
};
const fromB64 = (str) => {
  const s = atob(str);
  const out = new Uint8Array(TILE_BYTES);
  for (let i = 0; i < Math.min(s.length, TILE_BYTES); i++) out[i] = s.charCodeAt(i);
  return out;
};

export function encodeExplored(ex) {
  const tiles = {};
  for (const [k, t] of ex.tiles) tiles[k] = toB64(t);
  return { cell: ex.cell, tiles };
}

export function decodeExplored(data) {
  const ex = newExplored(Number(data?.cell) > 0 ? Number(data.cell) : 24);
  for (const [k, v] of Object.entries(data?.tiles ?? {})) {
    if (/^-?\d+,-?\d+$/.test(k) && typeof v === 'string') ex.tiles.set(k, fromB64(v));
  }
  return ex;
}

// ------------------------------------------------------------- editing
/** Snap a point to the nearest grid corner. */
export function snapToCorner(x, y, grid) {
  const s = grid?.size || 70;
  const ox = grid?.offsetX || 0;
  const oy = grid?.offsetY || 0;
  return { x: Math.round((x - ox) / s) * s + ox, y: Math.round((y - oy) / s) * s + oy };
}

/** Feet to pixels for a map's grid and scale. */
export const feetToPx = (feet, gridSize, feetPerSquare) => (feet * gridSize) / (feetPerSquare || 5);

// SRD 5.1 species with darkvision (60 ft). Used when a token's darkvision is "auto".
export const SPECIES_DARKVISION = {
  dwarf: 60, 'hill dwarf': 60, 'mountain dwarf': 60,
  elf: 60, 'high elf': 60, 'wood elf': 60, 'dark elf': 120, drow: 120,
  gnome: 60, 'rock gnome': 60, 'forest gnome': 60,
  'half-elf': 60, 'half elf': 60, 'half-orc': 60, 'half orc': 60, tiefling: 60,
};

export function darkvisionOfSpecies(species) {
  const s = String(species ?? '').trim().toLowerCase();
  if (!s) return 0;
  if (s in SPECIES_DARKVISION) return SPECIES_DARKVISION[s];
  for (const [name, ft] of Object.entries(SPECIES_DARKVISION)) if (s.includes(name)) return ft;
  return 0;
}
