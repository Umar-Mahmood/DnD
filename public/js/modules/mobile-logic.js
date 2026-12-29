// Pure helpers for the mobile & touch module (F-015). No DOM access here, so
// the browser module and test/mobile.test.js share exactly the same logic.

/** Order of the bottom-sheet snap points, smallest first. */
export const SNAP_ORDER = ['peek', 'half', 'full'];

/**
 * Snap heights (px) of the bottom-sheet panel inside a layout of height
 * `available` (everything below the top bar).
 *   peek  only the handle and the tab strip: the map gets the whole screen
 *   half  about half of the screen (default)
 *   full  everything except a strip of map, so the sheet still reads as a sheet
 */
export function sheetSnaps(available, { peekH = 96, minMap = 56 } = {}) {
  const h = Math.max(0, Number(available) || 0);
  const peek = Math.min(peekH, h);
  const full = Math.max(peek, h - minMap);
  const half = Math.min(full, Math.max(peek, Math.round(h * 0.5)));
  return { peek, half, full };
}

/**
 * Where should the sheet settle after a drag? A fast flick (|velocity| above
 * `fling` px/ms; positive = growing) moves one snap in the flick's direction
 * from the snap the drag started at; otherwise the nearest snap wins.
 */
export function pickSnap(height, velocity, snaps, { from = null, fling = 0.45 } = {}) {
  const names = SNAP_ORDER.filter((n) => Number.isFinite(snaps?.[n]));
  if (!names.length) return null;
  if (Math.abs(velocity) >= fling) {
    const dir = Math.sign(velocity);
    // Start from the snap at or below/above the current height in the flick direction.
    const startIdx = from && names.includes(from) ? names.indexOf(from) : nearestIndex(height, names, snaps);
    let idx = startIdx;
    // If the finger already travelled past the next snap, keep going from there.
    while (idx + dir >= 0 && idx + dir < names.length && (dir > 0 ? snaps[names[idx + dir]] <= height : snaps[names[idx + dir]] >= height)) idx += dir;
    idx = Math.min(names.length - 1, Math.max(0, idx + dir));
    return names[idx];
  }
  return names[nearestIndex(height, names, snaps)];
}

function nearestIndex(height, names, snaps) {
  let best = 0;
  for (let i = 1; i < names.length; i++) {
    if (Math.abs(snaps[names[i]] - height) < Math.abs(snaps[names[best]] - height)) best = i;
  }
  return best;
}

/** Next snap for a tap on the handle: peek -> half -> full -> half... (a cycle that never hides the tabs). */
export function nextSnap(current) {
  if (current === 'peek') return 'half';
  if (current === 'half') return 'full';
  return 'peek';
}

// ------------------------------------------------------------- performance

/**
 * Rough device class from what the browser tells us. Unknown values count as
 * "fine" so a desktop browser that hides them is not downgraded.
 *   low  : <= 4 cores or <= 2 GB, or Save-Data on
 *   mid  : a touch device that is not low (phones/tablets: be a bit careful)
 *   high : everything else
 */
export function perfTier({ cores, memory, saveData = false, coarse = false } = {}) {
  if (saveData) return 'low';
  if ((Number.isFinite(cores) && cores > 0 && cores <= 4) || (Number.isFinite(memory) && memory > 0 && memory <= 2)) return 'low';
  if (coarse) return 'mid';
  return 'high';
}

/** Render settings per tier: board canvas pixel ratio cap, dice overlay pixel ratio cap, lighting mask scale. */
export function perfSettings(tier) {
  if (tier === 'low') return { tier, boardDpr: 1.5, diceDpr: 1, maskScale: 0.34 };
  if (tier === 'mid') return { tier, boardDpr: 2, diceDpr: 1.5, maskScale: 0.5 };
  return { tier: 'high', boardDpr: 2.5, diceDpr: 2, maskScale: 0.5 };
}

/** One tier lower (high -> mid -> low); low stays low. */
export function lowerTier(tier) {
  return tier === 'high' ? 'mid' : 'low';
}

/**
 * Verdict on a window of frame gaps (ms) measured while the board animates.
 * 'slow' when the median frame is slower than `budget` (default ~25 fps);
 * null while there are too few samples to judge.
 */
export function frameVerdict(gaps, { min = 40, budget = 40 } = {}) {
  const xs = (gaps ?? []).filter((g) => Number.isFinite(g) && g > 0 && g < 1000);
  if (xs.length < min) return null;
  const sorted = [...xs].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  return median > budget ? 'slow' : 'ok';
}

// ---------------------------------------------------------------- gestures

/**
 * Single-finger press tracker: long-press, tap and double-tap detection.
 * Time is passed in, so it is deterministic in tests.
 *   down(id, x, y, t)      a finger lands (a second finger cancels everything)
 *   move(id, x, y)         -> 'cancel' when the finger left the slop circle
 *   due(t)                 -> 'longpress' once, when the press has been held long enough
 *   up(id, x, y, t)        -> 'tap' | 'doubletap' | null
 */
export function createPressTracker({ longMs = 500, slop = 10, tapMs = 300, doubleMs = 350, doubleSlop = 30 } = {}) {
  let press = null; // { id, x, y, t, fired, moved }
  let fingers = 0;
  let lastTap = null; // { x, y, t }
  return {
    get active() {
      return !!press && !press.fired && !press.moved;
    },
    down(id, x, y, t) {
      fingers++;
      if (fingers > 1) {
        press = null;
        lastTap = null;
        return null;
      }
      press = { id, x, y, t, fired: false, moved: false };
      return null;
    },
    move(id, x, y) {
      if (!press || press.id !== id || press.moved) return null;
      if (Math.hypot(x - press.x, y - press.y) > slop) {
        press.moved = true;
        return 'cancel';
      }
      return null;
    },
    due(t) {
      if (!press || press.fired || press.moved || fingers !== 1) return null;
      if (t - press.t < longMs) return null;
      press.fired = true;
      lastTap = null;
      return 'longpress';
    },
    up(id, x, y, t) {
      fingers = Math.max(0, fingers - 1);
      if (!press || press.id !== id) return null;
      const p = press;
      press = null;
      if (p.fired || p.moved || t - p.t > tapMs) {
        lastTap = null;
        return null;
      }
      if (lastTap && t - lastTap.t <= doubleMs && Math.hypot(x - lastTap.x, y - lastTap.y) <= doubleSlop) {
        lastTap = null;
        return 'doubletap';
      }
      lastTap = { x, y, t };
      return 'tap';
    },
    cancel() {
      press = null;
      fingers = 0;
      lastTap = null;
    },
  };
}

// ---------------------------------------------------------------- keyboard

/**
 * Is the on-screen keyboard (probably) open? The visual viewport shrinks a lot
 * while it is; pinch-zoom (scale > 1) is not a keyboard.
 */
export function keyboardOpen({ layoutH, visualH, scale = 1 } = {}) {
  if (!(layoutH > 0) || !(visualH > 0) || scale > 1.05) return false;
  return visualH < layoutH * 0.78;
}

/** A compact "Label: total" line for a roll toast while a full-screen window hides the chat. */
export function rollToastText(msg) {
  if (!msg || msg.kind !== 'roll' || !msg.roll) return null;
  if (msg.hidden || !Number.isFinite(msg.roll.total)) return null;
  const label = String(msg.text || msg.roll.expression || 'Roll').slice(0, 40);
  return `🎲 ${label}: ${msg.roll.total}`;
}
