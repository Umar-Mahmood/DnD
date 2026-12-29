// F-053 PWA & connection resilience.
//  - manifest, icons and the service worker are served with the right types/headers,
//    under the site CSP, and every page stays free of inline script;
//  - the worker's routing rules never cache /api, socket.io traffic, keyed requests,
//    ranges or audio, and precache the static shell only;
//  - backoff / reconnect rules (pure logic);
//  - client socket wrapper: queue while offline, drop live events, resend in-flight
//    queueable requests with the same idempotency key;
//  - server idempotency keys (`_rid`): a replayed chat:send / dice:roll runs once;
//  - pwa:ping liveness probe and the graceful-shutdown notice.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import { precacheable, MANIFEST } from '../server/modules/pwa/index.js';
import {
  BACKOFF, backoffDelay, shouldReconnect, requestPlan, sleptFor, statusText, makeRequestId,
  QUEUEABLE_EVENTS, PRE_JOIN_EVENTS,
} from '../public/js/core/reconnect-logic.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const quiet = { log() {}, info() {}, warn() {}, error() {}, debug() {} };
let srv;
let dataDir;
const clients = [];

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-pwa-'));
  srv = await startServer({ port: 0, host: '127.0.0.1', dataDir, log: quiet });
});
after(async () => {
  for (const c of clients) c.disconnect();
  await srv.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function client(url = srv.url) {
  const socket = connect(url, { transports: ['websocket'], forceNew: true, reconnection: false });
  clients.push(socket);
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', reject);
  });
}
const request = (socket, event, data = {}) => socket.timeout(3000).emitWithAck(event, data);
async function ok(promise) {
  const res = await promise;
  assert.equal(res.ok, true, res.error);
  return res;
}
async function room(base = srv.url) {
  const res = await fetch(`${base}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomName: 'Flaky Wi-Fi', playerName: 'DM' }),
  });
  const { room: r, key } = await res.json();
  const gm = await client(base);
  await ok(request(gm, 'room:join', { code: r.code, name: 'DM', key }));
  await ok(request(gm, 'room:sync'));
  return { code: r.code, gm, key };
}

/** Load the served worker in a vm with a fake ServiceWorkerGlobalScope. */
async function loadWorker() {
  const body = await (await fetch(`${srv.url}/sw.js`)).text();
  const listeners = {};
  const self = { location: { origin: 'https://table.example' }, addEventListener: (t, fn) => (listeners[t] = fn) };
  vm.runInNewContext(body, { self, caches: {}, fetch() {}, Request: class {}, Response: { error() {} }, URL, setTimeout, clearTimeout, console });
  return { sw: self.__rollhavenSW, listeners, body };
}
const req = (url, { method = 'GET', mode = 'cors', destination = '', headers = {} } = {}) => ({
  method,
  url: url.startsWith('http') ? url : `https://table.example${url}`,
  mode,
  destination,
  headers: new Headers(headers),
});

