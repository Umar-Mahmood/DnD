// Fog of war (manual reveal).
//
// Everyone: draws the fog of the active map above the grid and below tokens.
// Players see it opaque; the GM sees it at 50% (or opaque in "Preview as
// player"). Fog is an ordered list of reveal/hide operations (see
// server/modules/fog/geometry.js) painted onto a cached mask canvas.
//
// GM: Fog tab with rectangle, polygon and brush tools in Reveal or Hide mode,
// Undo, Reveal all, Reset, a per-map on/off switch and the default for new maps.
// A GM client also renders the "player view" (the map image with fogged areas
// painted solid) and uploads it, so players never download hidden pixels.

const FOG_RGB = [12, 10, 14];
const FOG_SOLID = `rgb(${FOG_RGB.join(',')})`;
const GM_ALPHA = 0.5;
const MASK_MAX = 4096; // max mask canvas side; the mask is scaled to the map
const VIEW_MAX = 4096; // max long side of the uploaded player view (QA O2)
const TOOLS = [
  { id: 'none', label: 'Pan', icon: '✋', hint: 'Fog tools are off. Drag to pan the map as usual.' },
  { id: 'rect', label: 'Rectangle', icon: '▭', hint: 'Drag a rectangle.' },
  { id: 'poly', label: 'Polygon', icon: '⬠', hint: 'Click to add corners. Click the first corner, double-click or press Enter to finish. Backspace removes a corner, Esc cancels.' },
  { id: 'brush', label: 'Brush', icon: '●', hint: 'Drag to paint.' },
];

