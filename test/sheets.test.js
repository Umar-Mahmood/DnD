import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import {
  applyOp,
  buildRoll,
  critExpression,
  defaultSheet,
  derive,
  exportSheet,
  normalizeSheet,
  profBonus,
  rollEffects,
  slotsFor,
  SheetError,
  SKILLS,
} from '../public/js/modules/sheets-rules.js';

const quiet = { log() {}, info() {}, warn() {}, error() {} };
let srv;
let dataDir;
const clients = [];

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-sheets-'));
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

function collect(socket, event) {
  const seen = [];
  const fn = (d) => seen.push(d);
  socket.on(event, fn);
  return { seen, stop: () => socket.off(event, fn) };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function createRoom() {
  const res = await fetch(`${srv.url}/api/rooms`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ roomName: 'Sheet Test', playerName: 'Gemma' }),
  });
  return res.json();
}

/** GM + two players joined and synced. */
async function table() {
  const room = await createRoom();
  const code = room.room.code;
  const gm = await client();
  const gmJoin = await request(gm, 'room:join', { code, name: 'Gemma', key: room.key });
  const a = await client();
  const aJoin = await request(a, 'room:join', { code, name: 'Ann' });
  const b = await client();
  const bJoin = await request(b, 'room:join', { code, name: 'Bo' });
  for (const s of [gm, a, b]) await request(s, 'room:sync');
  return { code, gm, a, b, gmMe: gmJoin.me, aMe: aJoin.me, bMe: bJoin.me, aKey: aJoin.key };
}

// ------------------------------------------------------------ pure rules

test('rules: modifiers, proficiency bonus and derived numbers', () => {
  assert.deepEqual([1, 4, 5, 8, 9, 12, 13, 16, 17, 20].map(profBonus), [2, 2, 3, 3, 4, 4, 5, 5, 6, 6]);
  const d = defaultSheet({
    level: 5,
    abilities: { str: 16, dex: 14, con: 13, int: 8, wis: 12, cha: 10 },
    saves: { str: true, con: true },
    skills: { athletics: 1, stealth: 2 },
    jack: true,
    initBonus: 1,
    spellAbility: 'wis',
  });
  const x = derive(d);
  assert.equal(SKILLS.length, 18);
  assert.equal(x.pb, 3);
  assert.deepEqual(x.mods, { str: 3, dex: 2, con: 1, int: -1, wis: 1, cha: 0 });
  assert.equal(x.saves.str, 6);
  assert.equal(x.saves.dex, 2);
  assert.equal(x.skills.athletics, 6);
  assert.equal(x.skills.stealth, 8); // expertise
  assert.equal(x.skills.arcana, -1 + 1); // jack of all trades: half of 3
  assert.equal(x.init, 2 + 1 + 1);
  assert.equal(x.passivePerception, 10 + 1 + 1);
  assert.equal(x.spellDC, 8 + 3 + 1);
  assert.equal(x.spellAttack, 4);
});

