// Sheets v3: SRD spell data + audit, character builder output for every SRD
// class x species, level-up math, rests & resources (F-033), schema migration,
// casting (slots, upcast, combat hand-off, concentration) and the socket flows.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import { normalizeSheet, applyOp, derive, hitDicePools, slotsForClasses, buildRoll, rollEffects, SKILLS, LIMITS } from '../public/js/modules/sheets-rules.js';
import {
  buildCharacter,
  suggestChoices,
  checkBaseScores,
  pointBuyCost,
  levelUpPlan,
  levelUpOps,
  shortRestOps,
  longRestOps,
  resourcesFor,
  armorClass,
  multiclassBlock,
  spellcastingFor,
  restSummaryText,
  BuildError,
} from '../public/js/modules/sheets-build.js';
import { checkSpell, planCast, slotChoices, diceAt } from '../public/js/modules/spells-rules.js';

const ROOT = path.resolve('.');
const SPELL_FILE = JSON.parse(fs.readFileSync(path.join(ROOT, 'server/modules/spells/data/srd-spells.json'), 'utf8'));
const SPELL_AUDIT = JSON.parse(fs.readFileSync(path.join(ROOT, 'server/modules/spells/data/srd-spells.audit.json'), 'utf8'));
const SRD = JSON.parse(fs.readFileSync(path.join(ROOT, 'server/modules/sheets/data/srd-character.json'), 'utf8'));
const CHAR_AUDIT = JSON.parse(fs.readFileSync(path.join(ROOT, 'server/modules/sheets/data/srd-character.audit.json'), 'utf8'));
const SPELLS = SPELL_FILE.spells;
const spell = (id) => SPELLS.find((s) => s.id === id);

/** Apply ops to a copy, the way the server does (strict ops over normalised data). */
function apply(data, ops) {
  const d = structuredClone(data);
  for (const op of ops) applyOp(d, op);
  return d;
}
const fixed = (n) => () => ({ total: n, text: String(n) });

// ------------------------------------------------------------ spell data
test('spells: every SRD 5.1 spell record is valid and the audit has 0 unresolved', () => {
  assert.equal(SPELL_FILE.format, 'rollhaven-srd-spells');
  assert.match(SPELL_FILE.attribution, /Creative Commons Attribution 4\.0/);
  assert.equal(SPELLS.length, 319, 'the SRD 5.1 has 319 spells');
  const ids = new Set();
  for (const s of SPELLS) {
    assert.deepEqual(checkSpell(s), [], `${s.id} is valid`);
    assert.ok(!ids.has(s.id), `${s.id} is unique`);
    ids.add(s.id);
  }
  assert.equal(SPELL_AUDIT.unresolved.length, 0, 'no unresolved audit findings');
  assert.equal(SPELL_AUDIT.counts.built, 319);
  const byLevel = Object.fromEntries([...Array(10).keys()].map((l) => [l, SPELLS.filter((s) => s.level === l).length]));
  assert.deepEqual(byLevel, { 0: 24, 1: 49, 2: 54, 3: 42, 4: 31, 5: 37, 6: 31, 7: 20, 8: 16, 9: 15 });
  // Spot checks against the PDF.
  const fb = spell('fireball');
  assert.deepEqual([fb.level, fb.school, fb.save, fb.area, fb.range], [3, 'Evocation', { ability: 'dex', onSuccess: 'half' }, { type: 'sphere', size: 20 }, '150 feet']);
  assert.equal(diceAt(fb.damage[0], { slot: 5 }), '10d6');
  assert.equal(diceAt(spell('fire-bolt').damage[0], { charLevel: 11 }), '3d10');
  assert.equal(spell('bless').concentration, true);
  assert.ok(spell('detect-magic').ritual);
  assert.deepEqual(spell('cure-wounds').heal.mod, true);
  assert.ok(spell('wish').classes.includes('Wizard') && spell('wish').classes.includes('Sorcerer'));
  assert.equal(checkSpell({ ...fb, concentration: true }).length > 0, true, 'concentration must match the duration');
  assert.equal(checkSpell({ ...fb, damage: [{ type: 'fire', scaling: 'slot', dice: { 3: '8d6; DROP' }, mod: false }] }).length > 0, true);
});

test('character data: 12 classes, 9 species, SRD background + feat, audit 0 unresolved', () => {
  assert.equal(SRD.classes.length, 12);
  assert.equal(SRD.species.length, 9);
  assert.deepEqual(SRD.backgrounds.map((b) => b.key), ['acolyte']);
  assert.deepEqual(SRD.feats.map((f) => f.key), ['grappler']);
  assert.equal(CHAR_AUDIT.unresolved.length, 0);
  for (const c of SRD.classes) {
    assert.equal(c.table.length, 20, `${c.name} has a 20-level table`);
    assert.ok(c.subclass?.name, `${c.name} has its SRD subclass`);
    assert.ok(c.gold52 > 0, `${c.name} has a starting gold alternative`);
    assert.ok(c.features[1]?.length, `${c.name} has 1st-level features`);
  }
});

