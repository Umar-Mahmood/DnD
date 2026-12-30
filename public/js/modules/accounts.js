// F-013 Simple accounts (client). Accounts are optional: guests play exactly
// as before with per-room keys in localStorage.
//
//  - init(ctx): on the table page, a signed-in user's current seat is linked
//    to their account (so it opens on any device).
//  - mountLanding(): sign in / sign up / recovery, "My tables", settings.
//
// The session cookie is HttpOnly; every write sends the X-CSRF-Token that
// GET /api/accounts/me returns (readable by our own pages only).
import { el, clear } from '../core/dom.js';
import { store } from '../core/store.js';

const API = '/api/accounts';
const KEY_PREFIX = 'rollhaven:key:'; // store.js: per-room player keys (JSON strings)
let csrf = null;

async function call(method, path, json) {
  const headers = {};
  if (json !== undefined) headers['Content-Type'] = 'application/json';
  if (csrf && method !== 'GET') headers['X-CSRF-Token'] = csrf;
  let res;
  try {
    res = await fetch(API + path, { method, headers, body: json === undefined ? undefined : JSON.stringify(json), credentials: 'same-origin' });
  } catch {
    throw new Error('Network error');
  }
  const data = await res.json().catch(() => null);
  if (data && 'csrf' in data) csrf = data.csrf;
  if (!res.ok || data?.ok === false) throw Object.assign(new Error(data?.error || `Request failed (${res.status})`), { status: res.status });
  return data;
}

export const accounts = {
  me: () => call('GET', '/me'),
  signup: (b) => call('POST', '/signup', b),
  login: (b) => call('POST', '/login', b),
  recover: (b) => call('POST', '/recover', b),
  logout: () => call('POST', '/logout', {}),
  logoutAll: () => call('POST', '/logout-all', {}),
  update: (b) => call('PATCH', '/me', b),
  password: (b) => call('POST', '/password', b),
  recoveryCodes: (b) => call('POST', '/recovery-codes', b),
  remove: (b) => call('POST', '/me/delete', b),
  tables: () => call('GET', '/tables'),
  claim: (seats) => call('POST', '/tables/claim', { seats }),
  open: (code, playerId) => call('POST', `/tables/${encodeURIComponent(code)}/open`, { playerId }),
  unlink: (code, playerId) => call('POST', `/tables/${encodeURIComponent(code)}/unlink`, { playerId }),
};

/** Seats this browser holds keys for: [{ code, key }]. */
function localSeats() {
  const out = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k?.startsWith(KEY_PREFIX)) continue;
      const code = k.slice(KEY_PREFIX.length);
      const key = store.getKey(code);
      if (/^[A-Z0-9]{4,12}$/.test(code) && typeof key === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(key)) out.push({ code, key });
    }
  } catch {
    /* storage disabled */
  }
  return out;
}

function forgetLocal(code) {
  try {
    localStorage.removeItem(KEY_PREFIX + code);
  } catch {
    /* storage disabled */
  }
  store.forgetRoom(code);
}

// ------------------------------------------------------------ table page

export function init(ctx) {
  const code = ctx.room?.code;
  const key = code && store.getKey(code);
  if (!key) return;
  // Not awaited: never delay the table for an optional feature.
  (async () => {
    const { account } = await accounts.me();
    if (!account) return;
    const res = await accounts.claim([{ code, key }]);
    if (res.claimed.some((c) => c.new)) ctx.ui.toast(`Seat saved to your account (${account.username})`, { type: 'success' });
  })().catch(() => {
    /* offline or signed out: guests are unaffected */
  });
}

// ------------------------------------------------------------ landing page

function ago(ts) {
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 90) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400 * 1.5) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

const field = (label, input, hint) => el('label', { class: 'field' }, el('span', { class: 'field-label', text: label }), input, hint ? el('span', { class: 'hint', text: hint }) : null);
const errorLine = () => el('p', { class: 'form-error', role: 'alert', hidden: true });
function showError(node, msg) {
  node.textContent = msg || '';
  node.hidden = !msg;
}
async function busy(button, label, fn) {
  const text = button.textContent;
  button.disabled = true;
  button.textContent = label;
  try {
    return await fn();
  } finally {
    button.disabled = false;
    button.textContent = text;
  }
}

