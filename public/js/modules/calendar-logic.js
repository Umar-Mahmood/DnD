// In-world calendar, time & moons (F-072): pure logic shared by the server
// module, the client and node:test (no DOM, no Node APIs).
//
// Time model: the current moment is an integer `now` = minutes since the start
// of day 0, where day 0 is the first day of the first month of year 1. Years
// before 1 (and negative minutes) are allowed. Everything else (year, month,
// day, weekday, season, sunrise, moon phase, event occurrences) is derived.
//
// A calendar definition (validated by cleanCalendar):
//   { name, hoursPerDay, months: [{ name, days }], weekdays: [name],
//     weekdayOffset,                       weekday index of day 0
//     leap: { every, except, unless, offset, month, days } | null
//            year y is a leap year when (y - offset) % every == 0, unless
//            (y - offset) % except == 0 and not (y - offset) % unless == 0;
//            a leap year adds `days` to month index `month` (0-based)
//     eras: [{ name, abbr, start }]         year y shows as (y - start + 1) of the
//            latest era with start <= y; before the first era: (first.start - y) preEra
//     preEra: abbreviation for years before the first era ('' = plain negative years)
//     yearNames: [{ year, name }]           named years (absolute year)
//     yearCycle: { names: [..], start }     cyclic year names (year `start` = names[0])
//     seasons: [{ name, month, day, sunrise, sunset }]  start dates; sunrise / sunset
//            (hours) are the values ON the start day, interpolated to the next season
//     moons: [{ name, cycle, offset, color }]  cycle in days; offset = day of a new moon }

export const LIMITS = Object.freeze({
  name: 40, months: 24, monthDays: 400, weekdays: 14, eras: 10, yearNames: 100, yearCycle: 60,
  seasons: 8, moons: 3, events: 300, log: 500, title: 80, notes: 1000, year: 100000, indoor: 200,
  advanceMinutes: 1440 * 400, eventSpan: 60, every: 1000,
});

export const PHASES = ['New moon', 'Waxing crescent', 'First quarter', 'Waxing gibbous', 'Full moon', 'Waning gibbous', 'Last quarter', 'Waning crescent'];
export const RECURS = ['none', 'yearly', 'monthly', 'weekly', 'interval'];
export const RECUR_LABELS = { none: 'Once', yearly: 'Every year', monthly: 'Every month', weekly: 'Every week', interval: 'Every N days' };
export const DAYLIGHT = ['off', 'tint', 'lighting'];
export const DAYLIGHT_LABELS = { off: 'Off', tint: 'Tint the map', lighting: 'Tint + scene darkness (vision)' };
export const TWILIGHT_H = 0.75;

/** Quick advances. `rest` marks the ones that may also rest the party's sheets. */
export const ADVANCES = Object.freeze({
  '10m': { label: '+10 min', minutes: 10 },
  '1h': { label: '+1 hour', minutes: 60 },
  short: { label: 'Short rest', minutes: 60, rest: 'short', title: 'Short rest (+1 hour)' },
  long: { label: 'Long rest', minutes: 480, rest: 'long', title: 'Long rest (+8 hours)' },
  day: { label: '+1 day', days: 1 },
  travel: { label: 'Travel day', days: 1, title: 'A day of travel (+1 day)' },
  dawn: { label: 'Next dawn', dawn: true, title: 'Advance to the next sunrise' },
});

/** Colour grades of the daylight tint (one blended fill each). */
export const SKY_STYLES = Object.freeze({
  night: { color: '#1f2f58', blend: 'multiply' },
  dawn: { color: '#ffb48a', blend: 'soft-light' },
  dusk: { color: '#b0577a', blend: 'multiply' },
});

// ------------------------------------------------------------------ arithmetic
const floorDiv = (a, b) => Math.floor(a / b);
export const mod = (a, b) => ((a % b) + b) % b;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export const dayMinutes = (cal) => cal.hoursPerDay * 60;
const baseYearLength = (cal) => cal.months.reduce((n, m) => n + m.days, 0);

export function isLeap(cal, year) {
  const l = cal.leap;
  if (!l || !l.days) return false;
  const y = year - (l.offset || 0);
  if (mod(y, l.every) !== 0) return false;
  if (l.except && mod(y, l.except) === 0) return !!(l.unless && mod(y, l.unless) === 0);
  return true;
}

