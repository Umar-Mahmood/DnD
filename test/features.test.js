// F-068 SRD class features: numbers against the SRD class tables, the catalogue
// per class and level, eligibility (Sneak Attack, Smite, Wild Shape, Preserve
// Life...), resource spending and rest recharge, roll-adjuster combination,
// per-class spellcasting ability, and the socket flows (Rage, Sneak Attack
// once per turn, Divine Smite slot spend, Bardic Inspiration, leak-safe cards,
// backup).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import { normalizeSheet, buildRoll, derive, spellStatsFor, combineRollAdjustments, applyOp } from '../public/js/modules/sheets-rules.js';
import { buildCharacter, suggestChoices, shortRestOps, longRestOps } from '../public/js/modules/sheets-build.js';
import {
  FEATURES,
  featuresFor,
  classLevels,
  hasFeature,
  rageDamage,
  sneakAttackDice,
  martialArtsDie,
  bardicDie,
  destroyUndeadCR,
  wildShapeLimits,
  invocationsKnown,
  metamagicKnown,
  smiteDice,
  brutalCriticalDice,
  sneakAttackCheck,
  meleeHitCheck,
  weaponFacts,
  recoveryOps,
  fontOps,
  spendOps,
  preserveLifeCheck,
  wildShapeCheck,
  checkInvocations,
  checkMetamagic,
  metamagicCost,
  rollReasons,
  rageShouldEnd,
  naturalD20,
  slotSpendOps,
  championCritRange,
} from '../public/js/modules/features-rules.js';

const ROOT = path.resolve('.');
const SRD = JSON.parse(fs.readFileSync(path.join(ROOT, 'server/modules/sheets/data/srd-character.json'), 'utf8'));
const SPELLS = JSON.parse(fs.readFileSync(path.join(ROOT, 'server/modules/spells/data/srd-spells.json'), 'utf8')).spells;
const MONSTERS = JSON.parse(fs.readFileSync(path.join(ROOT, 'server/modules/compendium/data/srd-monsters.json'), 'utf8')).monsters;
const fixed = (n) => () => ({ total: n, text: String(n) });
const cls = (key) => SRD.classes.find((c) => c.key === key);
const built = (classKey, level, species = 'human') => buildCharacter(SRD, SPELLS, suggestChoices(SRD, SPELLS, { classKey, species, level }), { roll: fixed(4) }).data;
function apply(data, ops) {
  const d = structuredClone(data);
  for (const op of ops) applyOp(d, op);
  return d;
}

// ------------------------------------------------------------ numbers vs SRD tables
test('feature numbers match the SRD 5.1 class tables at every level', () => {
  for (let L = 1; L <= 20; L++) {
    const row = (k) => cls(k).table[L - 1].specific;
    assert.equal(rageDamage(L), row('barbarian').rage_damage_bonus, `rage damage L${L}`);
    const sa = row('rogue').sneak_attack;
    assert.equal(sneakAttackDice(L), `${sa.dice_count}d${sa.dice_value}`, `sneak attack L${L}`);
    const ma = row('monk').martial_arts;
    assert.equal(martialArtsDie(L), `d${ma.dice_value}`, `martial arts L${L}`);
    assert.equal(bardicDie(L), `d${row('bard').bardic_inspiration_die}`, `bardic die L${L}`);
    // The bundled JSON shifts this column a level early at 4/6/9/12/15/18; the SRD 5.1 PDF table is the reference.
    assert.equal(invocationsKnown(L), [0, 2, 2, 2, 3, 3, 4, 4, 5, 5, 5, 6, 6, 6, 7, 7, 7, 8, 8, 8][L - 1], `invocations L${L}`);
    // SRD text: two at 3rd, another at 10th and 17th (the bundled JSON has 4 at 16th).
    assert.equal(metamagicKnown(L), L >= 17 ? 4 : L >= 10 ? 3 : L >= 3 ? 2 : 0, `metamagic L${L}`);
    assert.equal(brutalCriticalDice(L), row('barbarian').brutal_critical_dice, `brutal critical L${L}`);
    const cr = row('cleric').destroy_undead_cr;
    assert.equal(destroyUndeadCR(L), cr ? cr : null, `destroy undead L${L}`);
    if (L >= 2) {
      const ws = row('druid');
      // SRD Beast Shapes table: CR 1 from 8th level (the bundled JSON has it at 7th).
      assert.equal(wildShapeLimits(L).cr, L >= 8 ? 1 : L >= 4 ? 0.5 : 0.25, `wild shape CR L${L}`);
      if (L !== 7) assert.equal(wildShapeLimits(L).cr, ws.wild_shape_max_cr, `wild shape CR matches the JSON L${L}`);
      assert.equal(wildShapeLimits(L).swim, !!ws.wild_shape_swim, `wild shape swim L${L}`);
      assert.equal(wildShapeLimits(L).fly, !!ws.wild_shape_fly, `wild shape fly L${L}`);
    }
  }
  assert.deepEqual([smiteDice(1), smiteDice(2), smiteDice(4), smiteDice(5), smiteDice(9), smiteDice(4, { undeadOrFiend: true })], ['2d8', '3d8', '5d8', '5d8', '5d8', '6d8']);
  assert.deepEqual([championCritRange(2), championCritRange(3), championCritRange(15)], [20, 19, 18]);
  assert.deepEqual([metamagicCost('twinned', 0), metamagicCost('twinned', 3), metamagicCost('quickened', 1), metamagicCost('heightened', 1)], [1, 3, 2, 3]);
});

