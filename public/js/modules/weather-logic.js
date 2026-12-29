// Weather & atmosphere (F-054): pure logic shared by the server module, the
// client renderer and node:test (no DOM, no Node APIs).
//
// A scene's weather:
//   { effects: [{ type, intensity }], wind, windSpeed, tint, tintStrength,
//     lightning, thunder, seed, preset }
//   effects    up to 3 distinct particle/shader-like effects (EFFECTS)
//   wind       direction the wind blows TOWARDS, degrees on screen (0 = right, 90 = down)
//   windSpeed  0..1 (drift speed of snow, fog, leaves, sand; rain is always fast)
//   tint       colour grade (TINTS), tintStrength 0..1
//   lightning  storm flashes; thunder = also play a thunderclap (local synth SFX)
//   seed       32-bit int: lightning strikes are a pure function of (seed, server time),
//              so every client flashes at the same moment without any extra traffic.

export const EFFECTS = ['rain', 'snow', 'fog', 'embers', 'ash', 'leaves', 'caustics', 'sandstorm'];
export const EFFECT_LABELS = {
  rain: 'Rain', snow: 'Snow', fog: 'Fog / mist', embers: 'Embers', ash: 'Ash',
  leaves: 'Falling leaves', caustics: 'Underwater caustics', sandstorm: 'Sandstorm',
};
export const TINTS = ['none', 'dawn', 'dusk', 'night', 'eerie', 'underwater'];
export const TINT_LABELS = { none: 'None', dawn: 'Dawn', dusk: 'Dusk', night: 'Night', eerie: 'Eerie', underwater: 'Deep water' };
/** CSS colour + blend mode of each grade (applied by one blended div: no per-frame cost). */
export const TINT_STYLES = {
  dawn: { color: '#ffb48a', blend: 'soft-light' },
  dusk: { color: '#b0577a', blend: 'multiply' },
  night: { color: '#22345e', blend: 'multiply' },
  eerie: { color: '#5aa477', blend: 'multiply' },
  underwater: { color: '#2b7f99', blend: 'multiply' },
};

export const LIMITS = { effects: 3, scenes: 60 };

/** Ambience pairing: built-in audio loops (F-018 synth ids) a preset adds to the scene's mix. */
export const PRESETS = {
  clear: { label: 'Clear', effects: [], tint: 'none', ambience: [] },
  rain: { label: 'Rain', effects: [{ type: 'rain', intensity: 0.55 }], wind: 100, windSpeed: 0.3, ambience: [{ trackId: 'synth:rain', volume: 0.7 }] },
  storm: {
    label: 'Storm', effects: [{ type: 'rain', intensity: 1 }, { type: 'fog', intensity: 0.25 }], wind: 118, windSpeed: 0.75,
    tint: 'night', tintStrength: 0.35, lightning: true, thunder: true,
    ambience: [{ trackId: 'synth:rain', volume: 0.85 }, { trackId: 'synth:wind', volume: 0.45 }],
  },
  snow: { label: 'Snowfall', effects: [{ type: 'snow', intensity: 0.5 }], wind: 100, windSpeed: 0.15, ambience: [] },
  blizzard: {
    label: 'Blizzard', effects: [{ type: 'snow', intensity: 1 }, { type: 'fog', intensity: 0.4 }], wind: 160, windSpeed: 0.85,
    tint: 'night', tintStrength: 0.15, ambience: [{ trackId: 'synth:wind', volume: 0.8 }],
  },
  mist: { label: 'Morning mist', effects: [{ type: 'fog', intensity: 0.6 }], wind: 20, windSpeed: 0.15, tint: 'dawn', tintStrength: 0.4, ambience: [] },
  embers: { label: 'Embers', effects: [{ type: 'embers', intensity: 0.6 }], wind: 290, windSpeed: 0.3, tint: 'dusk', tintStrength: 0.3, ambience: [{ trackId: 'synth:fire', volume: 0.6 }] },
  ashfall: {
    label: 'Ashfall', effects: [{ type: 'ash', intensity: 0.65 }, { type: 'fog', intensity: 0.2 }], wind: 80, windSpeed: 0.25,
    tint: 'eerie', tintStrength: 0.25, ambience: [{ trackId: 'synth:wind', volume: 0.35 }],
  },
  autumn: { label: 'Autumn leaves', effects: [{ type: 'leaves', intensity: 0.5 }], wind: 30, windSpeed: 0.45, tint: 'dusk', tintStrength: 0.12, ambience: [{ trackId: 'synth:wind', volume: 0.3 }] },
  underwater: { label: 'Underwater', effects: [{ type: 'caustics', intensity: 0.7 }], wind: 70, windSpeed: 0.2, tint: 'underwater', tintStrength: 0.5, ambience: [{ trackId: 'synth:ocean', volume: 0.45 }] },
  sandstorm: { label: 'Sandstorm', effects: [{ type: 'sandstorm', intensity: 0.8 }], wind: 10, windSpeed: 0.9, tint: 'dusk', tintStrength: 0.2, ambience: [{ trackId: 'synth:wind', volume: 0.9 }] },
  night: { label: 'Night', effects: [], tint: 'night', tintStrength: 0.55, ambience: [{ trackId: 'synth:night', volume: 0.5 }] },
  eerie: { label: 'Eerie', effects: [{ type: 'fog', intensity: 0.45 }], wind: 200, windSpeed: 0.1, tint: 'eerie', tintStrength: 0.45, ambience: [{ trackId: 'synth:dungeon', volume: 0.5 }] },
};

