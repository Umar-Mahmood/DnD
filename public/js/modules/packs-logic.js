// Prefabs & content packs (F-051): pure logic shared by the server, the
// browser (stamp ghost) and the tests. No DOM, no Node APIs.
//
// A prefab stores everything relative to an ANCHOR: a grid intersection of the
// scene it was captured from (the centre of the selection, snapped). Stamping
// maps every point p to  target + rotate(p * scale, rot)  where `target` is the
// clicked point (snapped to the target scene's grid intersections), `rot` is a
// number of 90° clockwise steps and `scale` = target cell size / source cell
// size, so a prefab captured on a 70 px grid lands correctly on a 100 px one.
// Because the anchor is an intersection and rotation is by quarter turns, a
// token centred in a cell stays centred in a cell after any rotation.

// Hex scenes (F-035): the anchor is a hex centre and `rot` counts 60° steps
// (0-5), so hex centres and corners land on hex centres and corners again;
// snapped token centres are re-snapped to the target's hex lattice.
import { isHex, isGridless, pixelToHex, hexToPixel, snapTokenCenter } from './hex-geometry.js';

export const PREFAB_VERSION = 1;
export const PACK_FORMAT = 'rollhaven-pack';
export const PACK_FORMAT_VERSION = 1;
export const PACK_EXT = 'rhpack';

export const PREFAB_LIMITS = Object.freeze({
  tokens: 100,
  sheets: 50,
  walls: 1000,
  drawings: 300,
  drawingNumbers: 120000, // coordinates over all drawings
  templates: 50,
  pins: 30,
  bodyChars: 20000, // journal entry body carried by a pin
  sheetBytes: 64 * 1024, // one NPC sheet's JSON
  dataBytes: 2 * 1024 * 1024, // a whole prefab's JSON
});

export const LICENSES = Object.freeze([
  { id: 'CC0-1.0', label: 'CC0 1.0 — no rights reserved', url: 'https://creativecommons.org/publicdomain/zero/1.0/' },
  { id: 'CC-BY-4.0', label: 'CC BY 4.0 — reuse with credit', url: 'https://creativecommons.org/licenses/by/4.0/' },
  { id: 'CC-BY-SA-4.0', label: 'CC BY-SA 4.0 — credit, share alike', url: 'https://creativecommons.org/licenses/by-sa/4.0/' },
  { id: 'CC-BY-NC-4.0', label: 'CC BY-NC 4.0 — credit, non-commercial', url: 'https://creativecommons.org/licenses/by-nc/4.0/' },
  { id: 'personal', label: 'Personal use only — all rights reserved', url: null },
]);
export const LICENSE_IDS = LICENSES.map((l) => l.id);

/** Pack content kinds, in import order (monsters before the encounters that use them). */
export const KINDS = Object.freeze(['monsters', 'encounters', 'journal', 'handouts', 'generators', 'maps', 'prefabs']);
export const KIND_INFO = Object.freeze({
  monsters: { label: 'Homebrew monsters', one: 'monster', dest: 'room' },
  encounters: { label: 'Encounters', one: 'encounter', dest: 'room' },
  journal: { label: 'Journal entries', one: 'journal entry', dest: 'room' },
  handouts: { label: 'Handouts', one: 'handout', dest: 'room' },
  generators: { label: 'Generator favourites', one: 'favourite', dest: 'room' },
  maps: { label: 'Maps', one: 'map', dest: 'library' },
  prefabs: { label: 'Prefabs', one: 'prefab', dest: 'library' },
});
export const RESOLUTIONS = Object.freeze(['rename', 'skip', 'replace']);

const r1 = (n) => Math.round(n * 10) / 10;
export const normRot = (rot) => ((Math.round(Number(rot) || 0) % 4) + 4) % 4;

/** Rotate (x, y) by `rot` quarter turns clockwise (screen coordinates, y down). */
export function rotate(x, y, rot) {
  switch (normRot(rot)) {
    case 1: return [-y, x];
    case 2: return [-x, -y];
    case 3: return [y, -x];
    default: return [x, y];
  }
}

/** Nearest grid intersection of (x, y) (hex: nearest hex centre; gridless: unchanged). grid: { type?, size, offsetX, offsetY }. */
export function snapToGrid(x, y, grid) {
  if (isGridless(grid)) return [Number(x) || 0, Number(y) || 0];
  if (isHex(grid)) {
    const h = pixelToHex(grid, Number(x) || 0, Number(y) || 0);
    const c = hexToPixel(grid, h.q, h.r);
    return [c.x, c.y];
  }
  const size = Number(grid?.size) > 0 ? Number(grid.size) : 70;
  const ox = Number(grid?.offsetX) || 0;
  const oy = Number(grid?.offsetY) || 0;
  return [ox + Math.round((x - ox) / size) * size, oy + Math.round((y - oy) / size) * size];
}

/** Where and how a prefab lands: { x, y, rot, scale }. */
export function placement(prefab, { x, y, rot = 0, grid = null, snap = true }) {
  const cell = Number(prefab?.cell) > 0 ? Number(prefab.cell) : 70;
  const target = Number(grid?.size) > 0 ? Number(grid.size) : cell;
  const scale = Math.min(10, Math.max(0.1, target / cell));
  let px = Number(x) || 0;
  let py = Number(y) || 0;
  if (snap && grid) [px, py] = snapToGrid(px, py, grid);
  if (isHex(grid)) {
    const place = { x: px, y: py, rot: (((Math.round(Number(rot) || 0) % 6) + 6) % 6), scale, step: 60 };
    // Only the fields snapTokenCenter needs: `place` goes back to the client as JSON.
    if (snap) place.grid = { type: grid.type, size: Number(grid.size), offsetX: Number(grid.offsetX) || 0, offsetY: Number(grid.offsetY) || 0 };
    return place;
  }
  return { x: px, y: py, rot: normRot(rot), scale };
}

