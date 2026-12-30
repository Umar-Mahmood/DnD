// Onboarding (F-041): first-run help at the table.
//
//   - Invite: the top-bar "Invite" dialog lives in invite.js (player invite, seat
//     links, spectators). The small popover below is only its fallback. The join
//     link opens the lobby's join screen (`/?code=XXXX`), which asks only for a
//     name and a colour.
//   - Help popover (top bar "?"): replay the GM tour, show the player tips,
//     shortcut cheat sheet.
//   - GM tour: 6 skippable coach marks (the tool sections + Ctrl+K, upload a map,
//     place a token, what players see, invite, roll). Shown once per browser,
//     replayable from Help.
//   - GM empty state: "Drop a map image here" card on an empty board, with
//     drag and drop anywhere on the board (GM only).
//   - Player tips: a 3-tip card on a player's first visit (move your token, roll,
//     Alt+click to ping), plus one contextual tip the first time a token of
//     theirs appears.
//   - Demo tables: a "Demo" chip in the top bar with the time left.
//   - The colour picked on the join screen is applied once (ping:color).
//
// Nothing here is needed to play; every piece fails quietly if the module it
// points at is missing. All popovers carry data-no-board-keys and close on Esc.

import { encodeQR, qrPath } from './onboarding-qr.js';

const LS = 'rollhaven:onboarding:';
const KEY_TOUR = `${LS}gmTour`;
const KEY_TIPS = `${LS}playerTips`;
const KEY_OWN_TOKEN_TIP = `${LS}ownTokenTip`;
const pendingColorKey = (code) => `${LS}color:${code}`;
const MAX_MAP_BYTES = 20 * 1024 * 1024;
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'];

const lsGet = (k) => {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};
const lsSet = (k, v) => {
  try {
    localStorage.setItem(k, v);
  } catch {
    /* private mode: tips simply show again next time */
  }
};
const lsDel = (k) => {
  try {
    localStorage.removeItem(k);
  } catch {
    /* ignore */
  }
};

const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

export const TOUR_STEPS = [
  {
    id: 'nav',
    target: ['#tabs'],
    title: 'Your tools, in four sections',
    text: 'Play (chat, dice, combat), Map (scenes, tokens, fog & vision), World (journal, monsters, generators) and Table (players, access, backup). Lost? Press Ctrl+K (⌘K) and type what you need.',
  },
  {
    id: 'map',
    tab: 'scenes',
    target: ['.tab-scenes [data-section="new"]', '.tab-map [data-section="current"]'],
    title: 'Put a map on the table',
    text: 'Create a scene from any PNG, JPEG or WebP battle map, or simply drop an image onto the board. Each scene keeps its own grid, tokens and fog.',
  },
  {
    id: 'token',
    tab: 'tokens',
    target: ['.tab-tokens [data-section="add"]'],
    title: 'Place a token',
    text: 'Name it, pick a colour or a portrait and press "Place on map". Monsters from the Bestiary arrive with their hit points ready.',
  },
  {
    id: 'visibility',
    tab: 'visibility',
    target: ['.tab-visibility [data-section="presets"]', '.tab-visibility'],
    title: 'Choose what players see',
    text: 'One choice per scene: an open map, fog you reveal by hand, or walls & vision where players see what their tokens see. Players without a token are told why their screen is dark.',
  },
  {
    id: 'invite',
    target: ['[data-action="invite"]', '#room-code-btn'],
    title: 'Invite your players',
    text: 'Every link is in Invite: the player link and QR code, seat links for a new device, and spectator or stream links. Players only type a name and pick a colour.',
  },
  {
    id: 'roll',
    tab: 'chat',
    target: ['.tab-chat [data-section="dice"]', '.tab-chat'],
    title: 'Roll the dice',
    text: 'Use the dice tray or type /roll 1d20+5 in chat. Every roll happens on the server, so nobody can fudge it. Add "/gr" for a secret GM roll.',
  },
];

