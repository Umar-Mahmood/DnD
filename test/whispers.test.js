// F-006 Whispers & private rolls. The key property: the server never sends
// private content to a socket that may not see it — neither live nor in the
// history sent on join/reload. Every client records every event it receives,
// and the tests search those payloads for secret markers.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import { parseWhisper, viewFor, canReveal, MAX_WHISPER_TARGETS } from '../server/modules/chat/visibility.js';

const quiet = { log() {}, info() {}, warn() {}, error() {} };
let srv;
let dataDir;
const clients = [];

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-whisper-test-'));
  srv = await startServer({ port: 0, host: '127.0.0.1', dataDir, log: quiet });
});

after(async () => {
  for (const c of clients) c.disconnect();
  await srv.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/** A connected client that records every event payload it receives. */
function client() {
  const socket = connect(srv.url, { transports: ['websocket'], forceNew: true, reconnection: false });
  socket.seen = [];
  socket.onAny((event, data) => socket.seen.push({ event, data }));
  clients.push(socket);
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', reject);
  });
}

const request = (socket, event, data = {}) => socket.timeout(3000).emitWithAck(event, data);
const saw = (socket, marker) => socket.seen.some(({ data }) => JSON.stringify(data ?? null).includes(marker));

function nextEvent(socket, event, predicate = () => true, ms = 3000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`Timed out waiting for ${event}`));
    }, ms);
    function handler(data) {
      if (!predicate(data)) return;
      clearTimeout(timer);
      socket.off(event, handler);
      resolve(data);
    }
    socket.on(event, handler);
  });
}

async function send(socket, text, extra = {}) {
  const res = await request(socket, 'chat:send', { text, ...extra });
  assert.equal(res.ok, true, `"${text}" failed: ${res.error}`);
  return res;
}

async function join(code, name, key) {
  const s = await client();
  const res = await request(s, 'room:join', { code, name, key });
  assert.equal(res.ok, true, res.error);
  const history = nextEvent(s, 'chat:history');
  await request(s, 'room:sync');
  s.history = await history;
  s.me = res.me;
  s.key = key ?? res.key;
  return s;
}

