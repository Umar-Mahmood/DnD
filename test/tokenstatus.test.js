import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import { applyDelta, CONDITIONS } from '../server/modules/tokenstatus/index.js';
import { parseQuick, CONDITIONS as CLIENT_CONDITIONS } from '../public/js/modules/tokenstatus.js';

const quiet = { log() {}, info() {}, warn() {}, error() {} };
let srv;
let dataDir;
const clients = [];

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-tokenstatus-'));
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
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', reject);
  });
}

const request = (socket, event, data = {}) => socket.timeout(3000).emitWithAck(event, data);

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

/** Collect every event of a type for a while (to assert something was NOT received). */
function collect(socket, event) {
  const seen = [];
  const fn = (d) => seen.push(d);
  socket.on(event, fn);
  return { seen, stop: () => socket.off(event, fn) };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function setup() {
  const res = await fetch(`${srv.url}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomName: 'Status Test', playerName: 'DM' }),
  });
  const { room, key: gmKey } = await res.json();
  const gm = await client();
  await request(gm, 'room:join', { code: room.code, name: 'DM', key: gmKey });
  await request(gm, 'room:sync');
  const alice = await client();
  const aJoin = await request(alice, 'room:join', { code: room.code, name: 'Alice' });
  await request(alice, 'room:sync');
  const bob = await client();
  const bJoin = await request(bob, 'room:join', { code: room.code, name: 'Bob' });
  await request(bob, 'room:sync');
  return { room, gm, alice, bob, aliceId: aJoin.me.id, bobId: bJoin.me.id, aliceKey: aJoin.key };
}

test('applyDelta: temp HP absorbs damage first, healing capped at max, floor at 0', () => {
  const s = { hp: 10, max: 20, temp: 5 };
  assert.deepEqual(applyDelta(s, -3), { hp: 10, max: 20, temp: 2 });
  assert.deepEqual(applyDelta(s, -8), { hp: 7, max: 20, temp: 0 });
  assert.deepEqual(applyDelta(s, -100), { hp: 0, max: 20, temp: 0 });
  assert.deepEqual(applyDelta(s, 50), { hp: 20, max: 20, temp: 5 });
  assert.deepEqual(applyDelta({ hp: 3, max: 0, temp: 0 }, 4), { hp: 7, max: 0, temp: 0 });
});

test('parseQuick and condition list parity between client and server', () => {
  assert.deepEqual(parseQuick('-7'), { delta: -7 });
  assert.deepEqual(parseQuick('7'), { delta: -7 });
  assert.deepEqual(parseQuick(' +5 '), { delta: 5 });
  assert.deepEqual(parseQuick('=12'), { set: 12 });
  assert.deepEqual(parseQuick('−4'), { delta: -4 });
  for (const bad of ['', 'abc', '5d6', '--3', '+-1', '1234567']) assert.equal(parseQuick(bad), null, bad);
  assert.ok(CONDITIONS.length >= 14);
  assert.deepEqual(CLIENT_CONDITIONS.map((c) => c.key), CONDITIONS);
});

test('GM sets HP; visibility filtered per recipient; adjust; down state', async () => {
  const { room, gm, alice, bob, aliceId } = await setup();
  const tok = await request(gm, 'token:add', { name: 'Goblin', x: 0, y: 0 });
  const id = tok.token.id;

  // Default visibility "owner": a GM-owned token's HP is only visible to the GM.
  const aliceSees = nextEvent(alice, 'tokenstatus:updated', (s) => s.id === id);
  const set = await request(gm, 'tokenstatus:set', { id, max: 7 });
  assert.equal(set.ok, true);
  assert.equal(set.status.hp, 7, 'first max starts at full HP');
  assert.equal(set.status.max, 7);
  const aView = await aliceSees;
  assert.equal(aView.hasHp, false);
  assert.equal('hp' in aView || 'max' in aView || 'temp' in aView, false, 'no HP numbers leak to players');

  // Players cannot edit a token they do not own.
  assert.equal((await request(alice, 'tokenstatus:adjust', { id, delta: -3 })).ok, false);
  assert.equal((await request(alice, 'tokenstatus:condition', { id, condition: 'prone', on: true })).ok, false);
  assert.equal((await request(alice, 'tokenstatus:clear', { id })).ok, false);

  // Show to everyone.
  const bobSees = nextEvent(bob, 'tokenstatus:updated', (s) => s.id === id && s.hasHp);
  assert.equal((await request(gm, 'tokenstatus:set', { id, show: 'all' })).ok, true);
  assert.equal((await bobSees).hp, 7);

  // Temp HP and damage through temp.
  await request(gm, 'tokenstatus:set', { id, temp: 3 });
  const dmg = await request(gm, 'tokenstatus:adjust', { id, delta: -5 });
  assert.deepEqual([dmg.status.hp, dmg.status.temp], [5, 0]);

  // Down at 0 HP — "down" is public even when HP numbers are hidden.
  await request(gm, 'tokenstatus:set', { id, show: 'gm' });
  const bobDown = nextEvent(bob, 'tokenstatus:updated', (s) => s.id === id && s.down);
  await request(gm, 'tokenstatus:adjust', { id, delta: -99 });
  const down = await bobDown;
  assert.equal(down.hasHp, false);
  assert.equal(down.hp, undefined);
  const healed = await request(gm, 'tokenstatus:adjust', { id, delta: 100 });
  assert.equal(healed.status.hp, 7, 'healing capped at max');
  assert.equal(healed.status.down, false);

  // Lowering max clamps current HP.
  assert.equal((await request(gm, 'tokenstatus:set', { id, max: 4 })).status.hp, 4);

  // Hand the token to Alice: with "owner" visibility she now sees HP, Bob does not.
  await request(gm, 'tokenstatus:set', { id, show: 'owner' });
  const aliceNow = nextEvent(alice, 'tokenstatus:updated', (s) => s.id === id && s.hasHp);
  const bobLog = collect(bob, 'tokenstatus:updated');
  await request(gm, 'token:update', { id, ownerId: aliceId });
  assert.equal((await aliceNow).hp, 4);
  await wait(100);
  bobLog.stop();
  assert.ok(bobLog.seen.every((s) => !s.hasHp), 'non-owner never gets HP');

  // Sync snapshot is filtered too.
  const bobState = nextEvent(bob, 'tokenstatus:state');
  await request(bob, 'room:sync');
  const bobSnap = (await bobState).statuses.find((s) => s.id === id);
  assert.equal(bobSnap.hasHp, false);
  assert.equal(bobSnap.hp, undefined);
  void room;
});

test('owners edit their own token; validation; conditions; persistence; cleanup', async () => {
  const { room, gm, alice, bob } = await setup();
  const tok = await request(alice, 'token:add', { name: 'Thalia', x: 10, y: 10 });
  assert.equal(tok.ok, true);
  const id = tok.token.id;

  // Owner can track their own HP (default visibility "owner").
  const own = await request(alice, 'tokenstatus:set', { id, max: 24, hp: 18 });
  assert.equal(own.ok, true);
  assert.deepEqual([own.status.hp, own.status.max], [18, 24]);
  assert.equal((await request(alice, 'tokenstatus:adjust', { id, delta: 4 })).status.hp, 22);
  // ...but not change visibility, and Bob cannot touch it.
  assert.equal((await request(alice, 'tokenstatus:set', { id, show: 'all' })).ok, false);
  assert.equal((await request(bob, 'tokenstatus:set', { id, hp: 1 })).ok, false);

  // GM hides HP from the owner: owner may no longer edit HP but can still toggle conditions.
  await request(gm, 'tokenstatus:set', { id, show: 'gm' });
  assert.equal((await request(alice, 'tokenstatus:adjust', { id, delta: -1 })).ok, false);
  assert.equal((await request(alice, 'tokenstatus:set', { id, hp: 1 })).ok, false);

  const gmSeesCond = nextEvent(gm, 'tokenstatus:updated', (s) => s.id === id && s.conditions.includes('poisoned'));
  const cond = await request(alice, 'tokenstatus:condition', { id, condition: 'poisoned', on: true });
  assert.equal(cond.ok, true);
  assert.deepEqual(cond.status.conditions, ['poisoned']);
  assert.equal(cond.status.hp, undefined, 'ack is filtered for the sender too');
  await gmSeesCond;
  await request(alice, 'tokenstatus:condition', { id, condition: 'blinded', on: true });
  await request(alice, 'tokenstatus:condition', { id, condition: 'blinded', on: true }); // idempotent
  const off = await request(alice, 'tokenstatus:condition', { id, condition: 'poisoned', on: false });
  assert.deepEqual(off.status.conditions, ['blinded']);
  assert.equal((await request(alice, 'tokenstatus:set', { id, exhaustion: 2 })).status.exhaustion, 2);

  // Validation
  const bad = async (payload) => (await request(gm, 'tokenstatus:set', { id, ...payload })).ok;
  assert.equal(await bad({ hp: 'lots' }), false);
  assert.equal(await bad({ show: 'everyone<script>' }), false);
  assert.equal(await bad({ conditions: ['blinded', 'on-fire'] }), false);
  assert.equal(await bad({ conditions: 'blinded' }), false);
  assert.equal((await request(gm, 'tokenstatus:condition', { id, condition: '__proto__', on: true })).ok, false);
  assert.equal((await request(gm, 'tokenstatus:adjust', { id, delta: 'NaN' })).ok, false);
  assert.equal((await request(gm, 'tokenstatus:set', { id: 'nope', hp: 1 })).ok, false);
  assert.equal((await request(gm, 'tokenstatus:set', { id: '../x', hp: 1 })).ok, false);
  const clamped = await request(gm, 'tokenstatus:set', { id, exhaustion: 99, temp: -5, conditions: ['stunned', 'prone', 'stunned'] });
  assert.equal(clamped.status.exhaustion, 6);
  assert.equal(clamped.status.temp, 0);
  assert.deepEqual(clamped.status.conditions, ['prone', 'stunned'], 'canonical order, no duplicates');

  // Persistence: close() flushes room state; restart on the same data dir and resync.
  await srv.close();
  for (const c of clients.splice(0)) c.disconnect();
  srv = await startServer({ port: 0, host: '127.0.0.1', dataDir, log: quiet });
  const gm2 = await client();
  // Rejoining as a fresh player is enough to read public status (conditions).
  await request(gm2, 'room:join', { code: room.code, name: 'Viewer' });
  const snap = nextEvent(gm2, 'tokenstatus:state');
  await request(gm2, 'room:sync');
  const restored = (await snap).statuses.find((s) => s.id === id);
  assert.ok(restored, 'status persisted');
  assert.deepEqual(restored.conditions, ['prone', 'stunned']);
  assert.equal(restored.exhaustion, 6);
  assert.equal(restored.hasHp, false);
});

test('status is removed with its token and cleared by the GM', async () => {
  const { gm, bob } = await setup();
  const a = (await request(gm, 'token:add', { name: 'Orc', x: 0, y: 0 })).token.id;
  const b = (await request(gm, 'token:add', { name: 'Ogre', x: 0, y: 0 })).token.id;
  await request(gm, 'tokenstatus:set', { id: a, max: 15, conditions: ['prone'] });
  await request(gm, 'tokenstatus:set', { id: b, max: 59 });

  const cleared = nextEvent(bob, 'tokenstatus:removed', (d) => d.id === b);
  assert.equal((await request(gm, 'tokenstatus:clear', { id: b })).ok, true);
  await cleared;

  await request(gm, 'token:remove', { id: a });
  const snap = nextEvent(gm, 'tokenstatus:state');
  await request(gm, 'room:sync');
  assert.deepEqual((await snap).statuses, []);
});
