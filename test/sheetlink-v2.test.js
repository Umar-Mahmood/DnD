// F-044 sheet <-> token link v2: AC on linked tokens (HP-bar visibility, GM
// always), conditions + exhaustion mirrored both ways without loops, merge on
// link, unlink keeps token-only conditions, auto NPC sheets for compendium /
// encounter spawns (rollable attacks, removed with their last token), and leak
// tests (hidden tokens, private sheets).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import { monsterSheetData, crProficiency } from '../server/modules/sheetlink/monster-sheet.js';
import { derive, normalizeSheet, buildRoll } from '../public/js/modules/sheets-rules.js';
import { loadSrd } from '../server/modules/compendium/index.js';

const quiet = { log() {}, info() {}, warn() {}, error() {} };
let srv;
let dataDir;
const clients = [];

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-sheetlink2-'));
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

/** Record every event a socket receives (for leak checks). */
function recorder(socket) {
  const seen = [];
  socket.onAny((event, data) => seen.push({ event, data, json: JSON.stringify(data) }));
  return seen;
}

/** GM + two players joined and synced; keeps each one's latest sheetlink:state. */
async function table() {
  const res = await fetch(`${srv.url}/api/rooms`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ roomName: 'Link v2', playerName: 'Gemma' }),
  });
  const room = await res.json();
  const code = room.room.code;
  const gm = await client();
  const gmJoin = await request(gm, 'room:join', { code, name: 'Gemma', key: room.key });
  const a = await client();
  const aJoin = await request(a, 'room:join', { code, name: 'Ann' });
  const b = await client();
  const bJoin = await request(b, 'room:join', { code, name: 'Bo' });
  const states = {};
  for (const [k, s] of Object.entries({ gm, a, b })) {
    states[k] = { links: {}, ac: {} };
    s.on('sheetlink:state', (st) => (states[k] = st));
  }
  for (const s of [gm, a, b]) await request(s, 'room:sync');
  return { code, gm, a, b, gmMe: gmJoin.me, aMe: aJoin.me, bMe: bJoin.me, states };
}

async function sheetFor(socket, data = {}, extra = {}) {
  const res = await request(socket, 'sheets:create', { name: data.name ?? 'Hero', data: { name: 'Hero', hp: 20, hpMax: 24, ac: 16, ...data }, ...extra });
  assert.equal(res.ok, true, res.error);
  return res.sheet;
}

async function getSheet(socket, id) {
  const res = await request(socket, 'sheets:get', { id });
  assert.equal(res.ok, true, res.error);
  return res.sheet.data;
}

async function linkedToken(owner, sheet, name = 'Tok', extra = {}) {
  const tok = (await request(owner, 'token:add', { name, x: 35, y: 35, ...extra })).token;
  const res = await request(owner, 'sheetlink:link', { tokenId: tok.id, sheetId: sheet.id });
  assert.equal(res.ok, true, res.error);
  await sleep(30);
  return tok;
}

test('monsterSheetData: a goblin becomes a sheet with its exact numbers and rollable attacks', () => {
  const goblin = loadSrd().byId.get('goblin');
  const data = monsterSheetData(goblin, { name: 'Goblin 2', hp: 9 });
  assert.deepEqual(normalizeSheet(data), data, 'already a valid sheet');
  assert.equal(data.name, 'Goblin 2');
  assert.equal(data.ac, 15);
  assert.deepEqual([data.hp, data.hpMax], [9, 9]);
  assert.equal(data.abilities.dex, 14);
  const x = derive(data);
  assert.equal(x.pb, 2);
  assert.equal(x.skills.stealth, 6, 'Stealth +6 = DEX +2 and expertise');
  assert.equal(x.init, 2);
  const scimitar = data.attacks.find((a) => a.name === 'Scimitar');
  assert.ok(scimitar);
  assert.equal(x.attacks[scimitar.id].toHit, 4);
  assert.equal(x.attacks[scimitar.id].damage, '1d6+2');
  assert.equal(buildRoll(data, { kind: 'damage', key: scimitar.id, crit: true }).expression, '2d6+2');

  const dragon = loadSrd().monsters.find((m) => m.name === 'Adult Red Dragon');
  const dd = monsterSheetData(dragon);
  const dx = derive(dd);
  assert.equal(crProficiency(dragon.crValue), 6);
  assert.equal(dx.pb, 6);
  assert.equal(dx.saves.dex, dragon.saves.dex);
  const bite = dd.attacks.find((a) => a.name === 'Bite');
  assert.equal(dx.attacks[bite.id].toHit, 14);
  assert.equal(dx.attacks[bite.id].damage, '2d10+8+2d6');
  assert.match(bite.damageType, /piercing\/fire/);
  assert.equal(dd.attacks.some((a) => a.name === 'Multiattack'), false, 'only real attacks are rollable');
  assert.match(dd.features, /Frightful Presence/);

  // Every SRD stat block converts into a valid sheet.
  for (const m of loadSrd().monsters) {
    const sheet = monsterSheetData(m);
    assert.deepEqual(normalizeSheet(sheet), sheet, m.id);
    assert.equal(sheet.attacks.length, m.actions.filter((x) => x.attack).length, `${m.id} attacks`);
  }
});

