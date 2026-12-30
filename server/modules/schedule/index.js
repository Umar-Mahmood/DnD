// F-047 Session scheduling & RSVP.
//
// Per room (table schedule_rooms, one JSON row, `next_wake` for the timer):
//   poll     { id, title, durationMin, tz, recur, note, options: [{ id, start }],
//              votes: { playerId: { optionId: yes|maybe|no } }, createdAt }    (GM proposes, players vote)
//   session  { id, title, start, durationMin, tz, recur: none|weekly|fortnightly, note,
//              rsvp: { playerId: yes|maybe|no }, remind: { d1, h1 }, announce, sent: { d1, h1 } }
// Times are UTC ms + the GM's IANA zone (recurrence keeps local wall time across
// DST); every client shows them in its own zone (public/js/modules/schedule-logic.js).
//
// Reminders: one server timer (SCHEDULE_TICK_MS, default 30 s) wakes rows whose
// persisted `next_wake` has passed, so reminders survive restarts. A reminder
// posts a chat line and, if announcements are on, a Discord message (F-059).
// Recurring sessions roll forward after they end (RSVPs reset); one-offs clear.
//
// Socket events: schedule:get (spectators: read-only, no names), schedule:propose,
// schedule:closePoll, schedule:lock, schedule:set, schedule:cancel { skip? } (GM),
// schedule:vote { optionId, vote }, schedule:rsvp { vote } (players).
// Server → room: schedule:state (each viewer's view).
// HTTP: GET /api/rooms/:code/schedule.ics (member), POST /api/schedule/next
// { seats: [{ code, key }], accountSeats: [{ code, playerId }] } (landing page).
import crypto from 'node:crypto';
import {
  RECURS, VOTES, LIMITS, REMINDER_TEXT, isValidTimeZone, rollForward, dueReminders, nextWake, endOf, buildIcs,
} from '../../../public/js/modules/schedule-logic.js';

export const order = 186; // after webhooks (185), chat, journal

const newId = () => crypto.randomBytes(9).toString('base64url');
const hashKey = (key) => crypto.createHash('sha256').update(String(key)).digest('hex');

