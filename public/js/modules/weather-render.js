// Weather & atmosphere (F-054): the particle renderer. Draws in screen space
// into the board's context from an UNCACHED board layer (weather.js), so an
// animated sky re-draws only that layer (requestRender('weather')): cached
// bands are just copied, and nothing runs while no effect is animating.
//
//   const r = createWeatherRenderer();
//   r.set(weather);                       // or null
//   r.resize(cssW, cssH);                 // screen size in CSS px (particle budgets)
//   r.draw(g, { dt, now, serverNow, clip, view, dpr, animate, tint }) -> ms spent
//
// Particles live in typed arrays and wrap around the screen; panning the map
// shifts them by the camera delta (with depth parallax) so the weather feels
// attached to the world. Everything is batched: one path per effect and depth
// band, sprites pre-rendered once, the colour grade is one blended fill.

import { particleCount, windVector, strikesBetween, flashAlpha, TINT_STYLES } from './weather-logic.js';

const TAU = Math.PI * 2;
const SOFT = 3; // soft effects render at 1/3 resolution
const rand = (a, b) => a + Math.random() * (b - a);

function canvas2d(w, h) {
  const c = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h });
  return { c, g: c.getContext('2d') };
}

// ---------------------------------------------------------------- sprites
// Built lazily, once per page.
const sprites = {};

function fogSprite(color = '220,224,230') {
  const key = `fog:${color}`;
  if (sprites[key]) return sprites[key];
  const S = 256;
  const { c, g } = canvas2d(S, S);
  // A lumpy puff: a few overlapping soft discs (no per-pixel noise needed once blurred by scale).
  for (let i = 0; i < 9; i++) {
    const x = S / 2 + rand(-50, 50);
    const y = S / 2 + rand(-40, 40);
    const r = rand(55, 105);
    const grad = g.createRadialGradient(x, y, 0, x, y, r);
    grad.addColorStop(0, `rgba(${color},0.34)`);
    grad.addColorStop(0.6, `rgba(${color},0.14)`);
    grad.addColorStop(1, `rgba(${color},0)`);
    g.fillStyle = grad;
    g.fillRect(0, 0, S, S);
  }
  return (sprites[key] = c);
}

function emberSprite() {
  if (sprites.ember) return sprites.ember;
  const S = 32;
  const { c, g } = canvas2d(S, S);
  const grad = g.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
  grad.addColorStop(0, 'rgba(255,240,190,1)');
  grad.addColorStop(0.18, 'rgba(255,170,60,0.95)');
  grad.addColorStop(0.45, 'rgba(230,80,20,0.35)');
  grad.addColorStop(1, 'rgba(200,40,0,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, S, S);
  return (sprites.ember = c);
}

const LEAF_COLORS = ['#b5651d', '#d08a2e', '#8f3b1b', '#a7a23a', '#c9532a'];
function leafSprites() {
  if (sprites.leaves) return sprites.leaves;
  sprites.leaves = LEAF_COLORS.map((color) => {
    const S = 32;
    const { c, g } = canvas2d(S, S);
    g.translate(S / 2, S / 2);
    g.fillStyle = color;
    g.beginPath();
    g.moveTo(-12, 0);
    g.quadraticCurveTo(-2, -9, 12, 0);
    g.quadraticCurveTo(-2, 9, -12, 0);
    g.fill();
    g.strokeStyle = 'rgba(60,30,10,0.55)';
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(-13, 0);
    g.lineTo(10, 0);
    g.stroke();
    return c;
  });
  return sprites.leaves;
}

/**
 * Tileable caustic network: brightness where the distances to the two nearest
 * of N wrapping feature points are almost equal (Voronoi edges), softened.
 */
function causticTile() {
  if (sprites.caustic) return sprites.caustic;
  const S = 192;
  const N = 14;
  const pts = Array.from({ length: N }, () => [Math.random() * S, Math.random() * S]);
  const { c, g } = canvas2d(S, S);
  const img = g.createImageData(S, S);
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      let d1 = Infinity;
      let d2 = Infinity;
      for (const [px, py] of pts) {
        let dx = Math.abs(x - px);
        let dy = Math.abs(y - py);
        if (dx > S / 2) dx = S - dx;
        if (dy > S / 2) dy = S - dy;
        const d = dx * dx + dy * dy;
        if (d < d1) {
          d2 = d1;
          d1 = d;
        } else if (d < d2) d2 = d;
      }
      const edge = Math.sqrt(d2) - Math.sqrt(d1); // 0 on a cell edge
      const v = Math.max(0, 1 - edge / 7) ** 2.2;
      const i = (y * S + x) * 4;
      img.data[i] = 190;
      img.data[i + 1] = 245;
      img.data[i + 2] = 255;
      img.data[i + 3] = Math.round(v * 255);
    }
  }
  g.putImageData(img, 0, 0);
  return (sprites.caustic = c);
}

