// Overland travel & hexcrawl (F-073): pure rules and geometry, shared by the
// server (server/modules/travel), the browser (travel.js) and the tests. No DOM,
// no Node APIs. It is NOT listed in index.json.
//
// Rules provenance (SRD 5.1, "Adventuring" chapter, also in rulesref-srd.json):
//   - Travel Pace table: fast 4 mi/h, 30 mi/day, −5 passive Perception;
//     normal 3 mi/h, 24 mi/day; slow 2 mi/h, 18 mi/day, able to use stealth.
//   - Forced march: each hour past 8, a CON save at DC 10 + 1 per hour past 8;
//     a failure costs one level of exhaustion.
//   - Difficult terrain halves the distance covered (minute, hour or day).
//   - Food: 1 lb per character per day; a character goes 3 + CON modifier
//     (min 1) days without food, then gains a level of exhaustion each day.
//     Water: 1 gallon per day (2 if hot); half that = DC 15 CON save or one
//     level; less = one level automatically (two if already exhausted).
// The SRD has no table of navigation or foraging DCs; the defaults below are
// picked from the SRD "Typical Difficulty Classes" table (easy 10, medium 15,
// hard 20) by terrain, and every one of them is GM-configurable. Encounter
// chances per watch are Rollhaven defaults (also configurable).
//
// Cells: a hexcrawl works on hex scenes (axial q, r from hex-geometry.js) and
// on square scenes (column, row). Keys are "q,r" strings. Gridless scenes have
// no cells.

import {
  isHex, isGridless, pixelToHex, hexToPixel, hexCorners, hexNeighbors, hexDistance,
} from './hex-geometry.js';

export const LIMITS = Object.freeze({
  coord: 2000, // |q|, |r|
  cells: 20000, // painted cells per scene
  explored: 20000, // explored keys per party
  paint: 600, // cells per paint/explore call
  path: 40, // steps per move
  parties: 6,
  members: 24,
  scenes: 24,
  notes: 2000,
  features: 8, // hidden features per cell
  featureText: 400,
  pois: 6, // points of interest per cell
  poiName: 80,
  days: 400, // log days kept per party
  dayEvents: 60,
  eventText: 300,
  prompts: 40,
  milesPerHex: 100,
  supplies: 100000,
});

// ------------------------------------------------------------ SRD travel pace
export const PACES = Object.freeze({
  fast: Object.freeze({ id: 'fast', label: 'Fast', mph: 4, perDay: 30, perMinuteFt: 400, perception: -5, stealth: false, effect: '−5 penalty to passive Wisdom (Perception) scores' }),
  normal: Object.freeze({ id: 'normal', label: 'Normal', mph: 3, perDay: 24, perMinuteFt: 300, perception: 0, stealth: false, effect: '—' }),
  slow: Object.freeze({ id: 'slow', label: 'Slow', mph: 2, perDay: 18, perMinuteFt: 200, perception: 0, stealth: true, effect: 'Able to use stealth' }),
});
export const PACE_IDS = Object.freeze(['fast', 'normal', 'slow']);
export const TRAVEL_HOURS = 8; // the Travel Pace table assumes 8 hours of travel a day
export const TYPICAL_DCS = Object.freeze([5, 10, 15, 20, 25, 30]);

/** CON save DC for the hour of travel that ends at `hour` of the day (1-based): 10 + hours past 8. */
export const forcedMarchDC = (hour) => 10 + Math.max(0, Math.ceil(hour) - TRAVEL_HOURS);

/** Miles per hour at a pace, halved in difficult terrain. */
export function milesPerHour(pace, difficult = false) {
  const p = PACES[pace] ?? PACES.normal;
  return difficult ? p.mph / 2 : p.mph;
}
/** Minutes to cross one cell of `miles` at a pace. */
export function stepMinutes(miles, pace, difficult = false) {
  return Math.max(1, Math.round((miles / milesPerHour(pace, difficult)) * 60));
}

