import { requestPlan, QUEUEABLE_EVENTS, MAX_QUEUE_AGE_MS, MAX_QUEUE_LENGTH, makeRequestId } from './reconnect-logic.js';

/**
 * Thin wrapper around the socket.io client (loaded globally from
 * /socket.io/socket.io.js).
 *
 *   await socket.request('token:add', { name })  // resolves with the ack, rejects Error(ack.error)
 *   socket.send('token:move', { id, x, y })      // fire-and-forget
 *   const off = socket.on('token:moved', fn)
 *
 * Connection resilience (F-053): reconnects are driven by core/connection.js
 * (socket.io's own reconnection is off). The table is "ready" once room:join
 * succeeded (app.js calls setReady). While not ready:
 *   - send() drops the event (live intents such as token moves are never replayed);
 *   - request() of a queueable event (QUEUEABLE_EVENTS or { queue: true }) waits and is
 *     sent after the rejoin, with an idempotency key `_rid` the server deduplicates;
 *   - any other request() fails at once with "Server did not respond (offline)".
 * A queueable request in flight when the connection drops is re-sent with the same key.
 */
export function createSocket() {
  if (typeof window.io !== 'function') throw new Error('socket.io client failed to load');
  const raw = window.io({ transports: ['websocket', 'polling'], reconnection: false });
  // socket.io reads opts.reconnection only when it is created. core/connection.js reads
  // this flag before each attempt, so `raw.io.opts.reconnection = false` (kick/ban) stops it.
  raw.io.opts.reconnection = true;

  let ready = false;
  const queue = []; // entries waiting for ready, in call order
  const inflight = new Set();
  const listeners = new Set();
  const stats = () => ({ queued: queue.length, inflight: inflight.size, ready, connected: raw.connected });
  const changed = () => {
    for (const fn of listeners) {
      try {
        fn(stats());
      } catch (err) {
        console.error(err);
      }
    }
  };

  const offlineError = (why = 'offline') => Object.assign(new Error(`Server did not respond (${why})`), { code: 'offline' });

  function settle(entry, err, res) {
    clearTimeout(entry.timer);
    entry.timer = null;
    entry.token = null;
    inflight.delete(entry);
    if (err) entry.reject(err);
    else if (!res?.ok) entry.reject(Object.assign(new Error(res?.error || 'Request failed'), res?.code ? { code: res.code } : {}));
    else entry.resolve(res);
    changed();
  }

  function emit(entry) {
    const token = {}; // identifies this send; a resend after reconnect gets a new one
    entry.token = token;
    inflight.add(entry);
    entry.timer = setTimeout(() => entry.token === token && settle(entry, new Error('Server did not respond')), entry.timeout);
    raw.emit(entry.event, entry.data, (res) => entry.token === token && settle(entry, null, res));
    changed();
  }

  function drain() {
    while (queue.length && raw.connected && ready) {
      const entry = queue.shift();
      if (Date.now() - entry.at > MAX_QUEUE_AGE_MS) {
        entry.reject(offlineError('offline too long'));
        continue;
      }
      emit(entry);
    }
    changed();
  }

  raw.on('disconnect', () => {
    ready = false;
    // Never let socket.io flush events buffered while the link was down.
    raw.sendBuffer.length = 0;
    const lost = [...inflight];
    inflight.clear();
    const requeue = [];
    for (const entry of lost) {
      clearTimeout(entry.timer);
      entry.token = null;
      if (entry.rid) requeue.push(entry);
      else entry.reject(offlineError('connection lost'));
    }
    queue.unshift(...requeue.sort((a, b) => a.at - b.at));
    changed();
  });

  return {
    raw,
    get connected() {
      return raw.connected;
    },
    /** True once the room was (re)joined after the last connect. */
    get ready() {
      return ready;
    },
    /** Called by app.js: true after room:join succeeded, false while (re)joining. */
    setReady(value) {
      ready = !!value && raw.connected;
      if (ready) drain();
      else changed();
    },
    /** { queued, inflight, ready, connected } */
    stats,
    /** fn(stats) whenever the queue, in-flight count or readiness changes. */
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    /** Resolves when nothing is queued or in flight (or after `ms`). */
    idle(ms = 3000) {
      return new Promise((resolve) => {
        if (!queue.length && !inflight.size) return resolve(true);
        const t = setTimeout(() => (off(), resolve(false)), ms);
        const off = this.onChange((s) => {
          if (!s.queued && !s.inflight) {
            clearTimeout(t);
            off();
            resolve(true);
          }
        });
      });
    },
    request(event, data = {}, { timeout = 10000, queue: queueOpt } = {}) {
      return new Promise((resolve, reject) => {
        const queueable = queueOpt ?? QUEUEABLE_EVENTS.has(event);
        const entry = { event, data, timeout, resolve, reject, at: Date.now(), rid: null, timer: null, token: null };
        if (queueable && data && typeof data === 'object' && !Array.isArray(data)) {
          entry.rid = makeRequestId();
          entry.data = { ...data, _rid: entry.rid };
        }
        const plan = requestPlan(event, { connected: raw.connected, ready, queue: queueable && !!entry.rid });
        if (plan === 'emit') return emit(entry);
        if (plan === 'queue') {
          if (queue.length >= MAX_QUEUE_LENGTH) return reject(offlineError('offline, too many waiting'));
          queue.push(entry);
          return changed();
        }
        reject(offlineError(raw.connected ? 'reconnecting' : 'offline'));
      });
    },
    /** Fire-and-forget. Dropped (returns false) while not connected and joined. */
    send(event, data = {}) {
      if (!raw.connected || !ready) return false;
      raw.emit(event, data);
      return true;
    },
    on(event, fn) {
      raw.on(event, fn);
      return () => raw.off(event, fn);
    },
  };
}
