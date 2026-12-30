// F-047 Session scheduling: time zones and DST-safe recurrence, reminders
// (incl. across a server restart, with a webhook announcement to a mock
// Discord), date polls, RSVP, spectators read-only, .ics / calendar links,
// the landing-page lookup and backups.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { io as connect } from 'socket.io-client';
import * as L from '../public/js/modules/schedule-logic.js';

const hits = [];
const mock = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    hits.push({ path: req.url, json: Buffer.concat(chunks).toString('utf8') });
    res.writeHead(204);
    res.end();
  });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const ORIGIN = `http://127.0.0.1:${mock.address().port}`;
process.env.WEBHOOKS_TEST_ORIGIN = ORIGIN;
process.env.WEBHOOKS_BATCH_MS = '10';
process.env.WEBHOOKS_MIN_GAP_MS = '0';
const { startServer } = await import('../server/core/server.js');

const quiet = { log() {}, info() {}, warn() {}, error() {} };
let srv;
let dataDir;
const clients = [];
const HOUR = 3600_000;

async function boot(tickMs) {
  process.env.SCHEDULE_TICK_MS = String(tickMs);
  return startServer({ port: 0, host: '127.0.0.1', dataDir, log: quiet });
}
before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-schedule-'));
  srv = await boot(600_000);
});
after(async () => {
  for (const c of clients) c.disconnect();
  await srv.close();
  await new Promise((r) => mock.close(r));
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function client() {
  const socket = connect(srv.url, { transports: ['websocket'], forceNew: true, reconnection: false });
  clients.push(socket);
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', reject);
  });
}
const request = (socket, event, data = {}) => socket.timeout(3000).emitWithAck(event, data);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ok = async (socket, event, data) => {
  const res = await request(socket, event, data);
  assert.equal(res.ok, true, `${event}: ${res.error}`);
  return res;
};
async function table(name = 'Sched') {
  const res = await fetch(`${srv.url}/api/rooms`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ roomName: name, playerName: 'Gemma' }) });
  const room = await res.json();
  const code = room.room.code;
  const gm = await client();
  const gmJoin = await request(gm, 'room:join', { code, name: 'Gemma', key: room.key });
  const a = await client();
  const aJoin = await request(a, 'room:join', { code, name: 'Ann' });
  const b = await client();
  const bJoin = await request(b, 'room:join', { code, name: 'Bo' });
  for (const s of [gm, a, b]) await request(s, 'room:sync');
  return { code, key: room.key, aKey: aJoin.key, gm, a, b, gmMe: gmJoin.me, aMe: aJoin.me, bMe: bJoin.me };
}
const lastState = (socket) =>
  new Promise((resolve) => {
    const t = setTimeout(() => resolve(null), 1500);
    socket.once('schedule:state', (s) => {
      clearTimeout(t);
      resolve(s);
    });
  });

// ------------------------------------------------------------------ logic

test('logic: time zones, DST gaps/overlaps and DST-safe weekly recurrence', () => {
  const berlin = 'Europe/Berlin';
  const t = L.zonedToUtc({ y: 2027, mo: 3, d: 20, h: 19, mi: 0 }, berlin); // CET (+1)
  assert.equal(new Date(t).toISOString(), '2027-03-20T18:00:00.000Z');
  // The same instant in New York (EDT since 14 March) and Tokyo.
  assert.deepEqual(L.zonedParts(t, 'America/New_York').h, 14);
  assert.deepEqual(L.zonedParts(t, 'Asia/Tokyo').h, 3);
  // Weekly across the 28 March DST change: still 19:00 in Berlin, an hour earlier in UTC.
  const next = L.addWeeks(t, 1, berlin);
  assert.equal(new Date(next).toISOString(), '2027-03-27T18:00:00.000Z');
  const after = L.addWeeks(t, 2, berlin);
  assert.equal(new Date(after).toISOString(), '2027-04-03T17:00:00.000Z');
  assert.equal(L.zonedParts(after, berlin).h, 19);
  // Fortnightly in New York across November's fall-back.
  const ny = L.zonedToUtc({ y: 2027, mo: 10, d: 30, h: 18, mi: 30 }, 'America/New_York');
  assert.equal(L.zonedParts(L.addWeeks(ny, 2, 'America/New_York'), 'America/New_York').h, 18);
  // Skipped wall time (02:30 on 28 March) resolves to 03:30 CEST; repeated (31 Oct) to the first.
  assert.equal(new Date(L.zonedToUtc({ y: 2027, mo: 3, d: 28, h: 2, mi: 30 }, berlin)).toISOString(), '2027-03-28T01:30:00.000Z');
  assert.equal(new Date(L.zonedToUtc({ y: 2027, mo: 10, d: 31, h: 2, mi: 30 }, berlin)).toISOString(), '2027-10-31T00:30:00.000Z');
  assert.equal(L.isValidTimeZone('Europe/Berlin'), true);
  assert.equal(L.isValidTimeZone('Mars/Olympus'), false);
  assert.equal(L.isValidTimeZone('../../etc'), false);
});