function dialog(title, ...body) {
  const d = el(
    'dialog',
    { class: 'dialog account-dialog', 'aria-labelledby': 'acct-dlg-title' },
    el('button', { class: 'btn btn-ghost btn-sm account-close', type: 'button', 'aria-label': 'Close', text: '✕', onclick: () => d.close() }),
    el('h2', { id: 'acct-dlg-title', text: title }),
    ...body
  );
  d.addEventListener('close', () => d.remove());
  document.body.append(d);
  d.showModal();
  return d;
}

function codesView(codes, onDone) {
  const text = `Rollhaven recovery codes\nEach code works once. Keep them somewhere safe.\n\n${codes.join('\n')}\n`;
  const saved = el('input', { type: 'checkbox' });
  const done = el('button', { class: 'btn btn-primary btn-block', type: 'button', text: 'Done', disabled: true, onclick: onDone });
  saved.addEventListener('change', () => (done.disabled = !saved.checked));
  return el(
    'div',
    { class: 'account-codes' },
    el('p', { class: 'muted', text: 'These one-time recovery codes are the only way back in if you forget your password (there is no email reset). Each works once. Save them now: they will not be shown again.' }),
    el('ol', { class: 'account-code-list' }, codes.map((c) => el('li', { text: c }))),
    el(
      'div',
      { class: 'account-row' },
      el('button', {
        class: 'btn btn-sm',
        type: 'button',
        text: 'Copy',
        onclick: async (ev) => {
          try {
            await navigator.clipboard.writeText(text);
            ev.target.textContent = 'Copied';
          } catch {
            ev.target.textContent = 'Copy failed';
          }
        },
      }),
      el('button', {
        class: 'btn btn-sm',
        type: 'button',
        text: 'Download .txt',
        onclick: () => {
          const a = el('a', { href: URL.createObjectURL(new Blob([text], { type: 'text/plain' })), download: 'rollhaven-recovery-codes.txt' });
          document.body.append(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(a.href), 1000);
        },
      })
    ),
    el('label', { class: 'account-check' }, saved, el('span', { text: 'I have saved my recovery codes' })),
    done
  );
}

