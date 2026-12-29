// Grid detection for uploaded maps (F-056). Pure functions, no DOM: shared by
// the browser (run in a Web Worker, see the bottom of this file) and the tests.
//
// Method, per axis:
//   1. Edge projection: sum |dI/dx| down every column (|dI/dy| along rows),
//      clipped per pixel so a few strong content edges cannot dominate. A grid
//      line spans the whole map, so it piles up into a sharp peak while
//      content edges average out into a smooth baseline.
//   2. High-pass (subtract a local mean) and keep the positive part.
//   3. Autocorrelation gives period candidates (plus 1/2 and 1/3 of each, so
//      a fundamental hidden behind a strong harmonic is still tried).
//   4. For each candidate: phase by folding the signal modulo the period, then
//      every expected line is looked up, scored against the off-line noise
//      (z-score), and the line positions are fitted by weighted least squares,
//      which gives the period and offset to a fraction of a pixel.
//   5. The axes are paired (the app's grid is square), and a confidence in
//      0..1 comes from line coverage, contrast and agreement of both axes.
//
// Coordinates: the analysed image may be a downscaled copy. Results are in
// world (original image) pixels; the grid draws lines at offset + k * size.

export const NO_GRID_CONFIDENCE = 0.5; // below this the map is reported as gridless
export const DEFAULT_CELL = 70; // px per 5 ft square when nothing else is known
export const MAX_ANALYSIS_DIM = 2048;

const EDGE_CLIP = 40; // per-pixel gradient clip (0..255 scale)
const HIT_Z = 3.5; // a line counts as present above this z-score

/** RGBA bytes -> Uint8 luminance. */
export function toGray(rgba, w, h) {
  const n = w * h;
  const out = new Uint8Array(n);
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    const a = rgba[j + 3];
    // Transparent pixels read as black, like the board's dark backdrop.
    out[i] = a === 0 ? 0 : (rgba[j] * 77 + rgba[j + 1] * 150 + rgba[j + 2] * 29) >> 8;
  }
  return out;
}

/** Box-filter downscale of a gray image by an integer factor (tests / no-canvas fallback). */
export function downsample(gray, w, h, factor) {
  const f = Math.max(1, Math.floor(factor));
  if (f === 1) return { gray, w, h };
  const ow = Math.floor(w / f);
  const oh = Math.floor(h / f);
  const acc = new Uint32Array(ow);
  const out = new Uint8Array(ow * oh);
  const area = f * f;
  for (let oy = 0; oy < oh; oy++) {
    acc.fill(0);
    for (let dy = 0; dy < f; dy++) {
      const row = (oy * f + dy) * w;
      for (let ox = 0, x = row; ox < ow; ox++) {
        let s = 0;
        for (let dx = 0; dx < f; dx++) s += gray[x++];
        acc[ox] += s;
      }
    }
    for (let ox = 0; ox < ow; ox++) out[oy * ow + ox] = Math.round(acc[ox] / area);
  }
  return { gray: out, w: ow, h: oh };
}

/** Analysis size for an image: longest side at most MAX_ANALYSIS_DIM. */
export function analysisSize(w, h, maxDim = MAX_ANALYSIS_DIM) {
  const k = Math.min(1, maxDim / Math.max(w, h));
  return { w: Math.max(1, Math.round(w * k)), h: Math.max(1, Math.round(h * k)) };
}

/**
 * Edge projections of the analysed image, two kinds per axis:
 *   ridge: thin lines (a pixel darker or brighter than both pixels 2 away),
 *          which ignores the step edges of walls, rooms and furniture;
 *   grad:  clipped |gradient|, for thick lines and cell borders without lines.
 * `shift` maps a signal index i to the world position (i + shift) * scale.
 */