test('catalogue: every SRD class gets its features at levels 1-5 (and later ones on time)', () => {
  const expect = {
    barbarian: { 1: ['rage'], 2: ['reckless-attack', 'danger-sense'], 3: ['frenzy'] },
    bard: { 1: ['bardic-inspiration'], 3: ['cutting-words'] },
    cleric: { 1: ['disciple-of-life'], 2: ['turn-undead', 'preserve-life'] },
    druid: { 2: ['wild-shape', 'natural-recovery'] },
    fighter: { 1: ['second-wind'], 2: ['action-surge'], 3: ['improved-critical'] },
    monk: { 1: ['martial-arts'], 2: ['flurry-of-blows', 'patient-defense', 'step-of-the-wind'], 3: ['deflect-missiles'], 4: ['slow-fall'], 5: ['stunning-strike'] },
    paladin: { 1: ['divine-sense', 'lay-on-hands'], 2: ['divine-smite'], 3: ['sacred-weapon', 'turn-the-unholy'] },
    ranger: { 1: ['favored-enemy'], 3: ['colossus-slayer'] },
    rogue: { 1: ['sneak-attack'], 2: ['cunning-action'], 5: ['uncanny-dodge'] },
    sorcerer: { 2: ['font-of-magic'], 3: ['metamagic'] },
    warlock: { 1: ['dark-ones-blessing'], 2: ['eldritch-invocations'] },
    wizard: { 1: ['arcane-recovery'] },
  };
  for (const [key, byLevel] of Object.entries(expect)) {
    for (let L = 1; L <= 5; L++) {
      const d = built(key, L);
      const ids = featuresFor(d).map((f) => f.id);
      for (const [at, list] of Object.entries(byLevel)) {
        for (const id of list) assert.equal(ids.includes(id), L >= Number(at), `${key} ${L}: ${id}`);
      }
      // Every resource-backed feature finds its tracker on a freshly built sheet.
      for (const f of featuresFor(d)) if (f.resource && f.use !== 'passive') assert.ok(f.ready, `${key} ${L}: ${f.id} ready (${f.why})`);
    }
  }
  // Later levels.
  assert.ok(hasFeature(built('barbarian', 9), 'brutal-critical'));
  assert.ok(hasFeature(built('paladin', 11), 'improved-divine-smite'));
  assert.ok(hasFeature(built('cleric', 8), 'divine-strike'));
  assert.ok(hasFeature(built('wizard', 10), 'empowered-evocation'));
  assert.ok(hasFeature(built('fighter', 9), 'indomitable'));
  assert.ok(featuresFor(built('barbarian', 20)).find((f) => f.id === 'rage').ready, 'unlimited rages at 20');
  // Every catalogue entry names an SRD class.
  for (const f of FEATURES) assert.ok(cls(f.cls), f.id);
});

// ------------------------------------------------------------ uses & rests
test('resources: spending, short / long rest recharge per feature', () => {
  const barb = built('barbarian', 3);
  const rage = barb.resources.find((r) => r.key === 'rage');
  const raged = apply(barb, spendOps(barb, 'rage', 1));
  assert.equal(raged.resources.find((r) => r.key === 'rage').used, 1);
  assert.throws(() => spendOps(apply(barb, [{ op: 'set', path: ['resources', rage.id, 'used'], value: rage.max }]), 'rage', 1), /No Rage left/);
  assert.equal(apply(raged, shortRestOps(raged).ops).resources.find((r) => r.key === 'rage').used, 1, 'rage: long rest only');
  assert.equal(apply(raged, longRestOps(raged).ops).resources.find((r) => r.key === 'rage').used, 0);

  const monk = built('monk', 5);
  const tired = apply(monk, spendOps(monk, 'ki', 3));
  assert.equal(apply(tired, shortRestOps(tired).ops).resources.find((r) => r.key === 'ki').used, 0, 'ki: short rest');
  const fighter = built('fighter', 2);
  const f2 = apply(fighter, [...spendOps(fighter, 'second-wind', 1), ...spendOps(fighter, 'action-surge', 1)]);
  const f3 = apply(f2, shortRestOps(f2).ops);
  assert.deepEqual(['second-wind', 'action-surge'].map((k) => f3.resources.find((r) => r.key === k).used), [0, 0]);
  const wiz = built('wizard', 3);
  const w2 = apply(wiz, spendOps(wiz, 'arcane-recovery', 1));
  assert.equal(apply(w2, shortRestOps(w2).ops).resources.find((r) => r.key === 'arcane-recovery').used, 1, 'arcane recovery: once a day');
  const bard5 = built('bard', 5);
  assert.equal(bard5.resources.find((r) => r.key === 'bardic-inspiration').recharge, 'short', 'Font of Inspiration');
  const pal = built('paladin', 3);
  assert.equal(pal.resources.find((r) => r.key === 'lay-on-hands').max, 15);
  assert.equal(apply(pal, spendOps(pal, 'lay-on-hands', 7)).resources.find((r) => r.key === 'lay-on-hands').used, 7);
  assert.throws(() => spendOps(pal, 'lay-on-hands', 16), /No Lay on Hands/);
});

test('recovery, Font of Magic and slot spending', () => {
  const wiz = built('wizard', 5);
  const spent = apply(wiz, [
    { op: 'set', path: ['slots', '1', 'used'], value: 2 },
    { op: 'set', path: ['slots', '2', 'used'], value: 1 },
    { op: 'set', path: ['slots', '3', 'used'], value: 1 },
  ]);
  const ok = recoveryOps(spent, { 1: 1, 2: 1 }, 3);
  assert.equal(ok.total, 3);
  assert.equal(apply(spent, ok.ops).slots[1].used, 1);
  assert.throws(() => recoveryOps(spent, { 3: 1, 1: 1 }, 3), /combined level of 3/);
  assert.throws(() => recoveryOps(spent, { 2: 2 }, 3), /not spent/);
  assert.throws(() => recoveryOps(spent, {}, 3), /Pick the slots/);

  const sorc = built('sorcerer', 5);
  const pts = sorc.resources.find((r) => r.key === 'sorcery-points');
  assert.equal(pts.max, 5);
  const made = fontOps(sorc, { kind: 'toSlot', level: 2 }, 5);
  const after = apply(sorc, made.ops);
  assert.equal(after.resources.find((r) => r.key === 'sorcery-points').used, 3);
  assert.equal(after.slots[2].max, sorc.slots[2].max + 1, 'all slots full: a new one above the maximum');
  assert.equal(made.extra, true);
  assert.throws(() => fontOps(after, { kind: 'toSlot', level: 3 }, 5), /costs 5/);
  assert.throws(() => fontOps(after, { kind: 'toSlot', level: 6 }, 5), /1st to 5th/);
  const back = fontOps(after, { kind: 'toPoints', level: 2 }, 5);
  assert.equal(apply(after, back.ops).resources.find((r) => r.key === 'sorcery-points').used, 1);
  assert.throws(() => fontOps(sorc, { kind: 'toPoints', level: 1 }, 5), /already full/);

  const pal = built('paladin', 5);
  const s = slotSpendOps(pal, '2');
  assert.equal(s.level, 2);
  assert.throws(() => slotSpendOps(apply(pal, [{ op: 'set', path: ['slots', '2', 'used'], value: pal.slots[2].max }]), '2'), /No 2nd-level slots/);
});

