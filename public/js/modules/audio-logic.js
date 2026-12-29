// Sound & ambience (F-018): pure logic shared by the server module and the
// client (no DOM, no Node APIs), so node:test can import it directly.
//
// Time model: everything that plays is described by `startedAt` (server epoch
// ms at which position 0 played) plus `pausedAt` (position in seconds while
// paused, else null). Any client can then compute where playback should be
// right now from the server clock, so late joiners start mid-track.

/** Built-in ambient loops, synthesised in the browser (public/js/modules/audio-synth.js). */
export const SYNTH_LOOPS = [
  { id: 'synth:rain', name: 'Rain', synth: 'rain', category: 'ambience' },
  { id: 'synth:storm', name: 'Thunderstorm', synth: 'storm', category: 'ambience' },
  { id: 'synth:wind', name: 'Howling wind', synth: 'wind', category: 'ambience' },
  { id: 'synth:fire', name: 'Crackling fire', synth: 'fire', category: 'ambience' },
  { id: 'synth:tavern', name: 'Tavern murmur', synth: 'tavern', category: 'ambience' },
  { id: 'synth:night', name: 'Night forest', synth: 'night', category: 'ambience' },
  { id: 'synth:ocean', name: 'Ocean waves', synth: 'ocean', category: 'ambience' },
  { id: 'synth:dungeon', name: 'Dripping dungeon', synth: 'dungeon', category: 'ambience' },
];

/** Built-in one-shot effects for the soundboard. */
export const SYNTH_SFX = [
  { id: 'synth:thunder', name: 'Thunderclap', synth: 'thunder', category: 'sfx' },
  { id: 'synth:bell', name: 'Tolling bell', synth: 'bell', category: 'sfx' },
  { id: 'synth:clash', name: 'Sword clash', synth: 'clash', category: 'sfx' },
  { id: 'synth:knock', name: 'Door knock', synth: 'knock', category: 'sfx' },
  { id: 'synth:magic', name: 'Arcane chime', synth: 'magic', category: 'sfx' },
  { id: 'synth:gong', name: 'Great gong', synth: 'gong', category: 'sfx' },
  { id: 'synth:heartbeat', name: 'Heartbeat', synth: 'heartbeat', category: 'sfx' },
];

export const SYNTH_TRACKS = [...SYNTH_LOOPS, ...SYNTH_SFX];
const SYNTH_BY_ID = new Map(SYNTH_TRACKS.map((t) => [t.id, t]));
export const synthTrack = (id) => SYNTH_BY_ID.get(id) ?? null;
export const isSynthId = (id) => typeof id === 'string' && id.startsWith('synth:');

export const CATEGORIES = ['music', 'ambience', 'sfx'];
export const REPEAT_MODES = ['off', 'all', 'one'];

export const LIMITS = {
  fileBytes: 30 * 1024 * 1024, // one upload
  roomBytes: 500 * 1024 * 1024, // all uploads of a room
  tracks: 300, // uploaded tracks per room
  playlists: 50,
  playlistTracks: 200,
  layers: 8, // simultaneous ambience layers per mix
  mixes: 60, // scene mixes per room
  maxDuration: 6 * 3600, // seconds
  maxCrossfade: 12, // seconds
};

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * Where playback of `item` ({ startedAt, pausedAt }) should be at `now`
 * (server ms), in seconds. With `loop` and a known `duration` the position
 * wraps; without loop it is capped at the duration.
 */
export function positionAt(item, now, { duration = 0, loop = false } = {}) {
  if (!item) return 0;
  let pos = item.pausedAt != null ? item.pausedAt : (now - item.startedAt) / 1000;
  if (!Number.isFinite(pos) || pos < 0) pos = 0;
  if (duration > 0) pos = loop ? pos % duration : Math.min(pos, duration);
  return pos;
}

/** Does the music deck loop the current track? (repeat-one, or repeat on a lone track) */
export function musicLoops(music, deck) {
  if (!music) return false;
  return deck.repeat === 'one' || (!music.playlistId && deck.repeat === 'all');
}

/**
 * Server time (ms) at which the current track hands over to the next one, or
 * null if it never does by itself (paused, looping, or unknown duration). The
 * hand-over happens `crossfade` seconds before the end so the two overlap.
 */
export function musicHandoverAt(music, deck, duration) {
  if (!music || music.pausedAt != null || !(duration > 0) || musicLoops(music, deck)) return null;
  const fade = clamp(deck.crossfade ?? 0, 0, LIMITS.maxCrossfade);
  const playFor = duration > fade * 2 ? duration - fade : duration;
  return music.startedAt + playFor * 1000;
}

/**
 * Step through a playlist. Returns the new index or -1 for "stop".
 * `manual` (next/prev buttons) always wraps; automatic advance wraps only
 * with repeat 'all'.
 */
export function stepIndex(index, length, dir, { repeat = 'off', manual = false } = {}) {
  if (length <= 0) return -1;
  let i = index + dir;
  if (i >= length) i = manual || repeat === 'all' ? 0 : -1;
  else if (i < 0) i = manual || repeat === 'all' ? length - 1 : 0;
  return i;
}

/** Fisher–Yates permutation of 0..n-1 (rand injectable for tests). Keeps `first` at the front if given. */
export function shuffleOrder(n, rand = Math.random, first = null) {
  const order = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  if (first != null && first >= 0 && first < n) {
    order.splice(order.indexOf(first), 1);
    order.unshift(first);
  }
  return order;
}

/**
 * Clock offset (server - client, ms) from ping samples
 * `[{ t0, t1, server }]` (client send/receive times and the server's clock).
 * The sample with the smallest round trip is the most trustworthy.
 */
export function clockOffset(samples) {
  let best = null;
  for (const s of samples) {
    const rtt = s.t1 - s.t0;
    if (!(rtt >= 0)) continue;
    if (!best || rtt < best.rtt) best = { rtt, offset: s.server - (s.t0 + s.t1) / 2 };
  }
  return best ? best.offset : 0;
}

/**
 * How a playing media element should correct itself towards `target`
 * seconds: a hard seek for big drift, a gentle playback-rate nudge for small
 * drift (no audible jump), or nothing.
 */
export function driftCorrection(current, target, { seekAbove = 0.6, nudgeAbove = 0.08, period = 0 } = {}) {
  let drift = target - current; // > 0: we are behind
  // A looping element just past its loop point is not 59 s behind, it is 1 s ahead.
  if (period > 0) {
    if (drift > period / 2) drift -= period;
    else if (drift < -period / 2) drift += period;
  }
  if (Math.abs(drift) > seekAbove) return { seek: target, rate: 1 };
  if (Math.abs(drift) > nudgeAbove) return { seek: null, rate: clamp(1 + drift * 0.25, 0.95, 1.05) };
  return { seek: null, rate: 1 };
}

/** "3:07" / "1:02:09" */
export function formatDuration(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '–:––';
  const s = Math.floor(sec % 60);
  const m = Math.floor(sec / 60) % 60;
  const h = Math.floor(sec / 3600);
  const pad = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/** Effective gain of a channel: master × channel × item, zero when muted. */
export function effectiveGain(prefs, channel, itemVolume = 1) {
  if (!prefs || prefs.muted) return 0;
  const ch = prefs[channel] ?? 1;
  return clamp((prefs.master ?? 1) * ch * itemVolume, 0, 1);
}