export function register({ app, db, rooms, services, events, validate, UserError, log, httpRateLimit }) {
  const TICK_MS = (() => {
    const n = Number.parseInt(process.env.SCHEDULE_TICK_MS ?? '', 10);
    return Number.isFinite(n) && n >= 10 ? n : 30_000;
  })();

  db.exec(`
    CREATE TABLE IF NOT EXISTS schedule_rooms (
      room_code  TEXT PRIMARY KEY REFERENCES rooms(code) ON DELETE CASCADE,
      data       TEXT NOT NULL,
      next_wake  INTEGER,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_schedule_wake ON schedule_rooms(next_wake);
  `);
  const stmt = {
    get: db.prepare('SELECT data FROM schedule_rooms WHERE room_code = ?'),
    put: db.prepare(
      `INSERT INTO schedule_rooms (room_code, data, next_wake, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(room_code) DO UPDATE SET data = excluded.data, next_wake = excluded.next_wake, updated_at = excluded.updated_at`
    ),
    del: db.prepare('DELETE FROM schedule_rooms WHERE room_code = ?'),
    due: db.prepare('SELECT room_code FROM schedule_rooms WHERE next_wake IS NOT NULL AND next_wake <= ? ORDER BY next_wake LIMIT 200'),
    // Read-only membership check for the landing page (no room is loaded into memory).
    seat: db.prepare('SELECT id, role FROM room_players WHERE room_code = ? AND key_hash = ?'),
    roomName: db.prepare('SELECT name FROM rooms WHERE code = ?'),
  };

  // ------------------------------------------------------------ storage
  function load(code) {
    const row = stmt.get.get(code);
    if (!row) return { poll: null, session: null };
    try {
      const d = JSON.parse(row.data);
      return { poll: d.poll ?? null, session: d.session ?? null };
    } catch (err) {
      log?.warn?.('[schedule] unreadable row', err);
      return { poll: null, session: null };
    }
  }
  function save(code, d) {
    if (!d.poll && !d.session) return stmt.del.run(code);
    stmt.put.run(code, JSON.stringify(d), nextWake(d.session, Date.now()), Date.now());
  }

  // ------------------------------------------------------------ views
  const nameOf = (code, id) => rooms.getRoom(code)?.players.get(id)?.name ?? null;
  const isSpectator = (p) => p?.role === 'spectator';

  /** What one viewer sees. Spectators: times only (no names, no votes). */
  function viewFor(code, d, viewer) {
    const spectator = isSpectator(viewer);
    const people = (map) =>
      Object.entries(map ?? {})
        .map(([id, vote]) => ({ id, name: nameOf(code, id), vote }))
        .filter((r) => r.name);
    const out = { session: null, poll: null };
    if (d.session) {
      const s = d.session;
      out.session = {
        id: s.id, title: s.title, start: s.start, end: endOf(s), durationMin: s.durationMin, tz: s.tz, recur: s.recur, note: s.note,
        ...(spectator ? {} : { rsvp: people(s.rsvp), mine: s.rsvp?.[viewer?.id] ?? null }),
        ...(viewer?.role === 'gm' ? { remind: { ...s.remind }, announce: !!s.announce } : {}),
      };
    }
    if (d.poll && !spectator) {
      const p = d.poll;
      out.poll = {
        id: p.id, title: p.title, durationMin: p.durationMin, tz: p.tz, recur: p.recur, note: p.note,
        options: p.options.map((o) => ({
          id: o.id,
          start: o.start,
          votes: Object.entries(p.votes ?? {})
            .filter(([, v]) => v[o.id])
            .map(([id, v]) => ({ id, name: nameOf(code, id), vote: v[o.id] }))
            .filter((r) => r.name),
        })),
        mine: p.votes?.[viewer?.id] ?? {},
      };
    }
    return out;
  }

  function broadcast(code, d = load(code)) {
    const room = rooms.getRoom(code);
    if (!room) return;
    for (const p of room.players.values()) rooms.emitToPlayer(code, p.id, 'schedule:state', viewFor(code, d, p));
  }

  // ------------------------------------------------------------ validation
  function cleanTz(v) {
    if (v === undefined || v === null || v === '') return 'UTC';
    if (!isValidTimeZone(v)) throw new UserError('Unknown time zone');
    return v;
  }
  function cleanStart(v, field = 'start') {
    const now = Date.now();
    const t = validate.clampInt(v, 0, Number.MAX_SAFE_INTEGER, { field });
    if (t < now - 3600_000) throw new UserError('That time is in the past');
    if (t > now + LIMITS.horizonDays * 86400_000) throw new UserError('That time is too far in the future');
    return Math.floor(t / 60_000) * 60_000;
  }
  const cleanTitle = (v) => validate.cleanString(v ?? 'Next session', { max: LIMITS.title, field: 'title', allowEmpty: true }) || 'Next session';
  const cleanNote = (v) => validate.cleanString(v ?? '', { max: LIMITS.note, multiline: true, allowEmpty: true, field: 'note' });
  const cleanDuration = (v) => validate.clampInt(v ?? 180, LIMITS.durationMin, LIMITS.durationMax, { field: 'duration' });
  const cleanRecur = (v) => {
    if (v === undefined || v === null) return 'none';
    if (!RECURS.includes(v)) throw new UserError('Invalid recurrence');
    return v;
  };
  const cleanVote = (v) => {
    if (!VOTES.includes(v)) throw new UserError('Vote yes, maybe or no');
    return v;
  };
  const cleanRemind = (v, prev = { d1: true, h1: true }) => ({
    d1: v?.d1 === undefined ? !!prev.d1 : validate.bool(v.d1),
    h1: v?.h1 === undefined ? !!prev.h1 : validate.bool(v.h1),
  });
  const needSeat = (player) => {
    if (isSpectator(player)) throw new UserError('Spectators can only watch', 403);
  };

  // ------------------------------------------------------------ announcements
  const roomName = (code) => rooms.getRoom(code)?.name ?? stmt.roomName.get(code)?.name ?? code;
  function announce(code, kind, s, extra = {}) {
    if (!s?.announce) return;
    const wh = services.webhooks;
    if (!wh?.wants?.(code, 'schedule')) return;
    wh.post(code, 'schedule', wh.embeds.scheduleEmbed({ kind, title: s.title, start: s.start, durationMin: s.durationMin, recur: s.recur, note: kind === 'reminder' ? '' : s.note, roomName: roomName(code), ...extra }));
  }

  // ------------------------------------------------------------ handlers
  rooms.on('schedule:get', { rate: 5, spectator: true }, ({ room, player }) => ({ schedule: viewFor(room.code, load(room.code), player) }));

  rooms.on('schedule:propose', { gm: true, rate: 2 }, ({ room, data }) => {
    const raw = data.options;
    if (!Array.isArray(raw) || !raw.length || raw.length > LIMITS.options) throw new UserError(`Propose 1 to ${LIMITS.options} dates`);
    const starts = [...new Set(raw.map((v) => cleanStart(v)))].sort((a, b) => a - b);
    const d = load(room.code);
    d.poll = {
      id: newId(),
      title: cleanTitle(data.title),
      durationMin: cleanDuration(data.durationMin),
      tz: cleanTz(data.tz),
      recur: cleanRecur(data.recur),
      note: cleanNote(data.note),
      remind: cleanRemind(data.remind),
      announce: validate.bool(data.announce ?? true),
      options: starts.map((start) => ({ id: newId(), start })),
      votes: {},
      createdAt: Date.now(),
    };
    save(room.code, d);
    broadcast(room.code, d);
    if (d.poll.announce && services.webhooks?.wants?.(room.code, 'schedule')) {
      services.webhooks.post(room.code, 'schedule', services.webhooks.embeds.pollEmbed({ title: d.poll.title, options: d.poll.options, roomName: room.name }));
    }
    services.chat?.system?.(room.code, `The GM proposed ${starts.length === 1 ? 'a date' : `${starts.length} dates`} for "${d.poll.title}". Vote in Players → Next session.`);
    return { schedule: viewFor(room.code, d, { role: 'gm' }) };
  });

  rooms.on('schedule:vote', { rate: 8 }, ({ room, player, data }) => {
    needSeat(player);
    const d = load(room.code);
    if (!d.poll) throw new UserError('There is no date poll right now', 404);
    const optionId = validate.cleanId(data.optionId, 'option');
    if (!d.poll.options.some((o) => o.id === optionId)) throw new UserError('That date is no longer proposed', 404);
    const mine = { ...(d.poll.votes[player.id] ?? {}) };
    if (data.vote === null) delete mine[optionId];
    else mine[optionId] = cleanVote(data.vote);
    d.poll.votes[player.id] = mine;
    save(room.code, d);
    broadcast(room.code, d);
    return {};
  });

  rooms.on('schedule:closePoll', { gm: true, rate: 4 }, ({ room }) => {
    const d = load(room.code);
    d.poll = null;
    save(room.code, d);
    broadcast(room.code, d);
    return {};
  });

  /** Make `s` the next session (replacing any), announce and confirm in chat. */
  function setSession(code, d, s, kind) {
    d.session = s;
    save(code, d);
    broadcast(code, d);
    announce(code, kind, s);
  }

  rooms.on('schedule:lock', { gm: true, rate: 2 }, ({ room, data }) => {
    const d = load(room.code);
    if (!d.poll) throw new UserError('There is no date poll right now', 404);
    const optionId = validate.cleanId(data.optionId, 'option');
    const opt = d.poll.options.find((o) => o.id === optionId);
    if (!opt) throw new UserError('That date is no longer proposed', 404);
    if (opt.start + d.poll.durationMin * 60_000 <= Date.now()) throw new UserError('That date has passed');
    const p = d.poll;
    const rsvp = {};
    for (const [pid, votes] of Object.entries(p.votes)) if (votes[opt.id]) rsvp[pid] = votes[opt.id];
    d.poll = null;
    const s = { id: newId(), title: p.title, start: opt.start, durationMin: p.durationMin, tz: p.tz, recur: p.recur, note: p.note, rsvp, remind: cleanRemind(data.remind, p.remind), announce: data.announce === undefined ? p.announce !== false : validate.bool(data.announce), sent: {} };
    setSession(room.code, d, s, 'scheduled');
    services.chat?.system?.(room.code, `Next session: "${s.title}" is locked in.`);
    return { schedule: viewFor(room.code, d, { role: 'gm' }) };
  });

  rooms.on('schedule:set', { gm: true, rate: 3 }, ({ room, data }) => {
    const d = load(room.code);
    const prev = d.session;
    const start = data.start === undefined && prev ? prev.start : cleanStart(data.start);
    const s = {
      id: prev?.id ?? newId(),
      title: data.title === undefined && prev ? prev.title : cleanTitle(data.title),
      start,
      durationMin: data.durationMin === undefined && prev ? prev.durationMin : cleanDuration(data.durationMin),
      tz: data.tz === undefined && prev ? prev.tz : cleanTz(data.tz),
      recur: data.recur === undefined && prev ? prev.recur : cleanRecur(data.recur),
      note: data.note === undefined && prev ? prev.note : cleanNote(data.note),
      remind: cleanRemind(data.remind, prev?.remind),
      announce: data.announce === undefined ? prev?.announce ?? true : validate.bool(data.announce),
      // A new time asks everyone again; reminders restart for it.
      rsvp: prev && prev.start === start ? prev.rsvp : {},
      sent: prev && prev.start === start ? prev.sent ?? {} : {},
    };
    const kind = !prev ? 'scheduled' : prev.start !== start ? 'changed' : null;
    if (kind) setSession(room.code, d, s, kind);
    else {
      d.session = s;
      save(room.code, d);
      broadcast(room.code, d);
    }
    if (kind) services.chat?.system?.(room.code, kind === 'changed' ? `The next session "${s.title}" has a new time.` : `Next session scheduled: "${s.title}".`);
    return { schedule: viewFor(room.code, d, { role: 'gm' }) };
  });

  rooms.on('schedule:cancel', { gm: true, rate: 3 }, ({ room, data }) => {
    const d = load(room.code);
    const s = d.session;
    if (!s) throw new UserError('No session is scheduled', 404);
    if (validate.bool(data.skip) && s.recur !== 'none') {
      // Skip one occurrence of a series.
      const skipped = { ...s };
      const { start } = rollForward({ ...s, start: s.start }, endOf(s));
      d.session = { ...s, start, rsvp: {}, sent: {} };
      save(room.code, d);
      broadcast(room.code, d);
      announce(room.code, 'skipped', skipped);
      services.chat?.system?.(room.code, `This week's session "${s.title}" is skipped.`);
    } else {
      d.session = null;
      save(room.code, d);
      broadcast(room.code, d);
      announce(room.code, 'cancelled', s);
      services.chat?.system?.(room.code, `The session "${s.title}" was cancelled.`);
    }
    return { schedule: viewFor(room.code, d, { role: 'gm' }) };
  });

  rooms.on('schedule:rsvp', { rate: 6 }, ({ room, player, data }) => {
    needSeat(player);
    const d = load(room.code);
    if (!d.session) throw new UserError('No session is scheduled', 404);
    if (data.vote === null) delete d.session.rsvp[player.id];
    else d.session.rsvp[player.id] = cleanVote(data.vote);
    save(room.code, d);
    broadcast(room.code, d);
    return {};
  });

  rooms.onSync(({ socket, room, player }) => socket.emit('schedule:state', viewFor(room.code, load(room.code), player)));

  // ------------------------------------------------------------ timer
  /** Reminders, roll-forward and expiry for one room. Returns the next wake time. */
  function wake(code, now = Date.now()) {
    const d = load(code);
    const s = d.session;
    if (!s) return save(code, d);
    if (now >= endOf(s)) {
      if (s.recur !== 'none') {
        const { start } = rollForward(s, now);
        d.session = { ...s, start, rsvp: {}, sent: {} };
      } else d.session = null;
      save(code, d);
      broadcast(code, d);
      return;
    }
    const { send, mark } = dueReminders(s, now);
    if (mark.length) {
      s.sent = { ...(s.sent ?? {}) };
      for (const k of mark) s.sent[k] = s.start;
      save(code, d);
      if (send) {
        const left = s.start - now;
        const inText = send === 'h1' && left < 50 * 60_000 ? `in ${Math.max(1, Math.round(left / 60_000))} min` : send === 'd1' && left < 20 * 3600_000 ? `in ${Math.round(left / 3600_000)} hours` : REMINDER_TEXT[send];
        try {
          services.chat?.system?.(code, `Reminder: "${s.title}" starts ${inText}.`);
        } catch (err) {
          log?.warn?.('[schedule] chat reminder failed', err);
        }
        announce(code, 'reminder', s, { inText });
      }
      return;
    }
    save(code, d); // recompute next_wake
  }

  function tick() {
    const now = Date.now();
    for (const { room_code: code } of stmt.due.all(now)) {
      try {
        wake(code, now);
      } catch (err) {
        log?.warn?.(`[schedule] wake failed for ${code}`, err);
        stmt.put.run(code, stmt.get.get(code)?.data ?? '{}', now + 3600_000, now); // don't spin on a broken row
      }
    }
  }
  const timer = setInterval(tick, TICK_MS);
  timer.unref?.();
  const first = setTimeout(tick, Math.min(TICK_MS, 1000)); // catch up on reminders missed while down
  first.unref?.();
  events.on('server:shutdown', () => {
    clearInterval(timer);
    clearTimeout(first);
  });

  // ------------------------------------------------------------ HTTP
  app.get('/api/rooms/:code/schedule.ics', rooms.httpAuth(), (req, res) => {
    const s = load(req.room.code).session;
    if (!s) throw new UserError('No session is scheduled', 404);
    const url = `${req.protocol}://${req.get('host')}/table.html?room=${encodeURIComponent(req.room.code)}`;
    const body = buildIcs(s, { roomName: req.room.name, url });
    const file = `${req.room.name.replace(/[^A-Za-z0-9 _-]/g, '').trim().replace(/\s+/g, '-').slice(0, 40) || 'session'}.ics`;
    res.set({ 'Content-Type': 'text/calendar; charset=utf-8', 'Content-Disposition': `attachment; filename="${file}"` });
    res.send(body);
  });

  const MAX_LOOKUP = 30;
  app.post('/api/schedule/next', httpRateLimit({ name: 'schedule-next', windowMs: 60_000, max: 30, key: 'ip' }), (req, res) => {
    const body = validate.asObject ? validate.asObject(req.body ?? {}) : req.body ?? {};
    const seats = Array.isArray(body.seats) ? body.seats.slice(0, MAX_LOOKUP) : [];
    const accountSeats = Array.isArray(body.accountSeats) ? body.accountSeats.slice(0, MAX_LOOKUP) : [];
    const account = accountSeats.length ? services.accounts?.fromRequest?.(req) : null;
    const out = {};
    const add = (code) => {
      if (out[code] !== undefined) return;
      const d = load(code);
      const s = d.session;
      out[code] = s
        ? { title: s.title, start: s.start, end: endOf(s), recur: s.recur }
        : d.poll
          ? { poll: true, title: d.poll.title }
          : null;
    };
    for (const seat of seats) {
      if (typeof seat?.code !== 'string' || typeof seat?.key !== 'string' || seat.key.length < 16 || seat.key.length > 128) continue;
      const code = seat.code.toUpperCase().slice(0, 12);
      if (stmt.seat.get(code, hashKey(seat.key))) add(code);
    }
    if (account) {
      for (const seat of accountSeats) {
        if (typeof seat?.code !== 'string' || typeof seat?.playerId !== 'string') continue;
        const code = seat.code.toUpperCase().slice(0, 12);
        if (services.accounts.ownerOfSeat?.(code, seat.playerId.slice(0, 64)) === account.id) add(code);
      }
    }
    res.json({ ok: true, next: out });
  });

  // ------------------------------------------------------------ backup
  services.backup?.register?.('schedule', {
    version: 1,
    order: 97,
    export({ code }) {
      const d = load(code);
      if (!d.poll && !d.session) return null;
      return structuredClone(d);
    },
    import(ctx, data, ids) {
      const out = { poll: null, session: null };
      const votesMap = (raw, fn) => {
        const res = {};
        if (!raw || typeof raw !== 'object') return res;
        for (const [pid, v] of Object.entries(raw).slice(0, 200)) {
          const np = ids.player(pid);
          if (np) res[np] = fn(v);
        }
        return res;
      };
      const vote = (v) => (VOTES.includes(v) ? v : null);
      const base = (src) => ({
        title: cleanTitle(String(src.title ?? '')),
        durationMin: validate.clampInt(src.durationMin ?? 180, LIMITS.durationMin, LIMITS.durationMax),
        tz: isValidTimeZone(src.tz) ? src.tz : 'UTC',
        recur: RECURS.includes(src.recur) ? src.recur : 'none',
        note: validate.cleanString(String(src.note ?? ''), { max: LIMITS.note, multiline: true, allowEmpty: true }),
        remind: { d1: src.remind?.d1 !== false, h1: src.remind?.h1 !== false },
        announce: src.announce !== false,
      });
      const s = data?.session;
      if (s && Number.isFinite(s.start)) {
        out.session = { id: newId(), ...base(s), start: Math.floor(Number(s.start)), rsvp: Object.fromEntries(Object.entries(votesMap(s.rsvp, vote)).filter(([, v]) => v)), sent: {} };
        // A past one-off session is not worth restoring; a series rolls forward.
        if (endOf(out.session) <= Date.now()) {
          if (out.session.recur === 'none') out.session = null;
          else out.session.start = rollForward(out.session, Date.now()).start;
        }
      }
      const p = data?.poll;
      if (p && Array.isArray(p.options)) {
        const optIds = new Map();
        const options = p.options
          .slice(0, LIMITS.options)
          .filter((o) => Number.isFinite(o?.start))
          .map((o) => {
            const id = newId();
            optIds.set(o.id, id);
            return { id, start: Math.floor(o.start) };
          });
        if (options.length) {
          const votes = votesMap(p.votes, (v) => {
            const m = {};
            for (const [oid, x] of Object.entries(v ?? {})) if (optIds.has(oid) && vote(x)) m[optIds.get(oid)] = x;
            return m;
          });
          out.poll = { id: newId(), ...base(p), options, votes, createdAt: Number(p.createdAt) || Date.now() };
        }
      }
      save(ctx.code, out);
    },
  });

  events.on('room:deleted', ({ roomCode }) => stmt.del.run(roomCode));

  services.schedule = {
    get: (code) => structuredClone(load(code)),
    viewFor: (code, player) => viewFor(code, load(code), player),
    /** Tests / tools: run the timer for one room now. */
    wake,
    tick,
  };
}
