/* Rollhaven service worker (F-053). Served at /sw.js by server/modules/pwa, which
 * fills in CONFIG: { version, precache: [paths] }. A new deploy changes the version,
 * so the browser installs a new worker next to the old one; the page shows
 * "New version available" and the new worker only takes over when the user
 * reloads (message SKIP_WAITING). Old shell caches are deleted on activate.
 *
 * Never handled (straight to the network, never stored): non-GET, other origins,
 * /api/* (keys, hidden data, handouts, audio, backups), socket.io traffic,
 * requests with an X-Player-Key / Authorization / Range header, URLs carrying
 * key/token/watch/invite query parameters, audio/video.
 */
'use strict';

const CONFIG = __PWA_CONFIG__;
const OFFLINE = '/offline.html';
const SHELL = `rollhaven-shell-${CONFIG.version}`;
const SHELL_PREFIX = 'rollhaven-shell-';
const MEDIA = 'rollhaven-media-v1';
const MEDIA_MAX = 80;
const NAV_TIMEOUT_MS = 8000;
const PRECACHE = new Set(CONFIG.precache);

/** Navigations: path -> cached document. Table pages load from cache (instant, works on flaky links). */
const PAGES = {
  // Landing: fresh from the network; offline it is replaced by the offline page
  // (creating or joining a table needs the server anyway).
  '/': { doc: '/index.html', strategy: 'network', fallback: OFFLINE },
  '/index.html': { doc: '/index.html', strategy: 'network', fallback: OFFLINE },
  '/table': { doc: '/table.html', strategy: 'cache' },
  '/table.html': { doc: '/table.html', strategy: 'cache' },
  '/stream': { doc: '/stream.html', strategy: 'network' }, // OBS: always fresh
  '/stream.html': { doc: '/stream.html', strategy: 'network' },
  '/offline.html': { doc: OFFLINE, strategy: 'cache' },
};
const NEVER = [/^\/api(\/|$)/, /^\/socket\.io\//, /^\/sw\.js$/, /^\/manifest\.webmanifest$/];
const SECRET_QUERY = /[?&](key|token|watch|invite|t)=/i;
const NO_STORE_DEST = new Set(['audio', 'video', 'track', 'document', 'iframe', 'frame', 'object', 'embed']);

/**
 * Decide how to answer a request.
 * @returns {{ kind: 'pass' } | { kind: 'page', doc, strategy } | { kind: 'shell', path } | { kind: 'media' }}
 */
function classify(request, origin) {
  if (request.method !== 'GET') return { kind: 'pass' };
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return { kind: 'pass' };
  }
  if (url.origin !== origin) return { kind: 'pass' };
  const h = request.headers;
  if (h && (h.has('x-player-key') || h.has('authorization') || h.has('range') || h.has('x-library-device'))) return { kind: 'pass' };
  const path = url.pathname;
  // The socket.io client library is a static, versioned script (part of the app shell);
  // everything else under /socket.io/ is live traffic.
  if (path === '/socket.io/socket.io.js' && PRECACHE.has(path) && request.mode !== 'navigate') return { kind: 'shell', path };
  if (NEVER.some((re) => re.test(path))) return { kind: 'pass' };
  if (request.mode === 'navigate') {
    const page = PAGES[path];
    return page ? { kind: 'page', ...page } : { kind: 'page', doc: null, strategy: 'network' };
  }
  if (SECRET_QUERY.test(url.search)) return { kind: 'pass' };
  if (NO_STORE_DEST.has(request.destination)) return { kind: 'pass' };
  if (PRECACHE.has(path)) return { kind: 'shell', path };
  // Public map/token images: random immutable names, so a cached copy never goes stale.
  if (path.startsWith('/uploads/') && /\.(png|jpe?g|webp|gif|avif)$/i.test(path) && !url.search) return { kind: 'media' };
  return { kind: 'pass' };
}

// --------------------------------------------------------------------- lifecycle
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL).then((cache) => cache.addAll(CONFIG.precache.map((p) => new Request(p, { cache: 'reload' }))))
  );
  // No skipWaiting(): a waiting worker takes over only when the user accepts the update
  // (or when every tab of the old version is closed).
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith(SHELL_PREFIX) && k !== SHELL).map((k) => caches.delete(k))))
  );
});

self.addEventListener('message', (event) => {
  const type = event.data?.type;
  if (type === 'SKIP_WAITING') self.skipWaiting();
  else if (type === 'VERSION') event.ports?.[0]?.postMessage({ version: CONFIG.version });
});

// --------------------------------------------------------------------- fetch
self.addEventListener('fetch', (event) => {
  const route = classify(event.request, self.location.origin);
  if (route.kind === 'pass') return; // the browser handles it as if there were no worker
  if (route.kind === 'shell') event.respondWith(shell(event.request, route.path));
  else if (route.kind === 'media') event.respondWith(media(event.request));
  else event.respondWith(page(event.request, route));
});

async function shell(request, path) {
  const cache = await caches.open(SHELL);
  const hit = await cache.match(path);
  if (hit) return hit;
  const res = await fetch(request);
  if (res.ok && res.type === 'basic') cache.put(path, res.clone()).catch(() => {});
  return res;
}

async function media(request) {
  const cache = await caches.open(MEDIA);
  const hit = await cache.match(request, { ignoreVary: true });
  if (hit) return hit;
  const res = await fetch(request);
  const type = res.headers.get('content-type') || '';
  if (res.ok && res.type === 'basic' && type.startsWith('image/')) {
    await cache.put(request, res.clone()).catch(() => {});
    trim(cache);
  }
  return res;
}

async function trim(cache) {
  const keys = await cache.keys();
  for (let i = 0; i < keys.length - MEDIA_MAX; i++) await cache.delete(keys[i]); // oldest first
}

async function page(request, { doc, strategy, fallback: fallbackDoc }) {
  const cache = await caches.open(SHELL);
  if (strategy === 'cache' && doc) {
    const hit = await cache.match(doc);
    if (hit) return hit;
  }
  try {
    const res = await withTimeout(fetch(request), NAV_TIMEOUT_MS);
    // A restarting server answers 503: an offline page that retries beats a JSON error.
    if (res.status !== 503) return res;
    throw new Error('server restarting');
  } catch {
    const want = fallbackDoc || doc;
    const fallback = (want && (await cache.match(want))) || (await cache.match(OFFLINE));
    return fallback || Response.error();
  }
}

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    promise.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e))
    );
  });
}

// For tests (test/pwa.test.js runs this file in a vm) and devtools.
self.__rollhavenSW = { classify, CONFIG, SHELL, MEDIA };
