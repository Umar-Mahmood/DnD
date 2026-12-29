// App icons (F-053), drawn in code: the Rollhaven d20 emblem (the favicon's
// hexagon + triangle, with the icosahedron's facet lines) rendered with 4x4
// supersampling and encoded as PNG with node:zlib. Nothing is downloaded.
import zlib from 'node:zlib';

const BG = [15, 12, 10]; // #0f0c0a page background
const FACE = [29, 23, 18]; // #1d1712 die face
const GOLD_HI = [243, 215, 122]; // #f3d77a
const GOLD_LO = [168, 124, 30]; // #a87c1e

// --------------------------------------------------------------- PNG encoding
function crc32(buf) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buf) >>> 0;
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** RGBA pixels (Uint8Array, w*h*4) -> PNG Buffer. */
export function encodePng(w, h, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0; // filter: none
    Buffer.from(rgba.buffer, rgba.byteOffset + y * w * 4, w * 4).copy(raw, y * (w * 4 + 1) + 1);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// --------------------------------------------------------------- geometry
const hexAt = (r) => Array.from({ length: 6 }, (_, i) => {
  const a = ((-90 + 60 * i) * Math.PI) / 180;
  return [Math.cos(a) * r, Math.sin(a) * r];
});

function insidePoly(x, y, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i][0], yi = pts[i][1], xj = pts[j][0], yj = pts[j][1];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function segDist(x, y, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)));
  const ex = x - ax - t * dx;
  const ey = y - ay - t * dy;
  return Math.sqrt(ex * ex + ey * ey);
}

const ring = (pts) => pts.map((p, i) => [p[0], p[1], pts[(i + 1) % pts.length][0], pts[(i + 1) % pts.length][1]]);
const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);

/** Precomputed emblem for hexagon radius r (unit space, centre 0,0). */
function emblem(r) {
  const hex = hexAt(r);
  const outer = hexAt(r * 1.07);
  // Inner triangle (pointing up), as in favicon.svg.
  const tri = [[0, -r * 0.62], [r * 0.54, r * 0.31], [-r * 0.54, r * 0.31]];
  // Facets: every triangle corner joins the three nearest hexagon corners.
  const links = [];
  for (const [t, ends] of [[0, [5, 0, 1]], [1, [1, 2, 3]], [2, [3, 4, 5]]]) for (const e of ends) links.push([tri[t][0], tri[t][1], hex[e][0], hex[e][1]]);
  return {
    r, hex, outer, tri, links,
    hexEdges: ring(hex), outerEdges: ring(outer), triEdges: ring(tri),
    stroke: r * 0.055, // half widths
    triStroke: r * 0.033,
    thin: r * 0.035,
  };
}

const minDist = (x, y, segs) => {
  let m = Infinity;
  for (const s of segs) {
    const d = segDist(x, y, s[0], s[1], s[2], s[3]);
    if (d < m) m = d;
  }
  return m;
};

/**
 * Colour [r,g,b,a] (a 0-1) of one sample point, and the distance to the nearest
 * shape boundary (so callers only supersample pixels near an edge).
 */
function sample(E, x, y, background) {
  const dHex = minDist(x, y, E.hexEdges);
  const dOuter = minDist(x, y, E.outerEdges);
  const dTri = minDist(x, y, E.triEdges);
  const dLink = minDist(x, y, E.links);
  const edge = Math.min(Math.abs(dHex - E.stroke), dOuter, Math.abs(dTri - E.triStroke), Math.abs(dLink - E.thin));
  const t = Math.max(0, Math.min(1, (x + y) / (4 * E.r) + 0.5));
  const gold = mix(GOLD_HI, GOLD_LO, t);
  let color;
  if (dHex < E.stroke || dTri < E.triStroke) color = [...gold, 1];
  else if (insidePoly(x, y, E.hex)) {
    if (dLink < E.thin) color = [...mix(FACE, gold, 0.55), 1];
    else if (y < E.tri[1][1] && !insidePoly(x, y, E.tri)) color = [...mix(FACE, BG, 0.25), 1];
    else color = [...FACE, 1];
  } else if (insidePoly(x, y, E.outer)) color = [...FACE, 1];
  else color = background ? [...BG, 1] : [0, 0, 0, 0];
  return { color, edge };
}

/**
 * Render the icon.
 * @param {number} size     pixels
 * @param {object} [opts]
 * @param {boolean} [opts.maskable]  full-bleed background, emblem inside the 80% safe zone
 * @param {boolean} [opts.background] opaque background (apple-touch-icon: iOS has no alpha)
 */
export function renderIcon(size, { maskable = false, background = maskable } = {}) {
  const px = new Uint8Array(size * size * 4);
  const E = emblem(maskable ? 0.36 : 0.44); // unit space is [-0.5, 0.5]
  const dy = 0;
  const ss = 4;
  const halfPixel = 0.75 / size;
  for (let py = 0; py < size; py++) {
    for (let pxi = 0; pxi < size; pxi++) {
      const i = (py * size + pxi) * 4;
      const centre = sample(E, (pxi + 0.5) / size - 0.5, (py + 0.5) / size - 0.5 + dy, background);
      if (centre.edge > halfPixel) {
        const [R, G, B, A] = centre.color;
        px[i] = Math.round(R); px[i + 1] = Math.round(G); px[i + 2] = Math.round(B); px[i + 3] = Math.round(A * 255);
        continue;
      }
      let cr = 0, cg = 0, cb = 0, ca = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const x = (pxi + (sx + 0.5) / ss) / size - 0.5;
          const y = (py + (sy + 0.5) / ss) / size - 0.5 + dy;
          const [R, G, B, A] = sample(E, x, y, background).color;
          cr += R * A; cg += G * A; cb += B * A; ca += A;
        }
      }
      const a = ca / (ss * ss);
      px[i] = a ? Math.round(cr / ca) : 0;
      px[i + 1] = a ? Math.round(cg / ca) : 0;
      px[i + 2] = a ? Math.round(cb / ca) : 0;
      px[i + 3] = Math.round(a * 255);
    }
  }
  return encodePng(size, size, px);
}

/** Icon files the module serves: name -> { size, opts }. */
export const ICONS = {
  'icon-192.png': { size: 192, opts: {} },
  'icon-512.png': { size: 512, opts: {} },
  'maskable-192.png': { size: 192, opts: { maskable: true } },
  'maskable-512.png': { size: 512, opts: { maskable: true } },
  'apple-touch-icon.png': { size: 180, opts: { background: true } },
};