export const PLAYER_TIPS = [
  { title: 'Move your token', text: 'Drag your token on the map. Tokens snap to the grid; hold Alt while dropping to place it freely.' },
  { title: 'Roll dice', text: 'Open the Chat tab and click a die, or type /roll 1d20+3. On your character sheet, click any skill, save or attack.' },
  { title: 'Point things out', text: 'Alt+click the map to ping a spot for everyone. Alt+drag draws a laser trail.' },
];

// The map's built-in bindings, declared into the shared registry (ui.shortcut)
// with ids named after the module that handles each key, so a module that
// binds the same key later shows up as a clash. Help lists the registry, so
// keys other modules declare (H Handouts, Shift+H hot-seat…) appear too.
const SHORTCUTS = [
  { id: 'ping', keys: 'Alt + click', label: 'Ping', scope: 'mouse', order: 10 },
  { id: 'pointer', keys: 'Alt + drag', label: 'Laser pointer', scope: 'mouse', order: 11 },
  { id: 'measure', keys: 'M', label: 'Measure distance (or Ctrl + drag)', order: 20 },
  { id: 'measure-templates', keys: 'T', label: 'Area templates', order: 21 },
  { id: 'combat-target', keys: 'X', label: 'Target the token under the cursor', order: 30 },
  { id: 'combat-target-clear', keys: 'Shift+X', label: 'Clear your targets', order: 31 },
  { id: 'combat-attack', keys: 'A', label: 'Attack the token under the cursor (then 1–9)', order: 32 },
  { id: 'draw-tools', keys: 'D', label: 'Drawing tools', order: 35 },
  { id: 'lighting-walls', keys: 'L', label: 'Wall tool', roles: ['gm'], order: 36 },
  { id: 'tokens-delete', keys: 'Delete', label: 'Remove the selected token', order: 50 },
  { id: 'board-zoom', keys: 'Scroll / pinch', label: 'Zoom', scope: 'mouse', order: 90 },
  { id: 'board-pan', keys: 'Drag the map', label: 'Pan', scope: 'mouse', order: 91 },
];

