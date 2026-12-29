// Waiting room for tables that approve new players (F-061). Loaded by the table
// bootstrap (core app.js) when `room:join` answers `code: 'approval_required'`;
// not a listed client module (it runs before modules load).
//
//   const ticket = await waitForApproval({ socket, code, name, el })
//   -> an approval ticket for room:join { approval }, 'open' (the table opened: just
//      join again) or null (denied, cancelled or refused: the screen says why).

const CSS = '/css/modules/roomsecurity.css';

export function waitForApproval({ socket, code, name, el }) {
  if (!document.querySelector(`link[data-module-css="${CSS}"]`)) document.head.append(el('link', { rel: 'stylesheet', href: CSS, dataset: { moduleCss: CSS } }));

  const status = el('p', { class: 'rs-lobby-status', role: 'status', 'aria-live': 'polite', text: 'Asking the GM to let you in…' });
  const spinner = el('div', { class: 'rs-lobby-spinner', 'aria-hidden': 'true' });
  const cancel = el('button', { class: 'btn btn-secondary', type: 'button', text: 'Cancel' });
  const home = el('a', { class: 'btn btn-primary', href: '/', text: 'Back to the lobby', hidden: true });
  const root = el(
    'div',
    { class: 'rs-lobby', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'rs-lobby-title', 'data-no-board-keys': '' },
    el(
      'div',
      { class: 'card rs-lobby-card' },
      spinner,
      el('h2', { id: 'rs-lobby-title', text: 'Waiting at the door' }),
      el('p', { class: 'hint', text: `You asked to join table ${code} as “${name}”. The GM approves new players here; this page opens the table as soon as they let you in.` }),
      status,
      el('div', { class: 'rs-lobby-actions' }, cancel, home)
    )
  );
  document.body.append(root);
  cancel.focus();

  return new Promise((resolve) => {
    let done = false;
    const offs = [];
    const finish = (value, message) => {
      if (done) return;
      done = true;
      for (const off of offs) off();
      if (message) {
        status.textContent = message;
        spinner.hidden = true;
        cancel.hidden = true;
        home.hidden = false;
        home.focus();
      } else root.remove();
      resolve(value);
    };

    async function knock() {
      if (done) return;
      try {
        const res = await socket.request('roomsecurity:knock', { code, name });
        if (res.policy === 'open') return finish('open');
        status.textContent = res.gmOnline ? 'Asking the GM to let you in…' : 'No GM is at the table right now. Keep this page open: they will see your request when they arrive.';
      } catch (err) {
        if (/not found/i.test(err.message)) finish(null, `Table ${code} could not be found. Check the code with your GM.`);
        else if (err.code === 'join_denied') finish(null, err.message);
        else status.textContent = `${err.message} Retrying…`;
        if (!done) setTimeout(knock, 5000);
      }
    }

    offs.push(
      socket.on('roomsecurity:decision', (d = {}) => {
        if (d.approved && typeof d.ticket === 'string') finish(d.ticket);
        else if (d.open) finish('open');
        else finish(null, 'The GM did not let you in this time.');
      }),
      socket.on('connect', knock), // a reconnect dropped the request on the server: ask again
      socket.on('disconnect', () => {
        if (!done) status.textContent = 'Connection lost. Reconnecting…';
      })
    );
    cancel.addEventListener('click', async () => {
      cancel.disabled = true;
      try {
        await socket.request('roomsecurity:cancel');
      } catch {
        /* leaving anyway */
      }
      finish(null);
      location.assign('/');
    });
    root.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape' && !cancel.hidden) cancel.click();
    });
    knock();
  });
}
