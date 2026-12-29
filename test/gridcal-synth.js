// Synthetic battle maps for the grid detection tests (F-056). Pure JS, no
// native deps: every image is a Uint8Array of luminance (w x h), generated from
// a seed so failures reproduce.

export function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 4294967296;
  };
}

/** Multi-octave value noise in 0..1. */
function valueNoise(w, h, rand, { cell = 64, octaves = 3 } = {}) {
  const out = new Float32Array(w * h);
  let amp = 1;
  let total = 0;
  // Rotated, non-integer lattices: value noise on an axis-aligned integer
  // lattice would itself be a faint grid.
  const ang = 0.3 + rand();
  const cos = Math.cos(ang);
  const sin = Math.sin(ang);
  for (let o = 0; o < octaves; o++) {
    const c = Math.max(1.37, (cell / 2 ** o) * 1.013);
    const pad = Math.ceil((w + h) / c) + 4;
    const gw = 2 * pad;
    const lattice = new Float32Array(gw * gw);
    for (let i = 0; i < lattice.length; i++) lattice[i] = rand();
    const dxx = cos / c;
    const dxy = sin / c;
    for (let y = 0; y < h; y++) {
      let fx = (-y * sin) / c + pad;
      let fy = (y * cos) / c + pad;
      for (let x = 0; x < w; x++, fx += dxx, fy += dxy) {
        const iy = Math.floor(fy);
        const ty = fy - iy;
        const sy = ty * ty * (3 - 2 * ty);
        const ix = Math.floor(fx);
        const tx = fx - ix;
        const sx = tx * tx * (3 - 2 * tx);
        const a = lattice[iy * gw + ix];
        const b = lattice[iy * gw + ix + 1];
        const d = lattice[(iy + 1) * gw + ix];
        const e = lattice[(iy + 1) * gw + ix + 1];
        out[y * w + x] += amp * (a + (b - a) * sx + (d - a + (a - b - d + e) * sx) * sy);
      }
    }
    total += amp;
    amp *= 0.5;
  }
  for (let i = 0; i < out.length; i++) out[i] /= total;
  return out;
}

/** Value noise computed at 1/4 resolution and upsampled (it is smooth anyway; keeps tests fast). */
function smoothNoise(w, h, rand, opts) {
  const q = 4;
  const sw = Math.ceil(w / q) + 2;
  const sh = Math.ceil(h / q) + 2;
  const small = valueNoise(sw, sh, rand, { ...opts, cell: opts.cell / q });
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const fy = y / q;
    const iy = Math.floor(fy);
    const ty = fy - iy;
    for (let x = 0; x < w; x++) {
      const fx = x / q;
      const ix = Math.floor(fx);
      const tx = fx - ix;
      const a = small[iy * sw + ix];
      const b = small[iy * sw + ix + 1];
      const c = small[(iy + 1) * sw + ix];
      const d = small[(iy + 1) * sw + ix + 1];
      out[y * w + x] = (a + (b - a) * tx) * (1 - ty) + (c + (d - c) * tx) * ty;
    }
  }
  return out;
}

/** Coverage of the 1D interval [a, b] over pixel [p, p + 1]. */
const cover = (p, a, b) => Math.max(0, Math.min(p + 1, b) - Math.max(p, a));

/**
 * @param {object} o
 *   w, h, seed
 *   background: 'noise' | 'flat' | 'dungeon' | 'gradient' | 'static'
 *   shapes: number of random blobs/rectangles (furniture, trees)
 *   walls: number of random long straight walls (not grid aligned)
 *   grid: null | { size, offsetX, offsetY, width = 1, value = 0, alpha = 0.5, dash = 0, mask = false }
 *   noise: gaussian-ish pixel noise sigma (0..255)
 */