test('rules: normalize is lenient, ops are strict', () => {
  const d = normalizeSheet({
    name: '  Thorin\u0000  Oakenshield ',
    level: 99,
    abilities: { str: 'abc', dex: 40 },
    attacks: [{ id: 'bad id!', name: 'Axe', damage: '1d8' }, 'junk', { id: 'x1', damage: 'rm -rf /' }],
    __proto__: { polluted: true },
    extra: 'ignored',
  });
  assert.equal(d.name, 'Thorin Oakenshield');
  assert.equal(d.level, 20);
  assert.equal(d.abilities.str, 10);
  assert.equal(d.abilities.dex, 30);
  assert.equal(d.attacks.length, 2);
  assert.match(d.attacks[0].id, /^[A-Za-z0-9_-]+$/);
  assert.equal(d.attacks[1].damage, '');
  assert.equal(d.extra, undefined);
  assert.equal(normalizeSheet(exportSheet(d)).name, 'Thorin Oakenshield');

  assert.throws(() => applyOp(d, { op: 'set', path: ['abilities', 'str'], value: 'lots' }), SheetError);
  assert.throws(() => applyOp(d, { op: 'set', path: ['__proto__', 'x'], value: 1 }), SheetError);
  assert.throws(() => applyOp(d, { op: 'set', path: ['abilities'], value: {} }), SheetError);
  assert.throws(() => applyOp(d, { op: 'set', path: ['attacks', d.attacks[0].id, 'damage'], value: '<script>' }), SheetError);
  assert.equal(applyOp(d, { op: 'set', path: ['abilities', 'str'], value: '18' }).value, 18);
  assert.equal(applyOp(d, { op: 'set', path: ['abilities', 'str'], value: 45 }).value, 30);

  const add = applyOp(d, { op: 'add', path: ['spells'], item: { name: 'Fire Bolt', level: 0, attack: true, roll: '1d10' } });
  assert.equal(d.spells.length, 1);
  assert.equal(applyOp(d, { op: 'add', path: ['spells'], item: add.item }).skipped, true); // idempotent
  applyOp(d, { op: 'set', path: ['spells', add.item.id, 'name'], value: 'Fire Bolt!' });
  assert.equal(d.spells[0].name, 'Fire Bolt!');
  assert.equal(applyOp(d, { op: 'set', path: ['spells', 'gone', 'name'], value: 'x' }).skipped, true);
  applyOp(d, { op: 'remove', path: ['spells'], id: add.item.id });
  applyOp(d, { op: 'remove', path: ['spells'], id: add.item.id });
  assert.equal(d.spells.length, 0);
});

