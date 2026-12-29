// Procedural battle map for the demo table: "The Sunken Shrine".
//
// Everything here is drawn from code (signed distance fields + value noise),
// so the art is ours: no external images, no copyrighted assets. The layout is
// a small dungeon on a 20 x 14 grid of 70 px squares:
//
//   - Guard hall (south west, flagstones) where the party starts
//   - Store room (north west) linked to the hall by a short passage
//   - An underground stream running north-south, crossed by a plank bridge
//   - The shrine (east): a round cave with a pool, four pillars and a rune ring
//   - A small alcove (south east) off the shrine
//
// `renderDemoMap()` returns a PNG buffer (RGB, deflated with node:zlib). The
// result is deterministic, so the server renders it once and caches it.

import zlib from 'node:zlib';

export const CELL = 70;
export const COLS = 20;
export const ROWS = 14;
export const WIDTH = CELL * COLS; // 1400
export const HEIGHT = CELL * ROWS; // 980

const c = (n) => n * CELL; // cells -> px

/** Shared layout (px), also used to place tokens, fog and the journal pin. */
export const LAYOUT = Object.freeze({
  hall: { x: c(1), y: c(8), w: c(6), h: c(5) }, // party start
  store: { x: c(1.5), y: c(1), w: c(5), h: c(4) },
  northPassage: { ax: c(4), ay: c(4.5), bx: c(4), by: c(8.5), r: c(0.7) },
  eastPassage: { ax: c(6.5), ay: c(10.5), bx: c(12.9), by: c(10.5), r: c(0.75) },
  shrine: { cx: c(14.5), cy: c(6.5), r: c(4.4) },
  pool: { cx: c(14.5), cy: c(6.5), r: c(1.45) },
  alcovePassage: { ax: c(15.5), ay: c(10), bx: c(17.5), by: c(11.5), r: c(0.7) },
  alcove: { cx: c(17.8), cy: c(11.8), r: c(1.5) },
  stream: { x: c(9), amp: c(0.45), half: c(0.55) },
  bridge: { x0: c(8.1), x1: c(10.2), y0: c(9.85), y1: c(11.15) },
  torches: [
    [c(1.35), c(8.4)],
    [c(6.65), c(8.4)],
    [c(2), c(1.4)],
    [c(11.2), c(4.2)],
    [c(17.8), c(4.2)],
  ],
});

// ------------------------------------------------------------------ noise

function hash2(ix, iy, seed) {
  let h = (ix * 374761393 + iy * 668265263 + seed * 1442695041) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967295;
}

