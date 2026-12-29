// Pure geometry for the draw module (F-010): stroke simplification, bounds and
// hit testing. No DOM access, so node:test can import it directly.
//
// A drawing's points are a flat array [x0, y0, x1, y1, ...] in map pixels.

/** Distance from (px, py) to the segment (ax, ay)-(bx, by). */
export function distToSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/**
 * Ramer–Douglas–Peucker simplification of a flat point list.
 * Keeps the first and last points; `eps` is the max deviation in map pixels.
 */
export function simplify(pts, eps) {
  const n = pts.length / 2;
  if (n <= 2 || !(eps > 0)) return pts.slice();
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;
  const stack = [[0, n - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    let maxD = -1;
    let idx = -1;
    for (let i = a + 1; i < b; i++) {
      const d = distToSegment(pts[i * 2], pts[i * 2 + 1], pts[a * 2], pts[a * 2 + 1], pts[b * 2], pts[b * 2 + 1]);
      if (d > maxD) {
        maxD = d;
        idx = i;
      }
    }
    if (maxD > eps) {
      keep[idx] = 1;
      stack.push([a, idx], [idx, b]);
    }
  }
  const out = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(pts[i * 2], pts[i * 2 + 1]);
  return out;
}

/** Thin a flat point list to at most `max` points (keeps both ends). */
export function decimate(pts, max) {
  const n = pts.length / 2;
  if (n <= max) return pts;
  const out = [];
  for (let k = 0; k < max; k++) {
    const i = Math.round((k * (n - 1)) / (max - 1));
    out.push(pts[i * 2], pts[i * 2 + 1]);
  }
  return out;
}

/** Round coordinates to one decimal (what the server stores). */
export const roundPts = (pts) => pts.map((v) => Math.round(v * 10) / 10);

/** Normalised rectangle from two corners. */
export function rectOf(x1, y1, x2, y2) {
  return { x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1) };
}

/**
 * Constrain a shape's second point while Shift is held:
 * line -> 15° steps; rect/ellipse -> square/circle.
 */
export function constrain(kind, x1, y1, x2, y2) {
  if (kind === 'line') {
    const len = Math.hypot(x2 - x1, y2 - y1);
    const step = Math.PI / 12;
    const a = Math.round(Math.atan2(y2 - y1, x2 - x1) / step) * step;
    return [x1 + Math.cos(a) * len, y1 + Math.sin(a) * len];
  }
  if (kind === 'rect' || kind === 'ellipse') {
    const s = Math.max(Math.abs(x2 - x1), Math.abs(y2 - y1));
    return [x1 + Math.sign(x2 - x1 || 1) * s, y1 + Math.sign(y2 - y1 || 1) * s];
  }
  return [x2, y2];
}

/**
 * Text block size. `measure(line)` returns a line's width at `size` px;
 * without it the width is estimated.
 */
export function textBox(d, measure) {
  const lines = String(d.text ?? '').split('\n');
  const w = Math.max(1, ...lines.map((l) => (measure ? measure(l, d.size) : l.length * d.size * 0.55)));
  return { x: d.pts[0], y: d.pts[1], w, h: lines.length * d.size * 1.2, lines };
}

/** Axis-aligned bounds of a drawing (stroke width included). */
export function bounds(d, measure) {
  if (d.kind === 'text') {
    const b = textBox(d, measure);
    return { x: b.x, y: b.y, w: b.w, h: b.h };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < d.pts.length; i += 2) {
    minX = Math.min(minX, d.pts[i]);
    maxX = Math.max(maxX, d.pts[i]);
    minY = Math.min(minY, d.pts[i + 1]);
    maxY = Math.max(maxY, d.pts[i + 1]);
  }
  const pad = (d.width ?? 0) / 2;
  return { x: minX - pad, y: minY - pad, w: maxX - minX + pad * 2, h: maxY - minY + pad * 2 };
}

export const intersects = (a, b) => a.x <= b.x + b.w && b.x <= a.x + a.w && a.y <= b.y + b.h && b.y <= a.y + a.h;

/**
 * Does the point (x, y) touch drawing `d`? `tol` is extra slack in map pixels
 * (e.g. a few screen pixels, or the eraser radius).
 */
export function hitTest(d, x, y, tol = 0, measure) {
  const p = d.pts;
  const reach = (d.width ?? 0) / 2 + tol;
  switch (d.kind) {
    case 'free': {
      if (p.length === 2) return Math.hypot(x - p[0], y - p[1]) <= reach;
      for (let i = 0; i + 3 < p.length; i += 2) {
        if (distToSegment(x, y, p[i], p[i + 1], p[i + 2], p[i + 3]) <= reach) return true;
      }
      return false;
    }
    case 'line':
      return distToSegment(x, y, p[0], p[1], p[2], p[3]) <= reach;
    case 'rect': {
      const r = rectOf(p[0], p[1], p[2], p[3]);
      if (d.fill && x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) return true;
      return (
        distToSegment(x, y, r.x, r.y, r.x + r.w, r.y) <= reach ||
        distToSegment(x, y, r.x + r.w, r.y, r.x + r.w, r.y + r.h) <= reach ||
        distToSegment(x, y, r.x + r.w, r.y + r.h, r.x, r.y + r.h) <= reach ||
        distToSegment(x, y, r.x, r.y + r.h, r.x, r.y) <= reach
      );
    }
    case 'ellipse': {
      const r = rectOf(p[0], p[1], p[2], p[3]);
      const rx = r.w / 2;
      const ry = r.h / 2;
      const cx = r.x + rx;
      const cy = r.y + ry;
      if (rx < 0.5 || ry < 0.5) return distToSegment(x, y, r.x, r.y, r.x + r.w, r.y + r.h) <= reach;
      const k = Math.hypot((x - cx) / rx, (y - cy) / ry);
      if (d.fill && k <= 1) return true;
      // Approximate distance to the outline, good enough for picking.
      return Math.abs(k - 1) * Math.min(rx, ry) <= reach;
    }
    case 'text': {
      const b = textBox(d, measure);
      return x >= b.x - tol && x <= b.x + b.w + tol && y >= b.y - tol && y <= b.y + b.h + tol;
    }
    default:
      return false;
  }
}

/** Topmost drawing under (x, y) among `list` (later = on top), or null. */
export function pick(list, x, y, tol, measure) {
  for (let i = list.length - 1; i >= 0; i--) if (hitTest(list[i], x, y, tol, measure)) return list[i];
  return null;
}
