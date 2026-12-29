/**
 * Pure helpers for the board's render pipeline (F-040): culling, layer bands,
 * cached-band reuse, image mip levels / tiles, and a move coalescer.
 * No DOM access, so node tests import this file directly (test/perf.test.js).
 */

// ------------------------------------------------------------------ culling

/** Do two { x, y, w, h } rectangles overlap (touching edges count)? */
export function rectsIntersect(a, b) {
  return a.x <= b.x + b.w && b.x <= a.x + a.w && a.y <= b.y + b.h && b.y <= a.y + a.h;
}

/** Grow a rectangle by `m` on every side (a negative `m` shrinks it, down to its centre). */
export function expandRect(r, m) {
  const mx = Math.max(m, -r.w / 2);
  const my = Math.max(m, -r.h / 2);
  return { x: r.x - mx, y: r.y - my, w: r.w + 2 * mx, h: r.h + 2 * my };
}

/** Intersection of two rectangles, or null when they do not overlap. */
export function intersectRect(a, b) {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w);
  const y2 = Math.min(a.y + a.h, b.y + b.h);
  return x2 > x && y2 > y ? { x, y, w: x2 - x, h: y2 - y } : null;
}

/** Is a circle (centre x, y, radius r) at least partly inside `rect`? */
export function circleInRect(x, y, r, rect) {
  return x + r >= rect.x && x - r <= rect.x + rect.w && y + r >= rect.y && y - r <= rect.y + rect.h;
}

/** Bounding box of a flat [x0, y0, x1, y1, ...] point list, padded by `pad`. */
export function boundsOfPoints(pts, pad = 0) {
  let x1 = Infinity;
  let y1 = Infinity;
  let x2 = -Infinity;
  let y2 = -Infinity;
  for (let i = 0; i + 1 < pts.length; i += 2) {
    if (pts[i] < x1) x1 = pts[i];
    if (pts[i] > x2) x2 = pts[i];
    if (pts[i + 1] < y1) y1 = pts[i + 1];
    if (pts[i + 1] > y2) y2 = pts[i + 1];
  }
  if (x1 === Infinity) return { x: 0, y: 0, w: 0, h: 0 };
  return { x: x1 - pad, y: y1 - pad, w: x2 - x1 + 2 * pad, h: y2 - y1 + 2 * pad };
}

/** Items whose bounds (from `boundsOf(item)`) touch `rect`. */
export function cullByRect(items, rect, boundsOf) {
  const out = [];
  for (const it of items) if (rectsIntersect(boundsOf(it), rect)) out.push(it);
  return out;
}

// -------------------------------------------------------------- layer bands

/**
 * Group z-sorted layers into bands: maximal runs of consecutive layers with
 * the same truthy `cache` value (true or a group name such as 'scene' or
 * 'tokens') become one cached band, drawn into one offscreen canvas; every
 * other layer is its own live band (drawn each frame). Different group names
 * split bands, so fast-changing groups (tokens) never force a re-bake of
 * slow ones (the map). Order is preserved. Returns [{ cached, group, layers }].
 */
export function planBands(layers) {
  const bands = [];
  for (const layer of layers) {
    const last = bands.at(-1);
    if (layer.cache && last?.cached && last.group === layer.cache) last.layers.push(layer);
    else bands.push({ cached: !!layer.cache, group: layer.cache || null, layers: [layer] });
  }
  return bands;
}

/** Does a requestRender(ids) touch this band? An empty id list means "everything changed". */
export function bandTouched(band, ids) {
  if (!ids || !ids.length) return true;
  for (const l of band.layers) {
    if (ids.includes(l.id)) return true;
    if (l.deps && l.deps.some((d) => ids.includes(d))) return true;
  }
  return false;
}

/**
 * How to show a cached band baked at view `bake` ({ x, y, scale, w, h, margin },
 * CSS px; w/h = viewport size at bake time) under the current view `view`
 * ({ x, y, scale }) and viewport `size` ({ w, h }):
 *   'blit'   same scale and the viewport still lies inside the baked area: copy it with an offset;
 *   'scaled' a different scale, but the scaled bake still covers the viewport
 *            and the ratio is mild: stretch it for now and re-bake once zooming settles;
 *   'bake'   anything else.
 */
