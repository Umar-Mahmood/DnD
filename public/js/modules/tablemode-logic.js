// Physical table mode (F-058): pure maths and settings, shared by the server
// (validation), the display page, the GM panel and tests. No DOM here.
//
// Coordinates
//   screen  CSS pixels of the physical display, origin top-left, W x H.
//   board   the board canvas' own frame. For a rotation of 90/270 the board
//           box is H x W, centred on the screen and turned by `rotation`
//           degrees clockwise around the screen centre (CSS rotate()).
//   world   map pixels (board.view: screen = world * scale + offset).

export const CARD_WIDTH_IN = 85.6 / 25.4; // ISO/IEC 7810 ID-1 (credit card): 85.60 mm x 53.98 mm
export const CARD_HEIGHT_IN = 53.98 / 25.4;
export const ROTATIONS = Object.freeze([0, 90, 180, 270]);
export const EDGES = Object.freeze(['bottom', 'right', 'top', 'left']);
export const CAMERA_MODES = Object.freeze(['party', 'turn', 'region', 'map']);
export const SCALE_MODES = Object.freeze(['physical', 'fit']);
export const MINIS_MODES = Object.freeze(['off', 'party', 'all']);
export const MIN_SCALE = 0.05; // = core board limits
export const MAX_SCALE = 8;
export const DIAGONAL_RANGE = Object.freeze([10, 200]); // inches
export const PPI_RANGE = Object.freeze([8, 600]); // CSS px per inch
export const INCHES_PER_CELL_RANGE = Object.freeze([0.5, 3]);
export const DICE_SECONDS_RANGE = Object.freeze([2, 30]);
const COORD = 1e6;

export const DEFAULTS = Object.freeze({
  camera: 'party', // party | turn (falls back to party) | region | map
  region: null, // { mapId, x, y, w, h } world rect on one scene
  rotation: 0,
  scaleMode: 'physical', // physical: 1 grid square = inchesPerCell inches; fit: zoom to the target
  inchesPerCell: 1,
  diagonal: 0, // screen diagonal in inches set by the GM (0 = unknown); a card calibration on the display wins
  minis: 'off', // hide token discs where physical miniatures stand: off | party | all
  edges: Object.freeze(['bottom', 'top']), // table sides with players (turn banner + dice there)
  mirrorInit: true, // initiative on every active side (else only the first)
  turn: true,
  dice: true,
  init: true,
  diceSeconds: 6,
});

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const finite = (v) => typeof v === 'number' && Number.isFinite(v);

// ------------------------------------------------------------------ scale

/** CSS px per inch from a screen diagonal (inches) and the screen size in CSS px. */
export function ppiFromDiagonal(diagonalIn, screenW, screenH) {
  if (![diagonalIn, screenW, screenH].every(finite) || diagonalIn <= 0 || screenW <= 0 || screenH <= 0) return null;
  const ppi = Math.hypot(screenW, screenH) / diagonalIn;
  return ppi >= PPI_RANGE[0] && ppi <= PPI_RANGE[1] ? ppi : null;
}

/** CSS px per inch from the on-screen width (CSS px) of a box matched to a real credit card. */
export function ppiFromCard(cardWidthPx) {
  if (!finite(cardWidthPx) || cardWidthPx <= 0) return null;
  const ppi = cardWidthPx / CARD_WIDTH_IN;
  return ppi >= PPI_RANGE[0] && ppi <= PPI_RANGE[1] ? ppi : null;
}

/** Board scale (CSS px per map px) so one grid square measures `inchesPerCell` inches. */
export function physicalScale({ ppi, inchesPerCell = 1, gridSize }) {
  if (![ppi, inchesPerCell, gridSize].every(finite) || ppi <= 0 || inchesPerCell <= 0 || gridSize <= 0) return null;
  return clamp((ppi * inchesPerCell) / gridSize, MIN_SCALE, MAX_SCALE);
}

/** Inverse of physicalScale: how many inches one grid square measures at `scale`. */
export function cellInches({ scale, ppi, gridSize }) {
  if (![scale, ppi, gridSize].every(finite) || ppi <= 0) return null;
  return (scale * gridSize) / ppi;
}

/**
 * The display's CSS px per inch: a card calibration on the display itself wins,
 * then the GM's diagonal (with the physical screen size), else null (uncalibrated).
 */
