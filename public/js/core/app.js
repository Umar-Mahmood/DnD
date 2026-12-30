// Table page bootstrap: identity -> socket join -> load client modules -> sync.
import { createBus } from './bus.js';
import { createSocket } from './socket.js';
import { createConnection } from './connection.js';
import { createUI } from './ui.js';
import { createBoard } from './board.js';
import { createApi } from './api.js';
import { store } from './store.js';
import { el, isBoardShortcutAllowed, isTyping, NO_BOARD_KEYS } from './dom.js';

const $ = (sel) => document.querySelector(sel);

/** Load the modules listed in /js/modules/index.json and call init(ctx) on each. */
async function loadModules(ctx) {
  let names = [];
  try {
    const res = await fetch('/js/modules/index.json', { cache: 'no-cache' });
    names = await res.json();
    if (!Array.isArray(names)) throw new Error('index.json must be an array of module names');
  } catch (err) {
    console.error('[modules] could not read index.json', err);
    ctx.ui.toast('Could not load table features', { type: 'error' });
    return;
  }
  for (const name of names) {
    if (typeof name !== 'string' || !/^[a-z0-9_-]+$/i.test(name)) {
      console.error(`[modules] invalid module name "${name}"`);
      continue;
    }
    try {
      const mod = await import(`/js/modules/${name}.js`);
      if (typeof mod.init !== 'function') throw new Error('module does not export init(ctx)');
      await mod.init(ctx);
      ctx.modules.push(name);
    } catch (err) {
      console.error(`[modules] "${name}" failed to load`, err);
      ctx.ui.toast(`Feature "${name}" failed to load`, { type: 'error' });
    }
  }
}

/** Ask for a display name with the <dialog> in table.html. */
function askName(initial = '') {
  const dialog = $('#name-dialog');
  const input = $('#name-input');
  input.value = initial;
  dialog.showModal();
  input.focus();
  return new Promise((resolve) => {
    $('#name-form').addEventListener(
      'submit',
      (ev) => {
        ev.preventDefault();
        const name = input.value.trim().slice(0, 32);
        if (!name) return;
        dialog.close();
        resolve(name);
      },
      { once: false }
    );
    dialog.addEventListener('cancel', (ev) => ev.preventDefault());
  });
}

function fatal(message) {
  const host = $('#fatal');
  host.hidden = false;
  $('#fatal-message').textContent = message;
}

