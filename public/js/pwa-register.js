// Service worker registration and the safe update flow (F-053). Used by the
// landing page (pwa-landing.js), the offline page and the table module
// (modules/pwa.js).
//
//   const reg = await registerServiceWorker({ onUpdate: (apply) => showToast(apply) })
//   apply({ before: async () => flushEverything() })   // activates the new worker, then reloads
//
// Opt out (e.g. e2e scripts that rely on request interception): add ?nosw to the
// URL once, or set localStorage 'rollhaven:pwa:off' to 1. Both unregister the worker.
const UPDATE_EVERY_MS = 30 * 60 * 1000;

export function swDisabled() {
  try {
    const q = new URLSearchParams(location.search);
    if (q.has('nosw')) localStorage.setItem('rollhaven:pwa:off', '1');
    if (q.has('sw')) localStorage.removeItem('rollhaven:pwa:off');
    return localStorage.getItem('rollhaven:pwa:off') === '1';
  } catch {
    return false;
  }
}

/**
 * Register /sw.js. onUpdate(apply) is called once when a new version is installed
 * and waiting while this page is controlled by the old one.
 * @returns {Promise<ServiceWorkerRegistration|null>}
 */
export async function registerServiceWorker({ onUpdate } = {}) {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return null;
  if (swDisabled()) {
    const regs = await navigator.serviceWorker.getRegistrations().catch(() => []);
    await Promise.all(regs.map((r) => r.unregister()));
    return null;
  }
  let reg;
  try {
    reg = await navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' });
  } catch (err) {
    console.warn('[pwa] service worker registration failed', err);
    return null;
  }
  if (!reg) return null; // QA2: some embedders (e.g. automation with workers blocked) resolve to undefined
  let announced = false;
  const announce = () => {
    // No controller = first install: nothing to replace, so nothing to announce.
    if (announced || !reg.waiting || !navigator.serviceWorker.controller) return;
    announced = true;
    onUpdate?.((opts) => applyUpdate(reg, opts));
  };
  announce();
  reg.addEventListener('updatefound', () => {
    const worker = reg.installing;
    worker?.addEventListener('statechange', () => worker.state === 'installed' && announce());
  });
  setInterval(() => reg.update().catch(() => {}), UPDATE_EVERY_MS);
  return reg;
}

/** Ask the server for a newer worker now (after a reconnect, a long sleep...). */
export function checkForUpdate(reg) {
  return reg?.update().catch(() => {});
}

/**
 * Let the waiting worker take over and reload once it controls the page.
 * `before` runs first (flush sheet edits, wait for queued requests).
 */
export async function applyUpdate(reg, { before } = {}) {
  try {
    await before?.();
  } catch (err) {
    console.warn('[pwa] pre-update flush failed', err);
  }
  const waiting = reg?.waiting;
  if (!waiting) return location.reload();
  let reloaded = false;
  const reload = () => {
    if (reloaded) return;
    reloaded = true;
    location.reload();
  };
  navigator.serviceWorker.addEventListener('controllerchange', reload, { once: true });
  waiting.postMessage({ type: 'SKIP_WAITING' });
  setTimeout(reload, 5000); // the worker never activated: a reload still gets the new files
}

/**
 * The browser's install prompt (Chrome/Edge/Android). fn(prompt) is called when the
 * app can be installed; prompt() shows the dialog and resolves to the user's choice.
 */
export function onInstallable(fn) {
  window.addEventListener('beforeinstallprompt', (ev) => {
    ev.preventDefault();
    fn(async () => {
      ev.prompt();
      const choice = await ev.userChoice.catch(() => null);
      return choice?.outcome ?? 'dismissed';
    });
  });
}

/** Running as an installed app (standalone window / iOS home screen)? */
export const isStandalone = () => window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true;

/**
 * The "New version available — Reload" banner (role=status, stays until used).
 * `host` defaults to the table's toast host or <body>.
 */
export function showUpdateBanner(apply, { before, host } = {}) {
  if (document.querySelector('.pwa-update')) return;
  const box = document.createElement('div');
  box.className = 'pwa-update';
  box.setAttribute('role', 'status');
  const text = document.createElement('span');
  text.textContent = 'New version available';
  const reload = document.createElement('button');
  reload.type = 'button';
  reload.className = 'btn btn-primary btn-sm';
  reload.textContent = 'Reload';
  const later = document.createElement('button');
  later.type = 'button';
  later.className = 'btn btn-ghost btn-sm';
  later.textContent = 'Later';
  later.setAttribute('aria-label', 'Close the update notice');
  reload.addEventListener('click', () => {
    reload.disabled = true;
    reload.textContent = 'Updating…';
    apply({ before });
  });
  later.addEventListener('click', () => box.remove());
  box.append(text, reload, later);
  (host || document.querySelector('#toasts') || document.body).append(box);
  return box;
}
