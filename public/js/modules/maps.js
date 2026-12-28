// Maps: draws the active map and the grid; GM tools to upload/activate maps
// and configure the grid. Publishes ctx.state.map = { active, grid } and the
// bus event 'map:changed' for other modules (tokens use the grid for snapping).

const ACCEPT = 'image/png,image/jpeg,image/webp';
const MAX_BYTES = 20 * 1024 * 1024;

export function init(ctx) {
  const { el, ui, socket, bus, board, api } = ctx;
  ui.stylesheet('/css/modules/maps.css');
  ctx.state.map = { active: null, grid: { enabled: true, size: 70, snap: true, color: '#000000', opacity: 0.35, offsetX: 0, offsetY: 0 } };
  let library = { maps: [], activeId: null };
  let fittedFor = null; // map id we already auto-fitted the view to
  // GM-only panels replace these renderers below; players keep the no-ops.
  let renderGrid = () => {};
  let renderLibrary = () => {};

  // --------------------------------------------------------------- canvas
  const mapImage = () => board.image(ctx.state.map.active?.url);

  board.addLayer({
    id: 'map',
    z: 0,
    draw(g) {
      const img = mapImage();
      if (!img) return;
      g.shadowColor = 'rgba(0,0,0,0.6)';
      g.shadowBlur = 40;
      g.drawImage(img, 0, 0);
    },
  });

  board.addLayer({
    id: 'grid',
    z: 10,
    draw(g, b) {
      const { grid } = ctx.state.map;
      if (!grid.enabled || grid.size * b.view.scale < 6) return;
      const img = mapImage();
      const area = img ? { x: 0, y: 0, w: img.naturalWidth, h: img.naturalHeight } : b.visibleRect();
      const s = grid.size;
      const ox = ((grid.offsetX % s) + s) % s;
      const oy = ((grid.offsetY % s) + s) % s;
      const x0 = Math.floor((area.x - ox) / s) * s + ox;
      const y0 = Math.floor((area.y - oy) / s) * s + oy;
      g.beginPath();
      for (let x = Math.max(x0, area.x); x <= area.x + area.w; x += s) {
        g.moveTo(x, area.y);
        g.lineTo(x, area.y + area.h);
      }
      for (let y = Math.max(y0, area.y); y <= area.y + area.h; y += s) {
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
      el('p', { text: ctx.isGM() ? 'Upload a battle map from the Map tab to begin. Tokens can be placed anywhere meanwhile.' : 'Waiting for the Game Master to reveal the map…' })
    )
  );
  board.canvas.parentElement.append(empty);

  function updateBounds() {
    const img = mapImage();
    board.bounds = img ? { x: 0, y: 0, w: img.naturalWidth, h: img.naturalHeight } : null;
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
    const changed = state.active?.id !== ctx.state.map.active?.id;
    ctx.state.map = state;
    empty.hidden = !!state.active;
    if (changed) updateBounds();
    board.requestRender();
    renderInfo();
    renderGrid();
    bus.emit('map:changed', state);
  });
  socket.on('map:library', (lib) => {
    library = lib;
    renderLibrary();
  });

  // ------------------------------------------------------------------- UI
  ui.tab('map', { label: 'Map', order: 30, icon: '⌖' });

  const info = ui.section('map', { id: 'current', order: 10, title: 'Current map' });
  const infoName = el('div', { class: 'map-current-name' });
  info.append(infoName, el('button', { class: 'btn btn-sm', type: 'button', text: 'Fit to screen', onclick: () => board.fitContent() }));
  function renderInfo() {
    const { active, grid } = ctx.state.map;
    infoName.textContent = active ? active.name : 'No map';
    infoName.title = grid.enabled ? `Grid ${grid.size}px${grid.snap ? ', snapping' : ''}` : 'Grid off';
  }

  if (!ctx.isGM()) {
    renderInfo();
    return;
  }

  // --- upload (GM)
  const upload = ui.section('map', { id: 'upload', order: 20, title: 'Upload map' });
  const fileInput = el('input', { type: 'file', accept: ACCEPT, required: true });
  const nameInput = el('input', { maxlength: 60, placeholder: 'Map name (optional)' });
  const uploadBtn = el('button', { class: 'btn btn-primary btn-sm', type: 'submit', text: 'Upload & show' });
  upload.append(
    el(
      'form',
      {
        class: 'map-upload',
        onsubmit: async (ev) => {
          ev.preventDefault();
          const file = fileInput.files?.[0];
          if (!file) return ui.toast('Choose an image first', { type: 'error' });
          if (file.size > MAX_BYTES) return ui.toast('Map image is too large (max 20 MB)', { type: 'error' });
          const form = new FormData();
          form.append('name', nameInput.value.trim());
          form.append('activate', 'true');
          form.append('file', file);
          uploadBtn.disabled = true;
          uploadBtn.textContent = 'Uploading…';
          try {
            await api.post(`/api/rooms/${ctx.room.code}/maps`, { form });
            fileInput.value = '';
            nameInput.value = '';
            ui.toast('Map uploaded', { type: 'success' });
          } catch (err) {
            ui.toast(err.message, { type: 'error' });
          } finally {
            uploadBtn.disabled = false;
            uploadBtn.textContent = 'Upload & show';
          }
        },
      },
      ui.field('Image (PNG, JPEG, WebP · max 20 MB)', fileInput),
      ui.field('Name', nameInput),
      uploadBtn
    )
  );

  // --- library (GM)
  const libBody = ui.section('map', { id: 'library', order: 30, title: 'Map library' });
  const libList = el('ul', { class: 'list map-library' });
  libBody.append(libList);

  const request = async (event, data) => {
    try {
      await socket.request(event, data);
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    }
  };

  renderLibrary = () => {
    ui.clear(libList);
    if (!library.maps.length) {
      libList.append(el('li', { class: 'empty-note', text: 'No maps uploaded yet.' }));
      return;
    }
    for (const m of [...library.maps].reverse()) {
      const active = m.id === library.activeId;
      libList.append(
        el(
          'li',
          { class: `row map-item${active ? ' active' : ''}` },
          el('img', { class: 'map-thumb', src: m.url, alt: '', loading: 'lazy' }),
          el('span', { class: 'row-main', text: m.name, title: m.name }),
          el(
            'span',
            { class: 'row-actions' },
            active
              ? el('button', { class: 'btn btn-sm', type: 'button', text: 'Hide', title: 'Clear the table', onclick: () => request('map:activate', { id: null }) })
              : el('button', { class: 'btn btn-secondary btn-sm', type: 'button', text: 'Show', onclick: () => request('map:activate', { id: m.id }) }),
            el('button', {
              class: 'btn btn-ghost btn-sm btn-icon',
              type: 'button',
              title: 'Rename',
              'aria-label': `Rename ${m.name}`,
              text: '✎',
              onclick: () => {
                const name = prompt('Rename map', m.name);
                if (name && name.trim()) request('map:rename', { id: m.id, name: name.trim() });
              },
            }),
            el('button', {
              class: 'btn btn-danger btn-sm btn-icon',
              type: 'button',
              title: 'Delete',
              'aria-label': `Delete ${m.name}`,
              text: '✕',
              onclick: () => {
                if (confirm(`Delete "${m.name}" and all tokens on it?`)) request('map:remove', { id: m.id });
              },
            })
          )
        )
      );
    }
  };

  // --- grid (GM)
  const gridBody = ui.section('map', { id: 'grid', order: 40, title: 'Grid' });
  const enabled = el('input', { type: 'checkbox' });
  const snap = el('input', { type: 'checkbox' });
  const sizeRange = el('input', { type: 'range', min: 10, max: 400, step: 1 });
  const sizeNum = el('input', { type: 'number', min: 10, max: 400, step: 1, class: 'grid-num' });
  const opacity = el('input', { type: 'range', min: 0, max: 1, step: 0.05 });
  const color = el('input', { type: 'color' });
  const offX = el('input', { type: 'number', min: -400, max: 400, step: 1, class: 'grid-num' });
  const offY = el('input', { type: 'number', min: -400, max: 400, step: 1, class: 'grid-num' });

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

  enabled.addEventListener('change', () => sendGrid({ enabled: enabled.checked }));
  snap.addEventListener('change', () => sendGrid({ snap: snap.checked }));
  sizeRange.addEventListener('input', () => {
    sizeNum.value = sizeRange.value;
    sendGrid({ size: Number(sizeRange.value) });
  });
  sizeNum.addEventListener('change', () => {
    const v = Math.min(400, Math.max(10, Math.round(Number(sizeNum.value) || 70)));
    sizeNum.value = v;
    sizeRange.value = v;
    sendGrid({ size: v });
  });
  opacity.addEventListener('input', () => sendGrid({ opacity: Number(opacity.value) }));
  color.addEventListener('input', () => sendGrid({ color: color.value }));
  offX.addEventListener('change', () => sendGrid({ offsetX: Math.round(Number(offX.value) || 0) }));
  offY.addEventListener('change', () => sendGrid({ offsetY: Math.round(Number(offY.value) || 0) }));

  gridBody.append(
    el('div', {}, el('label', { class: 'check' }, enabled, 'Show grid'), el('label', { class: 'check' }, snap, 'Snap tokens')),
    ui.field('Cell size (px)', el('div', { class: 'inline grid-size' }, sizeRange, sizeNum), 'Match one square of your map image.'),
    el('div', { class: 'inline' }, ui.field('Line opacity', opacity), ui.field('Color', color)),
    el('div', { class: 'inline' }, ui.field('Offset X', offX), ui.field('Offset Y', offY))
  );

  renderGrid = () => {
    if (Object.keys(pending).length) return; // don't fight the user's in-flight edits
    const gr = ctx.state.map.grid;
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
  renderLibrary();
}
