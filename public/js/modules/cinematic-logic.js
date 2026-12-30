// Cinematic mode (F-055): pure timeline logic shared by the server module, the
// client player and node:test (no DOM, no Node APIs).
//
// A cinematic script:
//   { id, name, mapId | null, letterbox, fadeIn, fadeOut, musicTrackId | null,
//     shots: [{ x, y, w, travel, hold, transition, title, subtitle, narration, image, imageMode }] }
//   x, y, w     camera: world point at the centre and world width framed (map px)
//   travel      seconds spent getting here from the previous shot (ignored for shot 1)
//   hold        seconds the camera rests here (with a slow push-in) while cards show
//   transition  'pan' (camera glides) | 'fade' (dip to black, cut at the middle) | 'cut'
//   title/subtitle  a title card ("Chapter II" / "The Drowned Crypt"); narration types in
//   image       optional /uploads image revealed during the hold, as a framed 'card' or 'full' bleed
//
// Playback is a pure function of time: t = (serverNow - startedAt) / 1000.
// Before t = 0 a short pre-roll slides the letterbox in and dims to black;
// after the timeline a post-roll lifts the black and the bars again.

export const LIMITS = {
  cinematics: 30,
  shots: 24,
  name: 80,
  title: 80,
  subtitle: 120,
  narration: 600,
  travel: 60,
  hold: 120,
  fade: 10,
  world: 1e5,
};
export const TRANSITIONS = ['pan', 'fade', 'cut'];
export const IMAGE_MODES = ['card', 'full'];
export const PRE_ROLL = 1.2; // s: bars slide in, screen dims (the server starts this far ahead)
export const POST_ROLL = 1; // s: back to the table
export const CARD_FADE = 0.6; // s
export const TYPE_RATE = 32; // narration characters per second
export const PUSH_IN = 0.05; // Ken Burns: the frame narrows by 5% over a hold

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const round2 = (v) => Math.round(v * 100) / 100;
const CONTROL_RE = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F​-‏‪-‮⁦-⁩﻿]/g;
const UPLOAD_RE = /^\/uploads\/[A-Za-z0-9_-]{8,64}\.(png|jpg|webp)$/;
const ID_RE = /^[A-Za-z0-9_:-]{1,64}$/;

function num(v, lo, hi, fallback) {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? clamp(n, lo, hi) : fallback;
}
function defaultText(v, max, multiline = false) {
  if (typeof v !== 'string' && typeof v !== 'number') return '';
  let s = String(v).replace(/\r\n?/g, '\n').replace(CONTROL_RE, '');
  s = multiline ? s.replace(/[^\S\n]+/g, ' ').replace(/\n{3,}/g, '\n\n') : s.replace(/\s+/g, ' ');
  s = s.trim();
  return s.length > max ? s.slice(0, max).trim() : s;
}

/**
 * Validate a script from a client or an archive. `fail(msg)` must throw.
 * `text(value, max, multiline)` and `url(value)` may be replaced by the server's validators.
 */
export function cleanScript(input, { fail = (m) => { throw new Error(m); }, text = defaultText, url = (v) => (typeof v === 'string' && UPLOAD_RE.test(v) ? v : null) } = {}) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : fail('Invalid cinematic');
  const name = text(src.name, LIMITS.name) || 'Untitled cinematic';
  if (!Array.isArray(src.shots) || !src.shots.length) fail('Add at least one shot');
  if (src.shots.length > LIMITS.shots) fail(`At most ${LIMITS.shots} shots`);
  const shots = src.shots.map((s, i) => {
    if (!s || typeof s !== 'object') fail(`Shot ${i + 1} is invalid`);
    const transition = s.transition == null ? 'pan' : s.transition;
    if (!TRANSITIONS.includes(transition)) fail(`Shot ${i + 1}: unknown transition`);
    const imageMode = s.imageMode == null ? 'card' : s.imageMode;
    if (!IMAGE_MODES.includes(imageMode)) fail(`Shot ${i + 1}: unknown image mode`);
    let image = null;
    if (s.image != null && s.image !== '') {
      image = url(s.image);
      if (!image) fail(`Shot ${i + 1}: invalid image`);
    }
    return {
      x: round2(num(s.x, -LIMITS.world, LIMITS.world, 0)),
      y: round2(num(s.y, -LIMITS.world, LIMITS.world, 0)),
      w: round2(num(s.w, 50, LIMITS.world, 1200)),
      travel: i === 0 ? 0 : round2(num(s.travel, 0, LIMITS.travel, 4)),
      hold: round2(num(s.hold, 0.5, LIMITS.hold, 5)),
      transition: i === 0 ? 'cut' : transition,
      title: text(s.title, LIMITS.title),
      subtitle: text(s.subtitle, LIMITS.subtitle),
      narration: text(s.narration, LIMITS.narration, true),
      image,
      imageMode,
    };
  });
  let mapId = null;
  if (src.mapId != null && src.mapId !== '') {
    if (typeof src.mapId !== 'string' || !ID_RE.test(src.mapId)) fail('Invalid scene');
    mapId = src.mapId;
  }
  let musicTrackId = null;
  if (src.musicTrackId != null && src.musicTrackId !== '') {
    if (typeof src.musicTrackId !== 'string' || !ID_RE.test(src.musicTrackId)) fail('Invalid music track');
    musicTrackId = src.musicTrackId;
  }
  return {
    name,
    mapId,
    letterbox: src.letterbox !== false,
    fadeIn: round2(num(src.fadeIn, 0, LIMITS.fade, 1.5)),
    fadeOut: round2(num(src.fadeOut, 0, LIMITS.fade, 1.5)),
    musicTrackId,
    shots,
  };
}

