import { store } from './core/store.js';
import { createApi } from './core/api.js';
import { el, clear } from './core/dom.js';

const api = createApi();
const createForm = document.querySelector('#create-form');
const joinForm = document.querySelector('#join-form');

function showError(form, message) {
  const node = form.querySelector('.form-error');
  node.textContent = message;
  node.hidden = !message;
}

function busy(form, on) {
  for (const b of form.querySelectorAll('button')) b.disabled = on;
}

const goToTable = (code) => location.assign(`/table.html?room=${encodeURIComponent(code)}`);

// Prefill names from the last session.
for (const input of document.querySelectorAll('input[name="playerName"]')) input.value = store.getName();

// ?code=XXXX in the URL prefills the join form.
const presetCode = new URLSearchParams(location.search).get('code');
if (presetCode) joinForm.code.value = presetCode.toUpperCase().slice(0, 12);

createForm.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  showError(createForm, '');
  busy(createForm, true);
  try {
    const playerName = createForm.playerName.value.trim();
    const res = await api.post('/api/rooms', { json: { roomName: createForm.roomName.value.trim(), playerName } });
    store.setName(playerName);
    store.setKey(res.room.code, res.key);
    store.rememberRoom(res.room, 'gm');
    goToTable(res.room.code);
  } catch (err) {
    showError(createForm, err.message);
    busy(createForm, false);
  }
});

joinForm.code.addEventListener('input', () => {
  joinForm.code.value = joinForm.code.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
});

joinForm.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  showError(joinForm, '');
  busy(joinForm, true);
  const code = joinForm.code.value.trim().toUpperCase();
  try {
    await api.get(`/api/rooms/${encodeURIComponent(code)}`);
    store.setName(joinForm.playerName.value.trim());
    goToTable(code);
  } catch (err) {
    showError(joinForm, err.message === 'Room not found' ? 'No table with that code exists.' : err.message);
    busy(joinForm, false);
  }
});

// Recent tables
const recent = store.recentRooms();
if (recent.length) {
  const list = document.querySelector('#recent-list');
  clear(list);
  for (const r of recent) {
    list.append(
      el(
        'li',
        {},
        el(
          'a',
          { class: 'recent-item', href: `/table.html?room=${encodeURIComponent(r.code)}` },
          el('span', { class: 'recent-name', text: r.name }),
          el('span', { class: 'recent-meta', text: `${r.code} · ${r.role === 'gm' ? 'GM' : 'Player'}` })
        )
      )
    );
  }
  document.querySelector('#recent').hidden = false;
}
