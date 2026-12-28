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
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-init-test-'));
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

/** Run a request and wait for the initiative:state it triggers on `watcher`. */
async function withState(watcher, socket, event, data) {
  const next = nextEvent(watcher, 'initiative:state');
  const res = await request(socket, event, data);
  assert.equal(res.ok, true, `${event} failed: ${res.error}`);
  return { res, state: await next };
}

async function setupRoom() {
  const res = await fetch(`${srv.url}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomName: 'Combat Room', playerName: 'GM' }),
  });
  const { room, key } = await res.json();
  const gm = await client();
  assert.equal((await request(gm, 'room:join', { code: room.code, name: 'GM', key })).ok, true);
  const firstState = nextEvent(gm, 'initiative:state');
  await request(gm, 'room:sync');
  assert.deepEqual(await firstState, { active: false, round: 0, turnId: null, entries: [] });

  const player = await client();
  const pJoin = await request(player, 'room:join', { code: room.code, name: 'Thalia' });
  await request(player, 'room:sync');

  const other = await client();
  const oJoin = await request(other, 'room:join', { code: room.code, name: 'Borin' });
  await request(other, 'room:sync');

  const hero = (await request(player, 'token:add', { name: 'Thalia', x: 0, y: 0 })).token;
  const dwarf = (await request(other, 'token:add', { name: 'Borin', x: 70, y: 0 })).token;
  const goblin = (await request(gm, 'token:add', { name: 'Goblin', x: 140, y: 0, ownerId: null })).token;
  const boss = (await request(gm, 'token:add', { name: 'Secret Lich', x: 210, y: 0, ownerId: null })).token;

  return { code: room.code, gmKey: key, gm, player, other, playerKey: pJoin.key, playerId: pJoin.me.id, otherId: oJoin.me.id, hero, dwarf, goblin, boss };
}

test('initiative: full combat flow, permissions, hidden entries and persistence', async () => {
  const r = await setupRoom();
  const { gm, player, other } = r;

  // --- only the GM can start combat; unknown tokens and bad payloads are rejected
  assert.equal((await request(player, 'initiative:start', { tokenIds: [r.hero.id] })).ok, false);
  assert.equal((await request(gm, 'initiative:start', { tokenIds: ['nope'] })).ok, false);
  assert.equal((await request(gm, 'initiative:start', { tokenIds: 'x' })).ok, false);
  assert.equal((await request(gm, 'initiative:start', { tokenIds: ['../evil'] })).ok, false);
  assert.equal((await request(player, 'initiative:roll', {})).error, 'No combat in progress');

  const playerSees = nextEvent(player, 'initiative:state', (s) => s.active);
  const { state: started } = await withState(gm, gm, 'initiative:start', { tokenIds: [r.hero.id, r.dwarf.id, r.goblin.id, r.hero.id] });
  assert.equal(started.active, true);
  assert.equal(started.round, 1);
  assert.equal(started.turnId, null);
  assert.equal(started.entries.length, 3, 'duplicates ignored');
  assert.equal((await playerSees).entries.length, 3);
  assert.equal((await request(gm, 'initiative:start', {})).ok, false, 'cannot start twice');

  // --- GM adds the boss and hides it
  let { state } = await withState(gm, gm, 'initiative:add', { tokenIds: [r.boss.id, r.goblin.id] });
  assert.equal(state.entries.length, 4);
  const bossEntry = state.entries.find((e) => e.tokenId === r.boss.id);
  const goblinEntry = state.entries.find((e) => e.tokenId === r.goblin.id);
  const heroEntry = state.entries.find((e) => e.tokenId === r.hero.id);
  const dwarfEntry = state.entries.find((e) => e.tokenId === r.dwarf.id);
  assert.equal((await request(player, 'initiative:set', { id: bossEntry.id, hidden: true })).ok, false, 'player cannot hide');

  const hiddenForPlayer = nextEvent(player, 'initiative:state');
  ({ state } = await withState(gm, gm, 'initiative:set', { id: bossEntry.id, hidden: true }));
  assert.equal(state.entries.find((e) => e.id === bossEntry.id).hidden, true);
  const pView = await hiddenForPlayer;
  assert.equal(pView.entries.length, 3);
  assert.ok(!JSON.stringify(pView).includes('Secret Lich'), 'hidden monster never sent to players');
  assert.ok(pView.entries.every((e) => !('hidden' in e)));
  // Bonuses are only visible for your own entries.
  assert.ok('mod' in pView.entries.find((e) => e.id === heroEntry.id));
  assert.ok(!('mod' in pView.entries.find((e) => e.id === goblinEntry.id)));

  // --- players roll their own (posted to chat), cannot touch others'
  assert.equal((await request(player, 'initiative:roll', { id: dwarfEntry.id })).ok, false);
  assert.equal((await request(player, 'initiative:set', { id: goblinEntry.id, init: 30 })).ok, false);
  assert.equal((await request(player, 'initiative:set', { id: heroEntry.id, mod: 'lots' })).ok, false);
  const chatRoll = nextEvent(gm, 'chat:message', (m) => m.kind === 'roll');
  const { res: rolled } = await withState(gm, player, 'initiative:roll', { mod: 3 });
  assert.equal(rolled.rolls.length, 1);
  assert.equal(rolled.rolls[0].expression, '1d20+3');
  assert.ok(rolled.rolls[0].total >= 4 && rolled.rolls[0].total <= 23);
  const msg = await chatRoll;
  assert.equal(msg.text, 'Initiative · Thalia');
  assert.equal(msg.author.name, 'Thalia');

  // --- /init chat command
  const chatInit = nextEvent(gm, 'chat:message', (m) => m.kind === 'roll' && m.author?.name === 'Borin');
  const viaChat = await request(other, 'chat:send', { text: '/init -1' });
  assert.equal(viaChat.ok, true);
  assert.equal(viaChat.rolls[0].expression, '1d20-1');
  await chatInit;
  assert.equal((await request(other, 'chat:send', { text: '/init lots' })).ok, false);
  const help = nextEvent(other, 'chat:message', (m) => m.ephemeral);
  await request(other, 'chat:send', { text: '/help' });
  assert.match((await help).text, /\/init/);

  // --- GM rolls NPCs secretly: no chat message, hidden name never leaks
  let leaked = false;
  const watch = (m) => {
    if (JSON.stringify(m).includes('Lich')) leaked = true;
  };
  player.on('chat:message', watch);
  const { res: npc } = await withState(gm, gm, 'initiative:roll', {});
  assert.equal(npc.rolls.length, 2, 'goblin + lich');
  assert.equal((await request(gm, 'initiative:roll', {})).ok, false, 'nothing left to roll');

  // --- set exact values to check sorting + DEX tie-break + manual tie-break
  await withState(gm, gm, 'initiative:set', { id: heroEntry.id, init: 15, mod: 2 });
  await withState(gm, gm, 'initiative:set', { id: dwarfEntry.id, init: 15, mod: 4 });
  await withState(gm, gm, 'initiative:set', { id: goblinEntry.id, init: 12, mod: 1 });
  ({ state } = await withState(gm, gm, 'initiative:set', { id: bossEntry.id, init: 12, mod: 1 }));
  const order = () => state.entries.map((e) => e.id);
  assert.deepEqual(order().slice(0, 2), [dwarfEntry.id, heroEntry.id], 'init desc, then DEX desc');
  // Goblin and boss are an exact tie (12, +1): the GM breaks it by dragging.
  ({ state } = await withState(gm, gm, 'initiative:move', { id: goblinEntry.id, index: 2 }));
  assert.deepEqual(order(), [dwarfEntry.id, heroEntry.id, goblinEntry.id, bossEntry.id]);
  ({ state } = await withState(gm, gm, 'initiative:move', { id: bossEntry.id, index: 2 }));
  assert.deepEqual(order(), [dwarfEntry.id, heroEntry.id, bossEntry.id, goblinEntry.id], 'manual drag');
  assert.equal((await request(player, 'initiative:move', { id: bossEntry.id, index: 0 })).ok, false);
  // Re-sorting keeps the manual order of exact ties.
  ({ state } = await withState(gm, gm, 'initiative:set', { id: heroEntry.id, init: 16 }));
  assert.deepEqual(order(), [heroEntry.id, dwarfEntry.id, bossEntry.id, goblinEntry.id]);
  // Validation clamps out-of-range values.
  ({ state } = await withState(gm, gm, 'initiative:set', { id: heroEntry.id, init: 9999 }));
  assert.equal(state.entries[0].init, 100);
  await withState(gm, gm, 'initiative:set', { id: heroEntry.id, init: 16 });

  // --- turns: begin, next, players may only end their own turn
  assert.equal((await request(player, 'initiative:next')).ok, false, 'not your turn');
  ({ state } = await withState(gm, gm, 'initiative:next'));
  assert.equal(state.turnId, heroEntry.id);
  assert.equal(state.round, 1);
  ({ state } = await withState(gm, player, 'initiative:next')); // Thalia ends her turn
  assert.equal(state.turnId, dwarfEntry.id);
  assert.equal((await request(player, 'initiative:next')).ok, false);
  assert.equal((await request(player, 'initiative:prev')).ok, false, 'prev is GM only');

  // Hidden entry's turn: the player sees no active entry.
  const pTurn = nextEvent(player, 'initiative:state');
  ({ state } = await withState(gm, other, 'initiative:next'));
  assert.equal(state.turnId, bossEntry.id);
  assert.equal((await pTurn).turnId, null);

  ({ state } = await withState(gm, gm, 'initiative:next'));
  assert.equal(state.turnId, goblinEntry.id);
  ({ state } = await withState(gm, gm, 'initiative:next'));
  assert.equal(state.turnId, heroEntry.id);
  assert.equal(state.round, 2, 'wraps into round 2');
  ({ state } = await withState(gm, gm, 'initiative:prev'));
  assert.equal(state.turnId, goblinEntry.id);
  assert.equal(state.round, 1, 'prev wraps back a round');

  // --- removing the active entry passes the turn on; deleted tokens are pruned
  ({ state } = await withState(gm, gm, 'initiative:remove', { id: goblinEntry.id }));
  assert.equal(state.entries.length, 3);
  assert.equal(state.turnId, heroEntry.id);
  const afterRemove = nextEvent(gm, 'initiative:state');
  assert.equal((await request(other, 'token:remove', { id: r.dwarf.id })).ok, true);
  assert.deepEqual((await afterRemove).entries.map((e) => e.id), [heroEntry.id, bossEntry.id], 'pushed on token removal');

  // --- persists across reconnect (fresh socket, same key)
  const again = await client();
  await request(again, 'room:join', { code: r.code, name: 'Thalia', key: r.playerKey });
  const resumed = nextEvent(again, 'initiative:state');
  await request(again, 'room:sync');
  const rs = await resumed;
  assert.equal(rs.active, true);
  assert.equal(rs.round, 1);
  assert.equal(rs.turnId, heroEntry.id);
  assert.deepEqual(rs.entries.map((e) => e.name), ['Thalia'], 'hidden boss still filtered');

  // --- end combat clears for everyone
  const pEnd = nextEvent(player, 'initiative:state', (s) => !s.active);
  assert.equal((await request(player, 'initiative:end')).ok, false);
  ({ state } = await withState(gm, gm, 'initiative:end'));
  assert.deepEqual(state, { active: false, round: 0, turnId: null, entries: [] });
  await pEnd;
  player.off('chat:message', watch);
  assert.equal(leaked, false, 'no chat message mentioned the hidden monster');
});

test('initiative: state survives a server restart', async () => {
  const r = await setupRoom();
  await request(r.gm, 'initiative:start', { tokenIds: [r.hero.id, r.goblin.id] });
  await request(r.gm, 'initiative:next');

  for (const c of clients.splice(0)) c.disconnect();
  await srv.close();
  srv = await startServer({ port: 0, host: '127.0.0.1', dataDir, log: quiet });

  const gm = await client();
  await request(gm, 'room:join', { code: r.code, name: 'GM', key: r.gmKey });
  const s = nextEvent(gm, 'initiative:state');
  await request(gm, 'room:sync');
  const st = await s;
  assert.equal(st.active, true);
  assert.equal(st.round, 1);
  assert.equal(st.entries.length, 2);
  assert.ok(st.turnId);
});