export async function mountLanding() {
  const nav = document.querySelector('.landing-nav');
  const start = document.querySelector('#start');
  if (!nav || !start) return;
  document.head.append(el('link', { rel: 'stylesheet', href: '/css/modules/accounts.css' }));

  let account = null;
  let tables = [];

  const navBtn = el('button', { class: 'nav-account', type: 'button', text: 'Sign in' });
  nav.append(navBtn);
  navBtn.addEventListener('click', () => (account ? openSettings() : openAuth('login')));

  const list = el('ul', { class: 'recent-list' });
  const syncBox = el('div', { class: 'account-sync', hidden: true });
  const empty = el('p', { class: 'muted account-empty', hidden: true, text: 'No tables yet. Tables you create or join while signed in show up here, on every device.' });
  const section = el(
    'section',
    { id: 'my-tables', class: 'recent account-tables', 'aria-labelledby': 'my-tables-title', hidden: true },
    el('h3', { id: 'my-tables-title', text: 'My tables' }),
    syncBox,
    empty,
    list
  );
  const pitch = el(
    'p',
    { class: 'account-pitch muted', hidden: true },
    'Want these tables on your phone too? ',
    el('button', { class: 'btn-link', type: 'button', text: 'Create a free account', onclick: () => openAuth('signup') }),
    ' (optional, no email needed).'
  );
  const recent = document.querySelector('#recent');
  if (recent) recent.before(section, pitch);
  else start.append(section, pitch);

  async function refresh() {
    try {
      account = (await accounts.me()).account;
    } catch {
      account = null;
    }
    tables = [];
    if (account) {
      try {
        tables = (await accounts.tables()).tables;
      } catch {
        /* shown as empty */
      }
      if (!store.getName()) for (const input of document.querySelectorAll('input[name="playerName"]')) if (!input.value) input.value = account.displayName;
    }
    render();
  }

  function render() {
    navBtn.textContent = account ? account.displayName : 'Sign in';
    navBtn.title = account ? `Signed in as ${account.username}: account settings` : 'Sign in or create an account (optional)';
    navBtn.classList.toggle('signed-in', !!account);
    section.hidden = !account;
    pitch.hidden = !!account || !store.recentRooms().length;
    if (!account) return;

    clear(list);
    for (const t of tables) {
      list.append(
        el(
          'li',
          { 'data-room': t.code, 'data-player': t.playerId },
          el(
            'button',
            { class: 'recent-item account-open', type: 'button', title: `Open ${t.name} as ${t.playerName}`, onclick: (ev) => openTable(t, ev.currentTarget) },
            el('span', { class: 'recent-name', text: t.name }),
            el(
              'span',
              { class: 'recent-meta' },
              el('span', { class: `tag ${t.role === 'gm' ? 'tag-gm' : ''}`, text: t.role === 'gm' ? 'GM' : 'Player' }),
              t.online ? el('span', { class: 'tag tag-live', text: `${t.online} online` }) : null,
              ` ${t.code} · ${t.playerName}`
            ),
            el('span', { class: 'recent-meta', text: `Last active ${ago(t.lastActive)}` })
          ),
          el('button', {
            class: 'btn btn-ghost btn-sm recent-forget',
            type: 'button',
            title: 'Unlink from my account',
            'aria-label': `Unlink ${t.name} from my account`,
            text: '✕',
            onclick: async () => {
              if (!confirm(`Unlink "${t.name}" from your account? The table itself is not deleted, and this device keeps its key.`)) return;
              await accounts.unlink(t.code, t.playerId).catch((err) => alert(err.message));
              refresh();
            },
          })
        )
      );
    }
    empty.hidden = tables.length > 0;

    // Seats on this device that the account does not hold yet.
    const linked = new Set(tables.map((t) => t.code));
    const pending = localSeats().filter((s) => !linked.has(s.code));
    clear(syncBox);
    syncBox.hidden = !pending.length;
    if (pending.length) {
      const status = el('span', { class: 'muted', role: 'status' });
      const btn = el('button', {
        class: 'btn btn-secondary btn-sm',
        type: 'button',
        text: `Add ${pending.length === 1 ? 'it' : 'them'} to my account`,
        onclick: () =>
          busy(btn, 'Adding…', async () => {
            try {
              const r = await accounts.claim(pending.slice(0, 50));
              const notes = [];
              if (r.conflicts.length) notes.push(`${r.conflicts.length} belong to another account`);
              if (r.invalid.length) notes.push(`${r.invalid.length} no longer exist or have a new key`);
              await refresh();
              if (notes.length) alert(`Added ${r.claimed.length}. ${notes.join('; ')}.`);
            } catch (err) {
              status.textContent = err.message;
            }
          }),
      });
      syncBox.append(el('span', { text: `This device has ${pending.length} table${pending.length === 1 ? '' : 's'} that ${pending.length === 1 ? 'is' : 'are'} not in your account yet. ` }), btn, status);
    }
  }

  async function openTable(t, button) {
    await busy(button, button.textContent, async () => {
      try {
        const r = await accounts.open(t.code, t.playerId);
        store.setKey(r.room.code, r.key);
        store.rememberRoom(r.room, r.me.role);
        if (!store.getName()) store.setName(r.me.name);
        location.assign(`/table.html?room=${encodeURIComponent(r.room.code)}`);
      } catch (err) {
        alert(err.message);
      }
    });
  }

  // ------------------------------------------------------------ sign in / up

  function openAuth(mode) {
    const err = errorLine();
    const body = el('div');
    const d = dialog(mode === 'signup' ? 'Create an account' : 'Sign in', body);
    const title = d.querySelector('h2');

    function show(which) {
      clear(body);
      showError(err, '');
      title.textContent = { login: 'Sign in', signup: 'Create an account', recover: 'Use a recovery code' }[which];
      if (which === 'login') body.append(loginForm());
      if (which === 'signup') body.append(signupForm());
      if (which === 'recover') body.append(recoverForm());
      body.querySelector('input')?.focus();
    }

    const switcher = (label, to) => el('button', { class: 'btn-link', type: 'button', text: label, onclick: () => show(to) });
    const username = () => el('input', { name: 'username', required: true, minlength: 3, maxlength: 24, autocomplete: 'username', autocapitalize: 'none', spellcheck: 'false', pattern: '[A-Za-z0-9_.\\-]+' });
    const password = (autocomplete, name = 'password') => el('input', { name, type: 'password', required: true, minlength: 8, maxlength: 256, autocomplete });

    function submitter(form, label, fn) {
      form.addEventListener('submit', (ev) => {
        ev.preventDefault();
        showError(err, '');
        busy(form.querySelector('button[type="submit"]'), label, () => fn(new FormData(form)).catch((e) => showError(err, e.message)));
      });
      return form;
    }

    const loginForm = () =>
      submitter(
        el(
          'form',
          { class: 'account-form' },
          field('Username', username()),
          field('Password', password('current-password')),
          el('button', { class: 'btn btn-primary btn-block', type: 'submit', text: 'Sign in' }),
          err,
          el('p', { class: 'account-switch' }, switcher('Forgot your password?', 'recover'), ' · ', switcher('Create an account', 'signup'))
        ),
        'Signing in…',
        async (f) => {
          await accounts.login({ username: f.get('username'), password: f.get('password') });
          d.close();
          await refresh();
        }
      );

    const signupForm = () =>
      submitter(
        el(
          'form',
          { class: 'account-form' },
          el('p', { class: 'muted', text: 'Optional. Keeps your tables and your GM seat with you on any device. No email needed.' }),
          field('Username', username(), '3–24 letters, digits, _ . -'),
          field('Display name', el('input', { name: 'displayName', maxlength: 32, autocomplete: 'nickname', value: store.getName() || '' }), 'Optional'),
          field('Password', password('new-password'), 'At least 8 characters. A short sentence works well.'),
          el('button', { class: 'btn btn-primary btn-block', type: 'submit', text: 'Create account' }),
          err,
          el('p', { class: 'account-switch' }, 'Have an account? ', switcher('Sign in', 'login'))
        ),
        'Creating…',
        async (f) => {
          const r = await accounts.signup({ username: f.get('username'), displayName: f.get('displayName') || undefined, password: f.get('password') });
          title.textContent = 'Save your recovery codes';
          clear(body);
          body.append(codesView(r.recoveryCodes, () => d.close()));
          d.addEventListener('close', refresh);
          // Esc must not skip the codes by accident.
          d.addEventListener('cancel', (ev) => ev.preventDefault());
        }
      );

    const recoverForm = () =>
      submitter(
        el(
          'form',
          { class: 'account-form' },
          el('p', { class: 'muted', text: 'Enter one of the recovery codes you saved when you created the account, and choose a new password. Every other device is signed out.' }),
          field('Username', username()),
          field('Recovery code', el('input', { name: 'code', required: true, maxlength: 40, autocomplete: 'one-time-code', autocapitalize: 'none', spellcheck: 'false', placeholder: 'abcde-fghjk' })),
          field('New password', password('new-password', 'newPassword')),
          el('button', { class: 'btn btn-primary btn-block', type: 'submit', text: 'Reset password and sign in' }),
          err,
          el('p', { class: 'account-switch' }, switcher('Back to sign in', 'login'))
        ),
        'Checking…',
        async (f) => {
          const r = await accounts.recover({ username: f.get('username'), code: f.get('code'), newPassword: f.get('newPassword') });
          d.close();
          await refresh();
          alert(`Password changed. ${r.account.recoveryCodesLeft} recovery code${r.account.recoveryCodesLeft === 1 ? '' : 's'} left${r.account.recoveryCodesLeft < 3 ? ': generate new ones in account settings' : ''}.`);
        }
      );

    show(mode);
  }

  // ------------------------------------------------------------ settings

  function openSettings() {
    const gmCount = tables.filter((t) => t.role === 'gm').length;
    const section = (title, ...kids) => el('section', { class: 'account-section' }, el('h3', { text: title }), ...kids);
    const form = (onsubmit, ...kids) => {
      const err = errorLine();
      const f = el('form', { class: 'account-form' }, ...kids, err);
      f.addEventListener('submit', (ev) => {
        ev.preventDefault();
        showError(err, '');
        busy(f.querySelector('button[type="submit"]'), 'Saving…', () => onsubmit(new FormData(f), f).catch((e) => showError(err, e.message)));
      });
      return f;
    };
    const pw = (name, autocomplete, label) => field(label, el('input', { name, type: 'password', required: true, maxlength: 256, autocomplete }));

    const codesHost = el('div');
    const d = dialog(
      'Account',
      el('p', { class: 'muted' }, 'Signed in as ', el('strong', { text: account.username }), `. ${account.sessions} active session${account.sessions === 1 ? '' : 's'}.`),
      section(
        'Display name',
        form(
          async (f) => {
            account = (await accounts.update({ displayName: f.get('displayName') })).account;
            render();
          },
          field('Name', el('input', { name: 'displayName', required: true, maxlength: 32, value: account.displayName }), 'Shown on this page and suggested as your name at new tables'),
          el('button', { class: 'btn btn-sm', type: 'submit', text: 'Save name' })
        )
      ),
      section(
        'Password',
        form(
          async (f, node) => {
            if (f.get('newPassword') !== f.get('confirm')) throw new Error('The new passwords do not match');
            await accounts.password({ currentPassword: f.get('currentPassword'), newPassword: f.get('newPassword') });
            node.reset();
            alert('Password changed. Your other devices are signed out.');
          },
          pw('currentPassword', 'current-password', 'Current password'),
          pw('newPassword', 'new-password', 'New password'),
          pw('confirm', 'new-password', 'Repeat new password'),
          el('button', { class: 'btn btn-sm', type: 'submit', text: 'Change password' })
        )
      ),
      section(
        'Recovery codes',
        el('p', { class: 'muted', text: `${account.recoveryCodesLeft} of 8 unused. New codes replace all old ones.` }),
        codesHost,
        form(
          async (f, node) => {
            const r = await accounts.recoveryCodes({ password: f.get('password') });
            node.remove();
            codesHost.append(codesView(r.recoveryCodes, () => d.close()));
          },
          pw('password', 'current-password', 'Password'),
          el('button', { class: 'btn btn-sm', type: 'submit', text: 'Generate new codes' })
        )
      ),
      section(
        'Sessions',
        el(
          'div',
          { class: 'account-row' },
          el('button', {
            class: 'btn btn-sm',
            type: 'button',
            text: 'Sign out',
            onclick: async () => {
              await accounts.logout().catch(() => {});
              d.close();
              refresh();
            },
          }),
          el('button', {
            class: 'btn btn-sm',
            type: 'button',
            text: 'Sign out and forget this device',
            title: 'For shared computers: also removes the table keys stored in this browser for your linked tables',
            onclick: async () => {
              if (!confirm('Sign out and remove the keys of your linked tables from this browser? You can open them again after signing in.')) return;
              for (const t of tables) forgetLocal(t.code);
              await accounts.logout().catch(() => {});
              location.reload();
            },
          }),
          el('button', {
            class: 'btn btn-sm',
            type: 'button',
            text: 'Sign out everywhere',
            onclick: async () => {
              await accounts.logoutAll().catch((e) => alert(e.message));
              d.close();
              refresh();
            },
          })
        )
      ),
      section(
        'Delete account',
        form(
          async (f) => {
            const del = f.get('deleteTables') === 'on';
            if (!confirm(del ? `Delete your account AND ${gmCount} table${gmCount === 1 ? '' : 's'} you GM, with everything in them? This cannot be undone.` : 'Delete your account? Your tables stay, and keys on your devices keep working.')) return;
            const r = await accounts.remove({ password: f.get('password'), deleteTables: del });
            d.close();
            await refresh();
            alert(r.deletedTables ? `Account deleted, along with ${r.deletedTables} table${r.deletedTables === 1 ? '' : 's'}.` : 'Account deleted.');
          },
          el('p', { class: 'muted', text: 'Removes your login, sessions, recovery codes and table links. Tables are kept unless you tick the box: other players may still use them.' }),
          el('label', { class: 'account-check' }, el('input', { type: 'checkbox', name: 'deleteTables', disabled: !gmCount }), el('span', { text: `Also delete the ${gmCount} table${gmCount === 1 ? '' : 's'} where I am the GM` })),
          pw('password', 'current-password', 'Password'),
          el('button', { class: 'btn btn-danger btn-sm', type: 'submit', text: 'Delete my account' })
        )
      )
    );
    d.classList.add('account-settings');
  }

  await refresh();
}