test('logic: roll-forward, reminders (missed while down → one), countdown', () => {
  const now = Date.UTC(2027, 0, 10, 12);
  const s = { start: now - 7 * 24 * HOUR - 2 * HOUR, durationMin: 60, tz: 'UTC', recur: 'weekly' };
  const r = L.rollForward(s, now);
  // Last week's and this week's (started 2 h ago, 1 h long) are both over.
  assert.equal(r.skipped, 2);
  assert.equal(r.start, now - 2 * HOUR + 7 * 24 * HOUR);
  assert.equal(L.rollForward({ ...s, start: now - 30 * 60_000 }, now).skipped, 0, 'a running session stays');
  assert.equal(L.rollForward({ ...s, recur: 'none' }, now).skipped, 0);

  const sess = { start: now + 30 * 60_000, remind: { d1: true, h1: true }, sent: {} };
  assert.deepEqual(L.dueReminders(sess, now), { send: 'h1', mark: ['d1', 'h1'] }, 'both due: only the imminent one is sent');
  assert.deepEqual(L.dueReminders({ ...sess, start: now + 10 * HOUR }, now), { send: 'd1', mark: ['d1'] });
  assert.deepEqual(L.dueReminders({ ...sess, start: now + 30 * HOUR }, now), { send: null, mark: [] });
  assert.deepEqual(L.dueReminders({ ...sess, start: now - 1 }, now), { send: null, mark: [] }, 'never after the start');
  assert.deepEqual(L.dueReminders({ ...sess, sent: { d1: sess.start, h1: sess.start } }, now), { send: null, mark: [] }, 'not twice');
  assert.deepEqual(L.dueReminders({ ...sess, remind: { d1: false, h1: false } }, now).send, null);
  assert.equal(L.nextWake({ ...sess, start: now + 30 * HOUR, durationMin: 60 }, now), now + 6 * HOUR);

  assert.equal(L.countdown(now + 35 * 60_000, now), 'in 35 min');
  assert.equal(L.countdown(now + 3 * HOUR + 5 * 60_000, now), 'in 3 h 5 min');
  assert.equal(L.countdown(now + 50 * HOUR, now), 'in 2 d 2 h');
  assert.equal(L.countdown(now - 1, now, now + HOUR), 'in progress');
});

