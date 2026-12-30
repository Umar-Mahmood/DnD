// F-072 In-world calendar: date maths across months / leap years / eras,
// moon phases, seasons and daylight, recurring events, time advance (rests,
// announcements, scene darkness), visibility for players and spectators,
// journal links, validation and the backup round trip.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import { writeZip, readZip } from '../server/modules/backup/zip.js';
import {
  PRESETS, LIMITS, cleanCalendar, cleanEvent, convertMoment, dateOf, dayIndex, eraOf, formatDate, formatDuration, formatYear,
  isLeap, isNight, minutesToDawn, moonPhase, monthLength, occurrences, passed, presetCalendar, skyAt, sunAt, timeline,
  toMinutes, upcoming, viewFor, moonDays, yearLength, yearName, yearOfDay, yearStart,
} from '../public/js/modules/calendar-logic.js';

const quiet = { log() {}, info() {}, warn() {}, error() {} };
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
let srv;
let dataDir;
const clients = [];

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-calendar-'));
  srv = await startServer({ port: 0, host: '127.0.0.1', dataDir, log: quiet });
});
after(async () => {
  for (const c of clients) c.disconnect();
  await srv.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function client() {
  const socket = connect(srv.url, { transports: ['websocket'], forceNew: true, reconnection: false });
  clients.push(socket);
  socket.seen = [];
  socket.onAny((event, data) => socket.seen.push({ event, data }));
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', reject);
  });
}
const request = (socket, event, data = {}) => socket.timeout(3000).emitWithAck(event, data);
async function ok(socket, event, data) {
  const res = await request(socket, event, data);
  assert.equal(res.ok, true, `${event}: ${res.error}`);
  return res;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lastOf = (socket, event) => [...socket.seen].reverse().find((e) => e.event === event)?.data;
const all = (socket, event) => socket.seen.filter((e) => e.event === event).map((e) => e.data);

async function uploadScene(code, key, name, activate = 'true') {
  const form = new FormData();
  form.append('name', name);
  form.append('activate', activate);
  form.append('file', new Blob([PNG], { type: 'image/png' }), 'map.png');
  const res = await fetch(`${srv.url}/api/rooms/${code}/maps`, { method: 'POST', headers: { 'X-Player-Key': key }, body: form });
  assert.equal(res.status, 201);
  return (await res.json()).map;
}

async function table(name = 'Ages') {
  const res = await fetch(`${srv.url}/api/rooms`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ roomName: name, playerName: 'DM' }) });
  const { room, key: gmKey } = await res.json();
  const gm = await client();
  await ok(gm, 'room:join', { code: room.code, name: 'DM', key: gmKey });
  await ok(gm, 'room:sync');
  const p1 = await client();
  const j1 = await ok(p1, 'room:join', { code: room.code, name: 'Alice' });
  await ok(p1, 'room:sync');
  await sleep(20);
  return { code: room.code, gm, gmKey, p1, p1Id: j1.me.id };
}

// ------------------------------------------------------------------- pure: date maths
const G = presetCalendar('gregorian');
const E = presetCalendar('emberfall');
const T = presetCalendar('tidewright');

