// F-019 sheet <-> token link: HP mirroring both ways, permissions, visibility
// (private sheets, hidden tokens), initiative bonus from the sheet, cleanup.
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
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-sheetlink-'));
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

/** Keep the latest sheetlink:state a socket received. */
function linkState(socket) {
  const box = { links: {} };
  socket.on('sheetlink:state', (s) => (box.links = s.links));
  return box;
}

/** GM + two players joined and synced. */
async function table() {
  const res = await fetch(`${srv.url}/api/rooms`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ roomName: 'Link Test', playerName: 'Gemma' }),
  });
  const room = await res.json();
  const code = room.room.code;
  const gm = await client();
  const gmJoin = await request(gm, 'room:join', { code, name: 'Gemma', key: room.key });
  const a = await client();
  const aJoin = await request(a, 'room:join', { code, name: 'Ann' });
  const b = await client();
  const bJoin = await request(b, 'room:join', { code, name: 'Bo' });
  const states = { gm: linkState(gm), a: linkState(a), b: linkState(b) };
  for (const s of [gm, a, b]) await request(s, 'room:sync');
  return { code, gm, a, b, gmMe: gmJoin.me, aMe: aJoin.me, bMe: bJoin.me, gmKey: room.key, states };
}

async function sheetFor(socket, data = {}, extra = {}) {
  const res = await request(socket, 'sheets:create', { name: data.name ?? 'Hero', data: { name: 'Hero', hp: 20, hpMax: 24, hpTemp: 0, ...data }, ...extra });
  assert.equal(res.ok, true, res.error);
  return res.sheet;
}

async function getSheet(socket, id) {
  const res = await request(socket, 'sheets:get', { id });
  assert.equal(res.ok, true, res.error);
  return res.sheet.data;
}

test('linking copies the sheet HP onto the token; both directions stay in sync', async () => {
  const { gm, a, states } = await table();
  const sheet = await sheetFor(a, { name: 'Ann', hp: 17, hpMax: 24, hpTemp: 3 });
  const tok = await request(a, 'token:add', { name: 'Ann', x: 35, y: 35 });

  const gmStatus = nextEvent(gm, 'tokenstatus:updated', (s) => s.id === tok.token.id);
  const linked = await request(a, 'sheetlink:link', { tokenId: tok.token.id, sheetId: sheet.id });
  assert.equal(linked.ok, true, linked.error);
  const st = await gmStatus;
  assert.deepEqual([st.hp, st.max, st.temp], [17, 24, 3]);
  await sleep(30);
  assert.equal(states.a.links[tok.token.id], sheet.id);
  assert.equal(states.gm.links[tok.token.id], sheet.id);

  // Sheet -> token: the owner edits HP on the sheet.
  const toToken = nextEvent(gm, 'tokenstatus:updated', (s) => s.id === tok.token.id && s.hp === 9);
  assert.equal((await request(a, 'sheets:update', { id: sheet.id, ops: [{ op: 'set', path: ['hp'], value: 9 }] })).ok, true);
  await toToken;

  // Token -> sheet: damage on the token eats temp HP first, both land on the sheet.
  const toSheet = nextEvent(a, 'sheets:changed', (c) => c.id === sheet.id);
  const adj = await request(gm, 'tokenstatus:adjust', { id: tok.token.id, delta: -5 });
  assert.equal(adj.ok, true, adj.error);
  await toSheet;
  let d = await getSheet(a, sheet.id);
  assert.deepEqual([d.hp, d.hpMax, d.hpTemp], [7, 24, 0]);

  // Max HP set on the token goes to the sheet too.
  assert.equal((await request(gm, 'tokenstatus:set', { id: tok.token.id, max: 30 })).ok, true);
  await sleep(30);
  d = await getSheet(a, sheet.id);
  assert.equal(d.hpMax, 30);

  // A sheet below 0 HP shows 0 on the token and is not "corrected" back.
  assert.equal((await request(a, 'sheets:update', { id: sheet.id, ops: [{ op: 'set', path: ['hp'], value: -4 }] })).ok, true);
  await sleep(30);
  d = await getSheet(a, sheet.id);
  assert.equal(d.hp, -4);

  // Conditions on the token never touch the sheet's HP.
  assert.equal((await request(a, 'tokenstatus:condition', { id: tok.token.id, condition: 'prone', on: true })).ok, true);
  await sleep(30);
  assert.equal((await getSheet(a, sheet.id)).hp, -4);
});