test('logic: .ics is RFC 5545 (CRLF, escaping, 75-octet folding, TZID + RRULE for series) and calendar links', () => {
  const start = Date.UTC(2027, 2, 20, 18);
  const one = { id: 'abc', title: 'Session 4; the keep, part 2', start, durationMin: 180, tz: 'Europe/Berlin', recur: 'none', note: 'Bring\nsnacks' };
  const ics = L.buildIcs(one, { roomName: 'Curse of Ünder', url: 'https://x.test/table.html?room=ABC', now: start });
  assert.ok(ics.startsWith('BEGIN:VCALENDAR\r\n') && ics.endsWith('END:VCALENDAR\r\n'));
  assert.equal(/[^\r]\n/.test(ics), false, 'only CRLF line breaks');
  for (const line of ics.split('\r\n')) assert.ok(Buffer.byteLength(line) <= 75, `folded: ${line}`);
  const unfolded = ics.replace(/\r\n /g, '');
  assert.match(unfolded, /DTSTART:20270320T180000Z/);
  assert.match(unfolded, /DTEND:20270320T210000Z/);
  assert.match(unfolded, /SUMMARY:Session 4\\; the keep\\, part 2 \(Curse of Ünder\)/);
  assert.match(unfolded, /DESCRIPTION:Bring\\nsnacks/);
  assert.match(unfolded, /UID:abc@rollhaven/);
  assert.equal(unfolded.includes('RRULE'), false);
  const series = L.buildIcs({ ...one, recur: 'fortnightly' }, { now: start }).replace(/\r\n /g, '');
  assert.match(series, /DTSTART;TZID=Europe\/Berlin:20270320T190000/);
  assert.match(series, /RRULE:FREQ=WEEKLY;INTERVAL=2/);
  const g = new URL(L.googleCalendarUrl({ ...one, recur: 'weekly' }));
  assert.equal(g.hostname, 'calendar.google.com');
  assert.equal(g.searchParams.get('dates'), '20270320T180000Z/20270320T210000Z');
  assert.equal(g.searchParams.get('recur'), 'RRULE:FREQ=WEEKLY');
  const o = new URL(L.outlookCalendarUrl(one));
  assert.equal(o.searchParams.get('startdt'), '2027-03-20T18:00:00.000Z');
});

// ------------------------------------------------------------------ server

test('poll → votes → lock: RSVPs carry over; validation; players cannot schedule', async () => {
  const t = await table('Poll');
  const d1 = Date.now() + 3 * 24 * HOUR;
  const d2 = d1 + 24 * HOUR;
  assert.equal((await request(t.a, 'schedule:propose', { options: [d1] })).ok, false, 'GM only');
  assert.match((await request(t.gm, 'schedule:propose', { options: [d1], tz: 'Mars/Base' })).error, /time zone/);
  assert.match((await request(t.gm, 'schedule:propose', { options: [Date.now() - 5 * HOUR] })).error, /past/);
  await sleep(1100);
  const aState = lastState(t.a);
  const res = await ok(t.gm, 'schedule:propose', { title: 'Session 5', options: [d2, d1], tz: 'America/New_York', durationMin: 240, recur: 'weekly' });
  const poll = res.schedule.poll;
  assert.equal(poll.options.length, 2);
  assert.ok(poll.options[0].start < poll.options[1].start, 'sorted');
  assert.equal(poll.tz, 'America/New_York');
  assert.equal((await aState).poll.options[0].start, poll.options[0].start, 'players get the same instants (shown in their own zone)');

  const [o1, o2] = poll.options;
  await ok(t.a, 'schedule:vote', { optionId: o1.id, vote: 'yes' });
  await ok(t.a, 'schedule:vote', { optionId: o2.id, vote: 'no' });
  await ok(t.b, 'schedule:vote', { optionId: o1.id, vote: 'maybe' });
  assert.match((await request(t.b, 'schedule:vote', { optionId: o1.id, vote: 'perhaps' })).error, /yes, maybe or no/);
  const view = srv.services.schedule.viewFor(t.code, t.aMe);
  assert.deepEqual(view.poll.mine, { [o1.id]: 'yes', [o2.id]: 'no' });
  assert.deepEqual(view.poll.options[0].votes.map((v) => [v.name, v.vote]).sort(), [['Ann', 'yes'], ['Bo', 'maybe']]);

  assert.equal((await request(t.a, 'schedule:lock', { optionId: o1.id })).ok, false);
  const locked = (await ok(t.gm, 'schedule:lock', { optionId: o1.id })).schedule;
  assert.equal(locked.poll, null);
  assert.equal(locked.session.start, o1.start);
  assert.equal(locked.session.recur, 'weekly');
  assert.deepEqual(locked.session.rsvp.map((r) => [r.name, r.vote]).sort(), [['Ann', 'yes'], ['Bo', 'maybe']]);
  await ok(t.b, 'schedule:rsvp', { vote: 'yes' });
  assert.equal(srv.services.schedule.viewFor(t.code, t.bMe).session.mine, 'yes');
  await ok(t.b, 'schedule:rsvp', { vote: null });
  assert.equal(srv.services.schedule.viewFor(t.code, t.bMe).session.mine, null);

  // Moving the session asks everyone again.
  const moved = (await ok(t.gm, 'schedule:set', { start: o1.start + HOUR })).schedule.session;
  assert.equal(moved.rsvp.length, 0);
  assert.equal(moved.title, 'Session 5');
  assert.equal(moved.recur, 'weekly', 'unchanged fields are kept');
});

