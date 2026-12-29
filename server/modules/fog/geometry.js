// Fog geometry shared by the fog module and its tests.
//
// Fog is an ordered list of operations painted over a fully fogged map:
//   { t: 'rect',  m, x, y, w, h }
//   { t: 'poly',  m, pts: [x0, y0, x1, y1, ...] }      (3+ points)
//   { t: 'brush', m, r, pts: [x0, y0, ...] }            (1+ points, stroke radius r)
//   { t: 'all',   m }                                    (the whole plane)
// m = 'r' (reveal) or 'h' (hide). Later operations win, so a point is revealed
// when the last operation that covers it is a reveal.

const bboxCache = new WeakMap();

function bbox(op) {
  let b = bboxCache.get(op);
  if (b) return b;
  if (op.t === 'rect') b = { x0: op.x, y0: op.y, x1: op.x + op.w, y1: op.y + op.h };
  else {
    const pad = op.t === 'brush' ? op.r : 0;
    b = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
    for (let i = 0; i < op.pts.length; i += 2) {
      b.x0 = Math.min(b.x0, op.pts[i] - pad);
      b.x1 = Math.max(b.x1, op.pts[i] + pad);
      b.y0 = Math.min(b.y0, op.pts[i + 1] - pad);
      b.y1 = Math.max(b.y1, op.pts[i + 1] + pad);
    }
  }
  bboxCache.set(op, b);
  return b;
}

function inPolygon(pts, x, y) {
  let inside = false;
  const n = pts.length / 2;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = pts[i * 2], yi = pts[i * 2 + 1];
    const xj = pts[j * 2], yj = pts[j * 2 + 1];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function distSqToSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const len = dx * dx + dy * dy;
  let t = len ? ((px - ax) * dx + (py - ay) * dy) / len : 0;
  t = Math.max(0, Math.min(1, t));
  const cx = ax + t * dx - px;
  const cy = ay + t * dy - py;
  return cx * cx + cy * cy;
}

function inBrush(op, x, y) {
  const r2 = op.r * op.r;
  const p = op.pts;
  if (p.length === 2) return (p[0] - x) ** 2 + (p[1] - y) ** 2 <= r2;
  for (let i = 0; i + 3 < p.length; i += 2) {
    if (distSqToSegment(x, y, p[i], p[i + 1], p[i + 2], p[i + 3]) <= r2) return true;
  }
  return false;
}

/** Does `op` cover the point (x, y)? */
export function covers(op, x, y) {
  if (op.t === 'all') return true;
  const b = bbox(op);
  if (x < b.x0 || x > b.x1 || y < b.y0 || y > b.y1) return false;
  if (op.t === 'rect') return true;
  if (op.t === 'poly') return inPolygon(op.pts, x, y);
  if (op.t === 'brush') return inBrush(op, x, y);
  return false;
}

/** Is (x, y) revealed by this list of fog operations? Everything starts fogged. */
export function isRevealed(ops, x, y) {
  for (let i = ops.length - 1; i >= 0; i--) {
    if (covers(ops[i], x, y)) return ops[i].m === 'r';
  }
  return false;
}
