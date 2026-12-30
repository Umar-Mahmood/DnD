// Accessibility helpers (F-023), pure (no DOM): board-as-list wording, grid
// coordinates (square / hex / gridless), distances, keyboard movement steps,
// HP in words, turn announcements, colour-blind-safe palettes.
// Used by public/js/modules/a11y.js and test/a11y.test.js.

import { gridType, isHex, isGridless, pixelToHex, hexToPixel, snapTokenCenter } from './hex-geometry.js';
import { cellOf, cellCenter, measurePath, formatFeet } from './measure-geometry.js';

// ------------------------------------------------------------------ palettes
// Okabe & Ito (2008) colour-universal-design palette: distinguishable with
// protanopia, deuteranopia and tritanopia.
export const OKABE_ITO = Object.freeze({
  orange: '#e69f00',
  sky: '#56b4e9',
  green: '#009e73',
  yellow: '#f0e442',
  blue: '#0072b2',
  vermillion: '#d55e00',
  purple: '#cc79a7',
  black: '#000000',
});

/** HP bar gradient [top, bottom] for a fraction of max HP. Colour-blind palette: blue / yellow / vermillion. */
export function hpColors(frac, palette = 'default') {
  if (palette === 'cb') {
    if (frac > 0.5) return ['#56b4e9', '#0072b2'];
    if (frac > 0.25) return ['#f0e442', '#e69f00'];
    return ['#ff8a3d', '#d55e00'];
  }
  if (frac > 0.5) return ['#62c48c', '#2f7d52'];
  if (frac > 0.25) return ['#f0cf5a', '#b0841f'];
  return ['#e5585f', '#8e1d24'];
}
/** Temp HP segment colour. */
export const tempHpColor = (palette = 'default') => (palette === 'cb' ? '#cc79a7' : '#7f8df0');

/**
 * Condition badge colour. With the colour-blind palette every badge is the
 * same high-contrast near-black: the two-letter label is the cue, never hue.
 */
export function conditionColor(color, palette = 'default') {
  return palette === 'cb' ? '#141414' : color;
}

const hexRgb = (h) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(h ?? ''));
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};
function hueOf([r, g, b]) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  if (d < 24) return null; // grey: no hue
  let h;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return (h * 60 + 360) % 360;
}
const SAFE_BY_HUE = [
  [0, OKABE_ITO.vermillion],
  [40, OKABE_ITO.orange],
  [60, OKABE_ITO.yellow],
  [150, OKABE_ITO.green],
  [200, OKABE_ITO.sky],
  [225, OKABE_ITO.blue],
  [310, OKABE_ITO.purple],
  [360, OKABE_ITO.vermillion],
];
/** Map any colour (player / ping colour) to the nearest Okabe-Ito colour by hue (greys stay as they are). */
export function safeColor(color, palette = 'cb') {
  if (palette !== 'cb') return color;
  const rgb = hexRgb(color);
  if (!rgb) return color;
  const h = hueOf(rgb);
  if (h === null) return color;
  let best = SAFE_BY_HUE[0];
  for (const e of SAFE_BY_HUE) if (Math.abs(e[0] - h) < Math.abs(best[0] - h)) best = e;
  return best[1];
}

