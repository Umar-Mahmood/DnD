// Accessibility (F-023): screen-reader play and display preferences.
//
//  - Live regions: ctx.ui.announce(text, { urgent }) for every module. Chat
//    messages and rolls are read once they are on screen (after the 3D dice
//    reveal, and only what this player was sent), turns ("Your turn: Aria"),
//    token moves, and tokens coming into view.
//  - Play > Board list: the tokens this player can see, grouped by distance
//    from their token, with HP in words, conditions and grid coordinates
//    (square / hex / gridless); keyboard movement with announcements and
//    "blocked by a wall" feedback, typed "Move to C5", targeting and attacks.
//  - The scene description the GM writes (server module a11y), read at the
//    top of the list and when the scene changes.
//  - Table > Settings > Accessibility: high contrast, text size, readable
//    font, reduced motion, colour-blind-safe palette, what gets announced
//    (stored per browser by /js/a11y-boot.js).
//  - Floating windows: focus moves in when you open one and back to where you
//    were when it closes; their headers stop posing as page banners.
//
// Loads first (index.json) so ctx.state.a11y and ctx.ui.announce exist for
// every other module. Shared hook: ctx.state.a11y = { prefs(), palette(),
// hpColors(frac), tempColor(), conditionColor(c), safeColor(c), announce }.

import {
  boardList, describeRow, coordLabel, parseCoord, stepTarget, MOVE_KEYS, hexKeyHelp, keyName,
  turnAnnouncement, speakable, hpColors, tempHpColor, conditionColor, safeColor, DESCRIPTION_MAX,
} from './a11y-logic.js';
import { gridType, GRID_TYPE_LABELS } from './hex-geometry.js';

const BOOT = () => window.rollhavenA11y ?? null;