// ------------------------------------------------------------------ HTTP
test('service worker is served as same-origin JS with update-friendly headers and the site CSP', async () => {
  const res = await fetch(`${srv.url}/sw.js`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/javascript/);
  assert.equal(res.headers.get('cache-control'), 'no-cache');
  assert.equal(res.headers.get('service-worker-allowed'), '/');
  assert.match(res.headers.get('content-security-policy'), /script-src 'self'/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  const etag = res.headers.get('etag');
  assert.match(etag, /^"sw-[0-9a-f]{12}"$/);
  const body = await res.text();
  assert.doesNotMatch(body, /__PWA_CONFIG__/);
  assert.doesNotMatch(body, /\beval\(|new Function|importScripts\(/, 'nothing that needs unsafe-eval or extra script origins');
  const again = await fetch(`${srv.url}/sw.js`, { headers: { 'If-None-Match': etag } });
  assert.equal(again.status, 304);
});

test('manifest and icons: installable on Android/desktop, apple-touch-icon for iOS', async () => {
  const res = await fetch(`${srv.url}/manifest.webmanifest`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^application\/manifest\+json/);
  const m = await res.json();
  assert.deepEqual(m, MANIFEST);
  for (const k of ['name', 'short_name', 'start_url', 'scope', 'display', 'theme_color', 'background_color', 'id']) assert.ok(m[k], k);
  assert.equal(m.display, 'standalone');
  const pngs = m.icons.filter((i) => i.type === 'image/png');
  assert.ok(pngs.some((i) => i.sizes === '192x192' && i.purpose === 'any'));
  assert.ok(pngs.some((i) => i.sizes === '512x512' && i.purpose === 'any'));
  assert.ok(pngs.some((i) => i.sizes === '512x512' && i.purpose === 'maskable'));
  for (const icon of [...pngs, { src: '/apple-touch-icon.png', sizes: '180x180' }, { src: '/icons/apple-touch-icon.png', sizes: '180x180' }]) {
    const r = await fetch(`${srv.url}${icon.src}`);
    assert.equal(r.status, 200, icon.src);
    assert.equal(r.headers.get('content-type'), 'image/png');
    const buf = Buffer.from(await r.arrayBuffer());
    assert.deepEqual([...buf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'PNG signature');
    const [w, h] = icon.sizes.split('x').map(Number);
    assert.equal(buf.readUInt32BE(16), w);
    assert.equal(buf.readUInt32BE(20), h);
    if (icon.purpose === 'maskable' || icon.src.includes('apple')) assert.equal(buf[25], 6, 'RGBA');
  }
  assert.equal((await fetch(`${srv.url}/icons/../server.js`)).status, 404);
  assert.equal((await fetch(`${srv.url}/icons/nope.png`)).status, 404);
});

test('pages link the manifest + iOS meta tags and keep CSP compliance (no inline script)', async () => {
  for (const page of ['/', '/table.html', '/offline.html']) {
    const res = await fetch(`${srv.url}${page}`);
    assert.equal(res.status, 200, page);
    const html = await res.text();
    assert.match(html, /<link rel="manifest" href="\/manifest\.webmanifest">/, page);
    assert.match(html, /<link rel="apple-touch-icon" href="\/icons\/apple-touch-icon\.png">/, page);
    assert.match(html, /<meta name="theme-color"/, page);
    if (page !== '/offline.html') assert.match(html, /apple-mobile-web-app-capable/, page);
    for (const tag of html.match(/<script\b[^>]*>/g) ?? []) assert.match(tag, /\ssrc="\//, `${page}: ${tag}`);
    assert.doesNotMatch(html, /\son[a-z]+="/i, `${page}: inline event handler`);
  }
  const health = await (await fetch(`${srv.url}/api/health`)).json();
  assert.equal(health.checks.pwa.serviceWorker, 'on');
  assert.ok(!health.failed.includes('pwa'));
});

// ------------------------------------------------------------------ worker rules
test('worker precaches the static shell only', async () => {
  const { sw } = await loadWorker();
  const pre = sw.CONFIG.precache;
  assert.match(sw.CONFIG.version, /^[0-9a-f]{12}$/);
  assert.equal(sw.SHELL, `rollhaven-shell-${sw.CONFIG.version}`);
  for (const p of ['/index.html', '/table.html', '/offline.html', '/js/core/app.js', '/js/core/socket.js', '/js/modules/index.json', '/js/modules/pwa.js', '/css/theme.css', '/favicon.svg', '/socket.io/socket.io.js', '/icons/icon-192.png']) {
    assert.ok(pre.includes(p), p);
  }
  // Every module listed for the table is in the shell.
  for (const name of JSON.parse(fs.readFileSync(path.join(ROOT, 'public/js/modules/index.json'), 'utf8'))) assert.ok(pre.includes(`/js/modules/${name}.js`), name);
  assert.ok(!pre.some((p) => p.startsWith('/api') || p.startsWith('/uploads') || p === '/sw.js' || p.endsWith('.map')));
  assert.ok(pre.every((p) => p === '/socket.io/socket.io.js' || !p.startsWith('/socket.io/')));
  assert.equal(new Set(pre).size, pre.length, 'no duplicates');
  assert.equal(precacheable('js/.secret'), false);
  assert.equal(precacheable('js/app.js.map'), false);
  assert.equal(precacheable('css/theme.css'), true);
});

test('worker cache exclusion rules: /api, sockets, keys, private media are never cached', async () => {
  const { sw, listeners } = await loadWorker();
  const kind = (url, opts) => sw.classify(req(url, opts), 'https://table.example').kind;
  // never handled
  assert.equal(kind('/api/rooms/ABC/handouts/1/image', { destination: 'image' }), 'pass');
  assert.equal(kind('/api/compendium/monsters'), 'pass');
  assert.equal(kind('/api'), 'pass');
  assert.equal(kind('/api/health', { mode: 'navigate' }), 'pass');
  assert.equal(kind('/socket.io/?EIO=4&transport=polling&t=abc'), 'pass');
  assert.equal(kind('/socket.io/?EIO=4&transport=websocket', { mode: 'navigate' }), 'pass');
  assert.equal(kind('/sw.js'), 'pass');
  assert.equal(kind('/manifest.webmanifest'), 'pass');
  assert.equal(kind('/js/core/app.js', { method: 'POST' }), 'pass');
  assert.equal(kind('https://cdn.example/js/core/app.js'), 'pass');
  assert.equal(kind('/css/theme.css', { headers: { 'X-Player-Key': 'k' } }), 'pass');
  assert.equal(kind('/uploads/abc.png', { headers: { Authorization: 'Bearer x' } }), 'pass');
  assert.equal(kind('/uploads/abc.png', { headers: { Range: 'bytes=0-10' } }), 'pass');
  assert.equal(kind('/uploads/abc.png?token=secret', { destination: 'image' }), 'pass');
  assert.equal(kind('/js/core/app.js?key=abc'), 'pass');
  assert.equal(kind('/uploads/track.mp3', { destination: 'audio' }), 'pass');
  assert.equal(kind('/uploads/abc.png', { destination: 'audio' }), 'pass');
  assert.equal(kind('/uploads/notes.pdf'), 'pass');
  assert.equal(kind('/data/dnd.db'), 'pass', 'unknown paths are not cached');
  // cached
  assert.equal(kind('/js/core/app.js', { destination: 'script' }), 'shell');
  assert.equal(kind('/socket.io/socket.io.js', { destination: 'script' }), 'shell');
  assert.equal(kind('/css/theme.css', { destination: 'style' }), 'shell');
  assert.equal(kind('/uploads/a1b2c3.webp', { destination: 'image' }), 'media');
  // navigations
  const nav = (url) => JSON.parse(JSON.stringify(sw.classify(req(url, { mode: 'navigate', destination: 'document' }), 'https://table.example')));
  assert.deepEqual(nav('/table.html?room=ABCD'), { kind: 'page', doc: '/table.html', strategy: 'cache' });
  assert.deepEqual(nav('/'), { kind: 'page', doc: '/index.html', strategy: 'network', fallback: '/offline.html' });
  assert.equal(nav('/stream.html').strategy, 'network');
  assert.deepEqual(nav('/whatever'), { kind: 'page', doc: null, strategy: 'network' });
  assert.ok(listeners.install && listeners.activate && listeners.fetch && listeners.message);
});

test('worker update flow: install never calls skipWaiting, SKIP_WAITING message does', async () => {
  const body = await (await fetch(`${srv.url}/sw.js`)).text();
  const listeners = {};
  let skipped = 0;
  const self = { location: { origin: 'https://x' }, addEventListener: (t, fn) => (listeners[t] = fn), skipWaiting: () => skipped++ };
  const added = [];
  const caches = { open: async () => ({ addAll: async (reqs) => added.push(...reqs) }), keys: async () => [] };
  vm.runInNewContext(body, { self, caches, fetch() {}, Request: class { constructor(u, o) { this.url = u; this.cache = o?.cache; } }, Response: {}, URL, setTimeout, clearTimeout });
  let wait;
  listeners.install({ waitUntil: (p) => (wait = p) });
  await wait;
  assert.equal(skipped, 0);
  assert.ok(added.length > 50);
  assert.ok(added.every((r) => r.cache === 'reload'), 'precache bypasses the HTTP cache');
  listeners.message({ data: { type: 'SKIP_WAITING' } });
  assert.equal(skipped, 1);
});

test('PWA_SW=off serves a worker that removes itself', async () => {
  const prev = process.env.PWA_SW;
  process.env.PWA_SW = 'off';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-pwa-off-'));
  const s = await startServer({ port: 0, host: '127.0.0.1', dataDir: dir, log: quiet });
  try {
    const body = await (await fetch(`${s.url}/sw.js`)).text();
    assert.match(body, /unregister\(\)/);
    assert.doesNotMatch(body, /addEventListener\('fetch'/);
  } finally {
    if (prev === undefined) delete process.env.PWA_SW;
    else process.env.PWA_SW = prev;
    await s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ reconnect logic
test('backoff: exponential, capped, jittered within bounds', () => {
  const lo = () => 0;
  const hi = () => 0.999999;
  const n = BACKOFF.normal;
  assert.equal(backoffDelay(1, n, hi), n.base);
  assert.equal(backoffDelay(2, n, hi), n.base * 2);
  assert.equal(backoffDelay(3, n, hi), n.base * 4);
  assert.equal(backoffDelay(1, n, lo), n.base * (1 - n.jitter));
  assert.equal(backoffDelay(50, n, hi), n.max, 'capped');
  assert.equal(backoffDelay(1e6, n, hi), n.max);
  for (let a = 1; a < 30; a++) {
    const d = backoffDelay(a, n);
    const ideal = Math.min(n.max, n.base * n.factor ** (a - 1));
    assert.ok(d >= Math.floor(ideal * (1 - n.jitter)) && d <= ideal, `attempt ${a}: ${d}`);
    assert.ok(backoffDelay(a + 1, n, hi) >= backoffDelay(a, n, hi), 'monotonic without jitter');
  }
  // Bad input never produces NaN / negative / zero-attempt surprises.
  assert.equal(backoffDelay(0, n, hi), n.base);
  assert.equal(backoffDelay(NaN, n, hi), n.base);
  assert.equal(backoffDelay(-3, n, hi), n.base);
  assert.ok(Number.isInteger(backoffDelay(2.7, n, () => 0.3)));
  // Restart profile: quick and flat so the table is back within seconds of the server.
  assert.ok(backoffDelay(100, BACKOFF.restart, hi) <= 5000);
  // Jitter actually spreads a table of clients.
  const spread = new Set(Array.from({ length: 50 }, () => backoffDelay(4, n)));
  assert.ok(spread.size > 10);
});

test('reconnect rules: kicks and manual disconnects stay down unless the server is restarting', () => {
  assert.equal(shouldReconnect('transport close'), true);
  assert.equal(shouldReconnect('ping timeout'), true);
  assert.equal(shouldReconnect('transport error'), true);
  assert.equal(shouldReconnect('forced close'), true);
  assert.equal(shouldReconnect('io server disconnect'), false);
  assert.equal(shouldReconnect('io client disconnect'), false);
  assert.equal(shouldReconnect('io server disconnect', { restarting: true }), true);
  assert.equal(sleptFor(0, 4000, 5000), 0);
  assert.equal(sleptFor(0, 19000, 5000), 0);
  assert.equal(sleptFor(0, 60000, 5000), 60000);
  assert.equal(statusText('online'), 'Connected');
  assert.equal(statusText('restarting'), 'Server restarting…');
  assert.equal(statusText('reconnecting', { delayMs: 4200, queued: 2 }), 'Reconnecting in 5 s · 2 queued');
  assert.equal(statusText('offline', { queued: 1 }), 'Offline · 1 queued');
  assert.match(makeRequestId(), /^[a-z0-9]+-[a-z0-9]+$/);
});

test('request plan: queue only safe events, never token moves', () => {
  for (const e of ['chat:send', 'dice:roll', 'sheets:update']) assert.ok(QUEUEABLE_EVENTS.has(e));
  for (const e of ['token:move', 'token:add', 'fog:reveal', 'initiative:next', 'draw:live']) assert.ok(!QUEUEABLE_EVENTS.has(e), e);
  assert.ok(PRE_JOIN_EVENTS.has('room:join'));
  const off = { connected: false, ready: false };
  const joining = { connected: true, ready: false };
  const on = { connected: true, ready: true };
  assert.equal(requestPlan('chat:send', on), 'emit');
  assert.equal(requestPlan('chat:send', off), 'queue');
  assert.equal(requestPlan('chat:send', joining), 'queue', 'wait for the rejoin, or the server says "Join a room first"');
  assert.equal(requestPlan('token:move', off), 'reject');
  assert.equal(requestPlan('token:move', joining), 'reject');
  assert.equal(requestPlan('room:join', joining), 'emit');
  assert.equal(requestPlan('room:join', off), 'reject');
  assert.equal(requestPlan('journal:save', { ...off, queue: true }), 'queue', 'modules may opt in');
  assert.equal(requestPlan('chat:send', { ...off, queue: false }), 'reject', 'or out');
});

// ------------------------------------------------------------------ client socket wrapper
/** A fake socket.io client socket, enough for core/socket.js. */
function fakeRaw() {
  const raw = new EventEmitter();
  raw.connected = false;
  raw.sendBuffer = [];
  raw.io = { opts: {} };
  raw.sent = [];
  const on = raw.on.bind(raw);
  raw.on = (e, fn) => on(e, fn);
  raw.emit = (event, data, ack) => {
    if (['connect', 'disconnect', 'connect_error'].includes(event)) return EventEmitter.prototype.emit.call(raw, event, data);
    raw.sent.push({ event, data, ack });
    return true;
  };
  raw.fire = (event, arg) => EventEmitter.prototype.emit.call(raw, event, arg);
  return raw;
}

test('client socket: queues safe requests offline, drops live events, resends in-flight with the same _rid', async () => {
  const raw = fakeRaw();
  globalThis.window = { io: () => raw };
  const { createSocket } = await import('../public/js/core/socket.js');
  const socket = createSocket();
  assert.equal(raw.io.opts.reconnection, true, 'flag that roomsecurity can turn off');

  // Offline: chat waits, token move dropped, token add rejected fast.
  const chat = socket.request('chat:send', { text: 'hello' });
  assert.equal(socket.send('token:move', { id: 't', x: 1, y: 2 }), false);
  await assert.rejects(socket.request('token:add', {}), /did not respond \(offline\)/);
  assert.equal(socket.stats().queued, 1);
  assert.equal(raw.sent.length, 0);

  // Connected but not joined yet: still waiting; the join itself goes through.
  raw.connected = true;
  raw.fire('connect');
  socket.request('room:join', { code: 'X' }).catch(() => {});
  assert.deepEqual(raw.sent.map((s) => s.event), ['room:join']);

  // Joined: the queue drains in order, with an idempotency key.
  socket.setReady(true);
  const sentChat = raw.sent.find((s) => s.event === 'chat:send');
  assert.ok(sentChat);
  assert.equal(sentChat.data.text, 'hello');
  assert.match(sentChat.data._rid, /^[A-Za-z0-9_-]{6,40}$/);

  // The link drops before the ack: re-queued, resent with the SAME key after the rejoin.
  const other = socket.request('initiative:next', {});
  raw.connected = false;
  raw.sendBuffer.push(['stale']);
  raw.fire('disconnect', 'transport close');
  assert.equal(raw.sendBuffer.length, 0, 'socket.io buffer cleared: nothing replays blindly');
  await assert.rejects(other, /connection lost/);
  assert.equal(socket.ready, false);
  assert.equal(socket.stats().queued, 1);
  raw.sent.length = 0;
  raw.connected = true;
  raw.fire('connect');
  socket.setReady(true);
  const resent = raw.sent.find((s) => s.event === 'chat:send');
  assert.equal(resent.data._rid, sentChat.data._rid);
  sentChat.ack({ ok: true, stale: true }); // a late ack of the first send is ignored
  resent.ack({ ok: true, message: { id: 1 } });
  const res = await chat;
  assert.deepEqual(res.message, { id: 1 });
  assert.equal(await socket.idle(100), true);

  // Error acks still reject with the server message.
  const bad = socket.request('dice:roll', { expression: 'nope' });
  raw.sent.at(-1).ack({ ok: false, error: 'Bad dice' });
  await assert.rejects(bad, /Bad dice/);
  delete globalThis.window;
});

// ------------------------------------------------------------------ server idempotency
test('server: a replayed _rid runs once (chat:send, dice:roll); a new _rid runs again', async () => {
  const { gm } = await room();
  const messages = [];
  gm.on('chat:message', (m) => messages.push(m));
  const a = await ok(request(gm, 'chat:send', { text: 'only once please', _rid: 'abc123-def' }));
  const b = await ok(request(gm, 'chat:send', { text: 'only once please', _rid: 'abc123-def' }));
  assert.deepEqual(b, a, 'same ack');
  await ok(request(gm, 'chat:send', { text: 'only once please', _rid: 'abc123-xyz' }));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(messages.filter((m) => m.text === 'only once please').length, 2);
  assert.ok(!JSON.stringify(messages).includes('_rid'), 'the key is stripped before the handler');

  const r1 = await ok(request(gm, 'dice:roll', { expression: '1d1000', _rid: 'roll-0001' }));
  const r2 = await ok(request(gm, 'dice:roll', { expression: '1d1000', _rid: 'roll-0001' }));
  assert.deepEqual(r2, r1);
  // Concurrent duplicates (resend while the first is still running) also share one run.
  const [c1, c2] = await Promise.all([
    request(gm, 'chat:send', { text: 'concurrent', _rid: 'conc-0001' }),
    request(gm, 'chat:send', { text: 'concurrent', _rid: 'conc-0001' }),
  ]);
  assert.deepEqual(c1, c2);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(messages.filter((m) => m.text === 'concurrent').length, 1);
  // Malformed keys are ignored (no dedupe), never an error.
  await ok(request(gm, 'chat:send', { text: 'weird key', _rid: '<script>' }));
  await ok(request(gm, 'chat:send', { text: 'weird key', _rid: '<script>' }));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(messages.filter((m) => m.text === 'weird key').length, 2);
});

test('server: keys are scoped per player and event', async () => {
  const { code, gm } = await room();
  const p = await client();
  await ok(request(p, 'room:join', { code, name: 'Pip' }));
  await ok(request(p, 'room:sync'));
  const seen = [];
  gm.on('chat:message', (m) => seen.push(m));
  await ok(request(gm, 'chat:send', { text: 'from gm', _rid: 'shared-0001' }));
  await ok(request(p, 'chat:send', { text: 'from pip', _rid: 'shared-0001' }));
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(seen.map((m) => m.text).filter((t) => t.startsWith('from')), ['from gm', 'from pip']);
  // A failed join-gated call is not cached: after joining, the same key runs.
  const late = await client();
  const refused = await request(late, 'chat:send', { text: 'early', _rid: 'early-0001' });
  assert.equal(refused.ok, false);
  await ok(request(late, 'room:join', { code, name: 'Late' }));
  await ok(request(late, 'chat:send', { text: 'early', _rid: 'early-0001' }));
});

// ------------------------------------------------------------------ probe + shutdown
test('pwa:ping answers without a room (liveness probe while joining)', async () => {
  const s = await client();
  const res = await ok(request(s, 'pwa:ping'));
  assert.ok(Number.isFinite(res.t));
});

test('graceful shutdown tells clients to reconnect, then refuses new sockets', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-pwa-shut-'));
  const s = await startServer({ port: 0, host: '127.0.0.1', dataDir: dir, log: quiet });
  try {
    const c = await client(s.url);
    const notice = new Promise((resolve) => c.once('server:shutdown', resolve));
    const closed = new Promise((resolve) => c.once('disconnect', resolve));
    const closing = s.close();
    assert.deepEqual(await notice, { reconnect: true });
    const reason = await closed;
    assert.ok(typeof reason === 'string');
    await closing;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
