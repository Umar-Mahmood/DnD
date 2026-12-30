// Grid calibration (F-026) + automatic grid detection (F-056). GM only.
//
// Align tool: drag a box over N x M squares of the map's printed grid (or
// click two opposite corners of one square); the cell size and offset follow.
// Fine-tune with the arrow keys (offset), +/- (cell size) or the nudge
// buttons, with a live preview of the proposed grid on the board. Apply sends
// `map:grid` for that scene (grids are stored per scene by the maps module).
//
// Auto-detect: the map image is downscaled on a canvas and analysed in a Web
// Worker (gridcal-detect.js); no server CPU. It runs once by itself when a GM
// opens a freshly uploaded scene and proposes size + offset with a confidence
// (Accept / Adjust / Dismiss). Gridless maps get a size suggestion from the
// map's width (70 px per square), and "Fit to N squares wide" is always there.
//
// While a proposal is shown, ctx.state.gridPreview is set and the maps grid
// layer stays out of the way; this module draws the proposal at z 87.

import { detectGrid, gridFromBox, fitSquares, toGray, analysisSize } from './gridcal-detect.js';
// Hex scenes (F-035): the box spans N hexes of a row (pointy) or column (flat);
// auto-detect only knows square grids, so hexes are aligned by hand.
import { gridType, isHex, hexGridFromBox, fitHexes, normalizeOffset, resizeAround, traceHexGrid, cellWord } from './hex-geometry.js';

const MIN_SIZE = 10;
const MAX_SIZE = 400;
const FRESH_MS = 15 * 60 * 1000; // auto-detect scenes uploaded this recently
const SEEN_MAX = 200;

const r2 = (v) => Math.round(v * 100) / 100;
const mod = (v, s) => ((v % s) + s) % s;
const fmt = (v) => String(r2(v));