async function setupRoom() {
  const res = await fetch(`${srv.url}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomName: 'Whisper Room', playerName: 'Dungeon Master' }),
  });
  const { room, key } = await res.json();
  const gm = await join(room.code, 'Dungeon Master', key);
  const thalia = await join(room.code, 'Thalia Moonbrook');
  const borin = await join(room.code, 'Borin');
  return { code: room.code, gm, thalia, borin };
}

// ------------------------------------------------------------ unit tests

const P = [
  { id: 'g', name: 'Dungeon Master', role: 'gm' },
  { id: 't', name: 'Thalia Moonbrook', role: 'player' },
  { id: 't2', name: 'Thalia', role: 'player' },
  { id: 'b', name: 'Borin', role: 'player' },
  { id: 'x', name: 'GM', role: 'player' }, // an impostor
];

test('parseWhisper: names with spaces, longest match, lists, quotes, gm keyword', () => {
  let r = parseWhisper('Thalia Moonbrook meet me at dawn', P);
  assert.deepEqual(r.targets.map((p) => p.id), ['t']);
  assert.equal(r.text, 'meet me at dawn');

  r = parseWhisper('thalia hi', P); // case-insensitive, shorter name
  assert.deepEqual(r.targets.map((p) => p.id), ['t2']);

  r = parseWhisper('borin, Thalia Moonbrook ,gm  the door is trapped', P);
  assert.deepEqual(r.targets.map((p) => p.id).sort(), ['b', 'g', 't']);
  assert.equal(r.text, 'the door is trapped');

  r = parseWhisper('"Borin" psst', P);
  assert.deepEqual(r.targets.map((p) => p.id), ['b']);
  assert.equal(r.text, 'psst');

  // `gm` always means the GM role, never a player who called themselves "GM"
  r = parseWhisper('GM I rolled a 3 on stealth', P);
  assert.deepEqual(r.targets.map((p) => p.id), ['g']);

  r = parseWhisper('Borin', P);
  assert.equal(r.text, '');

  assert.throws(() => parseWhisper('Nobody hello', P), /No one called "Nobody"/);
  assert.throws(() => parseWhisper('Bor hello', P), /No one called/); // prefix of a name is not a match
  assert.throws(() => parseWhisper('', P), /Usage/);
  assert.throws(() => parseWhisper('"Ghost" boo', P), /No one called "Ghost"/);

  const many = Array.from({ length: MAX_WHISPER_TARGETS + 1 }, (_, i) => ({ id: `p${i}`, name: `P${i}`, role: 'player' }));
  assert.throws(() => parseWhisper(`${many.map((p) => p.name).join(', ')} hi`, many), /at most/);
});

test('viewFor / canReveal fail closed', () => {
  const gm = P[0];
  const author = P[3];
  const other = P[1];
  const roll = { expression: '1d20', total: 17, terms: [] };
  const base = { id: 1, kind: 'roll', author, text: 'x', roll };

  assert.equal(viewFor({ ...base, visibility: 'gm' }, other), null);
  assert.ok(viewFor({ ...base, visibility: 'gm' }, gm));
  assert.ok(viewFor({ ...base, visibility: 'gm' }, author));
  assert.equal(viewFor({ ...base, visibility: 'self' }, gm), null);
  const blind = viewFor({ ...base, visibility: 'blind' }, author);
  assert.equal(blind.hidden, true);
  assert.deepEqual(blind.roll, { expression: '1d20' });
  assert.equal(viewFor({ ...base, visibility: 'blind' }, other), null);
  assert.equal(viewFor({ ...base, visibility: 'whisper', to: [{ id: 't' }] }, gm), null);
  assert.equal(viewFor({ ...base, visibility: 'bogus' }, gm), null);
  assert.equal(viewFor({ ...base, visibility: 'gm' }, null), null);

  assert.equal(canReveal({ ...base, visibility: 'blind' }, gm), true);
  assert.equal(canReveal({ ...base, visibility: 'blind' }, author), false);
  assert.equal(canReveal({ ...base, visibility: 'self' }, gm), false); // GM never saw it
  assert.equal(canReveal({ ...base, visibility: 'self', author: gm }, gm), true);
  assert.equal(canReveal({ ...base, kind: 'text', visibility: 'whisper' }, gm), false);
});

// ----------------------------------------------------- integration tests

test('whispers reach only the author and recipients, live and in history', async () => {
  const { code, gm, thalia, borin } = await setupRoom();

  // player -> player: the GM does not see it either
  const tGot = nextEvent(thalia, 'chat:message', (m) => m.text === 'SECRET-W1 behind you');
  const res = await send(borin, '/w Thalia Moonbrook SECRET-W1 behind you');
  assert.equal(res.message.visibility, 'whisper');
  assert.deepEqual(res.message.to.map((p) => p.id), [thalia.me.id]);
  const got = await tGot;
  assert.equal(got.author.id, borin.me.id);

  // player -> gm
  const gmGot = nextEvent(gm, 'chat:message', (m) => m.text === 'SECRET-W2 I pocket the gem');
  await send(thalia, '/w gm SECRET-W2 I pocket the gem');
  assert.deepEqual((await gmGot).to.map((p) => p.role), ['gm']);

  // gm -> several players
  const both = Promise.all([thalia, borin].map((s) => nextEvent(s, 'chat:message', (m) => m.text === 'SECRET-W3 you hear a click')));
  await send(gm, '/w Borin, Thalia Moonbrook SECRET-W3 you hear a click');
  await both;

  // a public message after the whispers proves delivery has caught up
  await Promise.all([gm, thalia, borin].map((s) => nextEvent(s, 'chat:message', (m) => m.text === 'sync-1')).concat(send(gm, 'sync-1')));

  assert.equal(saw(gm, 'SECRET-W1'), false, 'GM must not receive a player-to-player whisper');
  assert.equal(saw(borin, 'SECRET-W2'), false);
  assert.equal(saw(thalia, 'SECRET-W2'), true);
  assert.equal(saw(gm, 'SECRET-W2'), true);

  // errors
  assert.match((await request(thalia, 'chat:send', { text: '/w Nobody hi' })).error, /No one called/);
  assert.match((await request(thalia, 'chat:send', { text: '/w Borin' })).error, /empty/);
  assert.match((await request(thalia, 'chat:send', { text: '/w Thalia Moonbrook hi me' })).error, /other than yourself/);

  // history after reload is filtered per player
  const borin2 = await join(code, 'Borin', borin.key);
  const texts = (s) => s.history.map((m) => m.text);
  assert.ok(texts(borin2).includes('SECRET-W1 behind you'));
  assert.ok(texts(borin2).includes('SECRET-W3 you hear a click'));
  assert.ok(!texts(borin2).includes('SECRET-W2 I pocket the gem'));

  const gm2 = await join(code, 'Dungeon Master', gm.key);
  assert.ok(!texts(gm2).includes('SECRET-W1 behind you'));
  assert.ok(texts(gm2).includes('SECRET-W2 I pocket the gem'));

  // a newcomer sees none of it
  const late = await join(code, 'Latecomer');
  assert.equal(saw(late, 'SECRET-W'), false);
  assert.ok(texts(late).includes('sync-1'));
});

test('gm, self and blind rolls are filtered per recipient; blind results never reach the roller', async () => {
  const { code, gm, thalia, borin } = await setupRoom();

  // /gmroll: roller + GM
  const gmSees = nextEvent(gm, 'chat:message', (m) => m.text === 'GMR-1');
  const r1 = await send(thalia, '/gmroll 1d20+3 # GMR-1');
  assert.equal(r1.message.visibility, 'gm');
  assert.equal(typeof r1.message.roll.total, 'number');
  assert.equal((await gmSees).roll.total, r1.message.roll.total);

  // /sroll: roller only (not even the GM)
  const r2 = await send(thalia, '/sroll 1d6 # SELF-1');
  assert.equal(r2.message.visibility, 'self');

  // /broll: the GM sees the result, the roller sees that they rolled — no result
  const gmBlind = nextEvent(gm, 'chat:message', (m) => m.text === 'BLIND-1');
  const meBlind = nextEvent(thalia, 'chat:message', (m) => m.text === 'BLIND-1');
  const r3 = await send(thalia, '/br 1d20 # BLIND-1');
  const full = await gmBlind;
  assert.equal(typeof full.roll.total, 'number');
  assert.equal(full.visibility, 'blind');
  const redacted = await meBlind;
  assert.equal(redacted.hidden, true);
  assert.deepEqual(redacted.roll, { expression: '1d20' });
  assert.equal(r3.message.hidden, true, 'the ack must be redacted too');
  assert.equal(r3.message.roll.total, undefined);

  // plain /roll follows the visibility selector; junk falls back to public
  const r4 = await send(borin, '/roll 1d4 # SEL-GM', { visibility: 'gm' });
  assert.equal(r4.message.visibility, 'gm');
  const r5 = await send(borin, '/roll 1d4 # SEL-JUNK', { visibility: 'whisper' });
  assert.equal(r5.message.visibility, undefined);

  // dice tray: dice:roll with visibility
  const d1 = await request(borin, 'dice:roll', { expression: '1d20', label: 'TRAY-BLIND', visibility: 'blind' });
  assert.equal(d1.ok, true);
  assert.equal(d1.hidden, true);
  assert.equal(d1.roll, undefined);
  const d2 = await request(borin, 'dice:roll', { expression: '1d20', label: 'TRAY-SELF', visibility: 'self' });
  assert.equal(typeof d2.roll.total, 'number');
  assert.equal((await request(borin, 'dice:roll', { expression: '1d20', visibility: 'everyone' })).ok, false);

  await Promise.all([gm, thalia, borin].map((s) => nextEvent(s, 'chat:message', (m) => m.text === 'sync-2')).concat(send(gm, 'sync-2')));

  // Borin saw none of Thalia's private rolls
  for (const m of ['GMR-1', 'SELF-1', 'BLIND-1']) assert.equal(saw(borin, m), false, `Borin leaked ${m}`);
  // Thalia saw none of Borin's
  for (const m of ['SEL-GM', 'TRAY-BLIND', 'TRAY-SELF']) assert.equal(saw(thalia, m), false, `Thalia leaked ${m}`);
  assert.equal(saw(thalia, 'SEL-JUNK'), true);
  // the GM saw the gm/blind ones but no self rolls
  assert.equal(saw(gm, 'SELF-1'), false);
  assert.equal(saw(gm, 'TRAY-SELF'), false);
  assert.equal(saw(gm, 'TRAY-BLIND'), true);
  // Borin's own blind tray roll: he never received a total for it
  for (const { data } of borin.seen) {
    if (data?.text === 'TRAY-BLIND') assert.equal(data.roll?.total, undefined);
  }

  // history after reload
  const thalia2 = await join(code, 'Thalia Moonbrook', thalia.key);
  const byText = (s, t) => s.history.find((m) => m.text === t);
  assert.ok(byText(thalia2, 'GMR-1').roll.total);
  assert.ok(byText(thalia2, 'SELF-1').roll.total);
  assert.equal(byText(thalia2, 'BLIND-1').hidden, true);
  assert.equal(byText(thalia2, 'BLIND-1').roll.total, undefined);
  assert.equal(byText(thalia2, 'SEL-GM'), undefined);

  const gm2 = await join(code, 'Dungeon Master', gm.key);
  assert.equal(byText(gm2, 'BLIND-1').roll.total, full.roll.total);
  assert.equal(byText(gm2, 'SELF-1'), undefined);
});

test('the GM reveals a hidden roll to everyone; nobody else can', async () => {
  const { code, gm, thalia, borin } = await setupRoom();

  const gmGot = nextEvent(gm, 'chat:message', (m) => m.text === 'REVEAL-ME');
  await send(thalia, '/broll 1d20+2 # REVEAL-ME');
  const hidden = await gmGot;
  await send(thalia, '/sroll 1d4 # NOT-YOURS');
  const whisper = (await send(thalia, '/w gm hello there')).message;
  const pub = (await send(thalia, '/r 1d4 # PUBLIC')).message;
  const own = (await send(gm, '/sroll 1d8 # GM-SELF')).message;

  // players cannot reveal; the GM cannot reveal whispers, public rolls or bad ids
  // (probed from a second GM tab: chat:reveal is rate limited per socket)
  const gmTab = await join(code, 'Dungeon Master', gm.key);
  assert.equal((await request(thalia, 'chat:reveal', { id: hidden.id })).ok, false);
  assert.match((await request(gmTab, 'chat:reveal', { id: whisper.id })).error, /Only hidden rolls/);
  assert.match((await request(gmTab, 'chat:reveal', { id: pub.id })).error, /already public/);
  assert.equal((await request(gmTab, 'chat:reveal', { id: 'abc' })).ok, false);
  assert.match((await request(gmTab, 'chat:reveal', { id: 99999999 })).error, /no longer exists/);
  assert.equal(saw(borin, 'REVEAL-ME'), false);

  const borinGets = nextEvent(borin, 'chat:revealed', (m) => m.id === hidden.id);
  const thaliaGets = nextEvent(thalia, 'chat:revealed', (m) => m.id === hidden.id);
  const res = await request(gm, 'chat:reveal', { id: hidden.id });
  assert.equal(res.ok, true, res.error);
  const shown = await borinGets;
  assert.equal(shown.roll.total, hidden.roll.total);
  assert.equal(shown.visibility, undefined);
  assert.equal(shown.revealed.by, 'Dungeon Master');
  assert.equal(shown.revealed.from, 'blind');
  assert.equal((await thaliaGets).roll.total, hidden.roll.total);

  // twice is an error; the GM's own self roll can be revealed
  assert.match((await request(gm, 'chat:reveal', { id: hidden.id })).error, /already public/);
  assert.equal((await request(gm, 'chat:reveal', { id: own.id })).ok, true);

  // revealed rolls stay public in history; the GM still cannot see Thalia's self roll
  const late = await join(code, 'Latecomer');
  const revealedInHistory = late.history.find((m) => m.id === hidden.id);
  assert.equal(revealedInHistory.roll.total, hidden.roll.total);
  assert.ok(revealedInHistory.revealed);
  assert.equal(saw(late, 'NOT-YOURS'), false);
  assert.equal(saw(gm, 'NOT-YOURS'), false);
});

test('chat:reveal is rate limited', async () => {
  const { gm } = await setupRoom();
  const results = [];
  for (let i = 0; i < 8; i++) results.push(await request(gm, 'chat:reveal', { id: 1 }));
  assert.ok(results.some((r) => /too fast/.test(r.error ?? '')));
});