// ------------------------------------------------------------------ coordinates
/** 0 -> A, 25 -> Z, 26 -> AA. Negative columns get a minus sign. */
export function columnLetters(n) {
  if (n < 0) return `-${columnLetters(-n - 1)}`;
  let s = '';
  let x = n;
  do {
    s = String.fromCharCode(65 + (x % 26)) + s;
    x = Math.floor(x / 26) - 1;
  } while (x >= 0);
  return s;
}
/** "AA" -> 26. */
export function lettersToColumn(s) {
  let n = 0;
  for (const ch of String(s).toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

const sizeOf = (grid) => (Number(grid?.size) > 0 ? Number(grid.size) : 70);
const sq = (grid) => ({ size: sizeOf(grid), offsetX: Number(grid?.offsetX) || 0, offsetY: Number(grid?.offsetY) || 0 });

/** Offset coordinates ("odd-r" for pointy hexes, "odd-q" for flat) of the hex at a point. */
function hexOffset(grid, x, y) {
  const h = pixelToHex(grid, x, y);
  // In hex-geometry's pointy frame rows are r; flat-top swaps the axes, so its "rows" become columns.
  const a = h.q + (h.r - (h.r & 1)) / 2;
  return gridType(grid) === 'hex-flat' ? { col: h.r, row: a } : { col: a, row: h.r };
}
function hexFromOffset(grid, col, row) {
  const flat = gridType(grid) === 'hex-flat';
  const r = flat ? col : row;
  const a = flat ? row : col;
  return { q: a - (r - (r & 1)) / 2, r };
}

/** Column/row of the cell under a world point (null when gridless). */
export function cellAt(grid, x, y) {
  if (isGridless(grid)) return null;
  if (isHex(grid)) return hexOffset(grid, x, y);
  return cellOf(x, y, sq(grid));
}

/** Spoken coordinate of a point: "C5" (columns are letters, rows are numbers), or feet on a gridless map. */
export function coordLabel(grid, x, y) {
  if (isGridless(grid)) {
    const s = sizeOf(grid);
    return `${Math.round((x / s) * 5)} ft across, ${Math.round((y / s) * 5)} ft down`;
  }
  const c = cellAt(grid, x, y);
  return `${columnLetters(c.col)}${c.row + 1}`;
}

/** "C5" / "c 5" / "AA12" -> world centre of that cell (null if unreadable, or gridless). */
export function parseCoord(grid, text) {
  if (isGridless(grid)) return null;
  const m = /^\s*([A-Za-z]{1,3})\s*-?\s*(\d{1,4})\s*$/.exec(String(text ?? ''));
  if (!m) return null;
  const col = lettersToColumn(m[1]);
  const row = Number(m[2]) - 1;
  if (row < 0) return null;
  if (isHex(grid)) {
    const h = hexFromOffset(grid, col, row);
    return hexToPixel(grid, h.q, h.r);
  }
  return cellCenter(col, row, sq(grid));
}

// ------------------------------------------------------------------ distance & direction
/**
 * Distance in feet between two tokens, the way the ruler measures it (5/5/5,
 * 5/10/5 or straight; hex steps on hex grids), edge to edge for big tokens.
 */
export function distanceFeet(a, b, grid, { feetPerSquare = 5, diagonal = '5' } = {}) {
  if (!isHex(grid) && !isGridless(grid) && diagonal !== 'euclid') {
    // Square grid: the gap between the two footprints, in whole cells.
    const g = sq(grid);
    const span = (c, o, n) => {
      const r = (Math.max(1, Number(n) || 1) * g.size) / 2;
      return [Math.floor((c - r - o) / g.size + 1e-6), Math.ceil((c + r - o) / g.size - 1e-6) - 1];
    };
    const [ax0, ax1] = span(a.x, g.offsetX, a.size);
    const [bx0, bx1] = span(b.x, g.offsetX, b.size);
    const [ay0, ay1] = span(a.y, g.offsetY, a.size);
    const [by0, by1] = span(b.y, g.offsetY, b.size);
    const dx = Math.max(0, bx0 - ax1, ax0 - bx1);
    const dy = Math.max(0, by0 - ay1, ay0 - by1);
    const cells = diagonal === '5105' ? Math.max(dx, dy) + Math.floor(Math.min(dx, dy) / 2) : Math.max(dx, dy);
    return cells * feetPerSquare;
  }
  const ft = measurePath([{ x: a.x, y: a.y }, { x: b.x, y: b.y }], { grid, feetPerSquare, diagonal }).total;
  const extra = (((Number(a.size) || 1) + (Number(b.size) || 1)) / 2 - 1) * feetPerSquare;
  const edge = ft - Math.max(0, extra);
  if (ft === 0) return 0;
  return Math.max(feetPerSquare, Math.round(edge / feetPerSquare) * feetPerSquare);
}

const COMPASS = ['east', 'south-east', 'south', 'south-west', 'west', 'north-west', 'north', 'north-east'];
/** Compass word from a to b on screen (north = up). Null when on the same spot. */
export function direction(a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  if (Math.hypot(dx, dy) < 1) return null;
  const deg = ((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360;
  return COMPASS[Math.round(deg / 45) % 8];
}

export const BANDS = Object.freeze([
  { id: 'reach', max: 5, label: 'Within reach (5 ft)' },
  { id: 'close', max: 30, label: 'Close (10 to 30 ft)' },
  { id: 'near', max: 60, label: 'Nearby (35 to 60 ft)' },
  { id: 'far', max: 120, label: 'Far (65 to 120 ft)' },
  { id: 'distant', max: Infinity, label: 'Distant (over 120 ft)' },
]);
/**
 * Distance band. `cell` = feet per grid cell of the scene: on a 10 ft scale an
 * adjacent creature is 10 ft away and still within reach (QA sweep #3).
 */
export const bandOf = (ft, cell = 5) =>
  (ft <= Math.max(5, Number(cell) || 5) ? BANDS[0] : BANDS.find((b) => ft <= b.max)) ?? BANDS[BANDS.length - 1];

// ------------------------------------------------------------------ HP & conditions in words
/**
 * HP as words. `status` is what this viewer was sent: { hp, max, temp } or
 * { down: true } (bar hidden from them) or null. Numbers only when known.
 */
export function hpWords(status) {
  if (!status) return null;
  const max = Number(status.max);
  const hp = Number(status.hp);
  if (!(max > 0) || !Number.isFinite(hp)) return status.down || hp === 0 ? 'down' : null;
  const temp = Number(status.temp) > 0 ? `, ${status.temp} temporary` : '';
  const f = hp / max;
  const word = hp <= 0 ? 'down' : f >= 1 ? 'unhurt' : f > 0.5 ? 'lightly wounded' : f > 0.25 ? 'bloodied' : 'badly wounded';
  return `${word}, ${hp} of ${max} HP${temp}`;
}

/** "poisoned, prone, exhaustion 2" from status keys and the condition table. */
export function conditionWords(status, conditions = []) {
  if (!status) return '';
  const by = new Map(conditions.map((c) => [c.key, c.label]));
  const out = (status.conditions ?? []).map((k) => (by.get(k) ?? k).toLowerCase());
  if (Number(status.exhaustion) > 0) out.push(`exhaustion ${status.exhaustion}`);
  return out.join(', ');
}

/**
 * Group the tokens a viewer may see by distance from their token. `tokens`
 * are what the server sent this player (already filtered for fog, layers and
 * vision), so nothing hidden can show up here.
 */
export function boardList(tokens, { origin = null, grid, measure, statusOf = () => null, conditions = [], meId = null, isGM = false } = {}) {
  const rows = tokens.map((t) => {
    const ft = origin && origin.id !== t.id ? distanceFeet(origin, t, grid, measure) : null;
    const status = statusOf(t.id);
    return {
      id: t.id,
      name: t.name || 'Unnamed token',
      mine: !!meId && t.ownerId === meId,
      controllable: isGM || (!!meId && t.ownerId === meId),
      isOrigin: !!origin && origin.id === t.id,
      coord: coordLabel(grid, t.x, t.y),
      feet: ft,
      dir: origin && origin.id !== t.id ? direction(origin, t) : null,
      hp: hpWords(status),
      conditions: conditionWords(status, conditions),
      band: ft === null ? null : bandOf(ft, measure?.feetPerSquare).id,
    };
  });
  rows.sort((a, b) => (a.isOrigin ? -1 : b.isOrigin ? 1 : 0) || (a.feet ?? 1e9) - (b.feet ?? 1e9) || a.name.localeCompare(b.name));
  const groups = [];
  const you = rows.filter((r) => r.isOrigin);
  if (you.length) groups.push({ id: 'you', label: 'Your token', rows: you });
  if (origin) {
    for (const b of BANDS) {
      const list = rows.filter((r) => r.band === b.id);
      if (list.length) groups.push({ id: b.id, label: b.label, rows: list });
    }
  } else if (rows.length) {
    groups.push({ id: 'all', label: 'Tokens', rows });
  }
  return groups;
}

/** One line a screen reader reads for a token row. */
export function describeRow(r) {
  const bits = [r.name + (r.mine && !r.isOrigin ? ' (yours)' : '')];
  if (r.isOrigin) bits.push('you');
  else if (r.feet !== null) bits.push(`${formatFeet(r.feet)} ft${r.dir ? ` ${r.dir}` : ''}`);
  bits.push(`at ${r.coord}`);
  if (r.hp) bits.push(r.hp);
  if (r.conditions) bits.push(r.conditions);
  return bits.join(', ');
}

// ------------------------------------------------------------------ keyboard movement
/** Key -> wanted screen angle in degrees (0 = east, 90 = south). Numpad-style diagonals on Home/PgUp/End/PgDn. */
export const MOVE_KEYS = Object.freeze({
  ArrowRight: 0,
  PageDown: 45,
  ArrowDown: 90,
  End: 135,
  ArrowLeft: 180,
  Home: 225,
  ArrowUp: 270,
  PageUp: 315,
});
export const angleWord = (deg) => COMPASS[Math.round((((deg % 360) + 360) % 360) / 45) % 8];

/** One-step moves this grid allows: [{ dx, dy, angle }] in world pixels. */
export function stepVectors(grid) {
  const s = sizeOf(grid);
  if (isHex(grid)) {
    const o = hexToPixel(grid, 0, 0);
    return [[1, 0], [1, -1], [0, -1], [-1, 0], [-1, 1], [0, 1]].map(([q, r]) => {
      const p = hexToPixel(grid, q, r);
      const dx = p.x - o.x;
      const dy = p.y - o.y;
      return { dx, dy, angle: ((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360 };
    });
  }
  return [0, 45, 90, 135, 180, 225, 270, 315].map((a) => {
    const rad = (a * Math.PI) / 180;
    return { dx: Math.round(Math.cos(rad)) * s, dy: Math.round(Math.sin(rad)) * s, angle: a };
  });
}

/**
 * Where one step in a direction takes a token: { x, y, word } or
 * { error } when this grid has no step that way (e.g. straight north on
 * pointy-top hexes: use the diagonals).
 */
export function stepTarget(token, angle, grid) {
  const vs = stepVectors(grid);
  const diff = (a) => Math.abs(((a - angle + 540) % 360) - 180);
  const best = vs.reduce((b, v) => (diff(v.angle) < diff(b.angle) ? v : b), vs[0]);
  if (diff(best.angle) > 20) {
    const options = vs.filter((v) => diff(v.angle) <= 45).map((v) => `${angleWord(v.angle)} (${keyName(nearestKey(v.angle))})`);
    return { error: `This hex grid has no step ${angleWord(angle)}.${options.length ? ` Try ${options.join(' or ')}.` : ''}` };
  }
  const x = token.x + best.dx;
  const y = token.y + best.dy;
  const snapped = isGridless(grid) || grid?.snap === false ? { x, y } : snapTokenCenter(x, y, token.size ?? 1, grid);
  return { x: snapped.x, y: snapped.y, word: angleWord(best.angle) };
}

/** Hex grids: keys that move along the six hex directions (nearest compass key per direction). */
export function hexKeyHelp(grid) {
  if (!isHex(grid)) return null;
  return stepVectors(grid).map((v) => `${keyName(nearestKey(v.angle))}: ${angleWord(v.angle)}`).join(', ');
}
const angleGap = (a, b) => Math.abs(((a - b + 540) % 360) - 180);
/** The movement key whose direction is closest to `angle`. */
export function nearestKey(angle) {
  return Object.entries(MOVE_KEYS).reduce((b, e) => (angleGap(e[1], angle) < angleGap(b[1], angle) ? e : b))[0];
}
export const keyName = (k) => ({ ArrowRight: 'Right arrow', ArrowLeft: 'Left arrow', ArrowUp: 'Up arrow', ArrowDown: 'Down arrow', PageUp: 'Page Up', PageDown: 'Page Down' }[k] ?? k);

// ------------------------------------------------------------------ turns
/**
 * What to announce when initiative state changes. `prev`/`next` are the
 * filtered initiative:state this player received (hidden entries are not in
 * it, so a hidden monster's turn says nothing). Returns { text, urgent } | null.
 */
export function turnAnnouncement(prev, next, { meId, ownerOf = () => null } = {}) {
  const p = prev ?? { active: false };
  const n = next ?? { active: false };
  if (!p.active && n.active) {
    const cur = n.entries?.find((e) => e.id === n.turnId);
    return cur ? { text: `Combat started. Round ${n.round}. ${turnText(cur, meId, ownerOf)}`, urgent: isMine(cur, meId, ownerOf) } : { text: 'Combat started. Roll initiative.', urgent: false };
  }
  if (p.active && !n.active) return { text: 'Combat ended.', urgent: false };
  if (!n.active) return null;
  const key = (s) => (s.turnId ? `${s.round}:${s.turnId}` : null);
  if (key(p) === key(n)) return null;
  const cur = n.entries?.find((e) => e.id === n.turnId);
  if (!cur) return null; // a hidden entry's turn: players are told nothing
  const round = p.round !== n.round ? `Round ${n.round}. ` : '';
  return { text: `${round}${turnText(cur, meId, ownerOf)}`, urgent: isMine(cur, meId, ownerOf) };
}
const isMine = (e, meId, ownerOf) => !!meId && (e.ownerId ?? ownerOf(e.tokenId)) === meId;
function turnText(e, meId, ownerOf) {
  return isMine(e, meId, ownerOf) ? `Your turn: ${e.name}.` : `${e.name}'s turn.`;
}

/** Chat line -> what to say: whitespace collapsed, capped. */
export function speakable(text, max = 280) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

// ------------------------------------------------------------------ scene descriptions
export const DESCRIPTION_MAX = 2000;
