// F-059 Discord webhooks. The GM pastes a Discord webhook URL and picks what
// the table posts to the channel:
//   rolls     public rolls only (chat viewFor with no viewer: never gm/self/blind/whisper)
//   combat    end-of-combat summary, built from what EVERY player could see (combatlog)
//   recap     a session-recap journal entry, when the GM clicks "Post recap"
//   schedule  session announcements and 24 h / 1 h reminders (F-047 schedule module)
//   handouts  title of a handout when it is shared with everyone
//
// Security:
//   - URL strictly https://discord.com|discordapp.com/api/webhooks/<id>/<token> (url.js);
//     outbound DNS answers that are private addresses are refused (no SSRF).
//     WEBHOOKS_TEST_ORIGIN (env only, loopback only) allows a mock server in tests.
//   - The URL is AES-256-GCM sealed at rest (WEBHOOKS_SECRET or <dataDir>/webhooks/secret.key)
//     and never sent to any client after it is saved: the GM sees a masked form.
//   - Never part of a backup (the contributor exports the event choices only).
//
// Delivery: one in-memory queue per room. Items wait WEBHOOKS_BATCH_MS so bursts
// (several rolls) go out as one message of up to 10 embeds; at least
// WEBHOOKS_MIN_GAP_MS between posts; Discord's 429 retry_after and
// X-RateLimit-Remaining/Reset-After are obeyed; network errors, timeouts and 5xx
// back off exponentially; after WEBHOOKS_MAX_FAILURES failures in a row (or at
// once on 401/403/404: the webhook was deleted) the hook is disabled and the GMs
// get a notice.
//
// Socket events (GM only): webhooks:get, webhooks:set { url }, webhooks:update
// { enabled?, events? }, webhooks:remove, webhooks:test, webhooks:recaps,
// webhooks:post { kind: 'recap', entryId }. Server → GM: webhooks:state, webhooks:notice.
//
// services.webhooks: post(code, kind, embed) -> boolean (queued), wants(code, kind),
// embeds (message builders for other modules), flush/pending for tests.
import { parseWebhookUrl, maskWebhook, testOriginFrom, loadWebhookKey, sealUrl, openUrl } from './url.js';
import { postJson } from './transport.js';
import * as msg from './messages.js';
import { viewFor as combatView, summarize } from '../../../public/js/modules/combatlog-logic.js';

export const order = 185; // after chat, journal, handouts, combatlog (listens to their events)