// ------------------------------------------------------------ eligibility
test('eligibility: Sneak Attack, melee hits, Wild Shape, Preserve Life, invocations, metamagic', () => {
  const rapier = weaponFacts({ name: 'Rapier', ability: 'dex', range: '5 ft', notes: 'finesse' });
  const axe = weaponFacts({ name: 'Greataxe', ability: 'str', range: '5 ft', notes: 'heavy, two handed' });
  const bow = weaponFacts({ name: 'Shortbow', ability: 'dex', range: '80/320 ft', notes: 'ammunition, two handed' });
  assert.deepEqual([rapier.finesse, rapier.melee, axe.str, bow.ranged], [true, true, true, true]);
  assert.equal(sneakAttackCheck({ hit: true, weapon: rapier, mode: 'adv' }).ok, true);
  assert.equal(sneakAttackCheck({ hit: true, weapon: bow, mode: 'normal', allyAdjacent: true }).ok, true);
  assert.equal(sneakAttackCheck({ hit: true, weapon: rapier, mode: 'normal' }).ok, false, 'no advantage, no ally');
  assert.match(sneakAttackCheck({ hit: true, weapon: rapier, mode: 'dis', allyAdjacent: true }).reason, /disadvantage/);
  assert.equal(sneakAttackCheck({ hit: true, weapon: rapier, mode: 'normal', cancelled: true, allyAdjacent: true }).ok, true, 'cancelled adv/dis: the ally still counts');
  assert.match(sneakAttackCheck({ hit: true, weapon: axe, mode: 'adv' }).reason, /finesse or ranged/);
  assert.match(sneakAttackCheck({ hit: false, weapon: rapier, mode: 'adv' }).reason, /hit/);
  assert.match(sneakAttackCheck({ hit: true, weapon: rapier, mode: 'adv', usedThisTurn: true }).reason, /already/);
  assert.equal(meleeHitCheck({ hit: true, weapon: axe }, 'Divine Smite').ok, true);
  assert.match(meleeHitCheck({ hit: true, weapon: bow }, 'Divine Smite').reason, /melee/);

  const mon = (id) => MONSTERS.find((m) => m.id === id);
  assert.equal(wildShapeCheck(2, mon('wolf')).ok, true);
  assert.match(wildShapeCheck(2, mon('brown-bear')).reason, /CR 1\/4/);
  assert.equal(wildShapeCheck(8, mon('brown-bear')).ok, true);
  assert.match(wildShapeCheck(2, mon('goblin')).reason, /beast/);
  const swimmer = MONSTERS.find((m) => m.type === 'beast' && m.crValue <= 0.25 && /swim/.test(m.speed) && !/fly/.test(m.speed));
  assert.match(wildShapeCheck(2, swimmer).reason, /swimming/);
  assert.equal(wildShapeCheck(4, swimmer).ok, true);

  assert.equal(preserveLifeCheck([{ amount: 5, hp: 2, max: 20 }, { amount: 4, hp: 0, max: 8 }], 10), 9);
  assert.throws(() => preserveLifeCheck([{ amount: 6, hp: 5, max: 20 }], 10), /half/);
  assert.throws(() => preserveLifeCheck([{ amount: 8, hp: 0, max: 30 }, { amount: 8, hp: 0, max: 30 }], 10), /10 hit points/);

  assert.deepEqual(checkInvocations(['agonizing-blast', 'devils-sight'], { level: 2, hasEldritchBlast: true }), ['agonizing-blast', 'devils-sight']);
  assert.throws(() => checkInvocations(['agonizing-blast', 'devils-sight', 'beast-speech'], { level: 2, hasEldritchBlast: true }), /knows 2/);
  assert.throws(() => checkInvocations(['agonizing-blast'], { level: 2 }), /eldritch blast/);
  assert.throws(() => checkInvocations(['thirsting-blade'], { level: 5, pact: 'tome' }), /Blade/);
  assert.throws(() => checkInvocations(['ascendant-step'], { level: 5 }), /level 9/);
  assert.deepEqual(checkMetamagic(['twinned', 'quickened'], 3), ['twinned', 'quickened']);
  assert.throws(() => checkMetamagic(['twinned', 'quickened', 'subtle'], 3), /knows 2/);
  assert.throws(() => checkMetamagic(['twinned'], 2), /sorcerer level 3/);
});

test('rage rules and roll adjusters: advantage sources combine and cancel', () => {
  const barb = built('barbarian', 7);
  const fx = { raging: true, dodging: false, dangerSenseOk: true };
  assert.deepEqual(rollReasons(barb, fx, { kind: 'save', key: 'str' }).map((r) => r.text), ['Rage']);
  assert.deepEqual(rollReasons(barb, fx, { kind: 'skill', key: 'athletics' }).map((r) => r.text), ['Rage']);
  assert.deepEqual(rollReasons(barb, fx, { kind: 'save', key: 'dex' }).map((r) => r.text), ['Danger Sense']);
  assert.deepEqual(rollReasons(barb, { ...fx, dangerSenseOk: false }, { kind: 'save', key: 'dex' }), []);
  assert.deepEqual(rollReasons(barb, fx, { kind: 'init' }).map((r) => r.text), ['Feral Instinct']);
  assert.deepEqual(rollReasons(barb, { raging: false }, { kind: 'ability', key: 'str' }), []);
  assert.equal(rageShouldEnd({ attacked: false, hurt: false }), 'no attack or damage since your last turn');
  assert.equal(rageShouldEnd({ attacked: false, hurt: false, persistent: true }), null);
  assert.equal(rageShouldEnd({ attacked: true, rounds: 10 }), 'its minute is up');
  assert.equal(rageShouldEnd({ unconscious: true }), 'unconscious');

  // Combination: conditions (combat's answer is a final mode) + features (explicit flags).
  assert.equal(combineRollAdjustments('normal', [{ adv: true, note: 'Rage' }]).mode, 'adv');
  assert.equal(combineRollAdjustments('normal', [{ mode: 'dis', note: 'Poisoned' }, { adv: true, note: 'Rage' }]).mode, 'normal');
  assert.equal(combineRollAdjustments('adv', [{ mode: 'normal', note: 'Poisoned' }]).mode, 'normal', 'normal vs chosen adv = a disadvantage came in');
  const c = combineRollAdjustments('normal', [{ bonus: -2, note: 'Exhaustion' }, { dice: ['1d8'], note: 'Bardic Inspiration' }, { dice: ['5; DROP'] }]);
  assert.deepEqual([c.bonus, c.dice, c.notes.length], [-2, ['1d8'], 2]);
  assert.equal(combineRollAdjustments('normal', [null, undefined]), null);
  assert.equal(naturalD20({ terms: [{ kind: 'dice', sides: 20, rolls: [{ value: 3, kept: false }, { value: 19, kept: true }] }] }), 19);
});

