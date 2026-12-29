// F-046 Spectator & stream mode. Key properties:
//  - a spectator link resolves the room by itself, can be capped, revoked, and its viewers kicked;
//  - spectators are not players (presence, room_players, backups);
//  - EVERY mutating socket event is refused centrally (enumerated from the handler registry),
//    and spectator keys only work for read-only HTTP;
//  - leak tests: a spectator receives nothing a token-less player would not, and nothing
//    private to any single player (whispers, private rolls, owner-only HP, private
//    journal/handout/sheet, GM layer, a secret scene), live and on (re)sync.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import { READ_ONLY_EVENTS } from '../server/modules/spectator/index.js';
import { parseStreamOptions, streamQuery } from '../public/js/modules/spectator.js';

const quiet = { log() {}, info() {}, warn() {}, error() {}, debug() {} };
let srv;
let dataDir;
const clients = [];

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-spectator-'));
  srv = await startServer({ port: 0, host: '127.0.0.1', dataDir, log: quiet });
});
after(async () => {
  for (const c of clients) c.disconnect();
  await srv.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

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
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const has = (socket, needle) => {
  const text = JSON.stringify(socket.seen);
  return needle instanceof RegExp ? needle.test(text) : text.includes(needle);
};
// A number as a whole JSON value (not a digit run inside a timestamp or an id).
const jsonNumber = (n) => new RegExp(`[:\\[,]${n}[,}\\]]`);
const last = (socket, event) => [...socket.seen].reverse().find((e) => e.event === event)?.data;
async function ok(promise) {
  const res = await promise;
  assert.equal(res.ok, true, res.error);
  return res;
}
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

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
async function uploadMap(code, key, name) {
  const form = new FormData();
  form.append('name', name);
  form.append('file', new Blob([PNG], { type: 'image/png' }), 'map.png');
  const res = await fetch(`${srv.url}/api/rooms/${code}/maps`, { method: 'POST', headers: { 'X-Player-Key': key }, body: form });
  assert.equal(res.status, 201);
  return (await res.json()).map;
}

async function room(names = []) {
  const res = await fetch(`${srv.url}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomName: 'Stream Night', playerName: 'DM' }),
  });
  const { room: r, key: gmKey } = await res.json();
  const gm = await client();
  await ok(request(gm, 'room:join', { code: r.code, name: 'DM', key: gmKey }));
  await ok(request(gm, 'room:sync'));
  const players = {};
  for (const name of names) players[name] = await player(r.code, name);
  return { code: r.code, gm, gmKey, players };
}
async function player(code, name, key) {
  const s = await client();
  const j = await ok(request(s, 'room:join', { code, name, key }));
  await ok(request(s, 'room:sync'));
  s.me = j.me;
  s.key = key ?? j.key;
  return s;
}
async function spectate(token) {
  const s = await client();
  const j = await request(s, 'spectator:join', { token });
  if (!j.ok) return { socket: s, error: j.error };
  await ok(request(s, 'room:sync'));
  s.me = j.me;
  s.room = j.room;
  return { socket: s, res: j };
}
const invite = async (gm, data = {}) => (await ok(request(gm, 'spectator:invite:create', data))).invite;

// ------------------------------------------------------------------ links & presence

test('spectator links: join by token alone, not a player, capped, kicked, revoked', async () => {
  const { code, gm, players: { Alice } } = await room(['Alice']);
  const inv = await invite(gm, { label: 'OBS', max: 1 });
  assert.match(inv.token, /^[A-Za-z0-9_-]{24,64}$/);

  const countSeen = nextEvent(Alice, 'spectator:count', (c) => c.count === 1);
  const gmSeen = nextEvent(gm, 'spectator:state', (s) => s.sessions.length === 1);
  const { socket: s1, res } = await spectate(inv.token);
  assert.equal(res.room.code, code, 'the token names the room');
  assert.equal(res.me.role, 'spectator');
  assert.equal(res.key, undefined, 'no player key for spectators');
  assert.ok(!res.players.some((p) => p.role === 'spectator'), 'spectators are not in the player list');
  await countSeen;
  const st = await gmSeen;
  assert.equal(st.invites[0].watching, 1);

  // Presence never lists spectators; room_players has no row for them.
  const presence = await nextEvent(Alice, 'room:presence', () => true, 300).catch(() => last(Alice, 'room:presence'));
  assert.ok(!(presence ?? []).some((p) => p.role === 'spectator'));
  assert.equal(srv.db.prepare("SELECT COUNT(*) AS n FROM room_players WHERE room_code = ? AND role NOT IN ('gm','player')").get(code).n, 0);
  assert.ok(!srv.rooms.presence(code).some((p) => p.role === 'spectator'));

  // Cap of 1 on this link; a bogus token is refused.
  assert.match((await spectate(inv.token)).error, /full/);
  assert.match((await spectate('x'.repeat(32))).error, /not valid/);

  // Kick: the session is disconnected and told why.
  const sid = st.sessions[0].sid;
  const kicked = nextEvent(s1, 'spectator:kicked');
  const gone = new Promise((r) => s1.once('disconnect', r));
  await ok(request(gm, 'spectator:kick', { sid }));
  await kicked;
  await gone;
  await wait(50);
  assert.equal(srv.services.spectator.sessions(code).length, 0);
  assert.ok(!srv.rooms.getRoom(code).players.has(res.me.id), 'the in-memory viewer goes with its last socket');

  // Revoke: viewers of the link are disconnected and the token stops working.
  const { socket: s2 } = await spectate(inv.token);
  const out = new Promise((r) => s2.once('disconnect', r));
  const rv = await ok(request(gm, 'spectator:invite:revoke', { id: inv.id }));
  assert.equal(rv.kicked, 1);
  await out;
  assert.match((await spectate(inv.token)).error, /not valid/);

  // Only the GM manages links.
  assert.equal((await request(Alice, 'spectator:invite:create', {})).ok, false);
  assert.equal((await request(Alice, 'spectator:director', { on: true, x: 1, y: 1, w: 100 })).ok, false);
});

test('spectator links are deleted with their room and never exported in a backup', async () => {
  const { code, gm, gmKey } = await room();
  const inv = await invite(gm);
  const { socket } = await spectate(inv.token);
  const res = await fetch(`${srv.url}/api/rooms/${code}/backup`, { headers: { 'X-Player-Key': gmKey } });
  assert.equal(res.status, 200);
  const zip = Buffer.from(await res.arrayBuffer()).toString('latin1');
  assert.equal(zip.includes(inv.token), false, 'the spectator token is not in the archive');
  assert.equal(zip.includes('"spectator"') && zip.includes('Spectators'), false, 'the viewer is not exported as a player');
  socket.disconnect();
  gm.disconnect();
  await wait(50);
  assert.equal(srv.rooms.deleteRoom(code, { force: true }), true);
  assert.equal(srv.db.prepare('SELECT COUNT(*) AS n FROM spectator_invites WHERE room_code = ?').get(code).n, 0);
});

// ----------------------------------------------------------------- read-only, centrally

test('every mutating socket event is refused for spectators (enumerated from the registry), HTTP writes too', async () => {
  const { code, gm, gmKey } = await room();
  const inv = await invite(gm);
  const { socket: s } = await spectate(inv.token);
  const allowed = new Set(['room:sync', 'room:leave', ...READ_ONLY_EVENTS]);
  const refused = [];
  for (const [event, { opts }] of srv.rooms.handlers) {
    if (!opts.room || allowed.has(event) || opts.spectator) continue;
    const r = await request(s, event, { id: 'x', ids: ['x'], text: '/r 1d20', expression: '1d20', name: 'X', x: 1, y: 1, mapId: 'm', on: true });
    assert.equal(r.ok, false, `${event} was accepted for a spectator`);
    assert.equal(r.error, 'Spectators can only watch', `${event}: ${r.error}`);
    refused.push(event);
  }
  for (const e of ['token:add', 'token:move', 'chat:send', 'dice:roll', 'ping:send', 'initiative:roll', 'sheets:create', 'journal:create', 'spectator:invite:create', 'spectator:kick']) {
    assert.ok(refused.includes(e), `${e} should be covered`);
  }
  // Read-only events work and are per-viewer.
  await ok(request(s, 'fog:get'));
  // Trusted server-side calls are checked the same way.
  const viewer = srv.rooms.getRoom(code).players.get(s.me.id);
  await assert.rejects(srv.rooms.invoke('chat:send', code, viewer, { text: 'hi' }), /Spectators can only watch/);

  // HTTP: the token authenticates read-only routes only.
  const form = new FormData();
  form.append('file', new Blob([PNG], { type: 'image/png' }), 't.png');
  const up = await fetch(`${srv.url}/api/rooms/${code}/token-images`, { method: 'POST', headers: { 'X-Player-Key': inv.token }, body: form });
  assert.equal(up.status, 403);
  const map = await fetch(`${srv.url}/api/rooms/${code}/maps`, { method: 'POST', headers: { 'X-Player-Key': inv.token }, body: form });
  assert.equal(map.status, 403);
  const read = await fetch(`${srv.url}/api/rooms/${code}/handouts/h_nothing/image`, { headers: { 'X-Player-Key': inv.token } });
  assert.notEqual(read.status, 401, 'a GET with the token is authenticated');
  const bad = await fetch(`${srv.url}/api/rooms/${code}/handouts/h_nothing/image`, { headers: { 'X-Player-Key': 'y'.repeat(32) } });
  assert.equal(bad.status, 401);
  const gmOnly = await fetch(`${srv.url}/api/rooms/${code}/backup`, { headers: { 'X-Player-Key': inv.token } });
  assert.equal(gmOnly.status, 403);
  void gmKey;
});

// -------------------------------------------------------------------------- leaks

test('leaks: a spectator sees what a token-less player sees, and nothing private to anyone', async () => {
  const { code, gm, gmKey, players } = await room(['Alice', 'Bob', 'Zed']);
  const { Alice, Bob, Zed } = players;
  const main = await uploadMap(code, gmKey, 'Main Hall');
  await ok(request(gm, 'fog:enable', { mapId: main.id, enabled: false }));
  const inv = await invite(gm);
  const { socket: S } = await spectate(inv.token);

  const add = async (s, data) => (await ok(request(s, 'token:add', { size: 1, x: 100, y: 100, ...data }))).token;
  const hero = await add(Alice, { name: 'AliceHero', x: 105, y: 105 });
  const rogue = await add(Bob, { name: 'BobRogue', x: 175, y: 105 });
  const lurker = await add(gm, { name: 'SECRET_GMLAYER', layer: 'gm' });
  const ghost = await add(gm, { name: 'SECRET_HIDDEN', hidden: true });
  const goblin = await add(gm, { name: 'PublicGoblin', x: 300, y: 300 });

  // Owner-only HP on Alice's hero, public HP on the goblin.
  await ok(request(gm, 'tokenstatus:set', { id: hero.id, hp: 31, max: 987, show: 'owner' }));
  await ok(request(gm, 'tokenstatus:set', { id: goblin.id, hp: 7, max: 654, show: 'all' }));

  // Chat: every private flavour, plus one public roll.
  const say = (s, text) => ok(request(s, 'chat:send', { text }));
  await say(Alice, '/gmroll 1d20 # SECRET_GMROLL');
  await say(Bob, '/sroll 1d20 # SECRET_SELFROLL');
  await say(Alice, '/broll 1d20 # SECRET_BLINDROLL');
  await say(Alice, '/w Bob SECRET_WHISPER_AB');
  await say(gm, '/w Alice SECRET_WHISPER_GM');
  await say(Alice, '/r 1d20 # PUBLIC_ROLL');
  await say(Zed, 'PUBLIC_CHAT');
  const toSpectators = await request(gm, 'chat:send', { text: '/w Spectators SECRET_TO_SPECTATORS' });
  assert.equal(toSpectators.ok, false, 'spectators cannot be whispered');

  // Journal, handouts, sheets: private to one player or GM-only.
  await ok(request(gm, 'journal:create', { title: 'SECRET_JOURNAL_GM', body: 'x' }));
  await ok(request(gm, 'journal:create', { title: 'SECRET_JOURNAL_ALICE', body: 'x', vis: 'players', players: [Alice.me.id] }));
  await ok(request(Alice, 'journal:create', { title: 'SECRET_JOURNAL_OWN', body: 'x' }));
  await ok(request(gm, 'journal:create', { title: 'PUBLIC_JOURNAL', body: 'x', vis: 'all' }));
  const ho = (await ok(request(gm, 'handouts:create', { title: 'SECRET_HANDOUT', body: 'x' }))).handout;
  await ok(request(gm, 'handouts:share', { id: ho.id, all: false, playerIds: [Alice.me.id] }));
  await ok(request(Alice, 'sheets:create', { name: 'SECRET_SHEET', private: true }));

  // Initiative with a hidden GM-layer combatant.
  await ok(request(gm, 'initiative:start', { tokenIds: [hero.id, rogue.id, lurker.id, goblin.id] }));

  // A secret scene: GM preview + one player moved there; spectators stay on the main scene.
  const crypt = await uploadMap(code, gmKey, 'SECRET_SCENE_MAP');
  await ok(request(gm, 'fog:enable', { mapId: crypt.id, enabled: false }));
  await ok(request(gm, 'scene:view', { id: crypt.id }));
  await add(gm, { name: 'SECRET_SCENE_TOKEN' });
  await ok(request(gm, 'scene:move', { id: crypt.id, playerIds: [Bob.me.id] }));
  await add(Bob, { name: 'SECRET_BOB_ELSEWHERE' });
  await ok(request(gm, 'scene:view', { id: main.id }));
  await wait(150);

  // A spectator who arrives after all of that gets the same, through onSync only.
  const { socket: S2 } = await spectate(inv.token);
  // ...and a reconnecting token-less player, for comparison.
  const Z2 = await player(code, 'Zed', Zed.key);
  await wait(150);

  const secrets = ['SECRET_GMLAYER', 'SECRET_HIDDEN', 'SECRET_GMROLL', 'SECRET_SELFROLL', 'SECRET_BLINDROLL', 'SECRET_WHISPER_AB', 'SECRET_WHISPER_GM',
    'SECRET_TO_SPECTATORS', 'SECRET_JOURNAL_GM', 'SECRET_JOURNAL_ALICE', 'SECRET_JOURNAL_OWN', 'SECRET_HANDOUT', 'SECRET_SHEET',
    'SECRET_SCENE_MAP', 'SECRET_SCENE_TOKEN', 'SECRET_BOB_ELSEWHERE', lurker.id, ghost.id, jsonNumber(987)];
  for (const viewer of [S, S2]) {
    for (const m of secrets) assert.equal(has(viewer, m), false, `spectator received ${m}`);
    assert.equal(has(viewer, 'PUBLIC_ROLL'), true, 'public rolls reach spectators');
    assert.equal(has(viewer, 'PublicGoblin'), true);
    assert.equal(has(viewer, jsonNumber(654)), true, 'public HP reaches spectators');
    assert.equal(has(viewer, crypt.id), false, 'the secret scene id never reaches spectators');
  }
  // Sanity: the comparison player is equally blind, and the GM did see the secrets.
  for (const m of secrets.filter((x) => x !== crypt.id)) assert.equal(has(Z2, m), false, `token-less player received ${m}`);
  assert.equal(has(gm, 'SECRET_GMROLL'), true);

  // Snapshot equality with the token-less player (fresh sync of both).
  const tokensOf = (s) => (last(s, 'tokens:state')?.tokens ?? []).map((t) => t.id).sort();
  assert.deepEqual(tokensOf(S2), tokensOf(Z2), 'same tokens as a token-less player');
  assert.deepEqual(tokensOf(S2).sort(), [hero.id, rogue.id, goblin.id].sort());
  const chatIds = (s) => (last(s, 'chat:history')?.messages ?? last(s, 'chat:history') ?? []).map?.((m) => m.id).sort();
  assert.ok(chatIds(S2)?.length >= 2, 'history arrived');
  assert.deepEqual(chatIds(S2), chatIds(Z2), 'same chat history as a token-less player');
  const init = (s) => JSON.stringify(last(s, 'initiative:state') ?? null);
  assert.equal(last(S2, 'initiative:state')?.entries?.length, 3, 'initiative arrived (3 visible combatants)');
  assert.equal(init(S2), init(Z2), 'same initiative view as a token-less player');
  assert.ok(!init(S2).includes(lurker.id), 'hidden combatant withheld');
  const journalTitles = (s) => JSON.stringify(s.seen.filter((e) => e.event.startsWith('journal')));
  assert.ok(journalTitles(S2).includes('PUBLIC_JOURNAL'), 'public journal entries are part of the shared view');
});

test('leaks with vision: spectators get party vision (players together), never GM walls or unseen tokens', async () => {
  const { code, gm, gmKey, players: { Alice, Bob } } = await room(['Alice', 'Bob']);
  const map = await uploadMap(code, gmKey, 'Dark Keep');
  await ok(request(gm, 'fog:enable', { mapId: map.id, enabled: false }));
  await ok(request(gm, 'lighting:dims', { mapId: map.id, w: 1000, h: 1000 }));
  // Two sealed rooms split at x = 500; a secret door at x = 900 (Bob sees it, as a plain wall)
  // and a wall behind it that nobody can see.
  const walls = await ok(request(gm, 'lighting:walls:add', { mapId: map.id, walls: [{ x1: 500, y1: 0, x2: 500, y2: 1000, t: 'wall' }, { x1: 900, y1: 0, x2: 900, y2: 1000, t: 'secret' }, { x1: 980, y1: 0, x2: 980, y2: 1000, t: 'wall' }] }));
  await ok(request(gm, 'lighting:settings', { mapId: map.id, enabled: true, party: false }));
  const add = async (s, data) => (await ok(request(s, 'token:add', { size: 1, ...data }))).token;
  const a = await add(Alice, { name: 'WestHero', x: 105, y: 105 });
  const b = await add(Bob, { name: 'EastHero', x: 705, y: 105 });
  const westOrc = await add(gm, { name: 'WestOrc', x: 245, y: 385 });
  const eastOrc = await add(gm, { name: 'EastOrc', x: 805, y: 385 });
  const beyond = await add(gm, { name: 'BEYOND_SECRET_WALL', x: 955, y: 500 });
  await wait(100);

  const inv = await invite(gm);
  const { socket: S } = await spectate(inv.token);
  await wait(150);
  const ids = (last(S, 'tokens:state')?.tokens ?? []).map((t) => t.id).sort();
  assert.deepEqual(ids, [a.id, b.id, westOrc.id, eastOrc.id].sort(), 'union of what Alice and Bob see');
  assert.equal(has(S, beyond.id) || has(S, 'BEYOND_SECRET_WALL'), false);
  assert.equal(has(S, walls.ids[2]), false, 'a wall nobody sees is GM data');
  assert.equal(has(S, '"secret"'), false);
  // Alice alone does not see the east orc (so the spectator view is not a single player's private one).
  assert.equal(has(Alice, eastOrc.id), false);
});

// ------------------------------------------------------------------ director camera

test('director camera reaches spectators only, and only on their scene', async () => {
  const { code, gm, gmKey, players: { Alice } } = await room(['Alice']);
  const main = await uploadMap(code, gmKey, 'Main');
  const inv = await invite(gm);
  const { socket: S } = await spectate(inv.token);
  const cam = nextEvent(S, 'spectator:camera', (c) => c.mode === 'director');
  await ok(request(gm, 'spectator:director', { on: true, x: 400, y: 300, w: 1200 }));
  const c = await cam;
  assert.deepEqual([c.x, c.y, c.w, c.mapId], [400, 300, 1200, main.id]);
  assert.equal(has(Alice, 'spectator:camera') || Alice.seen.some((e) => e.event === 'spectator:camera'), false, 'players never get the GM camera');

  // The GM previews another scene: the stream camera pauses instead of following.
  const other = await uploadMap(code, gmKey, 'Preview');
  await ok(request(gm, 'scene:view', { id: other.id }));
  const paused = nextEvent(S, 'spectator:camera', (x) => x.mode === 'off');
  await ok(request(gm, 'spectator:director', { on: true, x: 1, y: 2, w: 300 }));
  assert.equal((await paused).paused, true);
  assert.equal(has(S, other.id), false);
  const off = nextEvent(S, 'spectator:camera', (x) => x.mode === 'off');
  await ok(request(gm, 'spectator:director', { on: false }));
  await off;
});

test('stream URL options parse and round-trip', () => {
  const d = parseStreamOptions('');
  assert.deepEqual(d, { bg: 'solid', overlays: ['init', 'dice', 'turn'], follow: 'auto', pos: 'top', scale: 1, diceSeconds: 7, cells: null });
  const o = parseStreamOptions('?bg=transparent&overlays=dice,bogus&follow=director&pos=bottom&scale=9&dice=1&cells=12');
  assert.deepEqual(o, { bg: 'transparent', overlays: ['dice'], follow: 'director', pos: 'bottom', scale: 3, diceSeconds: 2, cells: 12 });
  assert.equal(parseStreamOptions('?bg=00b140').bg, '#00b140');
  assert.equal(parseStreamOptions('?bg=url(x)').bg, 'solid', 'no CSS injection through bg');
  assert.deepEqual(parseStreamOptions('?overlays=none').overlays, []);
  const q = streamQuery({ bg: '#00b140', follow: 'turn', pos: 'bottom', scale: 1.5, overlays: ['init'] });
  const back = parseStreamOptions(q);
  assert.deepEqual([back.bg, back.follow, back.pos, back.scale, back.overlays], ['#00b140', 'turn', 'bottom', 1.5, ['init']]);
  assert.equal(streamQuery({ bg: 'solid', follow: 'auto', pos: 'top', scale: 1, overlays: ['init', 'dice', 'turn'] }), '');
});
