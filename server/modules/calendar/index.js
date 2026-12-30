// In-world calendar, time & moons (F-072). Not to be confused with `schedule`
// (F-047), which plans real-world play sessions: this module tracks the date
// and time INSIDE the game world.
//
// State (rooms ns "calendar"):
//   { enabled, cal, now, events: [event], log: [logEntry], settings, lastNight }
//   cal / event shapes and all date maths: public/js/modules/calendar-logic.js.
//   now       minutes since day 0 (first day of year 1)
//   event     { id, title, notes, year, month, day, time, duration, recur, every, vis: 'gm'|'all', color, entryId }
//   logEntry  { id, kind: 'session'|'note', title, at (in-world minutes), real (ms), vis, entryId }
//   settings  { daylight: 'off'|'tint'|'lighting', indoor: [mapId], announce, restSheets, newDayWebhook }
//
// Who sees what: GMs everything. Players and spectators only events / log
// entries with vis 'all', and a journal link only when they may read that entry
// (services.journal.canView). GM-only events never leave the server for them.
//
// Socket events (client -> server; all GM-only except calendar:get):
//   calendar:get        {}                                     member + spectator -> { calendar }
//   calendar:setup      { preset, year? }                      apply a preset and turn the calendar on
//   calendar:define     { calendar }                           replace the definition (date kept, clamped)
//   calendar:set        { year, month, day, hour?, minute? }   set the current moment
//   calendar:advance    { by?: ADVANCES key, minutes?, applyRest? } -> { now, rested }
//   calendar:event:save { id?, ...event }                      -> { event }
//   calendar:event:remove { id }
//   calendar:log:add    { title, vis?, entryId?, recap? }      recap: also create a journal recap entry
//   calendar:log:update { id, title?, vis?, entryId? }
//   calendar:log:remove { id }
//   calendar:settings   { enabled?, daylight?, announce?, restSheets?, newDayWebhook?, indoor?: { mapId, on } }
// Server -> client:
//   calendar:state  { calendar }   per-viewer view (on sync and on every change)
//   calendar:notice { text }       GMs: a GM-only event was reached by an advance
//
// services.calendar: view(code, player), now(code), format(code, t?), advance(code, minutes, { label }).
// Long / short rests call `sheets:partyRest` (Sheets v3) when it exists and the
// GM ticked "also rest the party's sheets"; otherwise they are only announced.
// "Tint + scene darkness" flips `lighting:settings { light }` on outdoor scenes
// with vision when the sun rises or sets (only on the transition, so a GM's
// manual change in between is kept).

import crypto from 'node:crypto';
import {
  ADVANCES, DAYLIGHT, LIMITS, PRESETS,
  cleanCalendar, cleanEvent, convertMoment, dateOf, dayMinutes, formatDate, formatDuration,
  isNight, minutesToDawn, moonPhases, passed, presetCalendar, toMinutes, viewFor,
} from '../../../public/js/modules/calendar-logic.js';

export const order = 187; // after journal, sheets, lighting, webhooks (185), schedule (186); all looked up lazily

const NS = 'calendar';
const newId = () => crypto.randomBytes(6).toString('base64url');
const DEFAULT_SETTINGS = () => ({ daylight: 'off', indoor: [], announce: true, restSheets: true, newDayWebhook: false });