// ---------------------------------------------------------------- builder
test('builder: every class x species at levels 1, 4, 8 and 20 builds a valid sheet', () => {
  for (const c of SRD.classes) {
    for (const sp of SRD.species) {
      for (const level of [1, 4, 8, 20]) {
        const ch = suggestChoices(SRD, SPELLS, { classKey: c.key, species: sp.key, level });
        const { data } = buildCharacter(SRD, SPELLS, ch, { roll: fixed(3) });
        const tag = `${c.key}/${sp.key}/${level}`;
        // The stored form is a fixed point of normalisation (server re-validates the same way).
        assert.deepEqual(normalizeSheet(JSON.parse(JSON.stringify(data))), data, `${tag} normalises to itself`);
        assert.ok(JSON.stringify(data).length < LIMITS.sheetBytes, `${tag} fits`);
        assert.equal(data.level, level);
        assert.equal(data.cls, c.name);
        assert.equal(data.hitDie, `d${c.hitDie}`);
        assert.ok(data.hpMax >= level, `${tag} hp`);
        assert.ok(data.ac >= 10 && data.ac <= 22, `${tag} ac ${data.ac}`);
        for (const k of ['str', 'dex', 'con', 'int', 'wis', 'cha']) assert.ok(data.abilities[k] >= 3 && data.abilities[k] <= 20, `${tag} ${k} ${data.abilities[k]}`);
        assert.deepEqual(Object.keys(data.saves).filter((k) => data.saves[k]).sort(), [...c.saves].sort());
        assert.equal(data.subclass, level >= c.subclass.level ? c.subclass.name : '');
        const sc = spellcastingFor(SRD, c.key, level, data.abilities);
        if (sc) {
          const own = data.spells.filter((s) => s.source === c.name);
          assert.equal(own.filter((s) => s.level === 0).length, sc.cantrips, `${tag} cantrips`);
          assert.ok(own.every((s) => s.srd && s.level <= sc.maxLevel), `${tag} spell levels`);
        }
        if (c.key === 'warlock' && level >= 1) assert.ok(data.pact.max > 0 && Object.values(data.slots).every((s) => s.max === 0), `${tag} pact magic`);
        assert.ok(data.featureList.length > 0, `${tag} features`);
        assert.ok(data.inventory.length > 0, `${tag} gear`);
      }
    }
  }
});

test('builder: scores, choices and errors', () => {
  assert.equal(pointBuyCost({ str: 15, dex: 15, con: 15, int: 8, wis: 8, cha: 8 }), 27);
  assert.ok(checkBaseScores('pointbuy', { str: 15, dex: 15, con: 15, int: 8, wis: 8, cha: 8 }));
  assert.throws(() => checkBaseScores('pointbuy', { str: 15, dex: 15, con: 15, int: 9, wis: 8, cha: 8 }), /costs 28/);
  assert.throws(() => checkBaseScores('standard', { str: 15, dex: 15, con: 13, int: 12, wis: 10, cha: 8 }), BuildError);
  assert.throws(() => checkBaseScores('roll', { str: 15, dex: 14, con: 13, int: 12, wis: 10, cha: 8 }, null), /Roll/);
  assert.ok(checkBaseScores('roll', { str: 17, dex: 9, con: 12, int: 12, wis: 6, cha: 14 }, [12, 6, 17, 14, 9, 12]));

  const base = suggestChoices(SRD, SPELLS, { classKey: 'fighter', species: 'hill-dwarf' });
  const { data } = buildCharacter(SRD, SPELLS, base);
  // Hill Dwarf fighter: d10 + CON (14+2 = 16 -> +3) + 1 (Dwarven Toughness).
  assert.equal(data.abilities.con, 16);
  assert.equal(data.hpMax, 10 + 3 + 1);
  assert.equal(data.ac, 18, 'chain mail + shield');
  assert.ok(data.inventory.some((i) => i.name === 'Shield' && i.equipped));
  assert.ok(data.attacks.some((a) => a.name === 'Battleaxe' && a.prof && a.ability === 'str'));
  assert.deepEqual(data.resources.map((r) => [r.key, r.max, r.recharge]), [['second-wind', 1, 'short']]);

  const bad = (patch, re) => assert.throws(() => buildCharacter(SRD, SPELLS, { ...base, ...patch }), re);
  bad({ species: 'goliath' }, /species/);
  bad({ skills: ['arcana', 'history'] }, /class list/);
  bad({ classKey: 'wizard' }, /skills|cantrips/);
  bad({ asi: [] , level: 4 }, /improvement/);
  bad({ abilityMethod: 'pointbuy', baseScores: { ...base.baseScores, str: 16 } }, /Point buy|costs/);

  // Dragonborn breath weapon, half-elf choices, high elf cantrip.
  const db = buildCharacter(SRD, SPELLS, suggestChoices(SRD, SPELLS, { classKey: 'paladin', species: 'dragonborn', level: 6 })).data;
  const breath = db.attacks.find((a) => a.name.startsWith('Breath Weapon'));
  assert.equal(breath.damage, '3d6');
  assert.match(breath.notes, /DEX save DC \d+/);
  assert.ok(db.resources.some((r) => r.key === 'breath-weapon' && r.recharge === 'short'));
  assert.ok(db.spells.some((s) => s.always && s.source === 'Oath of Devotion'), 'oath spells always prepared');
  const he = suggestChoices(SRD, SPELLS, { classKey: 'rogue', species: 'half-elf' });
  assert.equal(he.speciesChoices.abilities.length, 2);
  assert.throws(() => buildCharacter(SRD, SPELLS, { ...he, speciesChoices: { ...he.speciesChoices, abilities: ['cha', 'dex'] } }), /Half-Elf/);
  const elf = buildCharacter(SRD, SPELLS, suggestChoices(SRD, SPELLS, { classKey: 'fighter', species: 'high-elf' })).data;
  assert.ok(elf.spells.some((s) => s.level === 0 && s.source === 'High Elf'));
  assert.ok(elf.skills.perception === 1);

  // Gold instead of gear; level 3 HP rolled server side.
  const gold = buildCharacter(SRD, SPELLS, { ...base, equipment: { mode: 'gold' } }).data;
  assert.equal(gold.currency.gp, SRD.classes.find((c) => c.key === 'fighter').gold52 + 15);
  const rolled = buildCharacter(SRD, SPELLS, { ...base, level: 3, hp: 'roll' }, { roll: fixed(1) });
  assert.deepEqual(rolled.hpRolls, [1, 1]);
  assert.equal(rolled.data.hpMax, 13 + 2 * (1 + 3) + 3, "Dwarven Toughness is +1 per level");
});