// -------------------------------------------------------------- particles

function makePool(n) {
  return { n, x: new Float32Array(n), y: new Float32Array(n), z: new Float32Array(n), p: new Float32Array(n), life: new Float32Array(n), k: new Uint8Array(n) };
}

function seedPool(pool, w, h, zMin = 0.35, zMax = 1) {
  for (let i = 0; i < pool.n; i++) {
    pool.x[i] = Math.random() * w;
    pool.y[i] = Math.random() * h;
    pool.z[i] = rand(zMin, zMax);
    pool.p[i] = Math.random() * TAU;
    pool.life[i] = Math.random();
    pool.k[i] = (Math.random() * 255) | 0;
  }
}

/** Keep x/y inside [-m, w+m) by wrapping. */
function wrap(pool, i, w, h, m) {
  const W = w + 2 * m;
  const H = h + 2 * m;
  if (pool.x[i] < -m) pool.x[i] += W;
  else if (pool.x[i] >= w + m) pool.x[i] -= W;
  if (pool.y[i] < -m) pool.y[i] += H;
  else if (pool.y[i] >= h + m) pool.y[i] -= H;
}

// ------------------------------------------------------------- the effects
// Each: margin (px around the screen a particle may be in), zRange, step(pool, ctx), draw(g, pool, ctx).

