// Session scheduling (F-047): pure time-zone, recurrence, reminder, countdown
// and calendar helpers shared by the server, the client and tests.
//
// Times are stored as UTC epoch milliseconds plus the IANA time zone of the
// GM who scheduled them (`tz`). The zone only matters for recurrence (a weekly
// 19:00 session stays at 19:00 local time across DST changes) and for the
// .ics file; every viewer sees times in their own browser's zone.

export const RECURS = ['none', 'weekly', 'fortnightly'];
export const RECUR_WEEKS = { none: 0, weekly: 1, fortnightly: 2 };
export const VOTES = ['yes', 'maybe', 'no'];
export const REMINDERS = { d1: 24 * 3600_000, h1: 3600_000 };
export const REMINDER_TEXT = { d1: 'in 24 hours', h1: 'in 1 hour' };
export const LIMITS = { title: 80, note: 500, options: 8, durationMin: 15, durationMax: 24 * 60, horizonDays: 730 };

const fmtCache = new Map();
function partsFormatter(tz) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
    fmtCache.set(tz, f);
  }
  return f;
}

/** Is `tz` an IANA zone this runtime knows? */
export function isValidTimeZone(tz) {
  if (typeof tz !== 'string' || !tz || tz.length > 64 || !/^[A-Za-z0-9_+\-/]+$/.test(tz)) return false;
  try {
    partsFormatter(tz);
    return true;
  } catch {
    return false;
  }
}

/** Wall-clock fields of `ms` in `tz`: { y, mo (1-12), d, h, mi, s }. */
export function zonedParts(ms, tz) {
  const p = {};
  for (const { type, value } of partsFormatter(tz).formatToParts(new Date(ms))) p[type] = Number(value);
  return { y: p.year, mo: p.month, d: p.day, h: p.hour === 24 ? 0 : p.hour, mi: p.minute, s: p.second };
}

/** Offset of `tz` from UTC at instant `ms`, in ms (Berlin in winter: +3600000). */
export function tzOffset(ms, tz) {
  const p = zonedParts(ms, tz);
  return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - Math.floor(ms / 1000) * 1000;
}

/**
 * The instant at which the wall clock in `tz` shows the given fields.
 * Times skipped by a DST jump resolve to the later offset (02:30 → 03:30);
 * repeated times resolve to the first occurrence.
 */
export function zonedToUtc({ y, mo, d, h = 0, mi = 0 }, tz) {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  // The offsets in play around this date (a DST change is at most one a day).
  const offsets = new Set([tzOffset(guess, tz), tzOffset(guess - 86400_000, tz), tzOffset(guess + 86400_000, tz)]);
  for (const o of [...offsets]) offsets.add(tzOffset(guess - o, tz));
  const hits = [...offsets]
    .map((o) => guess - o)
    .filter((t) => {
      const p = zonedParts(t, tz);
      return p.y === y && p.mo === mo && p.d === d && p.h === h && p.mi === mi;
    });
  if (hits.length) return Math.min(...hits); // repeated wall time: the first one
  return guess - Math.min(...offsets); // skipped wall time (spring forward): the later instant
}

/** `ms` moved by `weeks` weeks, keeping the wall-clock time in `tz`. */
export function addWeeks(ms, weeks, tz) {
  const p = zonedParts(ms, tz);
  const day = new Date(Date.UTC(p.y, p.mo - 1, p.d + 7 * weeks));
  return zonedToUtc({ y: day.getUTCFullYear(), mo: day.getUTCMonth() + 1, d: day.getUTCDate(), h: p.h, mi: p.mi }, tz);
}

export const endOf = (s) => s.start + s.durationMin * 60_000;

/**
 * Roll a recurring session forward until it has not ended by `now`.
 * Returns { start, skipped } (skipped = occurrences passed). Non-recurring: unchanged.
 */
export function rollForward(session, now) {
  const weeks = RECUR_WEEKS[session.recur] ?? 0;
  let start = session.start;
  let skipped = 0;
  if (!weeks) return { start, skipped };
  while (start + session.durationMin * 60_000 <= now && skipped < 1000) {
    start = addWeeks(start, weeks, session.tz);
    skipped++;
  }
  return { start, skipped };
}

/**
 * Which reminder to send now. `sent` = { d1: start, h1: start } (the occurrence
 * each reminder was last sent for). If the server was down through the 24 h
 * mark, only the most imminent reminder goes out; none once the session started.
 * Returns { send: 'd1'|'h1'|null, mark: [...keys to mark sent] }.
 */
export function dueReminders(session, now, enabled = session.remind ?? {}) {
  const mark = [];
  if (now >= session.start) return { send: null, mark };
  for (const [k, before] of Object.entries(REMINDERS)) {
    if (!enabled[k] || session.sent?.[k] === session.start) continue;
    if (now >= session.start - before) mark.push(k);
  }
  // The most imminent one (h1 before d1).
  const send = mark.includes('h1') ? 'h1' : mark.includes('d1') ? 'd1' : null;
  return { send, mark };
}

/** The next instant the server must look at this session (reminder, end), or null. */
export function nextWake(session, now) {
  if (!session) return null;
  const times = [endOf(session)];
  for (const [k, before] of Object.entries(REMINDERS)) {
    // A reminder that came due while nobody looked (restart) is due now, until the start.
    if (session.remind?.[k] && session.sent?.[k] !== session.start && now < session.start) times.push(Math.max(now, session.start - before));
  }
  return Math.min(...times);
}