test('builder: spell counts follow each class style', () => {
  const wiz = buildCharacter(SRD, SPELLS, suggestChoices(SRD, SPELLS, { classKey: 'wizard', species: 'human', level: 3 })).data;
  const book = wiz.spells.filter((s) => s.level > 0);
  assert.equal(book.length, 6 + 2 * 2, 'spellbook 6 + 2/level');
  assert.equal(book.filter((s) => s.prepared).length, Math.max(1, derive(wiz).mods.int + 3), 'prepared = INT mod + level');
  const sorc = buildCharacter(SRD, SPELLS, suggestChoices(SRD, SPELLS, { classKey: 'sorcerer', species: 'tiefling', level: 5 })).data;
  assert.equal(sorc.spells.filter((s) => s.level > 0 && s.source === 'Sorcerer').length, 6);
  assert.ok(sorc.spells.some((s) => s.srd === 'thaumaturgy'));
  assert.ok(sorc.resources.some((r) => r.key === 'sorcery-points' && r.max === 5));
});

// --------------------------------------------------------------- level-up
test('level-up: HP, features, ASI/feat, subclass, slots, spells', () => {
  let d = buildCharacter(SRD, SPELLS, suggestChoices(SRD, SPELLS, { classKey: 'cleric', species: 'human', level: 1 })).data;
  assert.equal(d.subclass, 'Life Domain', 'clerics pick at 1');
  const con = derive(d).mods.con;
  const plan = levelUpPlan(SRD, d, 'cleric');
  assert.equal(plan.newLevel, 2);
  assert.equal(plan.hpAverage, 5 + con);
  assert.ok(plan.features.some((f) => /Channel Divinity/.test(f.name)));
  const r = levelUpOps(SRD, SPELLS, d, { classKey: 'cleric', hp: 'average' });
  d = apply(d, r.ops);
  assert.equal(d.level, 2);
  assert.equal(d.hpMax, 8 + con + 5 + con);
  assert.equal(d.slots[1].max, 3);
  assert.ok(d.resources.some((x) => x.key === 'channel-divinity' && x.max === 1 && x.recharge === 'short'));
  // Level 3: life domain spells + 2nd-level slots; level 4: ASI required.
  d = apply(d, levelUpOps(SRD, SPELLS, d, { classKey: 'cleric', hp: 'roll' }, { roll: fixed(6) }).ops);
  assert.equal(d.slots[2].max, 2);
  assert.ok(d.spells.some((s) => s.srd === 'spiritual-weapon' && s.always));
  assert.throws(() => levelUpOps(SRD, SPELLS, d, { classKey: 'cleric', hp: 'average' }), /\+2 to one score/);
  assert.throws(() => levelUpOps(SRD, SPELLS, d, { classKey: 'cleric', hp: 'average', asi: { kind: 'asi', abilities: { wis: 2 } } }), /cantrip/);
  const cantrip = SPELLS.find((s) => s.level === 0 && s.classes.includes('Cleric') && !d.spells.some((x) => x.srd === s.id));
  const before = d.abilities.wis;
  d = apply(d, levelUpOps(SRD, SPELLS, d, { classKey: 'cleric', hp: 'average', asi: { kind: 'asi', abilities: { wis: 2 } }, spells: { cantrips: [cantrip.id], known: [] } }).ops);
  assert.equal(d.abilities.wis, before + 2);
  assert.equal(d.level, 4);
  // A CON increase adds 1 HP per earlier level.
  const fighter = buildCharacter(SRD, SPELLS, { ...suggestChoices(SRD, SPELLS, { classKey: 'fighter', species: 'human', level: 3 }), abilityMethod: 'pointbuy', baseScores: { str: 15, dex: 13, con: 13, int: 8, wis: 12, cha: 10 } }).data;
  assert.equal(fighter.abilities.con, 14);
  const up = levelUpOps(SRD, SPELLS, fighter, { classKey: 'fighter', hp: 'average', asi: { kind: 'asi', abilities: { con: 2 } } });
  const f4 = apply(fighter, up.ops);
  assert.equal(f4.hpMax - fighter.hpMax, 6 + 3 + 3, 'average 6 + new CON mod 3 + 1 for each of 3 earlier levels');
  // Grappler needs STR 13.
  assert.throws(() => levelUpOps(SRD, SPELLS, { ...fighter, abilities: { ...fighter.abilities, str: 12 } }, { classKey: 'fighter', hp: 'average', asi: { kind: 'feat', feat: 'grappler' } }), /STR 13/);
  const feat = apply(fighter, levelUpOps(SRD, SPELLS, fighter, { classKey: 'fighter', hp: 'average', asi: { kind: 'feat', feat: 'grappler' } }).ops);
  assert.ok(feat.featureList.some((f) => f.name === 'Grappler'));
  // Bards get Jack of All Trades at 2 and Bardic Inspiration short rest from 5.
  let bard = buildCharacter(SRD, SPELLS, suggestChoices(SRD, SPELLS, { classKey: 'bard', species: 'human', level: 4 })).data;
  assert.equal(bard.jack, true);
  assert.equal(bard.resources.find((x) => x.key === 'bardic-inspiration').recharge, 'long');
  const bplan = levelUpPlan(SRD, bard, 'bard');
  const newSpell = SPELLS.find((s) => s.classes.includes('Bard') && s.level === 3 && !bard.spells.some((x) => x.srd === s.id));
  bard = apply(bard, levelUpOps(SRD, SPELLS, bard, { classKey: 'bard', hp: 'average', spells: { cantrips: [], known: SPELLS.filter((s) => s.classes.includes('Bard') && s.level >= 1 && s.level <= 3 && !bard.spells.some((x) => x.srd === s.id)).slice(0, bplan.newKnown).map((s) => s.id) } }).ops);
  assert.ok(newSpell);
  const bi = bard.resources.find((x) => x.key === 'bardic-inspiration');
  assert.deepEqual([bi.recharge, bi.die], ['short', 'd8']);
});