/** Leap years in (-inf, n], up to a constant: differences are exact. */
function leapsUpTo(cal, n) {
  const l = cal.leap;
  if (!l || !l.days) return 0;
  const y = n - (l.offset || 0);
  let c = floorDiv(y, l.every);
  if (l.except) c -= floorDiv(y, l.except);
  if (l.except && l.unless) c += floorDiv(y, l.unless);
  return c;
}

export const yearLength = (cal, year) => baseYearLength(cal) + (isLeap(cal, year) ? cal.leap.days : 0);

export function monthLength(cal, year, month) {
  const m = cal.months[month];
  if (!m) return 0;
  return m.days + (cal.leap && cal.leap.month === month && isLeap(cal, year) ? cal.leap.days : 0);
}

/** Day index of the first day of `year`. */
export function yearStart(cal, year) {
  return (year - 1) * baseYearLength(cal) + (cal.leap?.days ?? 0) * (leapsUpTo(cal, year - 1) - leapsUpTo(cal, 0));
}

export function yearOfDay(cal, day) {
  const avg = baseYearLength(cal) + (cal.leap?.days ? cal.leap.days / cal.leap.every : 0);
  let y = Math.floor(day / avg) + 1;
  while (yearStart(cal, y) > day) y--;
  while (yearStart(cal, y + 1) <= day) y++;
  return y;
}

/** { year, month (0-based), day (1-based) } -> day index. Out-of-range months/days are clamped. */
export function dayIndex(cal, year, month, day) {
  const m = clamp(Math.trunc(month), 0, cal.months.length - 1);
  let d = yearStart(cal, year);
  for (let i = 0; i < m; i++) d += monthLength(cal, year, i);
  return d + clamp(Math.trunc(day), 1, Math.max(1, monthLength(cal, year, m))) - 1;
}

/** Full breakdown of a moment (minutes). */
export function dateOf(cal, t) {
  const dm = dayMinutes(cal);
  const day = floorDiv(t, dm);
  const minuteOfDay = t - day * dm;
  const year = yearOfDay(cal, day);
  let rest = day - yearStart(cal, year);
  const dayOfYear = rest; // 0-based
  let month = 0;
  while (month < cal.months.length - 1 && rest >= monthLength(cal, year, month)) {
    rest -= monthLength(cal, year, month);
    month++;
  }
  return {
    t, day, year, month, date: rest + 1, dayOfYear, minuteOfDay,
    hour: Math.floor(minuteOfDay / 60), minute: minuteOfDay % 60,
    weekday: cal.weekdays.length ? mod(day + (cal.weekdayOffset || 0), cal.weekdays.length) : 0,
    leap: isLeap(cal, year),
  };
}

/** { year, month, day, hour, minute } -> minutes. */
export function toMinutes(cal, { year, month = 0, day = 1, hour = 0, minute = 0 }) {
  const minOfDay = clamp(Math.trunc(hour) * 60 + Math.trunc(minute), 0, dayMinutes(cal) - 1);
  return dayIndex(cal, year, month, day) * dayMinutes(cal) + minOfDay;
}

// ------------------------------------------------------------------ names
export function eraOf(cal, year) {
  const eras = cal.eras ?? [];
  if (!eras.length) return { year, abbr: '', name: '' };
  let era = null;
  for (const e of eras) if (e.start <= year && (!era || e.start >= era.start)) era = e;
  if (era) return { year: year - era.start + 1, abbr: era.abbr, name: era.name };
  const first = eras.reduce((a, b) => (b.start < a.start ? b : a));
  if (cal.preEra) return { year: first.start - year, abbr: cal.preEra, name: `Before ${first.name}` };
  return { year, abbr: '', name: '' };
}

export function yearName(cal, year) {
  const named = (cal.yearNames ?? []).find((y) => y.year === year);
  if (named) return named.name;
  const cyc = cal.yearCycle;
  if (cyc?.names?.length) return cyc.names[mod(year - (cyc.start || 0), cyc.names.length)];
  return '';
}

export function formatYear(cal, year) {
  const e = eraOf(cal, year);
  return e.abbr ? `${e.year} ${e.abbr}` : String(e.year);
}