const EFFECTS = {
  rain: {
    margin: 40,
    step(P, c) {
      const sp = 950 + 500 * c.intensity;
      for (let i = 0; i < P.n; i++) {
        const z = P.z[i];
        P.x[i] += c.dir.x * sp * z * c.dt;
        P.y[i] += c.dir.y * sp * z * c.dt;
        wrap(P, i, c.w, c.h, 40);
      }
    },
    draw(g, P, c) {
      const len = (14 + 22 * c.intensity) * c.unit;
      for (const [lo, hi, alpha, width] of [[0, 0.66, 0.2, 1], [0.66, 2, 0.34, 1.35]]) {
        g.beginPath();
        for (let i = 0; i < P.n; i++) {
          const z = P.z[i];
          if (z < lo || z >= hi) continue;
          g.moveTo(P.x[i], P.y[i]);
          g.lineTo(P.x[i] - c.dir.x * len * z, P.y[i] - c.dir.y * len * z);
        }
        g.strokeStyle = `rgba(190,205,235,${alpha})`;
        g.lineWidth = width * c.unit;
        g.stroke();
      }
      // Splashes on the ground in heavy rain: short-lived rings at the drops' heads.
      if (c.intensity > 0.55) {
        g.beginPath();
        const every = Math.max(6, Math.round(28 - 18 * c.intensity));
        for (let i = 0; i < P.n; i += every) {
          const life = (c.t * 0.0024 + P.p[i]) % 1;
          const r = (1 + life * 5) * c.unit;
          const x = (P.k[i] / 255) * c.w;
          const y = ((P.p[i] / TAU) * c.h + i * 7.3) % c.h;
          g.moveTo(x + r, y);
          g.arc(x, y, r, 0, TAU);
        }
        g.strokeStyle = 'rgba(200,215,240,0.16)';
        g.lineWidth = c.unit;
        g.stroke();
      }
    },
  },

  snow: {
    margin: 12,
    step(P, c) {
      const sp = 22 + 210 * c.windSpeed;
      const perp = { x: -c.dir.y, y: c.dir.x };
      for (let i = 0; i < P.n; i++) {
        const z = P.z[i];
        const sway = Math.sin(c.t * 0.0013 * (0.6 + z) + P.p[i]) * 22 * z;
        P.x[i] += (c.dir.x * sp * z + perp.x * sway) * c.dt;
        P.y[i] += (c.dir.y * sp * z + perp.y * sway) * c.dt;
        wrap(P, i, c.w, c.h, 12);
      }
    },
    draw(g, P, c) {
      for (const [lo, hi, alpha] of [[0, 0.7, 0.55], [0.7, 2, 0.9]]) {
        g.beginPath();
        for (let i = 0; i < P.n; i++) {
          const z = P.z[i];
          if (z < lo || z >= hi) continue;
          const r = (0.7 + 2.1 * z) * c.unit;
          g.moveTo(P.x[i] + r, P.y[i]);
          g.arc(P.x[i], P.y[i], r, 0, TAU);
        }
        g.fillStyle = `rgba(250,252,255,${alpha})`;
        g.fill();
      }
    },
  },

  fog: {
    margin: 420,
    zRange: [0.5, 1],
    step(P, c) {
      const sp = 5 + 55 * c.windSpeed;
      for (let i = 0; i < P.n; i++) {
        P.x[i] += c.dir.x * sp * (0.4 + P.z[i]) * c.dt;
        P.y[i] += c.dir.y * sp * (0.4 + P.z[i]) * c.dt;
        wrap(P, i, c.w, c.h, 420);
      }
    },
    draw(g, P, c) {
      const tan = c.type === 'sandfog';
      const sprite = fogSprite(tan ? '205,170,110' : '220,224,230');
      g.fillStyle = tan ? `rgba(196,160,104,${0.06 + 0.16 * c.intensity})` : `rgba(210,215,222,${0.035 + 0.06 * c.intensity})`;
      g.fillRect(0, 0, c.w, c.h);
      const base = (tan ? 0.3 : 0.18) + 0.42 * c.intensity;
      for (let i = 0; i < P.n; i++) {
        const s = (380 + 520 * P.z[i]) * c.unit * 1.4;
        g.globalAlpha = Math.min(1, base * (0.7 + 0.3 * Math.sin(c.t * 0.00025 + P.p[i])));
        g.drawImage(sprite, P.x[i] - s / 2, P.y[i] - s / 2, s, s);
      }
      g.globalAlpha = 1;
    },
  },

  embers: {
    margin: 20,
    step(P, c) {
      const sp = 14 + 90 * c.windSpeed;
      const perp = { x: -c.dir.y, y: c.dir.x };
      for (let i = 0; i < P.n; i++) {
        const swirl = Math.sin(c.t * 0.0021 + P.p[i] * 3) * 26;
        P.x[i] += (c.dir.x * sp + perp.x * swirl) * P.z[i] * c.dt;
        P.y[i] += (c.dir.y * sp + perp.y * swirl) * P.z[i] * c.dt;
        P.life[i] += c.dt / (2.5 + (P.k[i] / 255) * 3);
        if (P.life[i] >= 1) {
          P.life[i] = 0;
          P.x[i] = Math.random() * c.w;
          P.y[i] = Math.random() * c.h;
        }
        wrap(P, i, c.w, c.h, 20);
      }
    },
    draw(g, P, c) {
      const sprite = emberSprite();
      g.globalCompositeOperation = 'lighter';
      for (let i = 0; i < P.n; i++) {
        const life = P.life[i];
        const fade = Math.min(1, life * 6, (1 - life) * 3);
        const flicker = 0.55 + 0.45 * Math.sin(c.t * 0.013 + P.p[i] * 7);
        g.globalAlpha = Math.max(0, fade * flicker * (0.5 + 0.5 * c.intensity));
        const s = (5 + 9 * P.z[i]) * c.unit;
        g.drawImage(sprite, P.x[i] - s / 2, P.y[i] - s / 2, s, s);
      }
      g.globalAlpha = 1;
      g.globalCompositeOperation = 'source-over';
    },
  },

  ash: {
    margin: 10,
    step(P, c) {
      const sp = 12 + 120 * c.windSpeed;
      const perp = { x: -c.dir.y, y: c.dir.x };
      for (let i = 0; i < P.n; i++) {
        const z = P.z[i];
        const sway = Math.sin(c.t * 0.0017 * (0.5 + z) + P.p[i]) * 30 * z;
        P.x[i] += (c.dir.x * sp * z + perp.x * sway) * c.dt;
        P.y[i] += (c.dir.y * sp * z + perp.y * sway) * c.dt;
        wrap(P, i, c.w, c.h, 10);
      }
    },
    draw(g, P, c) {
      for (const [light, color] of [[0, 'rgba(52,48,46,0.62)'], [1, 'rgba(205,198,190,0.5)']]) {
        g.beginPath();
        for (let i = 0; i < P.n; i++) {
          if ((P.k[i] & 1) !== light) continue;
          const s = (1 + 1.8 * P.z[i]) * c.unit;
          const flat = 0.45 + 0.55 * Math.abs(Math.sin(c.t * 0.003 + P.p[i])); // tumbling flakes
          g.rect(P.x[i], P.y[i], s, s * flat);
        }
        g.fillStyle = color;
        g.fill();
      }
    },
  },

  leaves: {
    margin: 30,
    step(P, c) {
      const sp = 35 + 170 * c.windSpeed;
      const perp = { x: -c.dir.y, y: c.dir.x };
      for (let i = 0; i < P.n; i++) {
        const z = P.z[i];
        const sway = Math.sin(c.t * 0.0019 + P.p[i]) * 40;
        P.x[i] += (c.dir.x * sp * (0.6 + 0.4 * z) + perp.x * sway) * c.dt;
        P.y[i] += (c.dir.y * sp * (0.6 + 0.4 * z) + perp.y * sway) * c.dt;
        wrap(P, i, c.w, c.h, 30);
      }
    },
    draw(g, P, c) {
      const leaves = leafSprites();
      const base = g.getTransform();
      for (let i = 0; i < P.n; i++) {
        const s = (0.45 + 0.5 * P.z[i]) * c.unit;
        const rot = P.p[i] + c.t * 0.0012 * ((P.k[i] & 1) ? 1 : -1);
        const flip = Math.cos(c.t * 0.0035 + P.p[i] * 2); // tumbling: the leaf turns edge-on
        const cos = Math.cos(rot) * s;
        const sin = Math.sin(rot) * s;
        g.setTransform(base.a * cos * flip, base.a * sin * flip, -base.a * sin, base.a * cos, base.a * P.x[i] + base.e, base.d * P.y[i] + base.f);
        g.globalAlpha = 0.9;
        g.drawImage(leaves[P.k[i] % leaves.length], -16, -16);
      }
      g.setTransform(base);
      g.globalAlpha = 1;
    },
  },

  sandstorm: {
    margin: 30,
    step(P, c) {
      const sp = 520 + 620 * c.windSpeed;
      for (let i = 0; i < P.n; i++) {
        const z = P.z[i];
        const wobble = Math.sin(c.t * 0.004 + P.p[i]) * 40;
        P.x[i] += (c.dir.x * sp * z - c.dir.y * wobble) * c.dt;
        P.y[i] += (c.dir.y * sp * z + c.dir.x * wobble) * c.dt;
        wrap(P, i, c.w, c.h, 30);
      }
    },
    draw(g, P, c) {
      const len = (6 + 12 * c.intensity) * c.unit;
      g.beginPath();
      for (let i = 0; i < P.n; i++) {
        g.moveTo(P.x[i], P.y[i]);
        g.lineTo(P.x[i] - c.dir.x * len * P.z[i], P.y[i] - c.dir.y * len * P.z[i]);
      }
      g.strokeStyle = 'rgba(214,180,120,0.42)';
      g.lineWidth = 1.2 * c.unit;
      g.stroke();
    },
  },
};