export function register({ rooms, services, events, validate, UserError, log }) {
  const fail = (m) => {
    throw new UserError(m);
  };

  function load(code) {
    const s = rooms.getState(code, NS, null);
    if (!s || typeof s !== 'object') return { enabled: false, cal: null, now: 0, events: [], log: [], settings: DEFAULT_SETTINGS(), lastNight: null };
    s.events ??= [];
    s.log ??= [];
    s.settings = { ...DEFAULT_SETTINGS(), ...(s.settings ?? {}) };
    return s;
  }
  const save = (code, s) => rooms.setState(code, NS, s);

  const entryExists = (code, id) => !!(id && services.journal?.get?.(code, id));
  /** Per-viewer view, journal links filtered by the journal's own access rule. */
  function viewOf(code, s, player) {
    const gm = rooms.isGM(player);
    const v = viewFor(s, { gm });
    const keep = (id) => (id && (gm ? entryExists(code, id) : !!services.journal?.canView?.(code, id, player)) ? id : null);
    for (const e of v.events ?? []) e.entryId = keep(e.entryId);
    for (const l of v.log ?? []) l.entryId = keep(l.entryId);
    return v;
  }
  function broadcast(code, s = load(code)) {
    const room = rooms.getRoom(code);
    if (!room) return;
    for (const p of room.players.values()) rooms.emitToPlayer(code, p.id, 'calendar:state', { calendar: viewOf(code, s, p) });
  }

  function requireOn(s) {
    if (!s.enabled || !s.cal) throw new UserError('Set up the calendar first');
    return s;
  }
  const say = (code, text) => services.chat?.system?.(code, text);
  const anyGM = (room) => [...room.players.values()].find((p) => rooms.isGM(p)) ?? null;

  /** Journal link chosen by the GM: must exist (GMs see every entry they may link). */
  function cleanEntry(code, v) {
    if (v === null || v === undefined || v === '') return null;
    const id = validate.cleanId(v, 'journal entry');
    if (!entryExists(code, id)) throw new UserError('That journal entry no longer exists', 404);
    return id;
  }

  /** Re-validate events against a (new) calendar; drop the ones that no longer fit. */
  function recleanEvents(cal, events) {
    const out = [];
    for (const e of events) {
      try {
        out.push({ ...cleanEvent(cal, e, { fail }), id: e.id, entryId: e.entryId ?? null });
      } catch {
        /* dropped */
      }
    }
    return out;
  }

  // ------------------------------------------------------------ daylight → scene lighting
  async function syncDaylight(room, gm, s, { force = false } = {}) {
    if (s.settings.daylight !== 'lighting' || !s.enabled || !s.cal) return;
    const night = isNight(s.cal, s.now);
    if (!force && night === s.lastNight) return;
    s.lastNight = night;
    if (!gm || !services.lighting?.enabled || !rooms.hasHandler('lighting:settings')) return; // degrade: tint only
    const maps = services.maps?.state?.(room.code)?.maps ?? [];
    for (const m of maps) {
      if (s.settings.indoor.includes(m.id) || !services.lighting.enabled(room.code, m.id)) continue;
      try {
        await rooms.invoke('lighting:settings', room, gm, { mapId: m.id, light: night ? 'dark' : 'bright' });
      } catch (err) {
        log?.warn?.('[calendar] could not switch scene light', err?.message);
      }
    }
  }

  // ------------------------------------------------------------ advancing time
  async function advance(room, gm, minutes, { label = '', rest = null, applyRest = false } = {}) {
    const code = room.code;
    const s = requireOn(load(code));
    const before = s.now;
    const lim = LIMITS.year * 400 * dayMinutes(s.cal);
    s.now = Math.max(-lim, Math.min(lim, before + Math.trunc(minutes)));
    const delta = s.now - before;
    const cal = s.cal;
    const dm = dayMinutes(cal);
    const dayBefore = Math.floor(before / dm);
    const dayAfter = Math.floor(s.now / dm);
    save(code, s);

    let rested = null;
    if (rest && applyRest && s.settings.restSheets && gm && rooms.hasHandler('sheets:partyRest')) {
      try {
        rested = (await rooms.invoke('sheets:partyRest', room, gm, { kind: rest }))?.count ?? 0;
      } catch (err) {
        log?.warn?.('[calendar] party rest failed', err?.message);
      }
    }

    if (s.settings.announce && (Math.abs(delta) >= 60 || rest)) {
      const what = label ? `${label}, ${formatDuration(cal, delta)}` : formatDuration(cal, delta);
      say(code, `${delta < 0 ? 'Time turns back' : 'Time passes'} (${what}). It is now ${formatDate(cal, s.now, { time: true })}.`);
    }
    // Events the advance reached (start days after the old day, up to the new one).
    const reached = passed(cal, s.events, dayBefore, dayAfter, 20);
    const pub = reached.filter((r) => r.ev.vis === 'all');
    const secret = reached.filter((r) => r.ev.vis !== 'all');
    if (pub.length) say(code, pub.map((r) => `${r.ev.title}: ${formatDate(cal, r.start * dm)}`).join('\n'));
    if (secret.length) rooms.emitToGM(code, 'calendar:notice', { text: secret.map((r) => `${r.ev.title} (GM only): ${formatDate(cal, r.start * dm)}`).join('\n') });

    if (dayAfter > dayBefore && s.settings.newDayWebhook) postNewDay(code, s, pub);
    await syncDaylight(room, gm, s);
    save(code, s);
    broadcast(code, s);
    return { now: s.now, rested };
  }

  function postNewDay(code, s, pub) {
    const wh = services.webhooks;
    if (!wh?.wants?.(code, 'calendar')) return;
    const md = wh.embeds?.md ?? ((v) => String(v));
    const moons = moonPhases(s.cal, s.now).map((m) => `${md(m.moon)}: ${m.name}`).join(' · ');
    const lines = [moons, ...pub.map((r) => `**${md(r.ev.title)}**`)].filter(Boolean);
    wh.post(code, 'calendar', {
      title: `A new day: ${formatDate(s.cal, s.now)}`.slice(0, 250),
      description: lines.join('\n') || undefined,
      footer: { text: rooms.getRoom(code)?.name ?? '' },
    });
  }

  // ------------------------------------------------------------ handlers
  rooms.on('calendar:get', { rate: 5, spectator: true }, ({ room, player }) => ({ calendar: viewOf(room.code, load(room.code), player) }));

  rooms.on('calendar:setup', { gm: true, rate: 2 }, async ({ room, player, data }) => {
    if (!Object.hasOwn(PRESETS, data.preset)) throw new UserError('Unknown calendar preset');
    const s = load(room.code);
    const cal = presetCalendar(data.preset);
    const year = data.year === undefined || data.year === null || data.year === '' ? PRESETS[data.preset].year : validate.clampInt(data.year, -LIMITS.year, LIMITS.year, { field: 'year' });
    s.cal = cal;
    s.now = toMinutes(cal, { year, month: 0, day: 1, hour: 8 });
    s.enabled = true;
    s.events = recleanEvents(cal, s.events);
    s.lastNight = null;
    await syncDaylight(room, player, s);
    save(room.code, s);
    broadcast(room.code, s);
    return { calendar: viewOf(room.code, s, player) };
  });

  rooms.on('calendar:define', { gm: true, rate: 3 }, async ({ room, player, data }) => {
    const s = load(room.code);
    const cal = cleanCalendar(validate.asObject(data.calendar), { fail });
    s.now = s.cal ? convertMoment(s.cal, cal, s.now) : toMinutes(cal, { year: 1, hour: 8 });
    s.cal = cal;
    s.enabled = true;
    s.events = recleanEvents(cal, s.events);
    s.lastNight = null;
    await syncDaylight(room, player, s);
    save(room.code, s);
    broadcast(room.code, s);
    return { calendar: viewOf(room.code, s, player) };
  });

  rooms.on('calendar:set', { gm: true, rate: 5 }, async ({ room, player, data }) => {
    const s = requireOn(load(room.code));
    const cal = s.cal;
    const year = validate.clampInt(data.year, -LIMITS.year, LIMITS.year, { field: 'year' });
    const month = validate.clampInt(data.month ?? 0, 0, cal.months.length - 1, { field: 'month' });
    const day = validate.clampInt(data.day ?? 1, 1, LIMITS.monthDays, { field: 'day' });
    const hour = validate.clampInt(data.hour ?? 0, 0, cal.hoursPerDay - 1, { field: 'hour' });
    const minute = validate.clampInt(data.minute ?? 0, 0, 59, { field: 'minute' });
    s.now = toMinutes(cal, { year, month, day, hour, minute });
    if (s.settings.announce) say(room.code, `The date is now ${formatDate(cal, s.now, { time: true })}.`);
    await syncDaylight(room, player, s);
    save(room.code, s);
    broadcast(room.code, s);
    return { now: s.now };
  });

  rooms.on('calendar:advance', { gm: true, rate: 6 }, async ({ room, player, data }) => {
    const s = requireOn(load(room.code));
    if (data.by !== undefined) {
      const a = ADVANCES[data.by];
      if (!a || !Object.hasOwn(ADVANCES, data.by)) throw new UserError('Unknown time step');
      const minutes = a.dawn ? minutesToDawn(s.cal, s.now) : a.days ? a.days * dayMinutes(s.cal) : a.minutes;
      return advance(room, player, minutes, { label: a.title ? a.label : '', rest: a.rest ?? null, applyRest: validate.bool(data.applyRest) });
    }
    const minutes = validate.clampInt(data.minutes, -LIMITS.advanceMinutes, LIMITS.advanceMinutes, { field: 'minutes' });
    if (!minutes) throw new UserError('Advance by at least one minute');
    return advance(room, player, minutes);
  });

  rooms.on('calendar:event:save', { gm: true, rate: 8 }, ({ room, data }) => {
    const s = requireOn(load(room.code));
    const clean = cleanEvent(s.cal, data, { fail });
    const entryId = cleanEntry(room.code, data.entryId);
    let ev;
    if (data.id !== undefined && data.id !== null) {
      const id = validate.cleanId(data.id, 'event');
      const i = s.events.findIndex((e) => e.id === id);
      if (i < 0) throw new UserError('Event not found', 404);
      ev = s.events[i] = { ...clean, id, entryId };
    } else {
      if (s.events.length >= LIMITS.events) throw new UserError(`At most ${LIMITS.events} events`);
      ev = { ...clean, id: newId(), entryId };
      s.events.push(ev);
    }
    save(room.code, s);
    broadcast(room.code, s);
    return { event: ev };
  });

  rooms.on('calendar:event:remove', { gm: true, rate: 8 }, ({ room, data }) => {
    const s = load(room.code);
    const id = validate.cleanId(data.id, 'event');
    const before = s.events.length;
    s.events = s.events.filter((e) => e.id !== id);
    if (s.events.length === before) throw new UserError('Event not found', 404);
    save(room.code, s);
    broadcast(room.code, s);
    return {};
  });

  rooms.on('calendar:log:add', { gm: true, rate: 4 }, async ({ room, player, data }) => {
    const s = requireOn(load(room.code));
    if (s.log.length >= LIMITS.log) throw new UserError(`At most ${LIMITS.log} timeline entries; remove old ones first`);
    const kind = data.kind === 'note' ? 'note' : 'session';
    const title = validate.cleanString(data.title ?? '', { max: LIMITS.title, allowEmpty: true, field: 'title' });
    let entryId = cleanEntry(room.code, data.entryId);
    if (validate.bool(data.recap) && !entryId) {
      if (!rooms.hasHandler('journal:recap')) throw new UserError('The journal is not available');
      const res = await rooms.invoke('journal:recap', room, player, { date: new Date().toISOString().slice(0, 10) });
      entryId = res?.entry?.id ?? null;
    }
    const fresh = load(room.code); // the await above may have let another change in
    const n = fresh.log.filter((l) => l.kind === 'session').length + 1;
    const entry = {
      id: newId(),
      kind,
      title: title || (kind === 'session' ? `Session ${n}` : 'Note'),
      at: fresh.now,
      real: Date.now(),
      vis: data.vis === 'gm' ? 'gm' : 'all',
      entryId,
    };
    fresh.log.push(entry);
    save(room.code, fresh);
    broadcast(room.code, fresh);
    return { entry };
  });

  rooms.on('calendar:log:update', { gm: true, rate: 8 }, ({ room, data }) => {
    const s = load(room.code);
    const id = validate.cleanId(data.id, 'timeline entry');
    const l = s.log.find((x) => x.id === id);
    if (!l) throw new UserError('Timeline entry not found', 404);
    if (data.title !== undefined) l.title = validate.cleanString(data.title, { max: LIMITS.title, field: 'title' });
    if (data.vis !== undefined) l.vis = data.vis === 'gm' ? 'gm' : 'all';
    if (data.entryId !== undefined) l.entryId = cleanEntry(room.code, data.entryId);
    save(room.code, s);
    broadcast(room.code, s);
    return { entry: l };
  });

  rooms.on('calendar:log:remove', { gm: true, rate: 8 }, ({ room, data }) => {
    const s = load(room.code);
    const id = validate.cleanId(data.id, 'timeline entry');
    s.log = s.log.filter((l) => l.id !== id);
    save(room.code, s);
    broadcast(room.code, s);
    return {};
  });

  rooms.on('calendar:settings', { gm: true, rate: 6 }, async ({ room, player, data }) => {
    const s = load(room.code);
    const st = s.settings;
    if (data.enabled !== undefined) {
      const on = validate.bool(data.enabled);
      if (on && !s.cal) throw new UserError('Pick a calendar first');
      s.enabled = on;
    }
    if (data.daylight !== undefined) {
      if (!DAYLIGHT.includes(data.daylight)) throw new UserError('Unknown daylight mode');
      if (data.daylight === 'lighting' && st.daylight !== 'lighting') s.lastNight = null; // apply now
      st.daylight = data.daylight;
    }
    for (const k of ['announce', 'restSheets', 'newDayWebhook']) if (data[k] !== undefined) st[k] = validate.bool(data[k]);
    if (data.indoor !== undefined) {
      const o = validate.asObject(data.indoor);
      const mapId = validate.cleanId(o.mapId, 'scene');
      st.indoor = st.indoor.filter((id) => id !== mapId);
      if (validate.bool(o.on)) {
        if (st.indoor.length >= LIMITS.indoor) throw new UserError('Too many indoor scenes');
        st.indoor.push(mapId);
      }
    }
    await syncDaylight(room, player, s);
    save(room.code, s);
    broadcast(room.code, s);
    return { settings: structuredClone(st) };
  });

  rooms.onSync(({ socket, room, player }) => {
    socket.emit('calendar:state', { calendar: viewOf(room.code, load(room.code), player) });
  });

  // ------------------------------------------------------------ services & housekeeping
  services.calendar = {
    view: (code, player) => viewOf(code, load(code), player),
    now: (code) => {
      const s = load(code);
      return s.enabled && s.cal ? s.now : null;
    },
    date: (code) => {
      const s = load(code);
      return s.enabled && s.cal ? dateOf(s.cal, s.now) : null;
    },
    format: (code, t, opts = { time: true }) => {
      const s = load(code);
      return s.enabled && s.cal ? formatDate(s.cal, t ?? s.now, opts) : null;
    },
    /** Trusted (F-073 travel): move time on, with announcements and daylight. */
    async advance(code, minutes, { label = '' } = {}) {
      const room = rooms.getRoom(code);
      if (!room) throw new UserError('Unknown room', 404);
      return advance(room, anyGM(room), minutes, { label });
    },
  };

  // A scene that is deleted stops being "indoors".
  events.on('map:removed', ({ roomCode, mapId }) => {
    const s = rooms.getState(roomCode, NS, null);
    if (!s?.settings?.indoor?.includes(mapId)) return;
    s.settings.indoor = s.settings.indoor.filter((id) => id !== mapId);
    save(roomCode, s);
  });

  // Backup (F-036): everything; journal links and indoor scenes remapped.
  services.backup?.register?.(NS, {
    version: 1,
    order: 82, // after journal (80) and maps (10)
    export({ code, rooms: r }) {
      const s = r.getState(code, NS, null);
      if (!s?.cal) return null;
      return { enabled: !!s.enabled, cal: s.cal, now: s.now, events: s.events ?? [], log: s.log ?? [], settings: { ...DEFAULT_SETTINGS(), ...(s.settings ?? {}) } };
    },
    import({ code, rooms: r, warn }, data, ids) {
      let cal;
      try {
        cal = cleanCalendar(data?.cal, { fail });
      } catch (err) {
        warn(`calendar skipped (${err.message})`);
        return;
      }
      const lim = LIMITS.year * 400 * dayMinutes(cal);
      const now = Number.isSafeInteger(data.now) ? Math.max(-lim, Math.min(lim, data.now)) : toMinutes(cal, { year: 1 });
      const events = [];
      for (const e of Array.isArray(data.events) ? data.events.slice(0, LIMITS.events) : []) {
        try {
          events.push({ ...cleanEvent(cal, e, { fail }), id: newId(), entryId: ids.get('entry', e?.entryId) ?? null });
        } catch (err) {
          warn(`skipped a calendar event (${err.message})`);
        }
      }
      const logOut = [];
      for (const l of Array.isArray(data.log) ? data.log.slice(0, LIMITS.log) : []) {
        if (!Number.isSafeInteger(l?.at)) continue;
        let title;
        try {
          title = validate.cleanString(l.title, { max: LIMITS.title, field: 'title' });
        } catch {
          continue;
        }
        logOut.push({
          id: newId(),
          kind: l.kind === 'note' ? 'note' : 'session',
          title,
          at: Math.max(-lim, Math.min(lim, l.at)),
          real: Number.isSafeInteger(l.real) && l.real > 0 ? l.real : null,
          vis: l.vis === 'gm' ? 'gm' : 'all',
          entryId: ids.get('entry', l.entryId) ?? null,
        });
      }
      const src = data.settings && typeof data.settings === 'object' ? data.settings : {};
      const settings = {
        daylight: DAYLIGHT.includes(src.daylight) ? src.daylight : 'off',
        indoor: (Array.isArray(src.indoor) ? src.indoor.slice(0, LIMITS.indoor) : []).map((id) => ids.get('map', id)).filter(Boolean),
        announce: src.announce !== false,
        restSheets: src.restSheets !== false,
        newDayWebhook: src.newDayWebhook === true,
      };
      r.setState(code, NS, { enabled: data.enabled !== false, cal, now, events, log: logOut, settings, lastNight: null });
    },
  });
}