const pad2 = (n) => String(n).padStart(2, '0');
export const formatTime = (d) => `${pad2(d.hour)}:${pad2(d.minute)}`;

/** "Ashday, 4 Thawmoot 1024 AS" (+ ", 06:00" with time). */
export function formatDate(cal, t, { time = false, weekday = true, year = true } = {}) {
  const d = dateOf(cal, t);
  const wd = weekday && cal.weekdays.length ? `${cal.weekdays[d.weekday]}, ` : '';
  const y = year ? ` ${formatYear(cal, d.year)}` : '';
  return `${wd}${d.date} ${cal.months[d.month].name}${y}${time ? `, ${formatTime(d)}` : ''}`;
}

/** Human duration: "8 hours", "1 day 2 hours", "10 minutes". */
export function formatDuration(cal, minutes) {
  const neg = minutes < 0;
  let m = Math.abs(minutes);
  const dm = dayMinutes(cal);
  const parts = [];
  const days = Math.floor(m / dm);
  m -= days * dm;
  const hours = Math.floor(m / 60);
  m -= hours * 60;
  if (days) parts.push(`${days} day${days === 1 ? '' : 's'}`);
  if (hours) parts.push(`${hours} hour${hours === 1 ? '' : 's'}`);
  if (m) parts.push(`${m} minute${m === 1 ? '' : 's'}`);
  return `${neg ? '-' : ''}${parts.join(' ') || '0 minutes'}`;
}

// ------------------------------------------------------------------ moons
/** Phase of a moon at minute t: { fraction 0..1 (0 new, .5 full), index 0..7, name, illumination 0..1 }. */
export function moonPhase(cal, moon, t) {
  const dayF = t / dayMinutes(cal);
  const fraction = mod((dayF - moon.offset) / moon.cycle, 1);
  const index = mod(Math.round(fraction * 8), 8);
  return { fraction, index, name: PHASES[index], illumination: (1 - Math.cos(2 * Math.PI * fraction)) / 2 };
}
export const moonPhases = (cal, t) => (cal.moons ?? []).map((m) => ({ moon: m.name, color: m.color, ...moonPhase(cal, m, t) }));

/**
 * Per day of a month, the moons that turn new or full during that day:
 * [[{ k (moon index), kind: 'new' | 'full' }]] (for the month grid).
 */
export function moonDays(cal, year, month) {
  const dm = dayMinutes(cal);
  const start = dayIndex(cal, year, month, 1);
  const n = monthLength(cal, year, month);
  const out = [];
  for (let i = 0; i < n; i++) {
    const marks = [];
    (cal.moons ?? []).forEach((m, k) => {
      const f0 = moonPhase(cal, m, (start + i) * dm).fraction;
      const f1 = moonPhase(cal, m, (start + i + 1) * dm).fraction;
      if (f1 < f0) marks.push({ k, kind: 'new' }); // wrapped past 0 during the day
      else if (f0 < 0.5 && f1 >= 0.5) marks.push({ k, kind: 'full' });
    });
    out.push(marks);
  }
  return out;
}

// ------------------------------------------------------------------ seasons & sun
function seasonStarts(cal, year) {
  return (cal.seasons ?? [])
    .map((s) => ({ s, day: dayIndex(cal, year, s.month, Math.min(s.day, monthLength(cal, year, s.month))) }))
    .sort((a, b) => a.day - b.day);
}

/** { season, next, progress, sunrise, sunset } at minute t (hours as floats). */
export function sunAt(cal, t) {
  const h = cal.hoursPerDay;
  const d = dateOf(cal, t);
  const list = seasonStarts(cal, d.year);
  if (!list.length) return { season: null, sunrise: h / 4, sunset: (h * 3) / 4 };
  let cur = null;
  let next = null;
  for (let i = 0; i < list.length; i++) {
    if (list[i].day <= d.day) {
      cur = list[i];
      next = list[i + 1] ?? null;
    }
  }
  if (!cur) {
    // Before the first season start of this year: the last season of last year.
    const prev = seasonStarts(cal, d.year - 1);
    cur = prev[prev.length - 1];
    next = list[0];
  } else if (!next) {
    next = seasonStarts(cal, d.year + 1)[0];
  }
  const span = Math.max(1, next.day - cur.day);
  const p = clamp((d.day - cur.day) / span, 0, 1);
  const lerp = (a, b) => a + (b - a) * p;
  return { season: cur.s.name, next: next.s.name, progress: p, sunrise: lerp(cur.s.sunrise, next.s.sunrise), sunset: lerp(cur.s.sunset, next.s.sunset) };
}