// ------------------------------------------------------------ terrains
// env: encounter generator environment (server/modules/encounter/environments.js)
// weather: weather-logic presets per season (picked at random each day)
// chance: % per watch for a random encounter (day; night uses settings.nightFactor)
export const TERRAINS = Object.freeze({
  road: { label: 'Road / trail', color: '#c9a66b', icon: '═', difficult: false, navDC: 0, forageDC: 15, env: 'grassland', chance: 8, hot: false },
  grassland: { label: 'Grassland', color: '#9cc25a', icon: '"', difficult: false, navDC: 10, forageDC: 10, env: 'grassland', chance: 12, hot: false },
  forest: { label: 'Forest', color: '#3f8a45', icon: '♣', difficult: true, navDC: 15, forageDC: 10, env: 'forest', chance: 15, hot: false },
  jungle: { label: 'Jungle', color: '#1f6b3a', icon: '♠', difficult: true, navDC: 15, forageDC: 10, env: 'forest', chance: 18, hot: true },
  hills: { label: 'Hills', color: '#b49a5b', icon: '⌒', difficult: false, navDC: 10, forageDC: 15, env: 'hill', chance: 12, hot: false },
  mountains: { label: 'Mountains', color: '#8c8a86', icon: '▲', difficult: true, navDC: 15, forageDC: 20, env: 'mountain', chance: 15, hot: false },
  swamp: { label: 'Swamp', color: '#5f7a52', icon: '≈', difficult: true, navDC: 15, forageDC: 10, env: 'swamp', chance: 18, hot: true },
  desert: { label: 'Desert', color: '#e3c779', icon: '∴', difficult: false, navDC: 10, forageDC: 20, env: 'desert', chance: 10, hot: true },
  arctic: { label: 'Arctic / tundra', color: '#dfe9ef', icon: '❄', difficult: true, navDC: 15, forageDC: 20, env: 'arctic', chance: 10, hot: false },
  coast: { label: 'Coast', color: '#d8cf9a', icon: '~', difficult: false, navDC: 10, forageDC: 10, env: 'coastal', chance: 12, hot: false },
  water: { label: 'Lake / sea', color: '#3f74b5', icon: '≋', difficult: false, navDC: 15, forageDC: 15, env: 'coastal', chance: 6, hot: false, impassable: true },
  settlement: { label: 'Settlement', color: '#c8735a', icon: '⌂', difficult: false, navDC: 0, forageDC: 0, env: 'urban', chance: 4, hot: false },
  wasteland: { label: 'Badlands', color: '#9a6a4f', icon: '✕', difficult: true, navDC: 15, forageDC: 20, env: 'desert', chance: 15, hot: true },
});
export const TERRAIN_IDS = Object.freeze(Object.keys(TERRAINS));

export const SEASON_WEATHER = Object.freeze({
  spring: { default: ['clear', 'clear', 'rain', 'mist'], arctic: ['clear', 'snow'], desert: ['clear', 'clear', 'sandstorm'], swamp: ['mist', 'rain', 'clear'] },
  summer: { default: ['clear', 'clear', 'clear', 'storm'], arctic: ['clear', 'mist'], desert: ['clear', 'clear', 'sandstorm', 'embers'], jungle: ['rain', 'storm', 'clear'], swamp: ['mist', 'storm', 'clear'] },
  autumn: { default: ['clear', 'autumn', 'rain', 'mist'], arctic: ['snow', 'blizzard'], desert: ['clear', 'sandstorm'], forest: ['autumn', 'autumn', 'rain', 'mist'] },
  winter: { default: ['clear', 'snow', 'rain', 'mist'], arctic: ['snow', 'blizzard', 'blizzard'], desert: ['clear', 'clear'], mountains: ['snow', 'blizzard', 'clear'], jungle: ['rain', 'clear'] },
});
export const SEASONS = Object.freeze(['spring', 'summer', 'autumn', 'winter']);

