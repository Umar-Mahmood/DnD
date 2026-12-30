// Maps: draws the scene you are looking at and its grid; GM grid settings
// (per scene). Publishes ctx.state.map = { active, grid, preview? } and the
// bus event 'map:changed' for other modules (tokens use the grid for snapping).
// The scene manager (upload, preview, move players) is the scenes module.

import { GRID_TYPES, GRID_TYPE_LABELS, gridType, isHex, isGridless, traceHexGrid } from './hex-geometry.js';

export function init(ctx) {
  const { el, ui, socket, bus, board } = ctx;
  ui.stylesheet('/css/modules/maps.css');
  ctx.state.map = { active: null, grid: { type: 'square', enabled: true, size: 70, snap: true, color: '#000000', opacity: 0.35, offsetX: 0, offsetY: 0 } };
  let fittedFor = null; // map id we already auto-fitted the view to
  // GM-only panels replace these renderers below; players keep the no-ops.
  let renderGrid = () => {};

  // --------------------------------------------------------------- canvas
  // While a new image for the same scene loads (players: a refreshed fogged
  // view), keep drawing the previous one instead of flashing an empty board.
  let shown = null; // { id, url, img }
  function mapImage() {
    const active = ctx.state.map.active;
    const img = board.image(active?.url);
    if (img) {
      if (shown && shown.url !== active.url && !ctx.isGM()) board.forgetImage(shown.url); // free superseded views
      shown = { id: active.id, url: active.url, img };
      return img;
    }
    return shown && active && shown.id === active.id ? shown.img : null;
  }
  /** World size of the map: a downscaled fogged view (players, huge maps) is stretched to the real size. */
  function mapSize(img) {
    const a = ctx.state.map.active;
    return a?.w > 0 && a?.h > 0 ? { w: a.w, h: a.h } : { w: img.naturalWidth, h: img.naturalHeight };
  }

  // Both layers are cached in the board's 'scene' band (F-040): they only
  // redraw when the map, grid or view scale changes, never while panning.
  board.addLayer({
    id: 'map',
    z: 0,
    cache: 'scene',
    draw(g, b) {
      const img = mapImage();
      if (!img) return;
      const { w, h } = mapSize(img);
      // Drop shadow from a plain rect (cheap analytic blur) instead of blurring the whole image.
      g.save();
      g.shadowColor = 'rgba(0,0,0,0.6)';
      g.shadowBlur = 40;
      g.fillStyle = '#000';
      g.fillRect(0, 0, w, h);
      g.restore();
      // Visible part only, from a downscaled level / tiles on huge maps.
      if (b.drawImage) b.drawImage(g, img, 0, 0, w, h);
      else g.drawImage(img, 0, 0, w, h);
    },
  });

  board.addLayer({
    id: 'grid',
    z: 10,
    cache: 'scene',
    draw(g, b) {
      const { grid } = ctx.state.map;
      if (ctx.state.gridPreview) return; // the gridcal tool draws its proposal instead (F-026)
      if (!grid.enabled || isGridless(grid) || grid.size * b.view.scale < 6) return;
      const img = mapImage();
      const vis = b.visibleRect();
      let area = img ? { x: 0, y: 0, ...mapSize(img) } : vis;
      if (img) {
        // Cull to the visible part of the map.
        const x = Math.max(area.x, vis.x);
        const y = Math.max(area.y, vis.y);
        const x2 = Math.min(area.x + area.w, vis.x + vis.w);
        const y2 = Math.min(area.y + area.h, vis.y + vis.h);
        if (x2 <= x || y2 <= y) return;
        area = { x, y, w: x2 - x, h: y2 - y };
      }
      if (isHex(grid)) {
        // Hex grid (F-035): only the hexes touching the visible part of the map, clipped to it.
        g.save();
        g.beginPath();
        g.rect(area.x, area.y, area.w, area.h);
        g.clip();
        g.beginPath();
        traceHexGrid(g, grid, area);
        g.strokeStyle = img ? grid.color : '#d4a937';
        g.globalAlpha = img ? grid.opacity : 0.12;
        g.lineWidth = 1 / b.view.scale;
        g.lineJoin = 'round';
        g.stroke();
        g.restore();
        return;
      }
      const s = grid.size;
      const ox = ((grid.offsetX % s) + s) % s;
      const oy = ((grid.offsetY % s) + s) % s;
      const x0 = Math.floor((area.x - ox) / s) * s + ox;
      const y0 = Math.floor((area.y - oy) / s) * s + oy;
      g.beginPath();
      // First grid line inside the area (lines sit at offset + k * size).
      for (let x = x0 < area.x ? x0 + s : x0; x <= area.x + area.w; x += s) {
        g.moveTo(x, area.y);
        g.lineTo(x, area.y + area.h);
      }
      for (let y = y0 < area.y ? y0 + s : y0; y <= area.y + area.h; y += s) {
        g.moveTo(area.x, y);
        g.lineTo(area.x + area.w, y);
      }
      g.strokeStyle = img ? grid.color : '#d4a937';
      g.globalAlpha = img ? grid.opacity : 0.12;
      g.lineWidth = 1 / b.view.scale;
      g.stroke();
    },
  });

  // Empty-board message
  const empty = el(
    'div',
    { class: 'board-empty' },
    el(
      'div',
      {},
      el('h2', { text: 'No map on the table' }),
      el('p', { text: ctx.isGM() ? 'Create a scene from the Scenes tab to begin. Tokens can be placed anywhere meanwhile.' : 'Waiting for the Game Master to reveal the map…' })
    )
  );
  board.canvas.parentElement.append(empty);

  function updateBounds() {
    const img = mapImage();
    board.bounds = img ? { x: 0, y: 0, ...mapSize(img) } : null;
    const active = ctx.state.map.active;
    if (img && active && fittedFor !== active.id) {
      fittedFor = active.id;
      board.fitContent();
    }
    board.requestRender();
  }
  bus.on('board:image', (url) => {
    if (url === ctx.state.map.active?.url) updateBounds();
  });

  // ---------------------------------------------------------------- state
  socket.on('map:state', (state) => {
    const changed = state.active?.id !== ctx.state.map.active?.id || state.active?.w !== ctx.state.map.active?.w || state.active?.h !== ctx.state.map.active?.h;
    ctx.state.map = state;
    empty.hidden = !!state.active;
    if (changed) updateBounds();
    board.requestRender();
    renderInfo();
    renderGrid();
    bus.emit('map:changed', state);
  });

  // ------------------------------------------------------------------- UI
  ui.tab('map', { label: 'Map', order: 30, icon: '⌖' });

  const info = ui.section('map', { id: 'current', order: 10, title: 'Current scene' });
  const infoName = el('div', { class: 'map-current-name' });
  const infoPreview = el('div', { class: 'map-preview-note', hidden: true, text: 'Preview: the players cannot see this scene. Grid changes apply to it.' });
  info.append(infoName, infoPreview, el('button', { class: 'btn btn-sm', type: 'button', text: 'Fit to screen', onclick: () => board.fitContent() }));
  function renderInfo() {
    const { active, grid } = ctx.state.map;
    infoName.textContent = active ? active.name : 'No map';
    infoPreview.hidden = !ctx.state.map.preview;
    const type = gridType(grid);
    infoName.title = type === 'none' ? `Gridless, ${grid.size}px per square` : grid.enabled ? `${GRID_TYPE_LABELS[type]} grid ${grid.size}px${grid.snap ? ', snapping' : ''}` : 'Grid off';
  }

  if (!ctx.isGM()) {
    renderInfo();
    return;
  }

  // Scene list, upload, preview and "move players" live in the Scenes tab (scenes.js).
  const request = async (event, data) => {
    try {
      await socket.request(event, data);
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    }
  };

  // --- grid (GM)
  const gridBody = ui.section('map', { id: 'grid', order: 40, title: 'Grid' });
  const typeSel = el('select', { 'aria-label': 'Grid type' }, ...GRID_TYPES.map((t) => el('option', { value: t, text: GRID_TYPE_LABELS[t] })));
  const sizeHint = el('small', { class: 'hint' });
  const enabled = el('input', { type: 'checkbox' });
  const snap = el('input', { type: 'checkbox' });
  const sizeRange = el('input', { type: 'range', min: 10, max: 400, step: 1 });
  const sizeNum = el('input', { type: 'number', min: 10, max: 400, step: 0.01, class: 'grid-num' });
  const opacity = el('input', { type: 'range', min: 0, max: 1, step: 0.05 });
  const color = el('input', { type: 'color' });
  const offX = el('input', { type: 'number', min: -400, max: 400, step: 0.01, class: 'grid-num' });
  const offY = el('input', { type: 'number', min: -400, max: 400, step: 0.01, class: 'grid-num' });
  const r2 = (v) => Math.round(v * 100) / 100; // sizes/offsets keep 2 decimals (F-026 calibration)

  // Debounced so dragging a slider does not flood the server.
  let pending = {};
  let timer = null;
  function sendGrid(patch) {
    Object.assign(pending, patch);
    // Optimistic local preview
    ctx.state.map = { ...ctx.state.map, grid: { ...ctx.state.map.grid, ...patch } };
    board.requestRender();
    clearTimeout(timer);
    timer = setTimeout(() => {
      const data = pending;
      pending = {};
      request('map:grid', data);
    }, 120);
  }

  typeSel.addEventListener('change', () => {
    sendGrid({ type: typeSel.value });
    renderTypeHint();
  });
  enabled.addEventListener('change', () => sendGrid({ enabled: enabled.checked }));
  snap.addEventListener('change', () => sendGrid({ snap: snap.checked }));
  sizeRange.addEventListener('input', () => {
    sizeNum.value = sizeRange.value;
    sendGrid({ size: Number(sizeRange.value) });
  });
  sizeNum.addEventListener('change', () => {
    const v = Math.min(400, Math.max(10, r2(Number(sizeNum.value) || 70)));
    sizeNum.value = v;
    sizeRange.value = v;
    sendGrid({ size: v });
  });
  opacity.addEventListener('input', () => sendGrid({ opacity: Number(opacity.value) }));
  color.addEventListener('input', () => sendGrid({ color: color.value }));
  offX.addEventListener('change', () => sendGrid({ offsetX: r2(Number(offX.value) || 0) }));
  offY.addEventListener('change', () => sendGrid({ offsetY: r2(Number(offY.value) || 0) }));

  const SIZE_HINTS = {
    square: 'Match one square of your map image.',
    'hex-pointy': 'Distance between neighbouring hex centres (one hex = 5 ft).',
    'hex-flat': 'Distance between neighbouring hex centres (one hex = 5 ft).',
    none: 'No grid: this many pixels count as one square (5 ft) for the ruler and templates.',
  };
  function renderTypeHint() {
    const t = typeSel.value;
    sizeHint.textContent = SIZE_HINTS[t] ?? SIZE_HINTS.square;
    // Gridless scenes have nothing to show or snap to.
    enabled.disabled = snap.disabled = t === 'none';
  }

  gridBody.append(
    ui.field('Grid type', typeSel, 'Square, hexes (rows or columns) or gridless (free movement).'),
    el('div', {}, el('label', { class: 'check' }, enabled, 'Show grid'), el('label', { class: 'check' }, snap, 'Snap tokens')),
    el('label', { class: 'field' }, el('span', { class: 'field-label', text: 'Cell size (px)' }), el('div', { class: 'inline grid-size' }, sizeRange, sizeNum), sizeHint),
    el('div', { class: 'inline' }, ui.field('Line opacity', opacity), ui.field('Color', color)),
    el('div', { class: 'inline' }, ui.field('Offset X', offX), ui.field('Offset Y', offY))
  );

  renderGrid = () => {
    if (Object.keys(pending).length) return; // don't fight the user's in-flight edits
    const gr = ctx.state.map.grid;
    typeSel.value = gridType(gr);
    renderTypeHint();
    enabled.checked = gr.enabled;
    snap.checked = gr.snap;
    sizeRange.value = gr.size;
    sizeNum.value = gr.size;
    opacity.value = gr.opacity;
    color.value = gr.color;
    offX.value = gr.offsetX;
    offY.value = gr.offsetY;
  };

  renderInfo();
  renderGrid();
}