test('spectators: read-only view without names or votes; RSVP refused', async () => {
  const t = await table('Watch');
  await ok(t.gm, 'schedule:set', { title: 'Stream night', start: Date.now() + 5 * 24 * HOUR, tz: 'UTC' });
  await ok(t.a, 'schedule:rsvp', { vote: 'yes' });
  const inv = (await ok(t.gm, 'spectator:invite:create', { label: 'OBS' })).invite;
  const s = await client();
  const join = await request(s, 'spectator:join', { token: inv.token });
  assert.equal(join.ok, true, join.error);
  const synced = lastState(s);
  await request(s, 'room:sync');
  const st = await synced;
  assert.equal(st.session.title, 'Stream night');
  assert.equal(st.session.rsvp, undefined);
  assert.equal(JSON.stringify(st).includes('Ann'), false);
  const got = await ok(s, 'schedule:get');
  assert.equal(got.schedule.session.rsvp, undefined);
  assert.equal((await request(s, 'schedule:rsvp', { vote: 'yes' })).ok, false);
  assert.equal((await request(s, 'schedule:set', { start: Date.now() + HOUR })).ok, false);
});

test('.ics download (members only) and landing lookup (only seats you hold a key for)', async () => {
  const t = await table('Cal');
  const start = Date.now() + 2 * 24 * HOUR;
  await ok(t.gm, 'schedule:set', { title: 'Cal night', start, tz: 'Europe/Berlin', recur: 'weekly', durationMin: 180 });
  assert.equal((await fetch(`${srv.url}/api/rooms/${t.code}/schedule.ics`)).status, 401);
  const res = await fetch(`${srv.url}/api/rooms/${t.code}/schedule.ics`, { headers: { 'X-Player-Key': t.aKey } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/calendar/);
  assert.match(res.headers.get('content-disposition'), /attachment; filename="Cal\.ics"/);
  const body = (await res.text()).replace(/\r\n /g, '');
  assert.match(body, /DTSTART;TZID=Europe\/Berlin:/);
  assert.match(body, /RRULE:FREQ=WEEKLY/);
  assert.ok(body.includes(`table.html?room=${t.code}`));

  const other = await table('Other');
  const look = await fetch(`${srv.url}/api/schedule/next`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ seats: [{ code: t.code, key: t.aKey }, { code: other.code, key: 'x'.repeat(40) }, { code: 'NOPE99', key: t.aKey }, { bad: 1 }], accountSeats: [{ code: other.code, playerId: other.aMe.id }] }),
  });
  const { next } = await look.json();
  assert.deepEqual(Object.keys(next), [t.code], 'wrong keys, unknown rooms and account seats without a session answer nothing');
  assert.equal(next[t.code].title, 'Cal night');
  assert.equal(next[t.code].start, Math.floor(start / 60_000) * 60_000);
});

test('timer: series roll forward (RSVPs reset), one-offs expire, skip moves one week', async () => {
  const t = await table('Roll');
  await ok(t.gm, 'schedule:set', { title: 'Weekly', start: Date.now() - 40 * 60_000, durationMin: 15, tz: 'Europe/Berlin', recur: 'weekly' });
  await ok(t.a, 'schedule:rsvp', { vote: 'yes' });
  const before = srv.services.schedule.get(t.code).session;
  srv.services.schedule.wake(t.code);
  const after = srv.services.schedule.get(t.code).session;
  assert.equal(after.start, L.addWeeks(before.start, 1, 'Europe/Berlin'));
  assert.deepEqual(after.rsvp, {});
  await sleep(400);
  await ok(t.gm, 'schedule:cancel', { skip: true });
  assert.equal(srv.services.schedule.get(t.code).session.start, L.addWeeks(after.start, 1, 'Europe/Berlin'));

  const t2 = await table('Once');
  await ok(t2.gm, 'schedule:set', { title: 'Once', start: Date.now() - 40 * 60_000, durationMin: 15, tz: 'UTC' });
  srv.services.schedule.wake(t2.code);
  assert.equal(srv.services.schedule.get(t2.code).session, null);
  assert.equal(srv.db.prepare('SELECT COUNT(*) AS n FROM schedule_rooms WHERE room_code = ?').get(t2.code).n, 0);
});

