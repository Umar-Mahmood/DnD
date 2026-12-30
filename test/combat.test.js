// F-031 combat automation: targeting (markers filtered by visibility), attack
// rolls vs AC with hit/miss cards, crits, one-click damage with resist / vuln /
// immune and temp HP, undo, saving-throw effects from AoE templates (GM rolls
// NPC saves, players are prompted), concentration checks, permissions, the
// backup contributor, and leak tests (hidden tokens, private monster AC, NPC
// save totals, secret cards, chat history).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import { writeZip, readZip } from '../server/modules/backup/zip.js';
import {
  attackOutcome,
  concentrationDC,
  critExpression,
  finalDamage,
  parseDefenses,
  suggestMultiplier,
  tokenInTemplate,
} from '../public/js/modules/combat-rules.js';

const quiet = { log() {}, info() {}, warn() {}, error() {} };
let srv;
let dataDir;
const clients = [];

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-combat-'));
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
const ok = async (socket, event, data) => {
  const res = await request(socket, event, data);
  assert.equal(res.ok, true, `${event}: ${res.error}`);
  return res;
};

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

function recorder(socket) {
  const seen = [];
  socket.onAny((event, data) => seen.push({ event, data, json: JSON.stringify(data) }));
  return seen;
}

/** GM (Gemma) + players Ann and Bo, synced; keeps each one's latest combat:state. */
async function table() {
  const res = await fetch(`${srv.url}/api/rooms`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ roomName: 'Combat', playerName: 'Gemma' }),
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
    states[k] = null;
    s.on('combat:state', (st) => (states[k] = st));
  }
  for (const s of [gm, a, b]) await request(s, 'room:sync');
  return { code, key: room.key, gm, a, b, gmMe: gmJoin.me, aMe: aJoin.me, bMe: bJoin.me, states };
}

async function token(socket, name, extra = {}) {
  return (await ok(socket, 'token:add', { name, x: 100, y: 100, ...extra })).token;
}

/** A player's hero: token linked to their own sheet (AC 16, a longsword), HP 20/20. */
async function hero(socket, name, { x = 100, y = 100, hp = 20, ac = 16, saves = {} } = {}) {
  const sheet = (
    await ok(socket, 'sheets:create', {
      name,
      data: {
        name,
        hp,
        hpMax: hp,
        ac,
        abilities: { str: 16, dex: 14, con: 14, int: 10, wis: 10, cha: 10 },
        saves,
        attacks: [{ name: 'Longsword', ability: 'str', prof: true, damage: '1d8', damageType: 'slashing' }],
      },
    })
  ).sheet;
  const tok = await token(socket, name, { x, y });
  await ok(socket, 'sheetlink:link', { tokenId: tok.id, sheetId: sheet.id });
  await sleep(20);
  return { tok, sheet };
}

const hpOf = (code, id) => srv.services.tokenstatus.get(code, id);