test('AC: from the linked sheet, follows the HP-bar visibility, GM always; services.sheetlink.acOf', async () => {
  const { code, gm, a, b, states } = await table();
  const sheet = await sheetFor(a, { name: 'Ann', ac: 17 });
  const tok = await linkedToken(a, sheet, 'Ann');

  assert.equal(srv.services.sheetlink.acOf(code, tok.id), 17);
  assert.equal(states.gm.ac[tok.id], 17);
  assert.equal(states.a.ac[tok.id], 17, 'owner sees it (default "owner" HP bar)');
  assert.equal(tok.id in states.b.links, true, 'Bo knows the (public) link');
  assert.equal(tok.id in states.b.ac, false, 'but not the AC: the HP bar is hidden from him');

  // HP bar for everyone -> Bo gets AC; GM only -> even the owner loses it.
  assert.equal((await request(gm, 'tokenstatus:set', { id: tok.id, show: 'all' })).ok, true);
  await sleep(40);
  assert.equal(states.b.ac[tok.id], 17);
  assert.equal((await request(gm, 'tokenstatus:set', { id: tok.id, show: 'gm' })).ok, true);
  await sleep(40);
  assert.equal(tok.id in states.a.ac, false);
  assert.equal(tok.id in states.b.ac, false);
  assert.equal(states.gm.ac[tok.id], 17);

  // Sheet AC edits follow.
  assert.equal((await request(gm, 'tokenstatus:set', { id: tok.id, show: 'all' })).ok, true);
  assert.equal((await request(a, 'sheets:update', { id: sheet.id, ops: [{ op: 'set', path: ['ac'], value: 19 }] })).ok, true);
  await sleep(40);
  assert.equal(states.b.ac[tok.id], 19);
  assert.equal(srv.services.sheetlink.acOf(code, tok.id), 19);

  // A private sheet hides the AC from Bo even with the bar visible to everyone.
  assert.equal((await request(a, 'sheets:meta', { id: sheet.id, private: true })).ok, true);
  await sleep(40);
  assert.equal(tok.id in states.b.ac, false);
  assert.equal(tok.id in states.b.links, false);
  assert.equal(states.a.ac[tok.id], 19);

  // Unlink: AC leaves with the link.
  assert.equal((await request(a, 'sheetlink:unlink', { tokenId: tok.id })).ok, true);
  await sleep(30);
  assert.equal(tok.id in states.gm.ac, false);
  assert.equal(srv.services.sheetlink.acOf(code, tok.id), null);
});

test('conditions and exhaustion mirror both ways across every linked token, without loops', async () => {
  const { code, gm, a } = await table();
  const sheet = await sheetFor(a, { name: 'Ann' });
  const t1 = await linkedToken(a, sheet, 'Ann');
  const t2 = await linkedToken(gm, sheet, 'Ann copy');

  // Token -> sheet -> other token.
  const other = nextEvent(gm, 'tokenstatus:updated', (s) => s.id === t2.id && s.conditions.includes('prone'));
  assert.equal((await request(a, 'tokenstatus:condition', { id: t1.id, condition: 'prone', on: true })).ok, true);
  await other;
  let d = await getSheet(a, sheet.id);
  assert.equal(d.conditions.prone, true);

  // Sheet -> tokens (condition + exhaustion in one batch).
  const both = nextEvent(gm, 'tokenstatus:updated', (s) => s.id === t1.id && s.conditions.includes('poisoned') && s.exhaustion === 2);
  const res = await request(a, 'sheets:update', {
    id: sheet.id,
    ops: [
      { op: 'set', path: ['conditions', 'poisoned'], value: true },
      { op: 'set', path: ['exhaustion'], value: 2 },
    ],
  });
  assert.equal(res.ok, true, res.error);
  await both;
  await sleep(30);
  const st2 = srv.services.tokenstatus.get(code, t2.id);
  assert.deepEqual([st2.conditions, st2.exhaustion], [['poisoned', 'prone'], 2]);

  // Exhaustion from the token side.
  assert.equal((await request(gm, 'tokenstatus:set', { id: t2.id, exhaustion: 4 })).ok, true);
  await sleep(40);
  d = await getSheet(a, sheet.id);
  assert.equal(d.exhaustion, 4);

  // No ping-pong: one token change produces a bounded number of updates, then quiet.
  let count = 0;
  const onUpd = () => count++;
  gm.on('tokenstatus:updated', onUpd);
  const revBefore = (await request(a, 'sheets:get', { id: sheet.id })).sheet.rev;
  assert.equal((await request(a, 'tokenstatus:condition', { id: t1.id, condition: 'prone', on: false })).ok, true);
  await sleep(150);
  gm.off('tokenstatus:updated', onUpd);
  assert.ok(count <= 2, `expected at most 2 token updates, got ${count}`);
  const after = (await request(a, 'sheets:get', { id: sheet.id })).sheet;
  assert.equal(after.rev, revBefore + 1, 'the sheet is written exactly once');
  assert.equal(after.data.conditions.prone, false);
  assert.deepEqual(after.data.conditions.poisoned, true);
});