export function init(ctx) {
  const { el, ui, socket, bus, board, api } = ctx;
  const isGM = ctx.isGM();
  ui.stylesheet('/css/modules/fog.css');

  /** Fog of the active map: { mapId, enabled, ops, rev, w, h, (GM) viewRev, viewValid, defaultEnabled } */
  let fog = null;
  let pendingFor = null; // map id we are waiting on (players treat it as fully fogged)
  const pendingOps = []; // GM ops sent but not yet confirmed (drawn immediately)
  let previewAsPlayer = false; // GM: draw the fog opaque
  const activeMapId = () => ctx.state.map?.active?.id ?? null;
  // GM-only behaviour, replaced in the GM section below; players keep the no-ops.
  let renderPanel = () => {};
  let scheduleView = () => {};
  let reportDims = () => {};
  let cancelDraft = () => {};

  // ------------------------------------------------------------- painting
  function shapePath(g, op) {
    g.beginPath();
    if (op.t === 'rect') g.rect(op.x, op.y, op.w, op.h);
    else if (op.t === 'poly') {
      g.moveTo(op.pts[0], op.pts[1]);
      for (let i = 2; i < op.pts.length; i += 2) g.lineTo(op.pts[i], op.pts[i + 1]);
      g.closePath();
    }
  }

  /** Paint ops over `rect` (world units) onto g, whose transform maps world -> canvas. Fogged = opaque. */
  function paintOps(g, ops, rect) {
    g.globalCompositeOperation = 'source-over';
    g.fillStyle = FOG_SOLID;
    g.strokeStyle = FOG_SOLID;
    g.fillRect(rect.x, rect.y, rect.w, rect.h);
    for (const op of ops) {
      g.globalCompositeOperation = op.m === 'r' ? 'destination-out' : 'source-over';
      if (op.t === 'all') g.fillRect(rect.x - 1, rect.y - 1, rect.w + 2, rect.h + 2);
      else if (op.t === 'brush') {
        g.lineCap = 'round';
        g.lineJoin = 'round';
        g.lineWidth = op.r * 2;
        if (op.pts.length === 2) {
          g.beginPath();
          g.arc(op.pts[0], op.pts[1], op.r, 0, Math.PI * 2);
          g.fill();
        } else {
          g.beginPath();
          g.moveTo(op.pts[0], op.pts[1]);
          for (let i = 2; i < op.pts.length; i += 2) g.lineTo(op.pts[i], op.pts[i + 1]);
          g.stroke();
        }
      } else {
        shapePath(g, op);
        g.fill();
      }
    }
    g.globalCompositeOperation = 'source-over';
  }

  // A soft, smoky texture so the fog does not look like a flat black box.
  const texture = (() => {
    const c = document.createElement('canvas');
    c.width = c.height = 256;
    const t = c.getContext('2d');
    t.fillStyle = FOG_SOLID;
    t.fillRect(0, 0, 256, 256);
    let seed = 7;
    const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    for (let i = 0; i < 70; i++) {
      const x = rand() * 256;
      const y = rand() * 256;
      const r = 20 + rand() * 60;
      const light = rand() < 0.5;
      for (const [dx, dy] of [[0, 0], [256, 0], [-256, 0], [0, 256], [0, -256]]) {
        const grad = t.createRadialGradient(x + dx, y + dy, 0, x + dx, y + dy, r);
        grad.addColorStop(0, light ? 'rgba(70,58,82,0.10)' : 'rgba(0,0,0,0.18)');
        grad.addColorStop(1, 'rgba(0,0,0,0)');
        t.fillStyle = grad;
        t.fillRect(x + dx - r, y + dy - r, r * 2, r * 2);
      }
    }
    return c;
  })();

  // Cached mask of the whole map, rebuilt only when the fog or the map size changes.
  const mask = { canvas: document.createElement('canvas'), key: '', rect: null, levels: null };

  function maskRect() {
    if (board.bounds) return board.bounds;
    if (fog?.w && fog?.h) return { x: 0, y: 0, w: fog.w, h: fog.h };
    return null;
  }

  function currentOps() {
    return pendingOps.length ? [...fog.ops, ...pendingOps] : fog.ops;
  }

  function buildMask(rect) {
    const key = `${fog.mapId}|${fog.rev}|${pendingOps.length}|${rect.x},${rect.y},${rect.w},${rect.h}`;
    if (mask.key === key) return mask.canvas;
    const k = Math.min(1, MASK_MAX / Math.max(rect.w, rect.h));
    const w = Math.max(1, Math.round(rect.w * k));
    const h = Math.max(1, Math.round(rect.h * k));
    const raw = document.createElement('canvas');
    raw.width = w;
    raw.height = h;
    const rg = raw.getContext('2d');
    rg.setTransform(k, 0, 0, k, -rect.x * k, -rect.y * k);
    paintOps(rg, currentOps(), rect);
    // Texture only where there is fog.
    rg.setTransform(1, 0, 0, 1, 0, 0);
    rg.globalCompositeOperation = 'source-atop';
    rg.fillStyle = rg.createPattern(texture, 'repeat');
    rg.fillRect(0, 0, w, h);
    rg.globalCompositeOperation = 'source-over';

    // Feather the edges slightly (cosmetic; the player image itself has hard edges).
    const c = mask.canvas;
    c.width = w;
    c.height = h;
    const g = c.getContext('2d');
    g.clearRect(0, 0, w, h);
    const grid = ctx.state.map?.grid?.size ?? 70;
    g.filter = `blur(${Math.max(1, Math.round(grid * k * 0.06))}px)`;
    g.drawImage(raw, 0, 0);
    g.filter = 'none';
    mask.key = key;
    mask.rect = rect;
    // Halved copies (F-040): a zoomed-out view samples a small one instead of
    // the full 4k mask on every redraw.
    mask.levels = [c];
    for (let src = c; Math.max(src.width, src.height) > 512; ) {
      const lv = document.createElement('canvas');
      lv.width = Math.max(1, Math.round(src.width / 2));
      lv.height = Math.max(1, Math.round(src.height / 2));
      const lg = lv.getContext('2d');
      lg.imageSmoothingQuality = 'medium';
      lg.drawImage(src, 0, 0, lv.width, lv.height);
      mask.levels.push(lv);
      src = lv;
    }
    return c;
  }

  const showOpaque = () => !isGM || previewAsPlayer;

  board.addLayer({
    id: 'fog',
    z: 15, // above the grid, below tokens (player tokens stay visible over fog)
    cache: 'scene', // F-040: drawn into the board's cached 'scene' band
    draw(g, b) {
      const mapId = activeMapId();
      if (!mapId) return;
      const waiting = !fog || fog.mapId !== mapId;
      if (waiting) {
        // Players: treat an unknown fog state as fully fogged.
        if (!isGM && pendingFor === mapId) {
          const v = b.visibleRect();
          g.fillStyle = FOG_SOLID;
          g.fillRect(v.x, v.y, v.w, v.h);
        }
        return;
      }
      if (!fog.enabled) return;
      const rect = maskRect();
      if (!rect) {
        if (!isGM) {
          const v = b.visibleRect();
          g.fillStyle = FOG_SOLID;
          g.fillRect(v.x, v.y, v.w, v.h);
        }
        return;
      }
      const c = buildMask(rect);
      g.globalAlpha = showOpaque() ? 1 : GM_ALPHA;
      g.imageSmoothingEnabled = true;
      if (b.drawImage && mask.levels?.[0] === c) b.drawImage(g, mask.levels, rect.x, rect.y, rect.w, rect.h);
      else g.drawImage(c, rect.x, rect.y, rect.w, rect.h);
      g.globalAlpha = 1;
      if (isGM && !previewAsPlayer) {
        // A faint gold outline so the GM can tell the fog edge from dark map art.
        g.strokeStyle = 'rgba(212,169,55,0.35)';
        g.lineWidth = 1 / b.view.scale;
        g.strokeRect(rect.x, rect.y, rect.w, rect.h);
      }
    },
  });

  // ------------------------------------------------------------- syncing
  function setFog(state) {
    if (!state || state.mapId !== activeMapId()) return;
    fog = { ops: [], ...state };
    if (pendingFor === state.mapId) pendingFor = null;
    pendingOps.length = 0;
    mask.key = '';
    board.requestRender();
    renderPanel();
    reportDims();
    scheduleView();
  }

  async function fetchFog() {
    const mapId = activeMapId();
    pendingFor = mapId;
    if (!mapId) {
      fog = null;
      board.requestRender();
      renderPanel();
      return;
    }
    try {
      const res = await socket.request('fog:get');
      setFog(res.fog);
    } catch (err) {
      console.warn('[fog] could not load fog', err);
    }
  }

  socket.on('fog:state', setFog);
  socket.on('fog:op', ({ mapId, op, rev }) => {
    if (!fog || mapId !== fog.mapId) return;
    if (rev !== fog.rev + 1) return void fetchFog(); // missed something: resync
    fog.ops.push(op);
    fog.rev = rev;
    board.requestRender();
    renderPanel();
  });
  socket.on('fog:meta', (m) => {
    if (!isGM || !fog || m.mapId !== fog.mapId) return;
    Object.assign(fog, m);
    renderPanel();
    scheduleView();
  });

  bus.on('map:changed', (state) => {
    const id = state.active?.id ?? null;
    if (id !== (fog?.mapId ?? null) && id !== pendingFor) {
      cancelDraft();
      fetchFog();
    }
    mask.key = '';
    board.requestRender();
  });
  bus.on('board:image', () => {
    mask.key = '';
    reportDims();
    scheduleView();
    board.requestRender();
  });

  // =================================================================== GM
  if (!isGM) return;

  // ------------------------------------------------- player view (GM only)
  // The player view is the map with every fogged area painted solid. It is
  // what players download instead of the real map while fog is on.
  let viewTimer = 0;
  let viewBusy = false;
  let lastEditAt = 0;
  let viewError = '';

  function mapImage() {
    return board.image(ctx.state.map?.active?.url);
  }

  reportDims = () => {
    const img = mapImage();
    if (!img || !fog || fog.mapId !== activeMapId()) return;
    if (fog.w === img.naturalWidth && fog.h === img.naturalHeight) return;
    socket.request('fog:dims', { mapId: fog.mapId, w: img.naturalWidth, h: img.naturalHeight }).catch(() => {});
  };

  function viewStale() {
    return !!fog && fog.enabled && fog.mapId === activeMapId() && !(fog.viewValid && fog.viewRev === fog.rev);
  }

  scheduleView = () => {
    if (!viewStale()) return;
    clearTimeout(viewTimer);
    // The GM tab that made the edit renders right away; other GM tabs wait and
    // usually find it already done (the server ignores duplicate revisions).
    const mine = performance.now() - lastEditAt < 5000;
    viewTimer = setTimeout(renderView, mine ? 600 : 2500 + Math.random() * 1500);
  };

  function toBlob(canvas, type, quality) {
    return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
  }

  async function renderView() {
    if (!viewStale()) return;
    if (viewBusy) return scheduleView();
    const img = mapImage();
    if (!img) return; // retried on board:image
    const { mapId, rev } = fog;
    const ops = fog.ops.slice();
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    // Huge maps are sent downscaled (players' clients stretch it back to the
    // map's size): far less to encode, upload, download and decode per change.
    const k = Math.min(1, VIEW_MAX / Math.max(w, h));
    const sw = Math.max(1, Math.round(w * k));
    const sh = Math.max(1, Math.round(h * k));
    let limited = false;
    viewBusy = true;
    renderPanel();
    const out = document.createElement('canvas');
    const m = document.createElement('canvas');
    try {
      out.width = m.width = sw;
      out.height = m.height = sh;
      const og = out.getContext('2d');
      og.imageSmoothingQuality = 'high';
      og.drawImage(img, 0, 0, sw, sh);
      const mg = m.getContext('2d');
      mg.setTransform(sw / w, 0, 0, sh / h, 0, 0);
      paintOps(mg, ops, { x: 0, y: 0, w, h });
      og.drawImage(m, 0, 0);
      let blob = await toBlob(out, 'image/webp', 0.9);
      if (!blob || !/webp|jpeg|png/.test(blob.type)) blob = await toBlob(out, 'image/jpeg', 0.9);
      if (!blob) throw new Error('This map is too large to render a fogged copy in this browser');
      const form = new FormData();
      form.append('mapId', mapId);
      form.append('rev', String(rev));
      form.append('w', String(w)); // the map's real size: what the view is drawn at
      form.append('h', String(h));
      form.append('file', blob, 'fog-view');
      await api.post(`/api/rooms/${ctx.room.code}/fog/view`, { form });
      viewError = '';
    } catch (err) {
      if (err.status === 429) {
        // Rate limited: quietly try again once the window allows (latest fog only).
        limited = true;
        clearTimeout(viewTimer);
        viewTimer = setTimeout(renderView, Math.max(1, err.retryAfter || 5) * 1000);
      } else {
        if (viewError !== err.message) ui.toast(`Fog: player view failed. ${err.message}`, { type: 'error' });
        viewError = err.message;
      }
    } finally {
      out.width = out.height = m.width = m.height = 0; // free memory early
      viewBusy = false;
      renderPanel();
      if (!limited && !viewError && viewStale() && fog.rev !== rev) scheduleView();
    }
  }

  // ------------------------------------------------------------- tools
  let tool = 'none';
  let mode = 'r'; // 'r' reveal, 'h' hide
  let brushCells = 2;
  let draft = null; // { t, m, ... } shape being drawn
  let hover = null; // last pointer position (world)
  let shiftDown = false;

  const effectiveMode = () => (shiftDown ? (mode === 'r' ? 'h' : 'r') : mode);
  const brushRadius = () => Math.max(2, (brushCells * (ctx.state.map?.grid?.size ?? 70)) / 2);
  const canEdit = () => !!fog && fog.enabled && fog.mapId === activeMapId();

  async function commit(op) {
    if (!canEdit()) return;
    lastEditAt = performance.now();
    pendingOps.push(op);
    mask.key = '';
    board.requestRender();
    try {
      await socket.request('fog:op', { mapId: fog.mapId, op });
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    } finally {
      const i = pendingOps.indexOf(op);
      if (i >= 0) pendingOps.splice(i, 1);
      mask.key = '';
      board.requestRender();
    }
  }

  cancelDraft = () => {
    draft = null;
    board.requestRender();
  };

  function finishPolygon() {
    if (draft?.t !== 'poly') return;
    const pts = draft.pts;
    draft = null;
    if (pts.length >= 6) commit({ t: 'poly', m: effectiveMode(), pts });
    else ui.toast('A polygon needs at least 3 corners', { type: 'error' });
    board.requestRender();
  }

  function setTool(id) {
    tool = id;
    cancelDraft();
    board.setCursor(tool === 'none' ? '' : 'crosshair');
    renderPanel();
  }

  board.canvas.addEventListener('pointermove', (ev) => {
    if (tool === 'none') return;
    const r = board.canvas.getBoundingClientRect();
    hover = board.toWorld(ev.clientX - r.left, ev.clientY - r.top);
    shiftDown = ev.shiftKey;
    if (tool === 'brush' || draft?.t === 'poly') board.requestRender('fog-tools');
  });
  board.canvas.addEventListener('pointerleave', () => {
    hover = null;
    if (tool !== 'none') board.requestRender('fog-tools');
  });
  board.canvas.addEventListener('dblclick', () => {
    if (tool === 'poly') finishPolygon();
  });

  board.addLayer({
    id: 'fog-tools',
    z: 90, // above tokens so the fog tools win clicks while active
    pointerDown(e) {
      if (tool === 'none' || e.event.altKey) return null; // Alt is the ping/laser modifier
      if (!canEdit()) {
        ui.toast(fog && !fog.enabled ? 'Fog is off for this map. Pick “Manual fog” in Map › Fog & Vision.' : 'Show a map first', { type: 'error' });
        return {};
      }
      shiftDown = e.event.shiftKey;
      const m = effectiveMode();
      if (tool === 'rect') {
        draft = { t: 'rect', m, x0: e.x, y0: e.y, x1: e.x, y1: e.y };
        return {
          move: (p) => {
            draft.x1 = p.x;
            draft.y1 = p.y;
            board.requestRender('fog-tools');
          },
          end: () => {
            const d = draft;
            draft = null;
            const w = Math.abs(d.x1 - d.x0);
            const h = Math.abs(d.y1 - d.y0);
            if (w * board.view.scale > 3 && h * board.view.scale > 3) {
              commit({ t: 'rect', m: d.m, x: Math.min(d.x0, d.x1), y: Math.min(d.y0, d.y1), w, h });
            }
            board.requestRender();
          },
        };
      }
      if (tool === 'brush') {
        const r = brushRadius();
        draft = { t: 'brush', m, r, pts: [e.x, e.y] };
        board.requestRender('fog-tools');
        return {
          move: (p) => {
            hover = { x: p.x, y: p.y };
            const n = draft.pts.length;
            if (Math.hypot(p.x - draft.pts[n - 2], p.y - draft.pts[n - 1]) < r * 0.3) return;
            if (n >= 1500 * 2) {
              // Very long stroke: send what we have and keep painting as a new stroke.
              const pts = draft.pts;
              commit({ t: 'brush', m: draft.m, r, pts });
              draft = { ...draft, pts: pts.slice(-2) };
            }
            draft.pts.push(p.x, p.y);
            board.requestRender('fog-tools');
          },
          end: () => {
            const d = draft;
            draft = null;
            if (d) commit({ t: 'brush', m: d.m, r: d.r, pts: d.pts });
            board.requestRender('fog-tools');
          },
          cancel: () => {
            // Touch: a second finger turned the stroke into a pinch; paint nothing.
            draft = null;
            board.requestRender();
          },
        };
      }
      if (tool === 'poly') {
        if (draft?.t !== 'poly') draft = { t: 'poly', pts: [] };
        const pts = draft.pts;
        const nearFirst = pts.length >= 6 && Math.hypot(e.x - pts[0], e.y - pts[1]) * board.view.scale < 12;
        if (nearFirst) finishPolygon();
        else if (pts.length < 600) {
          pts.push(e.x, e.y);
          board.requestRender('fog-tools');
        }
        return {};
      }
      return null;
    },
    draw(g, b) {
      if (tool === 'none') return;
      const m = draft?.m ?? effectiveMode();
      const reveal = (draft?.t === 'poly' ? effectiveMode() : m) === 'r';
      const stroke = reveal ? 'rgba(243,215,122,0.95)' : 'rgba(208,67,74,0.95)';
      const fill = reveal ? 'rgba(243,215,122,0.16)' : 'rgba(163,36,43,0.28)';
      const px = 1 / b.view.scale;
      g.lineWidth = 2 * px;
      g.strokeStyle = stroke;
      g.fillStyle = fill;
      g.setLineDash([6 * px, 4 * px]);
      if (draft?.t === 'rect') {
        const x = Math.min(draft.x0, draft.x1);
        const y = Math.min(draft.y0, draft.y1);
        g.fillRect(x, y, Math.abs(draft.x1 - draft.x0), Math.abs(draft.y1 - draft.y0));
        g.strokeRect(x, y, Math.abs(draft.x1 - draft.x0), Math.abs(draft.y1 - draft.y0));
      } else if (draft?.t === 'poly' && draft.pts.length) {
        const p = draft.pts;
        g.beginPath();
        g.moveTo(p[0], p[1]);
        for (let i = 2; i < p.length; i += 2) g.lineTo(p[i], p[i + 1]);
        if (hover) g.lineTo(hover.x, hover.y);
        if (p.length >= 4) g.fill();
        g.stroke();
        g.setLineDash([]);
        for (let i = 0; i < p.length; i += 2) {
          g.beginPath();
          g.arc(p[i], p[i + 1], (i === 0 ? 6 : 4) * px, 0, Math.PI * 2);
          g.fillStyle = i === 0 ? stroke : 'rgba(20,14,8,0.9)';
          g.fill();
          g.stroke();
        }
      } else if (draft?.t === 'brush') {
        g.setLineDash([]);
        g.lineCap = 'round';
        g.lineJoin = 'round';
        g.lineWidth = draft.r * 2;
        g.strokeStyle = fill;
        g.beginPath();
        g.moveTo(draft.pts[0], draft.pts[1]);
        for (let i = 2; i < draft.pts.length; i += 2) g.lineTo(draft.pts[i], draft.pts[i + 1]);
        if (draft.pts.length === 2) g.lineTo(draft.pts[0] + 0.01, draft.pts[1]);
        g.stroke();
      }
      if (tool === 'brush' && hover) {
        g.setLineDash([]);
        g.lineWidth = 1.5 * px;
        g.strokeStyle = stroke;
        g.beginPath();
        g.arc(hover.x, hover.y, brushRadius(), 0, Math.PI * 2);
        g.stroke();
      }
      g.setLineDash([]);
    },
  });

  // Capture phase, so keys used by an open polygon (Backspace, Enter, Esc) never
  // reach other modules' shortcuts (e.g. Backspace deleting the selected token).
  window.addEventListener('keydown', (ev) => {
    if (ev.key === 'Shift' && tool !== 'none' && !shiftDown) {
      shiftDown = true;
      board.requestRender();
    }
    if (tool === 'none' || !ctx.keys.isBoardShortcutAllowed(ev)) return;
    let used = true;
    if (ev.key === 'Escape') {
      if (draft) cancelDraft();
      else setTool('none');
    } else if (ev.key === 'Enter' && draft?.t === 'poly') finishPolygon();
    else if ((ev.key === 'Backspace' || ev.key === 'Delete') && draft?.t === 'poly') {
      draft.pts.splice(-2, 2);
      board.requestRender();
    } else if ((ev.ctrlKey || ev.metaKey) && !ev.shiftKey && ev.key.toLowerCase() === 'z') undo();
    else used = false;
    if (used) {
      ev.preventDefault();
      ev.stopImmediatePropagation();
    }
  }, true);
  window.addEventListener('keyup', (ev) => {
    if (ev.key === 'Shift' && shiftDown) {
      shiftDown = false;
      board.requestRender();
    }
  });
  // Leaving the Fog & Vision tab turns the tools off so they do not swallow clicks.
  bus.on('ui:tab', (id) => {
    if (id !== 'fog' && id !== 'visibility' && tool !== 'none') setTool('none');
  });

  // ------------------------------------------------------------- actions
  async function run(event, data = {}) {
    if (!fog?.mapId) return null;
    try {
      lastEditAt = performance.now();
      return await socket.request(event, { mapId: fog.mapId, ...data });
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
      return null;
    }
  }
  const undo = () => run('fog:undo');

  // ------------------------------------------------------------------- UI
  ui.tab('fog', { label: 'Fog', order: 35, icon: '☁' });
  const main = ui.section('fog', { id: 'fog-main', order: 10, title: 'Fog of war' });

  const enabledBox = el('input', {
    type: 'checkbox',
    class: 'fog-switch-input',
    onchange: async () => {
      const res = await run('fog:enable', { enabled: enabledBox.checked });
      if (!res) enabledBox.checked = !enabledBox.checked;
    },
  });
  const statusPill = el('span', { class: 'fog-pill' });
  const mapLabel = el('div', { class: 'fog-map-name' });
  main.append(
    el(
      'div',
      { class: 'fog-head' },
      el('label', { class: 'fog-switch' }, enabledBox, el('span', { class: 'fog-switch-track', 'aria-hidden': 'true' }), el('span', { text: 'Fog on this map' })),
      statusPill
    ),
    mapLabel
  );

  // Mode: Reveal / Hide
  const modeBtns = [
    ['r', 'Reveal', '◐'],
    ['h', 'Hide', '●'],
  ].map(([id, label, icon]) =>
    el(
      'button',
      { type: 'button', class: `fog-seg fog-seg-${id}`, 'aria-pressed': 'false', onclick: () => ((mode = id), renderPanel(), board.requestRender()) },
      el('span', { 'aria-hidden': 'true', text: icon }),
      label
    )
  );
  const toolBtns = TOOLS.map((t) =>
    el(
      'button',
      { type: 'button', class: 'fog-tool', title: t.label, 'aria-pressed': 'false', dataset: { tool: t.id }, onclick: () => setTool(tool === t.id && t.id !== 'none' ? 'none' : t.id) },
      el('span', { class: 'fog-tool-icon', 'aria-hidden': 'true', text: t.icon }),
      el('span', { class: 'fog-tool-label', text: t.label })
    )
  );
  const brushValue = el('output', { class: 'fog-brush-value' });
  const brushInput = el('input', {
    type: 'range',
    min: '0.5',
    max: '10',
    step: '0.5',
    value: String(brushCells),
    oninput: () => {
      brushCells = Number(brushInput.value);
      renderPanel();
      board.requestRender();
    },
  });
  const brushRow = el('div', { class: 'fog-brush' }, el('span', { class: 'field-label', text: 'Brush size' }), brushInput, brushValue);
  const hint = el('p', { class: 'hint fog-hint' });

  const tools = ui.section('fog', { id: 'fog-tools', order: 20, title: 'Tools' });
  tools.append(
    el('div', { class: 'fog-segmented', role: 'group', 'aria-label': 'Fog mode' }, modeBtns),
    el('div', { class: 'fog-tools', role: 'group', 'aria-label': 'Fog tool' }, toolBtns),
    brushRow,
    hint
  );

  // Undo / Reveal all / Reset
  const undoBtn = el('button', { type: 'button', class: 'btn btn-sm', title: 'Undo the last fog change (Ctrl+Z while a tool is active)', onclick: undo }, '↶ Undo');
  const revealAllBtn = el('button', { type: 'button', class: 'btn btn-sm btn-secondary', onclick: () => run('fog:revealAll') }, 'Reveal all');
  let resetArmed = 0;
  const resetBtn = el('button', {
    type: 'button',
    class: 'btn btn-sm btn-danger',
    onclick: () => {
      if (!resetArmed) {
        resetBtn.textContent = 'Click again to fog all';
        resetArmed = setTimeout(() => {
          resetArmed = 0;
          resetBtn.textContent = 'Reset';
        }, 3000);
        return;
      }
      clearTimeout(resetArmed);
      resetArmed = 0;
      resetBtn.textContent = 'Reset';
      run('fog:reset');
    },
  }, 'Reset');
  tools.append(el('div', { class: 'fog-actions' }, undoBtn, revealAllBtn, resetBtn));

  // Options
  const opts = ui.section('fog', { id: 'fog-options', order: 30, title: 'Options' });
  const previewBox = el('input', {
    type: 'checkbox',
    onchange: () => {
      previewAsPlayer = previewBox.checked;
      board.requestRender();
    },
  });
  const defaultBox = el('input', {
    type: 'checkbox',
    onchange: async () => {
      try {
        await socket.request('fog:settings', { defaultEnabled: defaultBox.checked });
      } catch (err) {
        defaultBox.checked = !defaultBox.checked;
        ui.toast(err.message, { type: 'error' });
      }
    },
  });
  opts.append(
    el('label', { class: 'fog-check' }, previewBox, el('span', { text: 'Preview as player (opaque fog)' })),
    el('label', { class: 'fog-check' }, defaultBox, el('span', { text: 'New maps start fogged' })),
    el('p', { class: 'hint', text: 'Players never download fogged parts of the map, and tokens standing in fog are not sent to them. Party tokens always stay visible. Hold Shift while drawing to switch between Reveal and Hide.' })
  );

  renderPanel = () => {
    const hasMap = !!activeMapId();
    const ready = hasMap && fog?.mapId === activeMapId();
    const on = ready && fog.enabled;
    enabledBox.checked = !!on;
    enabledBox.disabled = !ready;
    defaultBox.checked = fog?.defaultEnabled !== false;
    mapLabel.textContent = hasMap ? ctx.state.map.active.name : 'No map is shown';

    let pill = 'Off';
    let cls = 'off';
    if (!hasMap) pill = 'No map';
    else if (on) {
      if (viewBusy) [pill, cls] = ['Updating player view…', 'busy'];
      else if (viewError) [pill, cls] = ['Player view failed', 'error'];
      else if (fog.viewValid && fog.viewRev === fog.rev) [pill, cls] = ['Players up to date', 'ok'];
      else if (fog.viewValid) [pill, cls] = ['Player view catching up', 'busy'];
      else [pill, cls] = ['Players see fog only', 'busy'];
    }
    statusPill.textContent = pill;
    statusPill.className = `fog-pill fog-pill-${cls}`;

    for (const b of modeBtns) {
      const pressed = b.classList.contains(`fog-seg-${mode}`);
      b.setAttribute('aria-pressed', String(pressed));
      b.classList.toggle('active', pressed);
      b.disabled = !on;
    }
    for (const b of toolBtns) {
      const pressed = b.dataset.tool === tool;
      b.setAttribute('aria-pressed', String(pressed));
      b.classList.toggle('active', pressed);
      b.disabled = !on && b.dataset.tool !== 'none';
    }
    brushRow.hidden = tool !== 'brush';
    brushValue.textContent = `${brushCells} ${brushCells === 1 ? 'square' : 'squares'}`;
    const t = TOOLS.find((x) => x.id === tool);
    hint.textContent = !hasMap ? 'Show a map to use fog of war.' : !on ? 'Fog is off: players see the whole map.' : `${mode === 'r' ? 'Reveal' : 'Hide'}. ${t.hint}`;
    undoBtn.disabled = !on || !fog.ops.length;
    revealAllBtn.disabled = !on;
    resetBtn.disabled = !on;
  };

  if (tool !== 'none' && !canEdit()) setTool('none');
  renderPanel();
}
