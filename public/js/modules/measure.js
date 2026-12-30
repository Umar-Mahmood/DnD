// Ruler & AoE templates (F-005).
//
//   M                    Ruler tool (drag to measure; the ruler is shared live)
//   Ctrl/⌘ + drag        quick ruler from any tool
//     W or Space         drop a waypoint while measuring; Backspace removes the last one
//   T                    Template tool: click to place, drag to aim & size
//     1–5                pick cone / line / sphere / cube / cylinder
//   [ / ]                rotate the selected template 15° (Shift: 45°)
//   Delete / Backspace   delete the selected template
//   Esc                  cancel / deselect / leave the tool
//   Shift (while dragging) free placement: no grid snapping
//
// Alt stays with the ping module and plain drags stay with tokens/panning.
// Server events: measure:state, measure:ruler, measure:template:added/updated/removed.

import {
  SHAPES,
  SHAPE_INFO,
  DEFAULT_SETTINGS,
  measurePath,
  pxPerFoot,
  affectedCells,
  templateOutline,
  templateHandle,
  snapOrigin,
  snapToCellCenter,
  normAngle,
  formatFeet,
  describeTemplate,
  sizeFromReach,
  cellCenter,
} from './measure-geometry.js';
import { isHex, isGridless, hexCorners, pixelToHex, cellWord } from './hex-geometry.js';

const PALETTE = ['#f3d77a', '#e5534b', '#4fb3e8', '#5fd08a', '#c77dff', '#ff9f43', '#ff6fb5', '#3fd6c6', '#a3e635', '#f8f4e8'];
const RULER_SEND_MS = 60;
const RULER_FADE_MS = 1400;
const REMOTE_IDLE_MS = 5000; // a remote ruler that stops updating (lost connection) fades out
const TEMPLATE_SEND_MS = 50;
const DRAG_THRESHOLD_PX = 5;
const MAX_WAYPOINTS = 30; // server accepts 32 points: start + waypoints + cursor
const KNOB_PX = 9;
const HANDLE_PX = 10;
const CELL_LIMIT = 20000;
const PREFS_KEY = 'rollhaven:measure';
const DIAGONAL_SHORT = { 5: '5 / 5 / 5', 5105: '5 / 10 / 5', euclid: 'Straight line' };
const DIAGONAL_LABELS = {
  5: 'Every diagonal 5 ft (5/5/5)',
  5105: 'Alternate 5/10/5 (variant)',
  euclid: 'Straight line (gridless)',
};

/** Same hash as the ping module, so your ruler matches your pointer colour. */
function defaultColor(id) {
  let h = 0;
  for (const ch of String(id)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length];
}