export function resolvePpi({ localPpi, diagonal, screenW, screenH }) {
  if (finite(localPpi) && localPpi >= PPI_RANGE[0] && localPpi <= PPI_RANGE[1]) return { ppi: localPpi, source: 'card' };
  const d = ppiFromDiagonal(diagonal, screenW, screenH);
  return d ? { ppi: d, source: 'diagonal' } : { ppi: null, source: null };
}

// --------------------------------------------------------------- rotation

export function normRotation(r) {
  const n = Math.round(Number(r) / 90) * 90;
  const v = ((Number.isFinite(n) ? n : 0) % 360 + 360) % 360;
  return v;
}

/** Layout box of the board element for a rotation (before the CSS rotate of its canvases). */
export function boardBox(rotation, W, H) {
  const quarter = normRotation(rotation) % 180 !== 0;
  const w = quarter ? H : W;
  const h = quarter ? W : H;
  return { w, h, left: (W - w) / 2, top: (H - h) / 2 };
}

/** Board-frame point (0..w, 0..h) -> screen point, for a board turned `rotation` degrees clockwise. */
export function boardToScreen(x, y, rotation, W, H) {
  const { w, h } = boardBox(rotation, W, H);
  const dx = x - w / 2;
  const dy = y - h / 2;
  let sx;
  let sy;
  switch (normRotation(rotation)) {
    case 90: [sx, sy] = [-dy, dx]; break;
    case 180: [sx, sy] = [-dx, -dy]; break;
    case 270: [sx, sy] = [dy, -dx]; break;
    default: [sx, sy] = [dx, dy];
  }
  return { x: sx + W / 2, y: sy + H / 2 };
}

/** Screen point -> board-frame point (inverse of boardToScreen). */
export function screenToBoard(x, y, rotation, W, H) {
  const { w, h } = boardBox(rotation, W, H);
  const dx = x - W / 2;
  const dy = y - H / 2;
  let bx;
  let by;
  switch (normRotation(rotation)) {
    case 90: [bx, by] = [dy, -dx]; break;
    case 180: [bx, by] = [-dx, -dy]; break;
    case 270: [bx, by] = [-dy, dx]; break;
    default: [bx, by] = [dx, dy];
  }
  return { x: bx + w / 2, y: by + h / 2 };
}

/** Which screen edge the top of the map faces after rotating it (0 -> 'top'). */
export function mapTopEdge(rotation) {
  return { 0: 'top', 90: 'right', 180: 'bottom', 270: 'left' }[normRotation(rotation)];
}

/**
 * CSS rotation (degrees) for overlay text read by someone sitting at `edge`:
 * text "up" points from that edge toward the screen centre.
 */
export function edgeRotation(edge) {
  return { bottom: 0, left: 90, top: 180, right: 270 }[edge] ?? 0;
}

/** Length (CSS px) of an edge's overlay strip. */
export function edgeLength(edge, W, H) {
  return edge === 'left' || edge === 'right' ? H : W;
}

/** Sides that show initiative: all active sides when mirrored, else only the first. */
export function initEdges(settings) {
  const edges = settings.edges?.length ? settings.edges : ['bottom'];
  return settings.mirrorInit ? [...edges] : [edges[0]];
}

// ----------------------------------------------------------------- camera

/** Bounding box of tokens (centre + radius) on `mapId`. */
export function tokenBounds(tokens, { mapId = null, gridSize = 70 } = {}) {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  let n = 0;
  for (const t of tokens) {
    if (!t || !finite(t.x) || !finite(t.y)) continue;
    if (mapId && t.mapId && t.mapId !== mapId) continue;
    const r = ((finite(t.size) && t.size > 0 ? t.size : 1) * gridSize) / 2;
    x0 = Math.min(x0, t.x - r);
    y0 = Math.min(y0, t.y - r);
    x1 = Math.max(x1, t.x + r);
    y1 = Math.max(y1, t.y + r);
    n++;
  }
  return n ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0, n } : null;
}

/** Party = tokens owned by a (non-GM, non-spectator) player. */
export function partyTokens(tokens, players) {
  const ids = new Set((players ?? []).filter((p) => p && p.role === 'player').map((p) => p.id));
  return [...tokens].filter((t) => t && t.ownerId && ids.has(t.ownerId));
}

/** Grow a rect so it is at least `minW` x `minH` and padded by `pad` on every side. */
export function padRect(r, pad, minW = 0, minH = 0) {
  const w = Math.max(r.w + pad * 2, minW);
  const h = Math.max(r.h + pad * 2, minH);
  return { x: r.x + r.w / 2 - w / 2, y: r.y + r.h / 2 - h / 2, w, h };
}

