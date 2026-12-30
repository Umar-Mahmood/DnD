import http from 'node:http';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { Server as SocketServer } from 'socket.io';
import { openDatabase } from './db.js';
import { RoomManager } from './rooms.js';
import { createUploads } from './uploads.js';
import { loadModules } from './modules.js';
import { UserError } from './errors.js';
import { compression } from './compression.js';
import { apiRateLimits, httpRateLimit, LOOPBACK } from './ratelimit.js';
import { clientAddress, parseTrustProxy } from './clientip.js';
import * as validate from './validate.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version ?? null;
  } catch {
    return null;
  }
})();

export const MAX_SOCKET_PAYLOAD = 256 * 1024; // bytes per socket.io message (larger frames close the connection)
export const MAX_SOCKETS_PER_IP = 40; // concurrent socket connections per client address (loopback exempt)

const CSP =
  "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; " +
  "connect-src 'self' ws: wss:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

/**
 * Build and start the server.
 *
 * @param {object} [options]
 * @param {number} [options.port=3000]  0 picks a random free port (tests)
 * @param {string} [options.host]
 * @param {string} [options.dataDir]    where dnd.db and uploads/ live
 * @param {object} [options.log]        console-like logger (see core/log.js)
 * @param {object} [options.httpLimits] overrides for DEFAULT_HTTP_LIMITS ({ write, upload, read })
 * @param {number} [options.maxSocketPayload]
 * @param {number} [options.maxSocketsPerIp]
 * @param {string|number|boolean} [options.trustProxy='loopback']  Express `trust proxy` (TRUST_PROXY, see core/clientip.js)
 * @returns {Promise<{ app, io, db, rooms, services, events, server, url, port, modules, close }>}
 */