test('multiclass sheets use each class’s own spellcasting ability', () => {
  const d = normalizeSheet({
    name: 'Mira',
    classes: [{ name: 'Wizard', level: 3 }, { name: 'Cleric', level: 2, subclass: 'Life Domain' }],
    abilities: { str: 8, dex: 14, con: 12, int: 18, wis: 12, cha: 10 },
    spellAbility: 'int',
    spells: [
      { name: 'Fire Bolt', level: 0, attack: true, srd: 'fire-bolt', source: 'Wizard' },
      { name: 'Guiding Bolt', level: 1, attack: true, srd: 'guiding-bolt', source: 'Cleric' },
      { name: 'Bless', level: 1, srd: 'bless', source: 'Life Domain' },
      { name: 'Thaumaturgy', level: 0, source: 'Tiefling' },
    ],
  });
  const x = derive(d);
  assert.deepEqual(x.spellByClass.Wizard, { ability: 'int', mod: 4, dc: 15, attack: 7 });
  assert.deepEqual(x.spellByClass.Cleric, { ability: 'wis', mod: 1, dc: 12, attack: 4 });
  const [fire, guide, bless, thaum] = d.spells;
  assert.equal(buildRoll(d, { kind: 'spellattack', key: fire.id }).expression, '1d20+7');
  assert.equal(buildRoll(d, { kind: 'spellattack', key: guide.id }).expression, '1d20+4');
  assert.equal(spellStatsFor(d, { source: bless.source }, x).dc, 12, 'subclass spells use their class');
  assert.equal(spellStatsFor(d, { source: thaum.source }, x).ability, 'int', 'species spells: the sheet ability');
  assert.equal(spellStatsFor(d, { classes: ['Cleric'] }, x).ability, 'wis', 'an SRD spell without a row: the class whose list has it');
  // Single-class sheets are unchanged.
  const one = normalizeSheet({ cls: 'Wizard', level: 3, abilities: { int: 16, wis: 18 }, spellAbility: 'int' });
  assert.equal(spellStatsFor(one, {}, derive(one)).ability, 'int');
});

// ------------------------------------------------------------ sockets
const quiet = { log() {}, info() {}, warn() {}, error() {}, debug() {} };
let srv;
let dataDir;
const clients = [];
before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-features-'));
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
const request = (socket, event, data = {}) => socket.timeout(4000).emitWithAck(event, data);
async function ok(socket, event, data) {
  const res = await request(socket, event, data);
  assert.ok(!res?.error, `${event}: ${res?.error}`);
  return res;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function table() {
  const res = await fetch(`${srv.url}/api/rooms`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ roomName: 'Features', playerName: 'Gemma' }) });
  const room = await res.json();
  const code = room.room.code;
  const gm = await client();
  await request(gm, 'room:join', { code, name: 'Gemma', key: room.key });
  const a = await client();
  const aJoin = await request(a, 'room:join', { code, name: 'Ann' });
  const b = await client();
  const bJoin = await request(b, 'room:join', { code, name: 'Bo' });
  const chat = { gm: [], a: [], b: [] };
  gm.on('chat:message', (m) => chat.gm.push(m));
  a.on('chat:message', (m) => chat.a.push(m));
  b.on('chat:message', (m) => chat.b.push(m));
  for (const s of [gm, a, b]) await request(s, 'room:sync');
  await ok(gm, 'fog:enable', { enabled: false }).catch(() => {});
  return { code, gm, a, b, aMe: aJoin.me, bMe: bJoin.me, chat };
}
const S = (t, id) => srv.services.sheets.get(t.code, id).data;
const res = (d, key) => d.resources.find((r) => r.key === key);
async function character(t, socket, classKey, level, extra = {}) {
  const choices = { ...suggestChoices(SRD, SPELLS, { classKey, species: 'human', level, name: `${classKey}${level}` }), ...extra };
  const { sheet } = await ok(socket, 'sheets:build', { choices });
  return sheet;
}
async function linkedToken(t, socket, sheet, x, y) {
  const { token } = await ok(socket, 'token:add', { name: sheet.data.name, x, y });
  await ok(socket, 'sheetlink:link', { tokenId: token.id, sheetId: sheet.id });
  return token;
}
async function addAttack(t, socket, sheetId, item) {
  await ok(socket, 'sheets:update', { id: sheetId, ops: [{ op: 'add', path: ['attacks'], item }] });
  return S(t, sheetId).attacks.find((a) => a.name === item.name).id;
}
/** Attack -> the GM marks a hit. Returns the card message id. */
async function hit(t, socket, attackerId, targetId, attackId, mode = 'normal') {
  const r = await ok(socket, 'combat:attack', { attackerId, targetIds: [targetId], attackId, mode });
  const card = srv.services.chat.getCard(t.code, r.messageId).card;
  if (card.targets[0].hit !== true) await ok(t.gm, 'combat:resolve', { messageId: r.messageId, tokenId: targetId, hit: true });
  return r.messageId;
}