/** Is it night (before sunrise or after sunset)? Used for the scene-darkness switch. */
export function isNight(cal, t) {
  const sun = sunAt(cal, t);
  const hour = dateOf(cal, t).minuteOfDay / 60;
  return hour < sun.sunrise || hour >= sun.sunset;
}

/**
 * Daylight tint at minute t: { phase: 'night'|'dawn'|'day'|'dusk', layers: [{ tint, strength }] }.
 * Twilight blends over TWILIGHT_H hours on each side of sunrise and sunset.
 */
export function skyAt(cal, t) {
  const sun = sunAt(cal, t);
  const hour = dateOf(cal, t).minuteOfDay / 60;
  const tw = TWILIGHT_H;
  const NIGHT = 0.5;
  const twilight = (centre, tint, nightBefore) => {
    const p = clamp((hour - (centre - tw)) / (2 * tw), 0, 1); // 0..1 across the twilight
    const night = nightBefore ? NIGHT * (1 - p) : NIGHT * p;
    const glow = 0.35 * Math.sin(Math.PI * p);
    return [night > 0.01 && { tint: 'night', strength: round3(night) }, glow > 0.01 && { tint, strength: round3(glow) }].filter(Boolean);
  };
  if (hour >= sun.sunrise - tw && hour < sun.sunrise + tw) return { phase: 'dawn', layers: twilight(sun.sunrise, 'dawn', true), sun };
  if (hour >= sun.sunset - tw && hour < sun.sunset + tw) return { phase: 'dusk', layers: twilight(sun.sunset, 'dusk', false), sun };
  if (hour >= sun.sunrise + tw && hour < sun.sunset - tw) return { phase: 'day', layers: [], sun };
  return { phase: 'night', layers: [{ tint: 'night', strength: NIGHT }], sun };
}
const round3 = (v) => Math.round(v * 1000) / 1000;
const round6 = (v) => Math.round(v * 1e6) / 1e6; // moon cycles: a rounded cycle drifts over millennia of days

/** Minutes from t to the next sunrise (strictly later). */
export function minutesToDawn(cal, t) {
  const dm = dayMinutes(cal);
  const day = floorDiv(t, dm);
  for (let i = 0; i < 3; i++) {
    const at = (day + i) * dm + Math.round(sunAt(cal, (day + i) * dm).sunrise * 60);
    if (at > t) return at - t;
  }
  return dm;
}

// ------------------------------------------------------------------ events
/** Day index of the event's first occurrence. */
export const eventStart = (cal, ev) => dayIndex(cal, ev.year, ev.month, ev.day);

/**
 * Start days of the occurrences of `ev` whose span (duration days) overlaps
 * [from, to] (day indexes, inclusive). Recurring events never occur before
 * their start date. At most `max` results.
 */
export function occurrences(cal, ev, from, to, max = 400) {
  const out = [];
  const dur = Math.max(1, ev.duration || 1);
  const first = eventStart(cal, ev);
  const lo = from - dur + 1; // earliest start that still overlaps
  if (to < first) return out;
  const push = (s) => {
    if (s >= lo && s <= to && s >= first) out.push(s);
  };
  const every = Math.max(1, ev.every || 1);
  switch (ev.recur) {
    case 'interval':
    case 'weekly': {
      const step = ev.recur === 'weekly' ? every * Math.max(1, cal.weekdays.length) : every;
      let k = Math.max(0, Math.ceil((lo - first) / step));
      for (let s = first + k * step; s <= to && out.length < max; k++, s = first + k * step) push(s);
      return out;
    }
    case 'monthly': {
      const per = cal.months.length;
      const startAbs = ev.year * per + ev.month;
      const loYear = yearOfDay(cal, Math.max(lo, first));
      let k = Math.max(0, Math.floor((loYear * per - startAbs) / every) - 1);
      for (let guard = 0; guard < 5000 && out.length < max; guard++, k++) {
        const abs = startAbs + k * every;
        const y = floorDiv(abs, per);
        const m = mod(abs, per);
        const s = dayIndex(cal, y, m, Math.min(ev.day, monthLength(cal, y, m))); // day 31 -> last day
        if (s > to) break;
        push(s);
      }
      return out;
    }
    case 'yearly': {
      const loYear = yearOfDay(cal, Math.max(lo, first));
      let k = Math.max(0, Math.floor((loYear - ev.year) / every) - 1);
      for (let guard = 0; guard < 5000 && out.length < max; guard++, k++) {
        const y = ev.year + k * every;
        if (yearStart(cal, y) > to) break;
        if (ev.day > monthLength(cal, y, ev.month)) continue; // e.g. a leap day in a common year
        push(dayIndex(cal, y, ev.month, ev.day));
      }
      return out;
    }
    default:
      push(first);
      return out;
  }
}