test('reminders survive a restart: sent once by the new server, to chat and Discord', async () => {
  const t = await table('Remind');
  const hookId = '987654321098765432';
  await ok(t.gm, 'webhooks:set', { url: `${ORIGIN}/api/webhooks/${hookId}/${'T'.repeat(68)}` });
  // 10 h away: the 24 h reminder is already due, the 1 h one is not.
  await ok(t.gm, 'schedule:set', { title: 'Restart night', start: Date.now() + 10 * HOUR, tz: 'UTC', remind: { d1: true, h1: true }, announce: true });
  const t3 = await table('Imminent');
  await ok(t3.gm, 'schedule:set', { title: 'Soon night', start: Date.now() + 30 * 60_000, tz: 'UTC', remind: { d1: true, h1: true }, announce: false });
  const wake = srv.db.prepare('SELECT next_wake FROM schedule_rooms WHERE room_code = ?').get(t.code).next_wake;
  assert.ok(wake <= Date.now(), 'persisted as due');
  const reminders = (code) => srv.services.chat.history(code, 50).filter((m) => m.kind === 'system' && /^Reminder:/.test(m.text));
  assert.equal(reminders(t.code).length, 0, 'the first server (long tick) has not run it yet');
  const announced = hits.filter((h) => h.path.includes(hookId)).length; // "scheduled" announcement

  for (const c of clients.splice(0)) c.disconnect();
  await srv.close();
  srv = await boot(40);
  await sleep(1300);
  const r1 = reminders(t.code);
  assert.equal(r1.length, 1, 'the new server sent the missed 24 h reminder');
  assert.match(r1[0].text, /"Restart night" starts in 10 hours/);
  const discord = hits.filter((h) => h.path.includes(hookId)).slice(announced);
  assert.equal(discord.length, 1);
  assert.match(discord[0].json, /Reminder/);
  assert.match(discord[0].json, /<t:\d+:F>/, 'Discord shows the time in each reader\'s zone');
  const r3 = reminders(t3.code);
  assert.equal(r3.length, 1, 'both reminders due: only the 1 h one is sent');
  assert.match(r3[0].text, /starts in \d+ min/);

  // A further restart does not send them again.
  await srv.close();
  srv = await boot(40);
  await sleep(400);
  assert.equal(reminders(t.code).length, 1);
  assert.equal(reminders(t3.code).length, 1);
  assert.equal(srv.services.schedule.get(t.code).session.sent.d1, srv.services.schedule.get(t.code).session.start);
});

test('backup: schedule round-trips with RSVPs mapped to the restored seats', async () => {
  const t = await table('Saga');
  await ok(t.gm, 'schedule:set', { title: 'Saga night', start: Date.now() + 4 * 24 * HOUR, tz: 'Europe/Berlin', recur: 'fortnightly' });
  await ok(t.a, 'schedule:rsvp', { vote: 'maybe' });
  const zip = await fetch(`${srv.url}/api/rooms/${t.code}/backup`, { headers: { 'X-Player-Key': t.key } });
  assert.equal(zip.status, 200);
  const form = new FormData();
  form.append('file', new Blob([await zip.arrayBuffer()], { type: 'application/zip' }), 'saga.zip');
  const imp = await fetch(`${srv.url}/api/rooms/${t.code}/backup/import`, { method: 'POST', headers: { 'X-Player-Key': t.key }, body: form });
  const res = await imp.json();
  assert.ok(imp.ok, res.error);
  const restored = srv.services.schedule.get(res.room.code).session;
  assert.equal(restored.title, 'Saga night');
  assert.equal(restored.recur, 'fortnightly');
  const [[pid, vote]] = Object.entries(restored.rsvp);
  assert.equal(vote, 'maybe');
  assert.notEqual(pid, t.aMe.id, 'new seat id');
  assert.ok(srv.rooms.getRoom(res.room.code).players.get(pid), 'a restored seat');
});