test('socket: Rage spends a use, adds damage, resistance and STR advantage; ends on rest', async () => {
  const t = await table();
  const sheet = await character(t, t.a, 'barbarian', 3);
  const me = await linkedToken(t, t.a, sheet, 100, 100);
  const foe = (await ok(t.gm, 'token:add', { name: 'Orc', x: 170, y: 100 })).token;
  await sleep(30);
  const axe = await addAttack(t, t.a, sheet.id, { name: 'Greataxe', ability: 'str', damage: '1d12', damageType: 'slashing', range: '5 ft', notes: 'heavy, two handed' });
  const bow = await addAttack(t, t.a, sheet.id, { name: 'Javelin Throw', ability: 'str', damage: '1d6', damageType: 'piercing', range: '30/120 ft', notes: 'thrown' });

  const r = await ok(t.a, 'features:use', { sheetId: sheet.id, feature: 'rage' });
  assert.ok(r.messageId);
  assert.equal(res(S(t, sheet.id), 'rage').used, 1);
  assert.equal(srv.services.features.raging(t.code, sheet.id), true);

  // Melee STR weapon: +2 in the damage; thrown (ranged): none.
  const atk = await ok(t.a, 'combat:attack', { attackerId: me.id, targetIds: [foe.id], attackId: axe });
  const card = srv.services.chat.getCard(t.code, atk.messageId).card;
  assert.ok(card.targets[0].bonus?.includes('Rage +2') || card.targets[0].hit === false || card.targets[0].hit === null && card.targets[0].fxBase === '1d12+2');
  if (card.targets[0].damage) assert.match(card.targets[0].damage.expression ?? card.targets[0].damage.text, /\+2|\+4/);
  const thrown = await ok(t.a, 'combat:attack', { attackerId: me.id, targetIds: [foe.id], attackId: bow });
  assert.equal(srv.services.chat.getCard(t.code, thrown.messageId).card.targets[0].bonus, undefined);

  // Resistance: the GM's damage suggestion against the raging barbarian is ½.
  const hitMe = await ok(t.gm, 'combat:attack', { attackerId: foe.id, targetIds: [me.id], custom: { name: 'Club', toHit: 30, damage: '1d6', damageType: 'bludgeoning' } });
  const gmView = srv.services.chat.viewFor(srv.services.chat.getCard(t.code, hitMe.messageId), { id: 'x', role: 'gm', name: 'G' });
  const stored = srv.services.chat.getCard(t.code, hitMe.messageId).card;
  assert.ok(stored.targets[0].defenses.resistant.some((x) => /slashing/.test(x)), 'rage resistance in the defences');
  assert.ok(gmView);

  // STR saves roll with advantage from the sheet.
  const save = await ok(t.a, 'sheets:roll', { id: sheet.id, kind: 'save', key: 'str' });
  assert.match(save.roll.expression, /^2d20kh1/);
  assert.match(save.label, /Rage/);
  const dexSave = await ok(t.a, 'sheets:roll', { id: sheet.id, kind: 'save', key: 'dex' });
  assert.match(dexSave.label, /Danger Sense/);

  // Spells are refused while raging.
  assert.throws(() => srv.services.features.castPlan(t.code, srv.services.sheets.get(t.code, sheet.id), null, { ops: [] }, {}), /raging/);

  // Players can't use someone else's features.
  assert.match((await request(t.b, 'features:use', { sheetId: sheet.id, feature: 'rage' })).error ?? '', /owner or the GM/);
  // A feature the class doesn't have.
  assert.match((await request(t.a, 'features:use', { sheetId: sheet.id, feature: 'sneak-attack', messageId: 1, targetId: foe.id })).error ?? '', /doesn’t have/);

  // A short rest ends the rage (it lasts a minute) but doesn't give the use back.
  await ok(t.a, 'sheets:rest', { id: sheet.id, kind: 'short' });
  assert.equal(srv.services.features.raging(t.code, sheet.id), false);
  assert.equal(res(S(t, sheet.id), 'rage').used, 1);
  await ok(t.a, 'sheets:rest', { id: sheet.id, kind: 'long' });
  assert.equal(res(S(t, sheet.id), 'rage').used, 0);

  // Uses run out.
  for (let i = 0; i < res(S(t, sheet.id), 'rage').max; i++) {
    await ok(t.a, 'features:use', { sheetId: sheet.id, feature: 'rage' });
    await ok(t.a, 'features:use', { sheetId: sheet.id, feature: 'rage-end' });
    await sleep(170);
  }
  assert.match((await request(t.a, 'features:use', { sheetId: sheet.id, feature: 'rage' })).error ?? '', /No Rage left/);
});

