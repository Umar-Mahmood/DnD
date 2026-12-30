// Room security (F-061): the GM's "Table access" section in the Players tab
// (join policy, waiting newcomers, invite links, kick / ban / co-GM, bans), the
// approve/deny pop-up when someone knocks, and, for everyone, what happens when
// you are removed or your role changes. The waiting room for newcomers is
// roomsecurity-lobby.js (loaded by the table bootstrap before modules).

const POLICY_TEXT = {
  open: ['Open', 'Anyone with the room code can take a seat.'],
  approval: ['Approval', 'Newcomers wait at the door until a GM lets them in. Invite links skip the wait.'],
  locked: ['Locked', 'Only existing seats can join. Invite links still work.'],
};
const USES = [[0, 'Unlimited uses'], [1, 'Single use'], [5, '5 uses'], [10, '10 uses']];
const EXPIRY = [[0, 'Never expires'], [60, 'Expires in 1 hour'], [1440, 'Expires in 1 day'], [10080, 'Expires in 7 days']];

/** Invite link for a token: the landing page asks for a name, then opens the table. */
export const inviteUrl = (origin, code, token) => `${origin}/?code=${encodeURIComponent(code)}#invite=${token}`;

export function init(ctx) {
  const { el, ui, socket, bus } = ctx;
  if (ctx.isSpectator()) return;
  ui.stylesheet('/css/modules/roomsecurity.css');

  // ------------------------------------------------------------ everyone
  socket.on('roomsecurity:removed', ({ kind } = {}) => {
    if (kind === 'ban') {
      ctx.store.setKey(ctx.room.code, null);
      ctx.store.forgetRoom(ctx.room.code);
    }
    socket.raw.io.opts.reconnection = false;
    const host = document.querySelector('#fatal');
    if (host) {
      host.hidden = false;
      host.querySelector('h2').textContent = kind === 'ban' ? 'You have been banned' : 'You were removed from the table';
      document.querySelector('#fatal-message').textContent =
        kind === 'ban' ? 'The GM has banned you from this table.' : 'The GM removed you from the table. You can rejoin in a minute if they let you back in.';
    }
  });
  socket.on('roomsecurity:role', ({ role } = {}) => {
    ui.toast(role === 'gm' ? 'You are now a Game Master. Reloading the table…' : 'You are now a player. Reloading the table…', { type: 'success' });
    setTimeout(() => location.reload(), 1200);
  });

  if (!ctx.isGM()) return;

  // ------------------------------------------------------------ GM panel
  const body = ui.section('players', { id: 'access', order: 12, title: 'Table access' });
  let state = { policy: 'open', ownerId: null, invites: [], bans: [], requests: [], kicked: [] };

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
      ui.toast(`${what}: ${text}`, { ms: 15000 });
    }
  };
  const select = (options, value) => el('select', { class: 'input' }, ...options.map(([v, label]) => el('option', { value: String(v), text: label, selected: String(v) === String(value) })));

  // ---- policy
  const policyName = `rs-policy-${Math.random().toString(36).slice(2)}`;
  const policyHint = el('p', { class: 'hint rs-policy-hint' });
  const radios = Object.entries(POLICY_TEXT).map(([value, [label]]) => {
    const input = el('input', { type: 'radio', name: policyName, value });
    input.addEventListener('change', async () => {
      if (!input.checked) return;
      const res = await call('roomsecurity:policy', { policy: value });
      if (!res) render();
    });
    return { value, input, node: el('label', { class: 'rs-policy-option' }, input, el('span', { text: label })) };
  });
  const policy = el('fieldset', { class: 'rs-policy' }, el('legend', { class: 'rs-sub', text: 'Who can join' }), el('div', { class: 'rs-policy-options' }, ...radios.map((r) => r.node)), policyHint);

  // ---- waiting newcomers
  const requestsList = el('ul', { class: 'list rs-requests' });
  const requestsBox = el('div', { class: 'rs-box' }, el('h4', { class: 'rs-sub', text: 'Waiting at the door' }), requestsList);

  // ---- invites
  const label = el('input', { class: 'input', maxlength: 40, placeholder: 'Label (optional)', 'aria-label': 'Invite label' });
  const uses = select(USES, 0);
  const expiry = select(EXPIRY, 1440);
  uses.setAttribute('aria-label', 'Invite uses');
  expiry.setAttribute('aria-label', 'Invite expiry');
  const inviteForm = el(
    'form',
    {
      class: 'rs-invite-create',
      onsubmit: async (ev) => {
        ev.preventDefault();
        const res = await call('roomsecurity:invite:create', { label: label.value.trim(), maxUses: Number(uses.value), expiresMin: Number(expiry.value) });
        if (res?.invite) {
          label.value = '';
          copy(inviteUrl(location.origin, ctx.room.code, res.invite.token), 'Invite link');
        }
      },
    },
    label,
    el('div', { class: 'rs-row' }, uses, expiry),
    el('button', { class: 'btn btn-sm btn-primary', type: 'submit', text: 'Create invite link' })
  );
  const invitesList = el('ul', { class: 'list rs-invites' });
  const invites = el(
    'details',
    { class: 'rs-box' },
    el('summary', { class: 'rs-sub', text: 'Invite links' }),
    el('p', { class: 'hint', text: 'An invite link lets a new player in without waiting for approval, even while the table is locked. The bare room code does not.' }),
    inviteForm,
    invitesList
  );

  // ---- players
  const playersList = el('ul', { class: 'list rs-players' });
  const bansList = el('ul', { class: 'list rs-bans' });
  const bansBox = el('div', { class: 'rs-box' }, el('h4', { class: 'rs-sub', text: 'Banned' }), bansList);

  body.append(
    policy,
    requestsBox,
    invites,
    el('div', { class: 'rs-box' }, el('h4', { class: 'rs-sub', text: 'Seats' }), playersList),
    bansBox
  );

  const btn = (text, onclick, cls = 'btn-ghost', title) => el('button', { class: `btn btn-sm ${cls}`, type: 'button', text, title: title ?? text, onclick });
  const amOwner = () => state.ownerId === ctx.me.id;
  const fmtTime = (t) => new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

  function inviteRow(inv) {
    const bits = [];
    bits.push(inv.maxUses ? `${inv.uses}/${inv.maxUses} used` : `${inv.uses} used`);
    if (inv.expiresAt) bits.push(`expires ${fmtTime(inv.expiresAt)}`);
    return el(
      'li',
      { class: 'row rs-invite' },
      el('span', { class: 'row-main' }, el('strong', { text: inv.label || 'Invite link' }), el('small', { class: 'hint', text: ` · ${bits.join(' · ')}` })),
      btn('Copy', () => copy(inviteUrl(location.origin, ctx.room.code, inv.token), 'Invite link')),
      btn('Revoke', () => call('roomsecurity:invite:revoke', { id: inv.id }), 'btn-danger')
    );
  }

  async function ban(p) {
    const ip = confirmBan(p);
    if (ip === null) return;
    const res = await call('roomsecurity:ban', { playerId: p.id, ip });
    if (res?.ban) ui.toast(`${p.name} is banned${res.ban.ipRequested && !res.ban.ip ? ' (their network address was not known: seat ban only)' : ''}`, { type: 'success' });
  }
  // Native confirm is enough here: two questions, both rare.
  function confirmBan(p) {
    if (!window.confirm(`Ban ${p.name}? Their seat is revoked and they cannot rejoin this table.`)) return null;
    return window.confirm(`Also block new seats from ${p.name}'s network address? (Recommended for guests. People sharing their Wi-Fi are blocked too.)`);
  }

  function playerRow(p) {
    const banned = state.bans.some((b) => b.playerId === p.id);
    if (banned) return null;
    const isMe = p.id === ctx.me.id;
    const owner = p.id === state.ownerId;
    const kickedUntil = state.kicked.find((k) => k.playerId === p.id)?.until;
    const actions = [];
    if (!isMe) {
      if (p.role === 'player') {
        if (p.online) actions.push(btn('Kick', () => call('roomsecurity:kick', { playerId: p.id }), 'btn-ghost', 'Disconnect them (their seat is kept)'));
        actions.push(btn('Ban', () => ban(p), 'btn-danger', 'Revoke their seat and block them'));
        actions.push(btn('Make GM', () => window.confirm(`Make ${p.name} a co-GM? They will see everything you see.`) && call('roomsecurity:promote', { playerId: p.id }), 'btn-ghost', 'Add as co-GM'));
        actions.push(
          btn('Seat link', async () => {
            if (!window.confirm(`Issue a new seat link for ${p.name}? Their current device's key stops working.`)) return;
            const res = await call('roomsecurity:seatlink', { playerId: p.id });
            if (res?.link) copy(`${location.origin}${res.link}`, 'Seat link');
          }, 'btn-ghost', 'A one-time link that opens this seat (lost key, new device)')
        );
      } else if (p.role === 'gm' && amOwner()) {
        if (p.online) actions.push(btn('Kick', () => call('roomsecurity:kick', { playerId: p.id })));
        actions.push(btn('Make player', () => call('roomsecurity:demote', { playerId: p.id }), 'btn-ghost', 'Remove their GM role'));
      }
      if (amOwner()) actions.push(btn('Make owner', () => window.confirm(`Transfer ownership of this table to ${p.name}? You stay a co-GM.`) && call('roomsecurity:transfer', { playerId: p.id }), 'btn-ghost', 'Transfer table ownership'));
    }
    return el(
      'li',
      { class: `row rs-player${p.online ? ' online' : ''}`, dataset: { playerId: p.id } },
      el(
        'span',
        { class: 'row-main' },
        el('span', { class: 'rs-name', text: p.name }),
        isMe ? el('small', { class: 'hint', text: ' (you)' }) : null,
        owner ? el('span', { class: 'rs-tag', text: 'Owner' }) : p.role === 'gm' ? el('span', { class: 'rs-tag', text: 'Co-GM' }) : null,
        kickedUntil ? el('small', { class: 'hint', text: ' · kicked' }) : null
      ),
      actions.length ? el('span', { class: 'rs-actions' }, ...actions) : null
    );
  }

  function render() {
    ui.badge?.('access', state.requests.length); // newcomers waiting at the door
    for (const r of radios) r.input.checked = r.value === state.policy;
    policyHint.textContent = POLICY_TEXT[state.policy]?.[1] ?? '';

    ui.clear(requestsList);
    requestsBox.hidden = !state.requests.length && state.policy !== 'approval';
    if (!state.requests.length) requestsList.append(el('li', { class: 'hint', text: 'Nobody is waiting.' }));
    for (const r of state.requests) {
      requestsList.append(
        el(
          'li',
          { class: 'row rs-request' },
          el('span', { class: 'row-main', text: r.name }),
          btn('Let in', () => call('roomsecurity:decide', { id: r.id, approve: true }), 'btn-primary'),
          btn('Deny', () => call('roomsecurity:decide', { id: r.id, approve: false }), 'btn-danger')
        )
      );
    }

    ui.clear(invitesList);
    for (const inv of state.invites) invitesList.append(inviteRow(inv));
    if (!state.invites.length) invitesList.append(el('li', { class: 'hint', text: 'No invite links yet.' }));

    ui.clear(playersList);
    const sorted = [...ctx.players].sort((a, b) => (b.role === 'gm') - (a.role === 'gm') || b.online - a.online || a.name.localeCompare(b.name));
    for (const p of sorted) {
      const row = playerRow(p);
      if (row) playersList.append(row);
    }

    ui.clear(bansList);
    bansBox.hidden = !state.bans.length;
    for (const b of state.bans) {
      const how = [b.account ? 'account' : null, b.ip ? 'network address' : null].filter(Boolean);
      bansList.append(
        el(
          'li',
          { class: 'row rs-ban' },
          el('span', { class: 'row-main' }, el('span', { class: 'rs-name', text: b.name }), el('small', { class: 'hint', text: ` · ${fmtTime(b.at)}${how.length ? ` · also ${how.join(' + ')}` : ''}` })),
          btn('Unban', () => window.confirm(`Lift the ban on ${b.name}? Their old link stays dead; send them a new seat link to let them back.`) && call('roomsecurity:unban', { id: b.id }))
        )
      );
    }
    renderKnocks();
  }

  // ---- knock pop-ups (one card per waiting newcomer)
  const knockHost = el('div', { class: 'rs-knocks', 'data-no-board-keys': '', 'aria-live': 'polite' });
  document.body.append(knockHost);
  const dismissed = new Set();
  function renderKnocks() {
    ui.clear(knockHost);
    for (const r of state.requests) {
      if (dismissed.has(r.id)) continue;
      knockHost.append(
        el(
          'div',
          { class: 'card rs-knock', role: 'alert' },
          el('p', { title: `${r.name} wants to join the table` }, el('strong', { text: r.name }), ' wants to join'),
          el(
            'div',
            { class: 'rs-row' },
            btn('Let in', () => call('roomsecurity:decide', { id: r.id, approve: true }), 'btn-primary'),
            btn('Deny', () => call('roomsecurity:decide', { id: r.id, approve: false }), 'btn-danger'),
            btn('Later', () => {
              dismissed.add(r.id);
              renderKnocks();
            }, 'btn-ghost', 'Hide (the request stays in Table › Access)')
          )
        )
      );
    }
  }

  socket.on('roomsecurity:state', (s) => {
    if (!s || typeof s !== 'object') return;
    state = { ...state, ...s };
    render();
  });
  socket.on('roomsecurity:request', ({ name } = {}) => {
    if (document.hidden) ui.toast(`${name} wants to join the table`, { ms: 6000 });
  });
  bus.on('room:presence', render);
  render();
}