export function init(ctx) {
  const { el, ui, socket, bus, board } = ctx;
  ui.stylesheet('/css/modules/a11y.css');
  const prefs = () => BOOT()?.get() ?? { contrast: 'normal', scale: 1, font: 'default', motion: 'auto', palette: 'default', announce: { chat: true, rolls: true, turns: true, moves: true } };
  const palette = () => prefs().palette;

  // ------------------------------------------------------------- live regions
  // Two polite regions used in turn (a repeated identical message is still
  // read) and one assertive region for "your turn" and refused moves.
  const politeA = el('div', { class: 'sr-only', 'aria-live': 'polite', 'aria-atomic': 'true', id: 'a11y-live-a' });
  const politeB = el('div', { class: 'sr-only', 'aria-live': 'polite', 'aria-atomic': 'true', id: 'a11y-live-b' });
  const urgentRegion = el('div', { class: 'sr-only', 'aria-live': 'assertive', 'aria-atomic': 'true', id: 'a11y-live-urgent' });
  document.body.append(politeA, politeB, urgentRegion);
  let flip = false;
  const history = []; // last announcements, shown in the Board list ("Recent")
  function announce(text, { urgent = false } = {}) {
    const msg = speakable(text, 400);
    if (!msg) return;
    history.unshift({ t: Date.now(), text: msg });
    history.length = Math.min(history.length, 12);
    renderRecent();
    const region = urgent ? urgentRegion : (flip = !flip) ? politeA : politeB;
    const other = region === politeA ? politeB : politeA;
    if (!urgent) other.textContent = '';
    region.textContent = '';
    // A short delay lets screen readers notice the change from empty.
    setTimeout(() => (region.textContent = msg), 60);
  }
  ui.announce = announce;
  ctx.state.a11y = {
    prefs,
    palette,
    hpColors: (frac) => hpColors(frac, palette()),
    tempColor: () => tempHpColor(palette()),
    conditionColor: (c) => conditionColor(c, palette()),
    safeColor: (c) => safeColor(c, palette()),
    announce,
  };
  BOOT()?.on(() => {
    board.requestRender();
    renderPrefs();
  });

  // ------------------------------------------------------------- skip links + board name
  const skip = el(
    'nav',
    { class: 'skip-links', 'aria-label': 'Skip links' },
    el('a', { class: 'skip-link', href: '#tab-panels', onclick: (ev) => { ev.preventDefault(); focusPanel(); } }, 'Skip to side panel'),
    el('a', { class: 'skip-link', href: '#tab-panel-boardlist', onclick: (ev) => { ev.preventDefault(); openList(); } }, 'Skip to board list (Shift+B)'),
    el('a', { class: 'skip-link', href: '#tab-panel-chat', onclick: (ev) => { ev.preventDefault(); ui.activate('chat'); setTimeout(() => document.querySelector('.chat-input')?.focus(), 0); } }, 'Skip to chat')
  );
  document.body.prepend(skip);
  function focusPanel() {
    document.body.classList.remove('panel-collapsed');
    const t = document.querySelector('.nav-chip[aria-selected="true"]') ?? document.querySelector('#tabs button:not([hidden])');
    t?.focus();
  }
  const boardEl = document.querySelector('#board');
  const boardDesc = el('p', { class: 'sr-only', id: 'a11y-board-desc', text: 'The map is drawn on a canvas. Press Shift+B for the Board list: every token you can see, with keyboard movement.' });
  boardEl?.append(boardDesc);
  boardEl?.setAttribute('aria-describedby', boardDesc.id);
  if (board.canvas) {
    board.canvas.setAttribute('role', 'img');
    board.canvas.setAttribute('aria-label', 'Battle map');
  }

  // ------------------------------------------------------------- floating windows
  // Focus in on open (when the user opened it), back to the opener on close.
  let lastInput = 0;
  window.addEventListener('pointerdown', () => (lastInput = performance.now()), true);
  window.addEventListener('keydown', () => (lastInput = performance.now()), true);
  const openers = new WeakMap();
  const watched = new Set();
  function adoptWindow(w) {
    if (watched.has(w)) return;
    watched.add(w);
    for (const h of w.querySelectorAll('header')) if (!h.hasAttribute('role')) h.setAttribute('role', 'none');
    if (!w.hasAttribute('role')) w.setAttribute('role', 'dialog');
    if (!w.hasAttribute('aria-label') && !w.hasAttribute('aria-labelledby')) {
      const title = w.querySelector('h1, h2, h3, [class*="title"]');
      if (title) {
        title.id ||= `a11y-wt-${Math.random().toString(36).slice(2, 9)}`;
        w.setAttribute('aria-labelledby', title.id);
      }
    }
    const active = document.activeElement;
    if (active && active !== document.body && !w.contains(active)) openers.set(w, active);
    const userOpened = performance.now() - lastInput < 1500;
    if (userOpened && !w.contains(document.activeElement) && !ctx.keys.isTyping()) {
      setTimeout(() => {
        if (!w.isConnected || w.contains(document.activeElement)) return;
        const target = w.querySelector('[autofocus], input:not([type=hidden]):not([disabled]), textarea, select, button:not([disabled]), [tabindex="0"]');
        if (!w.hasAttribute('tabindex')) w.setAttribute('tabindex', '-1');
        (target ?? w).focus({ preventScroll: true });
      }, 30);
    }
  }
  function releaseWindow(w) {
    if (!watched.has(w)) return;
    watched.delete(w);
    const opener = openers.get(w);
    const lost = !document.activeElement || document.activeElement === document.body || !document.activeElement.isConnected;
    if (opener?.isConnected && lost) opener.focus({ preventScroll: true });
  }
  new MutationObserver((records) => {
    for (const r of records) {
      if (r.type === 'attributes' && r.target.hasAttribute?.('data-floating-window')) adoptWindow(r.target);
      for (const n of r.addedNodes ?? []) if (n.nodeType === 1 && n.hasAttribute('data-floating-window')) adoptWindow(n);
      for (const n of r.removedNodes ?? []) if (n.nodeType === 1) for (const w of [...watched]) if (w === n || n.contains(w)) releaseWindow(w);
      if (r.type === 'attributes' && r.attributeName === 'hidden' && r.target.hidden && watched.has(r.target)) releaseWindow(r.target);
    }
  }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-floating-window', 'hidden'] });

  // ------------------------------------------------------------- announcements: chat & rolls
  let syncedAt = 0;
  bus.on('room:joined', () => (syncedAt = performance.now()));
  const isRollish = (m) => m.kind === 'roll' || m.kind === 'card';
  bus.on('chat:message', (msg) => {
    if (!msg || performance.now() - syncedAt < 1500) return; // history, not news
    const a = prefs().announce;
    if (isRollish(msg) ? !a.rolls : !a.chat) return;
    if (!isRollish(msg) && msg.author?.id === ctx.me?.id) return; // you know what you typed
    if (msg.kind === 'system' && msg.ephemeral && msg.author?.id === ctx.me?.id) return;
    sayMessage(msg.id, 0);
  });
  bus.on('chat:revealed', (msg) => msg && prefs().announce.rolls && sayMessage(msg.id, 0, 'Revealed: '));
  // Read what is on screen, once the dice animation (dice3d-pending) is over.
  function sayMessage(id, tries, prefix = '') {
    const li = document.querySelector(`.chat-log li[data-id="${CSS.escape(String(id))}"]`);
    if (!li) return tries < 10 && setTimeout(() => sayMessage(id, tries + 1, prefix), 100);
    if (li.classList.contains('dice3d-pending') && tries < 80) return setTimeout(() => sayMessage(id, tries + 1, prefix), 100);
    const clone = li.cloneNode(true);
    for (const n of clone.querySelectorAll('time, button, [aria-hidden="true"], .sr-skip')) n.remove();
    const label = li.getAttribute('aria-label');
    announce(`${prefix}${label ? `${label}: ` : ''}${clone.textContent}`);
  }

  // ------------------------------------------------------------- announcements: turns
  let initState = null;
  socket.on('initiative:state', (s) => {
    const prev = initState;
    initState = s;
    if (!prev || !prefs().announce.turns) return; // first state on join: no news
    const say = turnAnnouncement(prev, s, { meId: ctx.me?.id, ownerOf: (id) => tokens().get(id)?.ownerId ?? null });
    if (say) announce(say.text, { urgent: say.urgent });
  });

  // ------------------------------------------------------------- announcements: tokens in view
  const tokens = () => ctx.state.tokens ?? new Map();
  const grid = () => ctx.state.map?.grid ?? { type: 'square', size: 70, offsetX: 0, offsetY: 0, snap: true };
  const mapId = () => ctx.state.map?.active?.id ?? null;
  const onMap = () => [...tokens().values()].filter((t) => t.mapId === mapId());
  let arrived = [];
  let arriveTimer = null;
  function noteArrival(ids) {
    if (!prefs().announce.moves || performance.now() - syncedAt < 3000) return;
    arrived.push(...ids);
    clearTimeout(arriveTimer);
    arriveTimer = setTimeout(() => {
      const names = [...new Set(arrived)].map((id) => tokens().get(id)).filter((t) => t && t.mapId === mapId() && t.ownerId !== ctx.me?.id).map((t) => t.name);
      arrived = [];
      if (!names.length) return;
      announce(names.length === 1 ? `${names[0]} came into view.` : `${names.length} tokens came into view: ${names.slice(0, 6).join(', ')}.`);
    }, 500);
  }
  socket.on('token:added', (t) => {
    noteArrival([t.id]);
    renderLater();
  });
  socket.on('tokens:diff', ({ added = [] } = {}) => {
    noteArrival(added.map((t) => t.id));
    renderLater();
  });
  for (const ev of ['token:moved', 'token:removed', 'token:updated', 'tokens:state', 'tokenstatus:updated', 'tokenstatus:many', 'tokenstatus:state', 'tokenstatus:removed']) socket.on(ev, () => renderLater());

  // ------------------------------------------------------------- scene description
  let description = { mapId: null, text: '' };
  let lastSpokenScene = null;
  socket.on('a11y:description', (d) => {
    if (!d) return;
    if (d.mapId && mapId() && d.mapId !== mapId()) return; // a GM previewing another scene
    description = { mapId: d.mapId ?? null, text: d.text ?? '' };
    renderScene();
  });
  bus.on('map:changed', () => {
    const id = mapId();
    if (id !== description.mapId) {
      description = { mapId: id, text: '' };
      if (id) socket.request('a11y:get', {}).then((d) => {
        if (d?.mapId === mapId()) {
          description = { mapId: d.mapId, text: d.text ?? '' };
          renderScene();
          speakScene();
        }
      }, () => {});
    }
    renderScene();
    renderLater();
  });
  socket.on('a11y:description', () => speakScene());
  function speakScene() {
    const id = mapId();
    if (!id || id === lastSpokenScene || performance.now() - syncedAt < 1500) {
      lastSpokenScene ??= id;
      return;
    }
    lastSpokenScene = id;
    const name = ctx.state.map?.active?.name;
    announce(`Scene: ${name ?? 'new scene'}.${description.text ? ` ${description.text}` : ''}`);
  }

  // ------------------------------------------------------------- Board list tab
  ui.tab('boardlist', { label: 'Board list', order: 15, group: 'play', icon: '☰', keywords: 'accessible screen reader blind keyboard tokens list move distance coordinates describe scene' });
  ui.shortcut({ id: 'a11y-boardlist', keys: 'Shift+B', label: 'Board list: tokens as a list, keyboard movement', tab: 'boardlist' });
  window.addEventListener(
    'keydown',
    (ev) => {
      if (!ctx.keys.isBoardShortcutAllowed(ev)) return;
      // Shift+B (plain B is the Sheets v3 spell browser).
      if (ev.code !== 'KeyB' && ev.key !== 'B') return;
      if (!ev.shiftKey || ev.ctrlKey || ev.metaKey || ev.altKey) return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      openList();
    },
    { capture: true }
  );
  function openList() {
    document.body.classList.remove('panel-collapsed');
    ui.activate('boardlist');
    render();
    setTimeout(() => (listHost.querySelector('.a11y-row[aria-current="true"]') ?? listHost.querySelector('.a11y-row') ?? sceneHead).focus(), 0);
  }

  // Scene
  const sceneBody = ui.section('boardlist', { id: 'scene', order: 10, title: 'Scene' });
  const sceneHead = el('p', { class: 'a11y-scene-name', tabindex: '-1', id: 'a11y-boardlist' });
  const sceneText = el('div', { class: 'a11y-scene-text' });
  sceneBody.append(sceneHead, sceneText);
  function renderScene() {
    const m = ctx.state.map?.active;
    const g = grid();
    sceneHead.textContent = m ? `${m.name}. ${GRID_TYPE_LABELS[gridType(g)] ?? 'Grid'}${gridType(g) === 'none' ? '' : `, ${5} ft cells`}.` : 'No scene is showing yet.';
    ui.clear(sceneText);
    if (description.text) for (const para of description.text.split(/\n{2,}/)) sceneText.append(el('p', { text: para }));
    else sceneText.append(el('p', { class: 'hint', text: ctx.isGM() ? 'No description yet. Write one below for players who use a screen reader.' : 'The GM has not described this scene.' }));
    if (descInput && document.activeElement !== descInput) descInput.value = description.text;
  }

  // Movement + list
  const listBody = ui.section('boardlist', { id: 'tokens', order: 20, title: 'Tokens you can see' });
  const actorSel = el('select', { class: 'a11y-actor', 'aria-label': 'Act with token' });
  actorSel.addEventListener('change', () => {
    actingId = actorSel.value || null;
    attackOptions = null;
    render();
  });
  const actorField = ui.field('Act with', actorSel);
  const pad = el('div', {
    class: 'a11y-pad',
    role: 'application',
    tabindex: '0',
    'aria-roledescription': 'movement pad',
    'aria-describedby': 'a11y-pad-help',
  });
  const padHelp = el('p', { class: 'hint', id: 'a11y-pad-help' });
  const dirButtons = el('div', { class: 'a11y-dirs', role: 'group', 'aria-label': 'Move one step' });
  for (const [key, label, glyph] of [
    ['Home', 'North-west', '↖'], ['ArrowUp', 'North', '↑'], ['PageUp', 'North-east', '↗'],
    ['ArrowLeft', 'West', '←'], [null, null, null], ['ArrowRight', 'East', '→'],
    ['End', 'South-west', '↙'], ['ArrowDown', 'South', '↓'], ['PageDown', 'South-east', '↘'],
  ]) {
    dirButtons.append(
      key
        ? el('button', { type: 'button', class: 'btn btn-sm a11y-dir', dataset: { key }, 'aria-label': `Move ${label.toLowerCase()}`, title: `${label} (${keyName(key)})`, text: glyph, onclick: () => step(key) })
        : el('span', { class: 'a11y-dir-gap', 'aria-hidden': 'true' })
    );
  }
  const gotoInput = el('input', { type: 'text', class: 'a11y-goto', placeholder: 'C5', maxlength: 8, autocomplete: 'off', 'aria-label': 'Move to cell, for example C5' });
  const gotoForm = el('form', { class: 'a11y-goto-form', onsubmit: (ev) => (ev.preventDefault(), moveTo(gotoInput.value)) }, ui.field('Move to cell', gotoInput), el('button', { type: 'submit', class: 'btn btn-sm btn-secondary', text: 'Move' }));
  const moveBox = el('div', { class: 'a11y-move' }, pad, padHelp, dirButtons, gotoForm);
  const listHost = el('div', { class: 'a11y-list' });
  const selBox = el('div', { class: 'a11y-selected', 'aria-live': 'off' });
  listBody.append(actorField, moveBox, listHost, selBox);
  pad.addEventListener('keydown', (ev) => {
    if (!(ev.key in MOVE_KEYS) || ev.ctrlKey || ev.metaKey || ev.altKey) return;
    ev.preventDefault();
    ev.stopPropagation();
    step(ev.key);
  });
  listHost.addEventListener('keydown', (ev) => {
    if (ev.key !== 'ArrowDown' && ev.key !== 'ArrowUp' && ev.key !== 'Home' && ev.key !== 'End') return;
    const rows = [...listHost.querySelectorAll('.a11y-row')];
    const i = rows.indexOf(document.activeElement);
    if (i < 0) return;
    ev.preventDefault();
    const n = ev.key === 'Home' ? 0 : ev.key === 'End' ? rows.length - 1 : Math.max(0, Math.min(rows.length - 1, i + (ev.key === 'ArrowDown' ? 1 : -1)));
    rows[n].focus();
  });

  let actingId = null;
  let selectedId = null;
  let attackOptions = null; // combat:options for the acting token
  let combat = { targets: [] };
  socket.on('combat:state', (s) => {
    combat = { ...combat, ...s };
    renderLater();
  });
  bus.on('token:selected', (t) => {
    if (t && (ctx.isGM() || t.ownerId === ctx.me?.id) && t.id !== actingId) {
      actingId = t.id;
      attackOptions = null;
      renderLater();
    }
  });
  const controllable = () => onMap().filter((t) => ctx.isGM() || t.ownerId === ctx.me?.id);
  function actor() {
    const mine = controllable();
    const cur = mine.find((t) => t.id === actingId);
    if (cur) return cur;
    const own = mine.filter((t) => t.ownerId === ctx.me?.id);
    const pick = own[0] ?? (ctx.isGM() ? null : mine[0]) ?? null;
    actingId = pick?.id ?? null;
    return pick;
  }
  const myTargets = () => combat.targets?.find((t) => t.by === ctx.me?.id)?.ids ?? [];
  // The scene's ruler scale (measure:state), the way the ruler measures: a grid
  // turned off means straight-line distance (QA sweep #3: was always 5 ft / 5-5-5).
  let measureByMap = {};
  socket.on('measure:state', ({ settings } = {}) => {
    measureByMap = settings && typeof settings === 'object' ? settings : {};
    renderLater();
  });
  const measure = () => {
    const s = { feetPerSquare: 5, diagonal: '5', ...measureByMap[ctx.state.map?.active?.id ?? '_'] };
    if (ctx.state.map?.grid && ctx.state.map.grid.enabled === false) s.diagonal = 'euclid';
    return s;
  };

  function step(key) {
    const t = actor();
    if (!t) return announce(ctx.isGM() ? 'Pick a token to act with first.' : 'You have no token on this scene.', { urgent: true });
    const res = stepTarget(t, MOVE_KEYS[key], grid());
    if (res.error) return announce(res.error, { urgent: true });
    move(t, res.x, res.y, res.word);
  }
  function moveTo(text) {
    const t = actor();
    if (!t) return announce('You have no token on this scene.', { urgent: true });
    const p = parseCoord(grid(), text);
    if (!p) return announce(gridType(grid()) === 'none' ? 'This map has no grid: use the direction buttons.' : 'Type a cell like C5: a column letter and a row number.', { urgent: true });
    move(t, p.x, p.y, null);
  }
  let moving = false;
  async function move(t, x, y, word) {
    if (moving) return;
    moving = true;
    const from = { x: t.x, y: t.y };
    try {
      await socket.request('token:move', { id: t.id, x, y });
      // The server echoes moves to everyone else; update our copy like a drag does.
      const live = tokens().get(t.id);
      if (live) {
        live.x = x;
        live.y = y;
        if (matchMedia('(prefers-reduced-motion: reduce)').matches) [live._vx, live._vy] = [x, y];
      }
      board.requestRender();
      announce(`${t.name} moved${word ? ` ${word}` : ''} to ${coordLabel(grid(), x, y)}.${nearbyNote(t.id)}`);
      render();
    } catch (err) {
      const where = coordLabel(grid(), from.x, from.y);
      const wall = /wall|door|blocked|sight/i.test(err.message);
      announce(`${wall ? 'Blocked: ' : 'Cannot move: '}${err.message}. ${t.name} stays at ${where}.`, { urgent: true });
      pad.classList.add('a11y-blocked');
      setTimeout(() => pad.classList.remove('a11y-blocked'), 600);
    } finally {
      moving = false;
    }
  }
  /** " Goblin is within reach." after a move, when something is adjacent. */
  function nearbyNote(id) {
    const me = tokens().get(id);
    if (!me) return '';
    const groups = list(me);
    const reach = groups.find((g) => g.id === 'reach')?.rows ?? [];
    if (!reach.length) return '';
    return ` Within reach: ${reach.slice(0, 4).map((r) => r.name).join(', ')}.`;
  }
  function list(origin) {
    return boardList(onMap(), {
      origin,
      grid: grid(),
      measure: measure(),
      statusOf: (id) => ctx.state.tokenStatus?.get?.(id) ?? null,
      conditions: ctx.state.tokenStatus?.conditions ?? [],
      meId: ctx.me?.id,
      isGM: ctx.isGM(),
    });
  }

  let renderTimer = null;
  function renderLater() {
    if (renderTimer) return;
    renderTimer = setTimeout(() => {
      renderTimer = null;
      if (ui.isShowing('boardlist')) render();
    }, 200);
  }
  bus.on('ui:tab', (id) => id === 'boardlist' && render());

  function render() {
    renderScene();
    const me = actor();
    // Acting token picker (several tokens, or the GM)
    const mine = controllable();
    actorField.hidden = mine.length < 2 && !ctx.isGM();
    ui.clear(actorSel);
    actorSel.append(el('option', { value: '', text: mine.length ? '(choose a token)' : '(no token you control)' }));
    for (const t of mine) actorSel.append(el('option', { value: t.id, text: `${t.name} at ${coordLabel(grid(), t.x, t.y)}`, selected: t.id === me?.id }));
    // Movement pad
    moveBox.hidden = !me || ctx.isSpectator?.();
    if (me) {
      const hex = hexKeyHelp(grid());
      pad.setAttribute('aria-label', `Move ${me.name}, now at ${coordLabel(grid(), me.x, me.y)}`);
      pad.textContent = `Move ${me.name} · ${coordLabel(grid(), me.x, me.y)}`;
      padHelp.textContent = hex
        ? `Focus here and use ${hex}.`
        : 'Focus here and use the arrow keys; Home, Page Up, End and Page Down move diagonally.';
      for (const b of dirButtons.querySelectorAll('.a11y-dir')) {
        const ok = !stepTarget(me, MOVE_KEYS[b.dataset.key], grid()).error;
        b.disabled = !ok;
      }
      gotoForm.hidden = gridType(grid()) === 'none';
    }
    // Rows
    const focusedId = listHost.contains(document.activeElement) ? document.activeElement.dataset.id : null;
    ui.clear(listHost);
    const groups = list(me);
    if (!groups.length) listHost.append(el('p', { class: 'hint', text: mapId() ? 'You cannot see any tokens right now.' : 'No scene is showing yet.' }));
    const targets = new Set(myTargets());
    for (const g of groups) {
      const ul = el('ul', { class: 'a11y-group-list', 'aria-labelledby': `a11y-g-${g.id}` });
      for (const r of g.rows) {
        const targeted = targets.has(r.id);
        const text = `${describeRow(r)}${targeted ? ', targeted' : ''}`;
        ul.append(
          el(
            'li',
            {},
            el('button', {
              type: 'button',
              class: `a11y-row${targeted ? ' is-target' : ''}${r.isOrigin ? ' is-me' : ''}`,
              dataset: { id: r.id },
              'aria-current': r.id === selectedId ? 'true' : 'false',
              text,
              onclick: () => pick(r.id),
            })
          )
        );
      }
      listHost.append(el('h4', { class: 'a11y-group-title', id: `a11y-g-${g.id}`, text: `${g.label}: ${g.rows.length}` }), ul);
    }
    if (focusedId) listHost.querySelector(`.a11y-row[data-id="${CSS.escape(focusedId)}"]`)?.focus({ preventScroll: true });
    renderSelected();
  }

  function pick(id) {
    selectedId = id;
    const t = tokens().get(id);
    if (t) board.centerOn?.(t.x, t.y);
    for (const b of listHost.querySelectorAll('.a11y-row')) b.setAttribute('aria-current', String(b.dataset.id === id));
    renderSelected();
    selBox.querySelector('button')?.focus();
  }

  async function renderSelected() {
    ui.clear(selBox);
    const t = selectedId ? tokens().get(selectedId) : null;
    if (!t || t.mapId !== mapId()) return void (selectedId = null);
    const me = actor();
    const targeted = myTargets().includes(t.id);
    selBox.append(el('h4', { class: 'a11y-group-title', text: `Selected: ${t.name}` }));
    const bar = el('div', { class: 'a11y-actions', role: 'group', 'aria-label': `Actions for ${t.name}` });
    if (!ctx.isSpectator?.()) {
      bar.append(
        el('button', {
          type: 'button',
          class: 'btn btn-sm btn-secondary',
          'aria-pressed': String(targeted),
          text: targeted ? 'Untarget' : 'Target',
          onclick: () => setTarget(t, !targeted),
        })
      );
    }
    if ((ctx.isGM() || t.ownerId === ctx.me?.id) && t.id !== me?.id) {
      bar.append(el('button', { type: 'button', class: 'btn btn-sm', text: `Act with ${t.name}`, onclick: () => { actingId = t.id; attackOptions = null; render(); announce(`Now acting with ${t.name}.`); } }));
    }
    bar.append(el('button', { type: 'button', class: 'btn btn-sm btn-ghost', text: 'Show on map', onclick: () => board.centerOn?.(t.x, t.y) }));
    const sheetId = ctx.state.sheetLinks?.sheetOf?.(t.id);
    if (sheetId && ctx.state.sheets?.open && (ctx.isGM() || t.ownerId === ctx.me?.id)) {
      bar.append(el('button', { type: 'button', class: 'btn btn-sm btn-ghost', text: 'Open sheet', onclick: () => ctx.state.sheets.open(sheetId) }));
    }
    selBox.append(bar);
    // Attacks with the acting token
    if (me && me.id !== t.id && !ctx.isSpectator?.()) {
      const box = el('div', { class: 'a11y-attacks', role: 'group', 'aria-label': `Attack ${t.name} with ${me.name}` });
      selBox.append(box);
      if (!attackOptions || attackOptions.tokenId !== me.id) {
        box.append(el('p', { class: 'hint', text: 'Loading attacks…' }));
        try {
          attackOptions = { tokenId: me.id, ...(await socket.request('combat:options', { tokenId: me.id })) };
        } catch {
          attackOptions = { tokenId: me.id, attacks: [] };
        }
        if (selectedId !== t.id) return;
        ui.clear(box);
      }
      const attacks = attackOptions.attacks ?? [];
      if (!attacks.length) box.append(el('p', { class: 'hint', text: `${me.name} has no attacks: link a character sheet with attacks to this token.` }));
      for (const a of attacks.slice(0, 9)) {
        const bonus = `${a.toHit >= 0 ? '+' : ''}${a.toHit}`;
        box.append(el('button', { type: 'button', class: 'btn btn-sm btn-primary', text: `Attack with ${a.name} ${bonus}${a.damage ? `, ${a.damage}` : ''}`, onclick: () => attack(t, me, a) }));
      }
    }
  }

  async function setTarget(t, on) {
    const ids = on ? [...new Set([...myTargets(), t.id])] : myTargets().filter((x) => x !== t.id);
    try {
      await socket.request('combat:target', { tokenIds: ids, sourceId: actor()?.id ?? null });
      announce(on ? `Targeting ${t.name}.` : `No longer targeting ${t.name}.`);
    } catch (err) {
      announce(err.message, { urgent: true });
    }
  }
  async function attack(t, me, a) {
    try {
      if (!(myTargets().length === 1 && myTargets()[0] === t.id)) await socket.request('combat:target', { tokenIds: [t.id], sourceId: me.id });
      announce(`${me.name} attacks ${t.name} with ${a.name}.`);
      await socket.request('combat:attack', { attackerId: me.id, targetIds: [t.id], mode: 'normal', attackId: a.id });
      // The result arrives as a chat card and is read from there.
    } catch (err) {
      announce(err.message, { urgent: true });
    }
  }

  // Recent announcements (so nothing is missed if the screen reader was busy)
  const recentBody = ui.section('boardlist', { id: 'recent', order: 40, title: 'Recent announcements' });
  const recentList = el('ol', { class: 'a11y-recent' });
  recentBody.append(recentList);
  function renderRecent() {
    ui.clear(recentList);
    for (const h of history) recentList.append(el('li', { text: h.text }));
    if (!history.length) recentList.append(el('li', { class: 'hint', text: 'Nothing announced yet.' }));
  }
  renderRecent();

  // GM: scene description editor
  let descInput = null;
  if (ctx.isGM()) {
    const body = ui.section('boardlist', { id: 'describe', order: 30, title: 'Scene description (for screen readers)' });
    descInput = el('textarea', { class: 'a11y-desc', rows: 5, maxlength: DESCRIPTION_MAX, 'aria-describedby': 'a11y-desc-hint' });
    const status = el('span', { class: 'hint', role: 'status' });
    body.append(
      ui.field('Describe what the players see', descInput),
      el('p', { class: 'hint', id: 'a11y-desc-hint', text: 'Players on this scene can read it at the top of their Board list, and it is read out when they arrive. Describe only what their characters can see.' }),
      el(
        'div',
        { class: 'a11y-row-actions' },
        el('button', {
          type: 'button',
          class: 'btn btn-sm btn-primary',
          text: 'Save description',
          onclick: async () => {
            try {
              const res = await socket.request('a11y:set', { mapId: mapId(), text: descInput.value });
              description = { mapId: res.mapId, text: res.text };
              status.textContent = res.text ? 'Saved.' : 'Cleared.';
              renderScene();
            } catch (err) {
              status.textContent = err.message;
            }
          },
        }),
        status
      )
    );
  }

  // ------------------------------------------------------------- settings
  const prefsBody = ui.section('settings', { id: 'a11y-prefs', order: 5, title: 'Accessibility' });
  const contrast = el('input', { type: 'checkbox', id: 'a11y-contrast' });
  const scale = el('select', { id: 'a11y-scale' }, (BOOT()?.scales ?? [1]).map((s) => el('option', { value: String(s), text: `${Math.round(s * 100)}%` })));
  const font = el('input', { type: 'checkbox', id: 'a11y-font' });
  const motion = el('input', { type: 'checkbox', id: 'a11y-motion' });
  const pal = el('input', { type: 'checkbox', id: 'a11y-palette' });
  const ann = Object.fromEntries(['turns', 'rolls', 'chat', 'moves'].map((k) => [k, el('input', { type: 'checkbox', id: `a11y-ann-${k}` })]));
  const check = (box, text, hint) => el('div', { class: 'a11y-check' }, el('label', { for: box.id }, box, el('span', { text })), hint ? el('small', { class: 'hint', text: hint }) : null);
  prefsBody.append(
    check(contrast, 'High-contrast theme', 'Black and white panels, bright borders and focus rings.'),
    ui.field('Text size', scale),
    check(font, 'Readable font', 'A plainer font with wider letter and line spacing (helps many dyslexic readers).'),
    check(motion, 'Reduce motion', 'No animations, glides or dice tumbling, even if your system allows motion.'),
    check(pal, 'Colour-blind-safe colours', 'HP bars, condition badges and pings use colours that stay distinct with colour blindness.'),
    el(
      'fieldset',
      { class: 'a11y-fieldset' },
      el('legend', { text: 'Screen reader announcements' }),
      check(ann.turns, 'Turns ("Your turn")'),
      check(ann.rolls, 'Dice rolls and combat results'),
      check(ann.chat, 'Chat messages and whispers'),
      check(ann.moves, 'Tokens coming into view')
    ),
    el('p', { class: 'hint', text: 'Saved in this browser for every table. Press Shift+B for the Board list.' })
  );
  const set = (patch) => BOOT()?.set(patch);
  contrast.addEventListener('change', () => set({ contrast: contrast.checked ? 'high' : 'normal' }));
  scale.addEventListener('change', () => set({ scale: Number(scale.value) }));
  font.addEventListener('change', () => set({ font: font.checked ? 'readable' : 'default' }));
  motion.addEventListener('change', () => set({ motion: motion.checked ? 'reduce' : 'auto' }));
  pal.addEventListener('change', () => set({ palette: pal.checked ? 'cb' : 'default' }));
  for (const [k, box] of Object.entries(ann)) box.addEventListener('change', () => set({ announce: { [k]: box.checked } }));
  function renderPrefs() {
    const p = prefs();
    contrast.checked = p.contrast === 'high';
    scale.value = String(p.scale);
    font.checked = p.font === 'readable';
    motion.checked = p.motion === 'reduce';
    pal.checked = p.palette === 'cb';
    for (const [k, box] of Object.entries(ann)) box.checked = p.announce[k] !== false;
  }
  renderPrefs();
  ui.command({ id: 'a11y-contrast', label: 'Toggle high-contrast theme', keywords: 'accessibility contrast theme', run: () => set({ contrast: prefs().contrast === 'high' ? 'normal' : 'high' }) });
  ui.command({ id: 'a11y-boardlist', label: 'Board list (screen reader view)', keywords: 'accessibility screen reader keyboard', keys: 'Shift+B', run: openList });
}