export const DEFAULTS = Object.freeze({ wind: 100, windSpeed: 0.3, tint: 'none', tintStrength: 0.4, lightning: false, thunder: true });

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const round3 = (v) => Math.round(v * 1000) / 1000;
const num = (v, lo, hi, fallback) => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? clamp(n, lo, hi) : fallback;
};

/**
 * Validate a weather payload (client input or an archive) on top of `base`.
 * Unknown effect types / tints / presets call `fail(message)` (which should throw);
 * numbers are clamped. Returns a fresh object without seed/preset bookkeeping
 * unless given in `base`.
 */
export function cleanWeather(input, { base = null, fail = (m) => { throw new Error(m); } } = {}) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  let preset = null;
  if (src.preset != null) {
    if (typeof src.preset !== 'string' || !Object.hasOwn(PRESETS, src.preset)) fail('Unknown weather preset');
    preset = src.preset;
  }
  const p = preset ? PRESETS[preset] : null;
  const from = p ? { ...DEFAULTS, ...p } : { ...DEFAULTS, ...(base ?? {}) };
  const out = {
    effects: [],
    wind: Math.round(num(src.wind, -1e6, 1e6, from.wind)) % 360,
    windSpeed: round3(num(src.windSpeed, 0, 1, from.windSpeed)),
    tint: from.tint,
    tintStrength: round3(num(src.tintStrength, 0, 1, from.tintStrength)),
    lightning: src.lightning === undefined ? !!from.lightning : src.lightning === true,
    thunder: src.thunder === undefined ? from.thunder !== false : src.thunder === true,
    preset: preset ?? (src.effects !== undefined || src.tint !== undefined ? null : base?.preset ?? null),
  };
  if (out.wind < 0) out.wind += 360;
  if (src.tint !== undefined) {
    if (!TINTS.includes(src.tint)) fail('Unknown colour grade');
    out.tint = src.tint;
  }
  const effects = src.effects !== undefined ? src.effects : from.effects ?? [];
  if (!Array.isArray(effects)) fail('effects must be a list');
  const seen = new Set();
  for (const e of effects) {
    const type = e && typeof e === 'object' ? e.type : e;
    if (!EFFECTS.includes(type)) fail('Unknown weather effect');
    if (seen.has(type)) continue;
    if (seen.size >= LIMITS.effects) fail(`At most ${LIMITS.effects} effects at once`);
    seen.add(type);
    out.effects.push({ type, intensity: round3(num(e?.intensity, 0.05, 1, 0.5)) });
  }
  return out;
}

/** Is there anything to draw? */
export const isActive = (w) => !!w && (w.effects?.length > 0 || (w.tint && w.tint !== 'none' && w.tintStrength > 0) || !!w.lightning);

// ------------------------------------------------------------- lightning

/** Deterministic 32-bit hash -> [0, 1). */
export function hash01(seed, n, salt = 0) {
  let h = (seed ^ Math.imul(n | 0, 0x9e3779b1) ^ Math.imul(salt + 1, 0x85ebca6b)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b) >>> 0;
  h = (h ^ (h >>> 16)) >>> 0;
  return h / 4294967296;
}