export function edgeProjections(gray, w, h) {
  const gradX = new Float64Array(Math.max(0, w - 1));
  const gradY = new Float64Array(Math.max(0, h - 1));
  const ridgeX = new Float64Array(w);
  const ridgeY = new Float64Array(h);
  const C = EDGE_CLIP;
  const clip = (d) => (d < 0 ? (d < -C ? C : -d) : d > C ? C : d);
  const ridge = (c, a, b) => {
    const p = c - a;
    const q = c - b;
    if (p > 0 && q > 0) return p < q ? (p > C ? C : p) : q > C ? C : q;
    if (p < 0 && q < 0) return p > q ? (p < -C ? C : -p) : q < -C ? C : -q;
    return 0;
  };
  for (let y = 0; y < h; y++) {
    const o = y * w;
    for (let x = 0; x < w - 1; x++) gradX[x] += clip(gray[o + x + 1] - gray[o + x]);
    for (let x = 2; x < w - 2; x++) ridgeX[x] += ridge(gray[o + x], gray[o + x - 2], gray[o + x + 2]);
    if (y < h - 1) {
      const o2 = o + w;
      let gs = 0;
      for (let x = 0; x < w; x++) gs += clip(gray[o2 + x] - gray[o + x]);
      gradY[y] = gs;
    }
    if (y >= 2 && y < h - 2) {
      const a = o - 2 * w;
      const b = o + 2 * w;
      let rs = 0;
      for (let x = 0; x < w; x++) rs += ridge(gray[o + x], gray[a + x], gray[b + x]);
      ridgeY[y] = rs;
    }
  }
  return {
    grad: { x: gradX, y: gradY, shift: 1 },
    ridge: { x: ridgeX, y: ridgeY, shift: 0.5 },
  };
}

/** Positive part of signal minus its local mean (radius r), scaled to max 1. */
export function highPass(p, r = 4) {
  const n = p.length;
  const out = new Float64Array(n);
  const pre = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) pre[i + 1] = pre[i] + p[i];
  let max = 0;
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - r);
    const b = Math.min(n, i + r + 1);
    // Mean of the neighbourhood *without* the centre, so an isolated peak stands out fully.
    const mean = (pre[b] - pre[a] - p[i]) / Math.max(1, b - a - 1);
    const v = p[i] - mean;
    out[i] = v > 0 ? v : 0;
    if (out[i] > max) max = out[i];
  }
  if (max > 0) for (let i = 0; i < n; i++) out[i] /= max;
  return out;
}

/** Normalised autocorrelation of the zero-mean signal for lags 0..maxLag. */
function autocorr(s, maxLag) {
  const n = s.length;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += s[i];
  mean /= n || 1;
  const z = new Float64Array(n);
  let v = 0;
  for (let i = 0; i < n; i++) {
    z[i] = s[i] - mean;
    v += z[i] * z[i];
  }
  v /= n || 1;
  const r = new Float64Array(maxLag + 1);
  if (v <= 0) return r;
  for (let lag = 0; lag <= maxLag; lag++) {
    let acc = 0;
    for (let i = 0, j = lag; j < n; i++, j++) acc += z[i] * z[j];
    r[lag] = acc / (n - lag) / v;
  }
  return r;
}

/** Period candidates (signal px) from autocorrelation peaks, best first. */
export function periodCandidates(s, minP, maxP) {
  const maxLag = Math.min(s.length - 2, Math.ceil(maxP) + 2);
  if (maxLag <= minP) return [];
  const r = autocorr(s, maxLag);
  const peaks = [];
  for (let L = Math.max(2, Math.floor(minP)); L < maxLag; L++) {
    if (r[L] > 0 && r[L] >= r[L - 1] && r[L] > r[L + 1]) {
      // Parabolic interpolation for a sub-pixel lag.
      const den = r[L - 1] - 2 * r[L] + r[L + 1];
      const d = den < 0 ? (0.5 * (r[L - 1] - r[L + 1])) / den : 0;
      const P = L + Math.max(-0.5, Math.min(0.5, d));
      if (P >= minP && P <= maxP) peaks.push({ P, r: r[L] });
    }
  }
  peaks.sort((a, b) => b.r - a.r);
  const out = [];
  const add = (P) => {
    if (P >= minP && P <= maxP && !out.some((q) => Math.abs(q - P) < Math.max(0.6, P * 0.02))) out.push(P);
  };
  for (const { P } of peaks.slice(0, 6)) {
    add(P);
    add(P / 2);
    add(P / 3);
  }
  return out;
}

