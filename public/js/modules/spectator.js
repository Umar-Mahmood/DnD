// Spectator & stream mode (F-046), client side.
//
//   GM        Players → "Spectators & stream": create / revoke spectator links (optional
//             limit), copy a read-only table link or an OBS stream link (options below),
//             see and kick live spectators, and drive the stream camera ("director").
//   players   see how many spectators are watching (spectators are not in the player list).
//   spectator /table.html#watch=… : the normal table, read-only (the server refuses actions).
//             /stream.html?…#watch=… : map only, smooth auto camera, big overlays.
//
// Stream URL options: bg=solid|transparent|#hex, overlays=init,dice,turn|none,
// follow=auto|turn|director|off, scale, pos=top|bottom, dice=<seconds>, cells=<squares>.
//
// Server events: see server/modules/spectator/index.js.

const PREFS_KEY = 'rollhaven:spectator:stream';
const OVERLAYS = ['init', 'dice', 'turn'];

export function init(ctx) {
  const { el, ui, socket, bus } = ctx;
  ui.stylesheet('/css/modules/spectator.css');
  const isStream = document.body.classList.contains('stream-page');

  // A kicked or revoked spectator stays out (the server closed the socket; no auto-reconnect).
  socket.on('spectator:kicked', ({ reason } = {}) => {
    const host = document.getElementById('fatal');
    const msg = document.getElementById('fatal-message');
    if (host && msg) {
      msg.textContent = typeof reason === 'string' ? reason : 'You are no longer watching this table.';
      host.hidden = false;
    }
  });

  let started = false;
  bus.on('room:joined', ({ me }) => {
    if (started) return;
    started = true;
    if (me?.role === 'gm') gmPanel(ctx);
    else if (me?.role === 'spectator') {
      if (isStream) streamView(ctx);
      else watchBanner(ctx);
    } else playerCount(ctx);
  });

  // ------------------------------------------------------------ helpers
  function watchBanner() {
    ui.tab('players');
    document.body.append(
      el('div', { class: 'spectator-banner', role: 'status' }, el('span', { class: 'spectator-eye', 'aria-hidden': 'true', text: '\u{1F441}' }), ' Watching as a spectator · read-only')
    );
  }

  function playerCount() {
    const body = ui.section('players', { id: 'spectators', order: 15, title: 'Spectators' });
    const section = body.closest('section');
    const line = el('p', { class: 'hint spectator-count' });
    body.append(line);
    const render = (n) => {
      section.hidden = !n;
      line.textContent = n === 1 ? '1 spectator is watching the table.' : `${n} spectators are watching the table.`;
    };
    render(0);
    socket.on('spectator:count', ({ count } = {}) => render(Math.max(0, Number(count) || 0)));
  }
}

