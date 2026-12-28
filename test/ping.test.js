import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import { PALETTE, defaultColor } from '../server/modules/ping/index.js';

const quiet = { log() {}, info() {}, warn() {}, error() {} };
let srv;
let dataDir;
const clients = [];

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-ping-test-'));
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

/** Collect every `event` a socket receives during `ms`. */
function collect(socket, event, ms) {
  const got = [];
  const h = (d) => got.push(d);
  socket.on(event, h);
  return sleep(ms).then(() => {
    socket.off(event, h);
    return got;
  });
}

/** A room with a GM and one player, both joined and synced. */
async function table() {
  const res = await fetch(`${srv.url}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomName: 'Ping Hall', playerName: 'DM' }),
  });
  const { room, key: gmKey } = await res.json();
  const gm = await client();
  const gmJoin = await request(gm, 'room:join', { code: room.code, name: 'DM', key: gmKey });
  const player = await client();
  const pJoin = await request(player, 'room:join', { code: room.code, name: 'Thalia' });
  const colors = nextEvent(player, 'ping:colors');
  await request(gm, 'room:sync');
  await request(player, 'room:sync');
  return { room, gm, gmMe: gmJoin.me, player, playerMe: pJoin.me, playerKey: pJoin.key, colors: await colors };
}

test('default colours are stable and from the palette', () => {
  assert.equal(defaultColor('abc'), defaultColor('abc'));
  for (const id of ['a', 'player-1', 'XyZ_123', '']) assert.ok(PALETTE.includes(defaultColor(id)));
});

test('sync sends resolved colours for every player', async () => {
  const { colors, gmMe, playerMe } = await table();
  assert.equal(colors[gmMe.id], defaultColor(gmMe.id));
  assert.equal(colors[playerMe.id], defaultColor(playerMe.id));
});

test('a ping reaches the others (not the sender) with name and colour', async () => {
  const { gm, player, playerMe } = await table();
  const seen = nextEvent(gm, 'ping:show');
  const echo = collect(player, 'ping:show', 300);
  const ack = await request(player, 'ping:send', { x: 120.5, y: '80', name: '<img src=x>', color: '#000000' });
  assert.equal(ack.ok, true);
  assert.equal(ack.color, defaultColor(playerMe.id));
  const p = await seen;
  assert.deepEqual(p, { x: 120.5, y: 80, by: playerMe.id, name: 'Thalia', color: defaultColor(playerMe.id), focus: false });
  assert.equal((await echo).length, 0, 'sender socket draws its own ping locally');
});

test('ping input is validated', async () => {
  const { player, gm } = await table();
  assert.equal((await request(player, 'ping:send', { x: 'nope', y: 1 })).ok, false);
  assert.equal((await request(player, 'ping:send', { y: 1 })).ok, false);
  const seen = nextEvent(gm, 'ping:show');
  await request(player, 'ping:send', { x: 1e12, y: -1e12 });
  const p = await seen;
  assert.deepEqual([p.x, p.y], [1e5, -1e5], 'coordinates are clamped');
});

test('only the GM can focus everyone’s view', async () => {
  const { gm, player } = await table();
  const denied = await request(player, 'ping:send', { x: 1, y: 1, focus: true });
  assert.equal(denied.ok, false);
  assert.match(denied.error, /GM/);

  const seen = nextEvent(player, 'ping:show');
  assert.equal((await request(gm, 'ping:send', { x: 300, y: 200, focus: true })).ok, true);
  const p = await seen;
  assert.equal(p.focus, true);
  assert.equal(p.name, 'DM');
});

test('pings are rate limited to 5/sec per player, across all their sockets', async () => {
  const { room, gm, player, playerKey } = await table();
  const second = await client();
  await request(second, 'room:join', { code: room.code, name: 'Thalia', key: playerKey });

  const received = collect(gm, 'ping:show', 400);
  const acks = [];
  for (let i = 0; i < 8; i++) acks.push(await request(i % 2 ? second : player, 'ping:send', { x: i, y: i }));
  const ok = acks.filter((a) => a.ok).length;
  assert.equal(ok, 5, 'burst capped at 5 even when split over two tabs');
  assert.match(acks.find((a) => !a.ok).error, /too many pings|too fast/i);
  assert.equal((await received).length, 5);

  await sleep(450); // ~2 tokens refill
  assert.equal((await request(player, 'ping:send', { x: 0, y: 0 })).ok, true);
});

test('laser batches are validated, clamped, truncated and relayed', async () => {
  const { gm, player, playerMe } = await table();
  assert.equal((await request(player, 'ping:laser', { points: 'nope' })).ok, false);
  assert.equal((await request(player, 'ping:laser', { points: [[1, 2, 3]] })).ok, false);
  assert.equal((await request(player, 'ping:laser', { points: [['a', 1]] })).ok, false);

  const seen = nextEvent(gm, 'ping:laser');
  const many = Array.from({ length: 100 }, (_, i) => [i, 2e6]);
  assert.equal((await request(player, 'ping:laser', { points: many })).ok, true);
  const batch = await seen;
  assert.equal(batch.by, playerMe.id);
  assert.equal(batch.points.length, 40);
  assert.deepEqual(batch.points[3], [3, 1e5]);
  assert.equal(batch.end, false);

  const ended = nextEvent(gm, 'ping:laser', (d) => d.end);
  await request(player, 'ping:laser', { points: [], end: true });
  assert.deepEqual((await ended).points, []);

  // An empty non-final batch is a no-op, not a broadcast.
  const nothing = collect(gm, 'ping:laser', 200);
  await request(player, 'ping:laser', { points: [] });
  assert.equal((await nothing).length, 0);
});

test('players can choose a pointer colour; it is broadcast, persisted and used for pings', async () => {
  const { room, gm, player, playerMe, playerKey } = await table();
  assert.equal((await request(player, 'ping:color', { color: 'red; background:url(x)' })).ok, false);

  const update = nextEvent(gm, 'ping:colors', (m) => m[playerMe.id] === '#123abc');
  const ack = await request(player, 'ping:color', { color: '#123ABC' });
  assert.equal(ack.ok, true);
  assert.equal(ack.color, '#123abc');
  await update;

  const seen = nextEvent(gm, 'ping:show');
  await request(player, 'ping:send', { x: 5, y: 5 });
  assert.equal((await seen).color, '#123abc');

  // A reconnecting tab gets the saved colour on sync.
  const again = await client();
  await request(again, 'room:join', { code: room.code, name: 'Thalia', key: playerKey });
  const colors = nextEvent(again, 'ping:colors');
  await request(again, 'room:sync');
  assert.equal((await colors)[playerMe.id], '#123abc');
});

test('ping events require joining a room', async () => {
  const stranger = await client();
  assert.equal((await request(stranger, 'ping:send', { x: 1, y: 1 })).ok, false);
  assert.equal((await request(stranger, 'ping:laser', { points: [[1, 1]] })).ok, false);
  assert.equal((await request(stranger, 'ping:color', { color: '#ffffff' })).ok, false);
});