test('a sheet linked to two tokens keeps both in sync; whole-sheet import pushes too', async () => {
  const { gm, a } = await table();
  const sheet = await sheetFor(gm, { name: 'Ogre', hp: 59, hpMax: 59 });
  const t1 = (await request(gm, 'token:add', { name: 'Ogre', x: 0, y: 0 })).token;
  const t2 = (await request(gm, 'token:add', { name: 'Ogre copy', x: 70, y: 0 })).token;
  assert.equal((await request(gm, 'sheetlink:link', { tokenId: t1.id, sheetId: sheet.id })).ok, true);
  assert.equal((await request(gm, 'sheetlink:link', { tokenId: t2.id, sheetId: sheet.id })).ok, true);

  const other = nextEvent(gm, 'tokenstatus:updated', (s) => s.id === t2.id && s.hp === 49);
  await request(gm, 'tokenstatus:adjust', { id: t1.id, delta: -10 });
  await other;

  const replaced = nextEvent(gm, 'tokenstatus:updated', (s) => s.id === t1.id && s.hp === 5 && s.max === 8);
  assert.equal((await request(gm, 'sheets:replace', { id: sheet.id, data: { name: 'Small Ogre', hp: 5, hpMax: 8 } })).ok, true);
  await replaced;
  // Players never see the GM's HP numbers through the link (token default "owner" visibility).
  const view = nextEvent(a, 'tokenstatus:updated', (s) => s.id === t1.id);
  await request(gm, 'tokenstatus:adjust', { id: t1.id, delta: -1 });
  const v = await view;
  assert.equal(v.hasHp, false);
  assert.equal(v.hp, undefined);
});

test('permissions: only someone who controls the token AND the sheet may link', async () => {
  const { gm, a, b } = await table();
  const annSheet = await sheetFor(a, { name: 'Ann' });
  const npc = await sheetFor(gm, { name: 'Goblin' }, { private: false }); // NPC sheets default to private (QA O1)
  const annTok = (await request(a, 'token:add', { name: 'Ann', x: 0, y: 0 })).token;
  const boTok = (await request(b, 'token:add', { name: 'Bo', x: 70, y: 0 })).token;
  const gmTok = (await request(gm, 'token:add', { name: 'Gob', x: 140, y: 0 })).token;

  const deny = async (socket, payload, re) => {
    const res = await request(socket, 'sheetlink:link', payload);
    assert.equal(res.ok, false);
    assert.match(res.error, re);
  };
  await deny(b, { tokenId: boTok.id, sheetId: annSheet.id }, /sheets you control/); // someone else's sheet
  await deny(b, { tokenId: annTok.id, sheetId: annSheet.id }, /do not control/); // someone else's token
  await deny(a, { tokenId: annTok.id, sheetId: npc.id }, /sheets you control/); // GM's NPC sheet
  await deny(a, { tokenId: annTok.id, sheetId: 'nope_nope' }, /no longer exists/);
  await deny(a, { tokenId: 't_missing', sheetId: annSheet.id }, /not found/i);

  // The GM may link anything (e.g. a player's sheet to a token they hand over).
  assert.equal((await request(gm, 'sheetlink:link', { tokenId: gmTok.id, sheetId: annSheet.id })).ok, true);
  assert.equal((await request(gm, 'sheetlink:link', { tokenId: boTok.id, sheetId: npc.id })).ok, true);
  // Bo controls his token: he may unlink it even though he cannot edit the NPC sheet.
  assert.equal((await request(b, 'sheetlink:unlink', { tokenId: boTok.id })).ok, true);
  // Ann may unlink her sheet from the GM's token (she controls the sheet); Bo may not.
  const linked = (await request(gm, 'sheetlink:link', { tokenId: boTok.id, sheetId: npc.id })).ok;
  assert.equal(linked, true);
  const res = await request(a, 'sheetlink:unlink', { tokenId: boTok.id });
  assert.equal(res.ok, false);
  assert.equal((await request(a, 'sheetlink:unlink', { tokenId: gmTok.id })).ok, true);
});

