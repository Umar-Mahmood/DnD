// Polish pass: regression tests for the open issues of docs/QA-REPORT.md
// (O1 NPC sheet privacy, O2 downscaled fog view, O3 batched visibility,
// O4 combat banner per scene, O6 GM templates/pings in fog, O9 portrait
// cleanup, O10 chat pruning). O5, O7 and O8 are client-only (layout,
// hit-testing, key handling) and were checked in the browser.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import { historyKeep } from '../server/modules/chat/index.js';

const quiet = { log() {}, info() {}, warn() {}, error() {} };
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
let srv;
let dataDir;
const clients = [];

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-polish-'));
  srv = await startServer({ port: 0, host: '127.0.0.1', dataDir, log: quiet });
});

after(async () => {
  for (const c of clients) c.disconnect();
  await srv?.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const request = (socket, event, data = {}) => socket.timeout(3000).emitWithAck(event, data);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function client() {
  const socket = connect(srv.url, { transports: ['websocket'], forceNew: true, reconnection: false });
  clients.push(socket);
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', reject);
  });
}

async function join(code, name, key) {
  const socket = await client();
  const log = [];
  socket.onAny((event, data) => log.push({ event, data }));
  const j = await request(socket, 'room:join', { code, name, key });
  assert.equal(j.ok, true, j.error);
  await request(socket, 'room:sync');
  return { socket, log, id: j.me.id, key: j.key ?? key, events: (name) => log.filter((e) => e.event === name).map((e) => e.data) };
}