/** Events happening on day `day` (any day of their span): [{ ev, start }]. */
export function eventsOn(cal, events, day) {
  const out = [];
  for (const ev of events) for (const s of occurrences(cal, ev, day, day, 2)) out.push({ ev, start: s });
  return out;
}

/** The next `limit` occurrences starting after `day` (exclusive) within `horizon` days, sorted. */
export function upcoming(cal, events, day, { horizon = 400, limit = 8, perEvent = limit } = {}) {
  const out = [];
  for (const ev of events) {
    let n = 0;
    for (const s of occurrences(cal, ev, day + 1, day + horizon, limit)) if (s > day && n++ < perEvent) out.push({ ev, start: s });
  }
  return out.sort((a, b) => a.start - b.start || a.ev.title.localeCompare(b.ev.title)).slice(0, limit);
}

/** Starts in (fromDay, toDay]: what a time advance passed over (capped). */
export function passed(cal, events, fromDay, toDay, cap = 20) {
  if (toDay <= fromDay) return [];
  const out = [];
  for (const ev of events) for (const s of occurrences(cal, ev, fromDay + 1, toDay, cap)) if (s > fromDay) out.push({ ev, start: s });
  return out.sort((a, b) => a.start - b.start).slice(0, cap);
}

/** Campaign timeline: log entries + one-off events up to `now`, newest first. */
export function timeline(cal, { log = [], events = [] }, now) {
  const dm = dayMinutes(cal);
  const items = log.map((l) => ({ kind: l.kind || 'note', at: l.at, title: l.title, real: l.real ?? null, entryId: l.entryId ?? null, id: l.id, vis: l.vis }));
  for (const ev of events) {
    if (ev.recur !== 'none') continue;
    const at = eventStart(cal, ev) * dm + (ev.time ?? 0);
    if (at <= now) items.push({ kind: 'event', at, title: ev.title, real: null, entryId: ev.entryId ?? null, id: ev.id, vis: ev.vis });
  }
  return items.sort((a, b) => b.at - a.at || (b.real ?? 0) - (a.real ?? 0));
}

// ------------------------------------------------------------------ validation
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const str = (v, max, fallback = '') => {
  if (typeof v !== 'string' && typeof v !== 'number') return fallback;
  // eslint-disable-next-line no-control-regex
  const s = String(v).replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g, '').replace(/\s+/g, ' ').trim();
  return s.slice(0, max).trim() || fallback;
};
const int = (v, lo, hi, fallback) => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? clamp(Math.trunc(n), lo, hi) : fallback;
};
const num = (v, lo, hi, fallback) => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? clamp(n, lo, hi) : fallback;
};
const color = (v, fallback) => (typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v) ? v.toLowerCase() : fallback);
const MOON_COLORS = ['#e8e4d8', '#d98c6a', '#9fc3e6'];

/**
 * Validate a calendar definition (client input or an archive). Structural
 * problems call `fail(message)` (which should throw); numbers are clamped and
 * over-long lists cut.
 */