const envInt = (name, def, min, max, env = process.env) => {
  const n = Number.parseInt(env[name] ?? '', 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
};

const DEFAULT_EVENTS = { rolls: false, combat: true, recap: true, schedule: true, handouts: true, calendar: false };
const MAX_QUEUE = 100;
const MAX_TRIES = 4;

export function register({ db, rooms, services, events, validate, UserError, log, config }) {
  const env = process.env;
  const TIMEOUT_MS = envInt('WEBHOOKS_TIMEOUT_MS', 8000, 50, 30000);
  const MIN_GAP_MS = envInt('WEBHOOKS_MIN_GAP_MS', 1200, 0, 60000);
  const BATCH_MS = envInt('WEBHOOKS_BATCH_MS', 2000, 0, 60000);
  const BACKOFF_MS = envInt('WEBHOOKS_BACKOFF_MS', 2000, 1, 60000);
  const MAX_BACKOFF_MS = envInt('WEBHOOKS_MAX_BACKOFF_MS', 5 * 60000, 1, 60 * 60000);
  const MAX_FAILURES = envInt('WEBHOOKS_MAX_FAILURES', 5, 1, 100);
  const testOrigin = testOriginFrom(env);
  if (testOrigin) log?.warn?.(`[webhooks] WEBHOOKS_TEST_ORIGIN allows ${testOrigin} (tests only)`);
  const key = loadWebhookKey(config.dataDir, env);

  db.exec(`
    CREATE TABLE IF NOT EXISTS webhooks (
      room_code  TEXT PRIMARY KEY REFERENCES rooms(code) ON DELETE CASCADE,
      data       TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  const stmt = {
    get: db.prepare('SELECT data FROM webhooks WHERE room_code = ?'),
    put: db.prepare(
      `INSERT INTO webhooks (room_code, data, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(room_code) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`
    ),
    del: db.prepare('DELETE FROM webhooks WHERE room_code = ?'),
  };

  // ------------------------------------------------------------ config
  /** Stored config: { sealed, hookId, enabled, events, failures, disabledReason, lastOkAt, lastError, setAt, setBy } */
  function load(code) {
    const row = stmt.get.get(code);
    if (!row) return null;
    try {
      const c = JSON.parse(row.data);
      c.events = { ...DEFAULT_EVENTS, ...(c.events ?? {}) };
      return c;
    } catch {
      return null;
    }
  }
  const save = (code, c) => stmt.put.run(code, JSON.stringify(c), Date.now());

  /** The GM's view: never the URL or token. */
  function view(code) {
    const c = load(code);
    const q = queues.get(code);
    if (!c?.sealed) return { configured: false, events: { ...DEFAULT_EVENTS, ...(c?.events ?? {}) }, enabled: false, pending: 0 };
    return {
      configured: true,
      masked: maskWebhook(c.hookId),
      readable: !!openUrl(key, code, c.sealed),
      enabled: !!c.enabled,
      events: { ...c.events },
      failures: c.failures ?? 0,
      disabledReason: c.disabledReason ?? null,
      lastOkAt: c.lastOkAt ?? null,
      lastError: c.lastError ?? null,
      setAt: c.setAt ?? null,
      setBy: c.setBy ?? null,
      pending: q?.items.length ?? 0,
    };
  }
  const announce = (code) => rooms.emitToGM(code, 'webhooks:state', view(code));
  const notify = (code, text, type = 'error') => rooms.emitToGM(code, 'webhooks:notice', { text, type });

  function wants(code, kind) {
    const c = load(code);
    return !!(c?.sealed && c.enabled && c.events[kind]);
  }

  // ------------------------------------------------------------ queue
  const queues = new Map(); // code -> { items, timer, busy, nextAt, failures }
  const queueOf = (code) => {
    let q = queues.get(code);
    if (!q) queues.set(code, (q = { items: [], timer: null, busy: false, nextAt: 0, idle: [] }));
    return q;
  };
  function drop(code) {
    const q = queues.get(code);
    if (!q) return;
    clearTimeout(q.timer);
    queues.delete(code);
    for (const fn of q.idle) fn();
  }
  events.on('room:deleted', ({ roomCode }) => drop(roomCode));
  events.on('server:shutdown', () => {
    for (const code of [...queues.keys()]) drop(code);
  });

  function schedule(code, delay) {
    const q = queueOf(code);
    if (q.busy || q.timer) return;
    const wait = Math.max(delay, q.nextAt - Date.now(), 0);
    q.timer = setTimeout(() => {
      q.timer = null;
      pump(code).catch((err) => log?.warn?.('[webhooks] pump failed', err));
    }, wait);
    q.timer.unref?.();
  }

  /** Queue one embed. Returns false when the room has no enabled hook for `kind`. */
  function post(code, kind, embed) {
    if (kind !== 'test' && !wants(code, kind)) return false;
    if (kind === 'test' && !load(code)?.sealed) return false;
    const q = queueOf(code);
    q.items.push({ kind, embed: msg.clampEmbed(embed), tries: 0 });
    while (q.items.length > MAX_QUEUE) q.items.shift(); // oldest first
    schedule(code, BATCH_MS);
    return true;
  }

  function disable(code, reason) {
    const c = load(code);
    if (!c) return;
    c.enabled = false;
    c.disabledReason = reason;
    c.disabledAt = Date.now();
    save(code, c);
    const q = queues.get(code);
    if (q) q.items = [];
    log?.warn?.(`[webhooks] disabled for ${code}: ${reason}`);
    notify(code, `Discord posting was turned off: ${reason}`);
    announce(code);
  }

  async function pump(code) {
    const q = queues.get(code);
    if (!q || q.busy || !q.items.length) return idle(code);
    const c = load(code);
    const url = c?.sealed ? openUrl(key, code, c.sealed) : null;
    if (!c || !url) {
      q.items = [];
      if (c?.sealed && !url) notify(code, 'The saved Discord webhook could not be read (server secret changed). Paste it again.');
      return idle(code);
    }
    // A disabled hook only lets the GM's test message through.
    if (!c.enabled) q.items = q.items.filter((i) => i.kind === 'test');
    if (!q.items.length) return idle(code);

    const batch = msg.takeBatch(q.items);
    q.busy = true;
    let res = null;
    let error = null;
    try {
      res = await postJson(url, msg.payload(batch.map((i) => i.embed)), { timeoutMs: TIMEOUT_MS, trusted: !!testOrigin && url.startsWith(`${testOrigin}/`) });
    } catch (err) {
      error = err;
    }
    q.busy = false;
    if (!queues.has(code)) return; // room deleted meanwhile
    const now = Date.now();
    const cur = load(code);
    if (!cur) {
      q.items = [];
      return idle(code);
    }
    const remove = () => {
      q.items = q.items.filter((i) => !batch.includes(i));
    };

    if (res && res.status >= 200 && res.status < 300) {
      remove();
      cur.failures = 0;
      cur.lastOkAt = now;
      cur.lastError = null;
      save(code, cur);
      const resetWait = res.remaining === 0 && res.resetAfterMs ? res.resetAfterMs : 0;
      q.nextAt = now + Math.max(MIN_GAP_MS, resetWait);
      if (batch.some((i) => i.kind === 'test')) notify(code, 'Test message delivered to Discord.', 'success');
      announce(code);
    } else if (res?.status === 429) {
      // Rate limited: keep the items, wait exactly as long as Discord asks.
      q.nextAt = now + Math.min(10 * 60000, Math.max(100, res.retryAfterMs ?? 5000));
      cur.lastError = `Rate limited by Discord (retry in ${Math.ceil((q.nextAt - now) / 1000)} s)`;
      save(code, cur);
    } else if (res && [401, 403, 404].includes(res.status)) {
      remove();
      cur.lastError = `Discord answered ${res.status}`;
      save(code, cur);
      disable(code, res.status === 404 ? 'the webhook no longer exists in Discord' : `Discord refused the webhook (${res.status})`);
      return idle(code);
    } else {
      // 4xx (bad payload): drop the batch. 5xx, timeouts, network: retry with backoff.
      const permanent = res && res.status >= 400 && res.status < 500;
      for (const i of batch) i.tries++;
      q.items = q.items.filter((i) => !(batch.includes(i) && (permanent || i.tries >= MAX_TRIES)));
      cur.failures = (cur.failures ?? 0) + 1;
      cur.lastError = res ? `Discord answered ${res.status}` : error?.code === 'ETIMEDOUT' ? 'Timed out' : 'Could not reach Discord';
      save(code, cur);
      q.nextAt = now + Math.min(MAX_BACKOFF_MS, BACKOFF_MS * 2 ** (cur.failures - 1));
      if (cur.failures >= MAX_FAILURES && cur.enabled) {
        disable(code, `${cur.failures} failed deliveries in a row (${cur.lastError})`);
        return idle(code);
      }
      if (batch.some((i) => i.kind === 'test')) notify(code, `Test message failed: ${cur.lastError}`);
      announce(code);
    }
    if (q.items.length) schedule(code, 0);
    else idle(code);
  }

  function idle(code) {
    const q = queues.get(code);
    if (!q || q.items.length || q.busy) return;
    const waiters = q.idle;
    q.idle = [];
    for (const fn of waiters) fn();
  }

  /** Tests: resolve once the room's queue is empty (or after `ms`). */
  function settled(code, ms = 5000) {
    const q = queues.get(code);
    if (!q || (!q.items.length && !q.busy)) return Promise.resolve();
    return new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      q.idle.push(() => {
        clearTimeout(t);
        resolve();
      });
    });
  }

  // ------------------------------------------------------------ sources
  const roomName = (code) => rooms.getRoom(code)?.name ?? code;
  const postedCombat = new Map(); // code -> Set(encounterId) (a re-posted summary is not sent twice)
  events.on('room:deleted', ({ roomCode }) => postedCombat.delete(roomCode));

  events.on('chat:posted', ({ roomCode, message }) => {
    try {
      if (message.kind === 'roll') {
        // Only what a viewer with no rights at all may see: public rolls.
        if ((message.visibility ?? 'public') !== 'public') return;
        if (!services.chat?.viewFor?.({ ...message, kind: 'roll' }, null)) return;
        if (wants(roomCode, 'rolls')) post(roomCode, 'rolls', msg.rollEmbed(message, roomName(roomCode)));
      } else if (message.kind === 'card' && message.card?.type === 'combatlog') {
        if (!wants(roomCode, 'combat')) return;
        const encId = message.card.encounterId;
        const done = postedCombat.get(roomCode) ?? new Set();
        if (done.has(encId)) return;
        const embed = combatSummary(roomCode, encId);
        if (!embed) return;
        done.add(encId);
        postedCombat.set(roomCode, done);
        post(roomCode, 'combat', embed);
      }
    } catch (err) {
      log?.warn?.('[webhooks] could not build a post', err);
    }
  });

  /** The summary of what EVERY player (not spectators, not GMs) could see. */
  function combatSummary(code, encId) {
    const enc = services.combatlog?.get?.(code, encId);
    if (!enc) return null;
    const room = rooms.getRoom(code);
    const ids = room ? [...room.players.values()].filter((p) => p.role === 'player').map((p) => p.id) : [];
    const v = ids.length
      ? combatView(enc, ids)
      : combatView({ ...enc, events: (enc.events ?? []).filter((e) => ['start', 'end', 'round'].includes(e.k)), frames: [] }, []);
    // combatView(enc, []) would be the GM view; with no players only rounds are public.
    if (!ids.length) v.tokens = {};
    return msg.combatEmbed(enc.title ?? 'Combat', summarize(v), roomName(code));
  }

  events.on('handouts:sharedAll', ({ roomCode, title }) => {
    if (wants(roomCode, 'handouts')) post(roomCode, 'handouts', msg.handoutEmbed(title, roomName(roomCode)));
  });

  // ------------------------------------------------------------ handlers
  rooms.on('webhooks:get', { gm: true, rate: 5 }, ({ room }) => ({ webhook: view(room.code) }));

  rooms.on('webhooks:set', { gm: true, rate: 2 }, ({ room, player, data }) => {
    const parsed = parseWebhookUrl(data.url, { testOrigin });
    const prev = load(room.code);
    const c = {
      sealed: sealUrl(key, room.code, parsed.url),
      hookId: parsed.id,
      enabled: true,
      events: { ...DEFAULT_EVENTS, ...(prev?.events ?? {}), ...cleanEvents(data.events) },
      failures: 0,
      disabledReason: null,
      lastOkAt: null,
      lastError: null,
      setAt: Date.now(),
      setBy: player.name,
    };
    save(room.code, c);
    queueOf(room.code).nextAt = 0;
    announce(room.code);
    return { webhook: view(room.code) };
  });

  function cleanEvents(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const k of msg.KINDS) if (raw[k] !== undefined) out[k] = validate.bool(raw[k]);
    return out;
  }

  rooms.on('webhooks:update', { gm: true, rate: 5 }, ({ room, data }) => {
    // Event choices may be made before a URL is pasted (a row without `sealed`).
    const c = load(room.code) ?? { sealed: null, hookId: null, enabled: false, events: { ...DEFAULT_EVENTS }, failures: 0 };
    if (data.enabled !== undefined && !c.sealed) throw new UserError('Add a Discord webhook first');
    if (data.events !== undefined) c.events = { ...c.events, ...cleanEvents(data.events) };
    if (data.enabled !== undefined) {
      c.enabled = validate.bool(data.enabled);
      if (c.enabled) {
        c.failures = 0;
        c.disabledReason = null;
        queueOf(room.code).nextAt = 0;
      }
    }
    save(room.code, c);
    announce(room.code);
    return { webhook: view(room.code) };
  });

  rooms.on('webhooks:remove', { gm: true, rate: 2 }, ({ room }) => {
    stmt.del.run(room.code);
    drop(room.code);
    announce(room.code);
    return { webhook: view(room.code) };
  });

  rooms.on('webhooks:test', { gm: true, rate: 1 }, ({ room }) => {
    if (!load(room.code)?.sealed) throw new UserError('Add a Discord webhook first');
    post(room.code, 'test', msg.testEmbed(room.name));
    return {};
  });

  const recapEntries = (code) =>
    (services.journal?.list?.(code, { id: '__webhooks__', role: 'gm' }) ?? [])
      .filter((e) => e.recap || e.tags?.includes('recap'))
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 30)
      .map((e) => ({ id: e.id, title: e.title, createdAt: e.createdAt }));

  rooms.on('webhooks:recaps', { gm: true, rate: 5 }, ({ room }) => ({ recaps: recapEntries(room.code) }));

  rooms.on('webhooks:post', { gm: true, rate: 2 }, ({ room, player, data }) => {
    if (data.kind !== 'recap') throw new UserError('Unknown post type');
    const id = validate.cleanId(data.entryId, 'entry id');
    const entry = services.journal?.get?.(room.code, id);
    // Same answer for "missing" and "not yours to read".
    if (!entry || !services.journal.canView(room.code, id, player)) throw new UserError('Journal entry not found', 404);
    if (!entry.recap && !entry.tags?.includes('recap')) throw new UserError('Only session recaps can be posted to Discord');
    if (!wants(room.code, 'recap')) throw new UserError('Recap posts are turned off (or no Discord webhook is set up)');
    post(room.code, 'recap', msg.recapEmbed(entry, room.name));
    return { queued: true };
  });

  rooms.onSync(({ socket, player }) => {
    if (player.role === 'gm') socket.emit('webhooks:state', view(socket.data.roomCode));
  });

  // ------------------------------------------------------------ backup
  // Only the event choices travel: never the URL (a secret), never delivery state.
  services.backup?.register?.('webhooks', {
    version: 1,
    order: 96,
    export({ code }) {
      const c = load(code);
      return c ? { events: { ...c.events } } : null;
    },
    import(ctx, data) {
      const events = cleanEvents(data?.events);
      if (!Object.keys(events).length) return;
      // A row without a URL keeps the choices until the GM pastes one.
      save(ctx.code, { sealed: null, hookId: null, enabled: false, events: { ...DEFAULT_EVENTS, ...events }, failures: 0 });
      ctx.warn('Discord webhook: the webhook URL is not part of backups. Paste it again in Players → Discord to post from this table.');
    },
  });

  services.webhooks = {
    post,
    wants,
    view,
    embeds: msg,
    /** Tests: wait for the room's queue to drain. */
    settled,
    pending: (code) => queues.get(code)?.items.length ?? 0,
  };
}