async function main() {
  const params = new URLSearchParams(location.search);
  // Spectator link (F-046): /table.html#watch=TOKEN or /stream.html#watch=TOKEN. The token
  // names the room on the server; it stays in the fragment so a reload (OBS) rejoins.
  const watchToken = new URLSearchParams(location.hash.slice(1)).get('watch');
  const spectating = typeof watchToken === 'string' && /^[A-Za-z0-9_-]{24,64}$/.test(watchToken);
  if (document.body.classList.contains('stream-page') && !spectating) {
    fatal('This stream link is incomplete. Copy it again from the GM\u2019s Spectators panel.');
    return;
  }
  let code = (params.get('room') || '').trim().toUpperCase();
  if (!spectating && !/^[A-Z0-9]{4,12}$/.test(code)) {
    location.replace('/');
    return;
  }

  // Player invite link (F-061): /table.html?room=CODE#invite=TOKEN lets a newcomer skip join
  // approval (and a lock). Read before the seat-link code below rewrites the fragment.
  let invite = spectating ? null : new URLSearchParams(location.hash.slice(1)).get('invite');
  if (invite !== null) {
    if (!/^[A-Za-z0-9_-]{24,64}$/.test(invite)) invite = null;
    history.replaceState(null, '', `${location.pathname}${location.search}`);
  }
  let approval = null; // ticket from the waiting room (roomsecurity-lobby.js)

  // Seat link (F-036 backup restore): /table.html?room=CODE#key=... resumes an imported
  // player's identity. The key lives in the fragment, so it is never sent in a request.
  const seatKey = spectating ? null : new URLSearchParams(location.hash.slice(1)).get('key');
  // QA2: a seat link resumes a named seat, so don't ask for a name (and don't rename the
  // seat to this device's name): join with no name, keep the seat's own.
  let seatName = null;
  let seatLink = false;
  if (seatKey !== null) {
    if (/^[A-Za-z0-9_-]{16,128}$/.test(seatKey)) {
      store.setKey(code, seatKey);
      seatLink = true;
    }
    history.replaceState(null, '', `${location.pathname}${location.search}`);
  }

  let name = store.getName();
  if (!name && !spectating && !seatLink) {
    name = await askName();
    store.setName(name);
  }

  const bus = createBus();
  const ui = createUI({
    tabsNav: $('#tabs'),
    tabsBody: $('#tab-panels'),
    actionsBar: $('#actions'),
    toastHost: $('#toasts'),
    bus,
    storageKey: `rollhaven:nav:${spectating ? 'watch' : code}`, // remembered open tab, per table
  });
  const board = createBoard($('#board'), bus);
  $('#board').append(
    el(
      'div',
      { class: 'board-controls' },
      el('button', { class: 'btn', type: 'button', title: 'Zoom in', 'aria-label': 'Zoom in', text: '+', onclick: () => board.zoomAt(1.25) }),
      el('button', { class: 'btn', type: 'button', title: 'Zoom out', 'aria-label': 'Zoom out', text: '\u2212', onclick: () => board.zoomAt(0.8) }),
      el('button', { class: 'btn', type: 'button', title: 'Fit map to screen', 'aria-label': 'Fit map', text: '\u2922', onclick: () => board.fitContent() })
    )
  );
  setTimeout(() => $('#board-hint')?.remove(), 8000);
  const socket = createSocket();

  /**
   * The context object handed to every client module's init(ctx).
   * Modules should treat room/me as read-only.
   */
  const ctx = {
    bus,
    socket,
    ui,
    board,
    store,
    api: createApi(() => (spectating ? watchToken : store.getKey(code))),
    el,
    room: null,
    me: null,
    players: [],
    state: {}, // shared client state between modules, e.g. state.map (maps module)
    modules: [],
    isGM: () => ctx.me?.role === 'gm',
    isSpectator: () => ctx.me?.role === 'spectator', // read-only viewer (F-046)
    // Board shortcuts must stand down while focus is in a field, a floating window or a panel.
    keys: { isBoardShortcutAllowed, isTyping, attr: NO_BOARD_KEYS },
  };
  window.__table = ctx; // handy for debugging in devtools

  // Top-bar room info
  $('#room-code').textContent = code;
  if (spectating) $('#room-code-btn').hidden = true;
  $('#room-code-btn').addEventListener('click', async () => {
    // The Invite dialog (invite.js) handles the chip when it is loaded; this is the fallback.
    if (ctx.ui.openInvite) return ctx.ui.openInvite();
    const link = `${location.origin}/table.html?room=${code}`;
    try {
      await navigator.clipboard.writeText(link);
      ui.toast('Invite link copied', { type: 'success' });
    } catch {
      ui.toast(`Invite link: ${link}`, { ms: 8000 });
    }
  });
  $('#panel-toggle').addEventListener('click', () => document.body.classList.toggle('panel-collapsed'));

  // Reconnect with backoff, status pill, restart notice, sleep/wake (F-053, core/connection.js).
  const connection = createConnection({ socket, bus, pill: $('#conn-status'), label: $('#conn-text') });
  ctx.connection = connection;
  const setStatus = (state, text) => connection.set(state, text);

  let initialised = false;
  let waiting = false; // in the F-061 waiting room, which re-asks by itself on reconnect
  async function joinRoom() {
    if (waiting) return;
    setStatus('joining');
    let res;
    const joinName = seatLink ? (seatName ?? '') : store.getName() || name;
    try {
      res = spectating
        ? await socket.request('spectator:join', { token: watchToken })
        : await socket.request('room:join', { code, name: joinName, key: store.getKey(code), invite: invite ?? undefined, approval: approval ?? undefined });
    } catch (err) {
      if (seatLink && !seatName && (err.code === 'approval_required' || /name/i.test(err.message))) {
        // The seat link's key no longer works (the GM issued a new one): join as a newcomer.
        seatLink = false;
        name = store.getName() || (await askName());
        store.setName(name);
        return joinRoom();
      }
      if (err.code === 'approval_required') {
        waiting = true;
        setStatus('connecting', 'Waiting for the GM…');
        let ticket = null;
        try {
          const { waitForApproval } = await import('/js/modules/roomsecurity-lobby.js');
          ticket = await waitForApproval({ socket, code, name: joinName, el });
        } catch (e) {
          console.error(e);
          fatal('This table approves new players, but the waiting room failed to load. Please refresh.');
        }
        waiting = false;
        if (!ticket) return;
        approval = ticket === 'open' ? null : ticket;
        return joinRoom();
      }
      if (err.code === 'join_denied') {
        fatal(err.message); // locked table, kick cooldown, too many attempts
        socket.raw.disconnect();
        return;
      }
      if (spectating && /not valid|full/i.test(err.message)) {
        fatal(err.message);
        socket.raw.disconnect();
      } else if (/not found/i.test(err.message)) {
        store.forgetRoom(code);
        fatal(`Room ${code} does not exist. Check the code with your GM.`);
      } else if (err.code === 'offline' || /did not respond|too fast|restarting/i.test(err.message)) {
        connection.joinFailed(); // transient: drop the link, the backoff retries the join
      } else {
        setStatus('error', err.message);
        ui.toast(err.message, { type: 'error' });
      }
      return;
    }
    if (res.key) store.setKey(code, res.key);
    if (seatLink && !seatName) {
      seatName = res.me.name; // reconnects keep the seat's name
      if (!store.getName()) store.setName(seatName);
    }
    invite = null;
    approval = null;
    ctx.room = res.room;
    ctx.me = res.me;
    ctx.players = res.players;
    code = res.room.code;
    if (!spectating) store.rememberRoom(res.room, res.me.role);

    document.title = `${res.room.name} · Rollhaven`;
    $('#room-name').textContent = res.room.name;
    const role = $('#role-badge');
    role.textContent = res.me.role === 'gm' ? 'Game Master' : res.me.role === 'spectator' ? 'Spectator' : 'Player';
    role.dataset.role = res.me.role;
    document.body.classList.toggle('is-gm', res.me.role === 'gm');
    document.body.classList.toggle('is-spectator', res.me.role === 'spectator');

    // Joined: queued requests (chat, rolls, sheet edits made while offline) may go now.
    socket.setReady(true);
    if (!initialised) {
      initialised = true;
      ui.setRole(res.me.role); // the side panel only lists the tools of this role
      await loadModules(ctx);
    }
    bus.emit('room:joined', { room: ctx.room, me: ctx.me });
    try {
      // Full resync: every module's onSync pushes its snapshot again.
      await socket.request('room:sync');
      connection.online(); // emits 'connection:restored' after an outage
    } catch (err) {
      if (err.code === 'offline' || /did not respond/i.test(err.message)) connection.joinFailed();
      else setStatus('error', err.message);
    }
  }

  socket.on('connect', joinRoom);
  socket.on('room:updated', (room) => {
    ctx.room = room;
    $('#room-name').textContent = room.name;
    bus.emit('room:updated', room);
  });
  socket.on('room:presence', (players) => {
    ctx.players = players;
    bus.emit('room:presence', players);
  });
}

main().catch((err) => {
  console.error(err);
  fatal('Something went wrong while loading the table. Please refresh.');
});