// ------------------------------------------------------------------ rules
test('rules: concentration DC, damage multipliers, attack outcome, crit dice, templates, defences', () => {
  assert.equal(concentrationDC(5), 10);
  assert.equal(concentrationDC(21), 10);
  assert.equal(concentrationDC(22), 11);
  assert.equal(concentrationDC(45), 22);

  assert.equal(finalDamage(13), 13);
  assert.equal(finalDamage(13, { mult: 0.5 }), 6, 'resistance rounds down');
  assert.equal(finalDamage(13, { mult: 2 }), 26);
  assert.equal(finalDamage(13, { mult: 0 }), 0);
  assert.equal(finalDamage(13, { saved: true }), 6, 'half on a save');
  assert.equal(finalDamage(13, { saved: true, half: false }), 0);
  assert.equal(finalDamage(13, { saved: true, mult: 0.5 }), 3, 'half, then resistance');
  assert.equal(finalDamage(13, { mult: 3 }), 13, 'unknown multiplier = normal');

  assert.deepEqual(attackOutcome({ total: 15, crit: null }, 15), { hit: true, crit: false, fumble: false });
  assert.deepEqual(attackOutcome({ total: 14, crit: null }, 15), { hit: false, crit: false, fumble: false });
  assert.deepEqual(attackOutcome({ total: 3, crit: 'success' }, 30), { hit: true, crit: true, fumble: false }, 'nat 20 always hits');
  assert.deepEqual(attackOutcome({ total: 40, crit: 'fail' }, 10), { hit: false, crit: false, fumble: true }, 'nat 1 always misses');
  assert.equal(attackOutcome({ total: 12, crit: null }, null).hit, null, 'unknown AC: the GM decides');

  assert.equal(critExpression('1d8+2d6+3'), '2d8+4d6+3');

  const grid = { size: 70, offsetX: 0, offsetY: 0 };
  const sphere = { shape: 'sphere', x: 0, y: 0, angle: 0, size: 10 }; // 140 px radius
  assert.equal(tokenInTemplate(sphere, { x: 100, y: 0, size: 1 }, grid, 5), true);
  assert.equal(tokenInTemplate(sphere, { x: 200, y: 0, size: 1 }, grid, 5), false);
  assert.equal(tokenInTemplate(sphere, { x: 160, y: 0, size: 2 }, grid, 5), true, 'a large token counts when any of its squares is inside');

  const d = parseDefenses('AC 17\nResistances cold; bludgeoning, piercing, and slashing from nonmagical attacks\nImmunities fire, poison\nVulnerabilities radiant');
  assert.equal(suggestMultiplier(d, 'fire'), 0);
  assert.equal(suggestMultiplier(d, 'Cold'), 0.5);
  assert.equal(suggestMultiplier(d, 'slashing'), 0.5);
  assert.equal(suggestMultiplier(d, 'radiant'), 2);
  assert.equal(suggestMultiplier(d, 'acid'), null);
  assert.equal(suggestMultiplier(d, ''), null);
});

// ------------------------------------------------------------------ targeting
test('targeting: markers reach players who can see both tokens; hidden targets are never sent', async () => {
  const t = await table();
  const ann = await token(t.a, 'Ann token');
  const goblin = await token(t.gm, 'Goblin');
  const lurker = await token(t.gm, 'Lurker', { hidden: true });
  const seenA = recorder(t.a);
  const seenB = recorder(t.b);

  // Ann targets the goblin from her token; Bo sees the marker too.
  await ok(t.a, 'combat:target', { tokenIds: [goblin.id], sourceId: ann.id });
  await sleep(40);
  assert.deepEqual(t.states.b.targets.map((x) => [x.by, x.sourceId, x.ids]), [[t.aMe.id, ann.id, [goblin.id]]]);
  assert.deepEqual(t.states.gm.targets[0].ids, [goblin.id]);

  // A player cannot target what they cannot see.
  const bad = await request(t.a, 'combat:target', { tokenIds: [lurker.id] });
  assert.equal(bad.ok, false);

  // The GM targets the hidden lurker and the goblin: players only see the goblin marker.
  await ok(t.gm, 'combat:target', { tokenIds: [lurker.id, goblin.id] });
  await sleep(40);
  const gmEntryForB = t.states.b.targets.find((x) => x.by === t.gmMe.id);
  assert.deepEqual(gmEntryForB.ids, [goblin.id]);

  // The GM targets from the hidden lurker: "both tokens" rule hides the whole marker.
  await ok(t.gm, 'combat:target', { tokenIds: [ann.id], sourceId: lurker.id });
  await sleep(40);
  assert.equal(t.states.b.targets.some((x) => x.by === t.gmMe.id), false);
  assert.equal(t.states.gm.targets.find((x) => x.by === t.gmMe.id).sourceId, lurker.id);

  for (const seen of [seenA, seenB]) {
    assert.equal(seen.some((e) => e.json.includes(lurker.id) || e.json.includes('Lurker')), false, 'hidden token never leaks');
  }

  // Clearing.
  await ok(t.a, 'combat:target', { tokenIds: [] });
  await sleep(40);
  assert.equal(t.states.b.targets.some((x) => x.by === t.aMe.id), false);
});