/** "in 2 d 4 h", "in 35 min", "now", "started 10 min ago". */
export function countdown(start, now, end = null) {
  const diff = start - now;
  if (diff <= 0) {
    if (end && now < end) return 'in progress';
    return 'now';
  }
  const min = Math.ceil(diff / 60_000);
  if (min < 60) return `in ${min} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return `in ${h} h${min % 60 && h < 10 ? ` ${min % 60} min` : ''}`;
  const d = Math.floor(h / 24);
  return `in ${d} d${h % 24 ? ` ${h % 24} h` : ''}`;
}

// ------------------------------------------------------------------ calendars

const pad = (n, w = 2) => String(n).padStart(w, '0');
/** 20270105T180000Z */
export const icsUtc = (ms) => {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
};
/** 20270105T190000 (wall clock in tz) */
export const icsLocal = (ms, tz) => {
  const p = zonedParts(ms, tz);
  return `${p.y}${pad(p.mo)}${pad(p.d)}T${pad(p.h)}${pad(p.mi)}${pad(p.s)}`;
};
/** RFC 5545 TEXT escaping. */
export const icsText = (s) => String(s ?? '').replace(/[\\;,]/g, (c) => `\\${c}`).replace(/\r?\n/g, '\\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');

/** Fold a content line at 75 octets (UTF-8 safe). */
export function foldLine(line) {
  const enc = new TextEncoder();
  if (enc.encode(line).length <= 75) return line;
  const out = [];
  let cur = '';
  let curLen = 0;
  for (const ch of line) {
    const n = enc.encode(ch).length;
    const limit = out.length ? 74 : 75; // continuation lines start with a space
    if (curLen + n > limit) {
      out.push(cur);
      cur = '';
      curLen = 0;
    }
    cur += ch;
    curLen += n;
  }
  out.push(cur);
  return out.join('\r\n ');
}

export const rrule = (recur) => (recur === 'weekly' ? 'FREQ=WEEKLY' : recur === 'fortnightly' ? 'FREQ=WEEKLY;INTERVAL=2' : null);

/**
 * An .ics calendar with one event. Recurring sessions use DTSTART;TZID so the
 * series keeps its local time across DST; one-off sessions use UTC.
 */
export function buildIcs(session, { roomName = '', url = '', now = Date.now() } = {}) {
  const rule = rrule(session.recur);
  const tz = isValidTimeZone(session.tz) ? session.tz : 'UTC';
  const desc = [session.note, url ? `Table: ${url}` : ''].filter(Boolean).join('\n\n');
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Rollhaven//Session scheduling//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${session.id}@rollhaven`,
    `DTSTAMP:${icsUtc(now)}`,
    ...(rule && tz !== 'UTC'
      ? [`DTSTART;TZID=${tz}:${icsLocal(session.start, tz)}`, `DTEND;TZID=${tz}:${icsLocal(endOf(session), tz)}`]
      : [`DTSTART:${icsUtc(session.start)}`, `DTEND:${icsUtc(endOf(session))}`]),
    ...(rule ? [`RRULE:${rule}`] : []),
    `SUMMARY:${icsText(`${session.title}${roomName ? ` (${roomName})` : ''}`)}`,
    ...(desc ? [`DESCRIPTION:${icsText(desc)}`] : []),
    ...(url ? [`URL:${url.replace(/[\r\n]/g, '')}`] : []),
    'BEGIN:VALARM',
    'ACTION:DISPLAY',
    `DESCRIPTION:${icsText(session.title)}`,
    'TRIGGER:-PT1H',
    'END:VALARM',
    'END:VEVENT',
    'END:VCALENDAR',
  ];
  return `${lines.map(foldLine).join('\r\n')}\r\n`;
}

/** Google Calendar "add event" link (no OAuth). */
export function googleCalendarUrl(session, { roomName = '', url = '' } = {}) {
  const q = new URLSearchParams({
    action: 'TEMPLATE',
    text: `${session.title}${roomName ? ` (${roomName})` : ''}`,
    dates: `${icsUtc(session.start)}/${icsUtc(endOf(session))}`,
    details: [session.note, url].filter(Boolean).join('\n\n'),
  });
  const rule = rrule(session.recur);
  if (rule) q.set('recur', `RRULE:${rule}`);
  if (isValidTimeZone(session.tz)) q.set('ctz', session.tz);
  return `https://calendar.google.com/calendar/render?${q}`;
}

/** Outlook.com "add event" link (no OAuth; no recurrence parameter exists). */
export function outlookCalendarUrl(session, { roomName = '', url = '' } = {}) {
  const q = new URLSearchParams({
    path: '/calendar/action/compose',
    rru: 'addevent',
    subject: `${session.title}${roomName ? ` (${roomName})` : ''}`,
    startdt: new Date(session.start).toISOString(),
    enddt: new Date(endOf(session)).toISOString(),
    body: [session.note, url].filter(Boolean).join('\n\n'),
  });
  return `https://outlook.live.com/calendar/0/deeplink/compose?${q}`;
}

/** Tally of votes: { yes, maybe, no } from { playerId: vote }. */
export function tally(votes) {
  const t = { yes: 0, maybe: 0, no: 0 };
  for (const v of Object.values(votes ?? {})) if (t[v] !== undefined) t[v]++;
  return t;
}
