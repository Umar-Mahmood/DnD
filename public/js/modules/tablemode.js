// Physical table mode (F-058), client side.
//
//   GM        Table → "Table display": the display link (an ordinary spectator link
//             labelled "Table display"), connected displays, camera (follow party /
//             active turn / fixed area / whole map), rotation, real-world scale
//             (screen diagonal; 1 square = N inches), minis mode, which table sides
//             get overlays, mirrored initiative. The TV's footprint is drawn on the
//             GM's map. Hot-seat (Shift+H, or the top-bar ♜ button): this device shows the
//             party's view full screen (the display page in a same-origin frame, so
//             it is the real spectator view, not the GM's data with things hidden).
//   display   /tabledisplay.html#watch=TOKEN : the map only, rotated, at physical scale,
//             big turn banner + dice per table side, initiative (mirrored). C (or the
//             gear that shows on mouse move) opens the credit-card calibration.
//   players   nothing new: their phones use the normal (mobile) table.
//
// Server events: see server/modules/tablemode/index.js. Maths: tablemode-logic.js.

import {
  DEFAULTS, CARD_WIDTH_IN, CARD_HEIGHT_IN, ROTATIONS, EDGES, PPI_RANGE,
  normalizeSettings, resolvePpi, ppiFromCard, ppiFromDiagonal, physicalScale, cellInches, boardBox, edgeRotation,
  edgeLength, initEdges, cameraTarget, visibleWorldRect, insideDeadZone, partyTokens, mapTopEdge,
} from './tablemode-logic.js';

const LINK_LABEL = 'Table display';
const PPI_KEY = 'rollhaven:tablemode:ppi';
const FOOTPRINT_KEY = 'rollhaven:tablemode:footprint';

export function init(ctx) {
  const { ui, bus } = ctx;
  ui.stylesheet('/css/modules/tablemode.css');
  const isDisplay = document.body.classList.contains('tabledisplay-page');
  let started = false;
  bus.on('room:joined', ({ me }) => {
    if (started) return;
    started = true;
    if (me?.role === 'gm' && !isDisplay) gmControls(ctx);
    else if (me?.role === 'spectator' && isDisplay) displayView(ctx);
  });
}

const readNum = (key) => {
  try {
    const v = Number(localStorage.getItem(key));
    return Number.isFinite(v) && v > 0 ? v : null;
  } catch {
    return null;
  }
};
const writeNum = (key, v) => {
  try {
    if (v === null) localStorage.removeItem(key);
    else localStorage.setItem(key, String(v));
  } catch { /* not persisted */ }
};