// ------------------------------------------------------------------ attacks
test('attack: sheet attack vs private monster AC -> Hit/Miss only for players, AC + defence hints for the GM', async () => {
  const t = await table();
  const { tok: annTok } = await hero(t.a, 'Ann Hero');
  const spawn = await ok(t.gm, 'compendium:spawn', { id: 'skeleton', x: 160, y: 100, count: 1, layer: 'tokens', sheet: true });
  const skel = spawn.tokens[0];
  const opts = await ok(t.a, 'combat:options', { tokenId: annTok.id });
  assert.equal(opts.linked, true);
  const sword = opts.attacks.find((x) => x.name === 'Longsword');
  assert.equal(sword.toHit, 5, 'STR +3 + proficiency 2');
  assert.equal(sword.damage, '1d8+3');

  const gmCard = nextEvent(t.gm, 'chat:message', (m) => m.kind === 'card');
  const bCard = nextEvent(t.b, 'chat:message', (m) => m.kind === 'card');
  const res = await ok(t.a, 'combat:attack', { attackerId: annTok.id, targetIds: [skel.id], attackId: sword.id, mode: 'adv' });
  const mine = res.message.card;
  assert.equal(mine.kind, 'attack');
  assert.equal(mine.mode, 'adv');
  assert.equal(mine.targets.length, 1);
  const row = mine.targets[0];
  assert.equal(row.ac, undefined, 'the private monster AC is not shown to its attacker');
  assert.equal(typeof row.hit, 'boolean');
  assert.match(row.attack.expression, /^2d20kh1\+5$/);
  if (row.hit) assert.ok(row.damage.total >= 1);
  else assert.equal(row.damage, null);
  if (row.crit) assert.match(row.damage.expression, /^2d8\+3$/, 'crit doubles the dice');

  const g = (await gmCard).card.targets[0];
  assert.equal(g.ac, 13, 'the GM sees the AC');
  assert.equal(g.suggest, null, 'skeletons are not resistant to slashing');
  assert.equal(g.seen, undefined, 'snapshot lists are not sent');
  const bo = (await bCard).card.targets[0];
  assert.equal(bo.ac, undefined);
  assert.equal(bo.hit, row.hit);
  assert.equal((await bCard).card.perm.apply, false, 'Bo did not make the attack');

  // Defence hint: a skeleton is vulnerable to bludgeoning.
  const club = await ok(t.gm, 'combat:attack', { attackerId: skel.id, targetIds: [skel.id], custom: { name: 'Mace', toHit: 3, damage: '1d6', damageType: 'bludgeoning' } });
  assert.equal(club.message.card.targets[0].suggest, 2);
});

test('attack: a player sees the AC of their own token; others do not', async () => {
  const t = await table();
  const { tok: annTok } = await hero(t.a, 'Ann Hero', { ac: 17 });
  const orc = await token(t.gm, 'Orc');
  const aCard = nextEvent(t.a, 'chat:message', (m) => m.kind === 'card');
  const bCard = nextEvent(t.b, 'chat:message', (m) => m.kind === 'card');
  await ok(t.gm, 'combat:attack', { attackerId: orc.id, targetIds: [annTok.id], custom: { name: 'Greataxe', toHit: 5, damage: '1d12+3', damageType: 'slashing' } });
  assert.equal((await aCard).card.targets[0].ac, 17);
  assert.equal((await bCard).card.targets[0].ac, undefined);
});