export function cleanCalendar(input, { fail = (m) => { throw new Error(m); } } = {}) {
  if (!isObj(input)) fail('Calendar must be an object');
  const months = Array.isArray(input.months) ? input.months.slice(0, LIMITS.months) : [];
  if (!months.length) fail('A calendar needs at least one month');
  const cal = {
    name: str(input.name, LIMITS.name, 'Calendar'),
    hoursPerDay: int(input.hoursPerDay, 4, 48, 24),
    months: months.map((m, i) => ({ name: str(m?.name, LIMITS.name, `Month ${i + 1}`), days: int(m?.days, 1, LIMITS.monthDays, 30) })),
    weekdays: (Array.isArray(input.weekdays) ? input.weekdays.slice(0, LIMITS.weekdays) : []).map((w, i) => str(w, LIMITS.name, `Day ${i + 1}`)),
    weekdayOffset: 0,
    leap: null,
    eras: [],
    preEra: str(input.preEra, 12, ''),
    yearNames: [],
    yearCycle: null,
    seasons: [],
    moons: [],
  };
  if (!cal.weekdays.length) cal.weekdays = ['Day'];
  cal.weekdayOffset = int(input.weekdayOffset, 0, cal.weekdays.length - 1, 0);
  if (isObj(input.leap) && int(input.leap.days, 0, 31, 0) > 0) {
    const every = int(input.leap.every, 1, 1000, 4);
    const except = int(input.leap.except, 0, 100000, 0);
    cal.leap = {
      every,
      except: except && except % every === 0 ? except : 0,
      unless: 0,
      offset: int(input.leap.offset, -10000, 10000, 0),
      month: int(input.leap.month, 0, cal.months.length - 1, 0),
      days: int(input.leap.days, 1, 31, 1),
    };
    const unless = int(input.leap.unless, 0, 1000000, 0);
    if (cal.leap.except && unless && unless % cal.leap.except === 0) cal.leap.unless = unless;
  }
  const seenEra = new Set();
  for (const e of Array.isArray(input.eras) ? input.eras.slice(0, LIMITS.eras) : []) {
    const start = int(e?.start, -LIMITS.year, LIMITS.year, null);
    if (start === null || seenEra.has(start)) continue;
    seenEra.add(start);
    cal.eras.push({ name: str(e?.name, LIMITS.name, 'Era'), abbr: str(e?.abbr, 12, ''), start });
  }
  cal.eras.sort((a, b) => a.start - b.start);
  for (const y of Array.isArray(input.yearNames) ? input.yearNames.slice(0, LIMITS.yearNames) : []) {
    const year = int(y?.year, -LIMITS.year, LIMITS.year, null);
    const name = str(y?.name, 60, '');
    if (year !== null && name && !cal.yearNames.some((n) => n.year === year)) cal.yearNames.push({ year, name });
  }
  if (isObj(input.yearCycle) && Array.isArray(input.yearCycle.names)) {
    const names = input.yearCycle.names.slice(0, LIMITS.yearCycle).map((n) => str(n, 60, '')).filter(Boolean);
    if (names.length) cal.yearCycle = { names, start: int(input.yearCycle.start, -LIMITS.year, LIMITS.year, 1) };
  }
  const h = cal.hoursPerDay;
  for (const s of Array.isArray(input.seasons) ? input.seasons.slice(0, LIMITS.seasons) : []) {
    const month = int(s?.month, 0, cal.months.length - 1, 0);
    const sunrise = num(s?.sunrise, 0, h, h / 4);
    cal.seasons.push({
      name: str(s?.name, LIMITS.name, 'Season'),
      month,
      day: int(s?.day, 1, cal.months[month].days, 1),
      sunrise: round3(sunrise),
      sunset: round3(Math.max(sunrise, num(s?.sunset, 0, h, (h * 3) / 4))),
    });
  }
  (Array.isArray(input.moons) ? input.moons.slice(0, LIMITS.moons) : []).forEach((m, i) => {
    const cycle = num(m?.cycle, 1, 10000, 28);
    cal.moons.push({ name: str(m?.name, LIMITS.name, `Moon ${i + 1}`), cycle: round6(cycle), offset: round6(num(m?.offset, -1e7, 1e7, 0)), color: color(m?.color, MOON_COLORS[i]) });
  });
  return cal;
}

