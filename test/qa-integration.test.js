// QA: cross-module integration tests. Per-feature suites test each module on
// its own; these drive several modules at once the way a real session does
// (scenes + fog + layers + compendium + sheets + initiative + draw + measure +
// journal + chat) and record EVERY event a player receives.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';

const quiet = { log() {}, info() {}, warn() {}, error() {} };
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
let srv;
let dataDir;
const clients = [];

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-qa-'));
  srv = await startServer({ port: 0, host: '127.0.0.1', dataDir, log: quiet });
});

after(async () => {
  for (const c of clients) c.disconnect();
  await srv?.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function client(url = srv.url) {
  const socket = connect(url, { transports: ['websocket'], forceNew: true, reconnection: false });
  clients.push(socket);
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', reject);
  });
}

const request = (socket, event, data = {}) => socket.timeout(3000).emitWithAck(event, data);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Record every event a socket receives. */
function record(socket) {
  const log = [];
  socket.onAny((event, data) => log.push({ event, data }));
  return { log, text: () => JSON.stringify(log) };
}

async function createRoom(url = srv.url) {
  const res = await fetch(`${url}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomName: 'QA Table', playerName: 'DM' }),
  });
  return res.json();
}

async function join(code, name, key, url = srv.url) {
  const s = await client(url);
  const rec = record(s);
  const j = await request(s, 'room:join', { code, name, key });
  assert.equal(j.ok, true, j.error);
  await request(s, 'room:sync');
  return { socket: s, rec, id: j.me.id, key: j.key ?? key, me: j.me };
}

async function upload(url, code, key, name, activate) {
  const form = new FormData();
  form.append('file', new Blob([PNG], { type: 'image/png' }), 'map.png');
  form.append('name', name);
  if (activate !== undefined) form.append('activate', String(activate));
  const res = await fetch(`${url}/api/rooms/${code}/maps`, { method: 'POST', headers: { 'X-Player-Key': key }, body: form });
  const body = await res.json();
  assert.equal(body.ok, true, body.error);
  return body.map;
}

test('a GM prepping a secret scene leaks nothing to players, live, on reload or after a restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-qa-session-'));
  let s = await startServer({ port: 0, host: '127.0.0.1', dataDir: dir, log: quiet });
  try {
    const { room, key: gmKey } = await createRoom(s.url);
    const gm = await join(room.code, 'DM', gmKey, s.url);
    const main = await upload(s.url, room.code, gmKey, 'Crypt Entrance', true);
    const secret = await upload(s.url, room.code, gmKey, 'SECRETSCENE Lair', false); // GM now previews it
    const alice = await join(room.code, 'Alice', undefined, s.url);
    const bob = await join(room.code, 'Bob', undefined, s.url);

    // Players set up on the main scene.
    const at = await request(alice.socket, 'token:add', { name: 'Alice', x: 35, y: 35 });
    const sheet = await request(alice.socket, 'sheets:create', { name: 'Alice the Bold' });
    assert.equal((await request(alice.socket, 'sheetlink:link', { tokenId: at.token.id, sheetId: sheet.sheet.id })).ok, true);

    // GM preps the secret scene: monsters, fog, scale, drawings, templates, pins, a public NPC sheet.
    const goblin = (await (await fetch(`${s.url}/api/compendium/srd`)).json()).monsters.find((m) => m.name === 'Goblin').id;
    const spawned = await request(gm.socket, 'compendium:spawn', { id: goblin, x: 300, y: 300, count: 2, layer: 'tokens', hidden: false });
    assert.equal(spawned.ok, true, spawned.error);
    for (const t of spawned.tokens) assert.equal((await request(gm.socket, 'token:update', { id: t.id, name: 'SECRETGOB' })).ok, true);
    const npc = await request(gm.socket, 'sheets:create', { name: 'SECRETNPC Boss', private: true });
    assert.equal((await request(gm.socket, 'sheetlink:link', { tokenId: spawned.tokens[0].id, sheetId: npc.sheet.id })).ok, true);
    assert.equal((await request(gm.socket, 'tokenstatus:set', { id: spawned.tokens[1].id, show: 'all', max: 7 })).ok, true);
    assert.equal((await request(gm.socket, 'fog:op', { mapId: secret.id, op: { t: 'rect', m: 'r', x: 0, y: 0, w: 500, h: 500 } })).ok, true);
    assert.equal((await request(gm.socket, 'measure:settings', { feetPerSquare: 10 })).ok, true);
    assert.equal((await request(gm.socket, 'measure:template:add', { shape: 'sphere', x: 300, y: 300, size: 20, label: 'SECRETAOE' })).ok, true);
    assert.equal((await request(gm.socket, 'measure:ruler', { points: [[0, 0], [100, 100]] })).ok, true);
    assert.equal((await request(gm.socket, 'draw:add', { drawings: [{ kind: 'text', pts: [100, 100], text: 'SECRETDRAW', color: '#ff0000' }] })).ok, true);
    assert.equal((await request(gm.socket, 'ping:send', { x: 300, y: 300 })).ok, true);
    const entry = await request(gm.socket, 'journal:create', { title: 'Lair notes', text: 'x' });
    assert.equal((await request(gm.socket, 'journal:share', { id: entry.entry.id, vis: 'all' })).ok, true);
    assert.equal((await request(gm.socket, 'journal:pin:add', { entryId: entry.entry.id, x: 300, y: 300 })).ok, true);
    // Combat includes a secret-scene monster.
    assert.equal((await request(gm.socket, 'initiative:start', { tokenIds: [at.token.id, spawned.tokens[1].id] })).ok, true);
    assert.equal((await request(gm.socket, 'initiative:roll', {})).ok, true, 'GM rolls for GM-placed (compendium) monsters');
    assert.equal((await request(gm.socket, 'scene:duplicate', { id: secret.id })).ok, true);
    assert.equal((await request(gm.socket, 'map:rename', { id: secret.id, name: 'SECRETSCENE Lair v2' })).ok, true);
    await wait(150);

    const secrets = ['SECRETSCENE', 'SECRETGOB', 'SECRETNPC', 'SECRETAOE', 'SECRETDRAW', secret.id, spawned.tokens[0].id, spawned.tokens[1].id, npc.sheet.id, main.url];
    const leaks = (text) => secrets.filter((x) => text.includes(x));
    assert.deepEqual(leaks(alice.rec.text()), [], 'live events to Alice');
    assert.deepEqual(leaks(bob.rec.text()), [], 'live events to Bob');
    assert.ok(gm.rec.text().includes('SECRETGOB'), 'sanity: the GM did receive the secret data');

    // Reload: a fresh socket with Alice's key.
    const alice2 = await join(room.code, 'Alice', alice.key, s.url);
    await wait(100);
    assert.deepEqual(leaks(alice2.rec.text()), [], 'snapshot on reload');
    assert.ok(alice2.rec.text().includes(at.token.id), 'sanity: Alice still gets her own token');

    // Restart the server, then everyone re-joins.
    for (const c of [gm, alice, bob, alice2]) c.socket.disconnect();
    await s.close();
    s = await startServer({ port: 0, host: '127.0.0.1', dataDir: dir, log: quiet });
    const bob2 = await join(room.code, 'Bob', bob.key, s.url);
    await wait(100);
    assert.deepEqual(leaks(bob2.rec.text()), [], 'snapshot after a restart');
    assert.ok(bob2.rec.text().includes('Crypt Entrance'), 'sanity: Bob is still on the main scene');
    bob2.socket.disconnect();
  } finally {
    await s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('initiative "Roll NPCs" rolls for monsters a GM placed through services.tokens.add (compendium)', async () => {
  const { room, key: gmKey } = await createRoom();
  const gm = await join(room.code, 'DM', gmKey);
  await upload(srv.url, room.code, gmKey, 'Map', true);
  const alice = await join(room.code, 'Alice');
  const at = await request(alice.socket, 'token:add', { name: 'Alice', x: 35, y: 35 });
  const goblin = (await (await fetch(`${srv.url}/api/compendium/srd`)).json()).monsters.find((m) => m.name === 'Goblin').id;
  const spawned = await request(gm.socket, 'compendium:spawn', { id: goblin, x: 300, y: 300, count: 2 });
  assert.equal(spawned.ok, true, spawned.error);
  const ids = [at.token.id, ...spawned.tokens.map((t) => t.id)];
  assert.equal((await request(gm.socket, 'initiative:start', { tokenIds: ids })).ok, true);
  const res = await request(gm.socket, 'initiative:roll', {});
  assert.equal(res.ok, true, res.error);
  assert.equal(res.rolls.length, 2, 'both goblins rolled, the player character did not');
  // Still secret: no chat message, and the player's token is the player's to roll.
  const roll = await request(alice.socket, 'initiative:roll', {});
  assert.equal(roll.ok, true, roll.error);
  assert.equal(roll.rolls.length, 1);
  await wait(50);
  assert.equal(alice.rec.text().includes('Initiative · Goblin'), false);
});

test('player names are unique per room, so a namesake cannot read whispers', async () => {
  const { room, key: gmKey } = await createRoom();
  const gm = await join(room.code, 'DM', gmKey);
  const borin = await join(room.code, 'Borin');
  const fake = await join(room.code, 'borin');
  assert.equal(fake.me.name, 'borin (2)');
  const dm2 = await join(room.code, 'DM'); // a player may not pass for the GM's name either
  assert.equal(dm2.me.name, 'DM (2)');
  // Rejoining with a key keeps your own name.
  const again = await join(room.code, 'Borin', borin.key);
  assert.equal(again.me.name, 'Borin');
  const sent = await request(gm.socket, 'chat:send', { text: '/w Borin SECRETWHISPER' });
  assert.equal(sent.ok, true, sent.error);
  await wait(50);
  assert.ok(borin.rec.text().includes('SECRETWHISPER'));
  assert.equal(fake.rec.text().includes('SECRETWHISPER'), false, 'the namesake must not get the whisper');
  // The suffixed player is still addressable.
  assert.equal((await request(gm.socket, 'chat:send', { text: '/w borin (2) hello' })).ok, true);
});

test('measure settings sent to players only cover their own scene', async () => {
  const { room, key: gmKey } = await createRoom();
  const gm = await join(room.code, 'DM', gmKey);
  const main = await upload(srv.url, room.code, gmKey, 'Main', true);
  const prep = await upload(srv.url, room.code, gmKey, 'Prep', false); // GM previews it
  assert.equal((await request(gm.socket, 'measure:settings', { feetPerSquare: 10 })).ok, true);
  await request(gm.socket, 'scene:view', { id: null });
  assert.equal((await request(gm.socket, 'measure:settings', { feetPerSquare: 7 })).ok, true);
  const alice = await join(room.code, 'Alice');
  const snap = alice.rec.log.find((e) => e.event === 'measure:state').data;
  assert.deepEqual(Object.keys(snap.settings), [main.id]);
  assert.equal(snap.settings[main.id].feetPerSquare, 7);
  assert.equal(alice.rec.text().includes(prep.id), false);
});

test('room creation is rate limited per client address (behind a proxy)', async () => {
  const create = (ip) =>
    fetch(`${srv.url}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
      body: JSON.stringify({ roomName: 'Spam', playerName: 'X' }),
    });
  const statuses = [];
  for (let i = 0; i < 12; i++) statuses.push((await create('203.0.113.7')).status);
  assert.deepEqual(statuses.slice(0, 10), Array(10).fill(201));
  assert.equal(statuses[11], 429);
  assert.equal((await create('203.0.113.8')).status, 201, 'other clients are not affected');
});

test('token portrait uploads are rate limited per player', async () => {
  const { room, key: gmKey } = await createRoom();
  const alice = await join(room.code, 'Alice');
  void gmKey;
  const statuses = [];
  for (let i = 0; i < 11; i++) {
    const form = new FormData();
    form.append('file', new Blob([PNG], { type: 'image/png' }), 't.png');
    statuses.push((await fetch(`${srv.url}/api/rooms/${room.code}/token-images`, { method: 'POST', headers: { 'X-Player-Key': alice.key }, body: form })).status);
  }
  assert.deepEqual(statuses.slice(0, 10), Array(10).fill(201));
  assert.equal(statuses[10], 429);
});
