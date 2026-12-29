// Pure connection-resilience rules (F-053), shared by core/socket.js,
// core/connection.js and the node tests. No DOM, no socket.io.

/** Backoff settings. `restart` is used after the server announced a graceful restart. */
export const BACKOFF = {
  normal: { base: 500, factor: 2, max: 15000, jitter: 0.5 },
  restart: { base: 1000, factor: 1.5, max: 5000, jitter: 0.3 },
};

/**
 * Exponential backoff with jitter. attempt 1 waits about `base`, every attempt
 * multiplies by `factor` up to `max`. Jitter spreads reconnects of a whole table
 * after a server restart: the delay is drawn from [d * (1 - jitter), d].
 *
 * @param {number} attempt  1-based attempt number
 * @param {{base:number,factor:number,max:number,jitter:number}} [opts]
 * @param {() => number} [rand] random source in [0, 1)
 * @returns {number} delay in ms (integer, >= 0)
 */
export function backoffDelay(attempt, opts = BACKOFF.normal, rand = Math.random) {
  const { base, factor, max, jitter } = { ...BACKOFF.normal, ...opts };
  const n = Math.max(1, Math.floor(Number(attempt) || 1));
  const ideal = Math.min(max, base * factor ** (n - 1));
  const j = Math.min(1, Math.max(0, jitter));
  const r = Math.min(1, Math.max(0, Number(rand()) || 0));
  return Math.max(0, Math.round(ideal * (1 - j + j * r)));
}

/**
 * Should the client reconnect by itself after a socket.io `disconnect(reason)`?
 * "io server disconnect" means the server closed us on purpose (kick, ban,
 * room deleted) and "io client disconnect" means we did; neither is retried,
 * unless the server announced a restart just before (graceful shutdown).
 */
export function shouldReconnect(reason, { restarting = false } = {}) {
  if (restarting) return true;
  return reason !== 'io server disconnect' && reason !== 'io client disconnect';
}

/**
 * Requests that may wait while offline and be re-sent after a reconnect. They
 * carry an idempotency key (`_rid`) that the server's core deduplicates, so a
 * request whose ack was lost in a disconnect is never applied twice. Token
 * moves and other "live" intents are deliberately NOT here: replaying a stale
 * move after a resync would teleport tokens.
 */
export const QUEUEABLE_EVENTS = new Set(['chat:send', 'dice:roll', 'sheets:update']);

/** Events that run before (or as part of) joining a room, so they never wait for "ready". */
export const PRE_JOIN_EVENTS = new Set(['room:join', 'room:sync', 'spectator:join', 'roomsecurity:knock', 'roomsecurity:cancel', 'pwa:ping']);

/** How long a queued request may wait for the connection before it fails. */
export const MAX_QUEUE_AGE_MS = 10 * 60 * 1000;
export const MAX_QUEUE_LENGTH = 50;

/**
 * What socket.request should do with a request right now.
 *   'emit'   send it
 *   'queue'  hold it until the table is ready again
 *   'reject' fail it now (offline and not safe to queue)
 */
export function requestPlan(event, { connected, ready, queue = undefined } = {}) {
  const preJoin = PRE_JOIN_EVENTS.has(event);
  if (connected && (ready || preJoin)) return 'emit';
  if (preJoin) return 'reject'; // the join flow re-runs on connect by itself
  const queueable = queue ?? QUEUEABLE_EVENTS.has(event);
  return queueable ? 'queue' : 'reject';
}

/** A request id that is unique enough per tab (the server scopes it by player and event). */
export function makeRequestId(rand = Math.random, now = Date.now) {
  return `${now().toString(36)}-${Math.floor(rand() * 2 ** 48).toString(36)}`;
}

/**
 * Tab sleep detection: a repeating timer that fires much later than scheduled
 * means the device or tab was asleep (timers are frozen, sockets may be dead).
 */
export function sleptFor(lastTick, now, intervalMs) {
  const gap = now - lastTick;
  return gap > intervalMs * 3 + 5000 ? gap : 0;
}

/** Short human text for the status pill. */
export function statusText(state, { delayMs = 0, queued = 0 } = {}) {
  const q = queued > 0 ? ` · ${queued} queued` : '';
  switch (state) {
    case 'online':
      return 'Connected';
    case 'connecting':
      return 'Connecting…';
    case 'joining':
      return 'Joining…';
    case 'restarting':
      return `Server restarting…${q}`;
    case 'offline':
      return `Offline${q}`;
    case 'reconnecting':
      return delayMs >= 1500 ? `Reconnecting in ${Math.ceil(delayMs / 1000)} s${q}` : `Reconnecting…${q}`;
    case 'closed':
      return 'Disconnected';
    default:
      return String(state);
  }
}