/** A calendar season name ("Late Summer", "Fall", "Harvestide"...) -> spring|summer|autumn|winter. */
export function seasonKey(name) {
  const s = String(name ?? '').toLowerCase();
  if (/spring|thaw|bloom|vernal/.test(s)) return 'spring';
  if (/autumn|fall|harvest/.test(s)) return 'autumn';
  if (/winter|frost|snow|hiems/.test(s)) return 'winter';
  return 'summer';
}

/** Weather preset id for a day in `terrain` during `season`; rng() in [0, 1). */
export function weatherFor(terrain, season, rng = Math.random) {
  const table = SEASON_WEATHER[SEASONS.includes(season) ? season : 'summer'];
  const list = table[terrain] ?? table.default;
  return list[Math.min(list.length - 1, Math.floor(rng() * list.length))];
}

/** Terrain rules with the GM's overrides applied (settings.terrains[id] = { navDC, forageDC, chance, difficult }). */
export function terrainRules(id, settings = {}) {
  const base = TERRAINS[id];
  if (!base) return null;
  const o = settings?.terrains?.[id] ?? {};
  return { id, ...base, ...o };
}

// ------------------------------------------------------------ watches (time of day)
export const WATCHES = Object.freeze([
  { id: 'late-night', label: 'Late night', night: true },
  { id: 'dawn', label: 'Dawn', night: false },
  { id: 'morning', label: 'Morning', night: false },
  { id: 'afternoon', label: 'Afternoon', night: false },
  { id: 'evening', label: 'Evening', night: false },
  { id: 'night', label: 'Night', night: true },
]);

/** Index of the watch at minute-of-day `m` (day of `dayLen` minutes, 6 equal watches). */
export function watchAt(m, dayLen = 1440) {
  const w = dayLen / WATCHES.length;
  const x = ((m % dayLen) + dayLen) % dayLen;
  return Math.min(WATCHES.length - 1, Math.floor(x / w));
}

/**
 * Watch starts reached when time moves from `t0` to `t1` (absolute minutes):
 * [{ at, index }] for every watch boundary in (t0, t1]. Capped at `cap`.
 */
export function watchesCrossed(t0, t1, dayLen = 1440, cap = 60) {
  const out = [];
  if (!(t1 > t0)) return out;
  const w = dayLen / WATCHES.length;
  let k = Math.floor(t0 / w) + 1;
  while (k * w <= t1 && out.length < cap) {
    const at = Math.round(k * w);
    out.push({ at, index: watchAt(at, dayLen) });
    k++;
  }
  return out;
}

/** Encounter chance (%) for a terrain in a watch. */
export function encounterChance(terrain, night, settings = {}) {
  const t = terrainRules(terrain, settings);
  if (!t) return 0;
  const f = night ? Number(settings.nightFactor ?? 1.5) : 1;
  return Math.max(0, Math.min(100, Math.round(t.chance * f)));
}

// ------------------------------------------------------------ cells
export const cellKey = (c) => `${c.q},${c.r}`;
const KEY_RE = /^(-?\d{1,4}),(-?\d{1,4})$/;
/** "q,r" -> { q, r } or null (out of range or malformed). */
export function parseKey(key) {
  const m = KEY_RE.exec(String(key ?? ''));
  if (!m) return null;
  const q = Number(m[1]) + 0;
  const r = Number(m[2]) + 0;
  if (Math.abs(q) > LIMITS.coord || Math.abs(r) > LIMITS.coord) return null;
  return { q, r };
}
/** Canonical key ("-0" normalised) or null. */
export function cleanKey(key) {
  const c = parseKey(key);
  return c ? cellKey(c) : null;
}

const sizeOf = (grid) => (Number(grid?.size) > 0 ? Number(grid.size) : 70);
export const hasCells = (grid) => !!grid && !isGridless(grid);