export function makeMap(o) {
  const { w, h } = o;
  const rand = rng(o.seed ?? 1);
  const img = new Float32Array(w * h);
  const bg = o.background ?? 'noise';
  if (bg === 'noise' || bg === 'dungeon') {
    const n = smoothNoise(w, h, rand, { cell: o.noiseCell ?? 96 });
    const lo = o.lo ?? 70;
    const hi = o.hi ?? 190;
    for (let i = 0; i < img.length; i++) img[i] = lo + (hi - lo) * n[i];
  } else if (bg === 'gradient') {
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) img[y * w + x] = 40 + (160 * (x + y)) / (w + h);
  } else if (bg === 'static') {
    for (let i = 0; i < img.length; i++) img[i] = 30 + rand() * 200;
  } else {
    img.fill(o.flat ?? 150);
  }
  // Floor mask for dungeons: rooms are lit, the rest is dark rock.
  let floor = null;
  if (bg === 'dungeon') {
    floor = new Uint8Array(w * h);
    const rooms = o.rooms ?? 9;
    for (let r = 0; r < rooms; r++) {
      const rw = (0.1 + rand() * 0.25) * w;
      const rh = (0.1 + rand() * 0.25) * h;
      const rx = rand() * (w - rw);
      const ry = rand() * (h - rh);
      for (let y = Math.floor(ry); y < ry + rh; y++) for (let x = Math.floor(rx); x < rx + rw; x++) floor[y * w + x] = 1;
    }
    for (let i = 0; i < img.length; i++) if (!floor[i]) img[i] = 18 + img[i] * 0.1;
  }
  for (let k = 0; k < (o.shapes ?? 0); k++) {
    const v = 20 + rand() * 220;
    const cx = rand() * w;
    const cy = rand() * h;
    const r = 6 + rand() * Math.min(w, h) * 0.06;
    const circle = rand() < 0.5;
    for (let y = Math.max(0, Math.floor(cy - r)); y < Math.min(h, cy + r); y++) {
      for (let x = Math.max(0, Math.floor(cx - r)); x < Math.min(w, cx + r); x++) {
        if (circle && (x - cx) ** 2 + (y - cy) ** 2 > r * r) continue;
        img[y * w + x] = v;
      }
    }
  }
  for (let k = 0; k < (o.walls ?? 0); k++) {
    const vertical = rand() < 0.5;
    const pos = rand() * (vertical ? w : h);
    const from = rand() * 0.5;
    const to = from + 0.2 + rand() * 0.5;
    const thick = 3 + rand() * 6;
    for (let t = Math.floor(pos); t < pos + thick; t++) {
      const len = vertical ? h : w;
      for (let u = Math.floor(from * len); u < Math.min(len, to * len); u++) {
        const i = vertical ? u * w + t : t * w + u;
        if (t >= 0 && t < (vertical ? w : h)) img[i] = 25;
      }
    }
  }
  const g = o.grid;
  if (g) {
    const lw = g.width ?? 1;
    const val = g.value ?? 0;
    const alpha = g.alpha ?? 0.5;
    const colCov = new Float32Array(w);
    const rowCov = new Float32Array(h);
    const fill = (cov, n, off) => {
      for (let k = Math.floor(-off / g.size) - 1; off + k * g.size < n + lw; k++) {
        const c = off + k * g.size;
        for (let p = Math.max(0, Math.floor(c - lw / 2)); p <= Math.min(n - 1, Math.ceil(c + lw / 2)); p++) cov[p] = Math.min(1, cov[p] + cover(p, c - lw / 2, c + lw / 2));
      }
    };
    fill(colCov, w, g.offsetX);
    fill(rowCov, h, g.offsetY);
    const dash = g.dash ?? 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (g.mask && floor && !floor[i]) continue;
        let c = Math.max(colCov[x] * (dash && Math.floor(y / dash) % 2 ? 0 : 1), rowCov[y] * (dash && Math.floor(x / dash) % 2 ? 0 : 1));
        if (c > 0) img[i] = img[i] * (1 - c * alpha) + val * c * alpha;
      }
    }
  }
  const out = new Uint8Array(w * h);
  const sigma = o.noise ?? 0;
  for (let i = 0; i < img.length; i++) {
    let v = img[i];
    if (sigma) v += sigma * 3.4641 * (rand() - 0.5); // uniform noise with std sigma
    out[i] = v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
  }
  return out;
}

/** Is a detected grid the true one? Size within 1%, offsets within 4% of a cell (mod size). */
export function gridMatches(found, truth, { sizeTol = 0.01, offTol = 0.04 } = {}) {
  if (!found || !(found.size > 0)) return false;
  if (Math.abs(found.size - truth.size) > sizeTol * truth.size) return false;
  const d = (a, b) => {
    const s = truth.size;
    const m = (((a - b) % s) + s) % s;
    return Math.min(m, s - m);
  };
  return d(found.offsetX, truth.offsetX) <= offTol * truth.size && d(found.offsetY, truth.offsetY) <= offTol * truth.size;
}