test('damage: resist / vuln / immune buttons, temp HP, undo, permissions', async () => {
  const t = await table();
  const ann = await token(t.a, 'Ann token');
  const ogre = await token(t.gm, 'Ogre');
  await ok(t.gm, 'tokenstatus:set', { id: ogre.id, hp: 30, max: 30, temp: 3 });

  // Fixed damage 5 against a token without a sheet (AC unknown): the GM marks the hit.
  // 1d1+4 = 5 (6 on a natural 20: crit dice doubled), so damage is read from the card.
  let dmg = 0;
  const attack = async (socket, attackerId) => {
    const res = await ok(socket, 'combat:attack', { attackerId, targetIds: [ogre.id], custom: { name: 'Bolt', toHit: 4, damage: '1d1+4', damageType: 'force' } });
    const r = await ok(t.gm, 'combat:resolve', { messageId: res.messageId, tokenId: ogre.id, hit: true });
    const row = r.message.card.targets[0];
    dmg = row.damage.total;
    assert.equal(dmg, row.crit ? 6 : 5);
    return res.messageId;
  };

  const id1 = await attack(t.a, ann.id);
  const d1 = dmg;
  // Players cannot resolve, other players cannot apply someone else's damage.
  assert.equal((await request(t.a, 'combat:resolve', { messageId: id1, tokenId: ogre.id, hit: true })).ok, false);
  const boTry = await request(t.b, 'combat:apply', { messageId: id1, tokenId: ogre.id });
  assert.equal(boTry.ok, false);
  // Ann applies her own damage (players may, by default): temp HP first.
  const applied = await ok(t.a, 'combat:apply', { messageId: id1, tokenId: ogre.id, mult: 1 });
  assert.equal(applied.applied[0].amount, d1);
  let hp = 30 - (d1 - 3);
  assert.deepEqual([hpOf(t.code, ogre.id).hp, hpOf(t.code, ogre.id).temp], [hp, 0]);
  assert.equal((await request(t.a, 'combat:apply', { messageId: id1, tokenId: ogre.id })).ok, false, 'no double application');
  assert.equal(applied.message.card.targets[0].applied.amount, d1);

  const id2 = await attack(t.gm, ogre.id);
  await ok(t.gm, 'combat:apply', { messageId: id2, tokenId: ogre.id, mult: 0.5 });
  hp -= Math.floor(dmg / 2);
  assert.equal(hpOf(t.code, ogre.id).hp, hp, 'resistance: half, rounded down');
  const afterResist = hp;
  const id3 = await attack(t.gm, ogre.id);
  await ok(t.gm, 'combat:apply', { messageId: id3, tokenId: ogre.id, mult: 2 });
  hp -= dmg * 2;
  assert.equal(hpOf(t.code, ogre.id).hp, hp, 'vulnerability: double');
  const id4 = await attack(t.gm, ogre.id);
  await ok(t.gm, 'combat:apply', { messageId: id4, tokenId: ogre.id, mult: 0 });
  assert.equal(hpOf(t.code, ogre.id).hp, hp, 'immunity: 0');
  assert.equal((await request(t.gm, 'combat:apply', { messageId: id4, tokenId: ogre.id, mult: 3 })).ok, false);

  // Undo: the GM undoes the newest application (immunity, 0), then the ×2.
  await ok(t.gm, 'combat:undo');
  await ok(t.gm, 'combat:undo');
  assert.equal(hpOf(t.code, ogre.id).hp, afterResist);
  // Ann undoes her own one: temp HP comes back too.
  const cardUpdate = nextEvent(t.a, 'chat:card', (m) => m.id === id1);
  const undone = await ok(t.a, 'combat:undo');
  assert.equal(undone.undone.amount, d1);
  assert.deepEqual([hpOf(t.code, ogre.id).hp, hpOf(t.code, ogre.id).temp], [afterResist + d1 - 3, 3]);
  assert.equal((await cardUpdate).card.targets[0].applied.undone, true);
  assert.equal((await request(t.a, 'combat:undo')).ok, false, 'nothing of Ann left to undo');
  // An undone application can be applied again.
  await ok(t.a, 'combat:apply', { messageId: id1, tokenId: ogre.id });
  assert.equal(hpOf(t.code, ogre.id).temp, 0);

  // GM-configurable: players may not apply damage any more.
  await ok(t.gm, 'combat:settings', { playersApply: false });
  const id5 = await attack(t.a, ann.id);
  assert.equal((await request(t.a, 'combat:apply', { messageId: id5, tokenId: ogre.id })).ok, false);
  await ok(t.gm, 'combat:apply', { messageId: id5, tokenId: ogre.id });

  // Automation off: no attacks at all.
  await ok(t.gm, 'combat:settings', { enabled: false });
  await sleep(30);
  assert.equal(t.states.a.settings.enabled, false);
  const off = await request(t.a, 'combat:attack', { attackerId: ann.id, targetIds: [ogre.id], custom: { name: 'x', toHit: 1, damage: '1d4' } });
  assert.equal(off.ok, false);
  assert.match(off.error, /turned off/);
});