/** The cell holding world point (x, y). */
export function cellAt(grid, x, y) {
  if (isHex(grid)) return pixelToHex(grid, x, y);
  const s = sizeOf(grid);
  return { q: Math.floor((x - (Number(grid?.offsetX) || 0)) / s) + 0, r: Math.floor((y - (Number(grid?.offsetY) || 0)) / s) + 0 };
}
/** World centre of a cell. */
export function cellCenter(grid, c) {
  if (isHex(grid)) return hexToPixel(grid, c.q, c.r);
  const s = sizeOf(grid);
  return { x: (Number(grid?.offsetX) || 0) + (c.q + 0.5) * s, y: (Number(grid?.offsetY) || 0) + (c.r + 0.5) * s };
}
/** Corners of a cell, in a consistent winding. */
export function cellCorners(grid, c) {
  if (isHex(grid)) return hexCorners(grid, c.q, c.r);
  const s = sizeOf(grid);
  const x = (Number(grid?.offsetX) || 0) + c.q * s;
  const y = (Number(grid?.offsetY) || 0) + c.r * s;
  return [{ x, y }, { x: x + s, y }, { x: x + s, y: y + s }, { x, y: y + s }];
}
/** Neighbouring cells (hex: 6; square: 8, as a diagonal step is one square in 5e). */
export function cellNeighbors(grid, c) {
  if (isHex(grid)) return hexNeighbors(c);
  const out = [];
  for (let dq = -1; dq <= 1; dq++) for (let dr = -1; dr <= 1; dr++) if (dq || dr) out.push({ q: c.q + dq, r: c.r + dr });
  return out;
}
/** Steps between two cells. */
export function cellDistance(grid, a, b) {
  if (isHex(grid)) return hexDistance(a, b);
  return Math.max(Math.abs(a.q - b.q), Math.abs(a.r - b.r));
}
export const adjacent = (grid, a, b) => cellDistance(grid, a, b) === 1;

/** Cells within `n` steps (n = 0: just the cell). */
export function cellsInRange(grid, c, n) {
  const out = [];
  for (let dq = -n; dq <= n; dq++) {
    for (let dr = -n; dr <= n; dr++) {
      const x = { q: c.q + dq, r: c.r + dr };
      if (cellDistance(grid, c, x) <= n) out.push(x);
    }
  }
  return out;
}

/** Straight cell path from a to b (excluding a), each step adjacent to the last. */
export function cellLine(grid, a, b) {
  const n = cellDistance(grid, a, b);
  const out = [];
  if (!n) return out;
  const pa = cellCenter(grid, a);
  const pb = cellCenter(grid, b);
  let prev = a;
  for (let i = 1; i <= n; i++) {
    const t = i / n;
    // Tiny nudge so lines along cell edges round consistently.
    const c = cellAt(grid, pa.x + (pb.x - pa.x) * t + 1e-3, pa.y + (pb.y - pa.y) * t + 2e-3);
    if (c.q === prev.q && c.r === prev.r) continue;
    if (!adjacent(grid, prev, c)) {
      // Rounding skipped a cell: step through a common neighbour.
      const mid = cellNeighbors(grid, prev).find((x) => adjacent(grid, x, c));
      if (mid) out.push(mid);
    }
    out.push(c);
    prev = c;
  }
  if (!out.length || cellKey(out[out.length - 1]) !== cellKey(b)) out.push(b);
  return out;
}

// ------------------------------------------------------------ outlines (fog sync)
const pk = (p) => `${Math.round(p.x * 10)},${Math.round(p.y * 10)}`;
const area = (pts) => {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    const q = pts[(i + 1) % pts.length];
    a += p.x * q.y - q.x * p.y;
  }
  return a / 2;
};

/**
 * Outline of a set of cells as closed loops: [{ pts: [{x, y}], hole }].
 * Outer loops wind like a single cell; holes (unlisted cells enclosed by the
 * set) wind the other way.
 */