/** Degrees one `rot` step turns: 90 (square, gridless) or 60 (hex placements). */
export const rotStep = (place) => (place?.step === 60 ? 60 : 90);

/** Map a prefab-relative point to the scene. */
export function mapPoint(px, py, place) {
  let rx;
  let ry;
  if (rotStep(place) === 60) {
    const a = (place.rot * Math.PI) / 3;
    const x = px * place.scale;
    const y = py * place.scale;
    rx = x * Math.cos(a) - y * Math.sin(a);
    ry = x * Math.sin(a) + y * Math.cos(a);
  } else [rx, ry] = rotate(px * place.scale, py * place.scale, place.rot);
  return [r1(place.x + rx), r1(place.y + ry)];
}

/**
 * The prefab's contents in scene coordinates (a new object; the input is not changed).
 * Tokens keep their size in cells; drawings scale widths and text; templates turn with it.
 */
export function transformPrefab(prefab, place) {
  const pt = (x, y) => mapPoint(x, y, place);
  const tokens = (prefab.tokens ?? []).map((t) => {
    let [x, y] = pt(t.x, t.y);
    if (place.grid) ({ x, y } = snapTokenCenter(x, y, t.size ?? 1, place.grid)); // hex target: back onto hex centres/corners
    return { ...t, x: r1(x), y: r1(y) };
  });
  const walls = (prefab.walls ?? []).map((w) => {
    const [x1, y1] = pt(w.x1, w.y1);
    const [x2, y2] = pt(w.x2, w.y2);
    return { ...w, x1, y1, x2, y2 };
  });
  const drawings = (prefab.drawings ?? []).map((d) => {
    const pts = [];
    for (let i = 0; i + 1 < d.pts.length; i += 2) pts.push(...pt(d.pts[i], d.pts[i + 1]));
    const out = { ...d, pts, width: r1(d.width * place.scale) };
    if (d.kind === 'text') out.size = Math.round(d.size * place.scale);
    return out;
  });
  const templates = (prefab.templates ?? []).map((t) => {
    const [x, y] = pt(t.x, t.y);
    return { ...t, x, y, angle: (((Number(t.angle) || 0) + rotStep(place) * place.rot) % 360 + 360) % 360 };
  });
  const pins = (prefab.pins ?? []).map((p) => {
    const [x, y] = pt(p.x, p.y);
    return { ...p, x, y };
  });
  return { tokens, walls, drawings, templates, pins };
}

/** Bounding box of a prefab's contents, relative to its anchor: { x1, y1, x2, y2 }. */
export function prefabBounds(prefab) {
  let x1 = Infinity;
  let y1 = Infinity;
  let x2 = -Infinity;
  let y2 = -Infinity;
  const add = (x, y, r = 0) => {
    x1 = Math.min(x1, x - r);
    y1 = Math.min(y1, y - r);
    x2 = Math.max(x2, x + r);
    y2 = Math.max(y2, y + r);
  };
  const cell = Number(prefab?.cell) > 0 ? prefab.cell : 70;
  for (const t of prefab?.tokens ?? []) add(t.x, t.y, ((t.size ?? 1) * cell) / 2);
  for (const w of prefab?.walls ?? []) {
    add(w.x1, w.y1);
    add(w.x2, w.y2);
  }
  for (const d of prefab?.drawings ?? []) for (let i = 0; i + 1 < d.pts.length; i += 2) add(d.pts[i], d.pts[i + 1]);
  for (const t of prefab?.templates ?? []) add(t.x, t.y);
  for (const p of prefab?.pins ?? []) add(p.x, p.y);
  if (x1 === Infinity) return { x1: -cell / 2, y1: -cell / 2, x2: cell / 2, y2: cell / 2 };
  return { x1, y1, x2, y2 };
}

export function prefabCounts(prefab) {
  return {
    tokens: prefab?.tokens?.length ?? 0,
    walls: prefab?.walls?.length ?? 0,
    drawings: prefab?.drawings?.length ?? 0,
    templates: prefab?.templates?.length ?? 0,
    pins: prefab?.pins?.length ?? 0,
    sheets: prefab?.sheets?.length ?? 0,
  };
}

export function countsLabel(c) {
  const parts = [];
  const add = (n, one, many = `${one}s`) => n && parts.push(`${n} ${n === 1 ? one : many}`);
  add(c.tokens, 'token');
  add(c.walls, 'wall');
  add(c.drawings, 'drawing');
  add(c.templates, 'template');
  add(c.pins, 'pin');
  add(c.sheets, 'NPC sheet');
  return parts.join(' · ') || 'empty';
}

/** "Name", "Name (2)", ... not in `taken` (a Set of lower-cased names). */
export function uniqueName(name, taken, max = 60) {
  const base = String(name).slice(0, max - 5).trim() || 'Untitled';
  if (!taken.has(base.toLowerCase())) return base;
  for (let i = 2; i < 1000; i++) {
    const n = `${base} (${i})`;
    if (!taken.has(n.toLowerCase())) return n;
  }
  return `${base} (${Date.now() % 100000})`;
}

/** File name for a pack download. */
export const packFileName = (title, version) =>
  `${String(title).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'pack'}${version ? `-${String(version).replace(/[^0-9A-Za-z.]+/g, '')}` : ''}.${PACK_EXT}`;