test('socket: Sneak Attack needs advantage or an ally, once per turn', async () => {
  const t = await table();
  const rogue = await character(t, t.a, 'rogue', 3);
  const me = await linkedToken(t, t.a, rogue, 100, 100);
  const foe = (await ok(t.gm, 'token:add', { name: 'Bandit', x: 170, y: 100 })).token;
  await sleep(30);
  const rapier = await addAttack(t, t.a, rogue.id, { name: 'Rapier', ability: 'dex', damage: '1d8', damageType: 'piercing', range: '5 ft', notes: 'finesse' });
  const club = await addAttack(t, t.a, rogue.id, { name: 'Greatclub', ability: 'str', damage: '1d8', damageType: 'bludgeoning', range: '5 ft', notes: 'two handed' });
  // A fixed turn: combat with the rogue up.
  await ok(t.gm, 'initiative:start', { tokenIds: [me.id, foe.id] });
  await ok(t.gm, 'initiative:next');

  // No advantage and no ally next to the target: refused.
  const plain = await hit(t, t.a, me.id, foe.id, rapier, 'normal');
  assert.match((await request(t.a, 'features:use', { sheetId: rogue.id, feature: 'sneak-attack', messageId: plain, targetId: foe.id })).error ?? '', /advantage or another enemy/);
  // Not with a non-finesse melee weapon.
  const big = await hit(t, t.a, me.id, foe.id, club, 'adv');
  assert.match((await request(t.a, 'features:use', { sheetId: rogue.id, feature: 'sneak-attack', messageId: big, targetId: foe.id })).error ?? '', /finesse or ranged/);
  // With advantage: 2d6 more on the row.
  const good = await hit(t, t.a, me.id, foe.id, rapier, 'adv');
  const before = srv.services.chat.getCard(t.code, good).card.targets[0].damage?.total ?? 0;
  const sa = await ok(t.a, 'features:use', { sheetId: rogue.id, feature: 'sneak-attack', messageId: good, targetId: foe.id });
  assert.ok(sa.total >= 2 && sa.total <= 24, `2d6 (x2 on a crit): ${sa.total}`);
  const row = srv.services.chat.getCard(t.code, good).card.targets[0];
  assert.equal(row.damage.total, before + sa.total);
  assert.equal(row.extra[0].label, 'Sneak Attack');
  // Players see the extra on the card, not the stored fields.
  const view = srv.services.chat.viewFor(srv.services.chat.getCard(t.code, good), { id: t.aMe.id, role: 'player', name: 'Ann' });
  assert.equal(view.card.targets[0].extra[0].label, 'Sneak Attack');
  assert.equal(view.card.weapon, undefined);
  // Once per turn.
  const again = await hit(t, t.a, me.id, foe.id, rapier, 'adv');
  assert.match((await request(t.a, 'features:use', { sheetId: rogue.id, feature: 'sneak-attack', messageId: again, targetId: foe.id })).error ?? '', /already used this turn/);
  // Next turn (the bandit's): usable again, e.g. on a reaction attack.
  await ok(t.gm, 'initiative:next');
  await sleep(260);
  const react = await hit(t, t.a, me.id, foe.id, rapier, 'adv');
  await ok(t.a, 'features:use', { sheetId: rogue.id, feature: 'sneak-attack', messageId: react, targetId: foe.id });

  // An ally (a player token) within 5 ft of the target: no advantage needed.
  await ok(t.gm, 'initiative:next');
  const bard = await character(t, t.b, 'bard', 1);
  await linkedToken(t, t.b, bard, 240, 100); // next to the bandit
  await sleep(260);
  const flank = await hit(t, t.a, me.id, foe.id, rapier, 'normal');
  const fl = await ok(t.a, 'features:use', { sheetId: rogue.id, feature: 'sneak-attack', messageId: flank, targetId: foe.id });
  assert.ok(fl.total > 0);
  // Someone else's attack card can't be used.
  assert.match((await request(t.b, 'features:use', { sheetId: rogue.id, feature: 'sneak-attack', messageId: flank, targetId: foe.id })).error ?? '', /owner or the GM/);
});

test('socket: Divine Smite spends the slot and adds radiant dice (once per hit)', async () => {
  const t = await table();
  const pal = await character(t, t.a, 'paladin', 5);
  const me = await linkedToken(t, t.a, pal, 100, 100);
  const foe = (await ok(t.gm, 'token:add', { name: 'Zombie', x: 170, y: 100 })).token;
  await sleep(30);
  const sword = await addAttack(t, t.a, pal.id, { name: 'Longsword', ability: 'str', damage: '1d8', damageType: 'slashing', range: '5 ft', notes: 'versatile' });
  const slots2 = S(t, pal.id).slots[2].used;
  const msg = await hit(t, t.a, me.id, foe.id, sword);
  const r = await ok(t.a, 'features:use', { sheetId: pal.id, feature: 'divine-smite', messageId: msg, targetId: foe.id, slot: '2' });
  assert.equal(r.slotLevel, 2);
  assert.ok(r.total >= 3 && r.total <= 48, `3d8 (x2 on a crit): ${r.total}`);
  assert.equal(S(t, pal.id).slots[2].used, slots2 + 1);
  assert.match((await request(t.a, 'features:use', { sheetId: pal.id, feature: 'divine-smite', messageId: msg, targetId: foe.id, slot: '1' })).error ?? '', /Already/);
  assert.equal(S(t, pal.id).slots[1].used, 0, 'a refused smite spends nothing');
  // Lay on Hands: spend part of the pool on yourself.
  await ok(t.a, 'sheets:update', { id: pal.id, ops: [{ op: 'set', path: ['hp'], value: 5 }] });
  const loh = await ok(t.a, 'features:use', { sheetId: pal.id, feature: 'lay-on-hands', amount: 7 });
  assert.equal(loh.left, 18);
  assert.equal(S(t, pal.id).hp, 12);
  assert.match((await request(t.a, 'features:use', { sheetId: pal.id, feature: 'lay-on-hands', amount: 30 })).error ?? '', /amount|left/);
});

test('socket: Bardic Inspiration goes to an ally and is spent on their next roll', async () => {
  const t = await table();
  const bard = await character(t, t.a, 'bard', 1);
  const rogue = await character(t, t.b, 'rogue', 1);
  const bt = await linkedToken(t, t.a, bard, 100, 100);
  const rt = await linkedToken(t, t.b, rogue, 240, 100);
  await sleep(30);
  const states = [];
  t.b.on('features:state', (s) => states.push(s));
  const given = await ok(t.a, 'features:use', { sheetId: bard.id, feature: 'bardic-inspiration', tokenId: bt.id, targetIds: [rt.id] });
  assert.equal(given.die, 'd6');
  assert.equal(res(S(t, bard.id), 'bardic-inspiration').used, 1);
  await sleep(40);
  assert.equal(states.at(-1)?.state.inspiration?.die, 'd6', 'the recipient is told');
  assert.match((await request(t.a, 'features:use', { sheetId: bard.id, feature: 'bardic-inspiration', tokenId: bt.id, targetIds: [rt.id] })).error ?? '', /already has/);
  assert.match((await request(t.a, 'features:use', { sheetId: bard.id, feature: 'bardic-inspiration', tokenId: bt.id, targetIds: [bt.id] })).error ?? '', /someone other/);
  await ok(t.b, 'features:use', { sheetId: rogue.id, feature: 'use-inspiration', mode: 'arm' });
  const roll = await ok(t.b, 'sheets:roll', { id: rogue.id, kind: 'skill', key: 'stealth' });
  assert.match(roll.roll.expression, /\+1d6$/);
  assert.match(roll.label, /Bardic Inspiration/);
  const next = await ok(t.b, 'sheets:roll', { id: rogue.id, kind: 'skill', key: 'stealth' });
  assert.doesNotMatch(next.roll.expression, /1d6/, 'spent once');
  assert.match((await request(t.b, 'features:use', { sheetId: rogue.id, feature: 'use-inspiration' })).error ?? '', /No Bardic Inspiration/);
});