test('level-up: multiclass prerequisites, slots, pact magic and hit dice pools', () => {
  let d = buildCharacter(SRD, SPELLS, { ...suggestChoices(SRD, SPELLS, { classKey: 'paladin', species: 'human', level: 2 }) }).data;
  assert.equal(multiclassBlock(SRD, { ...d.abilities, int: 12 }, [{ name: 'Paladin', level: 2 }], 'wizard'), 'Wizard needs INT 13');
  assert.equal(multiclassBlock(SRD, { ...d.abilities, cha: 14 }, [{ name: 'Paladin', level: 2 }], 'warlock'), null);
  assert.throws(() => levelUpOps(SRD, SPELLS, { ...d, abilities: { ...d.abilities, cha: 12 } }, { classKey: 'warlock', hp: 'average' }), /needs CHA 13|Leaving/);
  d = { ...d, abilities: { ...d.abilities, cha: 14 } };
  const cantrips = SPELLS.filter((s) => s.level === 0 && s.classes.includes('Warlock')).slice(0, 2).map((s) => s.id);
  const known = SPELLS.filter((s) => s.level === 1 && s.classes.includes('Warlock')).slice(0, 2).map((s) => s.id);
  const res = levelUpOps(SRD, SPELLS, d, { classKey: 'warlock', hp: 'average', spells: { cantrips, known } });
  d = apply(d, res.ops);
  assert.deepEqual(d.classes.map((c) => [c.name, c.level]), [['Paladin', 2], ['Warlock', 1]]);
  assert.equal(d.level, 3);
  assert.equal(d.subclass, '', 'paladin oath comes at paladin 3');
  assert.deepEqual(d.pact, { level: 1, max: 1, used: 0 });
  assert.equal(d.slots[1].max, 2, 'paladin 2 alone keeps its own table');
  assert.match(d.proficiencies, /Warlock \(multiclass\): Light Armor, Simple Weapons/);
  const pools = hitDicePools(d);
  assert.deepEqual(pools.map((p) => [p.die, p.total]), [['d10', 2], ['d8', 1]]);
  assert.deepEqual(slotsForClasses([{ name: 'Wizard', level: 3 }, { name: 'Cleric', level: 2 }]).slots[3], 2, 'caster level 5');
  assert.deepEqual(slotsForClasses([{ name: 'Paladin', level: 5 }, { name: 'Ranger', level: 5 }]).slots[1], 4, 'half casters 2 + 2 = caster level 4');
  // Hit dice: spend the d8 explicitly, then a default spend takes the d10.
  let built = buildRoll(d, { kind: 'hitdie', key: 'd8' });
  assert.match(built.expression, /^1d8/);
  d = apply(d, rollEffects(d, built, { total: 5 }));
  assert.equal(hitDicePools(d).find((p) => p.die === 'd8').used, 1);
  assert.throws(() => buildRoll(d, { kind: 'hitdie', key: 'd8' }), /No d8 hit dice left/);
  built = buildRoll(d, { kind: 'hitdie' });
  assert.match(built.expression, /^1d10/);
});