function rgba(hex, a) {
  const n = parseInt(String(hex).slice(1), 16) || 0;
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${Math.max(0, Math.min(1, a))})`;
}

function loadPrefs() {
  const base = { shape: 'cone', sizes: {}, width: 5, height: 20, label: '', share: true };
  try {
    const p = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
    return { ...base, ...p, sizes: { ...(p.sizes ?? {}) } };
  } catch {
    return base;
  }
}

const SVG_NS = 'http://www.w3.org/2000/svg';
/** Small stroked icon built with DOM APIs (no innerHTML). */
function icon(paths) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'measure-icon');
  for (const d of paths) {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    svg.append(p);
  }
  return svg;
}
const ICONS = {
  ruler: ['M3 17 17 3l4 4L7 21z', 'M7 13l2 2', 'M10 10l2 2', 'M13 7l2 2'],
  template: ['M12 3 21 20H3z'],
  cone: ['M3 12 21 4v16z'],
  line: ['M3 9h18v6H3z'],
  sphere: ['M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18z', 'M3 12h18'],
  cube: ['M5 5h14v14H5z'],
  cylinder: ['M5 6c0-3 14-3 14 0v12c0 3-14 3-14 0z', 'M5 6c0 3 14 3 14 0'],
};

export function init(ctx) {
  const { el, ui, socket, bus, board } = ctx;
  ui.stylesheet('/css/modules/measure.css');

  const prefs = loadPrefs();
  const savePrefs = () => {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    } catch {
      /* storage disabled: prefs just won't persist */
    }
  };
  const prefSize = (shape) => prefs.sizes[shape] ?? SHAPE_INFO[shape].defaultSize;

  let settingsByMap = {};
  const templates = new Map(); // id -> template
  const cellCache = new Map(); // id -> { key, cells }
  let colors = {}; // playerId -> colour, from the ping module's broadcast
  let tool = 'none'; // 'none' | 'ruler' | 'template'
  let selectedId = null;
  let ruler = null; // local: { points: [{x,y}], cursor: {x,y}, dragging, endedAt, lastSent }
  const remote = new Map(); // playerId -> { points, color, name, last, endedAt }
  let draft = null; // template being placed

  // ---------------------------------------------------------------- helpers
  const now = () => performance.now();
  const grid = () => ctx.state.map?.grid ?? { enabled: true, size: 70, snap: true, offsetX: 0, offsetY: 0 };
  const activeMapId = () => ctx.state.map?.active?.id ?? null;
  const settings = () => ({ ...DEFAULT_SETTINGS, ...settingsByMap[activeMapId() ?? '_'] });
  const ppf = () => pxPerFoot(grid(), settings().feetPerSquare);
  // Gridless scenes (F-035): straight-line feet, no snapping, no highlighted cells.
  const usesGridRule = () => grid().enabled && !isGridless(grid()) && settings().diagonal !== 'euclid';
  const snapping = (ev) => grid().enabled && grid().snap && !isGridless(grid()) && !ev?.shiftKey;
  const myColor = () => colors[ctx.me?.id] ?? defaultColor(ctx.me?.id ?? '');
  const playerName = (id) => ctx.players.find((p) => p.id === id)?.name ?? 'Someone';
  const visibleTemplates = () => [...templates.values()].filter((t) => t.mapId === activeMapId());
  const canControl = (t) => ctx.isGM() || t.ownerId === ctx.me?.id;
  const selected = () => (selectedId ? templates.get(selectedId) ?? null : null);
  const fail = (err) => ui.toast(err.message, { type: 'error' });

  function cellsFor(t) {
    const g = grid();
    if (!g.enabled || isGridless(g)) return [];
    const fps = settings().feetPerSquare;
    const key = [t.shape, t.x, t.y, t.angle, t.size, t.width, g.type, g.size, g.offsetX, g.offsetY, fps].join('|');
    if (t.id) {
      const hit = cellCache.get(t.id);
      if (hit?.key === key) return hit.cells;
    }
    const cells = affectedCells(t, g, fps, CELL_LIMIT);
    if (t.id) cellCache.set(t.id, { key, cells });
    return cells;
  }

  /** Points as displayed: snapped to cell centres when the grid rule is in use. */
  function displayPoints(points) {
    if (!usesGridRule()) return points;
    return points.map((p) => snapToCellCenter(p.x, p.y, grid()));
  }

  function rulerLength(points) {
    const s = settings();
    return measurePath(points, { grid: grid(), feetPerSquare: s.feetPerSquare, diagonal: usesGridRule() ? s.diagonal : 'euclid' });
  }

  function snapSize(ft, ev) {
    const step = settings().feetPerSquare;
    if (!snapping(ev)) return Math.max(1, Math.round(ft));
    return Math.max(step, Math.round(ft / step) * step);
  }
  const snapAngle = (deg, ev) => normAngle(snapping(ev) ? Math.round(deg / 15) * 15 : Math.round(deg));

  // ------------------------------------------------------------------ tools
  function setTool(next) {
    if (tool === next) next = 'none';
    if (ruler?.dragging) cancelRuler();
    tool = next;
    draft = null;
    board.canvas.classList.toggle('measure-tool', tool !== 'none');
    renderTools();
    renderEditor();
    board.requestRender();
  }

  function select(id) {
    selectedId = id && templates.has(id) ? id : null;
    renderEditor();
    renderList();
    board.requestRender();
  }

  // ------------------------------------------------------------------ ruler
  function startRuler(e) {
    ruler = { points: [{ x: e.x, y: e.y }], cursor: { x: e.x, y: e.y }, dragging: true, endedAt: 0, lastSent: 0 };
    board.requestRender('measure');
    return {
      move(ev) {
        if (!ruler?.dragging) return;
        ruler.cursor = { x: ev.x, y: ev.y };
        sendRuler(false);
        board.requestRender('measure');
      },
      end(ev) {
        if (!ruler?.dragging) return;
        ruler.cursor = { x: ev.x, y: ev.y };
        finishRuler();
      },
      // Touch: a quick tap with a second finger drops a waypoint (the W key
      // on a keyboard); a second finger that moves still pinch-zooms.
      secondTap() {
        addWaypoint();
      },
    };
  }

  const rulerPoints = () => (ruler ? [...ruler.points, ruler.cursor] : []);

  function sendRuler(end) {
    if (!prefs.share || !ruler) return;
    const t = now();
    if (!end && t - ruler.lastSent < RULER_SEND_MS) return;
    ruler.lastSent = t;
    const points = rulerPoints().map((p) => [Math.round(p.x * 10) / 10, Math.round(p.y * 10) / 10]);
    socket.send('measure:ruler', { points: end ? [] : points, color: myColor(), end });
  }

  const coarse = window.matchMedia?.('(pointer: coarse)') ?? { matches: false };

  function addWaypoint() {
    if (!ruler?.dragging || ruler.points.length >= MAX_WAYPOINTS) return;
    const last = ruler.points.at(-1);
    if (Math.hypot(ruler.cursor.x - last.x, ruler.cursor.y - last.y) < 1) return;
    ruler.points.push({ ...ruler.cursor });
    ruler.lastSent = 0;
    sendRuler(false);
    board.requestRender();
  }

  function removeWaypoint() {
    if (!ruler?.dragging || ruler.points.length < 2) return;
    ruler.points.pop();
    ruler.lastSent = 0;
    sendRuler(false);
    board.requestRender();
  }

  function finishRuler() {
    if (!ruler) return;
    ruler.dragging = false;
    ruler.endedAt = now();
    sendRuler(true);
    board.requestRender();
  }

  function cancelRuler() {
    if (!ruler) return;
    ruler.dragging = false;
    ruler.endedAt = now() - RULER_FADE_MS * 0.6; // quick fade
    sendRuler(true);
    board.requestRender();
  }

  socket.on('measure:ruler', ({ by, name, color, points, end }) => {
    if (!by || by === ctx.me?.id) return;
    const r = remote.get(by) ?? { points: [], color, name, last: 0, endedAt: 0 };
    r.color = color;
    r.name = name;
    r.last = now();
    if (Array.isArray(points) && points.length >= 2) {
      r.points = points.map(([x, y]) => ({ x, y }));
      r.endedAt = 0;
    }
    if (end) r.endedAt = r.endedAt || now();
    if (r.points.length >= 2) remote.set(by, r);
    board.requestRender();
  });

  // -------------------------------------------------------------- templates
  function draftTemplate(x, y) {
    const shape = prefs.shape;
    const t = { shape, x, y, angle: prefs.angle ?? 0, size: prefSize(shape), color: myColor(), label: prefs.label || '' };
    if (shape === 'line') t.width = prefs.width;
    if (shape === 'cylinder') t.height = prefs.height;
    return t;
  }

  function placeTemplate(e) {
    const s = settings();
    const origin = snapping(e.event) ? snapOrigin(prefs.shape, e.x, e.y, grid(), prefSize(prefs.shape), s.feetPerSquare) : { x: e.x, y: e.y };
    draft = draftTemplate(origin.x, origin.y);
    const start = { sx: e.sx, sy: e.sy };
    let aiming = false;
    board.requestRender('measure-templates');
    return {
      move(ev) {
        if (!draft) return;
        if (!aiming && Math.hypot(ev.sx - start.sx, ev.sy - start.sy) < DRAG_THRESHOLD_PX) return;
        aiming = true;
        aim(draft, ev);
        board.requestRender('measure-templates');
      },
      end() {
        if (!draft) return;
        const t = draft;
        if (aiming) prefs.angle = t.angle;
        savePrefs();
        socket
          .request('measure:template:add', {
            shape: t.shape,
            x: t.x,
            y: t.y,
            angle: t.angle,
            size: t.size,
            width: t.width,
            height: t.height,
            color: t.color,
            label: t.label,
          })
          .then(({ template }) => {
            upsert(template);
            select(template.id);
          })
          .catch(fail)
          .finally(() => {
            if (draft === t) draft = null;
            board.requestRender();
          });
      },
    };
  }

  /** Point a template's handle at the pointer: sets angle and size. */
  function aim(t, ev) {
    const dx = ev.x - t.x;
    const dy = ev.y - t.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 1) return;
    t.angle = snapAngle((Math.atan2(dy, dx) * 180) / Math.PI, ev.event);
    t.size = Math.min(1000, snapSize(sizeFromReach(t.shape, dist, ppf()), ev.event));
  }

  /** Sends throttled updates while dragging; the final one is acknowledged. */
  function updater(t) {
    let lastSent = 0;
    const payload = () => ({ id: t.id, x: t.x, y: t.y, angle: t.angle, size: t.size });
    return {
      tick() {
        const n = now();
        if (n - lastSent < TEMPLATE_SEND_MS) return;
        lastSent = n;
        socket.send('measure:template:update', payload());
      },
      done() {
        socket.request('measure:template:update', payload()).catch(fail);
      },
    };
  }

  function moveSession(t, e) {
    const dx = t.x - e.x;
    const dy = t.y - e.y;
    const up = updater(t);
    let moved = false;
    board.setCursor('grabbing');
    return {
      move(ev) {
        moved = true;
        let p = { x: ev.x + dx, y: ev.y + dy };
        if (snapping(ev.event)) p = snapOrigin(t.shape, p.x, p.y, grid(), t.size, settings().feetPerSquare);
        t.x = p.x;
        t.y = p.y;
        up.tick();
        board.requestRender('measure-templates');
        renderEditorValues();
      },
      end() {
        board.setCursor('');
        if (moved) up.done();
      },
    };
  }

  function rotateSession(t) {
    const up = updater(t);
    let moved = false;
    return {
      move(ev) {
        moved = true;
        aim(t, ev);
        up.tick();
        board.requestRender('measure-templates');
        renderEditorValues();
      },
      end() {
        if (moved) up.done();
      },
    };
  }

  /**
   * Hit-test the selected template's rotate handle, then every template's
   * origin knob. Template bodies are never grabbable: big areas must not block
   * panning, and new templates can be placed inside existing ones.
   */
  function hitTemplate(e) {
    const s = board.view.scale;
    const sel = selected();
    if (sel && sel.mapId === activeMapId() && canControl(sel)) {
      const h = templateHandle(sel, ppf());
      if (Math.hypot(e.x - h.x, e.y - h.y) <= (HANDLE_PX + 4) / s) return { t: sel, part: 'handle' };
    }
    for (const t of visibleTemplates().reverse()) {
      if (Math.hypot(e.x - t.x, e.y - t.y) <= (KNOB_PX + 4) / s) return { t, part: 'knob' };
    }
    return null;
  }

  function sessionFor(hit, e) {
    select(hit.t.id);
    if (!canControl(hit.t)) return {}; // selected for info, no drag
    return hit.part === 'handle' ? rotateSession(hit.t, e) : moveSession(hit.t, e);
  }

  async function removeTemplate(t) {
    if (!t || !canControl(t)) return;
    try {
      await socket.request('measure:template:remove', { id: t.id });
    } catch (err) {
      fail(err);
    }
  }

  function upsert(t) {
    templates.set(t.id, t);
    renderList();
    if (t.id === selectedId) renderEditorValues();
    board.requestRender();
  }

  socket.on('measure:state', ({ settings: s, templates: list }) => {
    settingsByMap = s && typeof s === 'object' ? s : {};
    templates.clear();
    cellCache.clear();
    for (const t of list ?? []) templates.set(t.id, t);
    if (selectedId && !templates.has(selectedId)) selectedId = null;
    renderScale();
    renderEditor();
    renderList();
    board.requestRender();
  });
  socket.on('measure:template:added', upsert);
  socket.on('measure:template:updated', upsert);
  socket.on('measure:template:removed', ({ id }) => {
    templates.delete(id);
    cellCache.delete(id);
    if (selectedId === id) select(null);
    renderList();
    board.requestRender();
  });
  socket.on('ping:colors', (map) => {
    colors = map && typeof map === 'object' ? map : {};
  });
  bus.on('map:changed', () => {
    if (selected() && selected().mapId !== activeMapId()) select(null);
    cellCache.clear();
    renderScale();
    renderList();
    board.requestRender();
  });
  bus.on('token:selected', (t) => t && selectedId && select(null));
  bus.on('room:presence', () => renderList());

  // ----------------------------------------------------------------- layers
  // Templates sit just above the grid and under tokens.
  board.addLayer({
    id: 'measure-templates',
    z: 12,
    cache: 'scene', // F-040: drawn into the board's cached 'scene' band
    draw(g, b) {
      for (const t of visibleTemplates()) drawTemplate(g, b, t, t.id === selectedId);
      if (draft) drawTemplate(g, b, draft, true, true);
    },
    pointerDown(e) {
      // Without a tool only the small origin knob / rotate handle is grabbable,
      // so large templates never block panning.
      if (tool !== 'none' || e.event.altKey) return null;
      const hit = hitTemplate(e);
      return hit ? sessionFor(hit, e) : null;
    },
  });

  // Tools and the ruler sit above tokens, under the ping layer (Alt belongs to ping).
  board.addLayer({
    id: 'measure',
    z: 85,
    draw(g, b) {
      const t = now();
      let animating = false;
      if (ruler) animating = drawRuler(g, b, rulerPoints(), myColor(), '', ruler.dragging ? 0 : ruler.endedAt, t) || animating;
      if (ruler && !ruler.dragging && t - ruler.endedAt > RULER_FADE_MS) ruler = null;
      for (const [id, r] of remote) {
        if (!r.endedAt && t - r.last > REMOTE_IDLE_MS) r.endedAt = t;
        if (r.endedAt && t - r.endedAt > RULER_FADE_MS) {
          remote.delete(id);
          continue;
        }
        drawRuler(g, b, r.points, r.color, r.name, r.endedAt, t);
        if (r.endedAt) animating = true;
      }
      if (remote.size) animating = true; // idle timeout check
      if (animating) b.requestRender('measure');
    },
    pointerDown(e) {
      if (e.event.altKey) return null; // ping
      const quick = e.event.ctrlKey || e.event.metaKey;
      if (quick || tool === 'ruler') {
        e.event.preventDefault();
        return startRuler(e);
      }
      if (tool === 'template') {
        const hit = hitTemplate(e);
        if (hit) return sessionFor(hit, e);
        if (selectedId) select(null);
        return placeTemplate(e);
      }
      return null;
    },
  });

  // ---------------------------------------------------------------- drawing
  function drawTemplate(g, b, t, isSelected, isDraft = false) {
    const s = b.view.scale;
    const p = ppf();
    const color = t.color || '#d4a937';
    g.save();

    // Affected squares.
    const cells = cellsFor(t);
    if (cells.length && grid().size * s >= 4) {
      const size = grid().size;
      g.beginPath();
      const hex = isHex(grid());
      for (const c of cells) {
        if (hex) {
          const pts = hexCorners(grid(), c.q, c.r);
          g.moveTo(pts[0].x, pts[0].y);
          for (let i = 1; i < 6; i++) g.lineTo(pts[i].x, pts[i].y);
          g.closePath();
          continue;
        }
        const cc = cellCenter(c.col, c.row, grid());
        g.rect(cc.x - size / 2, cc.y - size / 2, size, size);
      }
      g.fillStyle = rgba(color, isSelected ? 0.3 : 0.2);
      g.fill();
      g.strokeStyle = rgba(color, isSelected ? 0.65 : 0.4);
      g.lineWidth = 1 / s;
      g.stroke();
    }

    // Outline.
    const o = templateOutline(t, p);
    g.beginPath();
    if (o.kind === 'circle') g.arc(o.x, o.y, o.r, 0, Math.PI * 2);
    else {
      g.moveTo(o.points[0].x, o.points[0].y);
      for (const q of o.points.slice(1)) g.lineTo(q.x, q.y);
      g.closePath();
    }
    g.fillStyle = rgba(color, cells.length ? 0.08 : 0.2);
    g.fill();
    g.shadowColor = rgba(color, 0.8);
    g.shadowBlur = isSelected ? 10 : 4;
    g.strokeStyle = rgba(color, 0.95);
    g.lineWidth = (isSelected ? 2.5 : 1.75) / s;
    if (isDraft) g.setLineDash([8 / s, 6 / s]);
    g.stroke();
    g.shadowBlur = 0;
    g.setLineDash([]);

    // Cylinder: an inner dashed ring hints at its height.
    if (t.shape === 'cylinder' && o.kind === 'circle') {
      g.beginPath();
      g.arc(o.x, o.y, o.r * 0.82, 0, Math.PI * 2);
      g.setLineDash([4 / s, 5 / s]);
      g.strokeStyle = rgba(color, 0.6);
      g.lineWidth = 1.25 / s;
      g.stroke();
      g.setLineDash([]);
    }

    // Rotate / resize handle.
    if (isSelected && (isDraft || canControl(t))) {
      const h = templateHandle(t, p);
      g.beginPath();
      g.moveTo(t.x, t.y);
      g.lineTo(h.x, h.y);
      g.setLineDash([3 / s, 4 / s]);
      g.strokeStyle = 'rgba(255,253,245,0.7)';
      g.lineWidth = 1.25 / s;
      g.stroke();
      g.setLineDash([]);
      g.beginPath();
      g.arc(h.x, h.y, HANDLE_PX / s, 0, Math.PI * 2);
      g.fillStyle = 'rgba(15,12,10,0.85)';
      g.fill();
      g.strokeStyle = rgba(color, 1);
      g.lineWidth = 2 / s;
      g.stroke();
      g.beginPath();
      g.arc(h.x, h.y, (HANDLE_PX - 5) / s, -Math.PI * 0.85, Math.PI * 0.35);
      g.strokeStyle = 'rgba(255,253,245,0.9)';
      g.lineWidth = 1.5 / s;
      g.stroke();
    }

    // Origin knob.
    g.beginPath();
    g.arc(t.x, t.y, KNOB_PX / s, 0, Math.PI * 2);
    g.fillStyle = rgba(color, 0.95);
    g.shadowColor = 'rgba(0,0,0,0.6)';
    g.shadowBlur = 6;
    g.fill();
    g.shadowBlur = 0;
    g.strokeStyle = isSelected ? '#fffdf5' : 'rgba(15,12,10,0.9)';
    g.lineWidth = 2 / s;
    g.stroke();
    g.beginPath();
    g.arc(t.x, t.y, 2.5 / s, 0, Math.PI * 2);
    g.fillStyle = 'rgba(15,12,10,0.9)';
    g.fill();

    // Label: custom name always; shape/size when selected, placing, or in the template tool.
    const detail = isSelected || isDraft || tool === 'template';
    const parts = [t.label, detail ? describeTemplate(t) : '', detail && cells.length ? `${cells.length} sq` : ''].filter(Boolean);
    if (parts.length) pill(g, s, t.x, t.y - (KNOB_PX + 16) / s, parts.join(' · '), color, 1);
    g.restore();
  }

  function drawRuler(g, b, rawPoints, color, name, endedAt, t) {
    if (rawPoints.length < 2) return false;
    const s = b.view.scale;
    const fade = endedAt ? 1 - Math.min(1, (t - endedAt) / RULER_FADE_MS) : 1;
    if (fade <= 0) return false;
    const pts = displayPoints(rawPoints);
    const { total, cumulative, segments } = rulerLength(rawPoints);
    g.save();
    g.globalAlpha = fade;

    // Start and end squares.
    if (usesGridRule()) {
      const size = grid().size;
      const hex = isHex(grid());
      for (const q of [pts[0], pts.at(-1)]) {
        g.beginPath();
        if (hex) {
          const cell = pixelToHex(grid(), q.x, q.y);
          const h = hexCorners(grid(), cell.q, cell.r);
          g.moveTo(h[0].x, h[0].y);
          for (let i = 1; i < 6; i++) g.lineTo(h[i].x, h[i].y);
          g.closePath();
        } else g.rect(q.x - size / 2, q.y - size / 2, size, size);
        g.fillStyle = rgba(color, 0.14);
        g.fill();
        g.strokeStyle = rgba(color, 0.7);
        g.lineWidth = 1.5 / s;
        g.stroke();
      }
    }

    // Path: dark casing, then the colour, then a bright dashed core.
    g.lineCap = 'round';
    g.lineJoin = 'round';
    const trace = () => {
      g.beginPath();
      g.moveTo(pts[0].x, pts[0].y);
      for (const q of pts.slice(1)) g.lineTo(q.x, q.y);
    };
    trace();
    g.strokeStyle = 'rgba(10,8,6,0.7)';
    g.lineWidth = 7 / s;
    g.stroke();
    trace();
    g.strokeStyle = rgba(color, 0.95);
    g.lineWidth = 3.5 / s;
    g.stroke();
    trace();
    g.setLineDash([6 / s, 6 / s]);
    g.strokeStyle = 'rgba(255,253,245,0.55)';
    g.lineWidth = 1 / s;
    g.stroke();
    g.setLineDash([]);

    // Waypoints with running totals.
    pts.forEach((q, i) => {
      const last = i === pts.length - 1;
      g.beginPath();
      g.arc(q.x, q.y, (last ? 6 : 4.5) / s, 0, Math.PI * 2);
      g.fillStyle = i === 0 ? 'rgba(15,12,10,0.9)' : rgba(color, 1);
      g.fill();
      g.strokeStyle = i === 0 ? rgba(color, 1) : 'rgba(15,12,10,0.9)';
      g.lineWidth = 2 / s;
      g.stroke();
      if (i > 0 && !last) pill(g, s, q.x, q.y - 16 / s, `${formatFeet(cumulative[i])} ft`, color, 0.85, 11);
    });

    // Total at the cursor end.
    const end = pts.at(-1);
    const leg = segments.length > 1 ? `  (+${formatFeet(segments.at(-1))})` : '';
    const text = `${name ? `${name} · ` : ''}${formatFeet(total)} ft${leg}`;
    pill(g, s, end.x, end.y - 24 / s, text, color, 1, 14);
    g.restore();
    return !!endedAt;
  }

  /** Text tag with a screen-constant size, centred at (x, y). Canvas text only, never HTML. */
  function pill(g, s, x, y, text, color, alpha, px = 12) {
    g.save();
    g.translate(x, y);
    g.scale(1 / s, 1 / s);
    g.font = `700 ${px}px Inter, system-ui, sans-serif`;
    const w = Math.min(g.measureText(text).width, 260);
    const h = px + 10;
    g.globalAlpha *= alpha;
    g.fillStyle = 'rgba(15,12,10,0.88)';
    g.strokeStyle = rgba(color, 0.95);
    g.lineWidth = 1.25;
    g.beginPath();
    g.roundRect(-w / 2 - 9, -h / 2, w + 18, h, h / 2);
    g.fill();
    g.stroke();
    g.fillStyle = '#f6ecd2';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(text, 0, 1, 260);
    g.restore();
  }

  // --------------------------------------------------------------- keyboard
  const consume = (ev) => {
    ev.preventDefault();
    ev.stopImmediatePropagation();
  };

  // Capture phase on window: runs before the board's Space-to-pan and the
  // tokens module's Delete handler, so keys we act on don't double-fire.
  window.addEventListener(
    'keydown',
    (ev) => {
      if (!ctx.keys.isBoardShortcutAllowed(ev) || ev.altKey) return;
      const key = ev.key;
      if (ruler?.dragging) {
        if (key === 'w' || key === 'W' || key === ' ') {
          consume(ev);
          if (!ev.repeat) addWaypoint();
        } else if (key === 'Backspace' || key === 'Delete') {
          consume(ev);
          removeWaypoint();
        } else if (key === 'Escape') {
          consume(ev);
          cancelRuler();
        }
        return;
      }
      if (ev.ctrlKey || ev.metaKey) return;
      const sel = selected();
      if ((key === 'Delete' || key === 'Backspace') && sel && canControl(sel)) {
        consume(ev);
        removeTemplate(sel);
      } else if ((key === '[' || key === ']' || key === '{' || key === '}') && sel && canControl(sel)) {
        consume(ev);
        const step = ev.shiftKey ? 45 : 15;
        sel.angle = normAngle(sel.angle + (key === '[' || key === '{' ? -step : step));
        socket.request('measure:template:update', { id: sel.id, angle: sel.angle }).catch(fail);
        board.requestRender();
        renderEditorValues();
      } else if (key === 'Escape' && (draft || sel || tool !== 'none')) {
        consume(ev);
        if (draft) draft = null;
        else if (sel) select(null);
        else setTool('none');
        board.requestRender();
      } else if (ev.repeat) {
        /* ignore auto-repeat for toggles */
      } else if (key === 'm' || key === 'M') {
        setTool('ruler');
      } else if (key === 't' || key === 'T') {
        setTool('template');
      } else if (tool === 'template' && /^[1-5]$/.test(key)) {
        setShape(SHAPES[Number(key) - 1]);
      }
    },
    { capture: true }
  );

  // ----------------------------------------------------------- board toolbar
  const toolBtn = (id, label, keyHint, paths) =>
    el(
      'button',
      {
        class: 'measure-tool-btn',
        type: 'button',
        title: `${label} (${keyHint})`,
        'aria-label': label,
        'aria-pressed': 'false',
        dataset: { tool: id },
        onclick: () => setTool(id),
      },
      icon(paths),
      el('kbd', { text: keyHint })
    );
  const rulerBtn = toolBtn('ruler', 'Ruler', 'M', ICONS.ruler);
  const templateBtn = toolBtn('template', 'AoE template', 'T', ICONS.template);
  const shapeBar = el('div', { class: 'measure-shapes', role: 'radiogroup', 'aria-label': 'Template shape', hidden: true });
  const shapeButtons = new Map();
  SHAPES.forEach((shape, i) => {
    const b = el(
      'button',
      {
        class: 'measure-shape-btn',
        type: 'button',
        role: 'radio',
        title: `${SHAPE_INFO[shape].label} (${i + 1})`,
        'aria-label': SHAPE_INFO[shape].label,
        onclick: () => setShape(shape),
      },
      icon(ICONS[shape])
    );
    shapeButtons.set(shape, b);
    shapeBar.append(b);
  });
  const hint = el('div', { class: 'measure-hint', role: 'status', hidden: true });
  const toolbar = el('div', { class: 'measure-toolbar', role: 'toolbar', 'aria-label': 'Measuring tools' }, rulerBtn, templateBtn);
  board.canvas.parentElement.append(el('div', { class: 'measure-dock' }, toolbar, shapeBar), hint);

  function renderTools() {
    rulerBtn.setAttribute('aria-pressed', String(tool === 'ruler'));
    templateBtn.setAttribute('aria-pressed', String(tool === 'template'));
    shapeBar.hidden = tool !== 'template';
    for (const [shape, b] of shapeButtons) b.setAttribute('aria-checked', String(shape === prefs.shape));
    for (const [shape, b] of panelShapeButtons) b.setAttribute('aria-checked', String(shape === prefs.shape));
    panelRulerBtn.classList.toggle('active', tool === 'ruler');
    panelTemplateBtn.classList.toggle('active', tool === 'template');
    hint.hidden = tool === 'none';
    hint.textContent =
      tool === 'ruler'
        ? coarse.matches
          ? 'Ruler · drag to measure · tap with a second finger to add a waypoint'
          : 'Ruler · drag to measure · W / Space adds a waypoint · Esc cancels'
        : tool === 'template'
          ? `${SHAPE_INFO[prefs.shape].label} · click to place, drag to aim & size · Shift: no snapping`
          : '';
  }

  function setShape(shape) {
    if (!SHAPES.includes(shape)) return;
    prefs.shape = shape;
    savePrefs();
    if (draft) draft = draftTemplate(draft.x, draft.y);
    renderTools();
    renderEditor();
    board.requestRender();
  }

  // -------------------------------------------------------------- side panel
  ui.tab('measure', { label: 'Measure', order: 35, icon: '⟷' });

  // Tools
  const toolsBody = ui.section('measure', { id: 'tools', order: 10, title: 'Tools' });
  const panelRulerBtn = el('button', { class: 'btn btn-sm measure-seg', type: 'button', onclick: () => setTool('ruler') }, icon(ICONS.ruler), 'Ruler');
  const panelTemplateBtn = el(
    'button',
    { class: 'btn btn-sm measure-seg', type: 'button', onclick: () => setTool('template') },
    icon(ICONS.template),
    'Template'
  );
  const shareBox = el('input', {
    type: 'checkbox',
    checked: prefs.share,
    onchange: () => {
      prefs.share = shareBox.checked;
      savePrefs();
    },
  });
  const scaleSummary = el('p', { class: 'hint measure-scale-summary' });
  toolsBody.append(
    el('div', { class: 'measure-segs' }, panelRulerBtn, panelTemplateBtn),
    el('label', { class: 'measure-check' }, shareBox, el('span', { text: 'Show my ruler to the table' })),
    scaleSummary
  );

  // Scale (GM edits, everyone sees the summary above)
  let renderScale = () => {
    const s = settings();
    const gr = grid();
    if (isGridless(gr)) scaleSummary.textContent = `Gridless: ${formatFeet(gr.size)} px = ${formatFeet(s.feetPerSquare)} ft · straight-line distance`;
    else if (isHex(gr)) scaleSummary.textContent = `1 hex = ${formatFeet(s.feetPerSquare)} ft · hex steps${gr.enabled ? '' : ' · grid off: straight-line distance'}`;
    else scaleSummary.textContent = `1 square = ${formatFeet(s.feetPerSquare)} ft · ${DIAGONAL_LABELS[s.diagonal] ?? s.diagonal}${gr.enabled ? '' : ' · grid off: straight-line distance'}`;
  };
  if (ctx.isGM()) {
    const scaleBody = ui.section('measure', { id: 'scale', order: 20, title: 'Scale (this map)' });
    const fpsInput = el('input', { type: 'number', min: '0.5', max: '1000', step: '0.5', inputmode: 'decimal' });
    const diagSelect = el(
      'select',
      {},
      Object.entries(DIAGONAL_SHORT).map(([value, label]) => el('option', { value, text: label, title: DIAGONAL_LABELS[value] }))
    );
    const pushSettings = (data) => socket.request('measure:settings', data).catch((err) => (fail(err), renderScale()));
    fpsInput.addEventListener('change', () => pushSettings({ feetPerSquare: Number(fpsInput.value) }));
    diagSelect.addEventListener('change', () => pushSettings({ diagonal: diagSelect.value }));
    scaleBody.append(
      el('div', { class: 'measure-row' }, ui.field('Feet per square', fpsInput), ui.field('Diagonals', diagSelect)),
      el('p', { class: 'hint', text: 'Applies to the active map. Rulers and template sizes use it for everyone.' })
    );
    const base = renderScale;
    renderScale = () => {
      base();
      const s = settings();
      if (document.activeElement !== fpsInput) fpsInput.value = String(s.feetPerSquare);
      diagSelect.value = s.diagonal;
    };
  }
  bus.on('map:changed', () => renderScale());

  // Template editor: edits the selected template, or the defaults for new ones.
  const editorBody = ui.section('measure', { id: 'template', order: 30, title: 'Template' });
  const editorHead = el('p', { class: 'measure-editing' });
  const panelShapes = el('div', { class: 'measure-shape-row', role: 'radiogroup', 'aria-label': 'Template shape' });
  const panelShapeButtons = new Map();
  for (const shape of SHAPES) {
    const b = el(
      'button',
      { class: 'measure-shape-chip', type: 'button', role: 'radio', 'aria-checked': 'false', onclick: () => setShape(shape) },
      icon(ICONS[shape]),
      el('span', { text: SHAPE_INFO[shape].label })
    );
    panelShapeButtons.set(shape, b);
    panelShapes.append(b);
  }
  const sizeInput = el('input', { type: 'number', min: '1', max: '1000', step: '5', inputmode: 'decimal' });
  const widthInput = el('input', { type: 'number', min: '1', max: '1000', step: '5', inputmode: 'decimal' });
  const heightInput = el('input', { type: 'number', min: '1', max: '1000', step: '5', inputmode: 'decimal' });
  const labelInput = el('input', { type: 'text', maxlength: '40', placeholder: 'e.g. Fireball' });
  const sizeField = ui.field('Length (ft)', sizeInput);
  const widthField = ui.field('Width (ft)', widthInput);
  const heightField = ui.field('Height (ft)', heightInput);
  const editorStats = el('p', { class: 'hint measure-stats' });
  const deleteBtn = el('button', { class: 'btn btn-danger btn-sm', type: 'button', text: 'Delete template', onclick: () => removeTemplate(selected()) });
  const deselectBtn = el('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: 'Done', onclick: () => select(null) });
  const editorActions = el('div', { class: 'measure-actions' }, deselectBtn, deleteBtn);
  editorBody.append(
    editorHead,
    panelShapes,
    el('div', { class: 'measure-row' }, sizeField, widthField, heightField),
    ui.field('Label', labelInput),
    editorStats,
    editorActions
  );

  const num = (input) => {
    const n = Number(input.value);
    return Number.isFinite(n) && n > 0 ? Math.min(1000, n) : null;
  };

  /** Write an editor change to the selected template (if editable) or to the defaults. */
  function applyEdit(field, value) {
    const sel = selected();
    if (sel) {
      if (!canControl(sel)) return;
      sel[field] = value;
      board.requestRender();
      renderList();
      socket.request('measure:template:update', { id: sel.id, [field]: value }).catch(fail);
      return;
    }
    if (field === 'size') prefs.sizes[prefs.shape] = value;
    else prefs[field] = value;
    savePrefs();
    board.requestRender();
  }
  sizeInput.addEventListener('change', () => num(sizeInput) && applyEdit('size', num(sizeInput)));
  widthInput.addEventListener('change', () => num(widthInput) && applyEdit('width', num(widthInput)));
  heightInput.addEventListener('change', () => num(heightInput) && applyEdit('height', num(heightInput)));
  labelInput.addEventListener('change', () => applyEdit('label', labelInput.value.trim().slice(0, 40)));

  function renderEditor() {
    const sel = selected();
    const shape = sel ? sel.shape : prefs.shape;
    const editable = !sel || canControl(sel);
    panelShapes.hidden = !!sel;
    clearNode(editorHead);
    if (sel) {
      editorHead.append(
        el('span', { class: 'measure-dot', style: { background: sel.color } }),
        el('strong', { text: sel.label || SHAPE_INFO[sel.shape].label }),
        el('span', { class: 'muted', text: ` · ${sel.ownerId === ctx.me?.id ? 'yours' : playerName(sel.ownerId)}` })
      );
    } else {
      editorHead.append(el('span', { class: 'muted', text: 'Defaults for new templates' }));
    }
    sizeField.querySelector('.field-label').textContent = `${SHAPE_INFO[shape].sizeLabel} (ft)`;
    widthField.hidden = shape !== 'line';
    heightField.hidden = shape !== 'cylinder';
    for (const input of [sizeInput, widthInput, heightInput, labelInput]) input.disabled = !editable;
    editorActions.hidden = !sel;
    deleteBtn.hidden = !sel || !editable;
    renderTools();
    renderEditorValues();
  }

  function renderEditorValues() {
    const sel = selected();
    const src = sel ?? { shape: prefs.shape, size: prefSize(prefs.shape), width: prefs.width, height: prefs.height, label: prefs.label };
    const set = (input, v) => {
      if (document.activeElement !== input) input.value = v ?? '';
    };
    set(sizeInput, src.size);
    set(widthInput, src.width ?? 5);
    set(heightInput, src.height ?? 20);
    set(labelInput, src.label ?? '');
    if (sel) {
      const n = cellsFor(sel).length;
      const round = sel.shape === 'sphere' || sel.shape === 'cylinder';
      editorStats.textContent = `${describeTemplate(sel)}${round ? '' : ` · facing ${Math.round(sel.angle)}°`}${grid().enabled && !isGridless(grid()) ? ` · ${n} ${cellWord(grid(), n)} affected` : ''}`;
    } else {
      editorStats.textContent = 'Press T, then click the map to place. Drag while placing to aim and size it.';
    }
  }

  // List of templates on this map
  const listBody = ui.section('measure', { id: 'list', order: 40, title: 'On this map' });
  const list = el('ul', { class: 'measure-list' });
  const clearMineBtn = el('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: 'Clear mine', onclick: () => clearTemplates(true) });
  const clearAllBtn = ctx.isGM()
    ? el('button', { class: 'btn btn-danger btn-sm', type: 'button', text: 'Clear all', onclick: () => clearTemplates(false) })
    : null;
  listBody.append(list, el('div', { class: 'measure-actions' }, clearMineBtn, clearAllBtn));

  async function clearTemplates(mine) {
    if (!mine && !confirm('Remove every template on this map?')) return;
    try {
      const { removed } = await socket.request('measure:template:clear', { mine });
      ui.toast(removed ? `Removed ${removed} template${removed === 1 ? '' : 's'}` : 'Nothing to clear', { type: 'info', ms: 2000 });
    } catch (err) {
      fail(err);
    }
  }

  function renderList() {
    clearNode(list);
    const items = visibleTemplates();
    if (!items.length) list.append(el('li', { class: 'hint measure-empty', text: 'No templates yet. Press T to place one.' }));
    for (const t of items) {
      const row = el(
        'li',
        { class: `measure-item${t.id === selectedId ? ' active' : ''}` },
        el(
          'button',
          {
            class: 'measure-item-main',
            type: 'button',
            title: 'Select and centre on the map',
            onclick: () => {
              select(t.id);
              board.centerOn(t.x, t.y);
            },
          },
          el('span', { class: 'measure-dot', style: { background: t.color } }),
          el('span', { class: 'measure-item-name', text: t.label || SHAPE_INFO[t.shape]?.label || t.shape }),
          el('span', { class: 'measure-item-meta', text: `${describeTemplate(t).split(' · ')[1] ?? ''} · ${t.ownerId === ctx.me?.id ? 'you' : playerName(t.ownerId)}` })
        ),
        canControl(t)
          ? el('button', { class: 'btn btn-ghost btn-icon btn-sm', type: 'button', title: 'Delete', 'aria-label': 'Delete template', text: '×', onclick: () => removeTemplate(t) })
          : null
      );
      list.append(row);
    }
    clearMineBtn.hidden = !items.some((t) => t.ownerId === ctx.me?.id);
    if (clearAllBtn) clearAllBtn.hidden = !items.length;
  }

  // Shortcuts
  const helpBody = ui.section('measure', { id: 'help', order: 50, title: 'Shortcuts' });
  const kbd = (k) => el('kbd', { text: k });
  helpBody.append(
    el(
      'ul',
      { class: 'measure-help hint' },
      el('li', {}, kbd('M'), ' ruler tool · ', kbd('Ctrl'), '/', kbd('⌘'), ' + drag: quick ruler'),
      el('li', {}, kbd('W'), ' or ', kbd('Space'), ' while measuring: waypoint · ', kbd('⌫'), ' removes it'),
      el('li', {}, 'Touch: while dragging the ruler, tap with a second finger to add a waypoint'),
      el('li', {}, kbd('T'), ' template tool · ', kbd('1'), '–', kbd('5'), ' shape'),
      el('li', {}, 'Drag a template’s centre dot to move it, its handle to aim and resize'),
      el('li', {}, kbd('['), ' ', kbd(']'), ' rotate · ', kbd('Del'), ' delete · ', kbd('Shift'), ' no snapping'),
      el('li', {}, kbd('Esc'), ' cancel · deselect · leave the tool')
    )
  );

  function clearNode(node) {
    while (node.firstChild) node.firstChild.remove();
  }

  renderScale();
  renderEditor();
  renderList();
}
