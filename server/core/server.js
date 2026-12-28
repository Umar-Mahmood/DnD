import http from 'node:http';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { Server as SocketServer } from 'socket.io';
import { openDatabase } from './db.js';
import { RoomManager } from './rooms.js';
import { createUploads } from './uploads.js';
import { loadModules } from './modules.js';
import { UserError } from './errors.js';
import * as validate from './validate.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * Build and start the server.
 *
 * @param {object} [options]
 * @param {number} [options.port=3000]  0 picks a random free port (tests)
 * @param {string} [options.host]
 * @param {string} [options.dataDir]    where dnd.db and uploads/ live
 * @param {object} [options.log]        console-like logger
 * @returns {Promise<{ app, io, db, rooms, services, events, server, url, port, modules, close }>}
 */
export async function startServer({ port = 3000, host, dataDir = path.join(ROOT, 'data'), log = console } = {}) {
  const db = openDatabase(path.join(dataDir, 'dnd.db'));
  const uploads = createUploads({ dir: path.join(dataDir, 'uploads') });

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback');
  app.use((_req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy':
        "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; " +
        "script-src 'self'; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
    });
    next();
  });
  app.use(express.json({ limit: '100kb' }));

  const server = http.createServer(app);
  const io = new SocketServer(server, { maxHttpBufferSize: 256 * 1024, serveClient: true });
  const rooms = new RoomManager({ db, io, log });
  const services = {}; // cross-module APIs, e.g. services.chat.post(...)
  const events = new EventEmitter(); // server-side domain events, e.g. 'map:removed'
  events.setMaxListeners(100);

  const ctx = { app, io, db, rooms, uploads, services, events, validate, UserError, log, config: { dataDir, root: ROOT } };
  const modules = await loadModules(path.join(ROOT, 'server', 'modules'), ctx, log);

  app.get('/api/health', (_req, res) => res.json({ ok: true, modules: modules.loaded, failed: modules.failed.map((f) => f.name) }));

  // Static assets. Uploads are served read-only with a strict type.
  app.use('/uploads', express.static(uploads.dir, { index: false, dotfiles: 'deny', maxAge: '7d', immutable: true }));
  app.use(express.static(path.join(ROOT, 'public'), { extensions: ['html'] }));

  // JSON 404 for unknown API routes; uniform error handler.
  app.use('/api', (_req, res) => res.status(404).json({ ok: false, error: 'Not found' }));
  app.use((err, _req, res, _next) => {
    if (err instanceof UserError) return res.status(err.status).json({ ok: false, error: err.message });
    if (err?.type === 'entity.parse.failed' || err?.type === 'entity.too.large') {
      return res.status(400).json({ ok: false, error: 'Invalid request body' });
    }
    log.error('[http]', err);
    res.status(500).json({ ok: false, error: 'Internal error' });
  });

  io.on('connection', (socket) => rooms.attachSocket(socket));

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const actualPort = server.address().port;

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    rooms.close();
    io.close();
    await new Promise((resolve) => server.close(() => resolve()));
    db.close();
  }

  return { app, io, db, rooms, services, events, server, port: actualPort, url: `http://localhost:${actualPort}`, modules, close };
}