/** Scale that fits rect into a w x h viewport (with `margin` CSS px around). */
export function fitScale(rect, w, h, margin = 24) {
  if (!rect || rect.w <= 0 || rect.h <= 0 || w <= 0 || h <= 0) return null;
  return clamp(Math.min((w - margin * 2) / rect.w, (h - margin * 2) / rect.h), MIN_SCALE, MAX_SCALE);
}

/**
 * Where the display camera should look.
 *   settings  table mode settings
 *   tokens    tokens the display received (already filtered by the server)
 *   players   presence list ({ id, role })
 *   combat    initiative state ({ active, turnId, entries })
 *   mapId     the scene shown; bounds = its world rect; gridSize in map px
 *   view      { w, h } board size in CSS px (board frame, i.e. after rotation)
 *   ppi       CSS px per inch or null (uncalibrated: physical falls back to fit)
 * Returns { x, y, scale, mode } or null (nothing to look at).
 */
export function cameraTarget({ settings, tokens = [], players = [], combat = null, mapId = null, bounds = null, gridSize = 70, view, ppi = null }) {
  const s = settings ?? DEFAULTS;
  const g = gridSize > 0 ? gridSize : 70;
  const onMap = [...tokens].filter((t) => !mapId || !t.mapId || t.mapId === mapId);
  let rect = null;
  let mode = s.camera;
  if (mode === 'region') {
    if (s.region && (!mapId || s.region.mapId === mapId)) rect = { x: s.region.x, y: s.region.y, w: s.region.w, h: s.region.h };
    else mode = 'party';
  }
  if (mode === 'turn') {
    const e = combat?.active && combat.turnId ? combat.entries?.find((x) => x.id === combat.turnId) : null;
    const t = e && onMap.find((x) => x.id === e.tokenId);
    if (t) rect = padRect({ x: t.x, y: t.y, w: 0, h: 0 }, 0, g * 12, g * 12);
    else mode = 'party';
  }
  if (mode === 'party') {
    const b = tokenBounds(partyTokens(onMap, players), { gridSize: g });
    if (b) rect = padRect(b, g * 2, g * 8, g * 8);
    else mode = 'map';
  }
  if (mode === 'map') rect = bounds && bounds.w > 0 && bounds.h > 0 ? { ...bounds } : null;
  if (!rect) return null;
  const cx = rect.x + rect.w / 2;
  const cy = rect.y + rect.h / 2;
  const phys = s.scaleMode === 'physical' && ppi ? physicalScale({ ppi, inchesPerCell: s.inchesPerCell, gridSize: g }) : null;
  const scale = phys ?? fitScale(rect, view?.w ?? 0, view?.h ?? 0);
  if (!scale) return null;
  return { x: cx, y: cy, scale, mode, physical: !!phys, rect };
}

/**
 * Dead zone: true when `rect` already lies inside the central `inner` part of
 * the current view, so a camera following the party does not slide the map
 * under physical miniatures for every small step.
 */
export function insideDeadZone(viewRect, rect, inner = 0.7) {
  if (!viewRect || !rect) return false;
  const iw = viewRect.w * inner;
  const ih = viewRect.h * inner;
  const ix = viewRect.x + (viewRect.w - iw) / 2;
  const iy = viewRect.y + (viewRect.h - ih) / 2;
  return rect.x >= ix && rect.y >= iy && rect.x + rect.w <= ix + iw && rect.y + rect.h <= iy + ih;
}

/** World rect shown by a board (w x h CSS px) centred on (x, y) at `scale`. */
export function visibleWorldRect({ x, y, scale, w, h }) {
  if (![x, y, scale, w, h].every(finite) || scale <= 0) return null;
  const ww = w / scale;
  const hh = h / scale;
  return { x: x - ww / 2, y: y - hh / 2, w: ww, h: hh };
}

// --------------------------------------------------------------- settings

/** Region rect from untrusted input, or null. */
export function cleanRegion(r, mapId) {
  if (!r || typeof r !== 'object') return null;
  const n = [r.x, r.y, r.w, r.h].map(Number);
  if (!n.every(Number.isFinite)) return null;
  const [x, y, w, h] = n;
  if (w < 10 || h < 10) return null;
  const id = typeof mapId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(mapId) ? mapId : null;
  if (!id) return null;
  const c = (v) => Math.round(clamp(v, -COORD, COORD) * 100) / 100;
  return { mapId: id, x: c(x), y: c(y), w: c(Math.min(w, COORD)), h: c(Math.min(h, COORD)) };
}

