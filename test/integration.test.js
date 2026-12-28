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
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-test-'));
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

async function http(method, url, { json, form, key } = {}) {
  const headers = {};
  if (key) headers['X-Player-Key'] = key;
  let body;
  if (json) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(json);
  } else if (form) body = form;
  const res = await fetch(srv.url + url, { method, headers, body });
  return { status: res.status, body: await res.json().catch(() => null), res };
}

// 1x1 transparent PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
const pngForm = (bytes = PNG, name = 'map.png') => {
  const form = new FormData();
  form.append('name', 'Goblin Cave');
  form.append('file', new Blob([bytes], { type: 'image/png' }), name);
  return form;
};

test('server boots with all core modules and serves pages', async () => {
  const health = await http('GET', '/api/health');
  assert.equal(health.status, 200);
  for (const m of ['rooms', 'maps', 'tokens', 'dice', 'chat']) assert.ok(health.body.modules.includes(m), `module ${m} loaded`);
  assert.deepEqual(health.body.failed, []);

  for (const page of ['/', '/table.html', '/js/core/app.js', '/js/modules/index.json', '/socket.io/socket.io.js']) {
    const res = await fetch(srv.url + page);
    assert.equal(res.status, 200, page);
  }
  const home = await fetch(srv.url + '/');
  assert.match(home.headers.get('content-security-policy'), /script-src 'self'/);
});

