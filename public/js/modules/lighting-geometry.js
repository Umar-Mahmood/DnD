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

/**
 * A visibility result { pts, bbox } contains (x, y)? (bbox first: cheap.)
 * Results of computeVisibility carry their origin and vertex angles (a star
 * polygon around the viewer), so the test is a binary search for the fan
 * triangle (viewer, p_k, p_k+1) holding the point: O(log n) instead of O(n).
 * Points within a hair of an edge fall back to the even-odd test, so answers
 * match pointInPolygon exactly.
 */
export function polyContains(poly, x, y) {
  const b = poly.bbox;
  if (!poly.pts.length || x < b.minX || x > b.maxX || y < b.minY || y > b.maxY) return false;
  if (poly.ang && poly.ang.length >= 3) {
    const r = fanSide(poly, x, y);
    if (r !== 0) return r > 0;
  }
  return pointInPolygon(poly.pts, x, y);
}

/** +1 inside, -1 outside, 0 = too close to call (fan test, see polyContains). */
function fanSide(poly, x, y) {
  const { ang, pts, ox, oy } = poly;
  const dx = x - ox;
  const dy = y - oy;
  if (Math.abs(dx) < 1e-9 && Math.abs(dy) < 1e-9) return 0;
  const n = ang.length;
  let a = Math.atan2(dy, dx);
  if (a < ang[0]) a += 2 * Math.PI;
  // Largest k with ang[k] <= a (a >= ang[0] here).
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ang[mid] <= a) lo = mid;
    else hi = mid - 1;
  }
  const k = lo;
  const k2 = k + 1 < n ? k + 1 : 0;
  // The wedge must be narrower than a half turn for the side test to hold.
  const span = (k2 ? ang[k2] : ang[0] + 2 * Math.PI) - ang[k];
  if (!(span > 0 && span < Math.PI - 1e-6)) return 0;
  const px = pts[2 * k];
  const py = pts[2 * k + 1];
  const ex = pts[2 * k2] - px;
  const ey = pts[2 * k2 + 1] - py;
  const len = Math.hypot(ex, ey);
  if (len < 1e-9) return 0;
  const cp = (ex * (y - py) - ey * (x - px)) / len; // signed distance of the point to the edge line
  const co = (ex * (oy - py) - ey * (ox - px)) / len; // ... and of the viewer
  if (Math.abs(cp) < 1e-6 || Math.abs(co) < 1e-6) return 0;
  return cp > 0 === co > 0 ? 1 : -1;
}

/**
 * Could wall segment `w` change visibility result `poly` (if added, removed,
 * moved, or a door opened/closed)? Conservative (false positives only cost a
 * recompute): true when the wall was hit by one of the polygon's rays or
 * touches a region that bounds what the viewer may see. Between two rays that
 * hit the same wall the polygon edge is exact (grown by 2 px); any other wedge
 * (a range arc, two different or crossing walls) is grown to the vision range,
 * or to the world rect for unlimited vision. A wall outside that region cannot
 * change the polygon: every ray already stops before it.
 */
export function wallAffects(poly, w) {
  if (poly.seen?.has(w.id)) return true;
  if (!poly.pts.length) return false;
  const g = grown(poly);
  const b = g.bbox;
  if (Math.max(w.x1, w.x2) < b.minX || Math.min(w.x1, w.x2) > b.maxX || Math.max(w.y1, w.y2) < b.minY || Math.min(w.y1, w.y2) > b.maxY) return false;
  const big = g.pts;
  if (pointInPolygon(big, w.x1, w.y1) || pointInPolygon(big, w.x2, w.y2)) return true;
  const n = big.length;
  for (let i = 0, j = n - 2; i < n; j = i, i += 2) {
    if (segmentsIntersect(big[j], big[j + 1], big[i], big[i + 1], w)) return true;
  }
  return false;
}

const PAD = 2;
function grown(poly) {
  if (poly._grown) return poly._grown;
  const { pts, ox, oy, ang, hits } = poly;
  const n = pts.length / 2;
  const out = [];
  const far = Number.isFinite(poly.r) ? poly.r : (poly.reach ?? 1e6);
  for (let k = 0; k < n; k++) {
    const k2 = (k + 1) % n;
    const gap = ang ? (k2 ? ang[k2] : ang[0] + 2 * Math.PI) - ang[k] : Math.PI;
    const exact = hits && hits[k] !== null && hits[k] === hits[k2];
    const rectEdge = hits && !Number.isFinite(poly.r) && hits[k] === null && hits[k2] === null; // both on the world rect
    for (const v of [k, k2]) {
      const dx = pts[2 * v] - ox;
      const dy = pts[2 * v + 1] - oy;
      const d = Math.hypot(dx, dy);
      const a = d > 1e-9 ? null : ang?.[v] ?? 0;
      const ux = a === null ? dx / d : Math.cos(a);
      const uy = a === null ? dy / d : Math.sin(a);
      const R = exact || rectEdge ? d + PAD : (gap < Math.PI / 2 ? far / Math.cos(gap / 2) : far * 2) + PAD;
      out.push(ox + ux * R, oy + uy * R);
    }
  }
  const g = { pts: out, bbox: polygonBBox(out) };
  Object.defineProperty(poly, '_grown', { value: g, writable: true, configurable: true, enumerable: false });
  return g;
}