/** Start/end times of every shot (seconds from t = 0) and the total length. */
export function timeline(script) {
  let t = 0;
  const shots = script.shots.map((s, i) => {
    const start = t;
    const travel = i === 0 ? 0 : s.travel;
    t += travel + s.hold;
    return { start, holdStart: start + travel, end: t };
  });
  return { shots, total: t };
}

export const easeInOut = (u) => (u < 0.5 ? 4 * u * u * u : 1 - (-2 * u + 2) ** 3 / 2);
const lerp = (a, b, u) => a + (b - a) * u;
const ramp = (t, a, b) => (b <= a ? (t >= a ? 1 : 0) : clamp((t - a) / (b - a), 0, 1));

/** Card/image opacity inside a hold [a, b]. */
function holdAlpha(t, a, b) {
  const f = Math.min(CARD_FADE, (b - a) / 3);
  if (t < a || t > b) return 0;
  return Math.min(ramp(t, a, a + f), 1 - ramp(t, b - f, b));
}

/**
 * Everything to draw at time `t` (seconds; negative = pre-roll):
 *   { phase: 'pre'|'play'|'post'|'done', shot, cam: { x, y, w } | null, black, bars,
 *     card: { title, subtitle, alpha } | null, narration: { text, full, alpha } | null,
 *     image: { url, mode, alpha, zoom } | null, done }
 * `reduced` (prefers-reduced-motion): no camera glides or push-ins (cuts instead),
 * narration appears whole; opacity fades are kept.
 */
export function frameAt(script, t, { reduced = false } = {}) {
  const tl = timeline(script);
  const bars = script.letterbox ? 1 : 0;
  const total = tl.total;
  if (t < 0) {
    const k = reduced ? (t >= -PRE_ROLL / 2 ? 1 : 0) : ramp(t, -PRE_ROLL, 0);
    return { phase: 'pre', shot: 0, cam: null, black: k, bars: bars * k, card: null, narration: null, image: null, done: false };
  }
  if (t >= total) {
    const k = 1 - ramp(t, total, total + POST_ROLL);
    const done = t >= total + POST_ROLL;
    return { phase: done ? 'done' : 'post', shot: script.shots.length - 1, cam: null, black: script.fadeOut > 0 ? k : 0, bars: bars * k, card: null, narration: null, image: null, done };
  }
  let i = tl.shots.findIndex((s) => t < s.end);
  if (i < 0) i = tl.shots.length - 1;
  const shot = script.shots[i];
  const span = tl.shots[i];
  let cam = { x: shot.x, y: shot.y, w: shot.w };
  let dip = 0;
  if (t < span.holdStart && i > 0) {
    const prev = script.shots[i - 1];
    const u = ramp(t, span.start, span.holdStart);
    const from = { x: prev.x, y: prev.y, w: prev.w * (reduced ? 1 : 1 - PUSH_IN) };
    if (shot.transition === 'pan' && !reduced) {
      const e = easeInOut(u);
      cam = { x: lerp(from.x, shot.x, e), y: lerp(from.y, shot.y, e), w: Math.exp(lerp(Math.log(from.w), Math.log(shot.w), e)) };
    } else if (shot.transition === 'fade') {
      dip = 1 - Math.abs(2 * u - 1);
      if (u < 0.5) cam = from;
    } else if (reduced && shot.transition === 'pan') {
      dip = 1 - Math.abs(2 * u - 1); // a glide becomes a soft dip-and-cut
      if (u < 0.5) cam = from;
    }
  } else if (!reduced) {
    cam.w *= 1 - PUSH_IN * ramp(t, span.holdStart, span.end);
  }
  const fadeIn = script.fadeIn > 0 ? 1 - ramp(t, 0, Math.min(script.fadeIn, total / 2)) : 0;
  const fadeOut = script.fadeOut > 0 ? ramp(t, total - Math.min(script.fadeOut, total / 2), total) : 0;
  const black = Math.max(fadeIn, fadeOut, dip);
  const alpha = holdAlpha(t, span.holdStart, span.end);
  const card = shot.title || shot.subtitle ? { title: shot.title, subtitle: shot.subtitle, alpha } : null;
  let narration = null;
  if (shot.narration) {
    const typed = reduced ? shot.narration.length : Math.max(0, Math.floor((t - span.holdStart - 0.4) * TYPE_RATE));
    narration = { text: shot.narration.slice(0, typed), full: typed >= shot.narration.length, alpha };
  }
  const image = shot.image
    ? { url: shot.image, mode: shot.imageMode, alpha, zoom: reduced ? 1 : 1 + 0.06 * ramp(t, span.holdStart, span.end) }
    : null;
  return { phase: 'play', shot: i, cam, black, bars, card, narration, image, done: false };
}

/** Total length in seconds including pre- and post-roll (what the server waits before ending it). */
export const runtime = (script) => PRE_ROLL + timeline(script).total + POST_ROLL;

/** Board scale that frames `cam.w` world px across a screen `screenW` px wide. */
export const scaleFor = (cam, screenW) => clamp(screenW / Math.max(1, cam.w), 0.02, 16);

/**
 * Who is watching: one row per audience member.
 *   { id, name, online, skipped, finished }  (finished = the timeline is over)
 */
export function watchers(live, players, now) {
  const over = now >= live.startedAt + timeline(live.script).total * 1000;
  return players.map((p) => ({
    id: p.id,
    name: p.name,
    online: !!p.online,
    skipped: live.skipped.includes(p.id),
    finished: over,
  }));
}

export const formatSeconds = (s) => {
  const v = Math.max(0, Math.round(s));
  return `${Math.floor(v / 60)}:${String(v % 60).padStart(2, '0')}`;
};