/** Fold the signal modulo P: best phase and how concentrated the fold is. */
function fold(s, P, w) {
  const B = Math.max(4, Math.ceil(P * 2)); // 0.5 px bins
  const hist = new Float64Array(B);
  let total = 0;
  for (let i = 0; i < s.length; i++) {
    const v = s[i];
    if (!v) continue;
    const ph = (i % P) / P;
    hist[Math.min(B - 1, Math.floor(ph * B))] += v;
    total += v;
  }
  const rad = Math.max(1, Math.round(w * 2));
  let best = 0;
  let bestV = -1;
  for (let b = 0; b < B; b++) {
    let v = 0;
    for (let k = -rad; k <= rad; k++) v += hist[(b + k + B) % B];
    if (v > bestV) {
      bestV = v;
      best = b;
    }
  }
  return { phase: ((best + 0.5) / B) * P, mass: total > 0 ? bestV / total : 0 };
}

/** Sharpen a rough period: the right one folds every line onto the same phase. */
function refinePeriod(s, P0, w) {
  let best = { P: P0, ...fold(s, P0, w) };
  const span = Math.max(0.6, P0 * 0.012);
  for (let d = -span; d <= span + 1e-9; d += span / 12) {
    const f = fold(s, P0 + d, w);
    if (f.mass > best.mass) best = { P: P0 + d, ...f };
  }
  return best;
}

/**
 * Score lines of period P starting near phase `o` (signal index space).
 * Returns { P, o, coverage, z, hits, lines, resid, score } or null.
 */
function evaluate(s, P, o) {
  const n = s.length;
  let fitP = P;
  let fitO = o;
  let win = Math.max(2, P * 0.05);
  let res = null;
  for (let iter = 0; iter < 4; iter++) {
    const w = Math.max(1, Math.min(win, P * 0.08));
    // Off-line statistics: samples away from every expected line.
    let sum = 0;
    let sum2 = 0;
    let cnt = 0;
    for (let i = 0; i < n; i++) {
      let d = (i - fitO) % fitP;
      if (d < 0) d += fitP;
      if (Math.min(d, fitP - d) > w + 1.5) {
        sum += s[i];
        sum2 += s[i] * s[i];
        cnt++;
      }
    }
    if (cnt < 8) return null;
    const mean = sum / cnt;
    const std = Math.sqrt(Math.max(1e-9, sum2 / cnt - mean * mean)) + 0.01;
    const kMin = Math.ceil((2 - fitO) / fitP);
    const kMax = Math.floor((n - 3 - fitO) / fitP);
    const lines = kMax - kMin + 1;
    if (lines < 3) return null;
    const pts = [];
    const zs = [];
    for (let k = kMin; k <= kMax; k++) {
      const c = fitO + k * fitP;
      const a = Math.max(0, Math.floor(c - w));
      const b = Math.min(n - 1, Math.ceil(c + w));
      let arg = a;
      for (let i = a; i <= b; i++) if (s[i] > s[arg]) arg = i;
      const z = (s[arg] - mean) / std;
      zs.push(z);
      if (z < HIT_Z) continue;
      // Centroid of the peak (antialiased lines spread over two pixels).
      let m = 0;
      let mx = 0;
      for (let i = Math.max(0, arg - 2); i <= Math.min(n - 1, arg + 2); i++) {
        const v = Math.max(0, s[i] - mean - std);
        m += v;
        mx += v * i;
      }
      pts.push({ k, x: m > 0 ? mx / m : arg, wt: Math.min(z, 30) });
    }
    zs.sort((x, y) => x - y);
    res = { P: fitP, o: fitO, coverage: pts.length / lines, z: zs[Math.floor(zs.length / 2)], hits: pts.length, lines, resid: res?.resid ?? null };
    if (pts.length < 3) break;
    // Weighted least squares x = o + k * P.
    let sw = 0;
    let sk = 0;
    let sx = 0;
    let skk = 0;
    let skx = 0;
    for (const p of pts) {
      sw += p.wt;
      sk += p.wt * p.k;
      sx += p.wt * p.x;
      skk += p.wt * p.k * p.k;
      skx += p.wt * p.k * p.x;
    }
    const det = sw * skk - sk * sk;
    if (Math.abs(det) < 1e-9) break;
    const nP = (sw * skx - sk * sx) / det;
    const nO = (sx - nP * sk) / sw;
    if (!(nP > 1) || Math.abs(nP - P) > P * 0.05) break;
    let rss = 0;
    for (const p of pts) rss += p.wt * (p.x - (nO + p.k * nP)) ** 2;
    res.resid = Math.sqrt(rss / sw);
    const done = Math.abs(nP - fitP) < 1e-4 && Math.abs(nO - fitO) < 1e-3;
    fitP = res.P = nP;
    fitO = res.o = nO;
    win = Math.max(1.5, 3 * res.resid + 1);
    if (done) break;
  }
  if (!res) return null;
  // Contrast saturates: z 12 is a clearly visible line. A real grid fits its
  // lines to about a pixel; chance alignments of content edges do not.
  const contrast = Math.max(0, Math.min(1, (res.z - 1.5) / 10));
  const precision = res.resid == null ? 0 : Math.max(0, 1 - res.resid / 2);
  res.score = res.coverage * res.coverage * (0.35 + 0.65 * contrast) * (0.3 + 0.7 * precision);
  return res;
}