async function table() {
  const res = await fetch(`${srv.url}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomName: 'Polish', playerName: 'DM' }),
  });
  const { room, key } = await res.json();
  const gm = await join(room.code, 'DM', key);
  return { code: room.code, gmKey: key, gm };
}

async function post(url, key, fields, file = PNG) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, String(v));
  form.append('file', new Blob([file], { type: 'image/png' }), 'img.png');
  const res = await fetch(`${srv.url}${url}`, { method: 'POST', headers: { 'X-Player-Key': key }, body: form });
  return { status: res.status, body: await res.json() };
}

const uploadMap = async (code, key, name, activate = true) => {
  const { body } = await post(`/api/rooms/${code}/maps`, key, { name, activate });
  assert.equal(body.ok, true, body.error);
  return body.map;
};

const onDisk = (url) => fs.existsSync(path.join(dataDir, 'uploads', url.replace('/uploads/', '')));

test('O1: owner-less GM sheets are private by default; players stay public; explicit flag wins', async () => {
  const { code, gm } = await table();
  const alice = await join(code, 'Alice');

  const lich = await request(gm.socket, 'sheets:create', { name: 'Lich (boss)' });
  assert.equal(lich.sheet.private, true);
  assert.equal(lich.sheet.ownerId, null);
  assert.equal((await request(alice.socket, 'sheets:get', { id: lich.sheet.id })).ok, false);

  const shop = await request(gm.socket, 'sheets:create', { name: 'Shopkeeper', private: false });
  assert.equal(shop.sheet.private, false);
  assert.equal((await request(alice.socket, 'sheets:get', { id: shop.sheet.id })).ok, true);

  // A GM sheet made for a player, and a player's own sheet: public as before.
  const forAlice = await request(gm.socket, 'sheets:create', { name: 'Gift', ownerId: alice.id });
  assert.equal(forAlice.sheet.private, false);
  const own = await request(alice.socket, 'sheets:create', { name: 'Alice' });
  assert.equal(own.sheet.private, false);

  // The trusted service (compendium / encounter NPC sheets) defaults to private too.
  assert.equal(srv.services.sheets.create(code, { data: { name: 'Goblin' } }).private, true);
  await wait(30);
  const names = alice.events('sheets:upsert').map((e) => e.sheet.name);
  assert.ok(!names.includes('Lich (boss)') && !names.includes('Goblin'), 'private NPC sheets never announced to players');
});

test('O2: a downscaled fog view carries the real map size to players', async () => {
  const { code, gmKey, gm } = await table();
  const map = await uploadMap(code, gmKey, 'Huge');
  const alice = await join(code, 'Alice');

  const up = await post(`/api/rooms/${code}/fog/view`, gmKey, { mapId: map.id, rev: 0, w: 7000, h: 5000 });
  assert.equal(up.status, 201, JSON.stringify(up.body));
  await wait(50);
  const state = alice.events('map:state').at(-1);
  assert.equal(state.active.fogged, true);
  assert.notEqual(state.active.url, map.url, 'players never get the real map');
  assert.equal(state.active.w, 7000);
  assert.equal(state.active.h, 5000);
  // The GM gets the real map without any size override.
  const gmState = gm.events('map:state').at(-1);
  assert.equal(gmState.active.url, map.url);
  assert.equal(gmState.active.w, undefined);

  // A view without a size (small maps, older clients) is drawn at its own size.
  assert.equal((await request(gm.socket, 'fog:op', { mapId: map.id, op: { t: 'rect', m: 'h', x: 0, y: 0, w: 10, h: 10 } })).ok, true);
  assert.equal((await post(`/api/rooms/${code}/fog/view`, gmKey, { mapId: map.id, rev: 1 })).status, 201);
  await wait(50);
  const plain = alice.events('map:state').at(-1).active;
  assert.ok(plain.url && plain.w === undefined && plain.h === undefined);
});

test('O3: a fog reveal sends one tokens:diff (and one tokenstatus:many) per player', async () => {
  const { code, gmKey, gm } = await table();
  const map = await uploadMap(code, gmKey, 'Cave');
  const alice = await join(code, 'Alice');
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await request(gm.socket, 'token:add', { name: `Gob${i}`, x: 100 + i * 70, y: 100 })).token.id);
  for (const id of ids.slice(0, 2)) assert.equal((await request(gm.socket, 'tokenstatus:set', { id, show: 'all', max: 7, hp: 7 })).ok, true);
  await wait(30);
  assert.equal(alice.events('token:added').length, 0, 'tokens in fog stay hidden');
  alice.log.length = 0;

  assert.equal((await request(gm.socket, 'fog:op', { mapId: map.id, op: { t: 'rect', m: 'r', x: 0, y: 0, w: 1000, h: 1000 } })).ok, true);
  await wait(50);
  const diffs = alice.events('tokens:diff');
  assert.equal(diffs.length, 1);
  assert.deepEqual(diffs[0].added.map((t) => t.id).sort(), [...ids].sort());
  assert.deepEqual(diffs[0].removed, []);
  assert.equal(alice.events('token:added').length, 0);
  const many = alice.events('tokenstatus:many');
  assert.equal(many.length, 1);
  assert.equal(many[0].statuses.length, 2);
  assert.equal(alice.events('tokenstatus:updated').length, 0);
  const order = alice.log.map((e) => e.event);
  assert.ok(order.indexOf('tokens:diff') < order.indexOf('tokenstatus:many'), 'tokens arrive before their status');

  // Hiding them again: one diff with the removals.
  alice.log.length = 0;
  assert.equal((await request(gm.socket, 'fog:reset', { mapId: map.id })).ok, true);
  await wait(50);
  const back = alice.events('tokens:diff');
  assert.equal(back.length, 1);
  assert.deepEqual([...back[0].removed].sort(), [...ids].sort());
  assert.equal(alice.events('token:removed').length, 0);
});

test('O4: players on another scene than the fight are told the combat is elsewhere', async () => {
  const { code, gmKey, gm } = await table();
  const arena = await uploadMap(code, gmKey, 'Arena');
  const alice = await join(code, 'Alice');
  assert.equal((await request(gm.socket, 'fog:enable', { mapId: arena.id, enabled: false })).ok, true);
  const tok = (await request(alice.socket, 'token:add', { name: 'Alice', x: 35, y: 35 })).token;
  assert.equal((await request(gm.socket, 'initiative:start', { tokenIds: [tok.id] })).ok, true);
  await wait(30);
  assert.equal(alice.events('initiative:state').at(-1).elsewhere, false);

  const town = await uploadMap(code, gmKey, 'Town', false);
  assert.equal((await request(gm.socket, 'scene:move', { id: town.id })).ok, true);
  await wait(50);
  const st = alice.events('initiative:state').at(-1);
  assert.equal(st.active, true);
  assert.equal(st.elsewhere, true);
  assert.equal(gm.events('initiative:state').at(-1).elsewhere, undefined, 'the GM always gets the full tracker');

  assert.equal((await request(gm.socket, 'scene:move', { id: arena.id })).ok, true);
  await wait(50);
  assert.equal(alice.events('initiative:state').at(-1).elsewhere, false);
});

test('O6: GM templates and pings inside fog are kept from players', async () => {
  const { code, gmKey, gm } = await table();
  const map = await uploadMap(code, gmKey, 'Dungeon');
  const alice = await join(code, 'Alice');
  assert.equal((await request(gm.socket, 'fog:op', { mapId: map.id, op: { t: 'rect', m: 'r', x: 0, y: 0, w: 200, h: 200 } })).ok, true);

  const hidden = (await request(gm.socket, 'measure:template:add', { shape: 'sphere', x: 500, y: 500, size: 20, label: 'FOGAOE' })).template;
  const shown = (await request(gm.socket, 'measure:template:add', { shape: 'cone', x: 50, y: 50, size: 15, label: 'OPENAOE' })).template;
  const mine = (await request(alice.socket, 'measure:template:add', { shape: 'line', x: 600, y: 600, size: 30 })).template;
  assert.equal((await request(gm.socket, 'ping:send', { x: 500, y: 500 })).ok, true);
  assert.equal((await request(gm.socket, 'ping:send', { x: 60, y: 60 })).ok, true);
  assert.equal((await request(gm.socket, 'ping:laser', { points: [[50, 50], [500, 500]] })).ok, true);
  await wait(50);
  const text = () => JSON.stringify(alice.log);
  assert.ok(!text().includes('FOGAOE') && !text().includes(hidden.id), 'fogged GM template not sent');
  assert.ok(text().includes('OPENAOE'), 'revealed GM template is sent');
  assert.deepEqual(alice.events('ping:show').map((p) => [p.x, p.y]), [[60, 60]]);
  const lasers = alice.events('ping:laser');
  assert.equal(lasers.length, 1);
  assert.deepEqual(lasers[0].points, [], 'a laser batch touching fog only ends the trail');
  assert.equal(lasers[0].end, true);
  // The GM's own view still holds the fogged template; reloading players do not get it.
  const gmTemplates = (await request(gm.socket, 'room:sync')) && gm.events('measure:state').at(-1).templates.map((t) => t.id);
  assert.ok(gmTemplates.includes(hidden.id));
  assert.ok(text().includes(mine.id), 'players see their own templates anywhere');

  // Dragging the open template into fog removes it for players.
  alice.log.length = 0;
  assert.equal((await request(gm.socket, 'measure:template:update', { id: shown.id, x: 700, y: 700 })).ok, true);
  await wait(30);
  assert.deepEqual(alice.events('measure:template:removed').map((e) => e.id), [shown.id]);
  assert.equal(alice.events('measure:template:updated').length, 0);

  // Revealing the area brings both GM templates back (per-player template:added diffs, QA O11).
  alice.log.length = 0;
  assert.equal((await request(gm.socket, 'fog:revealAll', { mapId: map.id })).ok, true);
  await wait(150);
  const ids = alice.events('measure:template:added').map((t) => t.id);
  assert.ok(ids.includes(hidden.id) && ids.includes(shown.id));
});

test('O9: unreferenced token portraits are deleted; shared and map images are kept', async () => {
  const { code, gmKey, gm } = await table();
  const map = await uploadMap(code, gmKey, 'Field');
  const img = async () => {
    const r = await post(`/api/rooms/${code}/token-images`, gmKey, {});
    assert.equal(r.status, 201);
    return r.body.url;
  };
  const a = await img();
  const b = await img();
  const t1 = (await request(gm.socket, 'token:add', { name: 'One', image: a })).token;
  const t2 = (await request(gm.socket, 'token:add', { name: 'Two', image: a })).token;
  const t3 = (await request(gm.socket, 'token:add', { name: 'Map pic', image: map.url })).token;

  // Shared portrait: survives until its last token is gone.
  assert.equal((await request(gm.socket, 'token:remove', { id: t1.id })).ok, true);
  assert.ok(onDisk(a));
  // Replacing the image releases the old one.
  assert.equal((await request(gm.socket, 'token:update', { id: t2.id, image: b })).ok, true);
  assert.ok(!onDisk(a), 'replaced portrait deleted');
  assert.equal((await request(gm.socket, 'token:remove', { id: t2.id })).ok, true);
  assert.ok(!onDisk(b), 'removed token portrait deleted');
  // A map image used as a portrait is never deleted by the tokens module.
  assert.equal((await request(gm.socket, 'token:remove', { id: t3.id })).ok, true);
  assert.ok(onDisk(map.url));

  // Never-used uploads go after the grace period.
  const unused = await img();
  assert.equal(srv.services.tokens.sweepImages(code), 0, 'fresh uploads are kept (still being placed)');
  assert.ok(onDisk(unused));
  assert.equal(srv.services.tokens.sweepImages(code, { graceMs: -1000 }), 1);
  await wait(30); // the file is unlinked asynchronously
  assert.ok(!onDisk(unused));
});

test('O10: chat history is pruned to the newest N messages per room', async () => {
  const { code } = await table();
  const other = await table();
  for (let i = 0; i < 30; i++) srv.services.chat.system(code, `msg ${i}`);
  srv.services.chat.system(other.code, 'keep me');
  assert.equal(srv.services.chat.prune(code, 10), 20);
  const left = srv.services.chat.history(code, 100);
  assert.equal(left.length, 10);
  assert.equal(left.at(-1).text, 'msg 29');
  assert.equal(left[0].text, 'msg 20');
  assert.equal(srv.services.chat.history(other.code, 100).length, 1, 'other rooms untouched');

  // Configuration: CHAT_HISTORY_KEEP, never below the scan window (500).
  assert.equal(historyKeep({}), 2000);
  assert.equal(historyKeep({ CHAT_HISTORY_KEEP: '5000' }), 5000);
  assert.equal(historyKeep({ CHAT_HISTORY_KEEP: '10' }), 500);
  assert.equal(historyKeep({ CHAT_HISTORY_KEEP: 'nope' }), 2000);
});