test('full session: create, join, roll, chat, map, tokens, permissions', async () => {
  // --- create room over HTTP
  const created = await http('POST', '/api/rooms', { json: { roomName: '  The <b>Lost</b> Mine ', playerName: 'Dungeon\u0000Master' } });
  assert.equal(created.status, 201);
  const { room, key: gmKey } = created.body;
  assert.match(room.code, /^[A-Z0-9]{6}$/);
  assert.equal(room.name, 'The <b>Lost</b> Mine'); // stored as text; rendered with textContent
  assert.equal(created.body.me.name, 'DungeonMaster'); // control chars stripped
  assert.equal(created.body.me.role, 'gm');

  assert.equal((await http('POST', '/api/rooms', { json: { roomName: '', playerName: 'x' } })).status, 400);
  assert.equal((await http('GET', '/api/rooms/NOPE99')).status, 404);

  // --- GM joins with their key
  const gm = await client();
  const gmJoin = await request(gm, 'room:join', { code: room.code.toLowerCase(), name: 'DM', key: gmKey });
  assert.equal(gmJoin.ok, true);
  assert.equal(gmJoin.me.role, 'gm');
  assert.equal(gmJoin.key, undefined, 'existing identity gets no new key');
  const gmHistory = nextEvent(gm, 'chat:history');
  const gmMap = nextEvent(gm, 'map:state');
  await request(gm, 'room:sync');
  assert.deepEqual(await gmHistory, []);
  assert.equal((await gmMap).active, null);

  // --- unknown room / not joined
  const stranger = await client();
  const bad = await request(stranger, 'room:join', { code: 'ZZZZZZ', name: 'x' });
  assert.deepEqual(bad, { ok: false, error: 'Room not found' });
  assert.equal((await request(stranger, 'chat:send', { text: 'hi' })).ok, false);

  // --- player joins without a key, gets a new identity
  const player = await client();
  const presence = nextEvent(gm, 'room:presence', (list) => list.some((p) => p.name === 'Thalia' && p.online));
  const pJoin = await request(player, 'room:join', { code: room.code, name: '  Thalia  ' });
  assert.equal(pJoin.ok, true);
  assert.equal(pJoin.me.role, 'player');
  assert.equal(typeof pJoin.key, 'string');
  await presence;
  await request(player, 'room:sync');

  // --- dice roll is broadcast to chat with breakdown
  const seenByGm = nextEvent(gm, 'chat:message', (m) => m.kind === 'roll');
  const rolled = await request(player, 'dice:roll', { expression: '2d20kh1+5', label: 'Stealth' });
  assert.equal(rolled.ok, true);
  const msg = await seenByGm;
  assert.equal(msg.author.name, 'Thalia');
  assert.equal(msg.text, 'Stealth');
  assert.equal(msg.roll.terms[0].rolls.length, 2);
  assert.ok(msg.roll.total >= 6 && msg.roll.total <= 25);
  assert.equal(msg.roll.total, rolled.roll.total);

  const badRoll = await request(player, 'dice:roll', { expression: '1d20*2' });
  assert.equal(badRoll.ok, false);
  assert.match(badRoll.error, /Unexpected/);

  // --- chat with /roll command and plain text
  const chatRoll = nextEvent(player, 'chat:message', (m) => m.kind === 'roll' && m.text === 'Ability scores');
  assert.equal((await request(gm, 'chat:send', { text: '/r 4d6dl1 # Ability scores' })).ok, true);
  const abilityRoll = await chatRoll;
  assert.equal(abilityRoll.roll.terms[0].rolls.filter((r) => !r.kept).length, 1);

  const xss = '<img src=x onerror=alert(1)>';
  const textMsg = nextEvent(player, 'chat:message', (m) => m.kind === 'text');
  await request(gm, 'chat:send', { text: xss });
  assert.equal((await textMsg).text, xss, 'text is relayed verbatim; client renders with textContent');
  assert.equal((await request(gm, 'chat:send', { text: '   ' })).ok, false);
  assert.equal((await request(gm, 'chat:send', { text: '/nope' })).ok, false);

  // --- chat history is persisted
  const late = await client();
  await request(late, 'room:join', { code: room.code, name: 'Late' });
  const hist = nextEvent(late, 'chat:history');
  await request(late, 'room:sync');
  assert.equal((await hist).length, 3);

  // --- maps: only the GM may upload / change the grid
  const noKey = await http('POST', `/api/rooms/${room.code}/maps`, { form: pngForm() });
  assert.equal(noKey.status, 401);
  const asPlayer = await http('POST', `/api/rooms/${room.code}/maps`, { form: pngForm(), key: pJoin.key });
  assert.equal(asPlayer.status, 403);
  const notImage = await http('POST', `/api/rooms/${room.code}/maps`, { form: pngForm(Buffer.from('<svg onload=alert(1)>'), 'evil.png'), key: gmKey });
  assert.equal(notImage.status, 415);

  const mapForPlayer = nextEvent(player, 'map:state', (s) => s.active);
  const uploaded = await http('POST', `/api/rooms/${room.code}/maps`, { form: pngForm(), key: gmKey });
  assert.equal(uploaded.status, 201);
  assert.match(uploaded.body.map.url, /^\/uploads\/[A-Za-z0-9_-]+\.png$/);
  const mapState = await mapForPlayer;
  assert.equal(mapState.active.name, 'Goblin Cave');
  const img = await fetch(srv.url + uploaded.body.map.url);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('content-type'), 'image/png');

  assert.deepEqual(await request(player, 'map:grid', { size: 50 }), { ok: false, error: 'Only the GM can do that' });
  const gridUpdate = nextEvent(player, 'map:state', (s) => s.grid.size === 50);
  assert.equal((await request(gm, 'map:grid', { size: 50, snap: false, color: 'javascript:1' })).ok, true);
  const grid = (await gridUpdate).grid;
  assert.equal(grid.snap, false);
  assert.equal(grid.color, '#000000', 'invalid colour ignored');

  // --- tokens: add, move (realtime), permissions
  const added = await request(player, 'token:add', { name: 'Thalia', color: '#ff0000', x: 100, y: 100, image: 'javascript:alert(1)' });
  assert.equal(added.ok, false, 'non-upload image URL rejected');
  const tokenSeen = nextEvent(gm, 'token:added');
  const tok = await request(player, 'token:add', { name: 'Thalia', color: '#ff0000', x: 100, y: 100 });
  assert.equal(tok.ok, true);
  assert.equal(tok.token.mapId, uploaded.body.map.id);
  assert.equal((await tokenSeen).id, tok.token.id);

  const moved = nextEvent(gm, 'token:moved');
  await request(player, 'token:move', { id: tok.token.id, x: 140, y: 175 });
  assert.deepEqual(await moved, { id: tok.token.id, x: 140, y: 175 });

  const gmToken = await request(gm, 'token:add', { name: 'Goblin', x: 0, y: 0 });
  assert.equal((await request(player, 'token:move', { id: gmToken.token.id, x: 5, y: 5 })).ok, false, 'players cannot move GM tokens');
  assert.equal((await request(gm, 'token:move', { id: tok.token.id, x: 70, y: 70 })).ok, true, 'GM can move any token');
  assert.equal((await request(player, 'token:remove', { id: gmToken.token.id })).ok, false);
  assert.equal((await request(gm, 'token:remove', { id: gmToken.token.id })).ok, true);

  // --- state survives a reconnect (in-memory) and is flushed to SQLite
  const again = await client();
  await request(again, 'room:join', { code: room.code, name: 'Thalia', key: pJoin.key });
  const tokState = nextEvent(again, 'tokens:state');
  await request(again, 'room:sync');
  const toks = (await tokState).tokens;
  assert.equal(toks.length, 1);
  assert.deepEqual([toks[0].x, toks[0].y], [70, 70]);
  srv.rooms.flush();
  const row = srv.db.prepare("SELECT json FROM room_state WHERE room_code = ? AND ns = 'tokens'").get(room.code);
  assert.equal(Object.keys(JSON.parse(row.json)).length, 1);

  // --- deleting a map removes its tokens
  const removedTok = nextEvent(player, 'token:removed');
  assert.equal((await request(gm, 'map:remove', { id: uploaded.body.map.id })).ok, true);
  assert.equal((await removedTok).id, tok.token.id);
});