// ================================================================= display
function displayView(ctx) {
  const { el, socket, bus, board } = ctx;
  const body = document.body;
  const hotseat = new URLSearchParams(location.search).get('hotseat') === '1';
  body.classList.toggle('tm-hotseat', hotseat);
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;

  let settings = normalizeSettings(DEFAULTS);
  let combat = null;
  let localPpi = readNum(PPI_KEY);

  /** Settings as this display applies them (the hot-seat view is a plain, unrotated, fitted view). */
  const eff = () => (hotseat ? { ...settings, rotation: 0, scaleMode: 'fit', edges: ['bottom'], mirrorInit: false, minis: 'off', init: false } : settings);
  const screenSize = () => ({ w: window.innerWidth, h: window.innerHeight });
  const ppiInfo = () => resolvePpi({ localPpi, diagonal: settings.diagonal, screenW: screen.width, screenH: screen.height });
  const gridSize = () => ctx.state.map?.grid?.size || 70;
  const mapId = () => ctx.state.map?.active?.id ?? null;

  // ---------------------------------------------------------- rotation
  function applyLayout() {
    const { w: W, h: H } = screenSize();
    const s = eff();
    const box = boardBox(s.rotation, W, H);
    body.style.setProperty('--tm-rot', `${s.rotation}deg`);
    body.style.setProperty('--tm-bw', `${box.w}px`);
    body.style.setProperty('--tm-bh', `${box.h}px`);
    body.style.setProperty('--tm-bl', `${box.left}px`);
    body.style.setProperty('--tm-bt', `${box.top}px`);
    const { ppi } = ppiInfo();
    // Overlay unit: a quarter inch when calibrated (readable from the chairs), else by screen size.
    body.style.setProperty('--tu', ppi && !hotseat ? `${Math.max(10, Math.min(80, ppi * 0.25))}px` : 'clamp(12px, 1.6vmin, 64px)');
    renderEdges();
  }
  window.addEventListener('resize', () => {
    applyLayout();
    wake(true);
  });
  // The board box changes size with the rotation: aim again once the board has measured it.
  new ResizeObserver(() => wake(true)).observe(document.getElementById('board'));

  // ------------------------------------------------------- minis mode
  // Hide token discs where physical miniatures stand (rings, HP bars, halos stay).
  const baseView = ctx.state.tokenView ?? {};
  const party = () => new Set(partyTokens(ctx.state.tokens?.values?.() ?? [], ctx.players).map((t) => t.id));
  let partyIds = new Set();
  ctx.state.tokenView = {
    ...baseView,
    alpha(t) {
      const m = eff().minis;
      if (m === 'all' || (m === 'party' && partyIds.has(t.id))) return 0;
      return baseView.alpha?.(t) ?? 1;
    },
  };
  const refreshParty = () => {
    partyIds = party();
  };

  // ---------------------------------------------------------- overlays
  const overlay = el('div', { class: 'tm-overlay', 'aria-live': 'polite' });
  body.append(overlay);
  const edgeNodes = new Map(); // edge -> { node, turn, init, dice }
  let identifyUntil = 0;

  function renderEdges() {
    const s = eff();
    const { w: W, h: H } = screenSize();
    const active = new Set(s.edges);
    const withInit = new Set(s.init ? initEdges(s) : []);
    for (const edge of EDGES) {
      let e = edgeNodes.get(edge);
      if (!active.has(edge)) {
        e?.node.remove();
        edgeNodes.delete(edge);
        continue;
      }
      if (!e) {
        e = { turn: el('div', { class: 'tm-turn', hidden: true }), init: el('div', { class: 'tm-init', hidden: true }), dice: el('div', { class: 'tm-dice' }), id: el('div', { class: 'tm-identify', hidden: true }) };
        e.node = el('div', { class: 'tm-edge', dataset: { edge } }, el('div', { class: 'tm-edge-inner' }, e.id, e.dice, e.turn, e.init));
        edgeNodes.set(edge, e);
        overlay.append(e.node);
      }
      const L = edgeLength(edge, W, H);
      const P = edge === 'left' || edge === 'right' ? W : H;
      Object.assign(e.node.style, { width: `${L}px`, height: `${P / 2}px`, left: `${(W - L) / 2}px`, top: `${H / 2}px`, transform: `rotate(${edgeRotation(edge)}deg)` });
      e.showInit = withInit.has(edge);
    }
    renderCombat();
    renderIdentify();
  }

  const tokenOf = (id) => ctx.state.tokens?.get?.(id) ?? null;
  let lastTurnKey;
  function renderCombat() {
    const s = eff();
    const entries = combat?.active ? combat.entries ?? [] : [];
    const cur = combat?.turnId ? entries.find((x) => x.id === combat.turnId) : null;
    const idx = cur ? entries.indexOf(cur) : -1;
    const next = idx >= 0 && entries.length > 1 ? entries[(idx + 1) % entries.length] : null;
    const key = cur ? `${combat.round}:${cur.id}` : null;
    const changed = key && lastTurnKey !== undefined && key !== lastTurnKey;
    lastTurnKey = key;
    for (const e of edgeNodes.values()) {
      e.turn.replaceChildren();
      e.turn.hidden = !s.turn || !cur;
      if (cur && s.turn) {
        e.turn.append(
          el('span', { class: 'tm-turn-round', text: combat.round > 0 ? `Round ${combat.round}` : 'Combat' }),
          el('span', { class: 'tm-turn-name', text: `${cur.name || 'Someone'}’s turn` }),
          next ? el('span', { class: 'tm-turn-next', text: `next: ${next.name || '?'}` }) : null
        );
        if (changed && !reduced) {
          e.turn.classList.remove('pulse');
          void e.turn.offsetWidth;
          e.turn.classList.add('pulse');
        }
      }
      e.init.replaceChildren();
      e.init.hidden = !e.showInit || !entries.length;
      if (!e.init.hidden) {
        for (const x of entries.slice(0, 14)) {
          const t = tokenOf(x.tokenId);
          const st = ctx.state.tokenStatus?.get?.(x.tokenId);
          const chip = el('span', { class: 'tm-chip', text: (x.name || '?').slice(0, 1).toUpperCase() });
          if (t?.image && /^\/uploads\/[A-Za-z0-9._-]+$/.test(t.image)) {
            chip.textContent = '';
            chip.style.backgroundImage = `url("${t.image}")`;
          } else if (t?.color && /^#[0-9a-f]{3,8}$/i.test(t.color)) chip.style.backgroundColor = t.color;
          e.init.append(
            el(
              'span',
              { class: `tm-init-entry${x.id === combat.turnId ? ' active' : ''}${st && st.max > 0 && st.hp <= 0 ? ' down' : ''}` },
              chip,
              el('span', { class: 'tm-init-name', text: x.name || 'Unknown' }),
              el('span', { class: 'tm-init-val', text: x.init === null || x.init === undefined ? '–' : String(x.init) })
            )
          );
        }
      }
    }
  }

  function renderIdentify() {
    const on = performance.now() < identifyUntil;
    const top = mapTopEdge(eff().rotation);
    for (const [edge, e] of edgeNodes) {
      e.id.hidden = !on;
      if (on) e.id.textContent = `This side: ${edge}${edge === top ? ' (top of the map)' : ''}`;
    }
  }
  socket.on('tablemode:identify', () => {
    identifyUntil = performance.now() + 6000;
    renderIdentify();
    setTimeout(renderIdentify, 6100);
  });

  function showRoll(msg) {
    const s = eff();
    if (!s.dice || !msg || msg.kind !== 'roll' || msg.hidden || !msg.roll || typeof msg.roll.total !== 'number') return;
    const r = msg.roll;
    const crit = r.crit === 'success' ? ' crit' : r.crit === 'fail' ? ' fumble' : '';
    const what = [msg.text, r.expression].filter(Boolean).join(' · ') + (r.crit === 'success' ? ' · Natural 20!' : r.crit === 'fail' ? ' · Natural 1' : '');
    for (const e of edgeNodes.values()) {
      const card = el(
        'div',
        { class: `tm-roll${crit}` },
        el('div', { class: 'tm-roll-total', text: String(r.total) }),
        el('div', { class: 'tm-roll-who', text: msg.author?.name || 'Roll' }),
        el('div', { class: 'tm-roll-what', text: what })
      );
      e.dice.prepend(card);
      while (e.dice.children.length > 2) e.dice.lastChild.remove();
      requestAnimationFrame(() => card.classList.add('show'));
      setTimeout(() => {
        card.classList.remove('show');
        setTimeout(() => card.remove(), 400);
      }, s.diceSeconds * 1000);
    }
  }
  bus.on('chat:message', showRoll);
  bus.on('chat:revealed', showRoll);

  // -------------------------------------------------------- calibration
  // Not calibrated + physical scale: say so (the view falls back to fit-to-screen).
  const notice = el('div', { class: 'tm-notice', hidden: true });
  overlay.append(notice);
  function renderNotice() {
    const s = eff();
    notice.hidden = hotseat || s.scaleMode !== 'physical' || !!ppiInfo().ppi;
    notice.textContent = 'Real-world scale needs calibrating: the GM enters the screen size, or press C here and match a credit card. Fitting the map to the screen meanwhile.';
  }

  let calib = null;
  function openCalibration() {
    if (calib || hotseat) return;
    const start = localPpi ?? ppiInfo().ppi ?? 96;
    let cardPx = Math.round(start * CARD_WIDTH_IN);
    const card = el('div', { class: 'tm-card' }, el('span', { text: 'Credit card' }));
    const inch = el('div', { class: 'tm-inch', title: 'One inch' });
    const readout = el('p', { class: 'tm-calib-read' });
    const slider = el('input', { type: 'range', min: Math.ceil(PPI_RANGE[0] * CARD_WIDTH_IN), max: Math.floor(Math.min(PPI_RANGE[1] * CARD_WIDTH_IN, window.innerWidth * 0.9)), step: 1, value: cardPx, 'aria-label': 'Card width on screen' });
    const draw = () => {
      card.style.width = `${cardPx}px`;
      card.style.height = `${(cardPx * CARD_HEIGHT_IN) / CARD_WIDTH_IN}px`;
      const ppi = ppiFromCard(cardPx);
      inch.style.width = inch.style.height = `${ppi}px`;
      slider.value = String(cardPx);
      readout.textContent = `${ppi.toFixed(1)} px per inch · the square is 1 inch`;
    };
    const nudge = (d) => {
      cardPx = Math.max(Number(slider.min), Math.min(Number(slider.max), cardPx + d));
      draw();
    };
    slider.addEventListener('input', () => {
      cardPx = Number(slider.value);
      draw();
    });
    const close = () => {
      calib?.remove();
      calib = null;
      window.removeEventListener('keydown', keys, true);
    };
    const saveIt = () => {
      localPpi = ppiFromCard(cardPx);
      writeNum(PPI_KEY, localPpi);
      close();
      applyLayout();
      renderNotice();
      wake(true);
      report(true);
    };
    const keys = (ev) => {
      if (ev.key === 'ArrowRight' || ev.key === '+' || ev.key === '=') nudge(ev.shiftKey ? 10 : 1);
      else if (ev.key === 'ArrowLeft' || ev.key === '-') nudge(ev.shiftKey ? -10 : -1);
      else if (ev.key === 'Enter') saveIt();
      else if (ev.key === 'Escape') close();
      else return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
    };
    window.addEventListener('keydown', keys, true);
    const btn = (text, onclick, cls = 'btn') => el('button', { class: `${cls} tm-big`, type: 'button', text, onclick });
    calib = el(
      'div',
      { class: 'tm-calib', role: 'dialog', 'aria-label': 'Calibrate the screen size', 'data-no-board-keys': '' },
      el('div', { class: 'tm-calib-box' },
        el('h2', { text: 'Calibrate real-world size' }),
        el('p', { text: 'Hold a credit card (or any bank / ID card) against the screen and resize the outline until it matches the card exactly. Then 1 grid square = 1 inch, so miniatures fit.' }),
        el('div', { class: 'tm-calib-stage' }, card, inch),
        el('div', { class: 'tm-calib-row' }, btn('−', () => nudge(-1)), slider, btn('+', () => nudge(1))),
        readout,
        el('div', { class: 'tm-calib-row' },
          btn('Save', saveIt, 'btn btn-primary'),
          btn('Cancel', close),
          localPpi ? btn('Forget calibration', () => {
            localPpi = null;
            writeNum(PPI_KEY, null);
            close();
            applyLayout();
            renderNotice();
            wake(true);
            report(true);
          }, 'btn btn-ghost') : null)
      )
    );
    body.append(calib);
    draw();
  }
  // The gear only shows while a mouse moves (no chrome otherwise).
  const gear = el('button', { class: 'tm-gear', type: 'button', 'aria-label': 'Calibrate screen size', title: 'Calibrate (C)', text: '⚙', hidden: true, onclick: openCalibration });
  overlay.append(gear);
  let gearTimer = 0;
  window.addEventListener('pointermove', (ev) => {
    if (hotseat || ev.pointerType === 'touch') return;
    gear.hidden = false;
    clearTimeout(gearTimer);
    gearTimer = setTimeout(() => (gear.hidden = true), 2500);
  });
  window.addEventListener('keydown', (ev) => {
    if (calib) return;
    if (hotseat && (ev.key === 'Escape' || ((ev.key === 'h' || ev.key === 'H') && !ev.ctrlKey && !ev.metaKey && !ev.altKey))) {
      window.parent?.postMessage({ type: 'tablemode:hotseat:exit' }, location.origin);
      ev.preventDefault();
    } else if (!hotseat && (ev.key === 'c' || ev.key === 'C') && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
      openCalibration();
      ev.preventDefault();
    }
  });

  // -------------------------------------------------------------- camera
  // The camera eases to cameraTarget(); with real-world scale it only moves when
  // the target leaves the central 70 % of the view (minis on the glass stay put).
  let raf = 0;
  let last = 0;
  let force = true;
  let manual = false; // hot-seat: the GM's pan/zoom or a received view wins
  function wake(again = false) {
    if (again) force = true;
    if (!raf) {
      last = performance.now();
      raf = requestAnimationFrame(step);
    }
  }
  function currentRect() {
    const v = board.view;
    const c = board.toWorld(board.size.w / 2, board.size.h / 2);
    return visibleWorldRect({ x: c.x, y: c.y, scale: v.scale, w: board.size.w, h: board.size.h });
  }
  let goal = null;
  function step(now) {
    raf = 0;
    const dt = Math.min(100, now - last);
    last = now;
    if (ctx.state.cinematic?.playing || manual) return;
    const t = cameraTarget({
      settings: eff(),
      tokens: ctx.state.tokens?.values?.() ?? [],
      players: ctx.players,
      combat,
      mapId: mapId(),
      bounds: board.bounds,
      gridSize: gridSize(),
      view: board.size,
      ppi: hotseat ? null : ppiInfo().ppi,
    });
    if (!t) return;
    const v = board.view;
    const scaleSame = Math.abs(v.scale - t.scale) / t.scale < 0.002;
    if (!force && !goal && scaleSame && (t.mode === 'party' || t.mode === 'turn') && insideDeadZone(currentRect(), t.rect)) return;
    force = false;
    goal = t;
    const cx = (board.size.w / 2 - v.x) / v.scale;
    const cy = (board.size.h / 2 - v.y) / v.scale;
    const k = reduced ? 1 : 1 - Math.exp(-dt / 280);
    const ns = Math.exp(Math.log(v.scale) + (Math.log(t.scale) - Math.log(v.scale)) * k);
    const nx = cx + (t.x - cx) * k;
    const ny = cy + (t.y - cy) * k;
    const settled = Math.abs(nx - t.x) * ns < 0.5 && Math.abs(ny - t.y) * ns < 0.5 && Math.abs(ns - t.scale) / t.scale < 0.002;
    v.scale = settled ? t.scale : ns;
    board.centerOn(settled ? t.x : nx, settled ? t.y : ny);
    if (!settled) raf = requestAnimationFrame(step);
    else {
      goal = null;
      report();
    }
  }
  const onWorld = () => {
    refreshParty();
    wake();
  };
  for (const ev of ['token:moved', 'token:added', 'token:removed', 'token:updated', 'tokens:diff']) socket.on(ev, onWorld);
  socket.on('tokens:state', () => setTimeout(() => {
    refreshParty();
    renderCombat();
    wake(true);
  }, 0));
  socket.on('initiative:state', (s) => {
    combat = s && typeof s === 'object' ? s : null;
    renderCombat();
    wake(eff().camera === 'turn');
  });
  bus.on('room:presence', () => {
    refreshParty();
    board.requestRender('tokens');
    wake();
  });
  bus.on('map:changed', () => setTimeout(() => wake(true), 60));
  bus.on('board:image', () => wake(true));
  bus.on('cinematic:playing', (e) => !e?.playing && wake(true));

  socket.on('tablemode:state', ({ settings: s } = {}) => {
    const prevRot = settings.rotation;
    settings = normalizeSettings(s);
    if (prevRot !== settings.rotation) applyLayout();
    else renderEdges();
    renderNotice();
    board.requestRender('tokens');
    wake(true);
    report(true);
  });

  // Hot-seat: the GM's page passes its view in; local pan/zoom then stays put.
  let hsView = null;
  function applyHsView() {
    board.view.scale = hsView.scale;
    board.centerOn(hsView.x, hsView.y);
  }
  if (hotseat) {
    window.addEventListener('message', (ev) => {
      if (ev.origin !== location.origin || ev.source !== window.parent) return;
      const d = ev.data;
      if (d?.type === 'tablemode:view' && [d.x, d.y, d.scale].every(Number.isFinite)) {
        manual = true;
        hsView = { x: d.x, y: d.y, scale: Math.min(8, Math.max(0.05, d.scale)) };
        applyHsView();
      } else if (d?.type === 'tablemode:follow') {
        manual = false;
        wake(true);
      }
    });
    // Ask for the GM's view once this page can apply it (the frame's load event is too early).
    window.parent?.postMessage({ type: 'tablemode:hotseat:ready' }, location.origin);
    // The maps module fits the view when the image arrives: put the GM's view back until the user pans.
    bus.on('board:image', () => hsView && applyHsView());
    const userMoved = () => {
      manual = true;
      hsView = null;
    };
    board.canvas.addEventListener('pointerdown', userMoved);
    board.canvas.addEventListener('wheel', userMoved, { passive: true });
  }

  // -------------------------------------------------------------- report
  // Metrics for the GM panel and the footprint on the GM's map (memory only on the server).
  let reportTimer = 0;
  let lastReport = '';
  function report(now = false) {
    clearTimeout(reportTimer);
    reportTimer = setTimeout(() => {
      const { ppi, source } = ppiInfo();
      const r = currentRect();
      const payload = { w: window.innerWidth, h: window.innerHeight, ppi: hotseat ? null : ppi, source: hotseat ? null : source, hotseat, view: r };
      const key = JSON.stringify(payload);
      if (key === lastReport) return;
      lastReport = key;
      socket.request('tablemode:report', payload).catch(() => {});
    }, now ? 50 : 600);
  }
  bus.on('board:view', () => report());
  bus.on('connection:restored', () => {
    lastReport = '';
    report(true);
  });

  applyLayout();
  renderNotice();
  refreshParty();
  wake(true);
}

// ====================================================================== GM
function gmControls(ctx) {
  const { el, ui, socket, bus, board } = ctx;
  let settings = normalizeSettings(DEFAULTS);
  let displays = [];
  let invites = [];
  const call = async (event, data) => {
    try {
      return await socket.request(event, data);
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
      return null;
    }
  };
  const set = (patch) => call('tablemode:set', patch);

  // ---------------------------------------------------------- the link
  const linkInvite = () => invites.find((i) => i.label === LINK_LABEL) ?? null;
  async function ensureInvite() {
    const have = linkInvite();
    if (have) return have;
    const res = await call('spectator:invite:create', { label: LINK_LABEL, max: 0 });
    return res?.invite ?? null;
  }
  const displayUrl = (inv, q = '') => `${location.origin}/tabledisplay.html${q}#watch=${inv.token}`;
  socket.on('spectator:state', (s) => {
    invites = Array.isArray(s?.invites) ? s.invites : [];
    renderLink();
  });

  // Register the panel: its own tab in the "Table" section of the side-panel navigation
  // (core/nav-logic.js: unlisted tabs pass group/keywords/roles themselves).
  ui.tab('tablemode', {
    label: 'Table display', order: 35, group: 'table', roles: ['gm'],
    keywords: 'tv projector physical table in person minis miniatures hot-seat display screen calibrate rotate',
  });
  ui.command?.({ id: 'tablemode-hotseat', label: 'Hot-seat: show the party’s view on this screen', keywords: 'hide gm stuff table display tv', roles: ['gm'], context: 'Table display', keys: 'Shift+H', run: () => toggleHotseat() });
  ui.shortcut?.({ id: 'tablemode-hotseat', keys: 'Shift+H', label: 'Hot-seat: the party’s view on this screen (Esc exits)', roles: ['gm'], order: 60 });
  const linkBody = ui.section('tablemode', { id: 'tablemode-link', order: 10, title: 'Table display (TV / projector)' });
  const linkInfo = el('p', { class: 'hint' });
  const copyBtn = el('button', { class: 'btn btn-sm btn-primary', type: 'button', text: 'Copy display link' });
  const openBtn = el('button', { class: 'btn btn-sm', type: 'button', text: 'Open here' });
  const identifyBtn = el('button', { class: 'btn btn-sm', type: 'button', text: 'Show sides on TV', title: 'Each table side shows its name on the display for a few seconds' });
  const hotseatBtn = el('button', { class: 'btn btn-sm', type: 'button', text: 'Hot-seat: hide GM stuff (Shift+H)', title: 'Show the party’s view full screen on this device' });
  const displaysList = el('ul', { class: 'list tm-displays' });
  copyBtn.addEventListener('click', async () => {
    const inv = await ensureInvite();
    if (!inv) return;
    const url = displayUrl(inv);
    try {
      await navigator.clipboard.writeText(url);
      ui.toast('Table display link copied: open it on the TV’s browser, full screen (F11)', { type: 'success', ms: 6000 });
    } catch {
      ui.toast(`Table display link: ${url}`, { ms: 15000 });
    }
  });
  openBtn.addEventListener('click', async () => {
    const inv = await ensureInvite();
    if (inv) window.open(displayUrl(inv), '_blank', 'noopener');
  });
  identifyBtn.addEventListener('click', () => call('tablemode:identify', {}));
  hotseatBtn.addEventListener('click', () => toggleHotseat());
  linkBody.append(
    el('p', { class: 'hint', text: 'For groups at one physical table: open this link on a TV or projector (laid flat or on the wall). Players join on their phones as usual; you control the TV from here. The display is read-only and shows what the party sees together.' }),
    el('div', { class: 'tm-row' }, copyBtn, openBtn, identifyBtn),
    linkInfo,
    el('h4', { class: 'tm-sub', text: 'Connected displays' }),
    displaysList,
    el('div', { class: 'tm-row' }, hotseatBtn)
  );
  function renderLink() {
    const inv = linkInvite();
    linkInfo.textContent = inv
      ? `Uses the spectator link “${LINK_LABEL}” (revoke it under Spectators to cut off every display).`
      : 'The first copy creates a spectator link labelled “Table display”.';
  }
  function renderDisplays() {
    ui.clear(displaysList);
    const tvs = displays.filter((d) => !d.hotseat);
    if (!tvs.length) displaysList.append(el('li', { class: 'hint', text: 'No display connected.' }));
    for (const d of tvs) {
      const scale = d.ppi ? `${d.ppi.toFixed(0)} px/in (${d.source === 'card' ? 'card calibration' : 'screen size'})` : 'not calibrated';
      displaysList.append(el('li', { class: 'tm-display' }, el('strong', { text: `Display ${d.id.slice(0, 4)}` }), ` · ${d.w}×${d.h} · ${scale}`));
    }
  }
  renderLink();
  renderDisplays();

  // ------------------------------------------------------------ camera
  const camBody = ui.section('tablemode', { id: 'tablemode-camera', order: 20, title: 'What the TV shows' });
  const camSel = select([['party', 'Follow the party'], ['turn', 'Follow the active turn'], ['region', 'Fixed area'], ['map', 'Whole map']], settings.camera);
  camSel.addEventListener('change', () => set({ camera: camSel.value }));
  const regionBtn = el('button', { class: 'btn btn-sm', type: 'button', text: 'Fixed area = my view', title: 'The TV shows (centres on) what you see now' });
  regionBtn.addEventListener('click', () => {
    const tl = board.toWorld(0, 0);
    set({ region: 'view', x: tl.x, y: tl.y, w: board.size.w / board.view.scale, h: board.size.h / board.view.scale });
  });
  const footBox = el('input', { type: 'checkbox', checked: readNum(FOOTPRINT_KEY) !== 2 });
  footBox.addEventListener('change', () => {
    writeNum(FOOTPRINT_KEY, footBox.checked ? 1 : 2);
    board.requestRender('tablemode-footprint');
  });
  const rotRow = el('div', { class: 'tm-row tm-rot', role: 'group', 'aria-label': 'Rotation' });
  const rotBtns = ROTATIONS.map((r) => {
    const b = el('button', { class: 'btn btn-sm', type: 'button', text: `${r}°`, 'aria-pressed': 'false', onclick: () => set({ rotation: r }) });
    rotRow.append(b);
    return b;
  });
  camBody.append(
    ui.field('Camera', camSel),
    el('div', { class: 'tm-row' }, regionBtn),
    el('label', { class: 'tm-check' }, footBox, ' Show the TV’s area on my map'),
    ui.field('Rotate the map', rotRow, 'Turn the map so the players around the table read it the right way up.')
  );

  // ------------------------------------------------------------- scale
  const scaleBody = ui.section('tablemode', { id: 'tablemode-scale', order: 30, title: 'Real-world scale' });
  const scaleSel = select([['physical', '1 square = real inches (minis)'], ['fit', 'Fit to screen']], settings.scaleMode);
  scaleSel.addEventListener('change', () => set({ scaleMode: scaleSel.value }));
  const inchIn = el('input', { class: 'input', type: 'number', min: 0.5, max: 3, step: 0.25, value: settings.inchesPerCell, 'aria-label': 'Inches per grid square' });
  inchIn.addEventListener('change', () => set({ inchesPerCell: Number(inchIn.value) || 1 }));
  const diagIn = el('input', { class: 'input', type: 'number', min: 0, max: 200, step: 0.5, placeholder: 'e.g. 55', 'aria-label': 'Screen diagonal in inches' });
  diagIn.addEventListener('change', () => set({ diagonal: Number(diagIn.value) || 0 }));
  const presets = el('div', { class: 'tm-row' }, ...[32, 43, 50, 55, 65, 75].map((d) => el('button', { class: 'btn btn-sm btn-ghost', type: 'button', text: `${d}″`, onclick: () => set({ diagonal: d }) })));
  const scaleInfo = el('p', { class: 'hint' });
  scaleBody.append(
    ui.field('Scale', scaleSel),
    ui.field('Inches per square', inchIn, '1 inch = standard 25–28 mm miniature bases.'),
    ui.field('Screen diagonal (inches)', diagIn, 'As sold (e.g. a 55″ TV). Or press C on the display and match a credit card: that wins over the diagonal.'),
    presets,
    scaleInfo
  );

  // ---------------------------------------------------------- overlays
  const ovBody = ui.section('tablemode', { id: 'tablemode-overlays', order: 40, title: 'Table sides & overlays' });
  const edgeBoxes = EDGES.map((edge) => {
    const box = el('input', { type: 'checkbox' });
    box.addEventListener('change', () => set({ edges: edgeBoxes.filter((x) => x.box.checked).map((x) => x.edge) }));
    return { edge, box, node: el('label', { class: 'tm-check' }, box, ` ${edge[0].toUpperCase()}${edge.slice(1)}`) };
  });
  const flag = (key, label) => {
    const box = el('input', { type: 'checkbox' });
    box.addEventListener('change', () => set({ [key]: box.checked }));
    return { key, box, node: el('label', { class: 'tm-check' }, box, ` ${label}`) };
  };
  const flags = [flag('turn', 'Big turn banner'), flag('dice', 'Dice results'), flag('init', 'Initiative'), flag('mirrorInit', 'Mirror initiative on every side')];
  const minisSel = select([['off', 'Show all tokens'], ['party', 'Hide party tokens (players use minis)'], ['all', 'Hide all tokens (minis for everything)']], settings.minis);
  minisSel.addEventListener('change', () => set({ minis: minisSel.value }));
  const diceSec = el('input', { class: 'input', type: 'number', min: 2, max: 30, step: 1, 'aria-label': 'Seconds a roll stays' });
  diceSec.addEventListener('change', () => set({ diceSeconds: Number(diceSec.value) || 6 }));
  ovBody.append(
    el('p', { class: 'hint', text: 'Sides where players sit get the turn banner and dice results facing them.' }),
    el('div', { class: 'tm-grid' }, ...edgeBoxes.map((x) => x.node)),
    el('div', { class: 'tm-grid' }, ...flags.map((f) => f.node)),
    ui.field('Miniatures', minisSel),
    ui.field('Roll stays on screen (s)', diceSec)
  );

  function renderSettings() {
    camSel.value = settings.camera;
    regionBtn.classList.toggle('btn-primary', settings.camera === 'region');
    rotBtns.forEach((b, i) => {
      const on = ROTATIONS[i] === settings.rotation;
      b.setAttribute('aria-pressed', String(on));
      b.classList.toggle('btn-primary', on);
    });
    scaleSel.value = settings.scaleMode;
    if (document.activeElement !== inchIn) inchIn.value = String(settings.inchesPerCell);
    if (document.activeElement !== diagIn) diagIn.value = settings.diagonal ? String(settings.diagonal) : '';
    for (const x of edgeBoxes) x.box.checked = settings.edges.includes(x.edge);
    for (const f of flags) f.box.checked = !!settings[f.key];
    minisSel.value = settings.minis;
    if (document.activeElement !== diceSec) diceSec.value = String(settings.diceSeconds);
    const g = ctx.state.map?.grid?.size || 70;
    const tv = displays.find((d) => !d.hotseat && d.w && d.h);
    let info = '';
    if (settings.diagonal && tv) {
      const ppi = ppiFromDiagonal(settings.diagonal, tv.w, tv.h);
      if (ppi) info = `A ${settings.diagonal}″ screen at ${tv.w}×${tv.h} shows about ${Math.floor(tv.w / (ppi * settings.inchesPerCell))} × ${Math.floor(tv.h / (ppi * settings.inchesPerCell))} squares.`;
    } else if (tv?.ppi) {
      const sc = physicalScale({ ppi: tv.ppi, inchesPerCell: settings.inchesPerCell, gridSize: g });
      info = `The display shows about ${Math.floor(tv.w / (sc * g))} × ${Math.floor(tv.h / (sc * g))} squares (${cellInches({ scale: sc, ppi: tv.ppi, gridSize: g }).toFixed(2)}″ each).`;
    }
    scaleInfo.textContent = info;
    scaleInfo.hidden = !info;
  }

  socket.on('tablemode:state', ({ settings: s } = {}) => {
    settings = normalizeSettings(s);
    renderSettings();
    board.requestRender('tablemode-footprint');
  });
  socket.on('tablemode:displays', ({ displays: d } = {}) => {
    displays = Array.isArray(d) ? d : [];
    renderDisplays();
    renderSettings();
    board.requestRender('tablemode-footprint');
  });
  renderSettings();

  // --------------------------------------------- footprint on the GM's map
  board.addLayer({
    id: 'tablemode-footprint',
    z: 86,
    draw(g, b) {
      if (!footBox.checked) return;
      const mid = ctx.state.map?.active?.id ?? null;
      const px = 1 / b.view.scale;
      g.save();
      g.lineWidth = 2 * px;
      if (settings.camera === 'region' && settings.region && settings.region.mapId === mid) {
        const r = settings.region;
        g.setLineDash([]);
        g.strokeStyle = 'rgba(243, 215, 122, 0.55)';
        g.strokeRect(r.x, r.y, r.w, r.h);
      }
      g.setLineDash([10 * px, 6 * px]);
      g.font = `${13 * px}px system-ui, sans-serif`;
      for (const d of displays) {
        if (d.hotseat || !d.view || d.mapId !== mid) continue;
        const v = d.view;
        g.strokeStyle = 'rgba(120, 200, 255, 0.9)';
        g.strokeRect(v.x, v.y, v.w, v.h);
        g.fillStyle = 'rgba(120, 200, 255, 0.95)';
        g.fillText(`TV ${d.id.slice(0, 4)}`, v.x + 6 * px, v.y + 16 * px);
      }
      g.restore();
    },
  });
  bus.on('map:changed', () => board.requestRender('tablemode-footprint'));

  // -------------------------------------------------------------- hot-seat
  // The party's view full screen on this device: the display page (a spectator
  // connection) in a frame, kept loaded after the first use so toggling is instant.
  let frameHost = null;
  let frame = null;
  let hotseatOn = false;
  async function toggleHotseat(on = !hotseatOn) {
    if (on === hotseatOn) return;
    if (on) {
      const inv = await ensureInvite();
      if (!inv) return;
      if (!frameHost) {
        frame = el('iframe', { class: 'tm-hotseat-frame', title: 'Party view', src: displayUrl(inv, '?hotseat=1') });
        const exit = el('button', { class: 'tm-hotseat-exit', type: 'button', text: 'GM', title: 'Back to the GM view (H or Esc)', 'aria-label': 'Close the party view', onclick: () => toggleHotseat(false) });
        frameHost = el('div', { class: 'tm-hotseat', 'data-no-board-keys': '', hidden: true }, frame, exit);
        document.body.append(frameHost);
      }
      frameHost.hidden = false;
      hotseatOn = true;
      document.body.classList.add('tm-hotseat-on');
      postView();
      setTimeout(() => frame.focus(), 50);
    } else {
      hotseatOn = false;
      if (frameHost) frameHost.hidden = true;
      document.body.classList.remove('tm-hotseat-on');
      board.canvas.focus?.();
    }
    hotseatBtn.classList.toggle('btn-primary', hotseatOn);
    actionBtn?.classList.toggle('active', hotseatOn);
  }
  function postView() {
    if (!frame?.contentWindow) return;
    const c = board.toWorld(board.size.w / 2, board.size.h / 2);
    frame.contentWindow.postMessage({ type: 'tablemode:view', x: c.x, y: c.y, scale: board.view.scale }, location.origin);
  }
  window.addEventListener('message', (ev) => {
    if (ev.origin !== location.origin || ev.source !== frame?.contentWindow) return;
    if (ev.data?.type === 'tablemode:hotseat:exit') toggleHotseat(false);
    else if (ev.data?.type === 'tablemode:hotseat:ready') postView();
  });
  window.addEventListener('keydown', (ev) => {
    if (hotseatOn && ev.key === 'Escape') {
      toggleHotseat(false);
      ev.preventDefault();
      return;
    }
    // Shift+H (plain H opens Handouts). While hot-seat is on, H alone also exits.
    if (ev.key !== 'h' && ev.key !== 'H') return;
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (!ev.shiftKey && !hotseatOn) return;
    if (!hotseatOn && !ctx.keys.isBoardShortcutAllowed(ev)) return;
    ev.preventDefault();
    ev.stopPropagation(); // the key is ours: Handouts' plain-H listener must not also fire
    toggleHotseat();
  }, { capture: true });
  const actionBtn = ui.action?.({ id: 'tablemode-hotseat', icon: '♜', title: 'Hot-seat: show the party’s view on this screen (Shift+H)', onClick: () => toggleHotseat(), order: 80 });

  function select(opts, value) {
    const node = el('select', { class: 'input' }, ...opts.map(([v, t]) => el('option', { value: v, text: t })));
    node.value = opts.some(([v]) => v === value) ? value : opts[0][0];
    return node;
  }
}
