// Invite dialog (UX pass): every link the table hands out, in one place, from
// the top bar ("Invite" button or the room code chip).
//
//   Players     the join link + QR code for new players; for a GM, how the join
//               policy treats it and personal invite links that skip the wait.
//   Seat links  (GM) a link that signs an existing seat in on a new device,
//               including seats restored from a backup.
//   Spectators  (GM) read-only watch links and OBS stream links.
//
// The links themselves still come from their modules' socket events
// (roomsecurity:*, backup:seat*, spectator:*); the management panels stay in
// Table › Access, Table › Backup and Table › Players.

import { encodeQR, qrPath } from './onboarding-qr.js';
import { inviteUrl } from './roomsecurity.js';
import { streamQuery, loadPrefs } from './spectator.js';

const POLICY_NOTE = {
  open: 'Anyone with this link or the room code can take a seat.',
  approval: 'Newcomers with this link wait at the door until a GM lets them in. A personal invite link skips the wait.',
  locked: 'The table is locked: this link does not let new players in. Send a personal invite link instead.',
};

export function init(ctx) {
  const { el, ui, socket, bus } = ctx;
  if (ctx.isSpectator?.()) return;
  ui.stylesheet('/css/modules/invite.css');
  const isGM = ctx.isGM();
  const code = () => ctx.room?.code ?? '';
  const joinUrl = () => `${location.origin}/?code=${encodeURIComponent(code())}`;

  let sec = { policy: 'open', invites: [] };
  let spec = { invites: [] };
  let seats = []; // restored backup seats: [{ id, name, claimed }]
  const seatLinks = new Map(); // playerId -> url (shown until the dialog closes)
  let fresh = null; // the personal invite just created { token }
  let pane = 'players';

  if (isGM) {
    socket.on('roomsecurity:state', (s) => {
      if (s && typeof s === 'object') sec = { ...sec, ...s };
      if (dialog.open) render();
    });
    socket.on('spectator:state', (s) => {
      if (s && typeof s === 'object') spec = { invites: Array.isArray(s.invites) ? s.invites : [] };
      if (dialog.open) render();
    });
    socket.on('backup:seats', ({ seats: list } = {}) => {
      seats = Array.isArray(list) ? list : [];
      if (dialog.open) render();
    });
  }
  bus.on('room:presence', () => dialog.open && render());

  const call = async (event, data) => {
    try {
      return await socket.request(event, data);
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
      return null;
    }
  };
  async function copy(text, what, btn) {
    try {
      await navigator.clipboard.writeText(text);
      ui.toast(`${what} copied`, { type: 'success' });
      if (btn) {
        const was = btn.textContent;
        btn.textContent = 'Copied';
        setTimeout(() => (btn.textContent = was), 1500);
      }
    } catch {
      ui.toast('Select the link and press Ctrl+C (⌘C) to copy it', { ms: 5000 });
    }
  }

  function qrSvg(text) {
    const NS = 'http://www.w3.org/2000/svg';
    const qr = encodeQR(text);
    const n = qr.size + 8;
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${n} ${n}`);
    svg.setAttribute('class', 'inv-qr');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'QR code of the link');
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
  /** Read-only link field + Copy button (+ optional QR). */
  function linkRow(url, what, { qr = false, autofocus = false } = {}) {
    const input = el('input', { class: 'input inv-link', readonly: true, value: url, 'aria-label': what, onfocus: (ev) => ev.target.select() });
    const btn = el('button', { class: 'btn btn-primary btn-sm', type: 'button', text: 'Copy', 'data-autofocus': autofocus || undefined });
    btn.addEventListener('click', () => copy(url, what, btn));
    let code = null;
    if (qr) {
      try {
        code = el('div', { class: 'inv-qr-wrap' }, qrSvg(url), el('span', { class: 'hint', text: 'Scan with a phone camera' }));
      } catch {
        /* too long for our QR versions */
      }
    }
    return el('div', { class: 'inv-linkbox' }, el('div', { class: 'inv-row' }, input, btn), code);
  }
  const btn = (text, onclick, cls = 'btn-ghost', title) => el('button', { class: `btn btn-sm ${cls}`, type: 'button', text, title: title ?? text, onclick });

  // ------------------------------------------------------------------ dialog
  const tabsBar = el('div', { class: 'inv-tabs', role: 'tablist', 'aria-label': 'Kind of link' });
  const body = el('div', { class: 'inv-body', role: 'tabpanel' });
  const dialog = el(
    'dialog',
    { class: 'dialog inv-dialog', 'aria-labelledby': 'inv-title', 'data-no-board-keys': '' },
    el(
      'div',
      { class: 'inv-head' },
      el('h2', { id: 'inv-title', text: 'Invite' }),
      el('button', { class: 'btn btn-ghost btn-sm btn-icon', type: 'button', 'aria-label': 'Close invite dialog', text: '✕', onclick: () => dialog.close() })
    ),
    tabsBar,
    body
  );
  dialog.addEventListener('click', (ev) => ev.target === dialog && dialog.close());
  dialog.addEventListener('close', () => {
    seatLinks.clear();
    fresh = null;
  });
  document.body.append(dialog);

  const PANES = [
    { id: 'players', label: 'Player invite', hint: 'New players join with this' },
    { id: 'seats', label: 'Seat links', hint: 'An existing player on a new device', gm: true },
    { id: 'spectators', label: 'Spectators & stream', hint: 'Read-only viewers, OBS', gm: true },
  ].filter((p) => !p.gm || isGM);

  function render() {
    ui.clear(tabsBar);
    for (const p of PANES) {
      tabsBar.append(
        el(
          'button',
          { class: `inv-tab${p.id === pane ? ' active' : ''}`, type: 'button', role: 'tab', 'aria-selected': String(p.id === pane), dataset: { pane: p.id }, onclick: () => selectPane(p.id) },
          el('strong', { text: p.label }),
          el('small', { text: p.hint })
        )
      );
    }
    tabsBar.hidden = PANES.length < 2;
    ui.clear(body);
    if (pane === 'seats') renderSeats();
    else if (pane === 'spectators') renderSpectators();
    else renderPlayers();
  }

  function renderPlayers() {
    body.append(
      el('p', { class: 'inv-lead', text: 'Send this link to your players. They type a name and pick a colour: no account, no install.' }),
      el('div', { class: 'inv-code' }, el('span', { class: 'hint', text: 'Room code' }), el('strong', { text: code() })),
      linkRow(joinUrl(), 'Invite link', { qr: true, autofocus: true })
    );
    if (!isGM) return;
    body.append(el('p', { class: `inv-policy inv-policy-${sec.policy}`, text: POLICY_NOTE[sec.policy] ?? POLICY_NOTE.open }));
    const box = el('div', { class: 'inv-box' }, el('h3', { class: 'inv-sub', text: 'Personal invite links' }), el('p', { class: 'hint', text: 'A personal link lets someone in without waiting for approval, even while the table is locked. Single use, valid for 7 days.' }));
    if (fresh) box.append(linkRow(inviteUrl(location.origin, code(), fresh.token), 'Personal invite link', { qr: true }));
    box.append(
      btn('Create a personal invite link', async () => {
        const res = await call('roomsecurity:invite:create', { label: 'Personal link', maxUses: 1, expiresMin: 10080 });
        if (res?.invite) {
          fresh = res.invite;
          render();
          copy(inviteUrl(location.origin, code(), res.invite.token), 'Personal invite link');
        }
      }, 'btn-secondary')
    );
    if (sec.invites.length) {
      const list = el('ul', { class: 'list inv-list' });
      for (const inv of sec.invites) {
        const bits = [inv.maxUses ? `${inv.uses}/${inv.maxUses} used` : `${inv.uses} used`];
        if (inv.expiresAt) bits.push(`until ${new Date(inv.expiresAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`);
        list.append(
          el(
            'li',
            { class: 'row' },
            el('span', { class: 'row-main' }, el('strong', { text: inv.label || 'Invite link' }), el('small', { class: 'hint', text: ` · ${bits.join(' · ')}` })),
            btn('Copy', (ev) => copy(inviteUrl(location.origin, code(), inv.token), 'Invite link', ev.currentTarget)),
            btn('Revoke', () => call('roomsecurity:invite:revoke', { id: inv.id }), 'btn-danger')
          )
        );
      }
      box.append(list);
    }
    box.append(el('p', { class: 'hint inv-more' }, 'Who may join, waiting players, kicks and bans: ', el('button', { class: 'linklike', type: 'button', text: 'Table › Access', onclick: () => (dialog.close(), document.body.classList.remove('panel-collapsed'), ui.activate('access')) })));
    body.append(box);
  }

  function renderSeats() {
    body.append(el('p', { class: 'inv-lead', text: 'A seat link signs an existing player back in as their character: for a new phone, a cleared browser, or players restored from a backup. Send each link only to that player.' }));
    const restored = new Map(seats.map((s) => [s.id, s]));
    const players = ctx.players.filter((p) => p.role === 'player');
    if (!players.length) {
      body.append(el('p', { class: 'empty-note', text: 'No player seats yet. New players use the Player invite.' }));
      return;
    }
    const list = el('ul', { class: 'list inv-list inv-seats' });
    for (const p of players.sort((a, b) => a.name.localeCompare(b.name))) {
      const seat = restored.get(p.id);
      const link = seatLinks.get(p.id);
      const status = seat && !seat.claimed ? 'restored, not claimed yet' : p.online ? 'online now' : 'offline';
      const row = el(
        'li',
        { class: 'inv-seat' },
        el(
          'div',
          { class: 'row' },
          el('span', { class: 'row-main' }, el('strong', { text: p.name }), el('small', { class: 'hint', text: ` · ${status}` })),
          link
            ? null
            : btn('Get seat link', async () => {
                let res;
                if (seat && !seat.claimed) res = await call('backup:seat:link', { playerId: p.id });
                else {
                  if (!window.confirm(`Make a new seat link for ${p.name}? The device they use now is signed out of this seat.`)) return;
                  res = await call('roomsecurity:seatlink', { playerId: p.id });
                }
                if (res?.link) {
                  seatLinks.set(p.id, `${location.origin}${res.link}`);
                  render();
                  copy(`${location.origin}${res.link}`, `Seat link for ${p.name}`);
                }
              }, 'btn-secondary', seat && !seat.claimed ? 'The link for this restored seat (works once)' : 'A new one-time link (the old device is signed out)')
        ),
        link ? linkRow(link, `Seat link for ${p.name}`) : null
      );
      list.append(row);
    }
    body.append(list);
  }

  function renderSpectators() {
    const prefs = loadPrefs();
    const watchUrl = (inv) => `${location.origin}/table.html#watch=${inv.token}`;
    const streamUrl = (inv) => `${location.origin}/stream.html${streamQuery(prefs)}#watch=${inv.token}`;
    body.append(el('p', { class: 'inv-lead', text: 'Spectators watch read-only: they see what the players see together, never GM-only or private things, and cannot chat, roll or move anything. A stream link is the same view made for OBS (map and big overlays only).' }));
    if (!spec.invites.length) body.append(el('p', { class: 'empty-note', text: 'No spectator links yet.' }));
    const list = el('ul', { class: 'list inv-list' });
    for (const inv of spec.invites) {
      list.append(
        el(
          'li',
          { class: 'row' },
          el('span', { class: 'row-main' }, el('strong', { text: inv.label || 'Spectator link' }), el('small', { class: 'hint', text: ` · ${inv.watching ?? 0}${inv.max ? `/${inv.max}` : ''} watching` })),
          btn('Watch link', (ev) => copy(watchUrl(inv), 'Spectator link', ev.currentTarget), 'btn-secondary', 'A read-only table link for friends'),
          btn('Stream link', (ev) => copy(streamUrl(inv), 'Stream link', ev.currentTarget), 'btn-secondary', 'For OBS: a browser source with this link')
        )
      );
    }
    body.append(
      list,
      btn('New spectator link', async () => {
        const res = await call('spectator:invite:create', { label: 'Spectators', max: 0 });
        if (res?.invite) copy(watchUrl(res.invite), 'Spectator link');
      }, 'btn-primary'),
      el('p', { class: 'hint inv-more' }, 'Stream look (background, overlays, camera), who is watching, revoking: ', el('button', { class: 'linklike', type: 'button', text: 'Table › Players', onclick: () => (dialog.close(), document.body.classList.remove('panel-collapsed'), ui.activate('players')) }))
    );
  }

  async function selectPane(id) {
    pane = id;
    render();
    dialog.querySelector('.inv-tab.active')?.focus();
    if (isGM && id === 'seats') {
      const res = await call('backup:seats', {});
      if (res?.seats) {
        seats = res.seats;
        if (pane === 'seats') render();
      }
    }
  }
  function open(which) {
    const id = which && PANES.some((p) => p.id === which) ? which : pane;
    if (!dialog.open) dialog.showModal();
    selectPane(id);
    dialog.querySelector('[data-autofocus]')?.focus();
  }

  ui.openInvite = open;
  const action = ui.action({ id: 'invite', label: 'Invite', icon: '✉', title: isGM ? 'Invite players, seat links, spectators' : 'Invite friends to this table', order: 5, onClick: () => open() });
  action.setAttribute('aria-haspopup', 'dialog');
  ui.command?.({ id: 'invite-players', label: 'Invite players (link & QR)', keywords: 'invite share link qr join code', run: () => open('players') });
  if (isGM) {
    ui.command?.({ id: 'invite-seats', label: 'Seat link for a player', keywords: 'seat link new device lost key restore backup', run: () => open('seats') });
    ui.command?.({ id: 'invite-spectators', label: 'Spectator or stream link', keywords: 'spectator stream obs watch twitch', run: () => open('spectators') });
  }
}
