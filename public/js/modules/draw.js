// Drawing & annotation (F-010).
//
//   D                    toggle the Draw tool (remembers the last sub-tool)
//   1–7 (while drawing)  Pen · Line · Rectangle · Ellipse · Text · Eraser · Select
//   Shift (while dragging) line: 15° steps; rectangle/ellipse: square/circle
//   Ctrl/⌘+Z             undo your last drawing action (while the tool is on)
//   Delete / Backspace   delete the selected drawing
//   Esc                  cancel / deselect / leave the tool
//
// Alt stays with ping, Ctrl/⌘+drag with the measure ruler, M/T with measure.
// Drawings render at z 13: above the grid and AoE templates, under fog (15) and
// tokens (20), so fogged parts stay hidden for players. The tool layer (z 80)
// sits above tokens so you can draw over them, and under the ruler and pings.
//
// Server events: draw:state, draw:added, draw:removed, draw:live.

import { simplify, decimate, roundPts, rectOf, constrain, textBox, bounds, intersects, hitTest, pick } from './draw-geometry.js';

const TOOLS = [
  { id: 'free', label: 'Pen', key: '1', hint: 'Drag to draw freehand' },
  { id: 'line', label: 'Line', key: '2', hint: 'Drag a line · Shift snaps to 15°' },
  { id: 'rect', label: 'Rectangle', key: '3', hint: 'Drag a rectangle · Shift for a square' },
  { id: 'ellipse', label: 'Ellipse', key: '4', hint: 'Drag an ellipse · Shift for a circle' },
  { id: 'text', label: 'Text', key: '5', hint: 'Click to write · Enter places it · Shift+Enter for a new line' },
  { id: 'eraser', label: 'Eraser', key: '6', hint: 'Drag over drawings to erase them' },
  { id: 'select', label: 'Select', key: '7', hint: 'Click a drawing to select it · Delete removes it' },
];
const COLORS = [
  ['#e8c15a', 'Gold'],
  ['#f8f4e8', 'Chalk'],
  ['#e5534b', 'Blood red'],
  ['#ff9f43', 'Ember'],
  ['#5fd08a', 'Moss'],
  ['#4fb3e8', 'Frost'],
  ['#c77dff', 'Arcane'],
  ['#1b1712', 'Ink'],
];
const WIDTHS = [2, 4, 8, 16]; // map pixels at a 70 px grid
const TEXT_SIZES = [
  ['S', 20],
  ['M', 32],
  ['L', 52],
  ['XL', 84],
];
const PREFS_KEY = 'rollhaven:draw';
const LIVE_SEND_MS = 50;
const LIVE_IDLE_MS = 5000;
const MAX_FREE_POINTS = 2000;
const LIVE_MAX_POINTS = 200;
const UNDO_MAX = 60;
const ERASER_PX = 10;
const PICK_PX = 6;
const BATCH = 50;
const BATCH_NUMBERS = 30000;

