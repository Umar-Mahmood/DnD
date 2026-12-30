// Landing page: create a table, join one (name + colour), open the demo table,
// recent tables. The page reads fine without JavaScript; this adds the forms.
import { store } from './core/store.js';
import { createApi } from './core/api.js';
import { el, clear } from './core/dom.js';
import { mountLanding as mountAccounts } from './modules/accounts.js';
import { mountLanding as mountSchedule } from './modules/schedule-landing.js';

const api = createApi();
const $ = (sel) => document.querySelector(sel);
const createForm = $('#create-form');
const joinForm = $('#join-form');
const demoBtn = $('#demo-btn');

// Keys shared with the table's onboarding module (raw strings, not JSON).
const LS = 'rollhaven:onboarding:';
const demoKey = (code) => `${LS}demo:${code}`;
const colorKey = (code) => `${LS}color:${code}`;
const LAST_COLOR = `${LS}lastColor`;
const ls = {
  get(k) {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem(k, v);
    } catch {
      /* storage disabled */
    }
  },
  del(k) {
    try {
      localStorage.removeItem(k);
    } catch {
      /* storage disabled */
    }
  },
};

function showError(node, message) {
  node.textContent = message;
  node.hidden = !message;
}
const formError = (form) => form.querySelector('.form-error');

function busy(button, on, label) {
  button.disabled = on;
  if (on) {
    button.dataset.label ??= button.textContent;
    button.textContent = label;
  } else if (button.dataset.label) {
    button.textContent = button.dataset.label;
  }
}

const goToTable = (code, invite = null) => location.assign(`/table.html?room=${encodeURIComponent(code)}${invite ? `#invite=${invite}` : ''}`);

// Player invite link (F-061): /?code=CODE#invite=TOKEN. The token stays out of the address bar
// (and out of any request URL) and goes on to the table page in the fragment.
const inviteParam = new URLSearchParams(location.hash.slice(1)).get('invite');
const inviteToken = inviteParam && /^[A-Za-z0-9_-]{24,64}$/.test(inviteParam) ? inviteParam : null;
if (inviteParam !== null) history.replaceState(null, '', `${location.pathname}${location.search}`);

/**
 * How this visitor may join (F-061): { policy, seat, invite } or null when the check is not
 * available. Throws "Room not found" like the lookup does.
 */
async function accessOf(code) {
  try {
    return await api.post('/api/roomsecurity/access', { json: { code, key: store.getKey(code) ?? undefined, invite: inviteToken ?? undefined } });
  } catch (err) {
    if (err.status === 404) throw err;
    return null; // rate limited or unavailable: the table page has the final word
  }
}
const LOCKED_MSG = 'This table is locked: only players who already have a seat can join. Ask your GM for an invite link.';
const EXPIRED_MSG = 'This invite link has expired or was revoked. Ask your GM for a new one.';

// Prefill names and the colour from the last visit.
for (const input of document.querySelectorAll('input[name="playerName"]')) input.value = store.getName();
const lastColor = ls.get(LAST_COLOR);
const lastSwatch = lastColor && [...joinForm.querySelectorAll('input[name="color"]')].find((r) => r.value === lastColor);
if (lastSwatch) lastSwatch.checked = true;

// --------------------------------------------------------------- create
$('#cta-start').addEventListener('click', (ev) => {
  ev.preventDefault();
  $('#start').scrollIntoView({ block: 'start' });
  createForm.playerName.focus({ preventScroll: true });
  if (createForm.playerName.value) createForm.roomName.focus({ preventScroll: true });
});

createForm.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const button = createForm.querySelector('button[type="submit"]');
  showError(formError(createForm), '');
  busy(button, true, 'Creating…');
  try {
    const playerName = createForm.playerName.value.trim();
    const roomName = createForm.roomName.value.trim() || `${playerName}'s table`.slice(0, 60);
    const res = await api.post('/api/rooms', { json: { roomName, playerName } });
    store.setName(playerName);
    store.setKey(res.room.code, res.key);
    store.rememberRoom(res.room, 'gm');
    goToTable(res.room.code);
  } catch (err) {
    showError(formError(createForm), err.message);
    busy(button, false);
  }
});

// ----------------------------------------------------------------- join
$('#cta-join').addEventListener('click', (ev) => {
  ev.preventDefault();
  $('#join').scrollIntoView({ block: 'center' });
  (joinForm.code.value ? joinForm.playerName : joinForm.code).focus({ preventScroll: true });
});

joinForm.code.addEventListener('input', () => {
  joinForm.code.value = joinForm.code.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
});