function valueNoise(x, y, seed) {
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

function fbm(x, y, seed, octaves = 4) {
  let sum = 0;
  let amp = 0.5;
  let f = 1;
  for (let i = 0; i < octaves; i++) {
    sum += amp * valueNoise(x * f, y * f, seed + i * 17);
    f *= 2.03;
    amp *= 0.5;
  }
  return sum; // ~0..1
}

// ------------------------------------------------------------- distances

const sdBox = (x, y, b) => {
  const hx = b.w / 2;
  const hy = b.h / 2;
  const dx = Math.abs(x - (b.x + hx)) - hx;
  const dy = Math.abs(y - (b.y + hy)) - hy;
  const ox = Math.max(dx, 0);
  const oy = Math.max(dy, 0);
  return Math.hypot(ox, oy) + Math.min(Math.max(dx, dy), 0);
};
const sdCircle = (x, y, k) => Math.hypot(x - k.cx, y - k.cy) - k.r;
function sdCapsule(x, y, s) {
  const dx = s.bx - s.ax;
  const dy = s.by - s.ay;
  const t = Math.max(0, Math.min(1, ((x - s.ax) * dx + (y - s.ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(x - (s.ax + t * dx), y - (s.ay + t * dy)) - s.r;
}

const L = LAYOUT;
const streamX = (y) => L.stream.x + Math.sin(y / 150) * L.stream.amp + Math.sin(y / 61 + 1.3) * 14;

/**
 * Floor field: returns { d, kind } where d < 0 is open floor and kind says
 * which surface it is (0 tiles, 1 cave, 2 stream channel).
 */
function floorAt(x, y) {
  const rough = (fbm(x / 38, y / 38, 7) - 0.5) * 22;
  const tiles = Math.min(sdBox(x, y, L.hall), sdBox(x, y, L.store), sdCapsule(x, y, L.northPassage), sdCapsule(x, y, L.eastPassage));
  const cave = Math.min(sdCircle(x, y, L.shrine), sdCapsule(x, y, L.alcovePassage), sdCircle(x, y, L.alcove)) + rough;
  const channel = Math.abs(x - streamX(y)) - (L.stream.half + 26) + rough * 0.8;
  let d = tiles;
  let kind = 0;
  if (cave < d) [d, kind] = [cave, 1];
  if (channel < d) [d, kind] = [channel, 2];
  return { d, kind };
}

// ------------------------------------------------------------------ colour

const mix = (a, b, t) => a + (b - a) * t;
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const smooth = (e0, e1, v) => {
  const t = clamp01((v - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
};

function rockColor(x, y, out) {
  const n = fbm(x / 60, y / 60, 3);
  const cracks = Math.abs(valueNoise(x / 23, y / 23, 11) - 0.5) < 0.03 ? 0.75 : 1;
  const v = (0.55 + n * 0.5) * cracks;
  out[0] = 34 * v;
  out[1] = 30 * v;
  out[2] = 27 * v;
}

function flagstone(x, y, out) {
  const size = 35;
  const row = Math.floor(y / size);
  const xo = x + (row % 2) * (size / 2);
  const col = Math.floor(xo / size);
  const lx = xo - col * size;
  const ly = y - row * size;
  const h = hash2(col, row, 5);
  const grain = fbm(x / 9, y / 9, 21, 3);
  const base = 0.78 + h * 0.22 + (grain - 0.5) * 0.18;
  const edge = Math.min(lx, ly, size - lx, size - ly);
  const mortar = edge < 1.6 ? 0.45 : edge < 3 ? 0.78 : 1;
  const bevel = lx < 4 || ly < 4 ? 1.06 : 1;
  const v = base * mortar * bevel;
  out[0] = 118 * v;
  out[1] = 108 * v;
  out[2] = 94 * v;
}

function caveFloor(x, y, out) {
  const n = fbm(x / 26, y / 26, 31);
  // scattered round pebbles: one candidate per 12 px cell
  const gx = Math.floor(x / 12);
  const gy = Math.floor(y / 12);
  const ph = hash2(gx, gy, 41);
  let pebble = 1;
  if (ph > 0.93) {
    const px0 = gx * 12 + 3 + hash2(gx, gy, 43) * 6;
    const py0 = gy * 12 + 3 + hash2(gx, gy, 47) * 6;
    const r = Math.hypot(x - px0, y - py0);
    if (r < 2.6) pebble = 0.78 + (px0 - x + py0 - y) * 0.05;
  }
  const v = (0.72 + n * 0.42) * pebble;
  out[0] = 104 * v;
  out[1] = 98 * v;
  out[2] = 90 * v;
}

function water(x, y, depth, t, out) {
  // depth: 0 at the shore, 1 deep. t: ripple phase seed
  const ripple = Math.sin(x / 9 + fbm(x / 40, y / 40, t) * 9) * Math.sin(y / 11 + x / 30);
  const sparkle = ripple > 0.82 ? 0.35 : 0;
  const d = smooth(0, 1, depth);
  out[0] = mix(58, 18, d) + sparkle * 120;
  out[1] = mix(112, 62, d) + sparkle * 140;
  out[2] = mix(118, 86, d) + sparkle * 150;
}

// -------------------------------------------------------------------- draw

function shade(x, y, px) {
  const { d, kind } = floorAt(x, y);

  if (d > 0) {
    // Rock, with a lit wall rim just outside the floor.
    rockColor(x, y, px);
    if (d < 13) {
      const rim = 1 - d / 13;
      const n = fbm(x / 14, y / 14, 13);
      px[0] = mix(px[0], 92 + n * 30, rim * 0.9);
      px[1] = mix(px[1], 84 + n * 26, rim * 0.9);
      px[2] = mix(px[2], 74 + n * 22, rim * 0.9);
      if (d < 2.5) {
        px[0] *= 0.55;
        px[1] *= 0.55;
        px[2] *= 0.55;
      }
    }
  } else {
    if (kind === 0) flagstone(x, y, px);
    else caveFloor(x, y, px);

    // The stream: water inside the channel.
    const sx = Math.abs(x - streamX(y));
    const onBridge = x >= L.bridge.x0 && x <= L.bridge.x1 && y >= L.bridge.y0 && y <= L.bridge.y1;
    if (sx < L.stream.half + 4) {
      water(x, y, 1 - sx / L.stream.half, 51, px);
      if (sx > L.stream.half - 3) {
        px[0] = mix(px[0], 170, 0.35);
        px[1] = mix(px[1], 190, 0.35);
        px[2] = mix(px[2], 190, 0.35);
      }
    } else if (kind === 2) {
      // wet gravel banks
      caveFloor(x, y, px);
      px[0] *= 0.82;
      px[1] *= 0.86;
      px[2] *= 0.9;
    }

    // Pool and rune ring in the shrine.
    const pr = Math.hypot(x - L.pool.cx, y - L.pool.cy);
    if (pr < L.pool.r) water(x, y, 1 - pr / L.pool.r, 61, px);
    else if (pr < L.pool.r + 9) {
      const v = 0.92 + fbm(x / 6, y / 6, 71, 2) * 0.2;
      px[0] = 150 * v;
      px[1] = 142 * v;
      px[2] = 126 * v;
    } else {
      const ring = Math.abs(pr - (L.pool.r + 52));
      if (ring < 2.2) {
        px[0] = mix(px[0], 214, 0.55);
        px[1] = mix(px[1], 176, 0.55);
        px[2] = mix(px[2], 92, 0.55);
      } else if (ring > 8 && ring < 18) {
        // rune glyphs: short arcs around the ring
        const a = Math.atan2(y - L.pool.cy, x - L.pool.cx);
        const seg = Math.floor(((a + Math.PI) / (Math.PI * 2)) * 36);
        const local = (((a + Math.PI) / (Math.PI * 2)) * 36) % 1;
        if (pr > L.pool.r + 52 && pr < L.pool.r + 66 && hash2(seg, 3, 81) > 0.35 && local > 0.25 && local < 0.75) {
          const stroke = Math.abs(Math.sin(local * Math.PI * (2 + (seg % 3)))) < 0.25 || Math.abs(pr - (L.pool.r + 59)) < 1.2;
          if (stroke) {
            px[0] = mix(px[0], 226, 0.5);
            px[1] = mix(px[1], 190, 0.5);
            px[2] = mix(px[2], 110, 0.5);
          }
        }
      }
    }

    // Pillars.
    for (const [ox, oy] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
      const cx = L.shrine.cx + ox * c(2.55);
      const cy = L.shrine.cy + oy * c(2.55);
      const r = Math.hypot(x - cx, y - cy);
      if (r < 30) {
        // drop shadow to the south east
        px[0] *= 0.6;
        px[1] *= 0.6;
        px[2] *= 0.6;
      }
      const rr = Math.hypot(x - (cx - 4), y - (cy - 4));
      if (rr < 25) {
        const lit = 1.15 - rr / 40 + ((x - cx) * -0.004 + (y - cy) * -0.004);
        const v = 0.9 + fbm(x / 5, y / 5, 91, 2) * 0.2;
        px[0] = 150 * lit * v;
        px[1] = 140 * lit * v;
        px[2] = 124 * lit * v;
        if (rr > 22.5) {
          px[0] *= 0.6;
          px[1] *= 0.6;
          px[2] *= 0.6;
        }
      }
    }

    // Bridge planks over the stream.
    if (onBridge) {
      const plank = Math.floor((x - L.bridge.x0) / 15);
      const lx = (x - L.bridge.x0) % 15;
      const grain = Math.sin(y / 2.5 + hash2(plank, 0, 101) * 30 + fbm(x / 4, y / 30, 103, 2) * 6) * 0.08;
      const v = 0.85 + hash2(plank, 1, 107) * 0.25 + grain;
      const gap = lx < 1.5 ? 0.35 : 1;
      const rail = y - L.bridge.y0 < 7 || L.bridge.y1 - y < 7 ? 0.72 : 1;
      px[0] = 128 * v * gap * rail;
      px[1] = 86 * v * gap * rail;
      px[2] = 52 * v * gap * rail;
    }

    // Rubble and crates in the store room.
    if (y < L.store.y + L.store.h && x < L.store.x + L.store.w) {
      for (let i = 0; i < 4; i++) {
        const bx = L.store.x + c(0.6) + c(i % 2 === 0 ? 0.2 : 0.9) + (i > 1 ? c(2.8) : 0);
        const by = L.store.y + c(0.5) + (i % 2) * c(0.15);
        if (x > bx && x < bx + 56 && y > by && y < by + 56) {
          const lx = x - bx;
          const ly = y - by;
          const edge = Math.min(lx, ly, 56 - lx, 56 - ly);
          const cross = Math.abs(lx - ly) < 2.2 || Math.abs(lx + ly - 56) < 2.2;
          const v = edge < 4 ? 0.62 : cross ? 0.7 : 0.95 + Math.sin(ly / 3) * 0.05;
          px[0] = 140 * v;
          px[1] = 98 * v;
          px[2] = 58 * v;
        }
      }
      // a heap of fallen stones in the corner: rounded rocks, lit from the top left
      if (x > L.store.x + c(3) && y > L.store.y + c(2.2)) {
        const gx = Math.floor(x / 16);
        const gy = Math.floor(y / 16);
        for (let oy = -1; oy <= 1; oy++) {
          for (let ox = -1; ox <= 1; ox++) {
            const hx = gx + ox;
            const hy = gy + oy;
            if (hash2(hx, hy, 111) < 0.45) continue;
            const cx = hx * 16 + 8 + (hash2(hx, hy, 113) - 0.5) * 8;
            const cy = hy * 16 + 8 + (hash2(hx, hy, 117) - 0.5) * 8;
            const r = 6 + hash2(hx, hy, 119) * 6;
            if (cx < L.store.x + c(3.1) || cy < L.store.y + c(2.3)) continue;
            const dist = Math.hypot(x - cx, y - cy);
            if (dist < r) {
              const v = 0.62 + (1 - dist / r) * 0.25 + ((cx - x) + (cy - y)) / (r * 6);
              px[0] = 112 * v;
              px[1] = 104 * v;
              px[2] = 96 * v;
            }
          }
        }
      }
    }

    // Ambient occlusion along the walls.
    const ao = smooth(-34, 0, d);
    const k = 1 - ao * 0.55;
    px[0] *= k;
    px[1] *= k;
    px[2] *= k;
  }

  // Torch light (warm) and a cool glow from the pool.
  let warm = 0;
  for (const [tx, ty] of L.torches) {
    const r = Math.hypot(x - tx, y - ty);
    if (r < 230) warm += (1 - r / 230) ** 2;
  }
  if (warm > 0) {
    px[0] *= 1 + warm * 0.55;
    px[1] *= 1 + warm * 0.32;
    px[2] *= 1 + warm * 0.08;
  }
  const pr = Math.hypot(x - L.pool.cx, y - L.pool.cy);
  if (pr < 260) {
    const g = (1 - pr / 260) ** 2 * 0.35;
    px[0] *= 1 + g * 0.1;
    px[1] *= 1 + g * 0.55;
    px[2] *= 1 + g * 0.7;
  }
  for (const [tx, ty] of L.torches) {
    const r = Math.hypot(x - tx, y - ty);
    if (r < 9) {
      const f = 1 - r / 9;
      px[0] = mix(px[0], 255, f);
      px[1] = mix(px[1], 214, f);
      px[2] = mix(px[2], 120, f);
    }
  }

  // Vignette.
  const vx = x / WIDTH - 0.5;
  const vy = y / HEIGHT - 0.5;
  const vig = 1 - (vx * vx + vy * vy) * 0.5;
  px[0] *= vig;
  px[1] *= vig;
  px[2] *= vig;
}

/** Render the map to raw RGB rows. `scale` < 1 renders a smaller preview. */
export function renderDemoRaster(scale = 1) {
  const w = Math.round(WIDTH * scale);
  const h = Math.round(HEIGHT * scale);
  const rgb = Buffer.alloc(w * h * 3);
  const px = [0, 0, 0];
  for (let j = 0; j < h; j++) {
    const y = (j + 0.5) / scale;
    for (let i = 0; i < w; i++) {
      shade((i + 0.5) / scale, y, px);
      const o = (j * w + i) * 3;
      rgb[o] = px[0] > 255 ? 255 : px[0] < 0 ? 0 : px[0];
      rgb[o + 1] = px[1] > 255 ? 255 : px[1] < 0 ? 0 : px[1];
      rgb[o + 2] = px[2] > 255 ? 255 : px[2] < 0 ? 0 : px[2];
    }
  }
  return { w, h, rgb };
}

// --------------------------------------------------------------------- png

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let k = n;
    for (let i = 0; i < 8; i++) k = k & 1 ? 0xedb88320 ^ (k >>> 1) : k >>> 1;
    t[n] = k >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** Encode raw 8-bit RGB as a PNG (filter "Sub" on every row). */
export function encodePng({ w, h, rgb }) {
  const stride = w * 3;
  const raw = Buffer.alloc((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    const src = y * stride;
    const dst = y * (stride + 1);
    raw[dst] = 1; // Sub
    for (let i = 0; i < stride; i++) {
      const left = i >= 3 ? rgb[src + i - 3] : 0;
      raw[dst + 1 + i] = (rgb[src + i] - left) & 0xff;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

let cached = null;
/** The demo map as a PNG buffer (rendered once per process). */
export function renderDemoMap() {
  cached ??= encodePng(renderDemoRaster(1));
  return cached;
}