/** Evaluate one period candidate. */
function evaluateAt(s, P0) {
  const w = Math.max(1, P0 * 0.03);
  const { P, phase } = refinePeriod(s, P0, w);
  return evaluate(s, P, phase);
}

/** All scored candidates for one axis signal, best first. */
export function analyseAxis(s, minP, maxP) {
  const out = [];
  for (const P0 of periodCandidates(s, minP, maxP)) {
    const r = evaluateAt(s, P0);
    if (r && r.P >= minP * 0.95 && r.P <= maxP * 1.05) out.push(r);
  }
  out.sort((a, b) => b.score - a.score);
  return out;
}

const near = (a, b, tol) => Math.abs(a - b) <= tol * Math.max(a, b);

/** Best square pairing of the two axes of one signal kind (world px). */
function pairAxes(cs, rs, sx, sy, minX, maxX, minY, maxY) {
  const xs = maxX > minX ? analyseAxis(cs, minX, maxX) : [];
  const ys = maxY > minY ? analyseAxis(rs, minY, maxY) : [];
  let best = null;
  const combine = (x, y) => {
    if (!x || !y) return null;
    const px = x.P * sx;
    const py = y.P * sy;
    if (!near(px, py, 0.03)) return null;
    const wx = x.hits / Math.max(0.05, x.resid ?? 1);
    const wy = y.hits / Math.max(0.05, y.resid ?? 1);
    // Few lines can line up by chance: weak contrast needs more of them.
    const zMean = (Math.min(x.z, 40) + Math.min(y.z, 40)) / 2;
    const need = Math.max(6, Math.min(30, 160 / Math.max(1, zMean)));
    const support = Math.min(1, (x.hits + y.hits) / need);
    return { s: Math.sqrt(x.score * y.score) * support, x, y, size: (px * wx + py * wy) / (wx + wy) };
  };
  const consider = (x, y) => {
    const c = combine(x, y);
    if (c && (!best || c.s > best.s)) best = c;
  };
  for (const x of xs.slice(0, 8)) for (const y of ys.slice(0, 8)) consider(x, y);
  // Force each axis's best periods onto the other axis (faint lines in one direction).
  for (const x of xs.slice(0, 3)) consider(x, evaluateAt(rs, (x.P * sx) / sy));
  for (const y of ys.slice(0, 3)) consider(evaluateAt(cs, (y.P * sy) / sx), y);
  // Harmonics: a period of 2 or 3 cells also hits every line it predicts, so
  // prefer a fraction of it whenever that still finds (almost) all its lines.
  for (let round = 0; best && round < 2; round++) {
    let improved = false;
    for (const div of [2, 3]) {
      const px = best.x.P / div;
      const py = best.y.P / div;
      if (px < minX * 0.95 || py < minY * 0.95) continue;
      const c = combine(evaluateAt(cs, px), evaluateAt(rs, py));
      if (c && c.x.coverage >= 0.7 && c.y.coverage >= 0.7 && c.s >= best.s * 0.45) {
        best = { ...c, s: Math.max(c.s, Math.min(best.s, c.s * 1.25)) };
        improved = true;
        break;
      }
    }
    if (!improved) break;
  }
  return best;
}

/**
 * Detect a square grid.
 * @param {Uint8Array} gray  luminance of the analysed image (w x h)
 * @param {object} opts  { width, height } of the ORIGINAL image (world px; default w x h),
 *                       { minCell = 12, maxCell = 400 } in world px
 * @returns {{ found, size, offsetX, offsetY, confidence, axes, ms, suggestion }}
 *   size/offset in world px (offset in [0, size)); `suggestion` is a fallback
 *   cell size from the map's width when no grid is found.
 */
