// PWA & connection resilience at the table (F-053), client side.
//
// - Registers the service worker and shows "New version available — Reload";
//   the reload first flushes sheet edits and waits for queued requests.
// - Connection feedback on top of core/connection.js (status pill, backoff):
//   a toast when requests are queued offline, "Reconnected" after an outage
//   (the rejoin already ran room:sync, so every module has fresh snapshots),
//   and pending sheet edits are flushed right away.
// - Keeps the chat draft across a reload of the tab (sessionStorage).
// The stream page (OBS) gets none of the UI and no service worker.
import { registerServiceWorker, checkForUpdate, showUpdateBanner } from '/js/pwa-register.js';

const DRAFT_KEY = (code) => `rollhaven:pwa:draft:${code}`;

export function init(ctx) {
  const { bus, socket, ui } = ctx;
  if (document.body.classList.contains('stream-page')) return;
  ui.stylesheet('/css/modules/pwa.css');

  const flushSheets = async () => {
    const sheets = ctx.state.sheets;
    if (!sheets?.list) return;
    await Promise.all(sheets.list().map((s) => sheets.flush?.(s.id)?.catch?.(() => {})));
  };
  const beforeReload = async () => {
    await flushSheets();
    await socket.idle(3000);
  };

  let reg = null;
  registerServiceWorker({ onUpdate: (apply) => showUpdateBanner(apply, { before: beforeReload }) }).then((r) => {
    reg = r;
  });

  // ------------------------------------------------------------ connection
  let queuedToastShown = false;
  socket.onChange(({ queued }) => {
    if (queued > 0 && !queuedToastShown) {
      queuedToastShown = true;
      ui.toast('You are offline. What you send now is kept and sent when the connection is back.', { ms: 5000 });
    }
  });
  bus.on('connection:restored', ({ downMs, restarted }) => {
    queuedToastShown = false;
    flushSheets();
    checkForUpdate(reg); // a restart is often a deploy
    if (restarted) ui.toast('The server is back. Table re-synced.', { type: 'success' });
    else if (downMs > 3000) ui.toast('Reconnected. Table re-synced.', { type: 'success' });
  });

  // ------------------------------------------------------------ chat draft
  const code = ctx.room?.code;
  const input = () => document.querySelector('textarea.chat-input');
  if (code && input()) {
    try {
      const saved = sessionStorage.getItem(DRAFT_KEY(code));
      if (saved && !input().value) input().value = saved;
    } catch {
      /* storage disabled */
    }
    const save = () => {
      try {
        const value = input()?.value ?? '';
        if (value.trim()) sessionStorage.setItem(DRAFT_KEY(code), value.slice(0, 1000));
        else sessionStorage.removeItem(DRAFT_KEY(code));
      } catch {
        /* storage full or disabled */
      }
    };
    window.addEventListener('pagehide', save);
    document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && save());
  }
}