/** Validate an event. `fail` throws; the calendar bounds month/day. */
export function cleanEvent(cal, input, { fail = (m) => { throw new Error(m); } } = {}) {
  if (!isObj(input)) fail('Event must be an object');
  const title = str(input.title, LIMITS.title, '');
  if (!title) fail('Give the event a title');
  const year = int(input.year, -LIMITS.year, LIMITS.year, null);
  if (year === null) fail('Pick a year');
  const month = int(input.month, 0, cal.months.length - 1, 0);
  const maxDay = cal.months[month].days + (cal.leap && cal.leap.month === month ? cal.leap.days : 0);
  const recur = RECURS.includes(input.recur) ? input.recur : 'none';
  let time = null;
  if (input.time !== null && input.time !== undefined && input.time !== '') time = int(input.time, 0, dayMinutes(cal) - 1, null);
  const notes = typeof input.notes === 'string' ? input.notes.replace(/\r\n?/g, '\n').replace(/[^\S\n]+/g, ' ').slice(0, LIMITS.notes).trim() : '';
  return {
    title,
    notes,
    year,
    month,
    day: int(input.day, 1, maxDay, 1),
    time,
    duration: int(input.duration, 1, LIMITS.eventSpan, 1),
    recur,
    every: recur === 'none' ? 1 : int(input.every, 1, LIMITS.every, 1),
    vis: input.vis === 'all' ? 'all' : 'gm',
    color: color(input.color, '#c9a227'),
  };
}

/** Re-express a moment of `from` in calendar `to`, keeping year / month / day / time (clamped). */
export function convertMoment(from, to, t) {
  const d = dateOf(from, t);
  const month = Math.min(d.month, to.months.length - 1);
  return toMinutes(to, { year: d.year, month, day: Math.min(d.date, monthLength(to, d.year, month)), hour: Math.min(d.hour, to.hoursPerDay - 1), minute: d.minute });
}

// ------------------------------------------------------------------ presets (original content)
const GREG_MONTHS = [['January', 31], ['February', 28], ['March', 31], ['April', 30], ['May', 31], ['June', 30], ['July', 31], ['August', 31], ['September', 30], ['October', 31], ['November', 30], ['December', 31]];

const gregorian = {
  name: 'Common Reckoning',
  hoursPerDay: 24,
  months: GREG_MONTHS.map(([name, days]) => ({ name, days })),
  weekdays: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
  weekdayOffset: 1, // 1 January of year 1 (proleptic Gregorian) was a Monday
  leap: { every: 4, except: 100, unless: 400, offset: 0, month: 1, days: 1 },
  eras: [{ name: 'Common Era', abbr: 'CE', start: 1 }],
  preEra: 'BCE',
  seasons: [
    { name: 'Spring', month: 2, day: 20, sunrise: 6, sunset: 18.2 },
    { name: 'Summer', month: 5, day: 21, sunrise: 4.5, sunset: 19.75 },
    { name: 'Autumn', month: 8, day: 22, sunrise: 6, sunset: 18 },
    { name: 'Winter', month: 11, day: 21, sunrise: 7.6, sunset: 16.4 },
  ],
  moons: [{ name: 'Moon', cycle: 29.530589, offset: 0, color: '#e8e4d8' }], // offset set below
};

const emberfall = {
  name: 'Emberfall Calendar',
  hoursPerDay: 24,
  months: [
    { name: 'Thawmoot', days: 30 }, { name: 'Seedtide', days: 30 }, { name: 'Bloomrise', days: 30 },
    { name: 'Greenhold', days: 30 }, { name: 'Highsun', days: 30 }, { name: 'Goldreap', days: 30 },
    { name: 'Lanternwake', days: 5 },
    { name: 'Emberwane', days: 30 }, { name: 'Rustleaf', days: 30 }, { name: 'Mistfall', days: 30 },
    { name: 'Frostmere', days: 30 }, { name: 'Deepdark', days: 30 }, { name: 'Hearthsong', days: 30 },
  ],
  weekdays: ['Kindleday', 'Ashday', 'Tideday', 'Loamday', 'Galeday', 'Restday'],
  weekdayOffset: 0,
  leap: { every: 4, except: 0, unless: 0, offset: 0, month: 6, days: 1 }, // an extra lantern night
  eras: [{ name: 'After the Sundering', abbr: 'AS', start: 1 }],
  preEra: 'BS',
  yearCycle: { names: ['Year of the Kettle', 'Year of the Lantern', 'Year of the Stag', 'Year of the Loom', 'Year of the Raven', 'Year of the Anvil', 'Year of the Bramble', 'Year of the Bell'], start: 1 },
  seasons: [
    { name: 'Thaw', month: 0, day: 1, sunrise: 6.5, sunset: 17.5 },
    { name: 'Bloom', month: 2, day: 15, sunrise: 5, sunset: 19 },
    { name: 'Harvest', month: 5, day: 1, sunrise: 5.5, sunset: 18.5 },
    { name: 'Wane', month: 8, day: 15, sunrise: 7, sunset: 17 },
    { name: 'Deepwinter', month: 11, day: 1, sunrise: 8, sunset: 15.5 },
  ],
  moons: [
    { name: 'Selvane', cycle: 28, offset: 3, color: '#e8e4d8' },
    { name: 'Korrin', cycle: 47, offset: 20, color: '#d98c6a' },
  ],
};