/**
 * Merge an untrusted partial update into settings (unknown keys and bad values
 * are ignored, numbers clamped). `region` is handled by the caller (it needs
 * the GM's scene). Returns a fresh object.
 */
export function mergeSettings(prev, patch) {
  const base = normalizeSettings(prev);
  const p = patch && typeof patch === 'object' ? patch : {};
  const out = { ...base, edges: [...base.edges] };
  if (CAMERA_MODES.includes(p.camera)) out.camera = p.camera;
  if (p.rotation !== undefined && finite(Number(p.rotation))) out.rotation = normRotation(p.rotation);
  if (SCALE_MODES.includes(p.scaleMode)) out.scaleMode = p.scaleMode;
  if (MINIS_MODES.includes(p.minis)) out.minis = p.minis;
  if (p.inchesPerCell !== undefined && finite(Number(p.inchesPerCell))) {
    out.inchesPerCell = Math.round(clamp(Number(p.inchesPerCell), ...INCHES_PER_CELL_RANGE) * 100) / 100;
  }
  if (p.diagonal !== undefined && finite(Number(p.diagonal))) {
    const d = Number(p.diagonal);
    out.diagonal = d <= 0 ? 0 : Math.round(clamp(d, ...DIAGONAL_RANGE) * 10) / 10;
  }
  if (p.diceSeconds !== undefined && finite(Number(p.diceSeconds))) out.diceSeconds = Math.round(clamp(Number(p.diceSeconds), ...DICE_SECONDS_RANGE));
  if (Array.isArray(p.edges)) {
    const e = EDGES.filter((x) => p.edges.includes(x));
    out.edges = e.length ? e : ['bottom'];
  }
  for (const k of ['mirrorInit', 'turn', 'dice', 'init']) if (typeof p[k] === 'boolean') out[k] = p[k];
  return out;
}

/** Canonical settings from stored (possibly old or partial) data. */
export function normalizeSettings(s) {
  const src = s && typeof s === 'object' ? s : {};
  const out = { ...DEFAULTS, edges: [...DEFAULTS.edges] };
  if (CAMERA_MODES.includes(src.camera)) out.camera = src.camera;
  if (finite(src.rotation)) out.rotation = normRotation(src.rotation);
  if (SCALE_MODES.includes(src.scaleMode)) out.scaleMode = src.scaleMode;
  if (MINIS_MODES.includes(src.minis)) out.minis = src.minis;
  if (finite(src.inchesPerCell)) out.inchesPerCell = clamp(src.inchesPerCell, ...INCHES_PER_CELL_RANGE);
  if (finite(src.diagonal)) out.diagonal = src.diagonal <= 0 ? 0 : clamp(src.diagonal, ...DIAGONAL_RANGE);
  if (finite(src.diceSeconds)) out.diceSeconds = clamp(Math.round(src.diceSeconds), ...DICE_SECONDS_RANGE);
  if (Array.isArray(src.edges)) {
    const e = EDGES.filter((x) => src.edges.includes(x));
    if (e.length) out.edges = e;
  }
  for (const k of ['mirrorInit', 'turn', 'dice', 'init']) if (typeof src[k] === 'boolean') out[k] = src[k];
  out.region = src.region ? cleanRegion(src.region, src.region.mapId) : null;
  return out;
}

/** What one viewer receives: a region on another scene is withheld (scene ids/rects are GM info). */
export function settingsView(settings, viewerMapId) {
  const s = normalizeSettings(settings);
  if (s.region && s.region.mapId !== viewerMapId) s.region = null;
  return s;
}

/** Clean a display's self-report (metrics shown to the GM only). */
export function cleanReport(r) {
  const o = r && typeof r === 'object' ? r : {};
  const num = (v, lo, hi) => (finite(Number(v)) ? Math.round(clamp(Number(v), lo, hi) * 100) / 100 : null);
  const view = o.view && typeof o.view === 'object' ? o.view : null;
  const vr = view && [view.x, view.y, view.w, view.h].every((v) => finite(Number(v))) && Number(view.w) > 0 && Number(view.h) > 0
    ? { x: num(view.x, -COORD, COORD), y: num(view.y, -COORD, COORD), w: num(view.w, 0, COORD), h: num(view.h, 0, COORD) }
    : null;
  return {
    w: num(o.w, 0, 20000),
    h: num(o.h, 0, 20000),
    ppi: o.ppi === null ? null : num(o.ppi, ...PPI_RANGE),
    source: ['card', 'diagonal'].includes(o.source) ? o.source : null,
    hotseat: o.hotseat === true,
    view: vr,
  };
}