test('visibility: private sheets and hidden tokens are never revealed through links', async () => {
  const { code, gm, a, b, states } = await table();
  const secret = await sheetFor(a, { name: 'Secret Ann' }, { private: true });
  const annTok = (await request(a, 'token:add', { name: 'Ann', x: 0, y: 0 })).token;
  assert.equal((await request(a, 'sheetlink:link', { tokenId: annTok.id, sheetId: secret.id })).ok, true);
  await sleep(30);
  assert.equal(states.a.links[annTok.id], secret.id);
  assert.equal(states.gm.links[annTok.id], secret.id);
  assert.equal(annTok.id in states.b.links, false, 'a private sheet link is not sent to other players');

  // Making the sheet public announces the link to Bo.
  const bSees = nextEvent(b, 'sheetlink:state', (s) => s.links[annTok.id] === secret.id);
  assert.equal((await request(a, 'sheets:meta', { id: secret.id, private: false })).ok, true);
  await bSees;

  // A hidden GM token linked to a public NPC sheet: players learn nothing.
  const npc = await sheetFor(gm, { name: 'Lurker' }, { private: false }); // explicitly public (default is private)
  const lurker = (await request(gm, 'token:add', { name: 'Lurker', x: 70, y: 70, hidden: true })).token;
  const seen = [];
  for (const s of [a, b]) s.on('sheetlink:state', (st) => seen.push(JSON.stringify(st)));
  assert.equal((await request(gm, 'sheetlink:link', { tokenId: lurker.id, sheetId: npc.id })).ok, true);
  await sleep(40);
  assert.equal(states.gm.links[lurker.id], npc.id);
  assert.ok(seen.length >= 2);
  assert.equal(seen.some((s) => s.includes(lurker.id)), false, 'hidden token id never sent to players');

  // Players cannot link or unlink a token they cannot see (it does not exist for them).
  const res = await request(a, 'sheetlink:unlink', { tokenId: lurker.id });
  assert.equal(res.ok, false);
  assert.match(res.error, /not found/i);

  // Revealing the token announces the link.
  const reveal = nextEvent(b, 'sheetlink:state', (s) => s.links[lurker.id] === npc.id);
  assert.equal((await request(gm, 'layers:reveal', { ids: [lurker.id] })).ok, true);
  await reveal;

  // A fresh sync gets the same filtered view.
  const late = await client();
  const lateState = linkState(late);
  await request(late, 'room:join', { code, name: 'Cy' });
  await request(late, 'room:sync');
  await sleep(30);
  assert.equal(lateState.links[lurker.id], npc.id);
});

test('initiative uses the linked sheet bonus; manual bonus sticks; sheet changes refresh it', async () => {
  const { gm, a } = await table();
  // DEX 16 (+3) and +2 extra initiative bonus = +5
  const sheet = await sheetFor(a, { name: 'Quick Ann', abilities: { dex: 16 }, initBonus: 2 });
  const annTok = (await request(a, 'token:add', { name: 'Ann', x: 0, y: 0 })).token;
  const gob = (await request(gm, 'token:add', { name: 'Gob', x: 70, y: 0 })).token;
  assert.equal((await request(a, 'sheetlink:link', { tokenId: annTok.id, sheetId: sheet.id })).ok, true);

  const started = nextEvent(gm, 'initiative:state', (s) => s.active && s.entries.length === 2);
  assert.equal((await request(gm, 'initiative:start', { tokenIds: [annTok.id, gob.id] })).ok, true);
  const st = await started;
  const entry = st.entries.find((e) => e.tokenId === annTok.id);
  assert.equal(entry.mod, 5);
  assert.equal(st.entries.find((e) => e.tokenId === gob.id).mod, 0);

  // Rolling uses the bonus.
  const rolled = await request(a, 'initiative:roll', { id: entry.id });
  assert.equal(rolled.ok, true, rolled.error);
  assert.equal(rolled.rolls[0].expression, '1d20+5');

  // The sheet's DEX changes: the tracker follows.
  const refreshed = nextEvent(gm, 'initiative:state', (s) => s.entries.find((e) => e.tokenId === annTok.id)?.mod === 1);
  assert.equal((await request(a, 'sheets:update', { id: sheet.id, ops: [{ op: 'set', path: ['initBonus'], value: -2 }] })).ok, true);
  await refreshed;

  // A bonus set by hand wins over the sheet.
  assert.equal((await request(a, 'initiative:set', { id: entry.id, mod: 7 })).ok, true);
  const again = await request(a, 'initiative:roll', { id: entry.id });
  assert.equal(again.rolls[0].expression, '1d20+7');
  assert.equal((await request(a, 'sheets:update', { id: sheet.id, ops: [{ op: 'set', path: ['initBonus'], value: 4 }] })).ok, true);
  const third = await request(a, 'initiative:roll', { id: entry.id });
  assert.equal(third.rolls[0].expression, '1d20+7');
});