export function init(ctx) {
  const { el, ui, bus, socket, api } = ctx;
  ui.stylesheet('/css/modules/onboarding.css');
  const $ = (sel) => document.querySelector(sel);

  // ------------------------------------------------------------- popovers
  let openPop = null;
  function closePopover({ restoreFocus = true } = {}) {
    if (!openPop) return;
    const { node, anchor } = openPop;
    openPop = null;
    node.remove();
    anchor?.setAttribute('aria-expanded', 'false');
    if (restoreFocus) anchor?.focus();
  }

  function popover(anchor, title, ...content) {
    closePopover({ restoreFocus: false });
    const titleId = `onb-pop-${Math.random().toString(36).slice(2, 8)}`;
    const node = el(
      'div',
      { class: 'onb-pop', role: 'dialog', 'aria-labelledby': titleId, 'data-no-board-keys': true, tabindex: '-1' },
      el(
        'div',
        { class: 'onb-pop-head' },
        el('h2', { id: titleId, text: title }),
        el('button', { class: 'btn btn-ghost btn-sm btn-icon onb-close', type: 'button', 'aria-label': 'Close', text: '✕', onclick: () => closePopover() })
      ),
      ...content
    );
    node.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') {
        ev.stopPropagation();
        closePopover();
      }
    });
    document.body.append(node);
    const r = anchor.getBoundingClientRect();
    const w = node.offsetWidth;
    node.style.top = `${Math.round(r.bottom + 8)}px`;
    node.style.left = `${Math.round(Math.max(8, Math.min(window.innerWidth - w - 8, r.right - w)))}px`;
    anchor.setAttribute('aria-expanded', 'true');
    openPop = { node, anchor };
    (node.querySelector('[data-autofocus]') ?? node).focus();
    return node;
  }

  document.addEventListener('pointerdown', (ev) => {
    if (openPop && !openPop.node.contains(ev.target) && !openPop.anchor.contains(ev.target)) closePopover({ restoreFocus: false });
  });

  // --------------------------------------------------------------- invite
  const inviteUrl = () => `${location.origin}/?code=${encodeURIComponent(ctx.room?.code ?? '')}`;

  function qrSvg(text) {
    const NS = 'http://www.w3.org/2000/svg';
    const qr = encodeQR(text);
    const n = qr.size + 8;
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${n} ${n}`);
    svg.setAttribute('class', 'onb-qr');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'QR code of the invite link');
    svg.setAttribute('shape-rendering', 'crispEdges');
    const bg = document.createElementNS(NS, 'rect');
    bg.setAttribute('width', String(n));
    bg.setAttribute('height', String(n));
    bg.setAttribute('fill', '#fff');
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', qrPath(qr, 4));
    path.setAttribute('fill', '#111');
    svg.append(bg, path);
    return svg;
  }

  async function copy(text, okMessage) {
    try {
      await navigator.clipboard.writeText(text);
      ui.toast(okMessage, { type: 'success' });
      return true;
    } catch {
      return false;
    }
  }

  function openInvite(anchor) {
    const url = inviteUrl();
    const input = el('input', { class: 'onb-link', readonly: true, value: url, 'aria-label': 'Invite link', onfocus: (ev) => ev.target.select() });
    const copyBtn = el('button', {
      class: 'btn btn-primary btn-sm',
      type: 'button',
      'data-autofocus': true,
      text: 'Copy link',
      onclick: async () => {
        if (await copy(url, 'Invite link copied')) {
          copyBtn.textContent = 'Copied';
          setTimeout(() => (copyBtn.textContent = 'Copy link'), 1600);
        } else {
          input.focus();
          input.select();
          ui.toast('Press Ctrl+C (or ⌘C) to copy the selected link');
        }
      },
    });
    let qr = null;
    try {
      qr = qrSvg(url);
    } catch {
      /* link too long for our QR versions: show the link only */
    }
    popover(
      anchor,
      'Invite players',
      el('p', { class: 'onb-muted', text: 'Players open the link, type a name, pick a colour and they are in. No account needed.' }),
      el('div', { class: 'onb-invite-code' }, el('span', { class: 'onb-muted', text: 'Room code' }), el('strong', { text: ctx.room?.code ?? '' })),
      el('div', { class: 'onb-invite-row' }, input, copyBtn),
      qr ? el('div', { class: 'onb-qr-wrap' }, qr, el('span', { class: 'onb-muted', text: 'Scan with a phone camera' })) : null
    );
  }

  // The Invite dialog (invite.js) owns the top-bar button; the popover is its fallback.
  const openInviteDialog = () => {
    closePopover({ restoreFocus: false });
    if (ui.openInvite) ui.openInvite('players');
    else openInvite(document.querySelector('#room-code-btn'));
  };

  // ----------------------------------------------------------------- help
  function openHelp(anchor) {
    const items = [];
    if (ctx.isGM()) items.push(el('button', { class: 'btn btn-secondary btn-sm', type: 'button', 'data-autofocus': true, text: 'Take the table tour', onclick: () => { closePopover({ restoreFocus: false }); tour.start(); } }));
    items.push(el('button', { class: 'btn btn-sm', type: 'button', 'data-autofocus': !ctx.isGM() || undefined, text: 'Player tips', onclick: () => { closePopover({ restoreFocus: false }); tips.show(true); } }));
    items.push(el('button', { class: 'btn btn-sm', type: 'button', text: 'Invite players', onclick: openInviteDialog }));
    popover(
      anchor,
      'Help',
      el('div', { class: 'onb-help-actions' }, items),
      el('h3', { class: 'onb-h3', text: 'Shortcuts' }),
      el('dl', { class: 'onb-keys' }, (ui.shortcuts?.() ?? SHORTCUTS).map((k) => [el('dt', {}, el('kbd', { text: k.keys })), el('dd', { text: k.label })])),
      el('p', { class: 'onb-muted onb-small', text: 'Shortcuts pause while you type or work in a window.' })
    );
  }
  for (const k of SHORTCUTS) ui.shortcut?.(k);
  ui.command?.({ id: 'onboarding-shortcuts', label: 'Keyboard shortcuts', keywords: 'keys hotkeys help shortcut', context: 'Help', run: () => openHelp(helpBtn) });
  const helpBtn = ui.action({ id: 'onboarding-help', label: 'Help', icon: '?', title: 'Help, tour and shortcuts', order: 200, onClick: () => (openPop?.anchor === helpBtn ? closePopover() : openHelp(helpBtn)) });
  helpBtn.setAttribute('aria-haspopup', 'dialog');
  helpBtn.setAttribute('aria-expanded', 'false');

  // ------------------------------------------------------------- GM tour
  const tour = (() => {
    let index = -1;
    let layer = null;
    let spot = null;
    let card = null;
    let lastFocus = null;

    function targetFor(step) {
      for (const sel of step.target) {
        const node = document.querySelector(sel);
        if (node && node.getClientRects().length) return node;
      }
      return null;
    }

    function place() {
      if (index < 0 || !card) return;
      const step = TOUR_STEPS[index];
      const target = targetFor(step);
      const pad = 6;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      if (!target) {
        spot.hidden = true;
        card.style.left = `${Math.round((vw - card.offsetWidth) / 2)}px`;
        card.style.top = `${Math.round((vh - card.offsetHeight) / 2)}px`;
        card.dataset.side = 'center';
        return;
      }
      const r = target.getBoundingClientRect();
      const top = Math.max(4, r.top - pad);
      const bottom = Math.min(vh - 4, r.bottom + pad);
      spot.hidden = false;
      Object.assign(spot.style, { left: `${r.left - pad}px`, top: `${top}px`, width: `${r.width + pad * 2}px`, height: `${Math.max(24, bottom - top)}px` });
      const cw = card.offsetWidth;
      const ch = card.offsetHeight;
      let left;
      let y;
      let side;
      if (r.left - cw - 20 >= 8) {
        side = 'left';
        left = r.left - cw - 18;
        y = Math.min(Math.max(8, r.top), vh - ch - 8);
      } else if (vh - r.bottom >= ch + 24) {
        side = 'below';
        left = Math.min(Math.max(8, r.left + r.width / 2 - cw / 2), vw - cw - 8);
        y = r.bottom + 16;
      } else {
        side = 'above';
        left = Math.min(Math.max(8, r.left + r.width / 2 - cw / 2), vw - cw - 8);
        y = Math.max(8, r.top - ch - 16);
      }
      card.dataset.side = side;
      card.style.left = `${Math.round(left)}px`;
      card.style.top = `${Math.round(y)}px`;
    }

    function show(i) {
      index = i;
      const step = TOUR_STEPS[i];
      document.body.classList.remove('panel-collapsed');
      if (step.tab) ui.activate(step.tab);
      const target = targetFor(step);
      target?.scrollIntoView({ block: 'nearest', behavior: reducedMotion() ? 'auto' : 'smooth' });
      ui.clear(card);
      const titleId = 'onb-tour-title';
      const last = i === TOUR_STEPS.length - 1;
      card.setAttribute('aria-labelledby', titleId);
      card.append(
        el('div', { class: 'onb-tour-step', text: `Step ${i + 1} of ${TOUR_STEPS.length}` }),
        el('h2', { id: titleId, text: step.title }),
        el('p', { text: step.text }),
        el('div', { class: 'onb-dots', 'aria-hidden': 'true' }, TOUR_STEPS.map((_, k) => el('span', { class: k === i ? 'on' : k < i ? 'done' : '' }))),
        el(
          'div',
          { class: 'onb-tour-actions' },
          el('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: 'Skip tour', onclick: () => finish('skipped') }),
          el('span', { class: 'onb-spacer' }),
          i > 0 ? el('button', { class: 'btn btn-sm', type: 'button', text: 'Back', onclick: () => show(i - 1) }) : null,
          el('button', { class: 'btn btn-primary btn-sm', type: 'button', 'data-next': true, text: last ? 'Finish' : 'Next', onclick: () => (last ? finish('done') : show(i + 1)) })
        )
      );
      place();
      // Smooth scrolling moves the target after we measured it.
      setTimeout(place, reducedMotion() ? 0 : 350);
      card.querySelector('[data-next]').focus({ preventScroll: true });
    }

    function onKey(ev) {
      if (index < 0) return;
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        finish('skipped');
      } else if (ev.key === 'ArrowRight' && !ctx.keys.isTyping()) {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        if (index < TOUR_STEPS.length - 1) show(index + 1);
      } else if (ev.key === 'ArrowLeft' && !ctx.keys.isTyping()) {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        if (index > 0) show(index - 1);
      } else if (ev.key === 'Tab' && card) {
        // Keep the focus inside the coach mark while it is open.
        const focusables = [...card.querySelectorAll('button')];
        const first = focusables[0];
        const lastBtn = focusables[focusables.length - 1];
        if (ev.shiftKey && document.activeElement === first) {
          ev.preventDefault();
          lastBtn.focus();
        } else if (!ev.shiftKey && document.activeElement === lastBtn) {
          ev.preventDefault();
          first.focus();
        } else if (!card.contains(document.activeElement)) {
          ev.preventDefault();
          first.focus();
        }
      }
    }

    function start() {
      if (index >= 0) return;
      closePopover({ restoreFocus: false });
      lastFocus = document.activeElement;
      layer = el('div', { class: 'onb-tour', 'data-no-board-keys': true });
      spot = el('div', { class: 'onb-spot', 'aria-hidden': 'true' });
      card = el('div', { class: 'onb-card onb-tour-card', role: 'dialog', 'aria-modal': 'true', 'aria-live': 'polite' });
      // Clicks on the dimmed area are swallowed so the tour is not dismissed by accident.
      layer.addEventListener('pointerdown', (ev) => ev.target === layer && ev.preventDefault());
      layer.append(spot, card);
      document.body.append(layer);
      window.addEventListener('keydown', onKey, { capture: true });
      window.addEventListener('resize', place);
      show(0);
    }

    function finish(how) {
      if (index < 0) return;
      index = -1;
      lsSet(KEY_TOUR, how);
      window.removeEventListener('keydown', onKey, { capture: true });
      window.removeEventListener('resize', place);
      layer?.remove();
      layer = spot = card = null;
      ui.toast(how === 'done' ? 'You are ready. Replay the tour any time from Help.' : 'Tour skipped. You can replay it from Help.', { type: 'info', ms: 4200 });
      if (lastFocus && document.contains(lastFocus)) lastFocus.focus();
      else helpBtn.focus();
    }

    return { start, finish, get active() { return index >= 0; } };
  })();

  // --------------------------------------------------------- player tips
  const tips = (() => {
    let node = null;
    let i = 0;
    function render() {
      ui.clear(node);
      const tip = PLAYER_TIPS[i];
      const last = i === PLAYER_TIPS.length - 1;
      node.append(
        el('div', { class: 'onb-tour-step', text: `Tip ${i + 1} of ${PLAYER_TIPS.length}` }),
        el('h2', { id: 'onb-tips-title', text: tip.title }),
        el('p', { text: tip.text }),
        el(
          'div',
          { class: 'onb-tour-actions' },
          el('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: last ? 'Close' : 'Skip tips', onclick: () => hide() }),
          el('span', { class: 'onb-spacer' }),
          i > 0 ? el('button', { class: 'btn btn-sm', type: 'button', text: 'Back', onclick: () => { i--; render(); } }) : null,
          el('button', { class: 'btn btn-primary btn-sm', type: 'button', 'data-next': true, text: last ? 'Got it' : 'Next tip', onclick: () => (last ? hide() : (i++, render())) })
        )
      );
    }
    function show(focus = false) {
      if (!node) {
        node = el('aside', { class: 'onb-card onb-tips', role: 'region', 'aria-labelledby': 'onb-tips-title', 'aria-live': 'polite', 'data-no-board-keys': true });
        node.addEventListener('keydown', (ev) => {
          if (ev.key === 'Escape') {
            ev.stopPropagation();
            hide();
          }
        });
        document.body.append(node);
      }
      i = 0;
      render();
      if (focus) node.querySelector('[data-next]').focus();
    }
    function hide() {
      lsSet(KEY_TIPS, 'seen');
      node?.remove();
      node = null;
    }
    return { show, hide, get open() { return !!node; } };
  })();

  // Contextual tip: the first time a token of yours shows up.
  function maybeOwnTokenTip(token) {
    if (ctx.isGM() || !token || token.ownerId !== ctx.me?.id || lsGet(KEY_OWN_TOKEN_TIP)) return;
    lsSet(KEY_OWN_TOKEN_TIP, 'seen');
    ui.toast(`"${token.name}" is yours: drag it to move. Alt+click anywhere to ping.`, { type: 'success', ms: 6500 });
  }
  socket.on('token:added', maybeOwnTokenTip);
  socket.on('token:updated', maybeOwnTokenTip);
  socket.on('tokens:state', ({ tokens: list } = {}) => {
    if (Array.isArray(list)) maybeOwnTokenTip(list.find((t) => t?.ownerId === ctx.me?.id));
  });

  // --------------------------------------------------- GM empty board card
  const boardNode = $('#board');
  const fileInput = el('input', { type: 'file', accept: IMAGE_TYPES.join(','), hidden: true, onchange: () => fileInput.files?.[0] && uploadMap(fileInput.files[0]) });
  const emptyStatus = el('p', { class: 'onb-empty-status', role: 'status' });
  const chooseBtn = el('button', { class: 'btn btn-primary', type: 'button', text: 'Choose a map image', onclick: () => fileInput.click() });
  const emptyCard = el(
    'div',
    { class: 'onb-empty', hidden: true, 'data-no-board-keys': true },
    el(
      'div',
      { class: 'onb-empty-card' },
      el('div', { class: 'onb-empty-icon', 'aria-hidden': 'true' }),
      el('h2', { text: 'Drop a map image here' }),
      el('p', { class: 'onb-muted', text: 'Drag a PNG, JPEG or WebP battle map onto the board (up to 20 MB). It becomes your first scene and is shown to the players, under fog.' }),
      chooseBtn,
      fileInput,
      emptyStatus,
      el('p', { class: 'onb-muted onb-small' }, 'No map yet? Try the ', el('a', { href: '/#demo', text: 'demo table' }), ' to see a finished scene.')
    )
  );
  const dropZone = el('div', { class: 'onb-drop', hidden: true, 'aria-hidden': 'true' }, el('div', {}, el('strong', { text: 'Drop to add this map' })));
  boardNode?.append(emptyCard, dropZone);

  let hasMap = true;
  let uploading = false;
  function renderEmpty() {
    const show = ctx.isGM() && !hasMap;
    emptyCard.hidden = !show;
    boardNode?.classList.toggle('onb-empty-on', show);
  }
  bus.on('map:changed', (state) => {
    hasMap = !!state?.active;
    renderEmpty();
  });

  async function uploadMap(file) {
    fileInput.value = '';
    if (uploading) return;
    if (!IMAGE_TYPES.includes(file.type)) return ui.toast('That is not a PNG, JPEG or WebP image', { type: 'error' });
    if (file.size > MAX_MAP_BYTES) return ui.toast('Map image is too large (max 20 MB)', { type: 'error' });
    const activate = !hasMap;
    const form = new FormData();
    form.append('name', file.name.replace(/\.[^.]+$/, '').slice(0, 60) || 'Map');
    form.append('activate', activate ? 'true' : 'false');
    form.append('file', file);
    uploading = true;
    chooseBtn.disabled = true;
    emptyStatus.textContent = 'Uploading…';
    try {
      await api.post(`/api/rooms/${ctx.room.code}/maps`, { form });
      ui.toast(activate ? 'Map added. Reveal areas from Map › Fog & Vision when you are ready.' : 'Scene created. Only you can see it until you show it from the Scenes tab.', { type: 'success', ms: 5000 });
      emptyStatus.textContent = '';
    } catch (err) {
      emptyStatus.textContent = err.message;
      ui.toast(err.message, { type: 'error' });
    } finally {
      uploading = false;
      chooseBtn.disabled = false;
    }
  }

  // Drag and drop of image files onto the board (GM). Other drags (sheets,
  // bestiary entries) carry no files and are left to their modules.
  const hasFiles = (ev) => [...(ev.dataTransfer?.types ?? [])].includes('Files');
  let dragDepth = 0;
  boardNode?.addEventListener('dragenter', (ev) => {
    if (!ctx.isGM() || !hasFiles(ev)) return;
    dragDepth++;
    dropZone.hidden = false;
  });
  boardNode?.addEventListener('dragleave', (ev) => {
    if (!ctx.isGM() || !hasFiles(ev)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) dropZone.hidden = true;
  });
  boardNode?.addEventListener('dragover', (ev) => {
    if (!ctx.isGM() || !hasFiles(ev)) return;
    ev.preventDefault();
    ev.dataTransfer.dropEffect = 'copy';
  });
  boardNode?.addEventListener('drop', (ev) => {
    if (!ctx.isGM() || !hasFiles(ev)) return;
    ev.preventDefault();
    dragDepth = 0;
    dropZone.hidden = true;
    const file = [...(ev.dataTransfer.files ?? [])].find((f) => IMAGE_TYPES.includes(f.type));
    if (file) uploadMap(file);
    else ui.toast('Drop a PNG, JPEG or WebP image to add a map', { type: 'error' });
  });

  // ---------------------------------------------------------- demo chip
  let demoChip = null;
  let demoTimer = null;
  socket.on('onboarding:info', (info) => {
    clearInterval(demoTimer);
    demoChip?.remove();
    demoChip = null;
    if (!info?.demo) return;
    const left = el('span', {});
    demoChip = el('a', { class: 'onb-demo-chip', href: '/#start', title: 'This demo table is deleted automatically. Start your own table from the lobby.' }, el('strong', { text: 'Demo' }), left);
    const tick = () => {
      const ms = (info.expiresAt ?? 0) - Date.now();
      const h = Math.floor(ms / 3600000);
      const m = Math.max(0, Math.floor((ms % 3600000) / 60000));
      left.textContent = ms <= 0 ? ' expiring' : h >= 1 ? ` ${h} h left` : ` ${m} min left`;
    };
    tick();
    demoTimer = setInterval(tick, 60000);
    $('#role-badge')?.after(demoChip);
  });

  // ------------------------------------------------------ first run
  let firstJoin = true;
  bus.on('room:joined', async () => {
    const code = ctx.room?.code;
    const color = code && lsGet(pendingColorKey(code));
    if (color) {
      lsDel(pendingColorKey(code));
      socket.request('ping:color', { color }).catch(() => {});
    }
    if (!firstJoin) return;
    firstJoin = false;
    // Let the board and the panels settle (first map:state, tabs) before we point at them.
    setTimeout(() => {
      if (document.querySelector('dialog[open]')) return;
      if (ctx.isGM()) {
        if (!lsGet(KEY_TOUR)) tour.start();
      } else if (!lsGet(KEY_TIPS)) tips.show(false);
    }, 900);
  });

  ctx.onboarding = { tour, tips, openInvite: openInviteDialog };
}
