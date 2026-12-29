// Offline page (F-053): served by the service worker when a page cannot be
// loaded. Retries with backoff (and on the 'online' event), then goes back to
// the page the user asked for. Lists recent tables from localStorage.
import { backoffDelay } from './core/reconnect-logic.js';
import { store } from './core/store.js';
import { el } from './core/dom.js';

const status = document.querySelector('#offline-status');
const retryBtn = document.querySelector('#offline-retry');
const list = document.querySelector('#offline-recent');
// The worker answers the original navigation with this page, so location is the wanted URL.
const target = location.pathname === '/offline.html' ? '/' : location.href;

let attempt = 0;
let timer = null;

async function probe() {
  clearTimeout(timer);
  status.textContent = 'Checking the connection…';
  try {
    const res = await fetch('/api/health', { cache: 'no-store' });
    if (res.status !== 503) {
      status.textContent = 'Back online. Loading…';
      location.replace(target);
      return;
    }
    status.textContent = 'The server is restarting…';
  } catch {
    status.textContent = navigator.onLine === false ? 'No network connection.' : 'The server cannot be reached.';
  }
  attempt += 1;
  const delay = backoffDelay(attempt, { base: 2000, factor: 1.6, max: 30000, jitter: 0.3 });
  status.textContent += ` Next try in ${Math.ceil(delay / 1000)} s.`;
  timer = setTimeout(probe, delay);
}

retryBtn.addEventListener('click', () => {
  attempt = 0;
  probe();
});
window.addEventListener('online', () => {
  attempt = 0;
  probe();
});

const recent = store.recentRooms();
if (recent.length) {
  list.hidden = false;
  for (const r of recent) {
    list.append(el('li', {}, el('a', { href: `/table.html?room=${encodeURIComponent(r.code)}` }, el('span', { text: r.name || r.code }), el('small', { text: r.role === 'gm' ? `GM · ${r.code}` : r.code }))));
  }
}
timer = setTimeout(probe, 1500);