const tidewright = {
  name: 'Tidewright Almanac',
  hoursPerDay: 24,
  months: [
    { name: 'Saltrise', days: 28 }, { name: 'Gullwing', days: 28 }, { name: 'Kelpmoon', days: 28 },
    { name: 'Brightwater', days: 28 }, { name: 'Longtide', days: 28 }, { name: 'Sunhull', days: 28 },
    { name: 'Coralmonth', days: 28 }, { name: 'Driftwood', days: 28 }, { name: 'Squallmark', days: 28 },
    { name: 'Greyswell', days: 28 }, { name: 'Wrackfall', days: 28 }, { name: 'Icebreak', days: 28 },
    { name: 'Lanterndeep', days: 28 }, { name: 'Drownday', days: 1 },
  ],
  weekdays: ['Anchorday', 'Ropeday', 'Sailday', 'Netday', 'Tarday', 'Hullday', 'Calmday'],
  weekdayOffset: 3,
  leap: { every: 5, except: 0, unless: 0, offset: 0, month: 13, days: 1 }, // the Second Drowning
  eras: [{ name: 'Age of Sails', abbr: 'AoS', start: 1 }, { name: 'Age of Salt', abbr: 'SA', start: 812 }],
  preEra: 'before Sails',
  seasons: [
    { name: 'Calm', month: 2, day: 1, sunrise: 5.75, sunset: 18.5 },
    { name: 'Highsea', month: 5, day: 14, sunrise: 4.75, sunset: 20 },
    { name: 'Squall', month: 8, day: 1, sunrise: 6.25, sunset: 17.75 },
    { name: 'Ice', month: 11, day: 1, sunrise: 8.25, sunset: 15.75 },
  ],
  moons: [
    { name: 'Pearl', cycle: 14, offset: 2, color: '#e8e4d8' },
    { name: 'Gull', cycle: 35, offset: 11, color: '#9fc3e6' },
    { name: 'Wreck', cycle: 93, offset: 40, color: '#d98c6a' },
  ],
};

// The real Moon: new moon on 6 January 2000 around 18:14 UTC.
gregorian.moons[0].offset = round6(mod(dayIndex(gregorian, 2000, 0, 6) + 0.76, gregorian.moons[0].cycle));

export const PRESETS = Object.freeze({
  gregorian: { label: 'Common Reckoning (Gregorian-style)', year: 1492, calendar: gregorian },
  emberfall: { label: 'Emberfall Calendar (13 months, 6-day week, 2 moons)', year: 1024, calendar: emberfall },
  tidewright: { label: 'Tidewright Almanac (coastal, 3 moons, two eras)', year: 1031, calendar: tidewright },
});

/** A validated copy of a preset's calendar. */
export const presetCalendar = (id) => cleanCalendar(structuredClone(PRESETS[id].calendar));

// ------------------------------------------------------------------ views
/** What a viewer receives: GMs everything; others public events / log only (entry links filtered by caller). */
export function viewFor(state, { gm }) {
  if (!state?.enabled || !state.cal) return { enabled: false, gm: !!gm, ...(gm ? { settings: state?.settings ?? null, cal: state?.cal ?? null, now: state?.now ?? 0 } : {}) };
  const events = gm ? state.events : state.events.filter((e) => e.vis === 'all');
  const log = gm ? state.log : state.log.filter((l) => l.vis === 'all');
  return {
    enabled: true,
    gm: !!gm,
    cal: state.cal,
    now: state.now,
    events: structuredClone(events),
    log: structuredClone(log),
    settings: gm
      ? structuredClone(state.settings)
      : { daylight: state.settings.daylight, indoor: [...state.settings.indoor] },
  };
}