export function createWeatherRenderer() {
  let weather = null;
  let w = 0;
  let h = 0;
  let quality = 1;
  const pools = new Map(); // effect type -> pool
  let lastView = null;
  const thunderPlayed = new Set();
  let patternCache = null;
  let soft = null; // { c, g } low-resolution canvas for fog/caustics/haze

  function rebuild() {
    const want = new Map();
    for (const e of weather?.effects ?? []) {
      if (e.type === 'caustics') continue;
      want.set(e.type, particleCount(e.type, e.intensity, w, h, quality));
      if (e.type === 'sandstorm') want.set('sandfog', Math.max(4, Math.round(particleCount('fog', e.intensity, w, h, quality) * 0.6)));
    }
    for (const type of [...pools.keys()]) if (!want.has(type)) pools.delete(type);
    for (const [type, n] of want) {
      const old = pools.get(type);
      if (old && old.n === n) continue;
      const pool = makePool(n);
      const fx = EFFECTS[type === 'sandfog' ? 'fog' : type];
      const m = fx.margin;
      seedPool(pool, w + 2 * m, h + 2 * m, ...(fx.zRange ?? [0.35, 1]));
      for (let i = 0; i < n; i++) {
        pool.x[i] -= m;
        pool.y[i] -= m;
      }
      // Keep the old particles' positions where possible (no visible pop when the count changes).
      if (old) {
        const k = Math.min(old.n, n);
        pool.x.set(old.x.subarray(0, k));
        pool.y.set(old.y.subarray(0, k));
        pool.z.set(old.z.subarray(0, k));
        pool.p.set(old.p.subarray(0, k));
      }
      pools.set(type, pool);
    }
  }

  function drawCaustics(g, e, c) {
    const tile = causticTile();
    patternCache ??= g.createPattern(tile, 'repeat'); // created on the soft canvas' context
    const pat = patternCache;
    if (!pat) return;
    g.globalCompositeOperation = 'lighter';
    const drift = c.t * 0.012 * (0.4 + c.windSpeed);
    const layers = [[1.6 * c.unit, 1, 0.9], [2.3 * c.unit, -0.6, 0.7]];
    for (const [scale, dirK, alphaK] of layers) {
      const ox = (c.view?.x ?? 0) * 0.85 + c.dir.x * drift * dirK + Math.sin(c.t * 0.0004) * 14;
      const oy = (c.view?.y ?? 0) * 0.85 + c.dir.y * drift * dirK + Math.cos(c.t * 0.00033) * 14;
      pat.setTransform?.(new DOMMatrix([scale, 0, 0, scale, ox, oy]));
      g.globalAlpha = (0.06 + 0.17 * e.intensity) * alphaK;
      g.fillStyle = pat;
      g.fillRect(0, 0, c.w, c.h);
    }
    g.globalAlpha = 1;
    g.globalCompositeOperation = 'source-over';
  }

  const api = {
    get pools() {
      return pools;
    },
    set(next) {
      weather = next;
      rebuild();
    },
    resize(cssW, cssH) {
      const nw = Math.max(1, Math.round(cssW));
      const nh = Math.max(1, Math.round(cssH));
      if (nw !== w || nh !== h) {
        w = nw;
        h = nh;
        pools.clear();
        rebuild();
      }
    },
    setQuality(q) {
      if (Math.abs(q - quality) < 0.02) return;
      quality = q;
      rebuild();
    },
    get quality() {
      return quality;
    },
    /**
     * One frame. `clip` = map rectangle in CSS px (weather only over the map), `view` = board view.
     * animate=false draws a still picture (reduced motion). Returns the time spent (ms).
     * onThunder(volume) is called when a strike's thunder is due.
     */
    draw(g, { dt = 0, now = performance.now(), serverNow = Date.now(), clip, view, dpr = 1, animate = true, onThunder = null }) {
      const t0 = performance.now();
      if (!weather || !clip || clip.w <= 0 || clip.h <= 0) return 0;
      // The camera moved: shift particles so the weather sticks to the map (depth parallax).
      if (view && lastView && (view.x !== lastView.x || view.y !== lastView.y)) {
        const dx = view.x - lastView.x;
        const dy = view.y - lastView.y;
        if (Math.abs(dx) < w && Math.abs(dy) < h) {
          for (const [type, P] of pools) {
            const m = EFFECTS[type === 'sandfog' ? 'fog' : type].margin;
            for (let i = 0; i < P.n; i++) {
              P.x[i] += dx * (0.55 + 0.45 * P.z[i]);
              P.y[i] += dy * (0.55 + 0.45 * P.z[i]);
              wrap(P, i, w, h, m);
            }
          }
        }
      }
      lastView = view ? { x: view.x, y: view.y } : null;

      g.save();
      g.setTransform(dpr, 0, 0, dpr, 0, 0); // screen space (CSS px)
      g.beginPath();
      g.rect(clip.x, clip.y, clip.w, clip.h);
      g.clip();
      const dir = windVector(weather.wind);
      const unit = Math.max(0.6, Math.min(1.8, h / 1080)) ** 0.5; // sizes follow the screen a little
      const base = { dt: animate ? Math.min(0.1, dt) : 0, t: now, w, h, dir, windSpeed: weather.windSpeed ?? 0.3, unit, view };
      // Draw order: caustics/fog low, then particles, rain on top. The soft, fill-heavy
      // effects (caustics, fog, sand haze) are drawn at 1/SOFT resolution into one
      // offscreen canvas and blitted once: a fraction of the fill cost, same look.
      const byType = new Map((weather.effects ?? []).map((e) => [e.type, e]));
      if (byType.has('sandstorm')) byType.set('sandfog', byType.get('sandstorm'));
      const softTypes = ['caustics', 'fog', 'sandfog'].filter((t) => byType.has(t));
      if (softTypes.length) {
        const sw = Math.max(1, Math.ceil(w / SOFT));
        const sh = Math.max(1, Math.ceil(h / SOFT));
        if (!soft || soft.c.width !== sw || soft.c.height !== sh) {
          soft = canvas2d(sw, sh);
          patternCache = null;
        }
        const sg = soft.g;
        sg.setTransform(1, 0, 0, 1, 0, 0);
        sg.clearRect(0, 0, sw, sh);
        sg.setTransform(1 / SOFT, 0, 0, 1 / SOFT, 0, 0);
        for (const type of softTypes) {
          const e = byType.get(type);
          const c = { ...base, intensity: e.intensity, type };
          if (type === 'caustics') {
            drawCaustics(sg, e, { ...c, t: animate ? now : 0 });
            continue;
          }
          const P = pools.get(type);
          if (!P) continue;
          if (base.dt > 0) EFFECTS.fog.step(P, c);
          EFFECTS.fog.draw(sg, P, c);
        }
        g.drawImage(soft.c, 0, 0, sw * SOFT, sh * SOFT);
      }
      for (const type of ['sandstorm', 'ash', 'embers', 'snow', 'leaves', 'rain']) {
        const e = byType.get(type);
        if (!e) continue;
        const c = { ...base, intensity: e.intensity, type };
        const P = pools.get(type);
        if (!P) continue;
        const fx = EFFECTS[type];
        if (base.dt > 0) fx.step(P, c);
        fx.draw(g, P, c);
      }
      // Lightning (never in reduced motion: flashing is a photosensitivity risk).
      if (animate && weather.lightning) {
        let flash = 0;
        for (const s of strikesBetween(weather, serverNow - 4000, serverNow + 1)) {
          if (s.at <= serverNow) flash = Math.max(flash, flashAlpha(serverNow - s.at, s.power));
          if (onThunder && weather.thunder && s.thunderAt <= serverNow && serverNow - s.thunderAt < 1200 && !thunderPlayed.has(s.n)) {
            thunderPlayed.add(s.n);
            if (thunderPlayed.size > 64) thunderPlayed.delete(thunderPlayed.values().next().value);
            onThunder(s.volume);
          }
        }
        if (flash > 0) {
          g.fillStyle = `rgba(226,234,255,${(flash * 0.8).toFixed(3)})`;
          g.fillRect(clip.x, clip.y, clip.w, clip.h);
        }
      }
      g.restore();
      return performance.now() - t0;
    },
    /** The colour grade: one blended fill over the map (drawn under the particles). */
    drawTint(g, { clip, dpr = 1 }) {
      const style = weather && weather.tint !== 'none' && weather.tintStrength > 0 ? TINT_STYLES[weather.tint] : null;
      if (!style || !clip) return;
      g.save();
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.globalCompositeOperation = style.blend;
      g.globalAlpha = Math.min(0.9, weather.tintStrength);
      g.fillStyle = style.color;
      g.fillRect(clip.x, clip.y, clip.w, clip.h);
      g.restore();
    },
    /** Remember thunder already heard (e.g. strikes before a reconnect) without playing it. */
    primeThunder(serverNow) {
      for (const s of strikesBetween(weather, serverNow - 4000, serverNow + 1)) thunderPlayed.add(s.n);
    },
  };
  return api;
}