test('links are dropped with their token or their sheet', async () => {
  const { gm, a, states } = await table();
  const sheet = await sheetFor(a, { name: 'Ann' });
  const t1 = (await request(a, 'token:add', { name: 'Ann', x: 0, y: 0 })).token;
  const t2 = (await request(a, 'token:add', { name: 'Ann 2', x: 70, y: 0 })).token;
  await request(a, 'sheetlink:link', { tokenId: t1.id, sheetId: sheet.id });
  await request(a, 'sheetlink:link', { tokenId: t2.id, sheetId: sheet.id });
  await sleep(30);
  assert.equal(Object.keys(states.gm.links).length, 2);

  assert.equal((await request(a, 'token:remove', { id: t1.id })).ok, true);
  await request(gm, 'room:sync');
  await sleep(30);
  assert.equal(t1.id in states.gm.links, false);
  assert.equal(states.gm.links[t2.id], sheet.id);

  const gone = nextEvent(gm, 'sheetlink:state', (s) => !(t2.id in s.links));
  assert.equal((await request(a, 'sheets:remove', { id: sheet.id })).ok, true);
  await gone;
  // Unlinked token keeps its HP and no longer syncs.
  assert.equal((await request(gm, 'tokenstatus:adjust', { id: t2.id, delta: -1 })).ok, true);
});

test('linked tokens survive a scene duplicate (the copies stay linked)', async () => {
  const { code, gm, gmKey, states } = await table();
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
  const form = new FormData();
  form.append('name', 'Cave');
  form.append('file', new Blob([PNG], { type: 'image/png' }), 'map.png');
  const up = await fetch(`${srv.url}/api/rooms/${code}/maps`, { method: 'POST', headers: { 'X-Player-Key': gmKey }, body: form });
  assert.equal(up.status, 201);
  const map = (await up.json()).map;

  const sheet = await sheetFor(gm, { name: 'Troll', hp: 84, hpMax: 84 });
  const tok = (await request(gm, 'token:add', { name: 'Troll', x: 35, y: 35 })).token;
  assert.equal(tok.mapId, map.id);
  assert.equal((await request(gm, 'sheetlink:link', { tokenId: tok.id, sheetId: sheet.id })).ok, true);

  const resynced = nextEvent(gm, 'sheetlink:state', (s) => Object.keys(s.links).length === 2);
  const dup = await request(gm, 'scene:duplicate', { id: map.id });
  assert.equal(dup.ok, true, dup.error);
  await resynced;
  const copyId = Object.keys(states.gm.links).find((id) => id !== tok.id);
  assert.equal(states.gm.links[copyId], sheet.id);

  // Damage to the copy reaches the sheet, and from there the original token.
  const original = nextEvent(gm, 'tokenstatus:updated', (s) => s.id === tok.id && s.hp === 74);
  assert.equal((await request(gm, 'tokenstatus:adjust', { id: copyId, delta: -10 })).ok, true);
  await original;
});