test('rules: roll building, crits, slots and roll effects', () => {
  const d = defaultSheet({ name: 'Ann', level: 3, abilities: { dex: 16, con: 14 }, skills: { stealth: 1 }, hitDie: 'd10', hp: 5, hpMax: 20 });
  assert.deepEqual(buildRoll(d, { kind: 'skill', key: 'stealth', mode: 'adv' }).expression, '2d20kh1+5');
  assert.equal(buildRoll(d, { kind: 'save', key: 'str', mode: 'dis' }).expression, '2d20kl1');
  assert.match(buildRoll(d, { kind: 'ability', key: 'dex' }).label, /^Ann · Dexterity check$/);
  applyOp(d, { op: 'add', path: ['attacks'], item: { id: 'bow', name: 'Shortbow', ability: 'dex', damage: '1d6', damageType: 'piercing' } });
  assert.equal(buildRoll(d, { kind: 'attack', key: 'bow' }).expression, '1d20+5');
  assert.equal(buildRoll(d, { kind: 'damage', key: 'bow' }).expression, '1d6+3');
  assert.equal(buildRoll(d, { kind: 'damage', key: 'bow', crit: true }).expression, '2d6+3');
  assert.equal(critExpression('d8+2d6-1'), '2d8+4d6-1');
  assert.throws(() => buildRoll(d, { kind: 'skill', key: 'juggling' }), SheetError);
  assert.throws(() => buildRoll(d, { kind: 'spellattack' }), SheetError);

  assert.deepEqual(Object.values(slotsFor('Wizard', 5)), [4, 3, 2, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(Object.values(slotsFor('Paladin', 1)), [0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(Object.values(slotsFor('Ranger', 5)), [4, 2, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(Object.values(slotsFor('Warlock', 11)), [0, 0, 0, 0, 3, 0, 0, 0, 0]);
  assert.deepEqual(Object.values(slotsFor('Fighter', 20)), [0, 0, 0, 0, 0, 0, 0, 0, 0]);

  const hd = buildRoll(d, { kind: 'hitdie' });
  assert.equal(hd.expression, '1d10+2');
  const ops = rollEffects(d, hd, { total: 8 });
  for (const op of ops) applyOp(d, op);
  assert.equal(d.hp, 13);
  assert.equal(d.hitDiceUsed, 1);

  const ds = buildRoll(d, { kind: 'deathsave' });
  for (const op of rollEffects(d, ds, { total: 1, crit: 'fail' })) applyOp(d, op);
  assert.equal(d.deathSaves.failure, 2);
  for (const op of rollEffects(d, ds, { total: 14, crit: null })) applyOp(d, op);
  assert.equal(d.deathSaves.success, 1);
  d.hp = 0;
  for (const op of rollEffects(d, ds, { total: 20, crit: 'success' })) applyOp(d, op);
  assert.deepEqual([d.hp, d.deathSaves.success, d.deathSaves.failure], [1, 0, 0]);
});

// ----------------------------------------------------------- integration

test('create, list, live edits and permissions', async () => {
  const { gm, a, b, aMe } = await table();

  // Ann creates her character; everyone gets the summary.
  const gmUpsert = nextEvent(gm, 'sheets:upsert');
  const bUpsert = nextEvent(b, 'sheets:upsert');
  const created = await request(a, 'sheets:create', { name: 'Ann the Bold' });
  assert.equal(created.ok, true);
  const id = created.sheet.id;
  assert.equal(created.sheet.ownerId, aMe.id);
  assert.equal(created.sheet.data.name, 'Ann the Bold');
  assert.equal((await gmUpsert).sheet.id, id);
  assert.equal((await bUpsert).sheet.ownerName, 'Ann');

  // Ann edits: Bo (viewer) receives the ops live with the next revision.
  const bChanged = nextEvent(b, 'sheets:changed', (e) => e.id === id);
  const upd = await request(a, 'sheets:update', {
    id,
    client: 'tabA',
    ops: [
      { op: 'set', path: ['abilities', 'dex'], value: 16 },
      { op: 'set', path: ['skills', 'stealth'], value: 2 },
      { op: 'add', path: ['attacks'], item: { id: 'dagger', name: 'Dagger', ability: 'dex', damage: '1d4' } },
    ],
  });
  assert.equal(upd.ok, true);
  assert.equal(upd.rev, 2);
  const change = await bChanged;
  assert.equal(change.rev, 2);
  assert.equal(change.client, 'tabA');
  assert.equal(change.ops.length, 3);

  // A bad op rejects the whole batch.
  const bad = await request(a, 'sheets:update', { id, ops: [{ op: 'set', path: ['level'], value: 5 }, { op: 'set', path: ['hp'], value: 'many' }] });
  assert.equal(bad.ok, false);
  const after = await request(b, 'sheets:get', { id });
  assert.equal(after.sheet.data.level, 1);
  assert.equal(after.sheet.data.abilities.dex, 16);
  assert.equal(after.sheet.rev, 2);

  // Bo can view but not edit, roll, delete or change visibility.
  for (const [event, data] of [
    ['sheets:update', { id, ops: [{ op: 'set', path: ['name'], value: 'Hacked' }] }],
    ['sheets:roll', { id, kind: 'skill', key: 'stealth' }],
    ['sheets:remove', { id }],
    ['sheets:meta', { id, private: true }],
    ['sheets:replace', { id, data: { name: 'Hacked' } }],
  ]) {
    const res = await request(b, event, data);
    assert.equal(res.ok, false, event);
  }

  // The GM can edit anything; players can't hand sheets over.
  assert.equal((await request(gm, 'sheets:update', { id, ops: [{ op: 'set', path: ['level'], value: 4 }] })).ok, true);
  assert.equal((await request(a, 'sheets:meta', { id, ownerId: aMe.id })).ok, false);

  // Players can't create sheets for others: ownerId is ignored.
  const sneaky = await request(b, 'sheets:create', { name: 'Not yours', ownerId: aMe.id });
  assert.equal(sneaky.sheet.ownerId !== aMe.id, true);

  // Garbage is rejected.
  assert.equal((await request(a, 'sheets:update', { id, ops: 'nope' })).ok, false);
  assert.equal((await request(a, 'sheets:update', { id: '../etc', ops: [] })).ok, false);
  assert.equal((await request(a, 'sheets:get', { id: 'missing' })).ok, false);
});

test('private sheets never reach other players', async () => {
  const { gm, a, b, aMe } = await table();
  const { sheet } = await request(a, 'sheets:create', { name: 'Secret Agent', private: true });
  assert.equal(sheet.private, true);

  const bSaw = collect(b, 'sheets:upsert');
  const bChanges = collect(b, 'sheets:changed');
  await request(a, 'sheets:update', { id: sheet.id, ops: [{ op: 'set', path: ['hp'], value: 3 }] });
  const denied = await request(b, 'sheets:get', { id: sheet.id });
  assert.equal(denied.ok, false);
  assert.equal((await request(gm, 'sheets:get', { id: sheet.id })).ok, true);

  // A fresh sync lists it for Ann and the GM, not for Bo.
  const lists = await Promise.all([a, b, gm].map((s) => {
    const p = nextEvent(s, 'sheets:list');
    request(s, 'room:sync');
    return p;
  }));
  const has = (l) => l.sheets.some((s) => s.id === sheet.id);
  assert.deepEqual(lists.map(has), [true, false, true]);

  // Making it public reveals it to Bo; private again removes it.
  const bUp = nextEvent(b, 'sheets:upsert', (e) => e.sheet.id === sheet.id);
  await request(a, 'sheets:meta', { id: sheet.id, private: false });
  assert.equal((await bUp).sheet.name, 'Secret Agent');
  const bGone = nextEvent(b, 'sheets:removed', (e) => e.id === sheet.id);
  await request(a, 'sheets:meta', { id: sheet.id, private: true });
  await bGone;
  bSaw.stop();
  bChanges.stop();
  assert.equal(bSaw.seen.filter((e) => e.sheet.id === sheet.id).length, 1); // only while it was public
  assert.equal(bChanges.seen.length, 0);

  // GM NPC sheets: private NPCs stay GM-only; the GM can hand a sheet to a player.
  const npc = await request(gm, 'sheets:create', { name: 'Lich', private: true });
  assert.equal(npc.sheet.ownerId, null);
  assert.equal((await request(a, 'sheets:get', { id: npc.sheet.id })).ok, false);
  const aGets = nextEvent(a, 'sheets:upsert', (e) => e.sheet.id === npc.sheet.id);
  await request(gm, 'sheets:meta', { id: npc.sheet.id, ownerId: aMe.id });
  assert.equal((await aGets).sheet.ownerId, aMe.id);
  assert.equal((await request(a, 'sheets:update', { id: npc.sheet.id, ops: [{ op: 'set', path: ['name'], value: 'My Lich' }] })).ok, true);
});

test('rolls go to chat with a label and update death saves', async () => {
  const { gm, a } = await table();
  const { sheet } = await request(a, 'sheets:create', { name: 'Rolly' });
  await request(a, 'sheets:update', {
    id: sheet.id,
    ops: [
      { op: 'set', path: ['abilities', 'dex'], value: 18 },
      { op: 'set', path: ['skills', 'stealth'], value: 1 },
      { op: 'add', path: ['attacks'], item: { id: 'rapier', name: 'Rapier', ability: 'dex', damage: '1d8', damageType: 'piercing' } },
    ],
  });

  const chat = nextEvent(gm, 'chat:message', (m) => m.kind === 'roll');
  const res = await request(a, 'sheets:roll', { id: sheet.id, kind: 'skill', key: 'stealth', mode: 'adv' });
  assert.equal(res.ok, true);
  assert.equal(res.roll.expression, '2d20kh1+6');
  const msg = await chat;
  assert.equal(msg.text, 'Rolly · Stealth (DEX) (advantage)');
  assert.equal(msg.roll.total, res.roll.total);

  const dmg = await request(a, 'sheets:roll', { id: sheet.id, kind: 'damage', key: 'rapier', crit: true });
  assert.equal(dmg.roll.expression, '2d8+4');
  assert.match(dmg.label, /Rapier — piercing damage \(critical\)/);

  // A GM-only roll is accepted (who sees it is the chat module's job).
  const gmRoll = await request(a, 'sheets:roll', { id: sheet.id, kind: 'init', visibility: 'gm' });
  assert.equal(gmRoll.ok, true);

  // Death save updates the sheet for everyone.
  await sleep(1100); // stay under the roll rate limit
  const changed = nextEvent(gm, 'sheets:changed', (e) => e.id === sheet.id && e.ops.some((o) => o.path[0] === 'deathSaves' || o.path[0] === 'hp'));
  const ds = await request(a, 'sheets:roll', { id: sheet.id, kind: 'deathsave' });
  assert.equal(ds.ok, true);
  assert.equal(ds.effects > 0, true);
  await changed;
  const after = (await request(a, 'sheets:get', { id: sheet.id })).sheet.data;
  const total = ds.roll.total;
  if (ds.roll.crit === 'success') assert.equal(after.hp >= 1, true);
  else if (total >= 10) assert.equal(after.deathSaves.success, 1);
  else assert.equal(after.deathSaves.failure, ds.roll.crit === 'fail' ? 2 : 1);

  assert.equal((await request(a, 'sheets:roll', { id: sheet.id, kind: 'explode' })).ok, false);
  assert.equal((await request(a, 'sheets:roll', { id: sheet.id, kind: 'spellattack' })).ok, false); // no casting ability
});

test('import, replace, delete and persistence across restarts', async () => {
  const { code, a, aKey } = await table();
  const imported = await request(a, 'sheets:create', {
    data: { format: 'rollhaven-sheet', version: 1, data: { name: 'Imported Ivy', level: 7, cls: 'Druid', spells: [{ name: 'Produce Flame', level: 0 }] } },
  });
  assert.equal(imported.ok, true);
  assert.equal(imported.sheet.data.name, 'Imported Ivy');
  assert.equal(imported.sheet.data.level, 7);
  assert.equal(imported.sheet.data.spells.length, 1);
  assert.equal((await request(a, 'sheets:create', { data: ['not', 'an', 'object'] })).ok, false);

  const id = imported.sheet.id;
  const replaced = await request(a, 'sheets:replace', { id, data: { name: 'Ivy v2', level: 8 } });
  assert.equal(replaced.sheet.data.name, 'Ivy v2');
  assert.equal(replaced.sheet.data.spells.length, 0);

  const big = await request(a, 'sheets:update', { id, ops: Array.from({ length: 61 }, () => ({ op: 'set', path: ['hp'], value: 1 })) });
  assert.equal(big.ok, false);

  // Restart the server on the same data dir: the sheet is still there.
  await srv.close();
  srv = await startServer({ port: 0, host: '127.0.0.1', dataDir, log: quiet });
  const s = await client();
  await request(s, 'room:join', { code, name: 'Ann', key: aKey });
  const list = nextEvent(s, 'sheets:list');
  await request(s, 'room:sync');
  const found = (await list).sheets.find((x) => x.id === id);
  assert.equal(found.name, 'Ivy v2');
  assert.equal(found.level, 8);

  assert.equal((await request(s, 'sheets:remove', { id })).ok, true);
  assert.equal((await request(s, 'sheets:get', { id })).ok, false);
});

test('services.sheets hooks for other modules', async () => {
  const { code, a } = await table();
  const { sheet } = await request(a, 'sheets:create', { name: 'Hooked' });
  const svc = srv.services?.sheets;
  assert.ok(svc, "services.sheets is registered")
  assert.equal(svc.get(code, sheet.id).data.name, 'Hooked');
  const changed = nextEvent(a, 'sheets:changed', (e) => e.id === sheet.id);
  svc.update(code, sheet.id, [{ op: 'set', path: ['hp'], value: 4 }]);
  assert.equal((await changed).ops[0].value, 4);
  assert.equal(svc.summary(code, sheet.id).hp, 4);
});