test('attack validation: controlled attacker, visible targets, sane dice', async () => {
  const t = await table();
  const ann = await token(t.a, 'Ann token');
  const bo = await token(t.b, 'Bo token');
  const custom = { name: 'Hit', toHit: 2, damage: '1d4' };
  assert.equal((await request(t.a, 'combat:attack', { attackerId: bo.id, targetIds: [ann.id], custom })).ok, false, "not Ann's token");
  assert.equal((await request(t.a, 'combat:attack', { attackerId: ann.id, targetIds: [], custom })).ok, false, 'no targets');
  assert.equal((await request(t.a, 'combat:attack', { attackerId: ann.id, targetIds: [bo.id], custom: { ...custom, damage: '1d4;drop' } })).ok, false);
  assert.equal((await request(t.a, 'combat:options', { tokenId: bo.id })).ok, false);
  // Default targets: my current targets.
  await ok(t.a, 'combat:target', { tokenIds: [bo.id], sourceId: ann.id });
  const res = await ok(t.a, 'combat:attack', { attackerId: ann.id, custom });
  assert.equal(res.message.card.targets[0].tokenId, bo.id);
});

// ------------------------------------------------------------------ saves
test('save effect from a template: tokens inside, player prompted, GM rolls NPC saves, full/half damage', async () => {
  const t = await table();
  const { tok: annTok } = await hero(t.a, 'Ann Hero', { x: 100, y: 100, hp: 40, saves: { dex: true } });
  const spawn = await ok(t.gm, 'compendium:spawn', { id: 'goblin', x: 150, y: 100, count: 1, layer: 'tokens', sheet: true });
  const gob = spawn.tokens[0];
  await ok(t.gm, 'tokenstatus:set', { id: gob.id, hp: 40, max: 40 });
  const far = await token(t.gm, 'Far away', { x: 900, y: 900 });
  const tpl = (await ok(t.gm, 'measure:template:add', { shape: 'sphere', x: 100, y: 100, angle: 0, size: 10 })).template;

  // A player cannot use the GM's template.
  assert.equal((await request(t.a, 'combat:save', { templateId: tpl.id, ability: 'dex', dc: 12 })).ok, false);

  const prompt = nextEvent(t.a, 'combat:prompt');
  const bCard = nextEvent(t.b, 'chat:message', (m) => m.kind === 'card');
  const res = await ok(t.gm, 'combat:save', { templateId: tpl.id, ability: 'dex', dc: 12, damage: '1d1+9', damageType: 'fire', half: true, label: 'Fireball' });
  const ids = res.message.card.targets.map((x) => x.tokenId).sort();
  assert.deepEqual(ids, [annTok.id, gob.id].sort(), 'only the tokens inside the sphere');
  assert.equal(ids.includes(far.id), false);
  assert.equal(res.message.card.damageRoll.total, 10);
  const p = await prompt;
  assert.deepEqual([p.messageId, p.tokenId, p.ability, p.dc, p.kind], [res.messageId, annTok.id, 'dex', 12, 'save']);
  const bo = await bCard;
  assert.deepEqual(bo.card.perm.roll, [], 'Bo rolls for nobody');

  // Bo cannot roll Ann's save; Ann cannot roll the goblin's.
  assert.equal((await request(t.b, 'combat:roll', { messageId: res.messageId, tokenId: annTok.id })).ok, false);
  assert.equal((await request(t.a, 'combat:roll', { messageId: res.messageId, tokenId: gob.id })).ok, false);
  assert.equal((await request(t.a, 'combat:roll', { messageId: res.messageId, npcs: true })).ok, false);

  // GM rolls the NPC saves: players learn only success / failure.
  const aUpdate = nextEvent(t.a, 'chat:card', (m) => m.id === res.messageId && m.card.targets.some((x) => x.tokenId === gob.id && x.save));
  const npc = await ok(t.gm, 'combat:roll', { messageId: res.messageId, npcs: true });
  assert.deepEqual(npc.rolled, [gob.id]);
  const gmSave = npc.message.card.targets.find((x) => x.tokenId === gob.id).save;
  assert.equal(typeof gmSave.total, 'number', 'the GM sees the total');
  const playerSave = (await aUpdate).card.targets.find((x) => x.tokenId === gob.id).save;
  assert.deepEqual(Object.keys(playerSave), ['success'], 'players see only the outcome of NPC saves');

  // Ann rolls hers: DEX +2, proficient +2.
  const mine = await ok(t.a, 'combat:roll', { messageId: res.messageId, tokenId: annTok.id, mode: 'normal' });
  const annSave = mine.message.card.targets.find((x) => x.tokenId === annTok.id).save;
  assert.match(annSave.roll.expression, /^1d20\+4$/);
  assert.equal((await request(t.a, 'combat:roll', { messageId: res.messageId, tokenId: annTok.id })).ok, false, 'one roll');

  // Apply all: 10 on a failure, 5 on a success.
  const all = await ok(t.gm, 'combat:applyAll', { messageId: res.messageId });
  assert.equal(all.applied.length, 2);
  const card = all.message.card;
  for (const row of card.targets) {
    const want = row.save.success ? 5 : 10;
    assert.equal(row.applied.amount, want);
    assert.equal(hpOf(t.code, row.tokenId).hp, 40 - want);
  }
  await sleep(40);
  // The hero's sheet follows its token (sheetlink).
  const sheet = srv.services.sheets.get(t.code, srv.services.sheetlink.sheetOf(t.code, annTok.id));
  assert.equal(sheet.data.hp, hpOf(t.code, annTok.id).hp);
});