// ------------------------------------------------------------------ rests
test('rests: short rest spends hit dice and restores short-rest resources; long rest restores the rest', () => {
  let d = buildCharacter(SRD, SPELLS, suggestChoices(SRD, SPELLS, { classKey: 'warlock', species: 'half-orc', level: 5 })).data;
  const con = derive(d).mods.con;
  d = apply(d, [
    { op: 'set', path: ['hp'], value: 5 },
    { op: 'set', path: ['pact', 'used'], value: 2 },
    { op: 'set', path: ['deathSaves', 'failure'], value: 1 },
    { op: 'set', path: ['exhaustion'], value: 2 },
    ...d.resources.map((r) => ({ op: 'set', path: ['resources', r.id, 'used'], value: r.max })),
  ]);
  const short = shortRestOps(d, { spend: { d8: 2 }, roll: fixed(4 + con) });
  const s = apply(d, short.ops);
  assert.equal(s.hp, 5 + 2 * (4 + con));
  assert.equal(s.hitDiceUsed, 2);
  assert.equal(s.pact.used, 0, 'pact slots on a short rest');
  assert.equal(s.resources.find((r) => r.key === 'relentless-endurance').used, 1, 'long-rest resource stays spent');
  assert.match(restSummaryText(s.name, 'short', short.summary), /short rest: spent 2 hit dice .* recovered .*Pact Magic/);
  assert.throws(() => shortRestOps(s, { spend: { d8: 4 }, roll: fixed(1) }), /Not enough d8/);
  assert.throws(() => shortRestOps(s, { spend: { d12: 1 }, roll: fixed(1) }), /Not enough d12/);
  // Healing never goes above max.
  assert.equal(apply(s, shortRestOps(s, { spend: { d8: 3 }, roll: fixed(99) }).ops).hp, s.hpMax);

  const long = longRestOps(s);
  const l = apply(s, long.ops);
  assert.equal(l.hp, l.hpMax);
  assert.equal(l.hitDiceUsed, 0, 'half of 5 rounded down = 2 back');
  assert.equal(l.resources.every((r) => r.used === 0), true);
  assert.deepEqual(l.deathSaves, { success: 0, failure: 0 });
  assert.equal(l.exhaustion, 1);
  // Half of total hit dice, at least one.
  const lvl1 = apply(normalizeSheet({ level: 1, hitDiceUsed: 1 }), []);
  assert.equal(apply(lvl1, longRestOps(lvl1).ops).hitDiceUsed, 0);
  const lvl9 = normalizeSheet({ level: 9, hitDiceUsed: 9 });
  assert.equal(apply(lvl9, longRestOps(lvl9).ops).hitDiceUsed, 5);
  // Custom 'none' resources are manual.
  const manual = normalizeSheet({ resources: [{ name: 'Wand charges', max: 7, used: 3, recharge: 'none' }] });
  assert.equal(apply(manual, longRestOps(manual).ops).resources[0].used, 3);
});

test('resources: SRD recharge rules', () => {
  const r = (cls, level, extra = {}) => resourcesFor(SRD, { classes: [{ name: cls, level, ...extra }], abilities: { str: 10, dex: 10, con: 10, int: 10, wis: 10, cha: 16 }, speciesKey: '', level });
  assert.deepEqual(r('Barbarian', 3).map((x) => [x.key, x.max, x.recharge]), [['rage', 3, 'long']]);
  assert.deepEqual(r('Barbarian', 20), [], 'unlimited rage');
  assert.deepEqual(r('Monk', 5).map((x) => [x.key, x.max, x.recharge]), [['ki', 5, 'short']]);
  assert.deepEqual(r('Fighter', 17).map((x) => [x.key, x.max]), [['second-wind', 1], ['action-surge', 2], ['indomitable', 3]]);
  assert.deepEqual(r('Cleric', 6).map((x) => [x.key, x.max]), [['channel-divinity', 2]]);
  assert.deepEqual(r('Paladin', 3).map((x) => [x.key, x.max]), [['divine-sense', 4], ['lay-on-hands', 15], ['channel-divinity', 1]]);
  assert.deepEqual(r('Bard', 1)[0], { key: 'bardic-inspiration', name: 'Bardic Inspiration', max: 3, recharge: 'long', die: 'd6' });
  assert.deepEqual(r('Warlock', 13).map((x) => x.key), ['mystic-arcanum-6', 'mystic-arcanum-7']);
});

test('armor class: armor, shields and unarmored defense', () => {
  const ab = { str: 10, dex: 16, con: 14, int: 10, wis: 15, cha: 10 };
  const scale = { name: 'Scale Mail', armor: { category: 'Medium', base: 14, dex: true, max: 2 } };
  const shield = { name: 'Shield', armor: { category: 'Shield', base: 2, dex: false, max: null } };
  assert.equal(armorClass({ items: [scale, shield], abilities: ab, classes: [{ name: 'Fighter' }] }), 18);
  assert.equal(armorClass({ items: [], abilities: ab, classes: [{ name: 'Monk' }] }), 10 + 3 + 2);
  assert.equal(armorClass({ items: [shield], abilities: ab, classes: [{ name: 'Barbarian' }] }), 10 + 3 + 2 + 2);
  assert.equal(armorClass({ items: [], abilities: ab, classes: [{ name: 'Wizard' }] }), 13);
});

