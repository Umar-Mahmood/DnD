// Token vision, walls & doors (F-045) and party vision (F-060).
//
// Players: darkness over everything their party cannot see, explored areas
// dimmed, door icons for the doors they know (click to open/close when one of
// their tokens stands next to it). The server decides which tokens and walls a
// player receives; this module only draws. Polygons are computed here from the
// player's known walls with the same geometry as the server
// (lighting-geometry.js), at the live token positions for smooth movement.
//
// GM: a Vision tab (scene vision on/off, light level, explored memory, party
// vision, walls overlay, wall tool, per-token vision, "view as" a player or a
// token) and a wall editor on the board:
//   L              toggle the wall tool (also the ▧ button in the tab)
//   Draw mode      click to chain walls (snaps to grid corners, Shift = free),
//                  drag for a single wall, double-click / Enter / Esc ends the chain
//   Select mode    click a wall to select it, drag a wall or an endpoint (joined
//                  endpoints move together), Del removes, S splits at the cursor
//   1–6            wall type while the tool is on (wall, door, secret, window, one-way, illusion)
//   Door icons     click: open / close; Shift+click: lock / unlock (GM)
// Board layers: darkness z 16 (above fog 15, below tokens 20), walls + door
// icons z 27 (door clicks above tokens), wall tool z 88.

import { isHex, isGridless, nearestHexVertex, snapDelta } from './hex-geometry.js';
import {
  WALL_TYPES, isDoor, buildWallIndex, computeVisibility, newExplored, explorePolygon, decodeExplored,
  snapToCorner, distToSegment, TILE,
} from './lighting-geometry.js';

const TYPE_LABEL = { wall: 'Wall', door: 'Door', secret: 'Secret door', window: 'Window', oneway: 'One-way', illusion: 'Illusion' };
const TYPE_HINT = {
  wall: 'Blocks sight and movement',
  door: 'Open / closed / locked; players open unlocked doors next to them',
  secret: 'A door players see as a wall until it is opened',
  window: 'Blocks movement, not sight',
  oneway: 'Blocks sight from one side (the side to the left of the drawing direction)',
  illusion: 'Blocks sight, not movement',
};
const TYPE_COLOR = { wall: '#f3e2b0', door: '#e0a03a', secret: '#b98cf0', window: '#8fd3f5', oneway: '#f08a4b', illusion: '#c79cf5' };
const DARK = 'rgb(9,7,12)';
const EXPLORED_CLEAR = 0.5; // how much of the darkness explored areas lift
const DOOR_ICON_PX = 9;