// =================================================================== GM panel
function gmPanel(ctx) {
  const { el, ui, socket, bus, board } = ctx;
  const body = ui.section('players', { id: 'spectators', order: 15, title: 'Spectators & stream' });
  let state = { invites: [], sessions: [], director: false };

  const prefs = loadPrefs();
  const call = async (event, data) => {
    try {
      return await socket.request(event, data);
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
      return null;
    }
  };
  const copy = async (text, what) => {
    try {
      await navigator.clipboard.writeText(text);
      ui.toast(`${what} copied`, { type: 'success' });
    } catch {
      ui.toast(`${what}: ${text}`, { ms: 12000 });
    }
  };
  const watchUrl = (inv) => `${location.origin}/table.html#watch=${inv.token}`;
  const streamUrl = (inv) => `${location.origin}/stream.html${streamQuery(prefs)}#watch=${inv.token}`;

  // ---- create
  const label = el('input', { class: 'input', maxlength: 40, placeholder: 'e.g. OBS, Friends', 'aria-label': 'Link label' });
  const max = el('input', { class: 'input spectator-max', type: 'number', min: 0, max: 50, value: 0, 'aria-label': 'Spectator limit (0 = no limit)', title: 'Most spectators at once on this link (0 = no limit)' });
  const create = el('form', {
    class: 'spectator-create',
    onsubmit: async (ev) => {
      ev.preventDefault();
      const res = await call('spectator:invite:create', { label: label.value.trim(), max: Math.max(0, Math.min(50, Number(max.value) || 0)) });
      if (res?.invite) {
        label.value = '';
        copy(watchUrl(res.invite), 'Spectator link');
      }
    },
  }, label, max, el('button', { class: 'btn btn-sm btn-primary', type: 'submit', text: 'New link' }));

  const invitesList = el('ul', { class: 'list spectator-invites' });
  const sessionsList = el('ul', { class: 'list spectator-sessions' });
  const empty = el('p', { class: 'hint', text: 'Spectators watch read-only: they see what the players see together, never GM-only or private data, and cannot chat, roll or move anything.' });

  // ---- stream options (used when copying a stream link)
  const bgSel = select([['solid', 'Solid background'], ['transparent', 'Transparent (OBS)'], ['custom', 'Custom colour']], prefs.bg.startsWith('#') ? 'custom' : prefs.bg);
  const bgColor = el('input', { type: 'color', class: 'spectator-color', value: prefs.bg.startsWith('#') ? prefs.bg : '#00b140', 'aria-label': 'Background colour' });
  const followSel = select([['auto', 'Camera: director, else active turn'], ['turn', 'Camera: active turn'], ['director', 'Camera: director only'], ['off', 'Camera: fixed']], prefs.follow);
  const posSel = select([['top', 'Initiative on top'], ['bottom', 'Initiative at the bottom']], prefs.pos);
  const scale = el('input', { type: 'range', min: 0.6, max: 2, step: 0.1, value: prefs.scale, 'aria-label': 'Overlay size' });
  const checks = OVERLAYS.map((o) => {
    const box = el('input', { type: 'checkbox', checked: prefs.overlays.includes(o) });
    box.addEventListener('change', save);
    return { o, box, node: el('label', { class: 'spectator-check' }, box, ` ${{ init: 'Initiative', dice: 'Dice results', turn: 'Turn banner' }[o]}`) };
  });
  function save() {
    prefs.bg = bgSel.value === 'custom' ? bgColor.value : bgSel.value;
    prefs.follow = followSel.value;
    prefs.pos = posSel.value;
    prefs.scale = Number(scale.value) || 1;
    prefs.overlays = checks.filter((c) => c.box.checked).map((c) => c.o);
    bgColor.hidden = bgSel.value !== 'custom';
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    } catch { /* not persisted */ }
  }
  for (const c of [bgSel, bgColor, followSel, posSel, scale]) c.addEventListener('change', save);
  bgColor.hidden = bgSel.value !== 'custom';
  const options = el(
    'details',
    { class: 'spectator-options' },
    el('summary', { text: 'Stream view options' }),
    el('div', { class: 'spectator-grid' }, bgSel, bgColor, followSel, posSel, el('label', { class: 'spectator-check' }, 'Overlay size ', scale), ...checks.map((c) => c.node))
  );

  // ---- director camera
  const directorBox = el('input', { type: 'checkbox' });
  let lastSent = 0;
  let sendTimer = 0;
  function sendView() {
    clearTimeout(sendTimer);
    const now = performance.now();
    const wait = 120 - (now - lastSent);
    if (wait > 0) {
      sendTimer = setTimeout(sendView, wait);
      return;
    }
    lastSent = now;
    const c = board.toWorld(board.size.w / 2, board.size.h / 2);
    socket.send('spectator:director', { on: true, x: c.x, y: c.y, w: board.size.w / board.view.scale });
  }
  directorBox.addEventListener('change', () => {
    if (directorBox.checked) sendView();
    else {
      clearTimeout(sendTimer);
      call('spectator:director', { on: false });
    }
  });
  bus.on('board:view', () => {
    if (directorBox.checked) sendView();
  });
  bus.on('map:changed', () => {
    if (directorBox.checked) setTimeout(sendView, 300);
  });
  const director = el('label', { class: 'spectator-check spectator-director', title: 'While on, the stream camera shows what you are looking at (on the players’ scene).' }, directorBox, ' Director: stream camera follows my view');

  body.append(empty, create, invitesList, director, el('h4', { class: 'spectator-sub', text: 'Watching now' }), sessionsList, options);

  function render() {
    ui.clear(invitesList);
    for (const inv of state.invites) {
      invitesList.append(
        el(
          'li',
          { class: 'row spectator-invite' },
          el('span', { class: 'row-main' }, el('strong', { text: inv.label || 'Spectator link' }), el('span', { class: 'hint', text: ` · ${inv.watching}${inv.max ? `/${inv.max}` : ''} watching` })),
          el('button', { class: 'btn btn-sm', type: 'button', text: 'Watch link', title: 'Copy a read-only table link', onclick: () => copy(watchUrl(inv), 'Spectator link') }),
          el('button', { class: 'btn btn-sm', type: 'button', text: 'Stream link', title: 'Copy a stream view link for OBS (uses the options below)', onclick: () => copy(streamUrl(inv), 'Stream link') }),
          el('button', {
            class: 'btn btn-sm btn-danger', type: 'button', text: 'Revoke', 'aria-label': `Revoke ${inv.label || 'spectator link'}`,
            onclick: async () => {
              if (!confirm('Revoke this link? Everyone watching through it is disconnected.')) return;
              await call('spectator:invite:revoke', { id: inv.id });
            },
          })
        )
      );
    }
    ui.clear(sessionsList);
    const labelOf = (id) => state.invites.find((i) => i.id === id)?.label || 'Spectator link';
    if (!state.sessions.length) sessionsList.append(el('li', { class: 'hint', text: 'Nobody is watching.' }));
    for (const s of state.sessions) {
      sessionsList.append(
        el(
          'li',
          { class: 'row' },
          el('span', { class: 'row-main', text: `Spectator ${s.sid.slice(0, 4)} · ${labelOf(s.inviteId)} · ${ago(s.since)}` }),
          el('button', { class: 'btn btn-sm btn-ghost', type: 'button', text: 'Kick', onclick: () => call('spectator:kick', { sid: s.sid }) })
        )
      );
    }
    if (directorBox.checked !== state.director) directorBox.checked = state.director;
    ui.tab('players');
  }
  socket.on('spectator:state', (s) => {
    if (!s || typeof s !== 'object') return;
    state = { invites: Array.isArray(s.invites) ? s.invites : [], sessions: Array.isArray(s.sessions) ? s.sessions : [], director: !!s.director };
    render();
  });
  render();

  function select(opts, value) {
    const node = el('select', { class: 'input' }, ...opts.map(([v, t]) => el('option', { value: v, text: t })));
    node.value = opts.some(([v]) => v === value) ? value : opts[0][0];
    return node;
  }
}