export function bandReuse(bake, view, size, { maxRatio = 2 } = {}) {
  if (!bake) return 'bake';
  if (bake.w !== size.w || bake.h !== size.h) return 'bake';
  const k = view.scale / bake.scale;
  // Baked area in world coordinates.
  const bx = (-bake.margin - bake.x) / bake.scale;
  const by = (-bake.margin - bake.y) / bake.scale;
  const bw = (bake.w + 2 * bake.margin) / bake.scale;
  const bh = (bake.h + 2 * bake.margin) / bake.scale;
  // Viewport in world coordinates now.
  const vx = -view.x / view.scale;
  const vy = -view.y / view.scale;
  const vw = size.w / view.scale;
  const vh = size.h / view.scale;
  const eps = 1e-6 * Math.max(bw, bh);
  const covers = vx >= bx - eps && vy >= by - eps && vx + vw <= bx + bw + eps && vy + vh <= by + bh + eps;
  if (Math.abs(k - 1) < 1e-9) return covers ? 'blit' : 'bake';
  if (!covers || k > maxRatio || k < 1 / maxRatio) return 'bake';
  return 'scaled';
}

// ---------------------------------------------------------- image levels

/**
 * Mip chain sizes for a w x h image: level 0 is the image itself, each next
 * level halves both sides, down to `minSide` on the long side.
 */
export function mipSizes(w, h, minSide = 512) {
  const out = [{ w, h, k: 1 }];
  let k = 1;
  while (Math.max(w, h) / (k * 2) >= minSide) {
    k *= 2;
    out.push({ w: Math.max(1, Math.round(w / k)), h: Math.max(1, Math.round(h / k)), k });
  }
  return out;
}

/**
 * Pick the smallest available level that still has at least `devicePx`
 * pixels across the drawn width `srcW` (level 0 = full size). `levels` are
 * the widths of the ready levels (index = level), with null for missing ones.
 */
export function chooseLevel(levelWidths, devicePx) {
  let best = 0;
  for (let i = 1; i < levelWidths.length; i++) {
    const w = levelWidths[i];
    if (w == null) continue;
    if (w >= devicePx) best = i;
    else break;
  }
  return best;
}

/** Split a w x h image into tile rectangles of at most `tile` px. */
export function tileGrid(w, h, tile = 2048) {
  const out = [];
  for (let y = 0; y < h; y += tile) for (let x = 0; x < w; x += tile) out.push({ x, y, w: Math.min(tile, w - x), h: Math.min(tile, h - y) });
  return out;
}

// --------------------------------------------------------------- coalescer

/**
 * Latest-wins, per-key throttle for high-frequency network updates (token
 * drags): the first push for a key is sent at once, later pushes within
 * `interval` ms are merged and the newest one goes out when the interval
 * ends (so the last position is never lost). `flush(key)` sends a pending
 * update now; `drop(key)` forgets it (e.g. the final move is sent by another path).
 *
 *   const c = createCoalescer({ interval: 50, send: (key, payload) => socket.send(...) });
 *   c.push(id, { id, x, y });
 *
 * `now`, `setTimer`, `clearTimer` are injectable for tests.
 */
export function createCoalescer({ interval = 50, send, now = () => Date.now(), setTimer = setTimeout, clearTimer = clearTimeout }) {
  const slots = new Map(); // key -> { last, pending, timer }
  function fire(key) {
    const s = slots.get(key);
    if (!s) return;
    s.timer = null;
    if (s.pending === undefined) {
      slots.delete(key); // quiet for a whole interval: start fresh next time
      return;
    }
    const payload = s.pending;
    s.pending = undefined;
    s.last = now();
    send(key, payload);
    s.timer = setTimer(() => fire(key), interval);
  }
  return {
    push(key, payload) {
      let s = slots.get(key);
      if (!s) {
        s = { last: -Infinity, pending: undefined, timer: null };
        slots.set(key, s);
      }
      if (!s.timer && now() - s.last >= interval) {
        s.last = now();
        send(key, payload);
        s.timer = setTimer(() => fire(key), interval);
      } else {
        s.pending = payload;
      }
    },
    flush(key) {
      const s = slots.get(key);
      if (!s) return;
      if (s.timer) clearTimer(s.timer);
      s.timer = null;
      if (s.pending !== undefined) {
        const payload = s.pending;
        s.pending = undefined;
        send(key, payload);
      }
      slots.delete(key);
    },
    drop(key) {
      const s = slots.get(key);
      if (!s) return;
      if (s.timer) clearTimer(s.timer);
      slots.delete(key);
    },
    pending(key) {
      return slots.get(key)?.pending;
    },
    get size() {
      return slots.size;
    },
  };
}

// ----------------------------------------------------------------- stats

/** Rolling frame statistics for the perf HUD: mean / p95 / max over the last `n` samples. */
export function rollingStats(samples) {
  if (!samples.length) return { mean: 0, p95: 0, max: 0 };
  const s = [...samples].sort((a, b) => a - b);
  return {
    mean: s.reduce((a, b) => a + b, 0) / s.length,
    p95: s[Math.min(s.length - 1, Math.floor(0.95 * s.length))],
    max: s.at(-1),
  };
}
