// F-007 GM layer & hidden tokens: server-side filtering, reveal, locks, and the
// cross-module leak tests (tokenstatus HP, initiative entries, fog interplay).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';

const quiet = { log() {}, info() {}, warn() {}, error() {} };
let srv;
let dataDir;
const clients = [];

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-layers-'));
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
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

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

/** Record every event a socket receives, in order. */
function record(socket) {
  const log = [];
  const fn = (event, data) => log.push({ event, data });
  socket.onAny(fn);
  return { log, stop: () => socket.offAny(fn), has: (needle) => JSON.stringify(log).includes(needle) };
}

async function setup({ players = 1 } = {}) {
  const res = await fetch(`${srv.url}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomName: 'Layers Test', playerName: 'DM' }),
  });
  const { room, key: gmKey } = await res.json();
  const gm = await client();
  await request(gm, 'room:join', { code: room.code, name: 'DM', key: gmKey });
  await request(gm, 'room:sync');
  const out = { room, gm, gmKey, players: [] };
  for (let i = 0; i < players; i++) {
    const s = await client();
    const j = await request(s, 'room:join', { code: room.code, name: `P${i}` });
    await request(s, 'room:sync');
    out.players.push({ socket: s, id: j.me.id, key: j.key });
  }
  return out;
}

async function resync(code, key, name = 'P') {
  const s = await client();
  await request(s, 'room:join', { code, name, key });
  const snaps = {};
  const want = ['tokens:state', 'tokenstatus:state', 'initiative:state', 'layers:state'];
  const got = Promise.all(want.map((e) => nextEvent(s, e).then((d) => (snaps[e] = d))));
  await request(s, 'room:sync');
  await got;
  return { socket: s, snaps };
}

const add = (gm, data) => request(gm, 'token:add', { name: 'Tok', x: 100, y: 100, size: 1, ...data });

test('GM-layer and hidden tokens are never sent to players (live and on sync)', async () => {
  const { room, gm, players: [alice] } = await setup();
  const rec = record(alice.socket);

  const lurker = await add(gm, { name: 'Lurker', layer: 'gm' });
  assert.equal(lurker.ok, true);
  assert.equal(lurker.token.layer, 'gm');
  const ghost = await add(gm, { name: 'Ghost', hidden: true });
  assert.equal(ghost.token.hidden, true);
  assert.equal(ghost.token.layer, 'tokens');
  const goblin = await add(gm, { name: 'Goblin' });
  await nextEvent(alice.socket, 'token:added', (t) => t.id === goblin.token.id);

  assert.equal(rec.has(lurker.token.id), false, 'GM-layer token id leaked');
  assert.equal(rec.has(ghost.token.id), false, 'hidden token id leaked');
  assert.equal(rec.has('Lurker') || rec.has('Ghost'), false);

  // GM moves and updates hidden tokens: still nothing for players.
  await request(gm, 'token:move', { id: lurker.token.id, x: 300, y: 300 });
  await request(gm, 'token:update', { id: ghost.token.id, name: 'Ghost King' });
  await request(gm, 'token:remove', { id: ghost.token.id });
  await wait(60);
  assert.equal(rec.has(lurker.token.id) || rec.has(ghost.token.id), false, 'move/update/remove of a hidden token leaked');

  // Fresh sync: filtered snapshot. GM sees everything.
  const { snaps } = await resync(room.code, alice.key, 'P0');
  assert.deepEqual(snaps['tokens:state'].tokens.map((t) => t.name), ['Goblin']);
  const gmSync = nextEvent(gm, 'tokens:state');
  await request(gm, 'room:sync');
  assert.deepEqual((await gmSync).tokens.map((t) => t.name).sort(), ['Goblin', 'Lurker']);
  rec.stop();
});

test('players cannot stage hidden tokens or use layer events; input is validated', async () => {
  const { gm, players: [alice] } = await setup();
  const own = await add(alice.socket, { name: 'Mine', layer: 'gm', hidden: true });
  assert.equal(own.ok, true);
  assert.equal(own.token.layer, 'tokens', 'players cannot choose a layer');
  assert.equal(own.token.hidden, false, 'players cannot hide tokens');

  for (const [ev, data] of [
    ['layers:set', { ids: [own.token.id], layer: 'gm' }],
    ['layers:hide', { ids: [own.token.id], hidden: true }],
    ['layers:reveal', { ids: [own.token.id] }],
    ['layers:lock', { layer: 'tokens', locked: true }],
  ]) {
    const r = await request(alice.socket, ev, data);
    assert.equal(r.ok, false, `${ev} must be GM only`);
  }

  assert.equal((await add(gm, { layer: 'basement' })).ok, false);
  assert.equal((await request(gm, 'layers:set', { ids: [own.token.id], layer: 'sky' })).ok, false);
  assert.equal((await request(gm, 'layers:set', { ids: [], layer: 'gm' })).ok, false);
  assert.equal((await request(gm, 'layers:set', { ids: 'x', layer: 'gm' })).ok, false);
  assert.equal((await request(gm, 'layers:set', { ids: Array.from({ length: 501 }, (_, i) => `t_${i}`), layer: 'gm' })).ok, false);
  assert.equal((await request(gm, 'layers:set', { ids: ['t_nope'], layer: 'gm' })).ok, false);
  assert.equal((await request(gm, 'layers:lock', { layer: '__proto__', locked: true })).ok, false);
  // Unknown ids fail the whole batch before anything changes.
  assert.equal((await request(gm, 'layers:set', { ids: [own.token.id, 't_nope'], layer: 'gm' })).ok, false);
  const snap = nextEvent(gm, 'tokens:state');
  await request(gm, 'room:sync');
  assert.equal((await snap).tokens.find((t) => t.id === own.token.id).layer, 'tokens');
});

test('moving to the GM layer removes the token for players, even its owner', async () => {
  const { gm, players: [alice, bob] } = await setup({ players: 2 });
  const hero = await add(gm, { name: 'Hero', ownerId: alice.id });
  await nextEvent(bob.socket, 'token:added', (t) => t.id === hero.token.id);

  const goneA = nextEvent(alice.socket, 'token:removed', (d) => d.id === hero.token.id);
  const goneB = nextEvent(bob.socket, 'token:removed', (d) => d.id === hero.token.id);
  const gmSees = nextEvent(gm, 'token:updated', (t) => t.id === hero.token.id && t.layer === 'gm');
  const res = await request(gm, 'layers:set', { ids: [hero.token.id], layer: 'gm' });
  assert.deepEqual(res.tokens, [{ id: hero.token.id, layer: 'gm', hidden: false }]);
  await Promise.all([goneA, goneB, gmSees]);

  // The owner can no longer act on it, and cannot tell it exists.
  const move = await request(alice.socket, 'token:move', { id: hero.token.id, x: 1, y: 1 });
  assert.equal(move.ok, false);
  assert.equal(move.error, 'Token not found');
  assert.equal((await request(alice.socket, 'token:update', { id: hero.token.id, name: 'x' })).error, 'Token not found');
  assert.equal((await request(alice.socket, 'token:remove', { id: hero.token.id })).error, 'Token not found');
  assert.equal((await request(alice.socket, 'tokenstatus:adjust', { id: hero.token.id, delta: -1 })).error, 'Token not found');

  // Map / objects layers are visible to players.
  const back = nextEvent(bob.socket, 'token:added', (t) => t.id === hero.token.id && t.layer === 'objects');
  await request(gm, 'layers:set', { ids: [hero.token.id], layer: 'objects' });
  await back;
});

test('reveal: players get a reveal cue, then the token; hide takes it away again', async () => {
  const { gm, players: [alice] } = await setup();
  const a = await add(gm, { name: 'Assassin', layer: 'gm', hidden: true });
  const b = await add(gm, { name: 'Bandit', hidden: true });

  const rec = record(alice.socket);
  const added = nextEvent(alice.socket, 'token:added', (t) => t.id === b.token.id);
  const res = await request(gm, 'layers:reveal', { ids: [a.token.id, b.token.id] });
  assert.equal(res.ok, true);
  assert.deepEqual(res.tokens.map((t) => [t.layer, t.hidden]), [['tokens', false], ['tokens', false]]);
  await added;
  const names = rec.log.map((x) => x.event);
  const cue = names.indexOf('layers:revealed');
  assert.ok(cue >= 0, 'reveal cue sent');
  assert.deepEqual(rec.log[cue].data.ids.sort(), [a.token.id, b.token.id].sort());
  assert.ok(cue < names.indexOf('token:added'), 'cue arrives before the token');

  // Revealing a token that is already visible sends no cue.
  rec.log.length = 0;
  await request(gm, 'layers:reveal', { ids: [a.token.id] });
  await wait(50);
  assert.equal(rec.log.some((x) => x.event === 'layers:revealed'), false);

  const gone = nextEvent(alice.socket, 'token:removed', (d) => d.id === a.token.id);
  await request(gm, 'layers:hide', { ids: [a.token.id], hidden: true });
  await gone;
  rec.stop();
});

test('locked layers cannot be dragged (by anyone); state is broadcast and persisted', async () => {
  const { room, gm, players: [alice] } = await setup();
  const hero = await add(gm, { name: 'Hero', ownerId: alice.id });
  const crate = await add(gm, { name: 'Crate', layer: 'map' });

  const st = nextEvent(alice.socket, 'layers:state', (s) => s.locked.map === true);
  const res = await request(gm, 'layers:lock', { layer: 'map', locked: true });
  assert.equal(res.locked.map, true);
  await st;

  const blocked = await request(gm, 'token:move', { id: crate.token.id, x: 5, y: 5 });
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /Map layer is locked/);
  assert.equal((await request(alice.socket, 'token:move', { id: hero.token.id, x: 5, y: 5 })).ok, true, 'other layers still move');

  await request(gm, 'layers:lock', { layer: 'tokens', locked: true });
  assert.match((await request(alice.socket, 'token:move', { id: hero.token.id, x: 6, y: 6 })).error, /Tokens layer is locked/);
  // Changing a locked token's layer still works.
  assert.equal((await request(gm, 'layers:set', { ids: [crate.token.id], layer: 'objects' })).ok, true);
  assert.equal((await request(gm, 'token:move', { id: crate.token.id, x: 7, y: 7 })).ok, true);

  const { snaps } = await resync(room.code, alice.key, 'P0');
  assert.deepEqual(snaps['layers:state'].locked, { map: true, objects: false, tokens: true, gm: false });
  await request(gm, 'layers:lock', { layer: 'tokens', locked: false });
  assert.equal((await request(alice.socket, 'token:move', { id: hero.token.id, x: 8, y: 8 })).ok, true);
});

// ---------------------------------------------------------------- leak tests

test('leak: tokenstatus HP with bar visibility "everyone" never reaches players for hidden tokens', async () => {
  const { room, gm, players: [alice] } = await setup();
  const ogre = await add(gm, { name: 'Ogre', layer: 'gm' });
  const rec = record(alice.socket);

  await request(gm, 'tokenstatus:set', { id: ogre.token.id, max: 59, show: 'all', conditions: ['prone'] });
  await request(gm, 'tokenstatus:adjust', { id: ogre.token.id, delta: -7 });
  await request(gm, 'tokenstatus:condition', { id: ogre.token.id, condition: 'poisoned', on: true });
  await wait(60);
  assert.equal(rec.has(ogre.token.id), false, 'status events leaked for a GM-layer token');
  assert.equal(rec.has('52'), false);

  const { snaps } = await resync(room.code, alice.key, 'P0');
  assert.equal(snaps['tokenstatus:state'].statuses.length, 0, 'status leaked in the sync snapshot');

  // Revealed: the token arrives first, then its (now public) status.
  rec.log.length = 0;
  const status = nextEvent(alice.socket, 'tokenstatus:updated', (s) => s.id === ogre.token.id);
  await request(gm, 'layers:reveal', { ids: [ogre.token.id] });
  const s = await status;
  assert.equal(s.hp, 52);
  assert.deepEqual(s.conditions, ['poisoned', 'prone']);
  const order = rec.log.map((x) => x.event);
  assert.ok(order.indexOf('token:added') < order.indexOf('tokenstatus:updated'));

  // Hidden again: further changes stop flowing.
  await request(gm, 'layers:hide', { ids: [ogre.token.id], hidden: true });
  await wait(30);
  rec.log.length = 0;
  await request(gm, 'tokenstatus:adjust', { id: ogre.token.id, delta: -10 });
  await wait(60);
  assert.equal(rec.has(ogre.token.id), false);
  rec.stop();
});

test('leak: initiative entries for hidden tokens are filtered, and follow reveals', async () => {
  const { room, gm, players: [alice] } = await setup();
  const hero = await add(gm, { name: 'Hero', ownerId: alice.id });
  const wolf = await add(gm, { name: 'Wolf', layer: 'gm' });
  const spy = await add(gm, { name: 'Spy', ownerId: alice.id, hidden: true });

  const pState = nextEvent(alice.socket, 'initiative:state', (s) => s.active);
  const gState = nextEvent(gm, 'initiative:state', (s) => s.active);
  await request(gm, 'initiative:start', { tokenIds: [hero.token.id, wolf.token.id, spy.token.id] });
  const [p, g] = await Promise.all([pState, gState]);
  assert.deepEqual(p.entries.map((e) => e.name), ['Hero']);
  assert.equal(JSON.stringify(p).includes(wolf.token.id) || JSON.stringify(p).includes('Spy'), false);
  assert.equal(g.entries.length, 3);
  assert.equal(g.entries.find((e) => e.tokenId === wolf.token.id).hidden, true, 'GM sees the entry flagged hidden');

  // The owner of a hidden token cannot roll for it or learn it exists.
  const spyEntry = g.entries.find((e) => e.tokenId === spy.token.id);
  assert.equal((await request(alice.socket, 'initiative:roll', { id: spyEntry.id })).error, 'Combatant not found');
  assert.equal((await request(alice.socket, 'initiative:set', { id: spyEntry.id, init: 20 })).error, 'Combatant not found');
  const rolled = await request(alice.socket, 'initiative:roll', {});
  assert.equal(rolled.rolls.length, 1, 'only the visible combatant is rolled');

  // While it is the hidden wolf's turn, players see no active entry.
  await request(gm, 'initiative:set', { id: g.entries.find((e) => e.tokenId === wolf.token.id).id, init: 99 });
  await request(gm, 'initiative:set', { id: spyEntry.id, init: -50 });
  const turn = nextEvent(alice.socket, 'initiative:state', (s) => s.round === 1);
  await request(gm, 'initiative:next');
  assert.equal((await turn).turnId, null);

  // Reveal the wolf: its entry appears for players.
  const shown = nextEvent(alice.socket, 'initiative:state', (s) => s.entries.some((e) => e.tokenId === wolf.token.id));
  await request(gm, 'layers:reveal', { ids: [wolf.token.id] });
  const after = await shown;
  assert.ok(after.turnId, 'the wolf is now the visible active entry');
  assert.equal(after.entries.length, 2);

  const { snaps } = await resync(room.code, alice.key, 'P0');
  assert.deepEqual(snaps['initiative:state'].entries.map((e) => e.name).sort(), ['Hero', 'Wolf']);
});

test('leak: fog-hidden tokens do not leak HP or initiative, and status follows when fog lifts', async () => {
  const { room, gm, gmKey, players: [alice] } = await setup();
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
  const form = new FormData();
  form.append('name', 'Crypt');
  form.append('file', new Blob([PNG], { type: 'image/png' }), 'm.png');
  const up = await fetch(`${srv.url}/api/rooms/${room.code}/maps`, { method: 'POST', headers: { 'X-Player-Key': gmKey }, body: form });
  const { map } = await up.json();
  await wait(30);

  const rec = record(alice.socket);
  const zombie = await add(gm, { name: 'Zombie' }); // new maps start fogged
  await request(gm, 'tokenstatus:set', { id: zombie.token.id, max: 22, show: 'all' });
  await request(gm, 'initiative:start', { tokenIds: [zombie.token.id] });
  await wait(60);
  assert.equal(rec.has(zombie.token.id), false, 'a token in fog leaked through tokens/tokenstatus/initiative');

  const status = nextEvent(alice.socket, 'tokenstatus:updated', (s) => s.id === zombie.token.id);
  const init = nextEvent(alice.socket, 'initiative:state', (s) => s.entries.some((e) => e.tokenId === zombie.token.id));
  await request(gm, 'fog:revealAll', { mapId: map.id });
  assert.equal((await status).hp, 22);
  await init;
  rec.stop();
});

test('removing a hidden token does not tell players it existed', async () => {
  const { gm, players: [alice] } = await setup();
  const t = await add(gm, { name: 'Secret', layer: 'gm' });
  const rec = record(alice.socket);
  const gmGone = nextEvent(gm, 'token:removed', (d) => d.id === t.token.id);
  await request(gm, 'token:remove', { id: t.token.id });
  await gmGone;
  await wait(40);
  assert.equal(rec.has(t.token.id), false);
  rec.stop();
});