export function outline(grid, keys) {
  const set = new Set(keys);
  const edges = new Map(); // undirected key -> { a, b, n }
  for (const key of set) {
    const c = parseKey(key);
    if (!c) continue;
    const pts = cellCorners(grid, c);
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      const ka = pk(a);
      const kb = pk(b);
      const u = ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
      const e = edges.get(u);
      if (e) e.n++;
      else edges.set(u, { a, b, ka, kb, n: 1 });
    }
  }
  const from = new Map(); // start point key -> [edge]
  for (const e of edges.values()) {
    if (e.n !== 1) continue;
    if (!from.has(e.ka)) from.set(e.ka, []);
    from.get(e.ka).push(e);
  }
  const ref = Math.sign(area(cellCorners(grid, { q: 0, r: 0 })));
  const loops = [];
  for (const list of from.values()) {
    while (list.length) {
      const first = list.pop();
      const pts = [first.a];
      let cur = first;
      let guard = 0;
      while (cur.kb !== first.ka && guard++ < 1e6) {
        pts.push(cur.b);
        const next = from.get(cur.kb);
        if (!next?.length) break;
        cur = next.pop();
      }
      if (pts.length >= 3) loops.push({ pts, hole: Math.sign(area(pts)) !== ref });
    }
  }
  return loops;
}

/**
 * Fog operations (fog module format) that reveal (`m: 'r'`) or hide (`m: 'h'`)
 * exactly these cells. One polygon per connected outline when the set has no
 * holes and every loop fits `maxPts`; otherwise one polygon per cell (never
 * reveals an enclosed cell that is not in the set).
 */
export function fogOpsFor(grid, keys, m = 'r', { maxPts = 300 } = {}) {
  const list = [...new Set(keys)].filter((k) => parseKey(k));
  if (!list.length) return [];
  const round = (p) => [Math.round(p.x * 10) / 10, Math.round(p.y * 10) / 10];
  const loops = outline(grid, list);
  if (loops.length && !loops.some((l) => l.hole || l.pts.length > maxPts)) {
    return loops.map((l) => ({ t: 'poly', m, pts: l.pts.flatMap(round) }));
  }
  return list.map((k) => ({ t: 'poly', m, pts: cellCorners(grid, parseKey(k)).flatMap(round) }));
}

/**
 * Fog operations that show every explored cell and nothing else, for a fresh
 * fog record (after a reset): outer loops revealed, holes hidden again, and
 * explored islands inside holes revealed cell by cell.
 */
export function fogRebuild(grid, keys, { maxPts = 300 } = {}) {
  const list = [...new Set(keys)].filter((k) => parseKey(k));
  if (!list.length) return [];
  const loops = outline(grid, list);
  if (loops.some((l) => l.pts.length > maxPts)) return fogOpsFor(grid, list, 'r', { maxPts });
  const round = (p) => [Math.round(p.x * 10) / 10, Math.round(p.y * 10) / 10];
  const ops = loops.filter((l) => !l.hole).map((l) => ({ t: 'poly', m: 'r', pts: l.pts.flatMap(round) }));
  const holes = loops.filter((l) => l.hole);
  for (const h of holes) ops.push({ t: 'poly', m: 'h', pts: h.pts.flatMap(round) });
  if (holes.length) {
    for (const k of list) {
      const c = cellCenter(grid, parseKey(k));
      if (holes.some((h) => inside(h.pts, c))) ops.push({ t: 'poly', m: 'r', pts: cellCorners(grid, parseKey(k)).flatMap(round) });
    }
  }
  return ops;
}

function inside(pts, p) {
  let hit = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = pts[i];
    const b = pts[j];
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) hit = !hit;
  }
  return hit;
}

// ------------------------------------------------------------ cleaning (untrusted input)
const str = (v, max) => String(v ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max);
const int = (v, lo, hi, d) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, Math.round(n))) : d;
};
const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
export const cleanId = (v) => (typeof v === 'string' && ID_RE.test(v) ? v : null);