function segmentsIntersect(ax, ay, bx, by, w) {
  // Touching counts (conservative).
  const o = (px, py, qx, qy, rx, ry) => (qx - px) * (ry - py) - (qy - py) * (rx - px);
  const d1 = o(w.x1, w.y1, w.x2, w.y2, ax, ay);
  const d2 = o(w.x1, w.y1, w.x2, w.y2, bx, by);
  const d3 = o(ax, ay, bx, by, w.x1, w.y1);
  const d4 = o(ax, ay, bx, by, w.x2, w.y2);
  return ((d1 >= 0 && d2 <= 0) || (d1 <= 0 && d2 >= 0)) && ((d3 >= 0 && d4 <= 0) || (d3 <= 0 && d4 >= 0));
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
  if (!list.length) return { list, points: new Float64Array(0), cell: 1, cells: new Map(), minX: 0, minY: 0, maxX: 0, maxY: 0, cols: 0 };
  // Unique wall endpoints (ray targets of computeVisibility), in first-seen order.
  const seenPts = new Set();
  const points = [];
  for (const { w } of list) {
    for (const [px, py] of [[w.x1, w.y1], [w.x2, w.y2]]) {
      const key = `${px},${py}`;
      if (seenPts.has(key)) continue;
      seenPts.add(key);
      points.push(px, py);
    }
  }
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
  return { list, points: Float64Array.from(points), cell, cells, minX, minY, maxX, maxY, cols };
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
  for (let axis = 0; axis < 2; axis++) {
    const o = axis ? oy : ox;
    const d = axis ? dy : dx;
    const lo = axis ? index.minY : index.minX;
    const hi = axis ? index.maxY : index.maxX;
    if (Math.abs(d) < 1e-15) {
      if (o < lo - 1e-6 || o > hi + 1e-6) return { t: best, wall: null };
    } else {
      let a = (lo - 1e-6 - o) / d;
      let b = (hi + 1e-6 - o) / d;
      if (a > b) {
        const tmp = a;
        a = b;
        b = tmp;
      }
      if (a > t0) t0 = a;
      if (b < t1) t1 = b;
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
  const P = index.points ?? buildWallIndex(index.list.map((e) => e.w)).points;
  const angles = new Float64Array(UNIFORM_RAYS + 4 + (P.length / 2) * 3);
  let na = 0;
  for (let k = 0; k < UNIFORM_RAYS; k++) angles[na++] = -Math.PI + (2 * Math.PI * k) / UNIFORM_RAYS;
  if (!finite) for (const [cx, cy] of [[rect.x, rect.y], [rect.x + rect.w, rect.y], [rect.x, rect.y + rect.h], [rect.x + rect.w, rect.y + rect.h]]) angles[na++] = Math.atan2(cy - y, cx - x);
  const reach2 = finite ? (radius + 1) * (radius + 1) : Infinity;
  for (let k = 0; k < P.length; k += 2) {
    const ex = P[k] - x;
    const ey = P[k + 1] - y;
    const d2 = ex * ex + ey * ey;
    if (d2 > reach2 || d2 < 1e-18) continue;
    const a = Math.atan2(ey, ex);
    angles[na++] = a - ANGLE_EPS;
    angles[na++] = a;
    angles[na++] = a + ANGLE_EPS;
  }
  const sorted = angles.subarray(0, na).sort();

  const pts = [];
  const ang = [];
  const hits = [];
  let last = NaN;
  for (const a of sorted) {
    if (a - last < 1e-9) continue;
    last = a;
    const dx = Math.cos(a);
    const dy = Math.sin(a);
    const maxT = finite ? radius : rayToRect(x, y, dx, dy, rect);
    const hit = castRay(index, x, y, dx, dy, maxT, blocks);
    if (hit.wall) seen.add(hit.wall.id);
    pts.push(x + dx * hit.t, y + dy * hit.t);
    ang.push(a);
    hits.push(hit.wall ? hit.wall.id : null);
  }
  // ox/oy/ang/hits/r/reach let polyContains and wallAffects use the star shape around the viewer.
  const far = finite ? radius : Math.max(...[[rect.x, rect.y], [rect.x + rect.w, rect.y], [rect.x, rect.y + rect.h], [rect.x + rect.w, rect.y + rect.h]].map(([cx, cy]) => Math.hypot(cx - x, cy - y)));
  return { pts, bbox: polygonBBox(pts), seen, ox: x, oy: y, r: radius, reach: far, ang, hits };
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
  const rowByte = (j - tj * TILE) * (TILE >> 3);
  for (let i = i0; i <= i1; ) {
    const ti = Math.floor(i / TILE);
    const base = ti * TILE;
    const end = Math.min(i1, base + TILE - 1);
    const key = `${ti},${tj}`;
    let t = ex.tiles.get(key);
    if (!t) {
      if (ex.tiles.size >= maxTiles) {
        i = end + 1;
        continue;
      }
      ex.tiles.set(key, (t = new Uint8Array(TILE_BYTES)));
    }
    // Whole bytes at a time: bits li0..li1 of this tile row.
    const li0 = i - base;
    const li1 = end - base;
    let changed = false;
    for (let b = li0 >> 3; b <= li1 >> 3; b++) {
      const lo = Math.max(li0, b << 3) & 7;
      const hi = Math.min(li1, (b << 3) + 7) & 7;
      const mask = ((0xff << lo) & (0xff >> (7 - hi))) & 0xff;
      const cur = t[rowByte + b];
      if ((cur & mask) !== mask) {
        t[rowByte + b] = cur | mask;
        changed = true;
      }
    }
    if (changed) touched?.add(key);
    i = end + 1;
  }
  return touched;
}

/**
 * Cells whose centre is inside the polygon, as row spans: a flat Int32Array
 * [j, i0, i1, j, i0, i1, ...], clipped to `clip` ({ x, y, w, h }, optional).
 * Scanline with per-row edge buckets, so a big polygon costs O(edges + rows)
 * rather than O(edges x rows). Compute once per polygon, apply to any number
 * of explored memories with applySpans.
 */
export function polygonSpans(pts, cell, clip = null) {
  if (pts.length < 6) return new Int32Array(0);
  const c = cell;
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
    if (minX > maxX || minY > maxY) return new Int32Array(0);
  }
  const j0 = Math.ceil(minY / c - 0.5);
  const j1 = Math.floor(maxY / c - 0.5);
  const iLo = Math.ceil(minX / c - 0.5);
  const iHi = Math.floor(maxX / c - 0.5);
  if (j1 < j0) return new Int32Array(0);
  const rows = j1 - j0 + 1;
  const n = pts.length;
  // Pass 1: count crossings per row; pass 2: fill. A crossing is the exact test
  // of the classic even-odd scan (ya > yc) !== (yp > yc); the row range of an
  // edge is widened by one and re-checked so float rounding cannot drop one.
  const count = new Int32Array(rows + 1);
  const rangeOf = (ya, yp) => {
    const lo = Math.max(j0, Math.ceil(Math.min(ya, yp) / c - 0.5) - 1);
    const hi = Math.min(j1, Math.floor(Math.max(ya, yp) / c - 0.5) + 1);
    return [lo, hi];
  };
  for (let a = 0, p = n - 2; a < n; p = a, a += 2) {
    const ya = pts[a + 1];
    const yp = pts[p + 1];
    if (ya === yp) continue;
    const [lo, hi] = rangeOf(ya, yp);
    for (let j = lo; j <= hi; j++) {
      const yc = (j + 0.5) * c;
      if (ya > yc !== yp > yc) count[j - j0 + 1]++;
    }
  }
  for (let r = 0; r < rows; r++) count[r + 1] += count[r];
  const xs = new Float64Array(count[rows]);
  const fill = count.slice(0, rows);
  for (let a = 0, p = n - 2; a < n; p = a, a += 2) {
    const ya = pts[a + 1];
    const yp = pts[p + 1];
    if (ya === yp) continue;
    const [lo, hi] = rangeOf(ya, yp);
    for (let j = lo; j <= hi; j++) {
      const yc = (j + 0.5) * c;
      if (ya > yc !== yp > yc) xs[fill[j - j0]++] = pts[a] + ((yc - ya) * (pts[p] - pts[a])) / (yp - ya);
    }
  }
  const out = [];
  for (let r = 0; r < rows; r++) {
    const s0 = count[r];
    const s1 = count[r + 1];
    if (s1 - s0 < 2) continue;
    const row = xs.subarray(s0, s1).sort();
    const j = j0 + r;
    for (let k = 0; k + 1 < row.length; k += 2) {
      const i0 = Math.max(iLo, Math.ceil(row[k] / c - 0.5));
      const i1 = Math.min(iHi, Math.floor(row[k + 1] / c - 0.5));
      if (i0 <= i1) out.push(j, i0, i1);
    }
  }
  return Int32Array.from(out);
}

/** Mark the spans of polygonSpans in an explored memory. Returns touched tile keys. */
export function applySpans(ex, spans, maxTiles = Infinity) {
  const touched = new Set();
  for (let k = 0; k < spans.length; k += 3) markSpan(ex, spans[k], spans[k + 1], spans[k + 2], touched, maxTiles);
  return touched;
}

/**
 * Mark every cell whose centre is inside the polygon, clipped to `clip`
 * ({ x, y, w, h } world rect, optional). Returns touched tile keys.
 */
export function explorePolygon(ex, pts, clip = null, maxTiles = Infinity) {
  return applySpans(ex, polygonSpans(pts, ex.cell, clip), maxTiles);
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