test('Gregorian preset matches real dates and weekdays (1600–2400, leap rules)', () => {
  const ref = Date.UTC(2000, 0, 1) / 864e5;
  const d2000 = dayIndex(G, 2000, 0, 1);
  for (let i = 0; i < 3000; i++) {
    const ms = Date.UTC(1600, 0, 1) + Math.floor(((i * 7919) % (800 * 365)) * 864e5);
    const d = new Date(ms);
    const idx = dayIndex(G, d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    assert.equal(idx - d2000, Math.round(ms / 864e5 - ref));
    const back = dateOf(G, idx * 1440 + 75);
    assert.deepEqual([back.year, back.month, back.date, back.weekday, back.hour, back.minute], [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCDay(), 1, 15]);
  }
  assert.equal(isLeap(G, 2000), true);
  assert.equal(isLeap(G, 1900), false);
  assert.equal(isLeap(G, 2024), true);
  assert.equal(monthLength(G, 2024, 1), 29);
  assert.equal(monthLength(G, 2023, 1), 28);
  assert.equal(yearLength(G, 2100), 365);
  assert.equal(formatDate(G, toMinutes(G, { year: 2026, month: 11, day: 30, hour: 9, minute: 5 }), { time: true }), 'Wednesday, 30 December 2026 CE, 09:05');
});

test('years before the first era, negative days and round trips', () => {
  assert.equal(formatYear(G, 0), '1 BCE');
  assert.equal(formatYear(G, -43), '44 BCE');
  assert.equal(yearStart(G, 1), 0);
  for (const y of [-2000, -1, 0, 1, 2, 399, 400, 401, 12345]) {
    assert.equal(yearOfDay(G, yearStart(G, y)), y);
    assert.equal(yearOfDay(G, yearStart(G, y) - 1), y - 1);
  }
  const t = toMinutes(G, { year: -500, month: 6, day: 14, hour: 23, minute: 59 });
  assert.ok(t < 0);
  const d = dateOf(G, t);
  assert.deepEqual([d.year, d.month, d.date, d.hour, d.minute], [-500, 6, 14, 23, 59]);
});

test('fantasy presets: 13 months with a festival week, leap day every 4/5 years, two eras, year names', () => {
  assert.equal(E.months.length, 13);
  assert.equal(yearLength(E, 1023), 365);
  assert.equal(yearLength(E, 1024), 366);
  assert.equal(monthLength(E, 1024, 6), 6, 'leap night joins Lanternwake');
  // Crossing month boundaries, including the short festival month.
  const t = toMinutes(E, { year: 1023, month: 5, day: 30, hour: 12 });
  const next = dateOf(E, t + 1440);
  assert.equal(E.months[next.month].name, 'Lanternwake');
  const after = dateOf(E, t + 6 * 1440);
  assert.equal(E.months[after.month].name, 'Emberwane');
  assert.equal(after.date, 1);
  assert.equal(dateOf(E, toMinutes(E, { year: 1024, month: 12, day: 30 }) + 1440).year, 1025, 'year rolls over');
  assert.equal(formatYear(E, 1024), '1024 AS');
  assert.equal(formatYear(E, -9), '10 BS');
  assert.equal(yearName(E, 1), 'Year of the Kettle');
  assert.equal(yearName(E, 9), 'Year of the Kettle');
  // Tidewright: two eras.
  assert.deepEqual(eraOf(T, 811), { year: 811, abbr: 'AoS', name: 'Age of Sails' });
  assert.deepEqual(eraOf(T, 812), { year: 1, abbr: 'SA', name: 'Age of Salt' });
  assert.equal(formatYear(T, 1031), '220 SA');
  assert.equal(yearLength(T, 1030), 13 * 28 + 1 + 1, '1030 is a leap year (every 5)');
  assert.equal(yearLength(T, 1031), 13 * 28 + 1);
  // Weekdays keep going across years.
  const a = dateOf(T, toMinutes(T, { year: 1030, month: 13, day: 2 }));
  const b = dateOf(T, toMinutes(T, { year: 1031, month: 0, day: 1 }));
  assert.equal(b.day - a.day, 1);
  assert.equal((a.weekday + 1) % 7, b.weekday);
  // Presets are original (no copyrighted settings).
  for (const p of Object.values(PRESETS)) assert.doesNotMatch(JSON.stringify(p), /Harptos|Golarion|Faer[uû]n|Absalom|Hammer|Mirtul|Eleint/i);
});

test('moon phases: real moon, multiple moons, cycles and offsets', () => {
  // Full moon around 13 January 2025 22:27 UTC; new moon 29 January 2025 12:36 UTC.
  const full = moonPhase(G, G.moons[0], toMinutes(G, { year: 2025, month: 0, day: 13, hour: 22, minute: 27 }));
  assert.equal(full.name, 'Full moon');
  assert.ok(full.illumination > 0.98);
  const neu = moonPhase(G, G.moons[0], toMinutes(G, { year: 2025, month: 0, day: 29, hour: 12, minute: 36 }));
  assert.equal(neu.name, 'New moon');
  assert.ok(neu.illumination < 0.02);
  const m = { name: 'Test', cycle: 8, offset: 2 };
  assert.equal(moonPhase(G, m, 2 * 1440).index, 0);
  assert.equal(moonPhase(G, m, 4 * 1440).index, 2, 'first quarter a quarter cycle later');
  assert.equal(moonPhase(G, m, 6 * 1440).index, 4);
  assert.equal(moonPhase(G, m, -2 * 1440).index, 4, 'negative time wraps');
  assert.equal(moonPhase(G, m, 10 * 1440).index, 0);
  assert.equal(T.moons.length, 3);
  // Month grid marks, once per cycle. The preset uses the mean lunar month, so it can be up to a day
  // off the true astronomical moment (full 13 January 2025 22:27 UTC, new 29 January 12:36 UTC).
  const marks = moonDays(G, 2025, 0);
  const days = (kind) => marks.map((ms, i) => (ms.some((x) => x.kind === kind) ? i + 1 : null)).filter(Boolean);
  assert.equal(days('full').length, 1);
  assert.ok([13, 14].includes(days('full')[0]), String(days('full')));
  assert.equal(days('new').length, 1);
  assert.ok([28, 29, 30].includes(days('new')[0]), String(days('new')));
  const c = cleanCalendar({ months: [{ name: 'A', days: 10 }], moons: [{ cycle: 5 }, { cycle: 6 }, { cycle: 7 }, { cycle: 8 }] });
  assert.equal(c.moons.length, LIMITS.moons);
});

test('seasons, sunrise / sunset, daylight tint and next dawn', () => {
  const summer = sunAt(G, toMinutes(G, { year: 2026, month: 5, day: 21, hour: 12 }));
  assert.equal(summer.season, 'Summer');
  assert.equal(summer.sunrise, 4.5);
  const jan = sunAt(G, toMinutes(G, { year: 2026, month: 0, day: 10, hour: 12 }));
  assert.equal(jan.season, 'Winter', 'early January is still last year\'s winter');
  assert.ok(jan.sunrise > 7 && jan.sunrise < 7.6);
  const spring = sunAt(G, toMinutes(G, { year: 2026, month: 3, day: 20, hour: 12 }));
  assert.ok(spring.sunrise < 6 && spring.sunrise > 4.5, 'interpolated towards summer');
  const day = toMinutes(G, { year: 2026, month: 5, day: 21 });
  assert.equal(skyAt(G, day + 12 * 60).phase, 'day');
  assert.deepEqual(skyAt(G, day + 12 * 60).layers, []);
  assert.equal(skyAt(G, day + 60).phase, 'night');
  assert.equal(skyAt(G, day + 4.5 * 60).phase, 'dawn');
  assert.ok(skyAt(G, day + 4.5 * 60).layers.some((l) => l.tint === 'dawn'));
  assert.equal(skyAt(G, day + 19.75 * 60).phase, 'dusk');
  assert.equal(isNight(G, day + 3 * 60), true);
  assert.equal(isNight(G, day + 5 * 60), false);
  assert.equal(minutesToDawn(G, day + 3 * 60), 90);
  assert.equal(minutesToDawn(G, day + 12 * 60) > 12 * 60, true, 'after noon: tomorrow\'s dawn');
  const none = cleanCalendar({ months: [{ name: 'A', days: 10 }], hoursPerDay: 20 });
  assert.equal(sunAt(none, 0).sunrise, 5, 'no seasons: a quarter of the day');
});

test('recurring events: yearly (leap day), monthly (clamped), weekly, every N days, multi-day spans', () => {
  const leapDay = { year: 2000, month: 1, day: 29, recur: 'yearly', every: 1, duration: 1 };
  const hits = occurrences(G, leapDay, dayIndex(G, 2000, 0, 1), dayIndex(G, 2012, 11, 31)).map((d) => dateOf(G, d * 1440).year);
  assert.deepEqual(hits, [2000, 2004, 2008, 2012]);
  const monthly = { year: 2026, month: 0, day: 31, recur: 'monthly', every: 1, duration: 1 };
  const m = occurrences(G, monthly, dayIndex(G, 2026, 0, 1), dayIndex(G, 2026, 3, 30)).map((d) => dateOf(G, d * 1440).date);
  assert.deepEqual(m, [31, 28, 31, 30]);
  const weekly = { year: 2026, month: 11, day: 2, recur: 'weekly', every: 2, duration: 1 };
  const w = occurrences(G, weekly, dayIndex(G, 2026, 11, 1), dayIndex(G, 2026, 11, 31));
  assert.deepEqual(w.map((d) => dateOf(G, d * 1440).date), [2, 16, 30]);
  assert.ok(w.every((d) => dateOf(G, d * 1440).weekday === 3));
  const every = { year: 1024, month: 0, day: 1, recur: 'interval', every: 10, duration: 1 };
  assert.equal(occurrences(E, every, dayIndex(E, 1024, 0, 1), dayIndex(E, 1024, 0, 30)).length, 3);
  // Never before the start; far-future queries stay cheap.
  assert.deepEqual(occurrences(G, leapDay, dayIndex(G, 1990, 0, 1), dayIndex(G, 1999, 0, 1)), []);
  const far = occurrences(E, { year: 1, month: 6, day: 1, recur: 'yearly', every: 1, duration: 5 }, dayIndex(E, 90000, 0, 1), dayIndex(E, 90000, 11, 1));
  assert.equal(far.length, 1);
  // A 5-day festival shows on each of its days.
  const fest = { year: 1024, month: 6, day: 1, recur: 'yearly', every: 1, duration: 5 };
  const third = dayIndex(E, 1025, 6, 3);
  assert.deepEqual(occurrences(E, fest, third, third), [dayIndex(E, 1025, 6, 1)]);
  // upcoming / passed
  const evs = [{ ...fest, title: 'Lantern festival' }, { ...every, title: 'Market' }];
  const up = upcoming(E, evs, dayIndex(E, 1024, 0, 5), { limit: 3 });
  assert.deepEqual(up.map((u) => u.ev.title), ['Market', 'Market', 'Market']);
  assert.deepEqual(upcoming(E, evs, dayIndex(E, 1024, 0, 5), { perEvent: 1 }).map((u) => u.ev.title), ['Market', 'Lantern festival']);
  const p = passed(E, evs, dayIndex(E, 1024, 5, 29), dayIndex(E, 1024, 6, 2));
  assert.deepEqual(p.map((x) => x.ev.title).sort(), ['Lantern festival', 'Market'], 'market on day 180 too');
});

test('validation: calendars, events, conversions, timeline and views', () => {
  assert.throws(() => cleanCalendar({ months: [] }), /at least one month/);
  const c = cleanCalendar({ months: [{ name: '<b>x</b>', days: 9999 }], weekdays: [], leap: { every: 4, except: 6, days: 1 }, eras: [{ start: 5 }, { start: 5 }], hoursPerDay: 1000 });
  assert.equal(c.months[0].days, LIMITS.monthDays);
  assert.equal(c.hoursPerDay, 48);
  assert.deepEqual(c.weekdays, ['Day']);
  assert.equal(c.leap.except, 0, 'except must be a multiple of every');
  assert.equal(c.eras.length, 1);
  assert.throws(() => cleanEvent(G, { year: 1 }), /title/);
  const ev = cleanEvent(G, { title: ' Feast ', year: 2026, month: 1, day: 30, recur: 'bogus', vis: 'x', time: 99999, color: 'red' });
  assert.equal(ev.title, 'Feast');
  assert.equal(ev.day, 29, 'clamped to the longest February');
  assert.equal(ev.recur, 'none');
  assert.equal(ev.vis, 'gm', 'GM-only unless shared');
  assert.equal(ev.time, 1439);
  assert.equal(ev.color, '#c9a227');
  // Converting between calendars keeps the date (clamped).
  const t = toMinutes(G, { year: 1024, month: 11, day: 31, hour: 17 });
  const conv = dateOf(E, convertMoment(G, E, t));
  assert.deepEqual([conv.year, conv.month, conv.date, conv.hour], [1024, 11, 30, 17]);
  // Timeline: log + past one-off events, newest first.
  const tl = timeline(G, { log: [{ id: 'a', kind: 'session', at: 100, title: 'S1', real: 5, vis: 'all' }], events: [{ id: 'e', title: 'Old', year: 1, month: 0, day: 2, recur: 'none', time: null, vis: 'all' }, { id: 'f', title: 'Future', year: 9999, month: 0, day: 1, recur: 'none', vis: 'all' }] }, 10 * 1440);
  assert.deepEqual(tl.map((x) => x.title), ['Old', 'S1']);
  // Views hide GM-only events and log entries.
  const s = { enabled: true, cal: G, now: 0, events: [{ id: '1', vis: 'gm' }, { id: '2', vis: 'all' }], log: [{ id: 'l', vis: 'gm' }], settings: { daylight: 'tint', indoor: [], announce: true } };
  assert.deepEqual(viewFor(s, { gm: false }).events.map((e) => e.id), ['2']);
  assert.deepEqual(viewFor(s, { gm: false }).log, []);
  assert.equal(viewFor(s, { gm: false }).settings.announce, undefined);
  assert.equal(viewFor(s, { gm: true }).events.length, 2);
  assert.equal(formatDuration(G, 1440 + 125), '1 day 2 hours 5 minutes');
});

// ------------------------------------------------------------------- server
test('calendar module loads and starts off', async () => {
  const health = await (await fetch(`${srv.url}/api/health`)).json();
  assert.deepEqual(health.failed ?? [], []);
  const t = await table();
  const st = lastOf(t.p1, 'calendar:state');
  assert.equal(st.calendar.enabled, false);
  assert.equal((await request(t.gm, 'calendar:advance', { by: '1h' })).ok, false, 'needs setup first');
});

test('setup, advance (quick steps, custom, rewind), set date; GM only; announcements', async () => {
  const t = await table();
  assert.equal((await request(t.p1, 'calendar:setup', { preset: 'emberfall' })).ok, false, 'players cannot set up');
  assert.equal((await request(t.gm, 'calendar:setup', { preset: 'harptos' })).ok, false);
  await ok(t.gm, 'calendar:setup', { preset: 'emberfall', year: 1024 });
  await sleep(30);
  let v = lastOf(t.p1, 'calendar:state').calendar;
  assert.equal(v.enabled, true);
  assert.equal(formatDate(v.cal, v.now, { time: true }), `${E.weekdays[dateOf(E, v.now).weekday]}, 1 Thawmoot 1024 AS, 08:00`);
  const start = v.now;
  await ok(t.gm, 'calendar:advance', { by: '10m' });
  await ok(t.gm, 'calendar:advance', { by: '1h' });
  await ok(t.gm, 'calendar:advance', { by: 'long' });
  await ok(t.gm, 'calendar:advance', { by: 'day' });
  await ok(t.gm, 'calendar:advance', { minutes: -70 });
  assert.equal((await request(t.p1, 'calendar:advance', { by: '1h' })).ok, false);
  assert.equal((await request(t.gm, 'calendar:advance', { by: 'constructor' })).ok, false);
  assert.equal((await request(t.gm, 'calendar:advance', { minutes: 0 })).ok, false);
  await sleep(30);
  v = lastOf(t.p1, 'calendar:state').calendar;
  assert.equal(v.now - start, 10 + 60 + 480 + 1440 - 70);
  const chat = all(t.p1, 'chat:message').map((m) => m.text);
  assert.ok(chat.some((x) => /Time passes \(Long rest, 8 hours\)\. It is now .*1 Thawmoot 1024 AS, 17:10/.test(x)), chat.join('\n'));
  assert.ok(!chat.some((x) => /\(10 minutes\)/.test(x)), 'small steps are silent');
  assert.ok(chat.some((x) => /Time turns back/.test(x)));
  const dawn = await ok(t.gm, 'calendar:advance', { by: 'dawn' });
  assert.equal(isNight(E, dawn.now), false);
  assert.equal(dateOf(E, dawn.now).hour, 6);
  await ok(t.gm, 'calendar:set', { year: 1030, month: 6, day: 3, hour: 21, minute: 30 });
  await sleep(20);
  v = lastOf(t.p1, 'calendar:state').calendar;
  const d = dateOf(E, v.now);
  assert.deepEqual([d.year, d.month, d.date, d.hour, d.minute], [1030, 6, 3, 21, 30]);
  assert.equal(srv.services.calendar.format(t.code), formatDate(E, v.now, { time: true }));
  await srv.services.calendar.advance(t.code, 30, { label: 'travel' });
  assert.equal(srv.services.calendar.now(t.code), v.now + 30);
});

test('calendar editor: define keeps the date, refuses bad input, re-validates events', async () => {
  const t = await table();
  await ok(t.gm, 'calendar:setup', { preset: 'gregorian', year: 2026 });
  await ok(t.gm, 'calendar:set', { year: 2026, month: 11, day: 31, hour: 10 });
  await ok(t.gm, 'calendar:event:save', { title: 'Late', year: 2026, month: 11, day: 31, vis: 'all' });
  assert.equal((await request(t.gm, 'calendar:define', { calendar: { months: [] } })).ok, false);
  assert.equal((await request(t.p1, 'calendar:define', { calendar: { months: [{ name: 'A', days: 3 }] } })).ok, false);
  const def = { name: 'Short year', months: [{ name: 'One', days: 20 }, { name: 'Two', days: 20 }], weekdays: ['A', 'B', 'C'], moons: [{ name: 'Blue', cycle: 9, offset: 1 }], eras: [{ name: 'Now', abbr: 'N', start: 1 }] };
  await ok(t.gm, 'calendar:define', { calendar: def });
  await sleep(20);
  const v = lastOf(t.p1, 'calendar:state').calendar;
  assert.equal(v.cal.name, 'Short year');
  const d = dateOf(v.cal, v.now);
  assert.deepEqual([d.year, d.month, d.date, d.hour], [2026, 1, 20, 10], 'December 31 → last day of the last month');
  assert.equal(v.events.length, 1);
  assert.deepEqual([v.events[0].month, v.events[0].day], [1, 20]);
});

test('visibility: GM-only events and log entries never reach players or spectators; journal links filtered', async () => {
  const t = await table('Secrets');
  await ok(t.gm, 'calendar:setup', { preset: 'tidewright' });
  const secretEntry = (await ok(t.gm, 'journal:create', { title: 'The cult plan', body: 'shh', vis: 'private' })).entry;
  const publicEntry = (await ok(t.gm, 'journal:create', { title: 'Harbour lore', body: 'hi', vis: 'all' })).entry;
  const d = dateOf(T, srv.services.calendar.now(t.code));
  await ok(t.gm, 'calendar:event:save', { title: 'Cult ritual', year: d.year, month: d.month, day: d.date + 2, vis: 'gm', entryId: secretEntry.id, notes: 'blood moon' });
  await ok(t.gm, 'calendar:event:save', { title: 'Regatta', year: d.year, month: d.month, day: d.date + 1, vis: 'all', recur: 'yearly', entryId: secretEntry.id });
  await ok(t.gm, 'calendar:event:save', { title: 'Harbour fair', year: d.year, month: d.month, day: d.date + 3, vis: 'all', entryId: publicEntry.id });
  assert.equal((await request(t.gm, 'calendar:event:save', { title: 'x', year: 1, entryId: 'nope_nope' })).ok, false, 'link must exist');
  assert.equal((await request(t.p1, 'calendar:event:save', { title: 'Mine', year: 1 })).ok, false);
  await ok(t.gm, 'calendar:log:add', { title: 'GM prep note', kind: 'note', vis: 'gm' });
  const s1 = await ok(t.gm, 'calendar:log:add', { title: 'Session one', recap: true });
  assert.ok(s1.entry.entryId, 'a recap entry was created in the journal');
  await sleep(40);
  const pv = lastOf(t.p1, 'calendar:state').calendar;
  const ptext = JSON.stringify(all(t.p1, 'calendar:state'));
  assert.deepEqual(pv.events.map((e) => e.title).sort(), ['Harbour fair', 'Regatta']);
  assert.equal(ptext.includes('Cult'), false);
  assert.equal(ptext.includes('blood moon'), false);
  assert.equal(ptext.includes('GM prep'), false);
  assert.equal(ptext.includes(secretEntry.id), false, 'no link to an entry the player may not read');
  assert.equal(pv.events.find((e) => e.title === 'Harbour fair').entryId, publicEntry.id);
  assert.deepEqual(pv.log.map((l) => l.title), ['Session one']);
  assert.equal(pv.settings.restSheets, undefined, 'GM settings stay GM-only');
  const gv = lastOf(t.gm, 'calendar:state').calendar;
  assert.equal(gv.events.length, 3);
  assert.equal(gv.log.length, 2);

  // Spectators: read-only, public only.
  const inv = (await ok(t.gm, 'spectator:invite:create', { label: 'OBS' })).invite;
  const s = await client();
  assert.equal((await request(s, 'spectator:join', { token: inv.token })).ok, true);
  await ok(s, 'room:sync');
  await sleep(30);
  const sv = (await ok(s, 'calendar:get')).calendar;
  assert.deepEqual(sv.events.map((e) => e.title).sort(), ['Harbour fair', 'Regatta']);
  assert.equal(JSON.stringify(s.seen).includes('Cult'), false);
  assert.equal((await request(s, 'calendar:advance', { by: '1h' })).ok, false);
  assert.equal((await request(s, 'calendar:event:save', { title: 'x', year: 1 })).ok, false);

  // Advancing over events: public ones in chat, GM-only ones as a GM notice.
  await ok(t.gm, 'calendar:advance', { by: 'day' });
  await ok(t.gm, 'calendar:advance', { by: 'day' });
  await sleep(40);
  const chat = all(t.p1, 'chat:message').map((m) => m.text).join('\n');
  assert.match(chat, /Regatta/);
  assert.doesNotMatch(chat, /Cult/);
  assert.match(all(t.gm, 'calendar:notice').map((n) => n.text).join('\n'), /Cult ritual \(GM only\)/);
  assert.equal(all(t.p1, 'calendar:notice').length, 0);
  // Sharing a log entry makes it visible.
  const note = lastOf(t.gm, 'calendar:state').calendar.log.find((l) => l.title === 'GM prep note');
  await ok(t.gm, 'calendar:log:update', { id: note.id, vis: 'all' });
  await sleep(20);
  assert.equal(lastOf(t.p1, 'calendar:state').calendar.log.length, 2);
});

test('long rest rests the party sheets when asked (Sheets v3), otherwise only announces', async () => {
  const t = await table('Rest');
  await ok(t.gm, 'calendar:setup', { preset: 'gregorian' });
  const sheet = (await ok(t.p1, 'sheets:create', { name: 'Brin' })).sheet;
  await ok(t.p1, 'sheets:update', { id: sheet.id, ops: [{ op: 'set', path: ['hp'], value: 1 }] });
  const plain = await ok(t.gm, 'calendar:advance', { by: 'long' });
  assert.equal(plain.rested, null);
  assert.equal(srv.services.sheets.get(t.code, sheet.id).data.hp, 1, 'not rested without applyRest');
  const res = await ok(t.gm, 'calendar:advance', { by: 'long', applyRest: true });
  if (srv.rooms.hasHandler('sheets:partyRest')) {
    assert.equal(res.rested, 1);
    const d = srv.services.sheets.get(t.code, sheet.id).data;
    assert.equal(d.hp, d.hpMax);
  } else assert.equal(res.rested, null);
  await ok(t.gm, 'calendar:settings', { restSheets: false });
  await ok(t.p1, 'sheets:update', { id: sheet.id, ops: [{ op: 'set', path: ['hp'], value: 1 }] });
  assert.equal((await ok(t.gm, 'calendar:advance', { by: 'long', applyRest: true })).rested, null);
  assert.equal(srv.services.sheets.get(t.code, sheet.id).data.hp, 1);
});

test('daylight: scene darkness flips at sunset / sunrise on outdoor scenes with vision only', async () => {
  const t = await table('Night');
  const outdoor = await uploadScene(t.code, t.gmKey, 'Moor');
  const cave = await uploadScene(t.code, t.gmKey, 'Cave', 'false');
  await ok(t.gm, 'lighting:settings', { mapId: outdoor.id, enabled: true });
  await ok(t.gm, 'lighting:settings', { mapId: cave.id, enabled: true });
  await ok(t.gm, 'calendar:setup', { preset: 'gregorian', year: 2026 });
  await ok(t.gm, 'calendar:set', { year: 2026, month: 5, day: 21, hour: 12 });
  await ok(t.gm, 'calendar:settings', { indoor: { mapId: cave.id, on: true } });
  await ok(t.gm, 'calendar:settings', { daylight: 'lighting' });
  assert.equal(srv.services.lighting.settings(t.code, outdoor.id).light, 'bright');
  await ok(t.gm, 'calendar:advance', { minutes: 9 * 60 }); // 21:00, after sunset
  assert.equal(srv.services.lighting.settings(t.code, outdoor.id).light, 'dark');
  assert.equal(srv.services.lighting.settings(t.code, cave.id).light, 'bright', 'indoor scene untouched');
  // A GM's manual change in between is kept until the next transition.
  await ok(t.gm, 'lighting:settings', { mapId: outdoor.id, light: 'bright' });
  await ok(t.gm, 'calendar:advance', { by: '1h' });
  assert.equal(srv.services.lighting.settings(t.code, outdoor.id).light, 'bright');
  await ok(t.gm, 'calendar:advance', { by: 'dawn' });
  assert.equal(srv.services.lighting.settings(t.code, outdoor.id).light, 'bright');
  await ok(t.gm, 'calendar:advance', { minutes: 15 * 60 + 30 });
  assert.equal(srv.services.lighting.settings(t.code, outdoor.id).light, 'dark');
  assert.equal((await request(t.gm, 'calendar:settings', { daylight: 'disco' })).ok, false);
  const pv = lastOf(t.p1, 'calendar:state').calendar;
  assert.equal(pv.settings.daylight, 'lighting');
  assert.deepEqual(pv.settings.indoor, [cave.id]);
});

test('backup round trip keeps the calendar, events, timeline and links; indoor scenes remapped', async () => {
  const t = await table('Archive');
  const scene = await uploadScene(t.code, t.gmKey, 'Keep');
  await ok(t.gm, 'calendar:setup', { preset: 'emberfall', year: 1100 });
  await ok(t.gm, 'calendar:advance', { by: 'travel' });
  const entry = (await ok(t.gm, 'journal:create', { title: 'Festival notes', body: 'x', vis: 'all' })).entry;
  await ok(t.gm, 'calendar:event:save', { title: 'Lantern festival', year: 1024, month: 6, day: 1, duration: 5, recur: 'yearly', vis: 'all', entryId: entry.id });
  await ok(t.gm, 'calendar:event:save', { title: 'Secret', year: 1100, month: 2, day: 1, vis: 'gm' });
  await ok(t.gm, 'calendar:log:add', { title: 'Session 1', entryId: entry.id });
  await ok(t.gm, 'calendar:settings', { daylight: 'tint', indoor: { mapId: scene.id, on: true }, newDayWebhook: true });
  const before = srv.rooms.getState(t.code, 'calendar');

  const exp = await fetch(`${srv.url}/api/rooms/${t.code}/backup`, { headers: { 'X-Player-Key': t.gmKey } });
  assert.equal(exp.status, 200);
  const form = new FormData();
  form.append('file', new Blob([Buffer.from(await exp.arrayBuffer())], { type: 'application/zip' }), 'b.zip');
  const imp = await fetch(`${srv.url}/api/rooms/${t.code}/backup/import`, { method: 'POST', headers: { 'X-Player-Key': t.gmKey }, body: form });
  const body = await imp.json();
  assert.equal(imp.status, 201, JSON.stringify(body));
  assert.ok(body.report.modules.calendar?.ok, JSON.stringify(body.report.modules.calendar));
  const st = srv.rooms.getState(body.room.code, 'calendar');
  assert.equal(st.now, before.now);
  assert.deepEqual(st.cal, before.cal);
  assert.equal(st.events.length, 2);
  const fest = st.events.find((e) => e.title === 'Lantern festival');
  assert.equal(fest.duration, 5);
  assert.notEqual(fest.id, before.events[0].id, 'fresh ids');
  assert.ok(fest.entryId && fest.entryId !== entry.id, 'journal link remapped');
  assert.equal(srv.services.journal.get(body.room.code, fest.entryId).title, 'Festival notes');
  assert.equal(st.log[0].entryId, fest.entryId);
  assert.equal(st.settings.indoor.length, 1);
  assert.notEqual(st.settings.indoor[0], scene.id);
  assert.equal(st.settings.newDayWebhook, true);
});

test('backup import validates untrusted data (tampered archive)', async () => {
  const t = await table('Evil');
  await ok(t.gm, 'calendar:setup', { preset: 'gregorian' });
  const exp = await fetch(`${srv.url}/api/rooms/${t.code}/backup`, { headers: { 'X-Player-Key': t.gmKey } });
  const zip = readZip(Buffer.from(await exp.arrayBuffer()));
  const evil = {
    enabled: true,
    cal: { name: 'x'.repeat(500), months: Array.from({ length: 99 }, () => ({ name: '<img onerror=1>', days: 1e9 })), moons: Array.from({ length: 9 }, () => ({ cycle: -5 })) },
    now: 1e300,
    events: [{ title: '' }, { title: 'Ok', year: 5, month: 99, day: 999, recur: 'yearly', every: 1e9, vis: 'all', entryId: '../../etc' }, ...Array.from({ length: 400 }, (_, i) => ({ title: `E${i}`, year: 1 }))],
    log: [{ title: 'L', at: 'soon' }, { title: 'Good', at: 5, vis: 'weird' }],
    settings: { daylight: 'rave', indoor: ['nope'], newDayWebhook: 'yes' },
  };
  const entries = zip.names.map((n) => ({ name: n, data: n === 'data/calendar.json' ? Buffer.from(JSON.stringify(evil)) : zip.read(n) }));
  assert.ok(zip.names.includes('data/calendar.json'));
  const form = new FormData();
  form.append('file', new Blob([writeZip(entries)], { type: 'application/zip' }), 'b.zip');
  const imp = await fetch(`${srv.url}/api/rooms/${t.code}/backup/import`, { method: 'POST', headers: { 'X-Player-Key': t.gmKey }, body: form });
  const body = await imp.json();
  assert.equal(imp.status, 201, JSON.stringify(body));
  const st = srv.rooms.getState(body.room.code, 'calendar');
  assert.equal(st.cal.months.length, LIMITS.months);
  assert.equal(st.cal.months[0].days, LIMITS.monthDays);
  assert.equal(st.cal.name.length, LIMITS.name);
  assert.equal(st.cal.moons.length, LIMITS.moons);
  assert.ok(st.cal.moons.every((m) => m.cycle >= 1));
  assert.ok(Number.isSafeInteger(st.now));
  assert.equal(st.events.length, LIMITS.events - 1, 'the untitled one is skipped, the list capped');
  const okEv = st.events.find((e) => e.title === 'Ok');
  assert.equal(okEv.entryId, null);
  assert.equal(okEv.every, LIMITS.every);
  assert.deepEqual(st.log.map((l) => [l.title, l.vis]), [['Good', 'all']]);
  assert.deepEqual(st.settings, { daylight: 'off', indoor: [], announce: true, restSheets: true, newDayWebhook: false });
});