test('save effect: no damage on success when half is off; the GM can mark saves by hand', async () => {
  const t = await table();
  const ann = await token(t.a, 'Ann token');
  await ok(t.gm, 'tokenstatus:set', { id: ann.id, hp: 20, max: 20 });
  const res = await ok(t.gm, 'combat:save', { targetIds: [ann.id], ability: 'wis', dc: 14, damage: '1d1+5', half: false, label: 'Phantasm' });
  await ok(t.gm, 'combat:resolve', { messageId: res.messageId, tokenId: ann.id, success: true });
  const applied = await ok(t.gm, 'combat:apply', { messageId: res.messageId, tokenId: ann.id });
  assert.equal(applied.applied[0].amount, 0);
  assert.equal(hpOf(t.code, ann.id).hp, 20);
});

// ------------------------------------------------------------------ concentration
test('concentration: damage prompts a CON save at max(10, dmg/2); 0 HP drops it; undo restores it', async () => {
  const t = await table();
  const { tok: annTok } = await hero(t.a, 'Ann Hero', { hp: 30 });
  const ogre = await token(t.gm, 'Ogre');
  await ok(t.a, 'combat:concentrate', { tokenId: annTok.id, spell: 'Bless' });
  await sleep(40);
  assert.deepEqual(t.states.a.concentration[annTok.id], { spell: 'Bless' });
  assert.deepEqual(t.states.b.concentration[annTok.id], {}, 'others see that Ann concentrates, not on what');

  const hit = async (dmg) => {
    const res = await ok(t.gm, 'combat:attack', { attackerId: ogre.id, targetIds: [annTok.id], custom: { name: 'Club', toHit: 6, damage: `1d1+${dmg - 1}` } });
    await ok(t.gm, 'combat:resolve', { messageId: res.messageId, tokenId: annTok.id, hit: true });
    return res.messageId;
  };

  const prompt = nextEvent(t.a, 'combat:prompt', (p) => p.kind === 'concentration');
  const conCard = nextEvent(t.gm, 'chat:message', (m) => m.kind === 'card' && m.card.kind === 'concentration');
  const id = await hit(24);
  await ok(t.gm, 'combat:apply', { messageId: id, tokenId: annTok.id });
  const p = await prompt;
  assert.equal(p.dc, 12);
  assert.equal(p.ability, 'con');
  const cc = await conCard;
  assert.equal(cc.card.title, 'Concentration: Bless');
  const rolled = await ok(t.a, 'combat:roll', { messageId: p.messageId, tokenId: annTok.id });
  const save = rolled.message.card.targets[0].save;
  assert.match(save.roll.expression, /^1d20\+2$/, 'CON +2');
  await sleep(40);
  assert.equal(!!t.states.a.concentration[annTok.id], save.success, 'a failed check ends concentration');

  // Drop to 0 HP: concentration ends at once, undo brings it back.
  await ok(t.a, 'combat:concentrate', { tokenId: annTok.id, spell: 'Bless' });
  const id2 = await hit(100);
  const res = await ok(t.gm, 'combat:apply', { messageId: id2, tokenId: annTok.id });
  assert.equal(res.message.card.targets[0].applied.droppedConcentration, true);
  await sleep(40);
  assert.equal(t.states.a.concentration[annTok.id], undefined);
  await ok(t.gm, 'combat:undo');
  await sleep(40);
  assert.deepEqual(t.states.a.concentration[annTok.id], { spell: 'Bless' });
  assert.ok(hpOf(t.code, annTok.id).hp > 0);

  // Bo cannot touch Ann's concentration.
  assert.equal((await request(t.b, 'combat:concentrate', { tokenId: annTok.id, spell: null })).ok, false);
});