// --------------------------------------------------------------- casting
test('casting: slots, upcast, pact, rituals, cantrip scaling, concentration', () => {
  const d = normalizeSheet({
    level: 5,
    spellAbility: 'int',
    abilities: { int: 18 },
    slots: { 1: { max: 4, used: 4 }, 3: { max: 2, used: 0 } },
    pact: { level: 3, max: 2, used: 1 },
    concentration: 'Bless',
  });
  assert.deepEqual(slotChoices(d, 1).map((c) => [c.key, c.left]), [['pact', 1], ['1', 0], ['3', 2]]);
  const fb = planCast(d, spell('fireball'), null, { slot: '3', spellMod: 4, spellAttack: 7, spellDC: 15 });
  assert.deepEqual(fb.ops, [{ op: 'set', path: ['slots', '3', 'used'], value: 1 }]);
  assert.deepEqual([fb.save.dc, fb.save.ability, fb.save.half, fb.damage], [15, 'dex', true, '8d6']);
  const up = planCast(d, spell('magic-missile'), null, { slot: 'pact', spellMod: 4 });
  assert.equal(up.castLevel, 3);
  assert.equal(up.damage, '5d4+5');
  assert.deepEqual(up.ops, [{ op: 'set', path: ['pact', 'used'], value: 2 }]);
  assert.throws(() => planCast(d, spell('magic-missile'), null, { slot: '1' }), /No 1st level slots left/i);
  assert.throws(() => planCast(d, spell('fireball'), null, { slot: '1' }), /cannot cast/);
  const cw = planCast(d, spell('cure-wounds'), null, { slot: '3', spellMod: 4 });
  assert.equal(cw.heal, '3d8+4');
  const ritual = planCast(d, spell('detect-magic'), null, { ritual: true });
  assert.deepEqual(ritual.ops, [{ op: 'set', path: ['concentration'], value: 'Detect Magic' }], 'no slot, but concentration');
  assert.throws(() => planCast(d, spell('fireball'), null, { ritual: true }), /not a ritual/);
  const bolt = planCast(d, spell('fire-bolt'), null, { spellAttack: 7, charLevel: 5 });
  assert.deepEqual([bolt.attack.toHit, bolt.attack.damage, bolt.ops.length], [7, '2d10', 0]);
  // Default slot: the lowest one with a slot left at or above the spell level.
  assert.equal(planCast(d, spell('shield'), null, {}).castLevel, 3);
});

test('migration: old sheets keep their data and gain v3 defaults', () => {
  const old = { name: 'Old Warlock', cls: 'Warlock', level: 5, slots: { 3: { max: 2, used: 1 } }, spells: [{ name: 'Hex', level: 1 }], features: 'Pact of the Tome' };
  const d = normalizeSheet(old);
  assert.equal(d.v, 3);
  assert.deepEqual(d.pact, { level: 3, max: 2, used: 1 });
  assert.equal(d.slots[3].max, 0);
  assert.equal(d.features, 'Pact of the Tome');
  assert.deepEqual([d.resources, d.featureList, d.classes, d.concentration], [[], [], [], '']);
  assert.equal(d.spells[0].srd, '');
  // Idempotent, and a v3 warlock with no pact slots is left alone.
  assert.deepEqual(normalizeSheet(d), d);
  const wiz = normalizeSheet({ cls: 'Wizard', level: 3, slots: { 2: { max: 2, used: 0 } } });
  assert.equal(wiz.slots[2].max, 2);
  // Older clients that only bump hitDiceUsed on a multiclass sheet stay consistent.
  const mc = normalizeSheet({ level: 5, classes: [{ name: 'Fighter', level: 3 }, { name: 'Wizard', level: 2 }], hitDiceUsed: 4 });
  assert.equal(mc.cls, 'Fighter');
  assert.deepEqual(hitDicePools(mc).map((p) => p.used), [3, 1]);
});

// ------------------------------------------------------------ socket flows
const quiet = { log() {}, info() {}, warn() {}, error() {} };
let srv;
let dataDir;
const clients = [];
before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-sheets3-'));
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
  const res = await fetch(`${srv.url}/api/rooms`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ roomName: 'V3', playerName: 'Gemma' }) });
  const room = await res.json();
  const code = room.room.code;
  const gm = await client();
  await request(gm, 'room:join', { code, name: 'Gemma', key: room.key });
  const a = await client();
  const aJoin = await request(a, 'room:join', { code, name: 'Ann' });
  const chat = [];
  gm.on('chat:message', (m) => chat.push(m));
  for (const s of [gm, a]) await request(s, 'room:sync');
  return { code, gm, a, aMe: aJoin.me, chat };
}