function ago(ts) {
  const m = Math.max(0, Math.round((Date.now() - Number(ts)) / 60000));
  return m < 1 ? 'just now' : m < 60 ? `${m} min` : `${Math.round(m / 60)} h`;
}

export function loadPrefs() {
  const d = { bg: 'solid', follow: 'auto', pos: 'top', scale: 1, overlays: [...OVERLAYS] };
  try {
    const p = JSON.parse(localStorage.getItem(PREFS_KEY) || 'null');
    if (p && typeof p === 'object') {
      if (typeof p.bg === 'string' && (/^(solid|transparent)$/.test(p.bg) || /^#[0-9a-f]{6}$/i.test(p.bg))) d.bg = p.bg;
      if (['auto', 'turn', 'director', 'off'].includes(p.follow)) d.follow = p.follow;
      if (['top', 'bottom'].includes(p.pos)) d.pos = p.pos;
      if (Number(p.scale) >= 0.5 && Number(p.scale) <= 3) d.scale = Number(p.scale);
      if (Array.isArray(p.overlays)) d.overlays = p.overlays.filter((o) => OVERLAYS.includes(o));
    }
  } catch { /* defaults */ }
  return d;
}

/** Query string for a stream link (defaults are left out). */
export function streamQuery(p) {
  const q = new URLSearchParams();
  if (p.bg && p.bg !== 'solid') q.set('bg', p.bg);
  if (p.follow && p.follow !== 'auto') q.set('follow', p.follow);
  if (p.pos === 'bottom') q.set('pos', 'bottom');
  if (p.scale && Number(p.scale) !== 1) q.set('scale', String(p.scale));
  const ov = OVERLAYS.filter((o) => p.overlays?.includes(o));
  if (ov.length !== OVERLAYS.length) q.set('overlays', ov.length ? ov.join(',') : 'none');
  const s = q.toString();
  return s ? `?${s}` : '';
}

/** Parse stream URL options (pure; exported for tests). */
export function parseStreamOptions(search) {
  const q = new URLSearchParams(search);
  const num = (k, lo, hi, d) => {
    const v = Number(q.get(k));
    return q.has(k) && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d;
  };
  const bgRaw = (q.get('bg') || 'solid').trim();
  const bg = bgRaw === 'transparent' ? 'transparent' : /^#?[0-9a-f]{6}$|^#?[0-9a-f]{3}$/i.test(bgRaw) ? `#${bgRaw.replace('#', '')}` : 'solid';
  const ovRaw = q.get('overlays');
  const overlays = ovRaw === null ? [...OVERLAYS] : ovRaw === 'none' ? [] : ovRaw.split(',').map((s) => s.trim()).filter((o) => OVERLAYS.includes(o));
  const follow = ['auto', 'turn', 'director', 'off'].includes(q.get('follow')) ? q.get('follow') : 'auto';
  return {
    bg,
    overlays,
    follow,
    pos: q.get('pos') === 'bottom' ? 'bottom' : 'top',
    scale: num('scale', 0.5, 3, 1),
    diceSeconds: num('dice', 2, 30, 7),
    cells: q.has('cells') ? num('cells', 4, 60, null) : null,
  };
}

// ================================================================ stream view
function streamView(ctx) {
  const { el, socket, bus, board } = ctx;
  const opts = parseStreamOptions(location.search);
  const page = document.body;
  if (opts.bg === 'transparent') page.dataset.bg = 'transparent';
  else if (opts.bg !== 'solid') page.style.setProperty('--stream-bg', opts.bg);
  page.style.setProperty('--stream-ui', String(opts.scale));
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;

  const strip = el('div', { class: 'stream-init', hidden: true, 'aria-label': 'Initiative' });
  const turn = el('div', { class: 'stream-turn', role: 'status', 'aria-live': 'polite' });
  const dice = el('div', { class: 'stream-dice', 'aria-live': 'polite' });
  const overlay = el('div', { class: 'stream-overlay', dataset: { pos: opts.pos } }, opts.overlays.includes('init') ? strip : null, opts.overlays.includes('turn') ? turn : null, opts.overlays.includes('dice') ? dice : null);
  document.getElementById('board').append(overlay);

  // ---------------------------------------------------------- initiative
  let combat = null;
  let lastTurn = null;
  let turnTimer = 0;
  const tokenOf = (id) => ctx.state.tokens?.get?.(id) ?? null;
  socket.on('initiative:state', (s) => {
    combat = s && typeof s === 'object' ? s : null;
    renderStrip();
    const key = combat?.active && combat.turnId ? `${combat.round}:${combat.turnId}` : combat?.active && combat.hiddenTurn ? `${combat.round}:hidden` : null;
    if (key && key !== lastTurn && lastTurn !== undefined) showTurn();
    lastTurn = key;
    wake();
  });
  function renderStrip() {
    strip.replaceChildren();
    const entries = combat?.active ? combat.entries ?? [] : [];
    strip.hidden = !entries.length;
    if (!entries.length) return;
    strip.append(el('div', { class: 'stream-round', text: combat.round > 0 ? `Round ${combat.round}` : 'Combat' }));
    for (const e of entries.slice(0, 16)) {
      const t = tokenOf(e.tokenId);
      const portrait = el('div', { class: 'stream-portrait', text: t?.image ? '' : (e.name || '?').slice(0, 1).toUpperCase() });
      if (t?.image && /^\/uploads\/[A-Za-z0-9._-]+$/.test(t.image)) portrait.style.backgroundImage = `url("${t.image}")`;
      else if (t?.color && /^#[0-9a-f]{3,8}$/i.test(t.color)) portrait.style.backgroundColor = t.color;
      const st = ctx.state.tokenStatus?.get?.(e.tokenId);
      strip.append(
        el(
          'div',
          { class: `stream-entry${e.id === combat.turnId ? ' active' : ''}${st && st.max > 0 && st.hp <= 0 ? ' down' : ''}` },
          portrait,
          el('span', { class: 'stream-entry-name', text: e.name || 'Unknown' }),
          el('span', { class: 'stream-entry-init', text: e.init === null || e.init === undefined ? '–' : String(e.init) })
        )
      );
    }
  }
  function showTurn() {
    const e = combat.entries?.find((x) => x.id === combat.turnId);
    if (!e && !combat.hiddenTurn) return;
    // A creature the audience cannot see: a neutral banner, never the previous visible turn.
    turn.textContent = `${combat.round > 0 ? `Round ${combat.round} · ` : ''}${e ? `${e.name || 'Someone'}’s turn` : 'Enemy turn'}`;
    turn.classList.add('show');
    clearTimeout(turnTimer);
    turnTimer = setTimeout(() => turn.classList.remove('show'), 4500);
  }
  lastTurn = undefined; // the first state after load sets the baseline without a banner
  socket.on('tokens:state', () => setTimeout(renderStrip, 0));

  // ---------------------------------------------------------------- dice
  function showRoll(msg) {
    if (!msg || msg.kind !== 'roll' || msg.hidden || !msg.roll || typeof msg.roll.total !== 'number') return;
    const r = msg.roll;
    const card = el(
      'div',
      { class: `stream-roll${r.crit === 'success' ? ' crit' : r.crit === 'fail' ? ' fumble' : ''}` },
      el('div', { class: 'stream-roll-who', text: msg.author?.name || 'Roll' }),
      el('div', { class: 'stream-roll-total', text: String(r.total) }),
      el('div', { class: 'stream-roll-what', text: [msg.text, r.expression].filter(Boolean).join(' · ') + (r.crit === 'success' ? ' · Natural 20!' : r.crit === 'fail' ? ' · Natural 1' : '') })
    );
    dice.prepend(card);
    while (dice.children.length > 3) dice.lastChild.remove();
    requestAnimationFrame(() => card.classList.add('show'));
    setTimeout(() => {
      card.classList.remove('show');
      setTimeout(() => card.remove(), 400);
    }, opts.diceSeconds * 1000);
  }
  bus.on('chat:message', showRoll);
  bus.on('chat:revealed', showRoll);

  // -------------------------------------------------------------- camera
  // Targets, by priority: a GM focus ping (for a few seconds), the director camera, the
  // active turn's token. The view eases toward the target in its own frame loop.
  let directorCam = null; // { x, y, w }
  let focus = null; // { x, y, until }
  socket.on('spectator:camera', (c) => {
    directorCam = c?.mode === 'director' && [c.x, c.y, c.w].every(Number.isFinite) ? { x: c.x, y: c.y, w: c.w } : null;
    wake();
  });
  socket.on('ping:show', (p) => {
    if (p?.focus && Number.isFinite(p.x) && Number.isFinite(p.y)) {
      focus = { x: p.x, y: p.y, until: performance.now() + 6000 };
      wake();
    }
  });
  bus.on('map:changed', () => {
    focus = null;
    setTimeout(wake, 50);
  });
  socket.on('token:moved', wake);
  socket.on('tokens:diff', wake);
  bus.on('cinematic:playing', (e) => !e?.playing && wake());

  const gridSize = () => ctx.state.map?.grid?.size || 70;
  function target(now) {
    if (opts.follow === 'off') return null;
    if (ctx.state.cinematic?.playing) return null; // F-055 drives the camera meanwhile
    if (focus && now < focus.until) return { x: focus.x, y: focus.y, scale: board.view.scale };
    focus = null;
    if (directorCam && (opts.follow === 'auto' || opts.follow === 'director')) return { x: directorCam.x, y: directorCam.y, scale: board.size.w / directorCam.w };
    if (opts.follow === 'director') return null;
    if (!combat?.active || !combat.turnId) return null;
    const e = combat.entries?.find((x) => x.id === combat.turnId);
    const t = e && tokenOf(e.tokenId);
    if (!t || (ctx.state.map?.active?.id && t.mapId && t.mapId !== ctx.state.map.active.id)) return null;
    const scale = opts.cells ? board.size.h / (opts.cells * gridSize()) : board.view.scale;
    return { x: t._vx ?? t.x, y: t._vy ?? t.y, scale };
  }

  let raf = 0;
  let last = 0;
  function wake() {
    if (!raf) {
      last = performance.now();
      raf = requestAnimationFrame(step);
    }
  }
  function step(now) {
    raf = 0;
    const dt = Math.min(100, now - last);
    last = now;
    const t = target(now);
    if (!t) return;
    const v = board.view;
    const cx = (board.size.w / 2 - v.x) / v.scale;
    const cy = (board.size.h / 2 - v.y) / v.scale;
    const goal = Math.min(8, Math.max(0.05, t.scale));
    const k = reduced ? 1 : 1 - Math.exp(-dt / 320); // critically damped-ish ease
    const ns = Math.exp(Math.log(v.scale) + (Math.log(goal) - Math.log(v.scale)) * k);
    const nx = cx + (t.x - cx) * k;
    const ny = cy + (t.y - cy) * k;
    const settled = Math.abs(nx - t.x) * ns < 0.5 && Math.abs(ny - t.y) * ns < 0.5 && Math.abs(ns - goal) / goal < 0.002;
    v.scale = settled ? goal : ns;
    board.centerOn(settled ? t.x : nx, settled ? t.y : ny);
    // Keep running while moving, and keep watching a moving token / an expiring focus.
    if (!settled || (focus && now < focus.until)) raf = requestAnimationFrame(step);
    else setTimeout(wake, 250);
  }
  wake();
}
