// Connection controller (F-053): reconnects with exponential backoff + jitter,
// drives the top-bar status pill, reacts to the server's graceful-shutdown
// notice, tab sleep/wake, bfcache restores and network changes.
//
//   const conn = createConnection({ socket, bus, pill, label })
//   conn.set('joining' | 'online' | 'error', text?)   // app.js reports join progress
//   conn.joinFailed()                                 // transient join failure: cycle and retry
//   conn.retryNow()
//
// Bus events: 'connection:state' { state, text }, 'connection:lost' { reason },
// 'connection:restored' { downMs, restarted } (after the rejoin + room:sync finished).
import { BACKOFF, backoffDelay, shouldReconnect, sleptFor, statusText } from './reconnect-logic.js';

const TICK_MS = 5000; // sleep detection timer
const PROBE_TIMEOUT_MS = 5000;
const OFFLINE_RETRY_MS = 30000; // navigator.onLine can lie: still try now and then

export function createConnection({ socket, bus, pill, label }) {
  const raw = socket.raw;
  let state = 'connecting';
  let customText = null;
  let attempt = 0;
  let timer = null;
  let nextAt = 0;
  let countdown = null;
  let restarting = false; // the server said it is restarting (graceful shutdown)
  let downSince = null; // when the link was lost (null while it never was)
  let hiddenAt = null;
  let probing = null;

  const allowed = () => raw.io.opts.reconnection !== false;
  const online = () => (typeof navigator.onLine === 'boolean' ? navigator.onLine : true);

  function render() {
    const { queued } = socket.stats();
    const text = customText ?? statusText(state, { delayMs: Math.max(0, nextAt - Date.now()), queued });
    if (pill) {
      pill.dataset.state = state;
      const actionable = !raw.connected && allowed();
      pill.title = actionable ? `${text}. Click to retry now.` : text;
      pill.setAttribute('role', actionable ? 'button' : 'status');
      if (actionable) pill.tabIndex = 0;
      else pill.removeAttribute('tabindex');
    }
    if (label) label.textContent = text;
    return text;
  }

  function set(next, text = null) {
    const changed = next !== state || text !== customText;
    state = next;
    customText = text;
    clearInterval(countdown);
    countdown = null;
    if (state === 'reconnecting' && timer) countdown = setInterval(render, 1000);
    const shown = render();
    if (changed) bus?.emit('connection:state', { state, text: shown });
  }

  function clearTimer() {
    clearTimeout(timer);
    timer = null;
    nextAt = 0;
  }

  function schedule() {
    if (!allowed()) return set('closed');
    if (raw.connected || timer) return;
    attempt += 1;
    let delay = backoffDelay(attempt, restarting ? BACKOFF.restart : BACKOFF.normal);
    if (!online()) delay = Math.max(delay, OFFLINE_RETRY_MS); // wait for the 'online' event
    nextAt = Date.now() + delay;
    timer = setTimeout(attemptNow, delay);
    set(restarting ? 'restarting' : online() ? 'reconnecting' : 'offline');
  }

  function attemptNow() {
    clearTimer();
    if (raw.connected || !allowed()) return render();
    set(restarting ? 'restarting' : 'connecting');
    raw.connect();
  }

  /** Skip the wait (network back, tab woke up, user clicked the pill). */
  function retryNow() {
    if (raw.connected || !allowed()) return;
    attempt = 0;
    attemptNow();
  }

  /** Is the socket really alive? Phones resume with sockets that look open but are dead. */
  async function probe() {
    if (!raw.connected || probing) return probing;
    probing = socket
      .request('pwa:ping', {}, { timeout: PROBE_TIMEOUT_MS })
      .then(() => true)
      .catch((err) => !/did not respond/i.test(err.message)) // an error ack still proves the link works
      .then((alive) => {
        if (!alive && raw.connected) raw.io.engine?.close(); // -> disconnect('transport close') -> reconnect
        return alive;
      })
      .finally(() => {
        probing = null;
      });
    return probing;
  }

  function woke() {
    if (raw.connected) probe();
    else retryNow();
  }

  raw.on('connect', () => {
    clearTimer();
    attempt = 0;
    set('joining');
  });
  raw.on('disconnect', (reason) => {
    socket.setReady(false);
    downSince ??= Date.now();
    bus?.emit('connection:lost', { reason });
    if (shouldReconnect(reason, { restarting })) schedule();
    else set('closed');
  });
  raw.on('connect_error', (err) => {
    downSince ??= Date.now();
    if (/restarting/i.test(err?.message || '')) restarting = true;
    schedule();
  });
  raw.on('server:shutdown', () => {
    restarting = true;
    downSince ??= Date.now();
    set('restarting');
  });

  window.addEventListener('online', retryNow);
  window.addEventListener('offline', () => {
    if (raw.connected) probe();
    else set('offline');
  });
  navigator.connection?.addEventListener?.('change', woke);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      hiddenAt = Date.now();
      return;
    }
    const away = hiddenAt ? Date.now() - hiddenAt : 0;
    hiddenAt = null;
    if (!raw.connected) retryNow();
    else if (away > 20000) probe();
  });
  window.addEventListener('pageshow', (ev) => ev.persisted && woke());
  document.addEventListener('resume', woke); // Page Lifecycle: the tab was frozen
  let lastTick = Date.now();
  setInterval(() => {
    const now = Date.now();
    if (sleptFor(lastTick, now, TICK_MS)) woke();
    lastTick = now;
  }, TICK_MS);

  socket.onChange(() => render());
  pill?.addEventListener('click', retryNow);
  pill?.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      retryNow();
    }
  });

  return {
    get state() {
      return state;
    },
    set,
    retryNow,
    probe,
    /** app.js: join + room:sync done. Announces a restored connection after an outage. */
    online() {
      const wasDown = downSince;
      const restarted = restarting;
      downSince = null;
      restarting = false;
      set('online');
      if (wasDown !== null) bus?.emit('connection:restored', { downMs: Date.now() - wasDown, restarted });
    },
    /** app.js: a join failed for a transient reason (timeout, rate limit). Drop the link and retry. */
    joinFailed() {
      if (raw.connected) raw.io.engine?.close();
    },
  };
}
