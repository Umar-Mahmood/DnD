import crypto from 'node:crypto';
import { UserError } from './errors.js';

// One rate limiter for every HTTP route (sockets have their own per-socket
// token bucket in rooms.js). Fixed windows per key: cheap, predictable, and
// easy to explain in a Retry-After header.

export const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const MAX_KEYS = 50_000; // bounded memory even under a spray of spoofed keys

/**
 * Low-level counter: `hit(key)` returns `{ allowed, remaining, retryAfter }`
 * (retryAfter in seconds). Modules that limit inside a handler use this;
 * routes should prefer the `httpRateLimit` middleware.
 */
export function createRateLimiter({ windowMs = 60_000, max }) {
  if (!Number.isFinite(max) || max < 1) throw new Error('createRateLimiter: max must be >= 1');
  const hits = new Map(); // key -> { start, n }
  let lastPrune = Date.now();

  function prune(now) {
    lastPrune = now;
    for (const [k, v] of hits) if (now - v.start >= windowMs) hits.delete(k);
    if (hits.size > MAX_KEYS) hits.clear(); // still flooded: fail open rather than grow forever
  }

  return {
    windowMs,
    max,
    hit(key, now = Date.now()) {
      if (now - lastPrune >= windowMs || hits.size > MAX_KEYS) prune(now);
      let h = hits.get(key);
      if (!h || now - h.start >= windowMs) hits.set(key, (h = { start: now, n: 0 }));
      h.n++;
      const allowed = h.n <= max;
      return { allowed, remaining: Math.max(0, max - h.n), retryAfter: allowed ? 0 : Math.max(1, Math.ceil((h.start + windowMs - now) / 1000)) };
    },
    reset() {
      hits.clear();
    },
    get size() {
      return hits.size;
    },
  };
}

const ROOM_IN_PATH = /^\/api\/rooms\/([A-Za-z0-9]{4,12})(?:\/|$)/;
const hashKey = (key) => crypto.createHash('sha256').update(key).digest('base64url').slice(0, 22);

/** Room code from req.room (after httpAuth), the route params, or the URL. */
function roomOf(req) {
  // originalUrl: under app.use('/api', ...) req.path has the mount prefix stripped.
  const url = (req.originalUrl ?? req.url ?? '').split('?')[0];
  return req.room?.code ?? req.params?.code?.toUpperCase?.() ?? ROOM_IN_PATH.exec(url)?.[1]?.toUpperCase() ?? null;
}

/**
 * Built-in key functions:
 *   'ip'      the client address (req.ip; behind a loopback proxy, the real client)
 *   'player'  the authenticated player, or room + a hash of X-Player-Key, else the IP
 *   'room'    the room in the URL, else the IP
 */
export const RATE_KEYS = {
  ip: (req) => `ip:${req.ip ?? 'unknown'}`,
  player(req) {
    const code = roomOf(req);
    if (req.player?.id && code) return `p:${code}:${req.player.id}`;
    const key = req.get?.('x-player-key');
    if (code && typeof key === 'string' && key.length >= 16 && key.length <= 128) return `k:${code}:${hashKey(key)}`;
    return `ip:${req.ip ?? 'unknown'}`;
  },
  room(req) {
    const code = roomOf(req);
    return code ? `r:${code}` : `ip:${req.ip ?? 'unknown'}`;
  },
};

/**
 * Express middleware: `httpRateLimit({ name, windowMs, max, key, message, exemptLoopback, log })`.
 *
 *  key            'ip' | 'player' | 'room' | (req) => string | null  (null: not limited)
 *  exemptLoopback default: true for 'ip' keys (local dev and tests create many
 *                 rooms), false otherwise (per-player limits apply everywhere)
 *
 * Over the limit it answers 429 with `Retry-After` and the JSON error
 * `{ ok: false, error }` (through the core error handler).
 */
export function httpRateLimit({ name = 'http', windowMs = 60_000, max, key = 'ip', message = 'Too many requests, please slow down', exemptLoopback, log } = {}) {
  const limiter = createRateLimiter({ windowMs, max });
  const keyFn = typeof key === 'function' ? key : RATE_KEYS[key];
  if (!keyFn) throw new Error(`httpRateLimit: unknown key "${key}"`);
  const skipLocal = exemptLoopback ?? key === 'ip';
  const warned = new Map(); // key -> window start, so one abuser logs once per window

  const middleware = (req, res, next) => {
    if (skipLocal && LOOPBACK.has(req.ip)) return next();
    const k = keyFn(req);
    if (k === null || k === undefined) return next();
    const r = limiter.hit(k);
    if (r.allowed) return next();
    res.set('Retry-After', String(r.retryAfter));
    if (log && !warned.has(k)) {
      warned.set(k, Date.now());
      if (warned.size > 1000) warned.clear();
      setTimeout(() => warned.delete(k), windowMs).unref?.();
      log.warn?.(`[ratelimit] ${name}: limit of ${max} per ${Math.round(windowMs / 1000)}s reached`, { limiter: name, key: k.replace(/:[^:]+$/, ':…'), ip: req.ip, path: (req.originalUrl ?? '').split('?')[0] });
    }
    next(Object.assign(new UserError(message, 429), { retryAfter: r.retryAfter }));
  };
  middleware.limiter = limiter;
  return middleware;
}

const MINUTE = 60_000;

/**
 * Platform-wide limits applied by core before any module route. Module routes
 * add stricter, route-specific limits with `ctx.httpRateLimit(...)`.
 * Override per server with `startServer({ httpLimits: { write: { max: 5 } } })`.
 */
export const DEFAULT_HTTP_LIMITS = {
  // every POST/PUT/PATCH/DELETE under /api, per client address
  write: { windowMs: MINUTE, max: 120, key: 'ip', message: 'Too many requests, please slow down' },
  // every multipart (file upload) request under /api, per player
  upload: { windowMs: MINUTE, max: 30, key: 'player', message: 'You are uploading too fast, try again in a minute' },
  // every GET under /api (SRD data, handout images, backups, ...), per client address
  read: { windowMs: MINUTE, max: 600, key: 'ip', message: 'Too many requests, please slow down' },
};

/** Build the core /api limiter middleware from DEFAULT_HTTP_LIMITS (+ overrides). */
export function apiRateLimits(overrides = {}, log) {
  const cfg = (name) => ({ ...DEFAULT_HTTP_LIMITS[name], ...(overrides[name] ?? {}), name: `api-${name}`, log });
  const write = httpRateLimit(cfg('write'));
  const upload = httpRateLimit(cfg('upload'));
  const read = httpRateLimit(cfg('read'));
  const WRITE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
  return (req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD') return read(req, res, next);
    if (!WRITE.has(req.method)) return next();
    write(req, res, (err) => {
      if (err) return next(err);
      if (req.is('multipart/form-data')) return upload(req, res, next);
      next();
    });
  };
}