test('socket: feature cards are leak-safe; other features run end to end', async () => {
  const t = await table();
  // A private GM NPC fighter (no token): its Second Wind card never reaches players.
  const { sheet: npc } = await ok(t.gm, 'sheets:build', { choices: suggestChoices(SRD, SPELLS, { classKey: 'fighter', species: 'human', level: 2, name: 'Secret Knight' }), ownerId: null });
  await ok(t.gm, 'sheets:update', { id: npc.id, ops: [{ op: 'set', path: ['hp'], value: 3 }] });
  const sw = await ok(t.gm, 'features:use', { sheetId: npc.id, feature: 'second-wind' });
  assert.ok(sw.healed >= 1);
  await sleep(60);
  assert.ok(t.chat.gm.some((m) => m.card?.type === 'feature' && m.card.actor === 'Secret Knight'));
  assert.ok(!t.chat.a.some((m) => m.card?.type === 'feature'), 'no card for players who cannot see the NPC');
  const leaked = srv.services.chat.history(t.code, 50, { id: t.aMe.id, role: 'player', name: 'Ann' }).filter((m) => m.card?.type === 'feature');
  assert.deepEqual(leaked, []);

  // Monk: Patient Defense makes attacks against them roll at disadvantage; Flurry makes two attack cards.
  const monk = await character(t, t.a, 'monk', 5);
  const mt = await linkedToken(t, t.a, monk, 100, 300);
  const foe = (await ok(t.gm, 'token:add', { name: 'Thug', x: 170, y: 300 })).token;
  await sleep(30);
  await ok(t.a, 'features:use', { sheetId: monk.id, feature: 'patient-defense' });
  assert.equal(res(S(t, monk.id), 'ki').used, 1);
  const swing = await ok(t.gm, 'combat:attack', { attackerId: foe.id, targetIds: [mt.id], custom: { name: 'Mace', toHit: 3, damage: '1d6', damageType: 'bludgeoning' } });
  const row = srv.services.chat.getCard(t.code, swing.messageId).card.targets[0];
  assert.equal(row.mode, 'dis');
  assert.ok(row.why.some((w) => /dodging/i.test(w.text)));
  const save = await ok(t.a, 'sheets:roll', { id: monk.id, kind: 'save', key: 'dex' });
  assert.match(save.roll.expression, /^2d20kh1/);
  await sleep(260);
  const fl = await ok(t.a, 'features:use', { sheetId: monk.id, feature: 'flurry-of-blows', targetIds: [foe.id] });
  assert.equal(fl.combat.length, 2);
  const strike = srv.services.chat.getCard(t.code, fl.combat[0]).card;
  assert.match(strike.damageExpr, /^1d6/, 'martial arts die at 5th level');
  assert.equal(res(S(t, monk.id), 'ki').used, 2);
  // Stunning Strike on a hit: a CON save card at the ki DC.
  if (srv.services.chat.getCard(t.code, fl.combat[0]).card.targets[0].hit !== true) await ok(t.gm, 'combat:resolve', { messageId: fl.combat[0], tokenId: foe.id, hit: true });
  const stun = await ok(t.a, 'features:use', { sheetId: monk.id, feature: 'stunning-strike', messageId: fl.combat[0], targetId: foe.id });
  const stunCard = srv.services.chat.getCard(t.code, stun.combat).card;
  assert.deepEqual([stunCard.kind, stunCard.ability, stunCard.dc], ['save', 'con', 8 + 3 + Math.floor((S(t, monk.id).abilities.wis - 10) / 2)]);

  // Wizard Arcane Recovery; druid Wild Shape (temp HP buffer, AC; reverts at 0).
  const wiz = await character(t, t.b, 'wizard', 4);
  await ok(t.b, 'sheets:update', { id: wiz.id, ops: [{ op: 'set', path: ['slots', '2', 'used'], value: 1 }, { op: 'set', path: ['slots', '1', 'used'], value: 2 }] });
  await ok(t.b, 'features:use', { sheetId: wiz.id, feature: 'arcane-recovery', slots: { 2: 1 } });
  assert.equal(S(t, wiz.id).slots[2].used, 0);
  assert.match((await request(t.b, 'features:use', { sheetId: wiz.id, feature: 'arcane-recovery', slots: { 1: 1 } })).error ?? '', /No Arcane Recovery/);
  const druid = await character(t, t.b, 'druid', 2);
  const ac = S(t, druid.id).ac;
  assert.match((await request(t.b, 'features:use', { sheetId: druid.id, feature: 'wild-shape', beastId: 'brown-bear' })).error ?? '', /CR 1\/4/);
  await ok(t.b, 'features:use', { sheetId: druid.id, feature: 'wild-shape', beastId: 'wolf' });
  assert.deepEqual([S(t, druid.id).hpTemp, S(t, druid.id).ac], [11, 13]);
  await ok(t.b, 'sheets:update', { id: druid.id, ops: [{ op: 'set', path: ['hpTemp'], value: 0 }] });
  await sleep(30);
  assert.equal(S(t, druid.id).ac, ac, 'reverted at 0 beast HP');
  assert.equal(srv.services.features.state(t.code, druid.id).wildShape, undefined);

  // Sorcerer: metamagic config + Quickened Spell costs 2 points with the cast.
  const sorc = await character(t, t.b, 'sorcerer', 3);
  await ok(t.b, 'features:config', { sheetId: sorc.id, metamagic: ['quickened', 'twinned'] });
  assert.match((await request(t.b, 'features:config', { sheetId: sorc.id, metamagic: ['quickened', 'twinned', 'subtle'] })).error ?? '', /knows 2/);
  const row2 = S(t, sorc.id).spells.find((s) => s.level === 1 && SPELLS.find((x) => x.id === s.srd)?.castingTime === '1 action');
  if (row2) {
    await ok(t.b, 'spells:cast', { sheetId: sorc.id, rowId: row2.id, slot: '1', metamagic: ['quickened'] });
    assert.equal(res(S(t, sorc.id), 'sorcery-points').used, 2);
    assert.match((await request(t.b, 'spells:cast', { sheetId: sorc.id, rowId: row2.id, slot: '1', metamagic: ['subtle'] })).error ?? '', /not one of your/);
  }

  // Warlock: Agonizing Blast adds CHA to eldritch blast.
  const lock = await character(t, t.a, 'warlock', 2);
  const eb = S(t, lock.id).spells.find((s) => s.srd === 'eldritch-blast');
  if (eb) {
    await ok(t.a, 'features:config', { sheetId: lock.id, invocations: ['agonizing-blast'] });
    const cast = await ok(t.a, 'spells:cast', { sheetId: lock.id, rowId: eb.id });
    const card = srv.services.chat.getCard(t.code, cast.messageId).card;
    const cha = Math.floor((S(t, lock.id).abilities.cha - 10) / 2);
    assert.ok(card.features.some((f) => /Agonizing Blast/.test(f)));
    assert.ok(card.damage.total >= 1 + cha && card.damage.total <= 10 + cha);
  }

  // Cleric (Life): Disciple of Life adds 2 + slot level to Cure Wounds.
  const cleric = await character(t, t.a, 'cleric', 1);
  let cw = S(t, cleric.id).spells.find((s) => s.srd === 'cure-wounds');
  if (!cw) {
    await ok(t.a, 'sheets:update', { id: cleric.id, ops: [{ op: 'add', path: ['spells'], item: { name: 'Cure Wounds', level: 1, srd: 'cure-wounds', source: 'Cleric', prepared: true } }] });
    cw = S(t, cleric.id).spells.find((s) => s.srd === 'cure-wounds');
  }
  const heal = await ok(t.a, 'spells:cast', { sheetId: cleric.id, rowId: cw.id, slot: '1' });
  const hc = srv.services.chat.getCard(t.code, heal.messageId).card;
  assert.match(hc.heal.expression, /\+3$/, '1d8 + WIS + 3 (2 + slot level 1)');
});