joinForm.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const button = joinForm.querySelector('button[type="submit"]');
  showError(formError(joinForm), '');
  busy(button, true, 'Joining…');
  const code = joinForm.code.value.trim().toUpperCase();
  try {
    await api.get(`/api/rooms/${encodeURIComponent(code)}`);
    const access = await accessOf(code);
    const invite = access?.invite === 'valid' && code === presetCode ? inviteToken : null;
    if (access && !access.seat && !invite && access.policy !== 'open') {
      if (access.invite === 'invalid' && code === presetCode) throw new Error(EXPIRED_MSG);
      if (access.policy === 'locked') throw new Error(LOCKED_MSG);
      // approval: the table page shows the waiting room until a GM lets them in
    }
    store.setName(joinForm.playerName.value.trim());
    const color = joinForm.querySelector('input[name="color"]:checked')?.value;
    if (color) {
      ls.set(LAST_COLOR, color);
      ls.set(colorKey(code), color); // applied once by the table (onboarding module)
    }
    goToTable(code, invite);
  } catch (err) {
    showError(formError(joinForm), err.message === 'Room not found' ? 'No table with that code exists. Check it with your GM.' : err.message);
    busy(button, false);
  }
});

// An invite link (/?code=XXXX) opens the join screen: only a name and a colour are needed.
const presetCode = (new URLSearchParams(location.search).get('code') || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
if (presetCode) {
  joinForm.code.value = presetCode;
  joinForm.classList.add('invited');
  $('#join-title').textContent = 'You are invited';
  $('#join-hint').textContent = `Room ${presetCode}. Pick a name and a colour, then take your seat.`;
  const seat = joinForm.querySelector('button[type="submit"]');
  seat.textContent = 'Take a seat';
  seat.classList.replace('btn-secondary', 'btn-primary');
  joinForm.parentElement.classList.add('invite-mode'); // the join card comes first
  requestAnimationFrame(() => {
    $('#join').scrollIntoView({ block: 'center' });
    joinForm.playerName.focus({ preventScroll: true });
  });
  api
    .get(`/api/rooms/${encodeURIComponent(presetCode)}`)
    .then(async ({ room }) => {
      $('#join-title').textContent = `Join ${room.name}`;
      const access = await accessOf(presetCode).catch(() => null);
      if (!access || access.seat || access.invite === 'valid' || access.policy === 'open') return;
      if (access.invite === 'invalid') $('#join-hint').textContent = EXPIRED_MSG;
      else if (access.policy === 'locked') $('#join-hint').textContent = LOCKED_MSG;
      else {
        $('#join-hint').textContent = `Room ${presetCode}. The GM approves new players: after you pick a name you wait at the door until they let you in.`;
        seat.textContent = 'Ask to join';
      }
    })
    .catch(() => {
      $('#join-hint').textContent = `We could not find room ${presetCode}. Check the code with your GM.`;
    });
}

// ----------------------------------------------------------------- demo
demoBtn.disabled = false;
$('#cta-demo').addEventListener('click', (ev) => {
  ev.preventDefault();
  $('#demo').scrollIntoView({ block: 'center' });
  demoBtn.focus({ preventScroll: true });
});
demoBtn.addEventListener('click', async () => {
  const error = $('#demo-error');
  showError(error, '');
  busy(demoBtn, true, 'Setting the table…');
  try {
    const res = await api.post('/api/onboarding/demo', { json: { playerName: store.getName() || '' } });
    if (!store.getName()) store.setName(res.me.name);
    store.setKey(res.room.code, res.key);
    store.rememberRoom(res.room, 'gm');
    ls.set(demoKey(res.room.code), String(res.demo.expiresAt));
    goToTable(res.room.code);
  } catch (err) {
    showError(error, err.message);
    busy(demoBtn, false);
  }
});

// -------------------------------------------------------- recent tables
function ago(ts) {
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 90) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400 * 1.5) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

function renderRecent() {
  const now = Date.now();
  const list = $('#recent-list');
  clear(list);
  let shown = 0;
  for (const r of store.recentRooms()) {
    const demoUntil = Number(ls.get(demoKey(r.code))) || 0;
    if (demoUntil && demoUntil < now) {
      // Expired demo tables are gone on the server; forget them here too.
      store.forgetRoom(r.code);
      ls.del(demoKey(r.code));
      continue;
    }
    shown++;
    const hoursLeft = demoUntil ? Math.max(1, Math.round((demoUntil - now) / 3600000)) : 0;
    list.append(
      el(
        'li',
        { 'data-room': r.code },
        el(
          'a',
          { class: 'recent-item', href: `/table.html?room=${encodeURIComponent(r.code)}` },
          el('span', { class: 'recent-name', text: r.name }),
          el(
            'span',
            { class: 'recent-meta' },
            el('span', { class: `tag ${r.role === 'gm' ? 'tag-gm' : ''}`, text: r.role === 'gm' ? 'GM' : 'Player' }),
            demoUntil ? el('span', { class: 'tag tag-demo', text: `Demo · ${hoursLeft} h left` }) : null,
            ` ${r.code}${r.ts ? ` · ${ago(r.ts)}` : ''}`
          )
        ),
        el('button', {
          class: 'btn btn-ghost btn-sm recent-forget',
          type: 'button',
          title: 'Remove from this list',
          'aria-label': `Remove ${r.name} from recent tables`,
          text: '✕',
          onclick: () => {
            store.forgetRoom(r.code);
            renderRecent();
          },
        })
      )
    );
  }
  $('#recent').hidden = !shown;
}
renderRecent();

// Optional accounts (F-013): sign-in button, "My tables", settings.
mountAccounts().catch(() => {});

// Next session on the table lists (F-047).
mountSchedule();