test('socket: build, level up, rest, party rest and cast', async () => {
  const t = await table();
  const { srd } = await ok(t.a, 'sheets:srd');
  assert.equal(srd.classes.length, 12);
  const { spells } = await ok(t.a, 'spells:list');
  assert.equal(spells.length, 319);
  assert.equal((await ok(t.a, 'spells:get', { id: 'fireball' })).spell.save.ability, 'dex');

  // Rolled scores must be the server's.
  const { scores } = await ok(t.a, 'sheets:rollAbilities');
  assert.equal(scores.length, 6);
  assert.ok(scores.every((n) => n >= 3 && n <= 18));
  const choices = suggestChoices(SRD, SPELLS, { classKey: 'wizard', species: 'high-elf', level: 3, name: 'Ilsa' });
  const fake = { ...choices, abilityMethod: 'roll', baseScores: { str: 18, dex: 18, con: 18, int: 18, wis: 18, cha: 18 } };
  const refused = await request(t.a, 'sheets:build', { choices: fake });
  assert.match(refused.error ?? '', /Assign each rolled score once/);
  const order = ['int', 'con', 'dex', 'wis', 'cha', 'str'];
  const sorted = [...scores].sort((x, y) => y - x);
  const real = { ...choices, abilityMethod: 'roll', baseScores: Object.fromEntries(order.map((k, i) => [k, sorted[i]])) };
  const { sheet } = await ok(t.a, 'sheets:build', { choices: real });
  assert.equal(sheet.ownerId, t.aMe.id);
  assert.equal(sheet.data.cls, 'Wizard');
  assert.equal(sheet.data.subclass, 'School of Evocation');
  assert.equal(sheet.private, false);
  // A set of rolls makes one character.
  assert.match((await request(t.a, 'sheets:build', { choices: real })).error ?? '', /Roll your ability scores first/);

  // Cast Magic Missile upcast with a 2nd-level slot (no combat): spell card with damage.
  const mm = srv.services.sheets.get(t.code, sheet.id).data.spells.find((s) => s.srd === 'magic-missile')
    ?? null;
  let rowId = mm?.id;
  if (!rowId) {
    await ok(t.a, 'sheets:update', { id: sheet.id, ops: [{ op: 'add', path: ['spells'], item: { name: 'Magic Missile', level: 1, srd: 'magic-missile' } }] });
    rowId = srv.services.sheets.get(t.code, sheet.id).data.spells.find((s) => s.srd === 'magic-missile').id;
  }
  const cast = await ok(t.a, 'spells:cast', { sheetId: sheet.id, rowId, slot: '2' });
  assert.equal(cast.castLevel, 2);
  let d = srv.services.sheets.get(t.code, sheet.id).data;
  assert.equal(d.slots[2].used, 1);
  await sleep(30);
  const card = t.chat.find((m) => m.card?.type === 'spell');
  assert.ok(card, 'spell card posted');
  assert.equal(card.card.spell.name, 'Magic Missile');
  assert.match(card.card.damage.expression, /^4d4\+4$/);
  // Others may not cast from my sheet; bad slot keys are refused.
  assert.match((await request(t.gm, 'spells:cast', { sheetId: sheet.id, rowId, slot: '9' })).error ?? '', /cannot cast|slot/i);
  const other = await client();
  // Concentration: a concentration spell sets it; ending clears it.
  await ok(t.a, 'sheets:update', { id: sheet.id, ops: [{ op: 'add', path: ['spells'], item: { name: 'Web', level: 2, srd: 'web' } }] });
  const webId = srv.services.sheets.get(t.code, sheet.id).data.spells.find((s) => s.srd === 'web').id;
  await ok(t.a, 'spells:cast', { sheetId: sheet.id, rowId: webId, slot: '2' });
  assert.equal(srv.services.sheets.get(t.code, sheet.id).data.concentration, 'Web');
  await ok(t.a, 'spells:concentration', { sheetId: sheet.id, spell: null });
  assert.equal(srv.services.sheets.get(t.code, sheet.id).data.concentration, '');
  other.disconnect();

  // Level up to 4 (ASI) and rest.
  const plan = levelUpPlan(SRD, srv.services.sheets.get(t.code, sheet.id).data, 'wizard');
  assert.equal(plan.asi, true);
  d = srv.services.sheets.get(t.code, sheet.id).data;
  const newCantrip = SPELLS.find((s) => s.level === 0 && s.classes.includes('Wizard') && !d.spells.some((x) => x.srd === s.id)).id;
  const book = SPELLS.filter((s) => s.level >= 1 && s.level <= 2 && s.classes.includes('Wizard') && !d.spells.some((x) => x.srd === s.id)).slice(0, 2).map((s) => s.id);
  const lv = await ok(t.a, 'sheets:levelup', { id: sheet.id, choice: { classKey: 'wizard', hp: 'roll', asi: { kind: 'asi', abilities: { int: 1, con: 1 } }, spells: { cantrips: [newCantrip], known: book } } });
  assert.ok(lv.summary.lines.some((l) => /HP \+\d+ \(rolled/.test(l)));
  d = srv.services.sheets.get(t.code, sheet.id).data;
  assert.equal(d.level, 4);
  assert.equal(d.slots[2].max, 3);

  await ok(t.a, 'sheets:update', { id: sheet.id, ops: [{ op: 'set', path: ['hp'], value: 1 }] });
  const sr = await ok(t.a, 'sheets:rest', { id: sheet.id, kind: 'short', spend: { d6: 2 } });
  assert.equal(sr.summary.dice.length, 2);
  assert.match(sr.summary.text, /takes a short rest/);
  const lr = await ok(t.gm, 'sheets:partyRest', { kind: 'long' });
  assert.equal(lr.count, 1);
  d = srv.services.sheets.get(t.code, sheet.id).data;
  assert.equal(d.hp, d.hpMax);
  assert.equal(d.slots[2].used, 0);
  assert.match((await request(t.a, 'sheets:partyRest', { kind: 'long' })).error ?? '', /GM|allowed|permission/i);
  await sleep(30);
  assert.ok(t.chat.some((m) => /The party takes a long rest/.test(m.text)));
  assert.ok(t.chat.some((m) => /reaches level 4/.test(m.text)));
});

test('socket: casting through combat (attack + save cards) and concentration on tokens', async () => {
  const t = await table();
  const choices = suggestChoices(SRD, SPELLS, { classKey: 'sorcerer', species: 'human', level: 5, name: 'Sol' });
  if (!choices.spells.cantrips.includes('fire-bolt')) choices.spells.cantrips[0] = 'fire-bolt';
  if (!choices.spells.known.includes('fireball')) choices.spells.known[0] = 'fireball';
  const { sheet } = await ok(t.a, 'sheets:build', { choices });
  const me = (await ok(t.a, 'token:add', { name: 'Sol', x: 100, y: 100 })).token;
  await ok(t.a, 'sheetlink:link', { tokenId: me.id, sheetId: sheet.id });
  const foe = (await ok(t.gm, 'token:add', { name: 'Ogre', x: 200, y: 100 })).token;
  await sleep(30);
  const rows = srv.services.sheets.get(t.code, sheet.id).data.spells;
  const bolt = rows.find((s) => s.srd === 'fire-bolt');
  const fb = rows.find((s) => s.srd === 'fireball');
  const atk = await ok(t.a, 'spells:cast', { sheetId: sheet.id, rowId: bolt.id, combat: true, tokenId: me.id, targetIds: [foe.id] });
  assert.ok(atk.combat, 'combat card made');
  const combatCard = srv.services.chat.getCard(t.code, atk.combat);
  assert.equal(combatCard.card.kind, 'attack');
  assert.equal(combatCard.card.damageExpr, '2d10', 'cantrip scales at level 5');
  const save = await ok(t.a, 'spells:cast', { sheetId: sheet.id, rowId: fb.id, slot: '3', combat: true, tokenId: me.id, targetIds: [foe.id] });
  const saveCard = srv.services.chat.getCard(t.code, save.combat);
  assert.deepEqual([saveCard.card.kind, saveCard.card.ability, saveCard.card.damageExpr], ['save', 'dex', '8d6']);
  assert.equal(srv.services.sheets.get(t.code, sheet.id).data.slots[3].used, 1);
  // A failed combat hand-off spends nothing.
  const before = srv.services.sheets.get(t.code, sheet.id).data.slots[3].used;
  assert.ok((await request(t.a, 'spells:cast', { sheetId: sheet.id, rowId: fb.id, slot: '3', combat: true, tokenId: me.id, targetIds: [] })).error);
  assert.equal(srv.services.sheets.get(t.code, sheet.id).data.slots[3].used, before);
  // Concentration reaches the linked token; combat dropping it clears the sheet.
  await ok(t.a, 'sheets:update', { id: sheet.id, ops: [{ op: 'add', path: ['spells'], item: { name: 'Hold Person', level: 2, srd: 'hold-person' } }] });
  const hp = srv.services.sheets.get(t.code, sheet.id).data.spells.find((s) => s.srd === 'hold-person');
  await ok(t.a, 'spells:cast', { sheetId: sheet.id, rowId: hp.id, slot: '2' });
  assert.equal(srv.services.combat.concentration(t.code)[me.id]?.spell, 'Hold Person');
  await ok(t.a, 'combat:concentrate', { tokenId: me.id, spell: null });
  await sleep(20);
  assert.equal(srv.services.sheets.get(t.code, sheet.id).data.concentration, '');
});

test('socket: builder validation and GM-built NPC sheets', async () => {
  const t = await table();
  const bad = suggestChoices(SRD, SPELLS, { classKey: 'rogue', species: 'lightfoot-halfling' });
  assert.match((await request(t.a, 'sheets:build', { choices: { ...bad, skills: ['arcana'] } })).error ?? '', /Rogue: choose 4 skills/);
  assert.match((await request(t.a, 'sheets:build', { choices: { ...bad, level: 21 } })).error ?? '', /Level must be 1 to 20/);
  const { sheet } = await ok(t.gm, 'sheets:build', { choices: bad, ownerId: null });
  assert.equal(sheet.ownerId, null);
  assert.equal(sheet.private, true);
  // A player may not level someone else's sheet.
  assert.match((await request(t.a, 'sheets:levelup', { id: sheet.id, choice: { classKey: 'rogue', hp: 'average' } })).error ?? '', /own/);
  assert.match((await request(t.a, 'sheets:rest', { id: sheet.id, kind: 'long' })).error ?? '', /own/);
  // SKILLS cover every skill the class lists draw from.
  const keys = new Set(SKILLS.map((s) => s.key));
  for (const c of SRD.classes) assert.ok(c.skillChoices.from.every((k) => keys.has(k)), c.key);
});

test('socket: an incapacitated caster cannot cast (F-067 canAct)', async () => {
  const t = await table();
  const { sheet } = await ok(t.a, 'sheets:build', { choices: suggestChoices(SRD, SPELLS, { classKey: 'wizard', species: 'human', name: 'Pip' }) });
  const row = srv.services.sheets.get(t.code, sheet.id).data.spells.find((s) => s.level === 1);
  await ok(t.a, 'sheets:update', { id: sheet.id, ops: [{ op: 'set', path: ['conditions', 'paralyzed'], value: true }] });
  assert.match((await request(t.a, 'spells:cast', { sheetId: sheet.id, rowId: row.id, slot: '1' })).error ?? '', /can't cast spells right now \(Paralyzed\)/);
  assert.equal(srv.services.sheets.get(t.code, sheet.id).data.slots[1].used, 0);
  await ok(t.a, 'sheets:update', { id: sheet.id, ops: [{ op: 'set', path: ['conditions', 'paralyzed'], value: false }] });
  await ok(t.a, 'spells:cast', { sheetId: sheet.id, rowId: row.id, slot: '1' });
});