const SVG_NS = 'http://www.w3.org/2000/svg';
/** Small stroked icon built with DOM APIs (no innerHTML). */
function icon(paths, extra) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'draw-icon');
  for (const d of paths) {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    svg.append(p);
  }
  if (extra) svg.append(extra);
  return svg;
}
const ICONS = {
  draw: ['M4 20l1-5L16 4l4 4L9 19z', 'M14 6l4 4', 'M4 20h7'],
  free: ['M3 17c3-6 5-9 7-6s1 7 4 6 4-7 7-9'],
  line: ['M4 20 20 4'],
  rect: ['M4 6h16v12H4z'],
  ellipse: ['M12 5c5 0 9 3.1 9 7s-4 7-9 7-9-3.1-9-7 4-7 9-7z'],
  text: ['M5 6V4h14v2', 'M12 4v16', 'M9 20h6'],
  eraser: ['M3 16l9-9 6 6-6 6H7z', 'M12 19h9', 'M8 11l6 6'],
  select: ['M5 3l6 16 2.5-6.5L20 10z'],
  undo: ['M9 14 4 9l5-5', 'M4 9h10a6 6 0 0 1 0 12h-3'],
  fill: ['M4 6h16v12H4z'],
  eye: ['M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z', 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z'],
};

function loadPrefs() {
  const base = { tool: 'free', color: COLORS[0][0], width: 1, textSize: 1, fill: false, gmLayer: false, showGM: true };
  try {
    const p = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
    const out = { ...base, ...p };
    if (!TOOLS.some((t) => t.id === out.tool)) out.tool = base.tool;
    if (!/^#[0-9a-f]{6}$/i.test(out.color)) out.color = base.color;
    out.width = Math.max(0, Math.min(WIDTHS.length - 1, out.width | 0));
    out.textSize = Math.max(0, Math.min(TEXT_SIZES.length - 1, out.textSize | 0));
    return out;
  } catch {
    return base;
  }
}

function rgba(hex, a) {
  const n = parseInt(String(hex).slice(1), 16) || 0;
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}
/** Dark colours get a light halo, light colours a dark one, so text always reads. */
function haloFor(hex) {
  const n = parseInt(String(hex).slice(1), 16) || 0;
  const lum = (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
  return lum < 0.35 ? 'rgba(239,227,196,0.85)' : 'rgba(10,8,6,0.8)';
}

function newId() {
  const bytes = crypto.getRandomValues(new Uint8Array(9));
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return `d_${btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
}

export function init(ctx) {
  const { el, ui, socket, bus, board } = ctx;
  ui.stylesheet('/css/modules/draw.css');

  const isGM = ctx.isGM();
  const prefs = loadPrefs();
  if (!isGM) prefs.gmLayer = false;
  const savePrefs = () => {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    } catch {
      /* storage disabled: prefs just won't persist */
    }
  };

  const drawings = new Map(); // id -> drawing (insertion order = z order)
  let mapId = null; // map the drawings belong to
  let active = false; // is the Draw tool on?
  let current = null; // in-progress local drawing { kind, pts, ... }
  let selectedId = null;
  const erasing = new Set(); // ids hidden while an eraser drag is in progress
  let hover = null; // last pointer position in world coords (eraser cursor)
  const remote = new Map(); // playerId -> { d, name, last }
  const undoStack = [];
  let textEditor = null;

  // ---------------------------------------------------------------- helpers
  const now = () => performance.now();
  const gridScale = () => (ctx.state.map?.grid?.size ?? 70) / 70;
  const strokeWidth = () => Math.round(WIDTHS[prefs.width] * gridScale() * 10) / 10;
  const textSize = () => Math.round(TEXT_SIZES[prefs.textSize][1] * gridScale());
  const activeMapId = () => ctx.state.map?.active?.id ?? null;
  const canControl = (d) => isGM || d.ownerId === ctx.me?.id;
  const shown = (d) => !erasing.has(d.id) && (d.layer !== 'gm' || prefs.showGM);
  const list = () => [...drawings.values()].filter(shown);
  const fail = (err) => ui.toast(err.message, { type: 'error' });
  const playerName = (id) => ctx.players.find((p) => p.id === id)?.name ?? 'Someone';

  // Text measuring and font (canvas cannot read CSS variables).
  const fontFamily = getComputedStyle(document.documentElement).getPropertyValue('--font-display').trim() || 'Georgia, serif';
  const fontFor = (size) => `600 ${size}px ${fontFamily}`;
  const measureCtx = document.createElement('canvas').getContext('2d');
  const widthCache = new Map();
  function measure(line, size) {
    const key = `${size}|${line}`;
    let w = widthCache.get(key);
    if (w === undefined) {
      measureCtx.font = fontFor(size);
      w = measureCtx.measureText(line).width;
      if (widthCache.size > 2000) widthCache.clear();
      widthCache.set(key, w);
    }
    return w;
  }
  // Fonts load late: re-measure once they are ready.
  document.fonts?.ready?.then(() => {
    widthCache.clear();
    boundsCache = new WeakMap();
    board.requestRender();
  });

  // Path2D / bounds caches, keyed by drawing object (replaced objects drop out).
  let pathCache = new WeakMap();
  let boundsCache = new WeakMap();
  const boundsOf = (d) => {
    let b = boundsCache.get(d);
    if (!b) boundsCache.set(d, (b = bounds(d, measure)));
    return b;
  };

  function pathOf(d) {
    let p = pathCache.get(d);
    if (p) return p;
    p = new Path2D();
    const q = d.pts;
    if (d.kind === 'free') {
      if (q.length <= 4) {
        p.moveTo(q[0], q[1]);
        p.lineTo(q[q.length - 2], q[q.length - 1]);
      } else {
        // Quadratic curves through midpoints: smooth, and passes near every sample.
        p.moveTo(q[0], q[1]);
        for (let i = 2; i < q.length - 2; i += 2) {
          const mx = (q[i] + q[i + 2]) / 2;
          const my = (q[i + 1] + q[i + 3]) / 2;
          p.quadraticCurveTo(q[i], q[i + 1], mx, my);
        }
        p.lineTo(q[q.length - 2], q[q.length - 1]);
      }
    } else if (d.kind === 'line') {
      p.moveTo(q[0], q[1]);
      p.lineTo(q[2], q[3]);
    } else if (d.kind === 'rect') {
      const r = rectOf(q[0], q[1], q[2], q[3]);
      p.rect(r.x, r.y, r.w, r.h);
    } else if (d.kind === 'ellipse') {
      const r = rectOf(q[0], q[1], q[2], q[3]);
      p.ellipse(r.x + r.w / 2, r.y + r.h / 2, Math.max(0.1, r.w / 2), Math.max(0.1, r.h / 2), 0, 0, Math.PI * 2);
    }
    if (d.id) pathCache.set(d, p);
    return p;
  }

  // ------------------------------------------------------------- rendering
  function drawOne(g, d, alpha = 1) {
    g.globalAlpha = alpha * (d.layer === 'gm' ? 0.62 : 1);
    if (d.kind === 'text') {
      const b = textBox(d, measure);
      g.font = fontFor(d.size);
      g.textBaseline = 'top';
      g.textAlign = 'left';
      g.lineJoin = 'round';
      g.lineWidth = Math.max(2, d.size * 0.14);
      g.strokeStyle = haloFor(d.color);
      g.fillStyle = d.color;
      b.lines.forEach((line, i) => {
        const y = b.y + i * d.size * 1.2 + d.size * 0.08;
        g.strokeText(line, b.x, y);
        g.fillText(line, b.x, y);
      });
      return;
    }
    if (d.kind === 'free' && d.pts.length === 2) {
      g.fillStyle = d.color;
      g.beginPath();
      g.arc(d.pts[0], d.pts[1], d.width / 2, 0, Math.PI * 2);
      g.fill();
      return;
    }
    const path = pathOf(d);
    if (d.fill) {
      g.fillStyle = rgba(d.color, 0.22);
      g.fill(path);
    }
    g.strokeStyle = d.color;
    g.lineWidth = d.width;
    g.lineCap = 'round';
    g.lineJoin = 'round';
    g.stroke(path);
  }

  board.addLayer({
    id: 'draw',
    z: 13,
    cache: 'scene', // F-040: drawn into the board's cached 'scene' band
    draw(g, b) {
      const view = b.visibleRect();
      for (const d of drawings.values()) {
        if (!shown(d) || d.mapId !== activeMapId()) continue;
        if (!intersects(boundsOf(d), view)) continue;
        drawOne(g, d);
      }
      // Other people's in-progress strokes, then ours.
      const t = now();
      for (const [id, r] of remote) {
        if (t - r.last > LIVE_IDLE_MS || r.d.mapId !== activeMapId()) {
          remote.delete(id);
          continue;
        }
        if (r.d.pts.length >= 2) drawOne(g, r.d, 0.8);
      }
      if (current && current.kind !== 'text' && current.pts.length >= 2) drawOne(g, current, 0.9);
      g.globalAlpha = 1;
      if (remote.size) b.requestRender('draw'); // keep checking the idle timeout
    },
  });

  // Tool overlay: selection box, eraser cursor, names on remote strokes.
  board.addLayer({
    id: 'draw-tool',
    z: 80,
    draw(g, b) {
      const s = b.view.scale;
      for (const r of remote.values()) {
        const p = r.d.pts;
        if (p.length < 2) continue;
        nameTag(g, s, p[p.length - 2], p[p.length - 1], r.name, r.d.color);
      }
      const sel = selectedId ? drawings.get(selectedId) : null;
      if (sel && shown(sel)) {
        const bb = boundsOf(sel);
        const pad = 6 / s;
        g.save();
        g.setLineDash([6 / s, 4 / s]);
        g.lineWidth = 1.5 / s;
        g.strokeStyle = '#f3d77a';
        g.shadowColor = 'rgba(212,169,55,0.6)';
        g.shadowBlur = 8;
        g.strokeRect(bb.x - pad, bb.y - pad, bb.w + pad * 2, bb.h + pad * 2);
        g.restore();
        const owner = sel.ownerId === ctx.me?.id ? 'You' : playerName(sel.ownerId);
        nameTag(g, s, bb.x - pad, bb.y - pad - 4 / s, sel.layer === 'gm' ? `${owner} · GM layer` : owner, '#f3d77a', 'left');
      }
      if (active && prefs.tool === 'eraser' && hover) {
        g.beginPath();
        g.arc(hover.x, hover.y, ERASER_PX / s, 0, Math.PI * 2);
        g.lineWidth = 1.5 / s;
        g.strokeStyle = 'rgba(243,215,122,0.9)';
        g.fillStyle = 'rgba(243,215,122,0.12)';
        g.fill();
        g.stroke();
      }
    },
    pointerDown(e) {
      if (!active) return null;
      const ev = e.event;
      if (ev.altKey || ev.ctrlKey || ev.metaKey) return null; // ping / ruler
      ev.preventDefault();
      switch (prefs.tool) {
        case 'eraser':
          return startEraser(e);
        case 'select':
          return selectAt(e);
        case 'text':
          openTextEditor(e);
          return {};
        default:
          return startShape(e);
      }
    },
  });

  function nameTag(g, s, x, y, text, color, align = 'center') {
    g.save();
    g.translate(x, y);
    g.scale(1 / s, 1 / s);
    g.font = '600 11px system-ui, sans-serif';
    const w = g.measureText(text).width + 12;
    const ox = align === 'left' ? 0 : -w / 2;
    g.fillStyle = 'rgba(15,12,10,0.86)';
    g.strokeStyle = color;
    g.lineWidth = 1;
    g.beginPath();
    g.roundRect(ox, -20, w, 17, 8);
    g.fill();
    g.stroke();
    g.fillStyle = '#efe3c4';
    g.textBaseline = 'middle';
    g.textAlign = 'left';
    g.fillText(text, ox + 6, -11);
    g.restore();
  }

  // ---------------------------------------------------------- live preview
  let liveSent = { at: 0, count: 0 };
  function sendLive(phase) {
    if (!current || current.kind === 'text') return;
    const base = { kind: current.kind, color: current.color, width: current.width, fill: !!current.fill, layer: current.layer };
    if (phase === 'end') {
      socket.send('draw:live', { phase: 'end' });
      return;
    }
    const t = now();
    if (phase !== 'flush' && t - liveSent.at < LIVE_SEND_MS) return;
    liveSent.at = t;
    if (current.kind !== 'free') {
      socket.send('draw:live', { ...base, phase: 'start', pts: roundPts(current.pts) });
      return;
    }
    const n = current.pts.length / 2;
    if (liveSent.count === 0) {
      socket.send('draw:live', { ...base, phase: 'start', pts: roundPts(current.pts.slice(0, LIVE_MAX_POINTS * 2)) });
      liveSent.count = Math.min(n, LIVE_MAX_POINTS);
      return;
    }
    if (n <= liveSent.count) return;
    const next = current.pts.slice(liveSent.count * 2, (liveSent.count + LIVE_MAX_POINTS) * 2);
    socket.send('draw:live', { phase: 'add', ...base, pts: roundPts(next) });
    liveSent.count += next.length / 2;
  }

  socket.on('draw:live', (m) => {
    if (!m || typeof m !== 'object') return;
    if (m.phase === 'end') {
      remote.delete(m.by);
    } else if (m.phase === 'start') {
      remote.set(m.by, {
        name: m.name,
        last: now(),
        d: { kind: m.kind, color: m.color, width: m.width, fill: m.fill, layer: m.layer, pts: m.pts, mapId: m.mapId },
      });
    } else if (m.phase === 'add') {
      const r = remote.get(m.by);
      if (r && r.d.kind === 'free') {
        r.d = { ...r.d, pts: r.d.pts.concat(m.pts) }; // new object: no stale path cache
        r.last = now();
      }
    }
    board.requestRender();
  });

  // -------------------------------------------------------------- drawing
  function coalesced(e) {
    const evs = e.event.getCoalescedEvents?.() ?? [];
    if (evs.length < 2) return [e];
    const rect = board.canvas.getBoundingClientRect();
    return evs.map((ev) => board.toWorld(ev.clientX - rect.left, ev.clientY - rect.top));
  }

  function startShape(e) {
    const s = board.view.scale;
    current = {
      kind: prefs.tool,
      color: prefs.color,
      width: strokeWidth(),
      fill: (prefs.tool === 'rect' || prefs.tool === 'ellipse') && prefs.fill,
      layer: prefs.gmLayer ? 'gm' : 'map',
      pts: prefs.tool === 'free' ? [e.x, e.y] : [e.x, e.y, e.x, e.y],
      mapId: activeMapId(),
    };
    liveSent = { at: 0, count: 0 };
    select(null);
    board.requestRender();
    const minStep = 1.5 / s;
    return {
      move(ev) {
        if (!current) return;
        if (current.kind === 'free') {
          for (const p of coalesced(ev)) {
            const n = current.pts.length;
            if (Math.hypot(p.x - current.pts[n - 2], p.y - current.pts[n - 1]) < minStep) continue;
            if (n / 2 >= MAX_FREE_POINTS * 4) break; // simplification below brings it down
            current.pts.push(p.x, p.y);
          }
        } else {
          const [x2, y2] = ev.event.shiftKey ? constrain(current.kind, current.pts[0], current.pts[1], ev.x, ev.y) : [ev.x, ev.y];
          current.pts[2] = x2;
          current.pts[3] = y2;
        }
        sendLive('move');
        board.requestRender();
      },
      end() {
        if (!current) return;
        const d = current;
        sendLive('end');
        current = null;
        commitShape(d, s);
      },
      cancel() {
        // Touch: a second finger turned the stroke into a pinch; drop it.
        if (!current) return;
        sendLive('end');
        current = null;
        board.requestRender();
      },
    };
  }

  function commitShape(d, scale) {
    let pts = d.pts;
    if (d.kind === 'free') {
      pts = simplify(pts, 0.6 / scale);
      pts = decimate(pts, MAX_FREE_POINTS);
      if (pts.length === 4 && Math.hypot(pts[2] - pts[0], pts[3] - pts[1]) < 0.5 / scale) pts = pts.slice(0, 2); // a dot
    } else {
      // Ignore accidental clicks with a shape tool.
      if (Math.hypot(pts[2] - pts[0], pts[3] - pts[1]) < 3 / scale) {
        board.requestRender();
        return;
      }
    }
    const drawing = { id: newId(), kind: d.kind, color: d.color, width: d.width, layer: d.layer, pts: roundPts(pts) };
    if (d.kind === 'rect' || d.kind === 'ellipse') drawing.fill = !!d.fill;
    addDrawings([drawing], { undoable: true });
  }

  /** Optimistic add: shows at once, rolls back if the server refuses. */
  function addDrawings(items, { undoable }) {
    const target = activeMapId();
    const local = items.map((d) => ({ ...d, mapId: target, ownerId: d.ownerId ?? ctx.me?.id }));
    for (const d of local) drawings.set(d.id, d);
    if (undoable) pushUndo({ type: 'add', ids: local.map((d) => d.id), mapId: target });
    board.requestRender();
    renderStats();
    const payload = local.map(({ mapId: _m, createdAt: _c, ...rest }) => {
      if (!isGM) delete rest.ownerId;
      return rest;
    });
    return socket.request('draw:add', { mapId: target, drawings: payload }).catch((err) => {
      for (const d of local) if (drawings.get(d.id) === d) drawings.delete(d.id);
      board.requestRender();
      renderStats();
      fail(err);
      throw err;
    });
  }

  function removeDrawings(items, { undoable }) {
    const mine = items.filter((d) => canControl(d) && drawings.has(d.id));
    if (!mine.length) return Promise.resolve();
    const removed = mine.map((d) => ({ ...d }));
    for (const d of mine) drawings.delete(d.id);
    if (selectedId && !drawings.has(selectedId)) select(null);
    if (undoable) pushUndo({ type: 'remove', items: removed, mapId: activeMapId() });
    board.requestRender();
    renderStats();
    const chunks = [];
    for (let i = 0; i < mine.length; i += 100) chunks.push(mine.slice(i, i + 100).map((d) => d.id));
    return Promise.all(chunks.map((ids) => socket.request('draw:remove', { ids }))).catch((err) => {
      // Put back what is still unknown locally; the server stays the source of truth on resync.
      for (const d of removed) if (!drawings.has(d.id)) drawings.set(d.id, d);
      board.requestRender();
      renderStats();
      fail(err);
    });
  }

  // --------------------------------------------------------------- eraser
  function startEraser(e) {
    const s = board.view.scale;
    const hits = new Map();
    const sweep = (x, y) => {
      for (const d of drawings.values()) {
        if (hits.has(d.id) || !shown(d) || d.mapId !== activeMapId() || !canControl(d)) continue;
        if (hitTest(d, x, y, ERASER_PX / s, measure)) {
          hits.set(d.id, d);
          erasing.add(d.id);
        }
      }
    };
    let last = { x: e.x, y: e.y };
    sweep(e.x, e.y);
    board.requestRender();
    return {
      move(ev) {
        // Sample along the drag so fast swipes do not skip thin strokes.
        const dist = Math.hypot(ev.x - last.x, ev.y - last.y);
        const steps = Math.min(50, Math.ceil(dist / (ERASER_PX / s)));
        for (let i = 1; i <= steps; i++) sweep(last.x + ((ev.x - last.x) * i) / steps, last.y + ((ev.y - last.y) * i) / steps);
        last = { x: ev.x, y: ev.y };
        hover = last;
        board.requestRender();
      },
      end() {
        for (const id of hits.keys()) erasing.delete(id);
        if (hits.size) removeDrawings([...hits.values()], { undoable: true });
        else if (pick(list(), e.x, e.y, ERASER_PX / s, measure)) ui.toast('You can only erase your own drawings');
        board.requestRender();
      },
    };
  }

  // --------------------------------------------------------------- select
  function select(id) {
    selectedId = id && drawings.has(id) ? id : null;
    renderHint();
    board.requestRender();
  }

  function selectAt(e) {
    const hit = pick(
      list().filter((d) => d.mapId === activeMapId()),
      e.x,
      e.y,
      PICK_PX / board.view.scale,
      measure
    );
    select(hit?.id ?? null);
    return {};
  }

  // ----------------------------------------------------------------- text
  function openTextEditor(e) {
    closeTextEditor(true);
    const size = textSize();
    const color = prefs.color;
    const layer = prefs.gmLayer ? 'gm' : 'map';
    const at = { x: e.x, y: e.y };
    const target = activeMapId();
    const input = el('textarea', {
      class: 'draw-text-input',
      rows: 1,
      maxlength: 300,
      spellcheck: true,
      'aria-label': 'Text to place on the map',
      placeholder: 'Write…',
    });
    const place = () => {
      const p = board.toScreen(at.x, at.y);
      const px = size * board.view.scale;
      Object.assign(input.style, {
        left: `${p.x}px`,
        top: `${p.y}px`,
        font: fontFor(Math.max(10, px)),
        color,
        textShadow: `0 0 3px ${haloFor(color)}, 0 0 1px ${haloFor(color)}`,
      });
      input.style.height = 'auto';
      input.style.height = `${input.scrollHeight}px`;
      input.style.width = 'auto';
      const longest = Math.max(4, ...input.value.split('\n').map((l) => l.length + 1));
      input.style.width = `${Math.min(window.innerWidth * 0.6, longest * Math.max(10, px) * 0.62)}px`;
    };
    const offView = bus.on('board:view', place);
    const commit = () => {
      const text = input.value.replace(/\s+$/, '');
      if (text.trim() && target === activeMapId()) {
        const lines = text.split('\n').slice(0, 8).join('\n').slice(0, 300);
        addDrawings([{ id: newId(), kind: 'text', color, width: 1, layer, pts: roundPts([at.x, at.y]), text: lines, size }], { undoable: true });
      }
    };
    textEditor = { input, commit, offView };
    input.addEventListener('keydown', (ev) => {
      ev.stopPropagation();
      if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
        ev.preventDefault();
        closeTextEditor(true);
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        closeTextEditor(false);
      } else if (ev.key === 'Enter' && input.value.split('\n').length >= 8) {
        ev.preventDefault();
      }
    });
    input.addEventListener('input', place);
    input.addEventListener('blur', () => closeTextEditor(true));
    board.canvas.parentElement.append(input);
    place();
    // Focus after the pointerdown that opened it, or the canvas takes focus back.
    setTimeout(() => input.focus(), 0);
  }

  function closeTextEditor(commit) {
    const ed = textEditor;
    if (!ed) return;
    textEditor = null;
    ed.offView?.();
    if (commit) ed.commit();
    ed.input.remove();
    board.canvas.focus({ preventScroll: true });
  }

  // ----------------------------------------------------------------- undo
  function pushUndo(entry) {
    undoStack.push(entry);
    if (undoStack.length > UNDO_MAX) undoStack.shift();
    renderUndo();
  }

  async function undo() {
    const entry = undoStack.pop();
    renderUndo();
    if (!entry) {
      ui.toast('Nothing to undo');
      return;
    }
    if (entry.mapId !== activeMapId()) return;
    if (entry.type === 'add') {
      const items = entry.ids.map((id) => drawings.get(id)).filter(Boolean);
      await removeDrawings(items, { undoable: false });
    } else {
      // Restore with the same ids and owners, in server-sized batches.
      const items = entry.items.filter((d) => !drawings.has(d.id));
      let batch = [];
      let numbers = 0;
      const flush = async () => {
        if (!batch.length) return;
        const b = batch;
        batch = [];
        numbers = 0;
        await addDrawings(b, { undoable: false }).catch(() => {});
      };
      for (const d of items) {
        if (batch.length >= BATCH || numbers + d.pts.length > BATCH_NUMBERS) await flush();
        batch.push(d);
        numbers += d.pts.length;
      }
      await flush();
    }
  }

  // ------------------------------------------------------------ server sync
  function loadState({ mapId: m, drawings: incoming }) {
    mapId = m ?? null;
    drawings.clear();
    for (const d of incoming ?? []) drawings.set(d.id, d);
    if (selectedId && !drawings.has(selectedId)) select(null);
    pathCache = new WeakMap();
    boundsCache = new WeakMap();
    board.requestRender();
    renderStats();
  }

  socket.on('draw:state', loadState);
  socket.on('draw:added', ({ drawings: incoming }) => {
    for (const d of incoming ?? []) drawings.set(d.id, d);
    board.requestRender();
    renderStats();
  });
  socket.on('draw:removed', ({ ids }) => {
    for (const id of ids ?? []) {
      drawings.delete(id);
      erasing.delete(id);
    }
    if (selectedId && !drawings.has(selectedId)) select(null);
    board.requestRender();
    renderStats();
  });

  bus.on('map:changed', () => {
    const next = activeMapId();
    if (next === mapId) return;
    mapId = next;
    drawings.clear();
    remote.clear();
    undoStack.length = 0;
    current = null;
    closeTextEditor(false);
    select(null);
    renderUndo();
    renderStats();
    board.requestRender();
    socket
      .request('draw:get')
      .then((res) => res.mapId === activeMapId() && loadState(res))
      .catch(() => {});
  });
  bus.on('room:presence', () => board.requestRender());

  // ------------------------------------------------------------ tool state
  function setActive(on) {
    if (on === active) return;
    active = on;
    if (!on) {
      if (current) {
        sendLive('end');
        current = null;
      }
      closeTextEditor(true);
      select(null);
      hover = null;
    } else {
      releaseOtherTools();
    }
    board.canvas.classList.toggle('draw-tool', active);
    board.canvas.dataset.drawTool = active ? prefs.tool : '';
    bus.emit('board:tool', { id: 'draw', active });
    renderTools();
    board.requestRender();
  }

  function setTool(id) {
    if (!TOOLS.some((t) => t.id === id)) return;
    if (prefs.tool !== id) {
      closeTextEditor(true);
      if (id !== 'select') select(null);
    }
    prefs.tool = id;
    savePrefs();
    if (!active) setActive(true);
    board.canvas.dataset.drawTool = prefs.tool;
    renderTools();
    board.requestRender();
  }

  // Only one board tool at a time: turn off the ruler/template and fog tools
  // when drawing starts, and stop drawing when they are picked.
  function releaseOtherTools() {
    for (const b of document.querySelectorAll('.measure-tool-btn[aria-pressed="true"]')) b.click();
    const fogOn = document.querySelector('.fog-tool[aria-pressed="true"]:not([data-tool="none"])');
    if (fogOn) document.querySelector('.fog-tool[data-tool="none"]')?.click();
  }
  new MutationObserver(() => {
    if (active && board.canvas.classList.contains('measure-tool')) setActive(false);
  }).observe(board.canvas, { attributes: true, attributeFilter: ['class'] });
  document.addEventListener(
    'click',
    (ev) => {
      const b = ev.target instanceof Element ? ev.target.closest('.fog-tool') : null;
      if (b && b.dataset.tool !== 'none') setActive(false);
    },
    true
  );
  bus.on('board:tool', (t) => t && t.id !== 'draw' && t.active && setActive(false));

  board.canvas.addEventListener('pointermove', (ev) => {
    if (!active || prefs.tool !== 'eraser') return;
    const rect = board.canvas.getBoundingClientRect();
    hover = board.toWorld(ev.clientX - rect.left, ev.clientY - rect.top);
    board.requestRender();
  });
  board.canvas.addEventListener('pointerleave', () => {
    if (hover) {
      hover = null;
      board.requestRender();
    }
  });

  // --------------------------------------------------------------- keyboard
  const consume = (ev) => {
    ev.preventDefault();
    ev.stopImmediatePropagation();
  };

  // Capture phase, so Delete/Backspace on a selected drawing never also
  // deletes the selected token (tokens listen in the bubble phase).
  window.addEventListener(
    'keydown',
    (ev) => {
      if (!ctx.keys.isBoardShortcutAllowed(ev) || ev.altKey) return;
      const key = ev.key;
      if ((ev.ctrlKey || ev.metaKey) && !ev.shiftKey && key.toLowerCase() === 'z') {
        if (!active) return;
        consume(ev);
        undo();
        return;
      }
      if (ev.ctrlKey || ev.metaKey) return;
      const sel = selectedId ? drawings.get(selectedId) : null;
      if ((key === 'Delete' || key === 'Backspace') && sel) {
        consume(ev);
        if (canControl(sel)) removeDrawings([sel], { undoable: true });
        else ui.toast('You can only delete your own drawings', { type: 'error' });
      } else if (key === 'Escape' && active) {
        consume(ev);
        if (current) {
          sendLive('end');
          current = null;
          board.requestRender();
        } else if (sel) select(null);
        else setActive(false);
      } else if (ev.repeat) {
        /* ignore auto-repeat for toggles */
      } else if ((key === 'd' || key === 'D') && !ev.shiftKey) {
        consume(ev);
        setActive(!active);
      } else if (active && /^[1-7]$/.test(key)) {
        consume(ev);
        setTool(TOOLS[Number(key) - 1].id);
      }
    },
    { capture: true }
  );

  // ----------------------------------------------------------- board dock
  const toggleBtn = el(
    'button',
    {
      class: 'draw-toggle',
      type: 'button',
      title: 'Draw (D)',
      'aria-label': 'Draw',
      'aria-pressed': 'false',
      onclick: () => setActive(!active),
    },
    icon(ICONS.draw),
    el('kbd', { text: 'D' })
  );

  const toolButtons = new Map();
  const toolRow = el('div', { class: 'draw-row draw-tools', role: 'radiogroup', 'aria-label': 'Drawing tool' });
  for (const t of TOOLS) {
    const b = el(
      'button',
      { class: 'draw-btn', type: 'button', role: 'radio', title: `${t.label} (${t.key})`, 'aria-label': t.label, onclick: () => setTool(t.id) },
      icon(ICONS[t.id]),
      el('kbd', { text: t.key })
    );
    toolButtons.set(t.id, b);
    toolRow.append(b);
  }

  const swatches = new Map();
  const customColor = el('input', {
    type: 'color',
    class: 'draw-custom-color',
    title: 'Custom colour',
    'aria-label': 'Custom colour',
    value: prefs.color,
    oninput: () => setColor(customColor.value),
  });
  const colorRow = el('div', { class: 'draw-row draw-colors', role: 'radiogroup', 'aria-label': 'Colour' });
  for (const [hex, label] of COLORS) {
    const b = el('button', {
      class: 'draw-swatch',
      type: 'button',
      role: 'radio',
      title: label,
      'aria-label': label,
      onclick: () => setColor(hex),
    });
    b.style.setProperty('--swatch', hex);
    swatches.set(hex, b);
    colorRow.append(b);
  }
  colorRow.append(el('label', { class: 'draw-swatch draw-swatch-custom', title: 'Custom colour' }, customColor));

  function setColor(hex) {
    prefs.color = hex.toLowerCase();
    savePrefs();
    renderTools();
  }

  const widthButtons = WIDTHS.map((w, i) =>
    el(
      'button',
      {
        class: 'draw-btn draw-width',
        type: 'button',
        role: 'radio',
        title: `Line width ${i + 1}`,
        'aria-label': `Line width ${i + 1}`,
        onclick: () => {
          prefs.width = i;
          savePrefs();
          renderTools();
        },
      },
      el('span', { class: 'draw-width-dot', style: { width: `${3 + i * 3}px`, height: `${3 + i * 3}px` } })
    )
  );
  const sizeButtons = TEXT_SIZES.map(([label], i) =>
    el('button', {
      class: 'draw-btn draw-size',
      type: 'button',
      role: 'radio',
      title: `Text size ${label}`,
      'aria-label': `Text size ${label}`,
      text: label,
      onclick: () => {
        prefs.textSize = i;
        savePrefs();
        renderTools();
      },
    })
  );
  const widthGroup = el('div', { class: 'draw-group', role: 'radiogroup', 'aria-label': 'Line width' }, widthButtons);
  const sizeGroup = el('div', { class: 'draw-group', role: 'radiogroup', 'aria-label': 'Text size' }, sizeButtons);
  const fillBtn = el(
    'button',
    {
      class: 'draw-btn draw-fill',
      type: 'button',
      title: 'Fill shapes',
      'aria-label': 'Fill shapes',
      'aria-pressed': 'false',
      onclick: () => {
        prefs.fill = !prefs.fill;
        savePrefs();
        renderTools();
      },
    },
    icon(ICONS.fill)
  );
  const layerBtn = isGM
    ? el(
        'button',
        {
          class: 'draw-btn draw-layer',
          type: 'button',
          title: 'GM layer: new drawings only you can see',
          'aria-label': 'Draw on the GM layer',
          'aria-pressed': 'false',
          onclick: () => setGMLayer(!prefs.gmLayer),
        },
        el('span', { text: 'GM' })
      )
    : null;
  const undoBtn = el(
    'button',
    { class: 'draw-btn', type: 'button', title: 'Undo (Ctrl+Z)', 'aria-label': 'Undo', onclick: () => undo() },
    icon(ICONS.undo)
  );
  const optionRow = el('div', { class: 'draw-row draw-options' }, widthGroup, sizeGroup, fillBtn, layerBtn, el('span', { class: 'draw-sep' }), undoBtn);
  const palette = el('div', { class: 'draw-palette', hidden: true }, toolRow, colorRow, optionRow);
  const hint = el('div', { class: 'draw-hint', role: 'status', hidden: true });
  board.canvas.parentElement.append(el('div', { class: 'draw-dock' }, el('div', { class: 'draw-toggle-wrap' }, toggleBtn), palette), hint);

  function setGMLayer(on) {
    prefs.gmLayer = isGM && on;
    savePrefs();
    renderTools();
    renderPanel();
  }

  function renderTools() {
    toggleBtn.setAttribute('aria-pressed', String(active));
    palette.hidden = !active;
    for (const [id, b] of toolButtons) b.setAttribute('aria-checked', String(active && id === prefs.tool));
    for (const [hex, b] of swatches) b.setAttribute('aria-checked', String(hex === prefs.color));
    const custom = !swatches.has(prefs.color);
    colorRow.querySelector('.draw-swatch-custom').classList.toggle('active', custom);
    colorRow.querySelector('.draw-swatch-custom').style.setProperty('--swatch', prefs.color);
    if (customColor.value !== prefs.color) customColor.value = prefs.color;
    widthButtons.forEach((b, i) => b.setAttribute('aria-checked', String(i === prefs.width)));
    sizeButtons.forEach((b, i) => b.setAttribute('aria-checked', String(i === prefs.textSize)));
    for (const b of widthButtons) b.style.setProperty('--swatch', prefs.color);
    const isText = prefs.tool === 'text';
    const isShape = prefs.tool === 'rect' || prefs.tool === 'ellipse';
    widthGroup.hidden = isText || prefs.tool === 'eraser' || prefs.tool === 'select';
    sizeGroup.hidden = !isText;
    fillBtn.hidden = !isShape;
    fillBtn.setAttribute('aria-pressed', String(prefs.fill));
    fillBtn.style.setProperty('--swatch', prefs.color);
    colorRow.hidden = prefs.tool === 'eraser' || prefs.tool === 'select';
    if (layerBtn) {
      layerBtn.setAttribute('aria-pressed', String(prefs.gmLayer));
      layerBtn.hidden = prefs.tool === 'eraser' || prefs.tool === 'select';
    }
    board.canvas.dataset.drawTool = active ? prefs.tool : '';
    renderHint();
    renderPanel();
  }

  function renderHint() {
    hint.hidden = !active;
    if (!active) return;
    const t = TOOLS.find((x) => x.id === prefs.tool);
    let text = `${t.label} · ${t.hint}`;
    if (prefs.tool === 'select' && selectedId) {
      const d = drawings.get(selectedId);
      text = d && canControl(d) ? 'Selected · Delete removes it · Esc deselects' : 'Selected · it belongs to someone else';
    }
    if (prefs.gmLayer && !['eraser', 'select'].includes(prefs.tool)) text += ' · GM layer (only you see it)';
    hint.textContent = text;
  }

  function renderUndo() {
    undoBtn.disabled = undoStack.length === 0;
    if (panelUndo) panelUndo.disabled = undoStack.length === 0;
  }

  // ------------------------------------------------------------- side tab
  ui.tab('draw', { label: 'Draw', order: 36, icon: '✎' });
  const main = ui.section('draw', { id: 'draw-main', order: 10, title: 'Drawing & notes' });
  const panelToggle = el('button', { class: 'btn btn-secondary btn-block draw-panel-toggle', type: 'button', onclick: () => setActive(!active) });
  const stats = el('p', { class: 'draw-stats muted' });
  const panelUndo = el('button', { class: 'btn btn-sm', type: 'button', onclick: () => undo() }, 'Undo');
  const clearMine = el(
    'button',
    {
      class: 'btn btn-sm',
      type: 'button',
      onclick: () => {
        const mine = [...drawings.values()].filter((d) => d.ownerId === ctx.me?.id && d.mapId === activeMapId());
        if (!mine.length) {
          ui.toast('You have no drawings on this map');
          return;
        }
        removeDrawings(mine, { undoable: true });
      },
    },
    'Clear mine'
  );
  let clearArmed = 0;
  const clearAll = isGM
    ? el('button', {
        class: 'btn btn-sm btn-danger',
        type: 'button',
        text: 'Clear all',
        onclick: () => {
          if (now() - clearArmed > 3000) {
            clearArmed = now();
            clearAll.textContent = 'Click to confirm';
            setTimeout(() => {
              if (now() - clearArmed >= 3000) clearAll.textContent = 'Clear all';
            }, 3100);
            return;
          }
          clearArmed = 0;
          clearAll.textContent = 'Clear all';
          const all = [...drawings.values()].filter((d) => d.mapId === activeMapId());
          if (!all.length) return;
          // Keep a local copy for undo, then clear in one server call.
          pushUndo({ type: 'remove', items: all.map((d) => ({ ...d })), mapId: activeMapId() });
          for (const d of all) drawings.delete(d.id);
          select(null);
          board.requestRender();
          renderStats();
          socket.request('draw:clear', {}).catch((err) => {
            fail(err);
            socket.request('draw:get').then(loadState).catch(() => {});
          });
        },
      })
    : null;
  main.append(panelToggle, stats, el('div', { class: 'draw-actions' }, panelUndo, clearMine, clearAll));

  let gmLayerBox = null;
  let showGMBox = null;
  if (isGM) {
    gmLayerBox = el('input', { type: 'checkbox', onchange: () => setGMLayer(gmLayerBox.checked) });
    showGMBox = el('input', {
      type: 'checkbox',
      onchange: () => {
        prefs.showGM = showGMBox.checked;
        savePrefs();
        if (!prefs.showGM && selectedId && drawings.get(selectedId)?.layer === 'gm') select(null);
        board.requestRender();
      },
    });
    const gm = ui.section('draw', { id: 'draw-gm', order: 20, title: 'GM layer' });
    gm.append(
      el('label', { class: 'draw-check' }, gmLayerBox, el('span', { text: 'Draw on the GM layer' })),
      el('label', { class: 'draw-check' }, showGMBox, el('span', { text: 'Show GM-layer drawings' })),
      el('p', { class: 'hint', text: 'GM-layer drawings are never sent to players. Your map-layer drawings inside fog stay hidden from players until part of them is revealed.' })
    );
  }

  const help = ui.section('draw', { id: 'draw-help', order: 30, title: 'Shortcuts' });
  const rows = [
    ['D', 'Draw tool on / off'],
    ['1 – 7', 'Pen, line, rectangle, ellipse, text, eraser, select'],
    ['Shift', 'Straight angles · squares · circles'],
    ['Ctrl Z', 'Undo (while drawing)'],
    ['Del', 'Delete the selected drawing'],
    ['Esc', 'Cancel · deselect · leave the tool'],
  ];
  help.append(
    el(
      'dl',
      { class: 'draw-keys' },
      rows.map(([k, v]) => [el('dt', {}, el('kbd', { text: k })), el('dd', { text: v })])
    ),
    el('p', { class: 'hint', text: 'Everyone can draw. You can erase your own drawings; the GM can erase any.' })
  );

  function renderStats() {
    const onMap = [...drawings.values()].filter((d) => d.mapId === activeMapId());
    const mine = onMap.filter((d) => d.ownerId === ctx.me?.id).length;
    stats.textContent = onMap.length
      ? `${onMap.length} drawing${onMap.length === 1 ? '' : 's'} on this map · ${mine} yours`
      : 'No drawings on this map yet.';
    clearMine.disabled = mine === 0;
    if (clearAll) clearAll.disabled = onMap.length === 0;
  }

  function renderPanel() {
    panelToggle.textContent = active ? 'Stop drawing (D)' : 'Start drawing (D)';
    panelToggle.classList.toggle('active', active);
    if (gmLayerBox) gmLayerBox.checked = prefs.gmLayer;
    if (showGMBox) showGMBox.checked = prefs.showGM;
  }

  renderTools();
  renderUndo();
  renderStats();
}
