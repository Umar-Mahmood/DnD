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
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-scenes-'));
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
  // Record everything the socket receives, to prove what it did *not* get.
  socket.seen = [];
  socket.onAny((event, data) => socket.seen.push({ event, data }));
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', reject);
  });
}

const request = (socket, event, data = {}) => socket.timeout(3000).emitWithAck(event, data);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Re-sync and return the first `event` the socket gets back. */
async function synced(socket, event) {
  const got = nextEvent(socket, event);
  await request(socket, 'room:sync');
  return got;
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

// 1x1 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

async function post(url, form, key) {
  const res = await fetch(srv.url + url, { method: 'POST', headers: key ? { 'X-Player-Key': key } : {}, body: form });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function uploadScene(code, key, name, activate) {
  const form = new FormData();
  form.append('name', name);
  if (activate !== undefined) form.append('activate', String(activate));
  form.append('file', new Blob([PNG], { type: 'image/png' }), 'map.png');
  const res = await post(`/api/rooms/${code}/maps`, form, key);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.map;
}

const fileOf = (url) => path.join(dataDir, 'uploads', url.replace('/uploads/', ''));

/** A room with a GM and two players; fog off by default so tokens are plain. Scene A is shown. */
async function table() {
  const res = await fetch(`${srv.url}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomName: 'Scene Hall', playerName: 'DM' }),
  });
  const { room, key: gmKey } = await res.json();
  const gm = await client();
  const gmJoin = await request(gm, 'room:join', { code: room.code, name: 'DM', key: gmKey });
  await request(gm, 'room:sync');
  assert.equal((await request(gm, 'fog:settings', { defaultEnabled: false })).ok, true);
  const p1 = await client();
  const j1 = await request(p1, 'room:join', { code: room.code, name: 'Alice' });
  await request(p1, 'room:sync');
  const p2 = await client();
  const j2 = await request(p2, 'room:join', { code: room.code, name: 'Bram' });
  await request(p2, 'room:sync');
  const a = await uploadScene(room.code, gmKey, 'Tavern', true);
  return { room, gm, gmKey, gmId: gmJoin.me.id, p1, p1Id: j1.me.id, p1Key: j1.key, p2, p2Id: j2.me.id, p2Key: j2.key, a };
}

test('scenes module loads', async () => {
  const health = await (await fetch(`${srv.url}/api/health`)).json();
  assert.ok(health.modules.includes('scenes'));
  assert.deepEqual(health.failed, []);
});

test('the GM preps a scene privately: nothing of it reaches the players', async () => {
  const { room, gm, gmKey, p1, a } = await table();
  await sleep(50);
  p1.seen.length = 0;

  const gmPreview = nextEvent(gm, 'map:state', (s) => s.active?.name === 'Dragon Lair');
  const gmLib = nextEvent(gm, 'map:library', (l) => l.maps.length === 2);
  const b = await uploadScene(room.code, gmKey, 'Dragon Lair', false);
  const gs = await gmPreview;
  assert.equal(gs.preview, true, 'the GM is previewing B');
  const lib = await gmLib;
  assert.equal(lib.activeId, a.id, 'players stay on A');
  assert.equal(lib.viewId, b.id);

  // GM puts a token, a template and pings on B while previewing.
  const { token } = await request(gm, 'token:add', { name: 'Ancient Red Dragon', x: 100, y: 100 });
  assert.equal(token.mapId, b.id, 'tokens land on the scene the GM is looking at');
  const tpl = await request(gm, 'measure:template:add', { shape: 'cone', x: 10, y: 10, size: 60 });
  assert.equal(tpl.template.mapId, b.id);
  assert.equal((await request(gm, 'ping:send', { x: 5, y: 5, focus: true })).ok, true);
  assert.equal((await request(gm, 'measure:ruler', { points: [[0, 0], [70, 0]] })).ok, true);
  await sleep(150);

  const leaked = JSON.stringify(p1.seen);
  for (const secret of ['Dragon Lair', b.id, b.url, token.id, 'Ancient Red Dragon', tpl.template.id]) {
    assert.equal(leaked.includes(secret), false, `player must not receive ${secret}`);
  }
  assert.ok(!p1.seen.some((e) => e.event === 'ping:show' || e.event === 'measure:ruler'), 'no pings or rulers from another scene');

  // A fresh sync for the player still knows nothing about B.
  p1.seen.length = 0;
  await request(p1, 'room:sync');
  await sleep(50);
  const synced = JSON.stringify(p1.seen);
  assert.equal(synced.includes(b.id), false);
  assert.equal(synced.includes('Ancient Red Dragon'), false);
  const ms = p1.seen.find((e) => e.event === 'map:state').data;
  assert.equal(ms.active.id, a.id);
  assert.equal('preview' in ms, false, 'players get no GM-only fields');

  // Back to the players' scene.
  const back = nextEvent(gm, 'map:state', (s) => s.active?.id === a.id);
  assert.deepEqual(await request(gm, 'scene:view', { id: null }), { ok: true, viewId: a.id });
  assert.equal((await back).preview, false);
});

test('scene events are GM only and validated', async () => {
  const { room, gm, gmKey, p1, p1Id, p1Key, gmId, a } = await table();
  for (const [event, data] of [
    ['scene:view', { id: a.id }],
    ['scene:move', { id: a.id }],
    ['scene:duplicate', { id: a.id }],
    ['scene:reorder', { ids: [a.id] }],
  ]) {
    assert.deepEqual(await request(p1, event, data), { ok: false, error: 'Only the GM can do that' }, event);
  }
  assert.equal((await request(gm, 'scene:view', { id: 'nope' })).ok, false);
  assert.equal((await request(gm, 'scene:view', { id: '<script>' })).error, 'Invalid scene id');
  assert.equal((await request(gm, 'scene:move', { id: a.id, playerIds: ['p_unknown1'] })).error, 'Unknown player');
  assert.equal((await request(gm, 'scene:move', { id: a.id, playerIds: [gmId] })).ok, false, 'the GM cannot be moved');
  assert.equal((await request(gm, 'scene:move', { id: a.id, playerIds: [] })).ok, false);
  assert.equal((await request(gm, 'scene:move', { id: null, playerIds: [p1Id] })).ok, false);
  assert.equal((await request(gm, 'scene:move', { id: a.id, playerIds: 'x' })).ok, false);
  assert.equal((await request(gm, 'scene:reorder', { ids: [a.id, a.id] })).ok, false);
  assert.equal((await request(gm, 'scene:reorder', { ids: 'x' })).ok, false);
  assert.equal((await request(gm, 'scene:duplicate', { id: a.id, name: { evil: 1 } })).ok, false);

  const thumbForm = () => {
    const f = new FormData();
    f.append('file', new Blob([PNG], { type: 'image/png' }), 't.png');
    return f;
  };
  const svg = new FormData();
  svg.append('file', new Blob(['<svg/>'], { type: 'image/svg+xml' }), 't.svg');
  assert.equal((await post(`/api/rooms/${room.code}/scenes/${a.id}/thumb`, svg, gmKey)).status, 415);
  assert.equal((await post(`/api/rooms/${room.code}/scenes/${a.id}/thumb`, thumbForm())).status, 401);
  assert.equal((await post(`/api/rooms/${room.code}/scenes/${a.id}/thumb`, thumbForm(), p1Key)).status, 403);
  assert.equal((await post(`/api/rooms/${room.code}/scenes/m_missing1/thumb`, thumbForm(), gmKey)).status, 404);
});

test('move everyone, or just some players; individual moves re-sync only them', async () => {
  const { room, gm, gmKey, p1, p1Id, p2, p2Id, a } = await table();
  const b = await uploadScene(room.code, gmKey, 'Crypt', false);
  const { token } = await request(gm, 'token:add', { name: 'Ghoul', x: 10, y: 10 });
  await request(gm, 'measure:template:add', { shape: 'sphere', x: 50, y: 50, size: 20 });
  await sleep(50);

  // Move only Bram to the crypt: he gets the scene, its tokens and templates.
  p1.seen.length = 0;
  const bramMap = nextEvent(p2, 'map:state', (s) => s.active?.id === b.id);
  const bramTokens = nextEvent(p2, 'tokens:state', (s) => s.tokens.some((t) => t.id === token.id));
  const bramTpl = nextEvent(p2, 'measure:state', (s) => s.templates.length === 1);
  assert.deepEqual(await request(gm, 'scene:move', { id: b.id, playerIds: [p2Id] }), { ok: true, moved: 1 });
  await bramMap;
  await bramTokens;
  await bramTpl;
  await sleep(80);
  assert.equal(JSON.stringify(p1.seen).includes(b.id), false, 'Alice stays and learns nothing');
  const lib = await synced(gm, 'map:library');
  assert.deepEqual(lib.views, { [p2Id]: b.id });
  assert.equal(lib.activeId, a.id);

  // Tokens Bram adds land in his scene; Alice does not see them.
  const t2 = await request(p2, 'token:add', { name: 'Bram', x: 0, y: 0 });
  assert.equal(t2.token.mapId, b.id);
  await sleep(50);
  assert.equal(JSON.stringify(p1.seen).includes(t2.token.id), false, 'even owned tokens stay in their scene');

  // Pings reach players on the same scene only.
  const gmView = await request(gm, 'scene:view', { id: b.id });
  assert.equal(gmView.viewId, b.id);
  const ping = nextEvent(p2, 'ping:show');
  await request(gm, 'ping:send', { x: 1, y: 2 });
  assert.equal((await ping).x, 1);

  // Move everyone to A again: individual moves are reset.
  const bramBack = nextEvent(p2, 'map:state', (s) => s.active?.id === a.id);
  const libBack = nextEvent(gm, 'map:library');
  assert.deepEqual(await request(gm, 'scene:move', { id: a.id }), { ok: true, moved: 'all' });
  await bramBack;
  const lib2 = await libBack;
  assert.deepEqual(lib2.views, {});

  // Moving everyone to the scene the GM previews takes the GM along.
  const aliceB = nextEvent(p1, 'map:state', (s) => s.active?.id === b.id);
  const libB = nextEvent(gm, 'map:library');
  await request(gm, 'scene:move', { id: b.id });
  await aliceB;
  const lib3 = await libB;
  assert.equal(lib3.activeId, b.id);
  assert.equal(lib3.viewId, b.id);

  // Clearing the table.
  const empty = nextEvent(p1, 'map:state', (s) => s.active === null);
  await request(gm, 'scene:move', { id: null });
  await empty;
});

test('grid is per scene', async () => {
  const { room, gm, gmKey, p1 } = await table();
  await request(gm, 'map:grid', { size: 50 });
  await uploadScene(room.code, gmKey, 'Hex Ruins', false); // GM now previews it
  p1.seen.length = 0;
  const gmGrid = nextEvent(gm, 'map:state', (s) => s.grid.size === 100);
  assert.equal((await request(gm, 'map:grid', { size: 100 })).ok, true);
  await gmGrid;
  await sleep(50);
  const states = p1.seen.filter((e) => e.event === 'map:state').map((e) => e.data.grid.size);
  assert.ok(states.every((s) => s === 50), 'players keep the grid of their own scene');
  await request(gm, 'scene:view', { id: null });
  const st = await synced(gm, 'map:state');
  assert.equal(st.grid.size, 50);
});

test('duplicate copies tokens, status, fog and templates; shared images are deleted only when unused', async () => {
  const { room, gm, gmKey, p1, a } = await table();
  const { token } = await request(gm, 'token:add', { name: 'Orc', x: 140, y: 140 });
  await request(gm, 'tokenstatus:set', { id: token.id, hp: 7, max: 15 });
  await request(gm, 'measure:template:add', { shape: 'line', x: 0, y: 0, size: 30 });
  await request(gm, 'measure:settings', { feetPerSquare: 10 });
  await request(gm, 'fog:enable', { mapId: a.id, enabled: true });
  await request(gm, 'fog:op', { mapId: a.id, op: { t: 'rect', m: 'r', x: 0, y: 0, w: 200, h: 200 } });
  await request(gm, 'map:grid', { size: 64 });

  // Thumbnail first, so the copy shares it.
  const tf = new FormData();
  tf.append('file', new Blob([PNG], { type: 'image/png' }), 't.png');
  const th = await post(`/api/rooms/${room.code}/scenes/${a.id}/thumb`, tf, gmKey);
  assert.equal(th.status, 201);

  p1.seen.length = 0;
  const gmTokens = nextEvent(gm, 'tokens:state', (s) => s.tokens.length === 2);
  const dupLib = nextEvent(gm, 'map:library', (l) => l.maps.length === 2);
  const dup = await request(gm, 'scene:duplicate', { id: a.id });
  assert.equal(dup.ok, true, dup.error);
  assert.equal(dup.scene.name, 'Tavern (copy)');
  assert.equal(dup.scene.url, a.url);
  assert.equal(dup.scene.grid.size, 64);
  const copy = (await gmTokens).tokens.find((t) => t.mapId === dup.scene.id);
  assert.ok(copy && copy.id !== token.id && copy.name === 'Orc');

  const lib = await dupLib;
  assert.deepEqual(lib.maps.map((m) => m.id), [a.id, dup.scene.id], 'the copy sits right after the original');
  assert.equal(lib.maps[1].thumb, th.body.thumb);

  // Status, fog and templates were copied too (seen through the GM's preview of the copy).
  await request(gm, 'scene:view', { id: dup.scene.id });
  const fog = await request(gm, 'fog:get');
  assert.equal(fog.fog.mapId, dup.scene.id);
  assert.equal(fog.fog.enabled, true);
  assert.equal(fog.fog.ops.length, 1);
  const st = await request(gm, 'tokenstatus:adjust', { id: copy.id, delta: -2 });
  assert.equal(st.ok, true, st.error);
  const status = await synced(gm, 'tokenstatus:state');
  assert.equal(status.statuses.find((s) => s.id === copy.id).hp, 5);
  assert.equal(status.statuses.find((s) => s.id === token.id).hp, 7, 'the original is untouched');
  const measure = await synced(gm, 'measure:state');
  assert.equal(measure.templates.filter((t) => t.mapId === dup.scene.id).length, 1);
  assert.deepEqual(measure.settings[dup.scene.id], { feetPerSquare: 10, diagonal: '5' });

  await sleep(50);
  assert.equal(JSON.stringify(p1.seen).includes(dup.scene.id), false, 'players do not hear about the copy');

  // Deleting the original keeps the shared image and thumbnail.
  assert.equal((await request(gm, 'map:remove', { id: a.id })).ok, true);
  assert.ok(fs.existsSync(fileOf(a.url)), 'image still used by the copy');
  assert.ok(fs.existsSync(fileOf(th.body.thumb)));
  assert.equal((await fetch(srv.url + a.url)).status, 200);
  assert.equal((await request(gm, 'map:remove', { id: dup.scene.id })).ok, true);
  assert.ok(!fs.existsSync(fileOf(a.url)), 'deleted once nothing uses it');
  assert.ok(!fs.existsSync(fileOf(th.body.thumb)));
});

test('deleting the shown scene clears the table instead of revealing another scene', async () => {
  const { room, gm, gmKey, p1, a } = await table();
  const secret = await uploadScene(room.code, gmKey, 'Secret Vault', false);
  p1.seen.length = 0;
  const empty = nextEvent(p1, 'map:state', (s) => s.active === null);
  assert.equal((await request(gm, 'map:remove', { id: a.id })).ok, true);
  await empty;
  await sleep(50);
  assert.equal(JSON.stringify(p1.seen).includes(secret.id), false);
  // The GM was previewing the vault and stays there.
  const lib = await synced(gm, 'map:library');
  assert.equal(lib.activeId, null);
  assert.equal(lib.viewId, secret.id);
});

test('reorder and rename; thumbnails never reach players', async () => {
  const { room, gm, gmKey, p1, a } = await table();
  const b = await uploadScene(room.code, gmKey, 'B', false);
  const c = await uploadScene(room.code, gmKey, 'C', false);
  assert.equal((await request(gm, 'scene:reorder', { ids: [c.id, a.id] })).ok, false, 'must list every scene');
  const lib = nextEvent(gm, 'map:library', (l) => l.maps[0].id === c.id);
  assert.equal((await request(gm, 'scene:reorder', { ids: [c.id, a.id, b.id] })).ok, true);
  assert.deepEqual((await lib).maps.map((m) => m.name), ['C', 'Tavern', 'B']);

  const renamed = nextEvent(p1, 'map:state', (s) => s.active?.name === 'The Prancing Pony');
  await request(gm, 'map:rename', { id: a.id, name: 'The Prancing Pony' });
  await renamed;

  const tf = new FormData();
  tf.append('file', new Blob([PNG], { type: 'image/png' }), 't.png');
  const th = await post(`/api/rooms/${room.code}/scenes/${a.id}/thumb`, tf, gmKey);
  assert.equal(th.status, 201);
  await sleep(50);
  assert.equal(JSON.stringify(p1.seen).includes(th.body.thumb), false, 'the (unfogged) thumbnail stays GM-only');
});

test('scenes, order, player positions and the GM preview survive a server restart', async () => {
  const { room, gm, gmKey, p1, p1Key, p2, p2Id, p2Key, a } = await table();
  const b = await uploadScene(room.code, gmKey, 'Forest', false);
  const c = await uploadScene(room.code, gmKey, 'Keep', false);
  await request(gm, 'scene:reorder', { ids: [b.id, a.id, c.id] });
  await request(gm, 'scene:move', { id: b.id, playerIds: [p2Id] });
  await request(gm, 'scene:view', { id: c.id });
  const { token } = await request(gm, 'token:add', { name: 'Castellan', x: 1, y: 1 });
  for (const s of [gm, p1, p2]) s.disconnect();

  await srv.close();
  srv = await startServer({ port: 0, host: '127.0.0.1', dataDir, log: quiet });

  const gm2 = await client();
  await request(gm2, 'room:join', { code: room.code, name: 'DM', key: gmKey });
  const lib = nextEvent(gm2, 'map:library');
  const gmMap = nextEvent(gm2, 'map:state');
  const gmTokens = nextEvent(gm2, 'tokens:state');
  await request(gm2, 'room:sync');
  const l = await lib;
  assert.deepEqual(l.maps.map((m) => m.name), ['Forest', 'Tavern', 'Keep']);
  assert.equal(l.activeId, a.id, 'reopening the room restores the shown scene');
  assert.deepEqual(l.views, { [p2Id]: b.id });
  assert.equal((await gmMap).active.id, c.id, 'the GM is still previewing the keep');
  assert.ok((await gmTokens).tokens.some((t) => t.id === token.id && t.mapId === c.id));

  const alice = await client();
  await request(alice, 'room:join', { code: room.code, name: 'Alice', key: p1Key });
  const aMap = nextEvent(alice, 'map:state');
  await request(alice, 'room:sync');
  assert.equal((await aMap).active.id, a.id);

  const bram = await client();
  await request(bram, 'room:join', { code: room.code, name: 'Bram', key: p2Key });
  const bMap = nextEvent(bram, 'map:state');
  const bTokens = nextEvent(bram, 'tokens:state');
  await request(bram, 'room:sync');
  assert.equal((await bMap).active.id, b.id, 'Bram is still in the forest');
  assert.equal((await bTokens).tokens.some((t) => t.id === token.id), false);
});