test('link merges conditions already on the token; unlink keeps token-only conditions', async () => {
  const { gm, a } = await table();
  const sheet = await sheetFor(a, { name: 'Ann', conditions: { charmed: true }, exhaustion: 1 });
  const tok = (await request(a, 'token:add', { name: 'Ann', x: 35, y: 35 })).token;
  assert.equal((await request(gm, 'tokenstatus:set', { id: tok.id, conditions: ['prone'], exhaustion: 3 })).ok, true);
  assert.equal((await request(a, 'sheetlink:link', { tokenId: tok.id, sheetId: sheet.id })).ok, true);
  await sleep(40);
  const d = await getSheet(a, sheet.id);
  assert.deepEqual([d.conditions.charmed, d.conditions.prone, d.exhaustion], [true, true, 3]);
  const s = (await request(gm, 'tokenstatus:set', { id: tok.id })).status;
  assert.deepEqual(s.conditions, ['charmed', 'prone']);

  assert.equal((await request(a, 'sheetlink:unlink', { tokenId: tok.id })).ok, true);
  await sleep(20);
  assert.equal((await request(gm, 'tokenstatus:condition', { id: tok.id, condition: 'stunned', on: true })).ok, true);
  await sleep(40);
  const after = await getSheet(a, sheet.id);
  assert.equal(after.conditions.stunned, false, 'an unlinked token no longer touches the sheet');
  const tokenNow = (await request(gm, 'tokenstatus:set', { id: tok.id })).status;
  assert.deepEqual(tokenNow.conditions, ['charmed', 'prone', 'stunned'], 'the token keeps its conditions');
});

test('sheet schema: conditions/exhaustion validated; old sheets get defaults', async () => {
  const { a } = await table();
  const sheet = await sheetFor(a);
  assert.deepEqual(Object.values(sheet.data.conditions).filter(Boolean), []);
  assert.equal(sheet.data.exhaustion, 0);
  const bad = await request(a, 'sheets:update', { id: sheet.id, ops: [{ op: 'set', path: ['conditions', 'sleepy'], value: true }] });
  assert.equal(bad.ok, false);
  await sleep(250); // rate limiter
  const clamp = await request(a, 'sheets:update', { id: sheet.id, ops: [{ op: 'set', path: ['exhaustion'], value: 9 }] });
  assert.equal(clamp.ok, true);
  assert.equal((await getSheet(a, sheet.id)).exhaustion, 6);
  assert.equal(normalizeSheet({ name: 'Old' }).conditions.prone, false);
});

test('leaks: no AC or conditions for hidden tokens; private sheet contents stay private', async () => {
  const { code, gm, a, b, states } = await table();
  const seenB = recorder(b);
  const seenA = recorder(a);

  // A hidden GM token linked to a public NPC sheet with HP visible to all.
  const npc = await sheetFor(gm, { name: 'Lurker', ac: 18 });
  const lurker = await linkedToken(gm, npc, 'Lurker', { hidden: true });
  assert.equal((await request(gm, 'tokenstatus:set', { id: lurker.id, show: 'all' })).ok, true);
  assert.equal((await request(gm, 'tokenstatus:condition', { id: lurker.id, condition: 'invisible', on: true })).ok, true);
  assert.equal((await request(gm, 'sheets:update', { id: npc.id, ops: [{ op: 'set', path: ['conditions', 'frightened'], value: true }] })).ok, true);
  await sleep(60);
  assert.equal(states.gm.ac[lurker.id], 18);
  for (const seen of [seenA, seenB]) {
    assert.equal(seen.some((e) => e.json.includes(lurker.id)), false, 'hidden token id never sent');
  }
  assert.equal(lurker.id in states.b.ac, false);

  // Ann's private sheet on a visible token: Bo sees the token's battlefield
  // badges (token info, as for any token) but never the sheet, its ops or its AC.
  const secret = await sheetFor(a, { name: 'Secret', ac: 21 }, { private: true });
  const tok = await linkedToken(a, secret, 'Ann');
  assert.equal((await request(gm, 'tokenstatus:set', { id: tok.id, show: 'all' })).ok, true);
  assert.equal((await request(a, 'sheets:update', { id: secret.id, ops: [{ op: 'set', path: ['conditions', 'blinded'], value: true }] })).ok, true);
  await sleep(60);
  assert.equal(seenB.some((e) => e.json.includes(secret.id)), false, 'private sheet id never sent to Bo');
  assert.equal(seenB.some((e) => e.event.startsWith('sheets:') && e.json.includes('blinded')), false);
  assert.equal(seenB.some((e) => e.event === 'sheetlink:state' && /[:\[,]21[,}\]]/.test(e.json)), false, 'no AC for Bo (whole number, not a digit run in an id)');
  assert.equal(states.a.ac[tok.id], 21);
  assert.equal(srv.services.sheetlink.acOf(code, tok.id), 21);
});