export function init(ctx) {
  if (!ctx.isGM()) return;
  const { el, ui, socket, bus, board } = ctx;
  ui.stylesheet('/css/modules/gridcal.css');
  const NO_KEYS = ctx.keys?.attr ?? 'data-no-board-keys';

  // ------------------------------------------------------------ detection
  let worker = null;
  let workerBroken = false;
  let jobId = 0;
  const jobs = new Map();
  function getWorker() {
    if (worker || workerBroken) return worker;
    try {
      worker = new Worker(new URL('./gridcal-detect.js', import.meta.url), { type: 'module' });
      worker.onmessage = (ev) => {
        const job = jobs.get(ev.data?.id);
        if (!job) return;
        jobs.delete(ev.data.id);
        if (ev.data.error) job.reject(new Error(ev.data.error));
        else job.resolve(ev.data.result);
      };
      worker.onerror = () => {
        workerBroken = true;
        worker = null;
        for (const job of jobs.values()) job.reject(new Error('worker failed'));
        jobs.clear();
      };
    } catch {
      workerBroken = true;
      worker = null;
    }
    return worker;
  }

  function loadImage(url) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.decoding = 'async';
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('Could not load the map image'));
      img.src = url;
    });
  }

  /** Analyse a map image; resolves to detectGrid's result (world px). */
  async function analyse(url) {
    const img = await loadImage(url);
    const W = img.naturalWidth;
    const H = img.naturalHeight;
    const { w, h } = analysisSize(W, H);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const g = canvas.getContext('2d', { willReadFrequently: true });
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = 'high';
    g.drawImage(img, 0, 0, w, h);
    const gray = toGray(g.getImageData(0, 0, w, h).data, w, h);
    const wk = getWorker();
    if (wk) {
      try {
        const id = ++jobId;
        const result = await new Promise((resolve, reject) => {
          jobs.set(id, { resolve, reject });
          setTimeout(() => jobs.delete(id) && reject(new Error('timeout')), 10000);
          wk.postMessage({ id, gray, w, h, width: W, height: H }, [gray.buffer]);
        });
        return { ...result, width: W, height: H };
      } catch {
        // fall through: the buffer may have been transferred, so redo the gray copy
      }
    }
    const again = toGray(g.getImageData(0, 0, w, h).data, w, h);
    return { ...detectGrid(again, w, h, { width: W, height: H }), width: W, height: H };
  }

  // ------------------------------------------------------- "seen" scenes
  const seenKey = () => `rollhaven:gridcal:seen:${ctx.room?.code ?? ''}`;
  function seen() {
    try {
      const v = JSON.parse(localStorage.getItem(seenKey()) ?? '[]');
      return Array.isArray(v) ? v : [];
    } catch {
      return [];
    }
  }
  const isSeen = (id) => seen().includes(id);
  function markSeen(id) {
    if (!id || isSeen(id)) return;
    try {
      localStorage.setItem(seenKey(), JSON.stringify([...seen(), id].slice(-SEEN_MAX)));
    } catch {
      /* storage disabled: we may ask again, that's all */
    }
  }

  // ------------------------------------------------------------- proposal
  // One proposal at a time, shown by the align tool or the suggestion card.
  let proposal = null; // { mapId, size, offsetX, offsetY, source, confidence? }
  const activeMap = () => ctx.state.map?.active ?? null;
  const mapBounds = () => board.bounds ?? null;

  function setProposal(p) {
    if (p) {
      const type = p.type ?? gridType(ctx.state.map?.grid);
      const size = Math.min(MAX_SIZE, Math.max(MIN_SIZE, r2(p.size)));
      proposal = { ...p, type, size, ...normalizeOffset({ type, size, offsetX: p.offsetX, offsetY: p.offsetY }) };
    } else proposal = null;
    ctx.state.gridPreview = proposal ? { type: proposal.type, size: proposal.size, offsetX: proposal.offsetX, offsetY: proposal.offsetY } : null;
    board.requestRender();
    renderPanel();
  }

  async function applyProposal() {
    const p = proposal;
    const map = activeMap();
    if (!p || !map || p.mapId !== map.id) {
      ui.toast('The scene changed; nothing was applied.', { type: 'error' });
      return false;
    }
    try {
      await socket.request('map:grid', { mapId: p.mapId, type: p.type, size: p.size, offsetX: p.offsetX, offsetY: p.offsetY, enabled: true });
      markSeen(p.mapId);
      ui.toast(`Grid set: ${fmt(p.size)} px ${cellWord(p, 2)}`, { type: 'success' });
      return true;
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
      return false;
    }
  }

  // ---------------------------------------------------------- board layer
  let tool = null; // { cols, rows, box, corner, dragging }
  board.addLayer({
    id: 'gridcal',
    z: 87,
    draw(g, b) {
      if (!proposal) return;
      const area = mapBounds() ?? b.visibleRect();
      const vis = b.visibleRect();
      const x0 = Math.max(area.x, vis.x);
      const y0 = Math.max(area.y, vis.y);
      const x1 = Math.min(area.x + area.w, vis.x + vis.w);
      const y1 = Math.min(area.y + area.h, vis.y + vis.h);
      const { size, offsetX, offsetY } = proposal;
      const px = 1 / b.view.scale;
      if (size * b.view.scale >= 4 && x1 > x0 && y1 > y0) {
        g.save();
        if (isHex(proposal)) {
          g.beginPath();
          g.rect(x0, y0, x1 - x0, y1 - y0);
          g.clip(); // the trace has a one-hex margin
        }
        g.beginPath();
        if (isHex(proposal)) traceHexGrid(g, proposal, { x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
        else {
          for (let x = Math.ceil((x0 - offsetX) / size) * size + offsetX; x <= x1; x += size) {
            g.moveTo(x, y0);
            g.lineTo(x, y1);
          }
          for (let y = Math.ceil((y0 - offsetY) / size) * size + offsetY; y <= y1; y += size) {
            g.moveTo(x0, y);
            g.lineTo(x1, y);
          }
        }
        // Dark under-stroke + bright line: readable on any map.
        g.strokeStyle = 'rgba(0,0,0,0.75)';
        g.lineWidth = 3 * px;
        g.stroke();
        g.strokeStyle = '#4fe3ff';
        g.lineWidth = 1.25 * px;
        g.stroke();
        g.restore();
      }
      if (tool?.box) {
        const { x0: bx0, y0: by0, x1: bx1, y1: by1 } = tool.box;
        const x = Math.min(bx0, bx1);
        const y = Math.min(by0, by1);
        const w = Math.abs(bx1 - bx0);
        const h = Math.abs(by1 - by0);
        g.fillStyle = 'rgba(243, 215, 122, 0.12)';
        g.fillRect(x, y, w, h);
        g.setLineDash([6 * px, 4 * px]);
        g.strokeStyle = '#f3d77a';
        g.lineWidth = 2 * px;
        g.strokeRect(x, y, w, h);
        g.setLineDash([]);
      }
      if (tool?.corner) {
        const { x, y } = tool.corner;
        g.strokeStyle = '#f3d77a';
        g.lineWidth = 2 * px;
        g.beginPath();
        g.moveTo(x - 10 * px, y);
        g.lineTo(x + 10 * px, y);
        g.moveTo(x, y - 10 * px);
        g.lineTo(x, y + 10 * px);
        g.stroke();
      }
    },
    pointerDown(e) {
      if (!tool || e.button !== 0 || e.event?.altKey) return null;
      if (!activeMap()) return null;
      const start = { x: e.x, y: e.y, sx: e.sx, sy: e.sy };
      let moved = false;
      return {
        move(m) {
          if (!moved && Math.hypot(m.sx - start.sx, m.sy - start.sy) < 4) return;
          moved = true;
          tool.corner = null;
          tool.box = { x0: start.x, y0: start.y, x1: m.x, y1: m.y };
          proposeFromBox();
        },
        end() {
          if (moved) return;
          // Click-click: two opposite corners of one square (or of the N x M box).
          if (!tool.corner) {
            tool.corner = { x: start.x, y: start.y };
            board.requestRender();
            renderPanel();
            return;
          }
          tool.box = { x0: tool.corner.x, y0: tool.corner.y, x1: start.x, y1: start.y };
          tool.corner = null;
          proposeFromBox();
        },
      };
    },
  });

  function proposeFromBox() {
    const map = activeMap();
    if (!tool?.box || !map) return;
    const type = gridType(ctx.state.map?.grid);
    const r = isHex({ type }) ? hexGridFromBox(tool.box, tool.cols, tool.rows, type) : gridFromBox(tool.box, tool.cols, tool.rows);
    if (!r || r.size < MIN_SIZE / 2) {
      board.requestRender();
      return;
    }
    tool.mismatch = r.mismatch;
    setProposal({ mapId: map.id, type, size: r.size, offsetX: r.offsetX, offsetY: r.offsetY, source: 'box' });
  }

  // ----------------------------------------------------------- nudging
  /** The grid line nearest the view centre stays put when the size changes. */
  function anchor() {
    const v = board.visibleRect();
    const cx = v.x + v.w / 2;
    const cy = v.y + v.h / 2;
    const { size, offsetX, offsetY } = proposal;
    return { x: offsetX + Math.round((cx - offsetX) / size) * size, y: offsetY + Math.round((cy - offsetY) / size) * size };
  }
  function nudgeSize(d) {
    if (!proposal) return;
    const size = Math.min(MAX_SIZE, Math.max(MIN_SIZE, r2(proposal.size + d)));
    if (isHex(proposal)) {
      // Keep the hex under the view centre in place.
      const v = board.visibleRect();
      setProposal({ ...proposal, ...resizeAround(proposal, size, v.x + v.w / 2, v.y + v.h / 2), source: 'manual' });
      return;
    }
    const a = anchor();
    setProposal({ ...proposal, size, offsetX: mod(a.x, size), offsetY: mod(a.y, size), source: 'manual' });
  }
  function nudgeOffset(dx, dy) {
    if (!proposal) return;
    setProposal({ ...proposal, offsetX: proposal.offsetX + dx, offsetY: proposal.offsetY + dy, source: 'manual' });
  }

  // ------------------------------------------------------------- tool UI
  const HINT_SQUARE = 'Drag a box over squares of the map’s own grid, or click two opposite corners. Zoom in for precision.';
  const hint = el('p', { class: 'gc-hint', text: HINT_SQUARE });
  const boxUnit = el('span', { text: 'squares' });
  const fitUnit = el('span', { text: 'squares wide' });
  const panel = el('div', { class: 'gc-panel', hidden: true, role: 'dialog', 'aria-label': 'Align grid', tabindex: '-1', [NO_KEYS]: '' });
  document.getElementById('board')?.append(panel);
  panel.addEventListener('pointerdown', () => ui.raise(panel), true);

  const colsIn = el('input', { type: 'number', min: 1, max: 50, step: 1, value: 3, class: 'gc-num', 'aria-label': 'Squares across' });
  const rowsIn = el('input', { type: 'number', min: 1, max: 50, step: 1, value: 3, class: 'gc-num', 'aria-label': 'Squares down' });
  const sizeIn = el('input', { type: 'number', min: MIN_SIZE, max: MAX_SIZE, step: 0.01, class: 'gc-num', 'aria-label': 'Cell size in pixels' });
  const offXIn = el('input', { type: 'number', step: 0.01, class: 'gc-num', 'aria-label': 'Offset X' });
  const offYIn = el('input', { type: 'number', step: 0.01, class: 'gc-num', 'aria-label': 'Offset Y' });
  const fitIn = el('input', { type: 'number', min: 1, max: 400, step: 1, class: 'gc-num', 'aria-label': 'Squares wide' });
  const status = el('div', { class: 'gc-status', 'aria-live': 'polite' });
  const detectBtn = el('button', { type: 'button', class: 'btn btn-sm', text: 'Auto-detect' });
  const applyBtn = el('button', { type: 'button', class: 'btn btn-primary btn-sm', text: 'Apply' });

  const readCount = (input) => {
    const v = Math.min(50, Math.max(1, Math.round(Number(input.value) || 1)));
    input.value = v;
    return v;
  };
  colsIn.addEventListener('change', () => {
    tool.cols = readCount(colsIn);
    proposeFromBox();
  });
  rowsIn.addEventListener('change', () => {
    tool.rows = readCount(rowsIn);
    proposeFromBox();
  });
  const numberEdit = (input, apply) =>
    input.addEventListener('change', () => {
      const v = Number(input.value);
      if (!Number.isFinite(v) || !proposal) return renderPanel();
      apply(v);
    });
  numberEdit(sizeIn, (v) => nudgeSize(v - proposal.size));
  numberEdit(offXIn, (v) => setProposal({ ...proposal, offsetX: v, source: 'manual' }));
  numberEdit(offYIn, (v) => setProposal({ ...proposal, offsetY: v, source: 'manual' }));

  const nudge = (label, title, fn) =>
    el('button', { type: 'button', class: 'btn btn-ghost btn-sm gc-nudge', text: label, title, 'aria-label': title, onclick: (ev) => fn(ev.shiftKey) });

  detectBtn.addEventListener('click', () => runDetect({ fromTool: true }));
  applyBtn.addEventListener('click', async () => {
    if (await applyProposal()) closeTool();
  });

  panel.append(
    el('div', { class: 'gc-head' }, el('strong', { text: 'Align grid' }), el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: '✕', title: 'Cancel (Esc)', 'aria-label': 'Cancel', onclick: () => closeTool() })),
    hint,
    el('div', { class: 'gc-row' }, el('label', { text: 'Box' }), colsIn, el('span', { text: '×' }), rowsIn, boxUnit),
    el('div', { class: 'gc-row' }, el('label', { text: 'Cell px' }), sizeIn, nudge('−', 'Smaller cells (− key; [ or Shift: 0.01 px)', (f) => nudgeSize(f ? -0.01 : -0.1)), nudge('+', 'Larger cells (+ key; ] or Shift: 0.01 px)', (f) => nudgeSize(f ? 0.01 : 0.1))),
    el(
      'div',
      { class: 'gc-row' },
      el('label', { text: 'Offset' }),
      offXIn,
      offYIn,
      el(
        'span',
        { class: 'gc-arrows' },
        nudge('←', 'Move grid left (←, Shift: 0.1 px)', (f) => nudgeOffset(f ? -0.1 : -1, 0)),
        nudge('↑', 'Move grid up (↑, Shift: 0.1 px)', (f) => nudgeOffset(0, f ? -0.1 : -1)),
        nudge('↓', 'Move grid down (↓, Shift: 0.1 px)', (f) => nudgeOffset(0, f ? 0.1 : 1)),
        nudge('→', 'Move grid right (→, Shift: 0.1 px)', (f) => nudgeOffset(f ? 0.1 : 1, 0))
      )
    ),
    el(
      'div',
      { class: 'gc-row' },
      el('label', { text: 'Fit to' }),
      fitIn,
      fitUnit,
      el('button', { type: 'button', class: 'btn btn-sm gc-fit', text: 'Fit', onclick: () => fitWide(Number(fitIn.value)) })
    ),
    status,
    el('p', { class: 'gc-keys', text: 'Keys: arrows move the grid (Shift: 0.1 px), + / − resize (0.1 px), [ / ] fine (0.01 px), Enter applies, Esc cancels.' }),
    el('div', { class: 'gc-actions' }, detectBtn, el('span', { class: 'gc-spacer' }), el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Cancel', onclick: () => closeTool() }), applyBtn)
  );

  function fitWide(n) {
    const map = activeMap();
    const b = mapBounds();
    if (!map || !b) return;
    const type = gridType(ctx.state.map?.grid);
    const f = isHex({ type }) ? fitHexes(b.w, n, type) : fitSquares(b.w, n);
    if (f.size < MIN_SIZE || f.size > MAX_SIZE) {
      ui.toast(`That gives ${fmt(f.size)} px squares; cells must be ${MIN_SIZE}–${MAX_SIZE} px.`, { type: 'error' });
      return;
    }
    if (tool) tool.box = null;
    setProposal({ mapId: map.id, type, size: f.size, offsetX: 0, offsetY: 0, source: 'fit' });
  }

  function renderPanel() {
    if (!tool) return;
    const b = mapBounds();
    if (proposal) {
      if (document.activeElement !== sizeIn) sizeIn.value = fmt(proposal.size);
      if (document.activeElement !== offXIn) offXIn.value = fmt(proposal.offsetX);
      if (document.activeElement !== offYIn) offYIn.value = fmt(proposal.offsetY);
      if (b && document.activeElement !== fitIn) fitIn.value = Math.max(1, Math.round(b.w / proposal.size));
    }
    applyBtn.disabled = !proposal;
    let text = '';
    if (tool.busy) text = 'Analysing the map…';
    else if (tool.corner) text = 'Now click the opposite corner.';
    else if (proposal?.source === 'auto') text = `Detected ${fmt(proposal.size)} px squares (${Math.round((proposal.confidence ?? 0) * 100)}% confidence).`;
    else if (proposal?.source === 'box' && tool.mismatch > 0.03) text = isHex(proposal) ? `The box does not fit whole hexes (${Math.round(tool.mismatch * 100)}% off): check the counts.` : `The box is not square (${Math.round(tool.mismatch * 100)}% off): check the counts.`;
    else if (proposal && b && isHex(proposal)) text = `Hexes of ${fmt(proposal.size)} px (centre to centre) on this map.`;
    else if (proposal && b) text = `${fmt(b.w / proposal.size)} × ${fmt(b.h / proposal.size)} squares on this map.`;
    else text = 'No proposal yet.';
    status.textContent = text;
    detectBtn.disabled = !!tool.busy;
  }

  function openTool(initial = null) {
    const map = activeMap();
    if (!map) {
      ui.toast('Open a scene with a map first.', { type: 'error' });
      return;
    }
    closeCard();
    markSeen(map.id); // the GM is calibrating this scene: no auto prompt for it later
    const hexScene = isHex(ctx.state.map.grid);
    if (!tool) {
      if (hexScene) {
        // "Drag over 3 hexes": a run of 3 touching hexes, one row (pointy) or column (flat).
        const flat = gridType(ctx.state.map.grid) === 'hex-flat';
        colsIn.value = flat ? 1 : 3;
        rowsIn.value = flat ? 3 : 1;
      }
      tool = { cols: readCount(colsIn), rows: readCount(rowsIn), box: null, corner: null, mismatch: 0, busy: false };
      bus.emit('board:tool', { id: 'gridcal', active: true });
      board.setCursor('crosshair');
    }
    const g = ctx.state.map.grid;
    setProposal(initial ?? { mapId: map.id, type: gridType(g), size: g.size, offsetX: g.offsetX, offsetY: g.offsetY, source: 'current' });
    hint.textContent = hexScene
      ? 'Drag a box over a run of touching hexes of the map’s own grid (3 across a row, or 3 down a column on flat-top hexes): from one flat side to the other, point to point the other way.'
      : HINT_SQUARE;
    boxUnit.textContent = hexScene ? 'hexes' : 'squares';
    fitUnit.textContent = hexScene ? 'hexes wide' : 'squares wide';
    panel.hidden = false;
    ui.raise(panel);
    renderPanel();
    // Keys (arrows, +/-, Enter, Esc) work right away, not only after clicking the map.
    if (!panel.contains(document.activeElement)) panel.focus({ preventScroll: true });
  }

  function closeTool() {
    if (!tool) return;
    tool = null;
    panel.hidden = true;
    board.setCursor('');
    setProposal(null);
    bus.emit('board:tool', { id: 'gridcal', active: false });
  }
  bus.on('board:tool', (t) => t && t.id !== 'gridcal' && t.active && closeTool());

  window.addEventListener(
    'keydown',
    (ev) => {
      if (!tool) return;
      const inPanel = panel.contains(ev.target);
      const typing = inPanel && /^(INPUT|SELECT|TEXTAREA)$/.test(ev.target.tagName);
      if (ev.key === 'Escape' && (inPanel || ctx.keys.isBoardShortcutAllowed(ev))) {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        closeTool();
        return;
      }
      if (typing || (!inPanel && !ctx.keys.isBoardShortcutAllowed(ev))) return;
      if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
      const step = ev.shiftKey ? 0.1 : 1;
      const keys = {
        ArrowLeft: () => nudgeOffset(-step, 0),
        ArrowRight: () => nudgeOffset(step, 0),
        ArrowUp: () => nudgeOffset(0, -step),
        ArrowDown: () => nudgeOffset(0, step),
        '+': () => nudgeSize(0.1),
        '=': () => nudgeSize(0.1),
        '-': () => nudgeSize(-0.1),
        ']': () => nudgeSize(0.01),
        '[': () => nudgeSize(-0.01),
        Enter: () => applyBtn.click(),
      };
      const fn = keys[ev.key];
      if (!fn || (inPanel && ev.key === 'Enter' && ev.target.tagName === 'BUTTON')) return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      fn();
    },
    true
  );

  // ------------------------------------------------- suggestion card (auto)
  const card = el('div', { class: 'gc-card', hidden: true, role: 'dialog', 'aria-label': 'Grid detection', [NO_KEYS]: '' });
  document.getElementById('board')?.append(card);
  let cardFor = null; // map id

  function closeCard() {
    if (!cardFor) return;
    cardFor = null;
    card.hidden = true;
    card.classList.remove('gc-collapsed');
    if (!tool) setProposal(null);
  }

  // Phones: the card is a compact strip at the top of the board, and it folds
  // into a one-line pill as soon as the board is touched, so it never blocks
  // play; tap the pill to unfold it, × dismisses it.
  const phoneQ = window.matchMedia?.('(max-width: 760px)') ?? { matches: false };
  board.canvas.addEventListener('pointerdown', () => {
    if (!cardFor || !phoneQ.matches || card.classList.contains('gc-collapsed')) return;
    card.classList.add('gc-collapsed');
    card.querySelector('.gc-card-title')?.setAttribute('aria-expanded', 'false');
  });

  function showCard(map, result) {
    cardFor = map.id;
    const pct = Math.round(result.confidence * 100);
    const found = result.found;
    const pick = found ? { size: result.size, offsetX: result.offsetX, offsetY: result.offsetY } : result.suggestion;
    setProposal({ mapId: map.id, ...pick, type: found ? 'square' : undefined, source: 'auto', confidence: result.confidence }); // a detected grid is square
    const done = () => {
      markSeen(map.id);
      closeCard();
    };
    const title = found ? 'Grid detected' : 'No grid found on this map';
    ui.clear(card).append(
      el(
        'div',
        { class: 'gc-card-head' },
        el('button', {
          type: 'button',
          class: 'gc-card-title',
          text: title,
          title: 'Show / hide the grid suggestion',
          'aria-expanded': 'true',
          onclick: (ev) => {
            const collapsed = card.classList.toggle('gc-collapsed');
            ev.currentTarget.setAttribute('aria-expanded', String(!collapsed));
          },
        }),
        el('button', { type: 'button', class: 'btn btn-ghost btn-sm btn-icon gc-card-close', 'aria-label': 'Close grid detection', title: 'Dismiss', text: '×', onclick: done })
      ),
      el('div', {
        class: 'gc-card-body',
        text: found
          ? `${fmt(result.size)} px squares, offset ${fmt(result.offsetX)}, ${fmt(result.offsetY)} · ${pct}% confidence`
          : `Suggested: ${pick.squares} squares wide (${fmt(pick.size)} px each, about 5 ft per 70 px).`,
      }),
      el(
        'div',
        { class: 'gc-actions' },
        el('button', { type: 'button', class: 'btn btn-primary btn-sm', text: found ? 'Accept' : 'Use suggestion', onclick: async () => (await applyProposal()) && done() }),
        el('button', {
          type: 'button',
          class: 'btn btn-sm',
          text: 'Adjust…',
          onclick: () => {
            const p = proposal;
            markSeen(map.id);
            closeCard();
            openTool(p);
          },
        }),
        el('button', { type: 'button', class: 'btn btn-ghost btn-sm gc-dismiss', text: 'Dismiss', onclick: done })
      )
    );
    card.hidden = false;
    ui.raise(card);
  }

  const sameGrid = (a, b) =>
    Math.abs(a.size - b.size) <= Math.max(0.5, a.size * 0.005) &&
    Math.min(mod(a.offsetX - b.offsetX, a.size), a.size - mod(a.offsetX - b.offsetX, a.size)) <= 1.5 &&
    Math.min(mod(a.offsetY - b.offsetY, a.size), a.size - mod(a.offsetY - b.offsetY, a.size)) <= 1.5;

  let running = null; // map id being analysed
  async function runDetect({ fromTool = false, auto = false } = {}) {
    const map = activeMap();
    if (!map?.url || running === map.id) return;
    if (isHex(ctx.state.map?.grid)) {
      // The detector reads square grid lines only (F-035): hexes are aligned by hand.
      if (!auto) ui.toast('Auto-detect finds square grids only. Drag a box over 3 hexes to align a hex grid.');
      return;
    }
    running = map.id;
    if (tool && fromTool) {
      tool.busy = true;
      renderPanel();
    }
    try {
      const result = await analyse(map.url);
      if (activeMap()?.id !== map.id) return; // scene changed meanwhile
      if (auto && isSeen(map.id)) return; // marked meanwhile (e.g. bus 'gridcal:seen' from a generator)
      if (fromTool) {
        if (!tool) return;
        tool.box = null;
        if (result.found) setProposal({ mapId: map.id, type: 'square', size: result.size, offsetX: result.offsetX, offsetY: result.offsetY, source: 'auto', confidence: result.confidence });
        else {
          setProposal({ mapId: map.id, ...result.suggestion, source: 'fit' });
          ui.toast(`No grid found (${Math.round(result.confidence * 100)}% confidence). Suggested ${result.suggestion.squares} squares wide.`);
        }
        return;
      }
      if (auto && result.found && sameGrid(result, ctx.state.map.grid)) {
        markSeen(map.id); // already aligned (e.g. a duplicated scene)
        return;
      }
      if (tool) return; // the GM opened the tool meanwhile
      showCard(map, result);
    } catch (err) {
      if (!auto) ui.toast(`Grid detection failed: ${err.message}`, { type: 'error' });
    } finally {
      running = null;
      if (tool) {
        tool.busy = false;
        renderPanel();
      }
    }
  }

  // Scenes whose grid is exact by construction (dungeon generator, F-057) skip the auto prompt.
  bus.on('gridcal:seen', (id) => typeof id === 'string' && markSeen(id));

  // Auto-run on freshly uploaded scenes, once per scene per browser.
  bus.on('map:changed', (state) => {
    const map = state?.active;
    if (cardFor && cardFor !== map?.id) closeCard();
    if (tool && proposal && proposal.mapId !== map?.id) closeTool();
    if (!map?.url || isSeen(map.id) || tool || cardFor === map.id) return;
    if (!(Date.now() - (map.createdAt ?? 0) < FRESH_MS)) return;
    // Scenes from the map library (F-020) bring their saved grid (starters are exact by
    // construction): no auto prompt (QA2: "No grid found" appeared on starter maps).
    if (map.lib) return markSeen(map.id);
    runDetect({ auto: true });
  });

  // ------------------------------------------------------- Map tab section
  const section = ui.section('map', { id: 'gridcal', order: 45, title: 'Grid calibration' });
  section.append(
    el('p', { class: 'hint', text: 'Line the grid up with the squares printed on the map.' }),
    el(
      'div',
      { class: 'inline gc-buttons' },
      el('button', { type: 'button', class: 'btn btn-sm', text: 'Align grid…', onclick: () => openTool() }),
      el(
        'button',
        {
          type: 'button',
          class: 'btn btn-sm',
          text: 'Auto-detect',
          onclick: () => {
            if (!activeMap()) return ui.toast('Open a scene with a map first.', { type: 'error' });
            openTool();
            runDetect({ fromTool: true });
          },
        }
      )
    )
  );

  // For tests / debugging in devtools.
  ctx.state.gridcal = { analyse, openTool, closeTool, runDetect };
}