export const POI_ICONS = Object.freeze(['★', '⌂', '♜', '✝', '⚑', '☠', '⛏', '◉', '⛺', '♨', '⚔', '?']);

/** A point of interest: { id, name, icon, entryId, hidden, notes }. `id` and `entryId` are checked by the caller. */
export function cleanPoi(raw, { id, entryId = null } = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    id,
    name: str(src.name, LIMITS.poiName) || 'Point of interest',
    icon: POI_ICONS.includes(src.icon) ? src.icon : '★',
    entryId,
    hidden: src.hidden !== false, // new POIs start hidden: a GM reveals them
    notes: str(src.notes, LIMITS.notes),
  };
}

/** A hidden feature: { id, text, hidden }. */
export function cleanFeature(raw, { id } = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return { id, text: str(src.text, LIMITS.featureText), hidden: src.hidden !== false };
}

export const SUPPLY_MODES = Object.freeze(['off', 'track', 'partyinv']);
export const ENCOUNTER_MODES = Object.freeze(['off', 'prompt', 'auto']);
export const DIFFICULTIES = Object.freeze(['easy', 'medium', 'hard', 'deadly']);

export const DEFAULT_SETTINGS = Object.freeze({
  encounters: 'prompt',
  difficulty: 'medium',
  nightFactor: 1.5,
  navigation: true,
  weather: true,
  supplies: 'track',
  autoExhaustion: true,
  logToJournal: true,
  logVis: 'all',
  revealRadius: 1,
  forageYield: '1d6',
  terrains: {},
});

/** GM settings (partial patch on top of `base`). */
export function cleanSettings(raw, base = DEFAULT_SETTINGS, { fail = (m) => { throw new Error(m); } } = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = structuredClone({ ...DEFAULT_SETTINGS, ...base });
  if (src.encounters !== undefined) out.encounters = ENCOUNTER_MODES.includes(src.encounters) ? src.encounters : fail('Unknown encounter mode');
  if (src.difficulty !== undefined) out.difficulty = DIFFICULTIES.includes(src.difficulty) ? src.difficulty : fail('Unknown difficulty');
  if (src.nightFactor !== undefined) out.nightFactor = Math.max(0, Math.min(4, Math.round(Number(src.nightFactor) * 100) / 100 || 0));
  for (const k of ['navigation', 'weather', 'autoExhaustion', 'logToJournal']) if (src[k] !== undefined) out[k] = src[k] === true;
  if (src.supplies !== undefined) out.supplies = SUPPLY_MODES.includes(src.supplies) ? src.supplies : fail('Unknown supply mode');
  if (src.logVis !== undefined) out.logVis = src.logVis === 'private' ? 'private' : 'all';
  if (src.revealRadius !== undefined) out.revealRadius = int(src.revealRadius, 0, 3, 1);
  if (src.forageYield !== undefined) {
    const y = str(src.forageYield, 20);
    out.forageYield = /^\d{1,2}d\d{1,3}([+-]\d{1,3})?$/.test(y) ? y : fail('Forage yield must look like 1d6 or 2d4+1');
  }
  if (src.terrains !== undefined) {
    const t = src.terrains && typeof src.terrains === 'object' ? src.terrains : {};
    const next = { ...out.terrains };
    for (const id of TERRAIN_IDS) {
      if (!Object.hasOwn(t, id)) continue;
      const o = t[id];
      if (o === null) {
        delete next[id];
        continue;
      }
      if (!o || typeof o !== 'object') continue;
      const cur = { ...(next[id] ?? {}) };
      if (o.navDC !== undefined) cur.navDC = int(o.navDC, 0, 30, 0);
      if (o.forageDC !== undefined) cur.forageDC = int(o.forageDC, 0, 30, 0);
      if (o.chance !== undefined) cur.chance = int(o.chance, 0, 100, 0);
      if (o.difficult !== undefined) cur.difficult = o.difficult === true;
      next[id] = cur;
    }
    out.terrains = next;
  }
  return out;
}