test('compendium spawn with sheet: private NPC sheet per token, rollable attacks, removed with its token', async () => {
  const { code, gm, a, b, states } = await table();
  const seenA = recorder(a);
  const spawn = await request(gm, 'compendium:spawn', { id: 'goblin', x: 100, y: 100, count: 2, layer: 'tokens', sheet: true });
  assert.equal(spawn.ok, true, spawn.error);
  assert.equal(spawn.tokens.length, 2);
  const [g1, g2] = spawn.tokens;
  assert.ok(g1.sheetId && g2.sheetId && g1.sheetId !== g2.sheetId, 'one sheet per token');
  await sleep(50);

  assert.equal(states.gm.links[g1.id], g1.sheetId);
  assert.equal(states.gm.ac[g1.id], 15);
  assert.equal(g1.id in states.a.links, false, 'players never learn about the private NPC sheet');
  assert.equal(seenA.some((e) => e.json.includes(g1.sheetId)), false);
  assert.equal((await request(b, 'sheets:get', { id: g1.sheetId })).ok, false);

  const sheet = await getSheet(gm, g1.sheetId);
  assert.equal(sheet.name, g1.name);
  assert.equal(sheet.hp, g1.hp);
  const st = srv.services.tokenstatus.get(code, g1.id);
  assert.deepEqual([st.hp, st.max], [g1.hp, g1.hp]);

  // Quick-roll menu path: roll the scimitar from the linked sheet.
  const scimitar = sheet.attacks.find((x) => x.name === 'Scimitar');
  const roll = await request(gm, 'sheets:roll', { id: g1.sheetId, kind: 'attack', key: scimitar.id });
  assert.equal(roll.ok, true, roll.error);
  assert.match(roll.label, /Scimitar — attack/);

  // Damage on the token lands on the NPC sheet only (not the other goblin).
  assert.equal((await request(gm, 'tokenstatus:adjust', { id: g1.id, delta: -3 })).ok, true);
  await sleep(30);
  assert.equal((await getSheet(gm, g1.sheetId)).hp, g1.hp - 3);
  assert.equal((await getSheet(gm, g2.sheetId)).hp, g2.hp);

  // Removing the token deletes its auto sheet; a hand-made sheet would stay.
  const removed = nextEvent(gm, 'sheets:removed', (r) => r.id === g1.sheetId);
  assert.equal((await request(gm, 'token:remove', { id: g1.id })).ok, true);
  await removed;
  assert.equal(srv.services.sheets.summary(code, g1.sheetId), null);
  assert.ok(srv.services.sheets.summary(code, g2.sheetId));

  // Without the option nothing changes (F-011 behaviour).
  const plain = await request(gm, 'compendium:spawn', { id: 'goblin', x: 300, y: 100 });
  assert.equal(plain.ok, true, plain.error);
  assert.equal(plain.tokens[0].sheetId, null);
});

test('encounter deploy with sheets links every monster; the party is not polluted by NPC sheets', async () => {
  const { code, gm, a } = await table();
  await sheetFor(a, { name: 'Ann', level: 3 });
  const res = await request(gm, 'encounter:deploy', {
    groups: [{ monsterId: 'goblin', count: 2 }, { monsterId: 'wolf', count: 1 }],
    x: 200, y: 200, placement: 'gm', initiative: 'none', sheets: true,
  });
  assert.equal(res.ok, true, res.error);
  const ids = res.deployment.tokens.map((t) => t.tokenId);
  assert.equal(ids.length, 3);
  for (const id of ids) assert.ok(srv.services.sheetlink.sheetOf(code, id), `${id} linked`);
  const wolf = res.deployment.tokens.find((t) => t.monsterId === 'wolf');
  const wolfSheet = srv.services.sheets.get(code, srv.services.sheetlink.sheetOf(code, wolf.tokenId));
  assert.equal(wolfSheet.private, true);
  assert.equal(wolfSheet.ownerId, null);
  assert.ok(wolfSheet.data.attacks.some((x) => x.name === 'Bite'));
});