// ------------------------------------------------------------------ leaks
test('leaks: hidden attackers and targets, NPC spell names, secret cards, chat history after reload', async () => {
  const t = await table();
  const ann = await token(t.a, 'Ann token');
  const lurker = await token(t.gm, 'Lurker Wraith', { hidden: true });
  const seenA = recorder(t.a);
  const seenB = recorder(t.b);

  // The hidden lurker attacks Ann: Ann learns there was an attack, not by whom.
  const aCard = nextEvent(t.a, 'chat:message', (m) => m.kind === 'card');
  await ok(t.gm, 'combat:attack', { attackerId: lurker.id, targetIds: [ann.id, lurker.id], custom: { name: 'Claw', toHit: 4, damage: '1d6' } });
  const c = (await aCard).card;
  assert.deepEqual(c.source, { name: 'An unseen creature' });
  assert.deepEqual(c.targets.map((x) => x.tokenId), [ann.id], 'the hidden target is left out');

  // A save effect only on hidden creatures: players get no card at all.
  await ok(t.gm, 'combat:concentrate', { tokenId: lurker.id, spell: 'Darkness' });
  await ok(t.gm, 'combat:save', { targetIds: [lurker.id], ability: 'con', dc: 10, damage: '1d1+2', label: 'Lurker only' });
  // Damage to the concentrating hidden lurker: its concentration card stays with the GM.
  const s = await ok(t.gm, 'combat:save', { targetIds: [lurker.id], ability: 'con', dc: 10, damage: '1d1+2' });
  await ok(t.gm, 'combat:resolve', { messageId: s.messageId, tokenId: lurker.id, success: false });
  await ok(t.gm, 'combat:apply', { messageId: s.messageId, tokenId: lurker.id });

  // A secret GM card: nothing reaches the players.
  await ok(t.gm, 'combat:save', { targetIds: [ann.id], ability: 'wis', dc: 15, label: 'Secret Whisper', secret: true });
  await sleep(80);

  // Reload: history goes through the same per-viewer views.
  const history = nextEvent(t.a, 'chat:history');
  await request(t.a, 'room:sync');
  const h = await history;
  assert.ok(h.some((m) => m.kind === 'card'), 'Ann keeps her attack card');
  await sleep(40);

  for (const seen of [seenA, seenB]) {
    const all = seen.map((e) => e.json).join('\n');
    assert.equal(all.includes(lurker.id), false, 'hidden token id never sent');
    assert.equal(all.includes('Lurker'), false, 'hidden token name never sent');
    assert.equal(all.includes('Darkness'), false, 'NPC spell name never sent');
    assert.equal(all.includes('Secret Whisper'), false, 'secret card never sent');
    const combatTraffic = seen.filter((e) => /^(combat|chat):/.test(e.event)).map((e) => e.json).join('\n');
    assert.equal(/"(hp|max|temp)"/.test(combatTraffic), false, 'no HP on combat traffic');
  }
  // Bo sees Ann's token, so he sees the (redacted) attack on her.
  assert.ok(seenB.some((e) => e.event === 'chat:message' && e.data.kind === 'card'));
});