// ------------------------------------------------------------ supplies
/** Food (lb) and water (gal) a party of `n` characters needs for a day. */
export const dailyNeeds = (n, hot = false) => ({ food: n, water: n * (hot ? 2 : 1) });

/** Days a character can go without food (SRD): 3 + CON modifier, minimum 1. */
export const foodlessLimit = (conMod) => Math.max(1, 3 + (Number(conMod) || 0));

/**
 * Water outcome for one character who got `got` of `need` gallons:
 * 'ok' | 'save' (half: DC 15 CON save) | 'fail' (less: automatic exhaustion).
 */
export function waterOutcome(got, need) {
  if (got >= need) return 'ok';
  if (got * 2 >= need) return 'save';
  return 'fail';
}

// ------------------------------------------------------------ votes
export function tally(votes = {}) {
  const out = { fast: 0, normal: 0, slow: 0 };
  for (const v of Object.values(votes)) if (Object.hasOwn(out, v)) out[v]++;
  return out;
}

// ------------------------------------------------------------ player view
/** Parties a viewer travels with: members null = everyone (and spectators). */
export function partiesOf(scene, viewer) {
  return (scene?.parties ?? []).filter((p) => p.members === null || (viewer?.id && p.members.includes(viewer.id)));
}

/**
 * What a non-GM viewer may know about one scene. Only cells explored by one
 * of their parties appear at all; GM notes, hidden features, hidden POIs,
 * planned routes, prompts, the "lost" flag and other parties never do.
 * `canViewEntry(id)` decides journal links of POIs.
 */
export function playerView(scene, viewer, { canViewEntry = () => false } = {}) {
  const mine = partiesOf(scene, viewer);
  const explored = new Set();
  const visited = new Set();
  for (const p of mine) {
    for (const k of p.explored ?? []) explored.add(k);
    for (const k of p.visited ?? []) visited.add(k);
  }
  const cells = {};
  for (const k of explored) {
    const c = scene.cells?.[k];
    const out = { v: visited.has(k) ? 1 : 0 };
    if (c?.t) out.t = c.t;
    const pois = (c?.pois ?? []).filter((x) => !x.hidden).map((x) => ({ id: x.id, name: x.name, icon: x.icon, entryId: x.entryId && canViewEntry(x.entryId) ? x.entryId : null }));
    if (pois.length) out.pois = pois;
    const feats = (c?.features ?? []).filter((x) => !x.hidden).map((x) => ({ id: x.id, text: x.text }));
    if (feats.length) out.features = feats;
    cells[k] = out;
  }
  return {
    enabled: true,
    gm: false,
    milesPerHex: scene.milesPerHex,
    fogSync: !!scene.fogSync,
    cells,
    explored: [...explored],
    parties: mine.map((p) => ({
      id: p.id,
      name: p.name,
      color: p.color,
      at: p.at,
      pace: p.pace,
      trail: (p.trail ?? []).filter((k) => explored.has(k)),
      day: p.day ? { n: p.day.n, minutes: p.day.minutes, miles: p.day.miles, hot: !!p.day.hot, weather: p.day.weather ?? null } : null,
      votes: tally(p.votes),
      myVote: viewer?.id ? p.votes?.[viewer.id] ?? null : null,
      member: !!(viewer?.id && (p.members === null || p.members.includes(viewer.id))) && viewer.role !== 'spectator',
      supplies: p.supplies ? { food: p.supplies.food, water: p.supplies.water } : null,
      log: (p.log ?? []).slice(-10).map((d) => ({ n: d.n, date: d.date, miles: d.miles, route: d.route.filter((x) => explored.has(x.k)), events: d.events.filter((e) => e.pub).map((e) => ({ text: e.text, kind: e.kind })), entryId: d.entryId && canViewEntry(d.entryId) ? d.entryId : null })),
    })),
  };
}