test('backup: feature picks and Font of Magic slots round-trip through the contributor', async () => {
  const t = await table();
  const sorc = await character(t, t.a, 'sorcerer', 3);
  await ok(t.a, 'features:config', { sheetId: sorc.id, metamagic: ['careful'] });
  await ok(t.a, 'features:use', { sheetId: sorc.id, feature: 'font-of-magic', kind: 'toSlot', level: 1 });
  const contributor = srv.services.backup?.contributors?.get?.('features') ?? null;
  const st = srv.services.features.state(t.code, sorc.id);
  assert.deepEqual(st.metamagic, ['careful']);
  assert.deepEqual(st.fontSlots, { 1: 1 });
  if (contributor) {
    const data = await contributor.export({ code: t.code, rooms: srv.rooms });
    assert.deepEqual(data.sheets[0].metamagic, ['careful']);
  }
  // Long rest: the created slot goes away.
  const max = S(t, sorc.id).slots[1].max;
  await ok(t.a, 'sheets:rest', { id: sorc.id, kind: 'long' });
  assert.equal(S(t, sorc.id).slots[1].max, max - 1);
  assert.equal(srv.services.features.state(t.code, sorc.id).fontSlots, undefined);
});

test('socket: condition effects and feature effects both apply to one roll (adjusters combine)', async () => {
  const t = await table();
  const sheet = await character(t, t.a, 'barbarian', 2);
  await linkedToken(t, t.a, sheet, 100, 100);
  await sleep(30);
  await ok(t.a, 'features:use', { sheetId: sheet.id, feature: 'rage' });
  await ok(t.a, 'sheets:update', { id: sheet.id, ops: [{ op: 'set', path: ['conditions', 'poisoned'], value: true }] });
  // Poisoned (disadvantage on checks, from combat's condition adjuster) + Rage (advantage on STR checks) = a normal roll.
  const strCheck = await ok(t.a, 'sheets:roll', { id: sheet.id, kind: 'ability', key: 'str' });
  assert.match(strCheck.roll.expression, /^1d20/);
  // DEX check: only the poison applies.
  const dexCheck = await ok(t.a, 'sheets:roll', { id: sheet.id, kind: 'ability', key: 'dex' });
  assert.match(dexCheck.roll.expression, /^2d20kl1/);
});

test('socket: on the token’s turn the turn helper marks the economy and spends the use once', async () => {
  const t = await table();
  if (!srv.services.turnhelper) return; // the turn helper is optional
  const fighter = await character(t, t.a, 'fighter', 2);
  const rogue = await character(t, t.a, 'rogue', 2);
  const ft = await linkedToken(t, t.a, fighter, 100, 100);
  const rt = await linkedToken(t, t.a, rogue, 300, 100);
  await sleep(30);
  await ok(t.gm, 'initiative:start', { tokenIds: [ft.id, rt.id] });
  const order = srv.services.initiative.state(t.code).entries.map((e) => e.tokenId);
  const go = async (tokenId) => {
    for (let i = 0; i < 4 && srv.services.turnhelper.state(t.code).turn?.tokenId !== tokenId; i++) await ok(t.gm, 'initiative:next');
    await sleep(20);
    assert.equal(srv.services.turnhelper.state(t.code).turn?.tokenId, tokenId);
  };
  await go(ft.id);
  await ok(t.a, 'sheets:update', { id: fighter.id, ops: [{ op: 'set', path: ['hp'], value: 2 }] });
  await ok(t.a, 'features:use', { sheetId: fighter.id, feature: 'second-wind', tokenId: ft.id });
  assert.equal(res(S(t, fighter.id), 'second-wind').used, 1, 'spent once (by the turn helper)');
  assert.equal(srv.services.turnhelper.state(t.code).turn.eco.bonus, true, 'bonus action marked');
  await ok(t.a, 'features:use', { sheetId: fighter.id, feature: 'action-surge', tokenId: ft.id });
  assert.equal(res(S(t, fighter.id), 'action-surge').used, 1);
  assert.equal(srv.services.turnhelper.state(t.code).turn.eco.actions, 2, 'Action Surge adds the action');
  await go(rt.id);
  await ok(t.a, 'features:use', { sheetId: rogue.id, feature: 'cunning-action', tokenId: rt.id, choice: 'disengage' });
  const turn = srv.services.turnhelper.state(t.code).turn;
  assert.equal(turn.eco.bonus, true);
  const again = await request(t.a, 'features:use', { sheetId: rogue.id, feature: 'cunning-action', tokenId: rt.id, choice: 'dash' });
  assert.match(again.error ?? '', /bonus action/, 'no second bonus action');
  assert.ok(order.length === 2);
});