test('leaks: cards on a private monster never carry its AC, live or in history', async () => {
  const t = await table();
  const ann = await token(t.a, 'Ann token');
  const spawn = await ok(t.gm, 'compendium:spawn', { id: 'goblin', x: 160, y: 100, count: 1, layer: 'tokens', sheet: true });
  const gob = spawn.tokens[0];
  const seenA = recorder(t.a);
  for (let i = 0; i < 3; i++) {
    await ok(t.a, 'combat:attack', { attackerId: ann.id, targetIds: [gob.id], custom: { name: `Stab ${i}`, toHit: 4, damage: '1d4' } });
  }
  const history = nextEvent(t.a, 'chat:history');
  await request(t.a, 'room:sync');
  const cards = (await history).filter((m) => m.kind === 'card');
  assert.equal(cards.length, 3);
  for (const e of [...seenA.filter((x) => x.data?.card), ...cards.map((data) => ({ data }))]) {
    for (const row of e.data.card.targets) assert.equal('ac' in row, false, 'no AC for a private monster');
    assert.equal(JSON.stringify(e.data.card).includes('acSeen'), false);
    assert.equal(JSON.stringify(e.data.card).includes('defenses'), false);
  }
});

// ------------------------------------------------------------------ backup
test('backup: settings and concentration survive export / import', async () => {
  const t = await table();
  const ann = await token(t.a, 'Ann token');
  await ok(t.gm, 'combat:settings', { playersApply: false, concentration: false, autoApply: true });
  await ok(t.gm, 'combat:settings', { conditions: 'suggest', exhaustionRules: '5.2' });
  await ok(t.a, 'combat:concentrate', { tokenId: ann.id, spell: 'Shield of Faith' });
  const exp = await srv.services.backup.exportRoom(t.code);
  const imp = await srv.services.backup.importArchive(exp.buffer, { gmName: 'Gemma' });
  const code = imp.room.code;
  const settings = srv.services.combat.settings(code);
  assert.deepEqual(settings, { enabled: true, playersApply: false, concentration: false, autoApply: true, conditions: 'suggest', exhaustionRules: '5.2' });

  // A backup made before autoApply existed (no such field) imports with the default (off).
  const zip = readZip(exp.buffer);
  const manifest = JSON.parse(zip.read('manifest.json'));
  const entries = zip.names.map((name) => {
    let data = zip.read(name);
    if (name === manifest.modules.combat.file) {
      const old = JSON.parse(data);
      delete old.settings.autoApply;
      // ...and before F-067 (no condition settings, no fear / charm sources): defaults.
      delete old.settings.conditions;
      delete old.settings.exhaustionRules;
      delete old.sources;
      data = Buffer.from(JSON.stringify(old));
    }
    return { name, data };
  });
  const legacy = await srv.services.backup.importArchive(writeZip(entries), { gmName: 'Gemma' });
  assert.deepEqual(srv.services.combat.settings(legacy.room.code), { enabled: true, playersApply: false, concentration: false, autoApply: false, conditions: 'auto', exhaustionRules: '5.1' });
  const conc = Object.values(srv.services.combat.concentration(code));
  assert.deepEqual(conc.map((c) => c.spell), ['Shield of Faith']);
  const [tokenId] = Object.keys(srv.services.combat.concentration(code));
  assert.notEqual(tokenId, ann.id, 'fresh ids');
  assert.equal(srv.services.tokens.get(code, tokenId).name, 'Ann token');
});