export async function startServer({
  port = 3000,
  host,
  dataDir = path.join(ROOT, 'data'),
  log = console,
  httpLimits = {},
  maxSocketPayload = MAX_SOCKET_PAYLOAD,
  maxSocketsPerIp = MAX_SOCKETS_PER_IP,
  trustProxy = 'loopback',
} = {}) {
  const startedAt = Date.now();
  const db = openDatabase(path.join(dataDir, 'dnd.db'));
  const uploads = createUploads({ dir: path.join(dataDir, 'uploads') });
  let shuttingDown = false;

  const app = express();
  app.disable('x-powered-by');
  // Which hops may set X-Forwarded-For (req.ip, req.secure/protocol). Sockets
  // use the same compiled rule below, so HTTP and socket IPs always agree.
  app.set('trust proxy', parseTrustProxy(trustProxy));
  const trustFn = app.get('trust proxy fn');
  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': CSP,
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Origin-Agent-Cluster': '?1',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()',
    });
    // Only meaningful over HTTPS (directly or via a loopback TLS proxy).
    if (req.secure) res.set('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
    if (shuttingDown) {
      res.set({ Connection: 'close', 'Retry-After': '5' });
      return res.status(503).json({ ok: false, error: 'The server is restarting, try again in a moment' });
    }
    next();
  });
  app.use(compression());
  // API answers carry keys and hidden data: never cache them unless a route says so.
  app.use('/api', (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  app.use('/api', apiRateLimits(httpLimits, log));
  app.use(express.json({ limit: '100kb' }));

  const server = http.createServer(app);
  server.headersTimeout = 30_000;
  server.requestTimeout = 120_000; // big uploads on slow links still fit
  const io = new SocketServer(server, { maxHttpBufferSize: maxSocketPayload, serveClient: true, connectTimeout: 20_000 });
  const services = {}; // cross-module APIs, e.g. services.chat.post(...)
  const events = new EventEmitter(); // server-side domain events, e.g. 'map:removed'
  events.setMaxListeners(200);
  const rooms = new RoomManager({ db, io, events, log });

  // Health checks: modules add `health.add(name, () => ({ ok, ...details }))`.
  const healthChecks = new Map();
  const health = {
    add(name, fn) {
      if (typeof fn !== 'function') throw new Error('health.add: fn must be a function');
      healthChecks.set(String(name), fn);
    },
  };
  // Route-specific limiter factory for modules: logs through the server logger.
  const rateLimit = (opts) => httpRateLimit({ log, ...opts });

  const ctx = {
    app, io, db, rooms, uploads, services, events, validate, UserError, log, health,
    httpRateLimit: rateLimit,
    config: { dataDir, root: ROOT },
  };
  const modules = await loadModules(path.join(ROOT, 'server', 'modules'), ctx, log);

  // Probes for orchestrators and load balancers (F-065). Liveness only says the
  // process answers; readiness also needs the DB (same rule as the status code
  // of /api/health, so a failed optional module is "degraded", not down). Both
  // are 503 while shutting down (the middleware above answers first).
  app.get('/healthz', (_req, res) => res.set('Cache-Control', 'no-store').json({ ok: true }));
  app.get('/readyz', (_req, res) => {
    let ready = true;
    try {
      db.prepare('SELECT 1').get();
    } catch {
      ready = false;
    }
    res.set('Cache-Control', 'no-store').status(ready ? 200 : 503).json({ ok: ready });
  });

  app.get('/api/health', async (_req, res) => {
    const checks = {};
    let ok = !shuttingDown && modules.failed.length === 0;
    try {
      db.prepare('SELECT 1').get();
      checks.db = { ok: true };
    } catch (err) {
      checks.db = { ok: false, error: err.message };
      ok = false;
    }
    checks.rooms = { ok: true, loaded: rooms.cache.size, sockets: io.engine.clientsCount };
    for (const [name, fn] of healthChecks) {
      try {
        const r = await Promise.race([fn(), new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 2000).unref())]);
        checks[name] = { ok: true, ...(r && typeof r === 'object' ? r : {}) };
        if (checks[name].ok === false) ok = false;
      } catch (err) {
        checks[name] = { ok: false, error: err.message };
        ok = false;
      }
    }
    res.status(shuttingDown || !checks.db.ok ? 503 : 200).json({
      ok,
      status: shuttingDown ? 'shutting-down' : ok ? 'ok' : 'degraded',
      version: VERSION,
      uptime: Math.round((Date.now() - startedAt) / 1000),
      modules: modules.loaded,
      failed: modules.failed.map((f) => f.name),
      checks,
    });
  });

  // Static assets. Uploads are served read-only with a strict type and a
  // sandboxing CSP, so even a file that slipped past sniffing cannot run.
  app.use(
    '/uploads',
    express.static(uploads.dir, {
      index: false,
      dotfiles: 'deny',
      maxAge: '7d',
      immutable: true,
      setHeaders: (res) => res.set('Content-Security-Policy', "default-src 'none'; img-src 'self'; sandbox"),
    })
  );
  app.use(express.static(path.join(ROOT, 'public'), { extensions: ['html'] }));

  // JSON 404 for unknown API routes; uniform error handler.
  app.use('/api', (_req, res) => res.status(404).json({ ok: false, error: 'Not found' }));
  app.use((err, req, res, _next) => {
    if (res.headersSent) return res.destroy();
    if (err instanceof UserError) {
      if (err.retryAfter) res.set('Retry-After', String(err.retryAfter));
      return res.status(err.status).json({ ok: false, error: err.message });
    }
    if (err?.type === 'entity.parse.failed' || err?.type === 'entity.too.large') {
      return res.status(400).json({ ok: false, error: 'Invalid request body' });
    }
    log.error('[http] request failed', { method: req.method, path: req.path }, err);
    res.status(500).json({ ok: false, error: 'Internal error' });
  });

  // Socket connections: cap per client address (a tab opens one; 40 is plenty).
  const socketsByIp = new Map();
  io.use((socket, next) => {
    if (shuttingDown) return next(new Error('Server is restarting'));
    // Same rule as req.ip: walk X-Forwarded-For right to left over trusted
    // hops only (the left-most entry is client-controlled).
    const ip = clientAddress(socket.handshake.address, socket.handshake.headers['x-forwarded-for'], trustFn);
    socket.data.ip = ip; // client address for per-IP join limits / bans (F-061)
    if (!LOOPBACK.has(ip)) {
      const n = socketsByIp.get(ip) ?? 0;
      if (n >= maxSocketsPerIp) return next(new Error('Too many connections'));
      socketsByIp.set(ip, n + 1);
      socket.once('disconnect', () => {
        const left = (socketsByIp.get(ip) ?? 1) - 1;
        if (left > 0) socketsByIp.set(ip, left);
        else socketsByIp.delete(ip);
      });
    }
    next();
  });
  io.on('connection', (socket) => rooms.attachSocket(socket));

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const actualPort = server.address().port;

  /**
   * Graceful shutdown: refuse new work, let modules flush (the 'server:shutdown'
   * domain event; listeners must be synchronous or return quickly), tell
   * clients, close sockets, persist every room's state, then close the DB.
   */
  let closing = null;
  function close({ timeoutMs = 8000 } = {}) {
    if (closing) return closing;
    shuttingDown = true;
    closing = (async () => {
      try {
        events.emit('server:shutdown');
      } catch (err) {
        log.error('[server] shutdown hook failed', err);
      }
      // Contract: a service with flush(code) writes that room's buffered data
      // now (e.g. services.lighting.flush: explored areas saved ~1 s late).
      for (const room of rooms.loadedRooms()) {
        for (const [name, svc] of Object.entries(services)) {
          if (typeof svc?.flush !== 'function') continue;
          try {
            svc.flush(room.code);
          } catch (err) {
            log.error(`[server] services.${name}.flush failed`, err);
          }
        }
      }
      io.emit('server:shutdown', { reconnect: true });
      const httpClosed = new Promise((resolve) => server.close(() => resolve()));
      server.closeIdleConnections?.();
      io.close();
      rooms.close(); // final flush of room state
      const timer = setTimeout(() => server.closeAllConnections?.(), timeoutMs);
      timer.unref();
      await httpClosed;
      clearTimeout(timer);
      rooms.flush();
      db.close();
    })();
    return closing;
  }

  return { app, io, db, rooms, services, events, server, port: actualPort, url: `http://localhost:${actualPort}`, modules, close };
}
