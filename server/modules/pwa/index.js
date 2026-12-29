// PWA & connection resilience (F-053), server side.
//
//   GET /sw.js                    service worker (template sw.js + version + precache list)
//   GET /manifest.webmanifest     web app manifest
//   GET /icons/<name>.png         app icons, drawn in code (icons.js), cached in memory
//   GET /apple-touch-icon.png     iOS home-screen icon (also -precomposed)
//   socket pwa:ping               liveness probe after sleep/wake or a network change
//
// The version is a hash of every precached file (content, re-hashed when its
// mtime/size changes), the worker template and the socket.io version, so any
// deploy that changes the shell yields a new worker and the "new version" toast.
// PWA_SW=off serves a worker that deletes its caches and unregisters itself.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ICONS, renderIcon } from './icons.js';

export const order = 50;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SW_TEMPLATE = fs.readFileSync(path.join(HERE, 'sw.js'), 'utf8');
const RECHECK_MS = 2000;

/** Paths (relative to public/) that are never precached. */
export function precacheable(rel) {
  const parts = rel.split('/');
  if (parts.some((p) => p.startsWith('.'))) return false;
  if (/\.(map|md|txt|ts)$/i.test(rel)) return false;
  return true;
}

export const MANIFEST = {
  id: '/',
  name: 'Rollhaven: virtual tabletop',
  short_name: 'Rollhaven',
  description: 'Play D&D online: battle maps, fog of war, tokens, initiative, 5e sheets and dice.',
  start_url: '/',
  scope: '/',
  display: 'standalone',
  orientation: 'any',
  background_color: '#0f0c0a',
  theme_color: '#0f0c0a',
  categories: ['games', 'entertainment'],
  icons: [
    { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    { src: '/icons/maskable-192.png', sizes: '192x192', type: 'image/png', purpose: 'maskable' },
    { src: '/icons/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    { src: '/favicon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
  ],
  shortcuts: [
    { name: 'Start a table', short_name: 'New table', url: '/#start', icons: [{ src: '/icons/icon-192.png', sizes: '192x192' }] },
    { name: 'Join a table', short_name: 'Join', url: '/#join', icons: [{ src: '/icons/icon-192.png', sizes: '192x192' }] },
  ],
};

/** Worker served when PWA_SW=off: removes our caches and itself. */
const KILL_SW = `'use strict';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('rollhaven-')).map((k) => caches.delete(k))))
      .then(() => self.registration.unregister())
  );
});
`;

export function register({ app, rooms, health, config, log }) {
  const publicDir = path.join(config.root, 'public');
  const enabled = !/^(0|off|false|no)$/i.test(process.env.PWA_SW ?? '');
  const socketIoVersion = (() => {
    try {
      return JSON.parse(fs.readFileSync(path.join(config.root, 'node_modules', 'socket.io', 'package.json'), 'utf8')).version;
    } catch {
      return 'unknown';
    }
  })();

  // ---------------------------------------------------------- precache + version
  const fileHashes = new Map(); // rel -> { mtimeMs, size, hash }
  let built = null; // { at, version, precache, body, etag }

  function walk(dir, rel = '') {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.name.startsWith('.')) continue;
      if (entry.isDirectory()) out.push(...walk(path.join(dir, entry.name), r));
      else if (entry.isFile() && precacheable(r)) out.push(r);
    }
    return out;
  }

  function hashFile(rel) {
    const abs = path.join(publicDir, rel);
    const st = fs.statSync(abs);
    const known = fileHashes.get(rel);
    if (known && known.mtimeMs === st.mtimeMs && known.size === st.size) return known.hash;
    const hash = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex').slice(0, 16);
    fileHashes.set(rel, { mtimeMs: st.mtimeMs, size: st.size, hash });
    return hash;
  }

  function build() {
    const now = Date.now();
    if (built && now - built.at < RECHECK_MS) return built;
    const files = walk(publicDir).sort();
    const h = crypto.createHash('sha256').update(SW_TEMPLATE).update(`socket.io@${socketIoVersion}`);
    for (const rel of files) {
      try {
        h.update(`${rel}:${hashFile(rel)}\n`);
      } catch {
        /* removed while walking */
      }
    }
    const precache = [
      ...files.map((rel) => `/${rel}`),
      '/socket.io/socket.io.js',
      '/icons/icon-192.png',
      '/icons/apple-touch-icon.png',
    ];
    // Icons are drawn by this module: their bytes only change with icons.js.
    h.update(fs.readFileSync(path.join(HERE, 'icons.js')));
    const version = h.digest('hex').slice(0, 12);
    if (built?.version === version) {
      built.at = now;
      return built;
    }
    const config = JSON.stringify({ version, precache });
    const body = SW_TEMPLATE.replace('__PWA_CONFIG__', () => config);
    built = { at: now, version, precache, body, etag: `"sw-${version}"` };
    return built;
  }

  // ---------------------------------------------------------------- routes
  app.get('/sw.js', (req, res) => {
    res.set({
      'Content-Type': 'text/javascript; charset=utf-8',
      'Cache-Control': 'no-cache',
      'Service-Worker-Allowed': '/',
    });
    if (!enabled) return res.send(KILL_SW);
    const sw = build();
    res.set('ETag', sw.etag);
    if (req.headers['if-none-match'] === sw.etag) return res.status(304).end();
    res.send(sw.body);
  });

  const manifestBody = JSON.stringify(MANIFEST, null, 2);
  app.get('/manifest.webmanifest', (_req, res) => {
    res.set({ 'Content-Type': 'application/manifest+json; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.send(manifestBody);
  });

  const iconCache = new Map();
  const sendIcon = (name, res) => {
    const spec = ICONS[name];
    if (!spec) return res.status(404).type('text/plain').send('Not found');
    let png = iconCache.get(name);
    if (!png) {
      png = renderIcon(spec.size, spec.opts);
      iconCache.set(name, png);
    }
    res.set({ 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' });
    res.send(png);
  };
  app.get('/icons/:name', (req, res) => sendIcon(req.params.name, res));
  app.get(['/apple-touch-icon.png', '/apple-touch-icon-precomposed.png'], (_req, res) => sendIcon('apple-touch-icon.png', res));

  // ---------------------------------------------------------------- socket
  // Liveness probe: no room needed (also used while joining), spectators included.
  rooms.on('pwa:ping', { room: false, rate: 2 }, () => ({ t: Date.now() }));

  health?.add('pwa', () => {
    if (!enabled) return { serviceWorker: 'off' };
    const sw = build();
    return { serviceWorker: 'on', version: sw.version, precache: sw.precache.length };
  });

  if (enabled) {
    try {
      log.info?.(`[pwa] service worker version ${build().version}`);
    } catch (err) {
      log.warn?.('[pwa] could not build the precache list', err);
    }
  }
}