export function init(ctx) {
  const { el, ui, socket, bus, board } = ctx;
  ui.stylesheet('/css/modules/lighting.css');
  const isGM = ctx.isGM();
  const activeMapId = () => ctx.state.map?.active?.id ?? null;
  const gridOf = () => ctx.state.map?.grid ?? { size: 70, offsetX: 0, offsetY: 0 };
  const tokens = () => ctx.state.tokens ?? new Map();
  const toast = (err) => ui.toast(err.message ?? String(err), { type: 'error' });

  // ------------------------------------------------------------- state
  let gm = null; // GM payload: { mapId, settings, walls, tokens, bounds, fps }
  let view = null; // what is drawn: a player's view (or the GM's "view as"), see prepareView()
  let viewAs = null; // GM: { kind: 'player'|'token', id, name, tokenIds: Set }
  let selectedTokenId = null;
  let showWalls = load('showWalls', true);
  // GM wall tool (players never activate it; declared here because shared layers read it).
  const tool = { active: false, mode: 'draw', type: load('type', 'wall'), chain: null, hover: null, selectedId: null };

  if (!WALL_TYPES.includes(tool.type)) tool.type = 'wall';

  function load(key, fallback) {
    try {
      const v = JSON.parse(localStorage.getItem(`rollhaven:lighting:${key}`));
      return v ?? fallback;
    } catch {
      return fallback;
    }
  }
  const save = (key, v) => {
    try {
      localStorage.setItem(`rollhaven:lighting:${key}`, JSON.stringify(v));
    } catch {
      /* private mode */
    }
  };

  /** Normalise a server view: walls by id, wall index, decoded explored memory. */
  function prepareView(v) {
    if (!v) return null;
    const out = { ...v, walls: new Map((v.walls ?? []).map((w) => [w.id, w])), index: null, polys: new Map(), exCanvas: null };
    out.explored = v.explored ? decodeExplored(v.explored) : null;
    out.exDirty = true;
    reindex(out);
    return out;
  }
  let viewSeq = 0;
  function reindex(v) {
    v.wallRev = ++viewSeq; // also distinguishes view objects in the mask cache key
    v.index = buildWallIndex([...v.walls.values()]);
    v.polys.clear();
  }
  const boundsOf = (v) => v?.bounds ?? board.bounds ?? null;
  // Element.append(null) would print "null": drop empty children.
  const appendAll = (node, ...children) => node.append(...children.filter((c) => c !== null && c !== undefined && c !== false));

  // ------------------------------------------------------------ vision
  /** Live position of a source: the token as drawn (smooth), else where the server says it is. */
  function sourcePos(s) {
    const t = tokens().get(s.id);
    if (t && t.mapId === view?.mapId) return { x: t._vx ?? t.x, y: t._vy ?? t.y };
    return { x: s.x, y: s.y };
  }

  function polygonFor(v, s, pos) {
    const r = s.r < 0 ? Infinity : s.r;
    const key = `${pos.x}|${pos.y}|${r}`;
    const hit = v.polys.get(s.id);
    if (hit?.key === key) return hit;
    const poly = computeVisibility(pos.x, pos.y, r, v.index, { bounds: boundsOf(v) });
    const entry = { key, poly, x: pos.x, y: pos.y, r };
    v.polys.set(s.id, entry);
    return entry;
  }

  /** Add the polygons of the sources (at the server's positions) to the explored memory. */
  function explore(v, sources) {
    if (!v.explore) return;
    v.explored ??= newExplored(Math.min(64, Math.max(8, Math.round(gridOf().size / 4))));
    const cell = v.explored.cell;
    const r0 = boundsOf(v);
    for (const s of sources) {
      const r = s.r < 0 ? Infinity : s.r;
      const poly = computeVisibility(s.x, s.y, r, v.index, { bounds: r0 });
      const clip = r0 ?? { x: s.x - 60 * cell, y: s.y - 60 * cell, w: 120 * cell, h: 120 * cell };
      if (explorePolygon(v.explored, poly.pts, clip, 400).size) v.exDirty = true;
    }
  }

  /** Canvas of explored cells (1 px per cell), rebuilt when the memory changes. */
  function exploredCanvas(v) {
    if (!v.explored || !v.explored.tiles.size) {
      v.exDirty = false;
      v.exCanvas = null;
      return null;
    }
    if (!v.exDirty && v.exCanvas) return v.exCanvas;
    let minI = Infinity;
    let minJ = Infinity;
    let maxI = -Infinity;
    let maxJ = -Infinity;
    for (const k of v.explored.tiles.keys()) {
      const [ti, tj] = k.split(',').map(Number);
      minI = Math.min(minI, ti);
      minJ = Math.min(minJ, tj);
      maxI = Math.max(maxI, ti);
      maxJ = Math.max(maxJ, tj);
    }
    const w = (maxI - minI + 1) * TILE;
    const h = (maxJ - minJ + 1) * TILE;
    const canvas = v.exCanvas?.canvas ?? document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const g = canvas.getContext('2d');
    const img = g.createImageData(w, h);
    for (const [k, bits] of v.explored.tiles) {
      const [ti, tj] = k.split(',').map(Number);
      const ox = (ti - minI) * TILE;
      const oy = (tj - minJ) * TILE;
      for (let b = 0; b < TILE * TILE; b++) {
        if (!(bits[b >> 3] & (1 << (b & 7)))) continue;
        const p = ((oy + Math.floor(b / TILE)) * w + ox + (b % TILE)) * 4;
        img.data[p] = img.data[p + 1] = img.data[p + 2] = 255;
        img.data[p + 3] = 255;
      }
    }
    g.putImageData(img, 0, 0);
    // Soften the cell steps once per rebuild (not per frame).
    const soft = v.exCanvas?.soft ?? document.createElement('canvas');
    soft.width = w;
    soft.height = h;
    const sg = soft.getContext('2d');
    sg.filter = 'blur(0.7px)';
    sg.drawImage(canvas, 0, 0);
    sg.filter = 'none';
    const c = v.explored.cell;
    v.exCanvas = { canvas, soft, x: minI * TILE * c, y: minJ * TILE * c, w: w * c, h: h * c };
    v.exDirty = false;
    return v.exCanvas;
  }

  // ------------------------------------------------------------ darkness
  // The mask is rendered at half the device resolution (its edges are soft
  // anyway) and only rebuilt when the view, a vision polygon or the explored
  // memory changes; other board redraws just blit the cached mask.
  // Weak devices (ctx.state.perf from the mobile module) use a coarser mask.
  const maskScale = () => ctx.state.perf?.maskScale ?? 0.5;
  const off = document.createElement('canvas');
  const offG = off.getContext('2d');
  let maskKey = '';
  let exVersion = 0;

  function drawDarkness(g, b) {
    const v = view;
    if (!v?.enabled || v.mapId !== activeMapId()) return;
    const MASK_SCALE = maskScale();
    const w = Math.max(1, Math.round(g.canvas.width * MASK_SCALE));
    const h = Math.max(1, Math.round(g.canvas.height * MASK_SCALE));
    if (off.width !== w || off.height !== h) {
      off.width = w;
      off.height = h;
      maskKey = '';
    }
    let moving = false;
    const shapes = [];
    for (const s of v.sources ?? []) {
      const pos = sourcePos(s);
      if (pos.x !== s.x || pos.y !== s.y) moving = true;
      const entry = polygonFor(v, s, pos);
      if (entry.poly.pts.length >= 6) shapes.push(entry);
    }
    if (v.exDirty) exVersion++;
    const ex = exploredCanvas(v);
    const t = g.getTransform();
    const key = `${t.a},${t.e},${t.f},${w}x${h}|${v.wallRev}|${exVersion}|${shapes.map((e) => `${e.key}`).join(';')}`;
    if (key !== maskKey) {
      maskKey = key;
      offG.setTransform(1, 0, 0, 1, 0, 0);
      offG.globalCompositeOperation = 'source-over';
      offG.globalAlpha = 1;
      offG.clearRect(0, 0, w, h);
      offG.fillStyle = DARK;
      offG.fillRect(0, 0, w, h);
      offG.setTransform(t.a * MASK_SCALE, t.b * MASK_SCALE, t.c * MASK_SCALE, t.d * MASK_SCALE, t.e * MASK_SCALE, t.f * MASK_SCALE);
      offG.globalCompositeOperation = 'destination-out';
      if (ex) {
        offG.globalAlpha = EXPLORED_CLEAR;
        offG.imageSmoothingEnabled = true;
        offG.drawImage(ex.soft, ex.x, ex.y, ex.w, ex.h);
      }
      offG.globalAlpha = 1;
      for (const { poly, r, x, y } of shapes) {
        offG.beginPath();
        offG.moveTo(poly.pts[0], poly.pts[1]);
        for (let i = 2; i < poly.pts.length; i += 2) offG.lineTo(poly.pts[i], poly.pts[i + 1]);
        offG.closePath();
        if (Number.isFinite(r)) {
          // Soft falloff towards the edge of the vision range.
          const grad = offG.createRadialGradient(x, y, 0, x, y, r);
          grad.addColorStop(0, 'rgba(0,0,0,1)');
          grad.addColorStop(0.78, 'rgba(0,0,0,1)');
          grad.addColorStop(1, `rgba(0,0,0,${EXPLORED_CLEAR + 0.1})`);
          offG.fillStyle = grad;
        } else offG.fillStyle = '#000';
        offG.fill();
      }
    }
    g.save();
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.globalAlpha = isGM ? 0.92 : 1; // the GM keeps a hint of the map while viewing as someone
    g.imageSmoothingEnabled = true;
    g.drawImage(off, 0, 0, g.canvas.width, g.canvas.height);
    g.restore();
    if (moving) b.requestRender('lighting');
  }

  // Cached with the tokens band (F-040): vision follows token moves, but panning just copies the band.
  board.addLayer({ id: 'lighting', z: 16, cache: 'tokens', deps: ['tokens'], draw: drawDarkness });

  // ---------------------------------------------- walls + door icons
  const px = () => 1 / board.view.scale;
  const gmWalls = () => (gm && gm.mapId === activeMapId() ? gm.walls : []);
  const wallsVisibleToGM = () => isGM && (showWalls || tool.active);

  /** Doors with a clickable icon for this viewer. */
  function doorList() {
    if (isGM) {
      if (viewAs) return [];
      return gmWalls().filter(isDoor);
    }
    if (!view?.enabled || view.mapId !== activeMapId()) return [];
    return [...view.walls.values()].filter((w) => w.t === 'door' && !w.secret);
  }

  function drawWall(g, w, selected) {
    const p = px();
    g.beginPath();
    g.moveTo(w.x1, w.y1);
    g.lineTo(w.x2, w.y2);
    g.lineCap = 'round';
    g.strokeStyle = 'rgba(0,0,0,0.7)';
    g.lineWidth = (selected ? 8 : 6) * p;
    g.setLineDash([]);
    g.stroke();
    g.strokeStyle = selected ? '#ffffff' : TYPE_COLOR[w.t] ?? TYPE_COLOR.wall;
    g.lineWidth = (selected ? 4 : 3) * p;
    if (w.t === 'window' || w.t === 'illusion') g.setLineDash([8 * p, 6 * p]);
    if (isDoor(w) && w.s === 'open') g.setLineDash([3 * p, 5 * p]);
    g.stroke();
    g.setLineDash([]);
    if (w.t === 'oneway') {
      // Tick on the side that blocks sight.
      const mx = (w.x1 + w.x2) / 2;
      const my = (w.y1 + w.y2) / 2;
      const len = Math.hypot(w.x2 - w.x1, w.y2 - w.y1) || 1;
      const nx = (w.y2 - w.y1) / len;
      const ny = -(w.x2 - w.x1) / len;
      g.beginPath();
      g.moveTo(mx, my);
      g.lineTo(mx - nx * 12 * p, my - ny * 12 * p);
      g.strokeStyle = TYPE_COLOR.oneway;
      g.lineWidth = 3 * p;
      g.stroke();
    }
  }

  function drawDoorIcon(g, w) {
    const p = px();
    const x = (w.x1 + w.x2) / 2;
    const y = (w.y1 + w.y2) / 2;
    const r = DOOR_ICON_PX * p;
    const open = w.s === 'open';
    const color = w.s === 'locked' ? '#e0565c' : open ? '#7fd19b' : w.t === 'secret' ? TYPE_COLOR.secret : '#e0a03a';
    g.beginPath();
    g.arc(x, y, r, 0, Math.PI * 2);
    g.fillStyle = 'rgba(15,12,10,0.85)';
    g.fill();
    g.lineWidth = 2 * p;
    g.strokeStyle = color;
    g.stroke();
    // Door leaf: a bar when closed, a swung-open bar when open.
    g.beginPath();
    if (open) {
      g.moveTo(x - r * 0.45, y + r * 0.5);
      g.lineTo(x + r * 0.35, y - r * 0.45);
    } else {
      g.rect(x - r * 0.38, y - r * 0.55, r * 0.76, r * 1.1);
    }
    g.strokeStyle = color;
    g.lineWidth = 1.6 * p;
    g.stroke();
    if (w.s === 'locked') {
      g.beginPath();
      g.arc(x, y, r * 0.16, 0, Math.PI * 2);
      g.fillStyle = color;
      g.fill();
    }
  }

  board.addLayer({
    id: 'lighting-walls',
    z: 27,
    cache: 'tokens', // F-040: drawn into the board's cached 'tokens' band
    draw(g) {
      if (wallsVisibleToGM() && !viewAs) {
        for (const w of gmWalls()) drawWall(g, w, w.id === tool.selectedId);
        if (tool.active && tool.mode === 'select') {
          const p = px();
          g.fillStyle = '#fff';
          for (const w of gmWalls()) {
            g.fillRect(w.x1 - 2.5 * p, w.y1 - 2.5 * p, 5 * p, 5 * p);
            g.fillRect(w.x2 - 2.5 * p, w.y2 - 2.5 * p, 5 * p, 5 * p);
          }
        }
      }
      if (tool.active && tool.mode === 'draw') return; // icons would get in the way of drawing
      for (const w of doorList()) drawDoorIcon(g, w);
    },
    pointerDown(e) {
      if (tool.active && tool.mode === 'draw') return null;
      const r = (DOOR_ICON_PX + 3) / board.view.scale;
      const door = doorList().find((w) => Math.hypot(e.x - (w.x1 + w.x2) / 2, e.y - (w.y1 + w.y2) / 2) <= r);
      if (!door) return null;
      const mapId = isGM ? gm.mapId : view.mapId;
      const payload = { mapId, id: door.id };
      if (isGM) payload.state = e.event.shiftKey ? (door.s === 'locked' ? 'closed' : 'locked') : door.s === 'open' ? 'closed' : 'open';
      socket.request('lighting:door', payload).catch(toast);
      return {};
    },
  });

  // ------------------------------------------------------------- syncing
  function setPlayerView(v) {
    if (isGM) return;
    view = prepareView(v);
    board.requestRender();
    renderPlayerPanel();
  }

  socket.on('lighting:view', setPlayerView);
  socket.on('lighting:sources', ({ mapId, sources, walls, explore: ex }) => {
    if (isGM || !view || view.mapId !== mapId) return;
    if (walls?.length) {
      for (const w of walls) view.walls.set(w.id, w);
      reindex(view);
    }
    view.sources = sources;
    view.explore = ex;
    explore(view, sources);
    board.requestRender();
    renderPlayerPanel();
  });
  socket.on('lighting:walls', ({ mapId, upsert = [], remove = [] }) => {
    if (isGM || !view || view.mapId !== mapId) return;
    for (const w of upsert) view.walls.set(w.id, w);
    for (const id of remove) view.walls.delete(id);
    reindex(view);
    board.requestRender();
  });
  socket.on('lighting:gm', (payload) => {
    if (!isGM) return;
    if (payload.mapId !== activeMapId() && activeMapId()) return; // stale (another scene)
    gm = payload;
    if (tool.selectedId && !gm.walls.some((w) => w.id === tool.selectedId)) tool.selectedId = null;
    reportDims();
    scheduleViewAs();
    board.requestRender();
    renderGM();
  });

  async function refetch() {
    try {
      const res = await socket.request('lighting:get');
      if (res.gm) {
        gm = res.gm;
        renderGM();
      } else setPlayerView(res.view);
      board.requestRender();
    } catch (err) {
      console.warn('[lighting] could not load vision', err);
    }
  }
  bus.on('map:changed', () => {
    if (isGM) {
      if (viewAs) stopViewAs();
      cancelChain();
    }
    if (!gm || gm.mapId !== activeMapId() || (view && view.mapId !== activeMapId())) refetch();
    board.requestRender();
  });

  // =================================================================== player
  const playerBody = isGM ? null : ui.section('tokens', { id: 'vision', order: 30, title: 'Vision' });
  function renderPlayerPanel() {
    if (isGM || !playerBody) return;
    ui.clear(playerBody);
    if (!view?.enabled) {
      playerBody.append(el('p', { class: 'hint', text: 'Vision is off on this scene: you see everything the fog allows.' }));
      return;
    }
    const lines = [
      el('p', { class: 'hint', text: `You see what your tokens see${view.party ? ' (and the rest of the party)' : ''}. Explored areas stay dimmed. Click a door icon next to one of your tokens to open or close it.` }),
    ];
    const mine = Object.entries(view.mine ?? {});
    if (mine.length) {
      lines.push(
        el(
          'ul',
          { class: 'list lighting-share-list' },
          mine.map(([id, cfg]) => {
            const t = tokens().get(id);
            const box = el('input', {
              type: 'checkbox',
              checked: !!cfg.share,
              onchange: () => socket.request('lighting:token', { id, share: box.checked }).catch((err) => {
                box.checked = !box.checked;
                toast(err);
              }),
            });
            return el('li', { class: 'row' }, el('label', { class: 'lighting-check' }, box, el('span', { text: `${t?.name ?? 'Token'}: share vision with the party` })));
          })
        )
      );
    }
    if (!view.sources?.length) lines.push(el('p', { class: 'hint lighting-warn', text: 'None of your tokens can see right now (no token, blinded, or darkness without darkvision).' }));
    appendAll(playerBody, ...lines);
  }
  if (!isGM) {
    renderPlayerPanel();
    return;
  }

  // ===================================================================== GM
  // ------------------------------------------------------------- dims
  let dimsSent = '';
  function reportDims() {
    const img = board.image(ctx.state.map?.active?.url);
    if (!img || !gm?.mapId || gm.mapId !== activeMapId()) return;
    const key = `${gm.mapId}:${img.naturalWidth}x${img.naturalHeight}`;
    if (dimsSent === key || (gm.bounds?.w === img.naturalWidth && gm.bounds?.h === img.naturalHeight)) return;
    dimsSent = key;
    socket.request('lighting:dims', { mapId: gm.mapId, w: img.naturalWidth, h: img.naturalHeight }).catch(() => {});
  }
  bus.on('board:image', reportDims);

  // ------------------------------------------------------------ view as
  // Hide what the viewed player / token would not receive (alpha 0, click-through).
  const baseView = ctx.state.tokenView ?? {};
  ctx.state.tokenView = {
    ...baseView,
    alpha: (t) => (viewAs && !viewAs.tokenIds.has(t.id) ? 0 : (baseView.alpha?.(t) ?? 1)),
    locked: (t) => (viewAs && !viewAs.tokenIds.has(t.id)) || (baseView.locked?.(t) ?? false),
  };

  let viewAsTimer = 0;
  function scheduleViewAs() {
    if (!viewAs) return;
    clearTimeout(viewAsTimer);
    viewAsTimer = setTimeout(fetchViewAs, 120);
  }
  async function fetchViewAs() {
    if (!viewAs) return;
    const want = viewAs;
    try {
      const res = await socket.request('lighting:viewas', want.kind === 'player' ? { playerId: want.id } : { tokenId: want.id });
      if (viewAs !== want) return;
      if (res.mapId !== activeMapId()) {
        ui.toast(want.kind === 'player' ? `${want.name} is on another scene` : 'That token is on another scene');
        stopViewAs();
        return;
      }
      want.tokenIds = new Set(res.tokenIds);
      view = prepareView(res.view);
      if (view?.enabled === false) ui.toast('Vision is off on this scene: players see every token the fog allows.');
      showBanner();
      board.requestRender();
    } catch (err) {
      toast(err);
      stopViewAs();
    }
  }
  function startViewAs(kind, id, name) {
    viewAs = { kind, id, name, tokenIds: new Set() };
    fetchViewAs();
    renderGM();
  }
  function stopViewAs() {
    viewAs = null;
    view = null;
    banner.hidden = true;
    board.requestRender();
    renderGM();
  }
  for (const ev of ['token:moved', 'token:added', 'token:removed', 'token:updated', 'tokens:state', 'tokenstatus:changed', 'tokenstatus:state']) {
    socket.on(ev, () => viewAs && scheduleViewAs());
  }

  const banner = el('div', { class: 'lighting-banner', hidden: true, 'data-no-board-keys': '' });
  document.getElementById('board')?.append(banner);
  function showBanner() {
    ui.clear(banner);
    banner.append(
      el('span', { text: `Viewing as ${viewAs.name}` }),
      el('button', { class: 'btn btn-sm', type: 'button', text: 'Back to GM view', onclick: stopViewAs })
    );
    banner.hidden = false;
  }

  // ------------------------------------------------------------ wall tool

  function setTool(active) {
    if (tool.active === active) return;
    tool.active = active;
    if (!active) cancelChain();
    if (active) bus.emit('board:tool', { id: 'lighting-walls', active: true });
    board.setCursor(active ? 'crosshair' : '');
    board.requestRender();
    renderGM();
  }
  bus.on('board:tool', (t) => t && t.id !== 'lighting-walls' && t.active && setTool(false));

  function cancelChain() {
    tool.chain = null;
    board.requestRender();
  }

  const snapPoint = (x, y, free) => {
    if (free) return { x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10 };
    // Snap to an existing wall endpoint first (joins polylines), then to grid corners.
    const reach = 10 / board.view.scale;
    for (const w of gmWalls()) {
      if (Math.hypot(w.x1 - x, w.y1 - y) <= reach) return { x: w.x1, y: w.y1 };
      if (Math.hypot(w.x2 - x, w.y2 - y) <= reach) return { x: w.x2, y: w.y2 };
    }
    // Hex scenes snap to hex corners, gridless scenes only round (F-035).
    const g = gridOf();
    if (isGridless(g)) return { x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10 };
    if (isHex(g)) {
      const v = nearestHexVertex(g, x, y);
      return { x: Math.round(v.x * 10) / 10, y: Math.round(v.y * 10) / 10 }; // the server keeps 0.1 px
    }
    return snapToCorner(x, y, g);
  };

  async function addWalls(segments) {
    if (!gm?.mapId) return ui.toast('Show a scene first', { type: 'error' });
    const walls = segments.filter((s) => s.x1 !== s.x2 || s.y1 !== s.y2).map((s) => ({ ...s, t: tool.type }));
    if (!walls.length) return;
    try {
      await socket.request('lighting:walls:add', { mapId: gm.mapId, walls });
    } catch (err) {
      toast(err);
    }
  }

  async function updateWalls(walls) {
    try {
      await socket.request('lighting:walls:update', { mapId: gm.mapId, walls });
    } catch (err) {
      toast(err);
      refetch();
    }
  }

  async function removeSelected() {
    if (!tool.selectedId) return;
    const id = tool.selectedId;
    tool.selectedId = null;
    try {
      await socket.request('lighting:walls:remove', { mapId: gm.mapId, ids: [id] });
    } catch (err) {
      toast(err);
    }
  }

  async function splitSelected(at) {
    const w = gmWalls().find((x) => x.id === tool.selectedId);
    if (!w) return;
    const p = at ?? { x: (w.x1 + w.x2) / 2, y: (w.y1 + w.y2) / 2 };
    try {
      const res = await socket.request('lighting:walls:split', { mapId: gm.mapId, id: w.id, x: p.x, y: p.y });
      tool.selectedId = res.ids[1];
    } catch (err) {
      toast(err);
    }
  }

  board.canvas.addEventListener('pointermove', (ev) => {
    if (!tool.active) return;
    const rect = board.canvas.getBoundingClientRect();
    const w = board.toWorld(ev.clientX - rect.left, ev.clientY - rect.top);
    tool.hover = { ...w, free: ev.shiftKey };
    if (tool.chain) board.requestRender('lighting-tool');
  });

  board.addLayer({
    id: 'lighting-tool',
    z: 88,
    draw(g) {
      if (!tool.active) return;
      const p = px();
      if (tool.mode === 'draw' && tool.hover) {
        const h = snapPoint(tool.hover.x, tool.hover.y, tool.hover.free);
        if (tool.chain) {
          drawWall(g, { x1: tool.chain.x, y1: tool.chain.y, x2: h.x, y2: h.y, t: tool.type }, false);
        }
        g.beginPath();
        g.arc(h.x, h.y, 5 * p, 0, Math.PI * 2);
        g.strokeStyle = TYPE_COLOR[tool.type];
        g.lineWidth = 2 * p;
        g.stroke();
      }
    },
    pointerDown(e) {
      if (!tool.active || !gm?.mapId) return null;
      const free = e.event.shiftKey;
      if (tool.mode === 'draw') {
        const p = snapPoint(e.x, e.y, free);
        if (e.event.detail >= 2) {
          cancelChain();
          return {};
        }
        const start = tool.chain;
        let dragged = false;
        return {
          move(ev) {
            tool.hover = { x: ev.x, y: ev.y, free: ev.event.shiftKey };
            if (Math.hypot(ev.sx - e.sx, ev.sy - e.sy) > 6) dragged = true;
            board.requestRender();
          },
          end(ev) {
            if (dragged && !start) {
              // Drag: one wall from the press to the release, and keep chaining from its end.
              const q = snapPoint(ev.x, ev.y, ev.event?.shiftKey);
              addWalls([{ x1: p.x, y1: p.y, x2: q.x, y2: q.y }]);
              tool.chain = q;
            } else if (start) {
              addWalls([{ x1: start.x, y1: start.y, x2: p.x, y2: p.y }]);
              tool.chain = p;
            } else tool.chain = p;
            board.requestRender();
          },
        };
      }
      // Select mode: endpoints first, then wall bodies.
      const reach = 8 / board.view.scale;
      const walls = gmWalls();
      let end = null;
      for (const w of walls) {
        if (Math.hypot(w.x1 - e.x, w.y1 - e.y) <= reach) end = { x: w.x1, y: w.y1, id: w.id };
        else if (Math.hypot(w.x2 - e.x, w.y2 - e.y) <= reach) end = { x: w.x2, y: w.y2, id: w.id };
        if (end) break;
      }
      if (end) {
        // Move every endpoint at this spot (joined walls stay joined).
        const joined = walls.filter((w) => (w.x1 === end.x && w.y1 === end.y) || (w.x2 === end.x && w.y2 === end.y)).map((w) => ({ ...w }));
        tool.selectedId = end.id;
        return dragSession(joined, (w, q) => {
          const out = { id: w.id };
          if (w.x1 === end.x && w.y1 === end.y) Object.assign(out, { x1: q.x, y1: q.y });
          if (w.x2 === end.x && w.y2 === end.y) Object.assign(out, { x2: q.x, y2: q.y });
          return out;
        }, (ev) => snapPoint(ev.x, ev.y, ev.event?.shiftKey));
      }
      const hit = walls
        .map((w) => ({ w, d: distToSegment(e.x, e.y, w.x1, w.y1, w.x2, w.y2) }))
        .filter((h) => h.d <= reach)
        .sort((a, b) => a.d - b.d)[0];
      if (!hit) {
        tool.selectedId = null;
        renderGM();
        board.requestRender();
        return null;
      }
      tool.selectedId = hit.w.id;
      renderGM();
      board.requestRender();
      const orig = { ...hit.w };
      const anchor = snapPoint(e.x, e.y, true);
      return dragSession([orig], (w, q) => {
        const g = gridOf();
        let dx = q.x - anchor.x;
        let dy = q.y - anchor.y;
        if (!e.event.shiftKey && g.size) ({ x: dx, y: dy } = snapDelta(dx, dy, g)); // whole cells / hex steps (F-035)
        return { id: w.id, x1: w.x1 + dx, y1: w.y1 + dy, x2: w.x2 + dx, y2: w.y2 + dy };
      }, (ev) => ({ x: ev.x, y: ev.y }));
    },
  });

  /** Drag walls locally (instant feedback), send one update on release. */
  function dragSession(originals, change, pointOf) {
    let last = null;
    return {
      move(ev) {
        const q = pointOf(ev);
        last = originals.map((w) => change(w, q));
        const byId = new Map(last.map((u) => [u.id, u]));
        gm.walls = gm.walls.map((w) => (byId.has(w.id) ? { ...w, ...byId.get(w.id) } : w));
        board.requestRender();
      },
      end() {
        if (!last) return;
        const moved = last.filter((u) => {
          const o = originals.find((w) => w.id === u.id);
          return ['x1', 'y1', 'x2', 'y2'].some((k) => k in u && u[k] !== o[k]);
        });
        if (moved.length) updateWalls(moved);
      },
    };
  }

  window.addEventListener(
    'keydown',
    (ev) => {
      if (!ctx.keys.isBoardShortcutAllowed(ev)) return;
      const key = ev.key;
      if ((key === 'l' || key === 'L') && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        setTool(!tool.active);
        return;
      }
      if (!tool.active) return;
      let handled = true;
      if (key === 'Escape') {
        if (tool.chain) cancelChain();
        else if (tool.selectedId) tool.selectedId = null;
        else setTool(false);
      } else if (key === 'Enter') cancelChain();
      else if ((key === 'Delete' || key === 'Backspace') && tool.selectedId) removeSelected();
      else if ((key === 's' || key === 'S') && tool.selectedId) splitSelected(tool.hover ? { x: tool.hover.x, y: tool.hover.y } : null);
      else if (/^[1-6]$/.test(key)) setType(WALL_TYPES[Number(key) - 1]);
      else handled = false;
      if (handled) {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        board.requestRender();
        renderGM();
      }
    },
    { capture: true }
  );

  function setType(t) {
    tool.type = t;
    save('type', t);
    renderGM();
  }

  bus.on('token:selected', (t) => {
    selectedTokenId = t?.id ?? null;
    renderGM();
  });

  // ---------------------------------------------------------------- panel
  ui.tab('vision', { label: 'Vision', order: 37, icon: '◑' });
  const sceneBody = ui.section('vision', { id: 'scene', order: 10, title: 'Scene vision' });
  const wallBody = ui.section('vision', { id: 'walls', order: 20, title: 'Walls & doors' });
  const tokenBody = ui.section('vision', { id: 'token', order: 30, title: 'Token vision' });
  const viewBody = ui.section('vision', { id: 'viewas', order: 40, title: 'View as' });

  const confirmers = new Map();
  /** A button that needs two clicks (destructive actions). */
  function twoClick(label, confirmLabel, run) {
    const btn = el('button', {
      class: 'btn btn-sm btn-danger',
      type: 'button',
      text: confirmers.get(label) ? confirmLabel : label,
      onclick: () => {
        if (!confirmers.get(label)) {
          confirmers.set(label, true);
          renderGM();
          setTimeout(() => {
            confirmers.delete(label);
            renderGM();
          }, 3000);
          return;
        }
        confirmers.delete(label);
        run();
        renderGM();
      },
    });
    return btn;
  }

  const setting = (patch) => socket.request('lighting:settings', { mapId: gm.mapId, ...patch }).catch(toast);
  const check = (label, checked, onchange, hint) =>
    el(
      'label',
      { class: 'lighting-check', title: hint ?? '' },
      el('input', { type: 'checkbox', checked, onchange: (ev) => onchange(ev.target.checked) }),
      el('span', { text: label })
    );

  function renderGM() {
    if (!isGM) return;
    renderScene();
    renderWalls();
    renderToken();
    renderViewAs();
  }

  function renderScene() {
    ui.clear(sceneBody);
    if (!gm?.mapId) {
      sceneBody.append(el('p', { class: 'hint', text: 'Show or preview a scene to set up vision.' }));
      return;
    }
    const s = gm.settings;
    appendAll(
      sceneBody,
      check('Token vision on this scene', s.enabled, (v) => setting({ enabled: v }), 'Players only see what their tokens can see'),
      el(
        'div',
        { class: 'inline lighting-row' },
        ui.field(
          'Light',
          el(
            'select',
            { onchange: (ev) => setting({ light: ev.target.value }) },
            el('option', { value: 'bright', text: 'Bright (sight to range)', selected: s.light === 'bright' }),
            el('option', { value: 'dark', text: 'Dark (darkvision only)', selected: s.light === 'dark' })
          )
        )
      ),
      check('Remember explored areas (dimmed)', s.explore, (v) => setting({ explore: v })),
      check('Party vision: players share all party tokens’ sight', s.party, (v) => setting({ party: v })),
      el('div', { class: 'lighting-actions' }, twoClick('Reset explored', 'Click again to forget', () => socket.request('lighting:explored:reset', { mapId: gm.mapId }).catch(toast))),
      el('p', { class: 'hint', text: 'Vision works together with fog: a spot must be revealed by both. Player-owned tokens see by default; set ranges per token below.' })
    );
  }

  function renderWalls() {
    ui.clear(wallBody);
    if (!gm?.mapId) return;
    const counts = {};
    for (const w of gm.walls) counts[w.t] = (counts[w.t] ?? 0) + 1;
    const summary = gm.walls.length
      ? Object.entries(counts).map(([t, n]) => `${n} ${TYPE_LABEL[t].toLowerCase()}${n === 1 ? '' : 's'}`).join(', ')
        + '.'
      : 'No walls yet.';
    const toolBtn = el('button', {
      class: `btn btn-sm ${tool.active ? 'btn-primary' : ''}`,
      type: 'button',
      'aria-pressed': String(tool.active),
      text: tool.active ? '▧ Wall tool on (L)' : '▧ Wall tool (L)',
      onclick: () => setTool(!tool.active),
    });
    const modes = el(
      'div',
      { class: 'lighting-seg' },
      ['draw', 'select'].map((m) =>
        el('button', {
          type: 'button',
          class: `btn btn-sm ${tool.mode === m ? 'active' : ''}`,
          text: m === 'draw' ? 'Draw' : 'Select / edit',
          onclick: () => {
            tool.mode = m;
            cancelChain();
            if (!tool.active) setTool(true);
            renderGM();
          },
        })
      )
    );
    const types = el(
      'div',
      { class: 'lighting-types' },
      WALL_TYPES.map((t, i) =>
        el(
          'button',
          {
            type: 'button',
            class: `lighting-type ${tool.type === t ? 'active' : ''}`,
            title: `${TYPE_HINT[t]} (${i + 1})`,
            onclick: () => setType(t),
          },
          el('span', { class: 'lighting-swatch', style: { background: TYPE_COLOR[t] } }),
          el('span', { text: TYPE_LABEL[t] })
        )
      )
    );
    appendAll(
      wallBody,
      el('div', { class: 'lighting-actions' }, toolBtn, check('Show walls', showWalls, (v) => {
        showWalls = v;
        save('showWalls', v);
        board.requestRender();
      })),
      tool.active ? modes : null,
      types,
      el('p', { class: 'hint', text: tool.mode === 'draw'
        ? 'Click to chain walls (snaps to grid corners and wall ends; Shift = free), or drag one wall. Double-click, Enter or Esc ends the chain. 1–6 pick the type.'
        : 'Click a wall to select it; drag it or its ends (joined ends move together). Del deletes, S splits at the cursor.' }),
      selectedWallEditor(),
      el('p', { class: 'hint', text: `${summary} Door icons: click to open/close, Shift+click to lock.` }),
      gm.walls.length ? el('div', { class: 'lighting-actions' }, twoClick('Clear all walls', 'Click again to delete all', () => socket.request('lighting:walls:clear', { mapId: gm.mapId }).catch(toast))) : null
    );
  }

  function selectedWallEditor() {
    const w = gmWalls().find((x) => x.id === tool.selectedId);
    if (!w) return null;
    const typeSel = el(
      'select',
      { onchange: (ev) => updateWalls([{ id: w.id, t: ev.target.value }]) },
      WALL_TYPES.map((t) => el('option', { value: t, text: TYPE_LABEL[t], selected: w.t === t }))
    );
    const stateSel = isDoor(w)
      ? el(
          'select',
          { onchange: (ev) => socket.request('lighting:door', { mapId: gm.mapId, id: w.id, state: ev.target.value }).catch(toast) },
          ['closed', 'open', 'locked'].map((s) => el('option', { value: s, text: s[0].toUpperCase() + s.slice(1), selected: w.s === s }))
        )
      : null;
    return el(
      'div',
      { class: 'lighting-selected' },
      el('div', { class: 'inline' }, ui.field('Selected', typeSel), stateSel ? ui.field('State', stateSel) : null),
      el(
        'div',
        { class: 'lighting-actions' },
        el('button', {
          class: 'btn btn-sm',
          type: 'button',
          text: 'Flip direction',
          title: 'Swap the ends (one-way walls block from the other side)',
          onclick: () => updateWalls([{ id: w.id, x1: w.x2, y1: w.y2, x2: w.x1, y2: w.y1 }]),
        }),
        el('button', { class: 'btn btn-sm', type: 'button', text: 'Split', onclick: () => splitSelected(null) }),
        el('button', { class: 'btn btn-sm btn-danger', type: 'button', text: 'Delete', onclick: removeSelected })
      )
    );
  }

  function renderToken() {
    ui.clear(tokenBody);
    const t = selectedTokenId ? tokens().get(selectedTokenId) : null;
    if (!t || !gm) {
      tokenBody.append(el('p', { class: 'hint', text: 'Select a token to set its vision.' }));
      return;
    }
    const cfg = gm.tokens?.[t.id] ?? { enabled: null, range: 0, darkvision: null, blindsight: 0, truesight: 0, share: false };
    const send = (patch) => socket.request('lighting:token', { id: t.id, ...patch }).catch(toast);
    const num = (key, label, hint, allowAuto = false) => {
      const input = el('input', {
        type: 'number',
        min: 0,
        max: 10000,
        step: 5,
        value: cfg[key] === null ? '' : String(cfg[key]),
        placeholder: allowAuto ? 'auto' : '0',
        title: hint,
        onchange: () => {
          const raw = input.value.trim();
          if (allowAuto && raw === '') return send({ [key]: null });
          const n = Math.max(0, Math.min(10000, Math.round(Number(raw) || 0)));
          send({ [key]: n });
        },
      });
      return ui.field(label, input);
    };
    const enabledSel = el(
      'select',
      { onchange: (ev) => send({ enabled: ev.target.value === 'auto' ? null : ev.target.value === 'on' }) },
      el('option', { value: 'auto', text: 'Auto (player tokens see)', selected: cfg.enabled === null }),
      el('option', { value: 'on', text: 'Has vision', selected: cfg.enabled === true }),
      el('option', { value: 'off', text: 'No vision', selected: cfg.enabled === false })
    );
    appendAll(
      tokenBody,
      el('p', { class: 'lighting-token-name', text: t.name }),
      ui.field('Vision', enabledSel),
      el('div', { class: 'inline lighting-row' }, num('range', 'Range (ft)', '0 = unlimited in bright light'), num('darkvision', 'Darkvision (ft)', 'Empty = from the linked sheet’s species', true)),
      el('div', { class: 'inline lighting-row' }, num('blindsight', 'Blindsight (ft)', 'Sees invisible creatures, works while blinded'), num('truesight', 'Truesight (ft)', 'Sees invisible creatures and through darkness')),
      check('Share vision with the party', !!cfg.share, (v) => send({ share: v })),
      el('div', { class: 'lighting-actions' }, el('button', { class: 'btn btn-sm', type: 'button', text: 'View as this token', disabled: !gm.settings.enabled, onclick: () => startViewAs('token', t.id, t.name) })),
      el('p', { class: 'hint', text: 'Blinded tokens lose sight (blindsight still works). Invisible tokens are only seen by blindsight or truesight in range.' })
    );
  }

  function renderViewAs() {
    ui.clear(viewBody);
    const players = ctx.players.filter((p) => p.role !== 'gm');
    const sel = el(
      'select',
      {
        onchange: (ev) => {
          const id = ev.target.value;
          if (!id) return stopViewAs();
          const p = ctx.players.find((x) => x.id === id);
          startViewAs('player', id, p?.name ?? 'player');
        },
      },
      el('option', { value: '', text: 'GM (everything)', selected: !viewAs }),
      players.map((p) => el('option', { value: p.id, text: p.name, selected: viewAs?.kind === 'player' && viewAs.id === p.id }))
    );
    viewBody.append(
      ui.field('See the table as', sel),
      el('p', { class: 'hint', text: 'Shows exactly what that player receives: their vision, explored areas, and only the tokens the server sends them.' })
    );
  }
  bus.on('room:presence', () => renderViewAs());

  renderGM();
}