export const STRIKE_SLOT_MS = 2500;

/** Chance of a strike per slot: rain (or any effect) intensity makes storms busier. */
export function strikeRate(w) {
  if (!w?.lightning) return 0;
  const storm = Math.max(0, ...(w.effects ?? []).map((e) => (e.type === 'rain' || e.type === 'sandstorm' ? e.intensity : e.intensity * 0.5)));
  return clamp(0.12 + 0.4 * storm, 0, 0.6);
}

/**
 * Lightning strikes with `at` in [fromMs, toMs) (server ms). At most one per
 * 2.5 s slot, so flashes never exceed the WCAG three-flashes-per-second limit.
 *   { n, at, power (0.35..0.8), thunderAt, volume }
 */
export function strikesBetween(w, fromMs, toMs) {
  const rate = strikeRate(w);
  const out = [];
  if (!rate || !(toMs > fromMs)) return out;
  const seed = (w.seed ?? 0) | 0;
  const first = Math.floor(fromMs / STRIKE_SLOT_MS) - 1;
  const last = Math.floor(toMs / STRIKE_SLOT_MS);
  for (let n = Math.max(first, last - 400); n <= last; n++) {
    if (hash01(seed, n, 0) >= rate) continue;
    const at = n * STRIKE_SLOT_MS + Math.floor(hash01(seed, n, 1) * STRIKE_SLOT_MS * 0.8);
    if (at < fromMs || at >= toMs) continue;
    const delay = 350 + hash01(seed, n, 3) * 2600; // light travels faster than sound
    out.push({ n, at, power: round3(0.35 + 0.45 * hash01(seed, n, 2)), thunderAt: at + Math.round(delay), volume: round3(clamp(1 - delay / 4200, 0.3, 1)) });
  }
  return out;
}

/** Flash brightness `dt` ms after a strike: a bright flicker, a dip, a second flicker, a fade. */
export function flashAlpha(dt, power = 0.6) {
  if (dt < 0 || dt >= 700) return 0;
  if (dt < 70) return power;
  if (dt < 140) return power * 0.25;
  if (dt < 220) return power * 0.8;
  return power * 0.8 * (1 - (dt - 220) / 480);
}

// ------------------------------------------------------- render budgets

/** Particles per 1920x1080 screen at intensity 1 (scaled by area, intensity and quality). */
export const BASE_COUNTS = { rain: 900, snow: 520, fog: 14, embers: 140, ash: 320, leaves: 46, caustics: 0, sandstorm: 700 };
export const TIER_QUALITY = { high: 1, mid: 0.6, low: 0.35 };
export const TIER_SCALE = { high: 1, mid: 0.75, low: 0.5 }; // overlay canvas resolution vs CSS px

/** How many particles to keep for an effect on a w x h CSS px screen. */
export function particleCount(type, intensity, w, h, quality = 1) {
  const base = BASE_COUNTS[type] ?? 0;
  if (!base) return 0;
  const area = clamp((w * h) / (1920 * 1080), 0.15, 2.5);
  const min = type === 'fog' ? 4 : type === 'leaves' ? 6 : 12;
  return Math.max(min, Math.round(base * clamp(intensity, 0, 1) * area * clamp(quality, 0.1, 1)));
}

/**
 * Adaptive quality: keep the mean draw time under `budgetMs`. Returns the new
 * quality multiplier (cap = the device tier's quality).
 */
export function adaptQuality(current, meanMs, cap, { budgetMs = 1, floor = 0.2 } = {}) {
  if (meanMs > budgetMs * 1.4) return Math.max(floor, round3(current * 0.8));
  if (meanMs < budgetMs * 0.5) return Math.min(cap, round3(current * 1.05 + 0.01));
  return Math.min(cap, current);
}

/** Wind direction as a unit vector (screen space). */
export function windVector(deg) {
  const a = ((Number(deg) || 0) * Math.PI) / 180;
  return { x: Math.cos(a), y: Math.sin(a) };
}

/** Per-user preference resolution: 'auto' follows prefers-reduced-motion. */
export function effectiveMode(pref, reducedMotion) {
  if (pref === 'off') return 'off';
  if (pref === 'reduced') return 'static';
  if (pref === 'full') return 'full';
  return reducedMotion ? 'static' : 'full';
}