export function detectGrid(gray, w, h, opts = {}) {
  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const t0 = now();
  const W = opts.width ?? w;
  const H = opts.height ?? h;
  const sx = W / w;
  const sy = H / h;
  const minCell = opts.minCell ?? 12;
  const maxCell = opts.maxCell ?? 400;
  const proj = edgeProjections(gray, w, h);
  const suggestion = suggestCell(W);
  let best = null;
  for (const kind of ['ridge', 'grad']) {
    const { x, y, shift } = proj[kind];
    const range = (n, scale) => [Math.max(4, minCell / scale), Math.min(maxCell / scale, (n - 1) / 3)];
    const [minX, maxX] = range(x.length, sx);
    const [minY, maxY] = range(y.length, sy);
    const p = pairAxes(highPass(x), highPass(y), sx, sy, minX, maxX, minY, maxY);
    if (p && (!best || p.s > best.s)) best = { ...p, shift, kind };
    if (best && best.s >= 0.9) break; // clear thin-line grid: skip the gradient pass
  }
  const ms = Math.round(now() - t0);
  if (!best) return { found: false, confidence: 0, size: suggestion.size, offsetX: 0, offsetY: 0, axes: null, ms, suggestion };

  const size = best.size;
  const mod = (v) => ((v % size) + size) % size;
  const offsetX = mod((best.x.o + best.shift) * sx);
  const offsetY = mod((best.y.o + best.shift) * sy);
  const agree = 1 - Math.min(1, Math.abs(best.x.P * sx - best.y.P * sy) / (0.03 * size));
  const confidence = Math.max(0, Math.min(1, best.s * (0.85 + 0.15 * agree)));
  const axis = (a, scale) => ({ size: round2(a.P * scale), coverage: round2(a.coverage), z: round2(a.z), lines: a.lines, resid: a.resid == null ? null : round2(a.resid) });
  return {
    found: confidence >= NO_GRID_CONFIDENCE,
    size: round2(size),
    offsetX: round2(offsetX),
    offsetY: round2(offsetY),
    confidence: round2(confidence),
    kind: best.kind,
    axes: { x: axis(best.x, sx), y: axis(best.y, sy) },
    ms,
    suggestion,
  };
}

/** "Fit the map to N squares wide": cell size for a map width. */
export function fitSquares(width, squares) {
  const n = Math.max(1, Math.round(Number(squares) || 1));
  return { size: round2(width / n), offsetX: 0, offsetY: 0, squares: n };
}

/** Fallback for gridless maps: the default 70 px per square, rounded to whole squares. */
export function suggestCell(width, cell = DEFAULT_CELL) {
  const squares = Math.max(1, Math.round(width / cell));
  return fitSquares(width, squares);
}

/**
 * Manual calibration: a box (world px, any corner order) covering cols x rows
 * cells. Returns { size, offsetX, offsetY, sizeX, sizeY, mismatch }.
 */
export function gridFromBox(box, cols = 1, rows = 1) {
  const x0 = Math.min(box.x0, box.x1);
  const y0 = Math.min(box.y0, box.y1);
  const sizeX = Math.abs(box.x1 - box.x0) / Math.max(1, cols);
  const sizeY = Math.abs(box.y1 - box.y0) / Math.max(1, rows);
  const size = (sizeX + sizeY) / 2;
  if (!(size > 0)) return null;
  const mod = (v) => ((v % size) + size) % size;
  return {
    size: round2(size),
    offsetX: round2(mod(x0)),
    offsetY: round2(mod(y0)),
    sizeX: round2(sizeX),
    sizeY: round2(sizeY),
    mismatch: round2(Math.abs(sizeX - sizeY) / size),
  };
}

function round2(v) {
  return Math.round(v * 100) / 100;
}

// ------------------------------------------------------------- worker mode
// `new Worker('/js/modules/gridcal-detect.js', { type: 'module' })`, then post
// { id, gray, w, h, width, height } (gray is transferred) and get back
// { id, result } or { id, error }.
if (typeof self !== 'undefined' && typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  self.onmessage = (ev) => {
    const { id, gray, w, h, width, height } = ev.data ?? {};
    try {
      self.postMessage({ id, result: detectGrid(gray, w, h, { width, height }) });
    } catch (err) {
      self.postMessage({ id, error: String(err?.message ?? err) });
    }
  };
}
