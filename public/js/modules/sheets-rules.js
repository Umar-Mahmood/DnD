// Character sheet rules shared by the server (validation, rolls) and the
// client (display, optimistic edits). Pure module: no DOM, no Node APIs.
// It is not listed in index.json; `sheets.js` imports it and so does
// server/modules/sheets/index.js, so both sides agree on the schema.
//
// Game data here is limited to the 5e System Reference Document (SRD 5.1 and
// SRD 5.2, CC BY 4.0): names and numbers only, no descriptive rules text.

export const SRD_ATTRIBUTION =
  'Includes material from the System Reference Document 5.1 and 5.2 by Wizards of the Coast LLC, licensed under CC BY 4.0.';

export const ABILITIES = [
  { key: 'str', label: 'Strength', short: 'STR' },
  { key: 'dex', label: 'Dexterity', short: 'DEX' },
  { key: 'con', label: 'Constitution', short: 'CON' },
  { key: 'int', label: 'Intelligence', short: 'INT' },
  { key: 'wis', label: 'Wisdom', short: 'WIS' },
  { key: 'cha', label: 'Charisma', short: 'CHA' },
];
export const ABILITY_KEYS = ABILITIES.map((a) => a.key);
const ABILITY_BY_KEY = Object.fromEntries(ABILITIES.map((a) => [a.key, a]));

export const SKILLS = [
  { key: 'acrobatics', label: 'Acrobatics', ability: 'dex' },
  { key: 'animal', label: 'Animal Handling', ability: 'wis' },
  { key: 'arcana', label: 'Arcana', ability: 'int' },
  { key: 'athletics', label: 'Athletics', ability: 'str' },
  { key: 'deception', label: 'Deception', ability: 'cha' },
  { key: 'history', label: 'History', ability: 'int' },
  { key: 'insight', label: 'Insight', ability: 'wis' },
  { key: 'intimidation', label: 'Intimidation', ability: 'cha' },
  { key: 'investigation', label: 'Investigation', ability: 'int' },
  { key: 'medicine', label: 'Medicine', ability: 'wis' },
  { key: 'nature', label: 'Nature', ability: 'int' },
  { key: 'perception', label: 'Perception', ability: 'wis' },
  { key: 'performance', label: 'Performance', ability: 'cha' },
  { key: 'persuasion', label: 'Persuasion', ability: 'cha' },
  { key: 'religion', label: 'Religion', ability: 'int' },
  { key: 'sleight', label: 'Sleight of Hand', ability: 'dex' },
  { key: 'stealth', label: 'Stealth', ability: 'dex' },
  { key: 'survival', label: 'Survival', ability: 'wis' },
];
const SKILL_BY_KEY = Object.fromEntries(SKILLS.map((s) => [s.key, s]));

// SRD classes: hit die, saving throw proficiencies, spellcasting ability and
// caster type ('full', 'half', 'pact' or '').
export const CLASSES = [
  { name: 'Barbarian', hitDie: 'd12', saves: ['str', 'con'], spell: '', caster: '', subclass: 'Path of the Berserker' },
  { name: 'Bard', hitDie: 'd8', saves: ['dex', 'cha'], spell: 'cha', caster: 'full', subclass: 'College of Lore' },
  { name: 'Cleric', hitDie: 'd8', saves: ['wis', 'cha'], spell: 'wis', caster: 'full', subclass: 'Life Domain' },
  { name: 'Druid', hitDie: 'd8', saves: ['int', 'wis'], spell: 'wis', caster: 'full', subclass: 'Circle of the Land' },
  { name: 'Fighter', hitDie: 'd10', saves: ['str', 'con'], spell: '', caster: '', subclass: 'Champion' },
  { name: 'Monk', hitDie: 'd8', saves: ['str', 'dex'], spell: '', caster: '', subclass: 'Way of the Open Hand' },
  { name: 'Paladin', hitDie: 'd10', saves: ['wis', 'cha'], spell: 'cha', caster: 'half', subclass: 'Oath of Devotion' },
  { name: 'Ranger', hitDie: 'd10', saves: ['str', 'dex'], spell: 'wis', caster: 'half', subclass: 'Hunter' },
  { name: 'Rogue', hitDie: 'd8', saves: ['dex', 'int'], spell: '', caster: '', subclass: 'Thief' },
  { name: 'Sorcerer', hitDie: 'd6', saves: ['con', 'cha'], spell: 'cha', caster: 'full', subclass: 'Draconic Bloodline' },
  { name: 'Warlock', hitDie: 'd8', saves: ['wis', 'cha'], spell: 'cha', caster: 'pact', subclass: 'The Fiend' },
  { name: 'Wizard', hitDie: 'd6', saves: ['int', 'wis'], spell: 'int', caster: 'full', subclass: 'School of Evocation' },
];
export const SPECIES = ['Dragonborn', 'Dwarf', 'Elf', 'Gnome', 'Goliath', 'Half-Elf', 'Half-Orc', 'Halfling', 'Human', 'Orc', 'Tiefling'];
export const BACKGROUNDS = ['Acolyte', 'Criminal', 'Sage', 'Soldier'];
export const ALIGNMENTS = [
  'Lawful Good', 'Neutral Good', 'Chaotic Good',
  'Lawful Neutral', 'Neutral', 'Chaotic Neutral',
  'Lawful Evil', 'Neutral Evil', 'Chaotic Evil', 'Unaligned',
];
export const DAMAGE_TYPES = [
  'acid', 'bludgeoning', 'cold', 'fire', 'force', 'lightning', 'necrotic',
  'piercing', 'poison', 'psychic', 'radiant', 'slashing', 'thunder',
];
export const HIT_DICE = ['d6', 'd8', 'd10', 'd12'];
export const CURRENCIES = [
  { key: 'cp', label: 'CP', name: 'Copper' },
  { key: 'sp', label: 'SP', name: 'Silver' },
  { key: 'ep', label: 'EP', name: 'Electrum' },
  { key: 'gp', label: 'GP', name: 'Gold' },
  { key: 'pp', label: 'PP', name: 'Platinum' },
];
export const SPELL_LEVELS = [1, 2, 3, 4, 5, 6, 7, 8, 9];
// SRD conditions (same keys and order as the tokenstatus module) and exhaustion 0-6.
// A linked token mirrors them both ways (F-044, sheetlink module).
export const CONDITIONS = [
  { key: 'blinded', label: 'Blinded' }, { key: 'charmed', label: 'Charmed' }, { key: 'deafened', label: 'Deafened' },
  { key: 'frightened', label: 'Frightened' }, { key: 'grappled', label: 'Grappled' }, { key: 'incapacitated', label: 'Incapacitated' },
  { key: 'invisible', label: 'Invisible' }, { key: 'paralyzed', label: 'Paralyzed' }, { key: 'petrified', label: 'Petrified' },
  { key: 'poisoned', label: 'Poisoned' }, { key: 'prone', label: 'Prone' }, { key: 'restrained', label: 'Restrained' },
  { key: 'stunned', label: 'Stunned' }, { key: 'unconscious', label: 'Unconscious' },
];
export const CONDITION_KEYS = CONDITIONS.map((c) => c.key);
export const MAX_EXHAUSTION = 6;

// Full-caster spell slots by character level (index 0 = level 1).
const FULL_SLOTS = [
  [2], [3], [4, 2], [4, 3], [4, 3, 2], [4, 3, 3], [4, 3, 3, 1], [4, 3, 3, 2], [4, 3, 3, 3, 1], [4, 3, 3, 3, 2],
  [4, 3, 3, 3, 2, 1], [4, 3, 3, 3, 2, 1], [4, 3, 3, 3, 2, 1, 1], [4, 3, 3, 3, 2, 1, 1], [4, 3, 3, 3, 2, 1, 1, 1],
  [4, 3, 3, 3, 2, 1, 1, 1], [4, 3, 3, 3, 2, 1, 1, 1, 1], [4, 3, 3, 3, 3, 1, 1, 1, 1], [4, 3, 3, 3, 3, 2, 1, 1, 1],
  [4, 3, 3, 3, 3, 2, 2, 1, 1],
];

/**
 * Spell slots for a (multi)class list: { slots: {1..9}, pact: { level, max } }.
 * One class uses its own table; several combine full + half (rounded down)
 * caster levels on the full-caster table (SRD multiclass spellcaster rule).
 * Warlock Pact Magic stays separate.
 */
export function slotsForClasses(list) {
  const out = { slots: Object.fromEntries(SPELL_LEVELS.map((l) => [l, 0])), pact: { level: 0, max: 0 } };
  const casters = list.map((c) => ({ ...c, info: findClass(c.name) })).filter((c) => c.info?.caster);
  for (const c of casters.filter((x) => x.info.caster === 'pact')) {
    const p = slotsFor(c.info.name, c.level);
    const lvl = SPELL_LEVELS.find((l) => p[l] > 0) ?? 0;
    out.pact = { level: lvl, max: lvl ? p[lvl] : 0 };
  }
  const others = casters.filter((x) => x.info.caster !== 'pact');
  if (others.length === 1) Object.assign(out.slots, slotsFor(others[0].info.name, others[0].level));
  else if (others.length > 1) {
    const casterLevel = others.reduce((n, c) => n + (c.info.caster === 'full' ? c.level : Math.floor(c.level / 2)), 0);
    if (casterLevel > 0) (FULL_SLOTS[Math.min(20, casterLevel) - 1] ?? []).forEach((n, i) => (out.slots[i + 1] = n));
  }
  return out;
}

export const findClass = (name) => CLASSES.find((c) => c.name.toLowerCase() === String(name ?? '').trim().toLowerCase()) ?? null;

/** Spell slot maxima for a class and level: { 1: n, ..., 9: n } (zeros where none). */
export function slotsFor(className, level) {
  const out = Object.fromEntries(SPELL_LEVELS.map((l) => [l, 0]));
  const cls = findClass(className);
  const lvl = Math.min(20, Math.max(1, Math.trunc(level) || 1));
  if (!cls?.caster) return out;
  let row = [];
  if (cls.caster === 'full') row = FULL_SLOTS[lvl - 1];
  else if (cls.caster === 'half') row = lvl >= 2 ? FULL_SLOTS[Math.ceil(lvl / 2) - 1] : [];
  else if (cls.caster === 'pact') {
    const count = lvl >= 17 ? 4 : lvl >= 11 ? 3 : lvl >= 2 ? 2 : 1;
    const slotLevel = Math.min(5, Math.ceil(lvl / 2));
    out[slotLevel] = count;
    return out;
  }
  row.forEach((n, i) => (out[i + 1] = n));
  return out;
}

// ------------------------------------------------------------------ schema

export class SheetError extends Error {}

const str = (max, extra = {}) => ({ t: 'str', max, def: '', ...extra });
const text = (max) => ({ t: 'str', max, def: '', multiline: true });
const int = (min, max, def = 0) => ({ t: 'int', min, max, def });
const num = (min, max, def = 0) => ({ t: 'num', min, max, def });
const bool = (def = false) => ({ t: 'bool', def });
const oneOf = (values, def = values[0]) => ({ t: 'enum', values, def });
const dice = (max = 40) => ({ t: 'dice', max, def: '' });
const obj = (fields) => ({ t: 'obj', fields });
const list = (max, fields) => ({ t: 'list', max, item: obj(fields) });
const perKey = (keys, node) => obj(Object.fromEntries(keys.map((k) => [k, node])));

export const LIMITS = { attacks: 40, spells: 300, inventory: 300, opsPerUpdate: 60, sheetBytes: 200_000, classes: 4, resources: 30, featureList: 150 };

// Sheets v3: schema version of new / migrated sheets (see migrateSheet).
export const SHEET_VERSION = 3;
export const RECHARGES = ['short', 'long', 'none'];
export const RECHARGE_LABELS = { short: 'Short rest', long: 'Long rest', none: 'Manual' };

export const SCHEMA = obj({
  v: int(0, 99), // schema version (0 = before Sheets v3; migrateSheet sets SHEET_VERSION)
  name: str(60, { def: 'New Adventurer' }),
  cls: str(40),
  subclass: str(60),
  level: int(1, 20, 1),
  species: str(40),
  background: str(40),
  alignment: str(30),
  xp: int(0, 9_999_999),
  color: { t: 'color', def: '#c9a227' },
  inspiration: bool(),

  abilities: perKey(ABILITY_KEYS, int(1, 30, 10)),
  saves: perKey(ABILITY_KEYS, bool()),
  skills: perKey(SKILLS.map((s) => s.key), int(0, 2)), // 0 none, 1 proficient, 2 expertise
  jack: bool(), // Jack of All Trades: half proficiency on other checks

  ac: int(0, 99, 10),
  hp: int(-9999, 99999, 10),
  hpMax: int(0, 99999, 10),
  hpTemp: int(0, 99999),
  speed: int(0, 999, 30),
  initBonus: int(-20, 20),
  hitDie: oneOf(HIT_DICE, 'd8'),
  hitDiceUsed: int(0, 20),
  // v3 multiclass: per-class levels (empty or one entry = single class, read cls/subclass/level),
  // and hit dice spent per die size (hitDiceUsed stays the total; see hitDicePools).
  classes: list(LIMITS.classes, { name: str(40), subclass: str(60), level: int(1, 20, 1) }),
  hitDiceSpent: perKey(HIT_DICE, int(0, 20)),
  deathSaves: obj({ success: int(0, 3), failure: int(0, 3) }),
  conditions: perKey(CONDITION_KEYS, bool()), // F-044: mirrored with linked tokens
  exhaustion: int(0, MAX_EXHAUSTION),

  attacks: list(LIMITS.attacks, {
    name: str(60, { def: 'Attack' }),
    ability: oneOf(['str', 'dex', 'con', 'int', 'wis', 'cha', 'spell', 'none'], 'str'),
    prof: bool(true),
    bonus: int(-20, 20),
    damage: dice(),
    damageMod: bool(true),
    damageType: str(20),
    range: str(30),
    notes: str(200),
  }),

  spellAbility: oneOf(['', 'int', 'wis', 'cha'], ''),
  slots: perKey(SPELL_LEVELS.map(String), obj({ max: int(0, 9), used: int(0, 9) })),
  // v3: warlock Pact Magic slots (all of one level, back on a short rest).
  pact: obj({ level: int(0, 5), max: int(0, 4), used: int(0, 4) }),
  concentration: str(60), // the spell this character is concentrating on ('' = none)
  spells: list(LIMITS.spells, {
    name: str(60, { def: 'New spell' }),
    level: int(0, 9),
    prepared: bool(),
    ritual: bool(),
    concentration: bool(),
    attack: bool(), // roll a spell attack
    roll: dice(), // damage / healing dice
    notes: str(300),
    srd: str(60), // v3: SRD spell id (spells module) for details and click-to-cast
    always: bool(), // v3: always prepared (domain / oath spells)
    source: str(40), // v3: class that grants it (multiclass)
  }),

  // v3 (F-033): limited-use features with their recharge. `key` ties an entry to an
  // SRD class / species resource so level-up keeps its maximum current.
  resources: list(LIMITS.resources, {
    name: str(40, { def: 'Resource' }),
    key: str(30),
    max: int(0, 999, 1),
    used: int(0, 999),
    recharge: oneOf(RECHARGES, 'long'),
    die: str(6),
  }),
  // v3: SRD features & traits (wizard / level-up), shown as cards; `features` stays free text.
  featureList: list(LIMITS.featureList, {
    name: str(80, { def: 'Feature' }),
    source: str(60),
    level: int(0, 20),
    text: text(6000),
  }),

  inventory: list(LIMITS.inventory, {
    name: str(60, { def: 'Item' }),
    qty: int(0, 99999, 1),
    weight: num(0, 9999),
    equipped: bool(),
    notes: str(200),
  }),
  currency: perKey(CURRENCIES.map((c) => c.key), int(0, 999_999_999)),

  proficiencies: text(4000),
  features: text(12000),
  notes: text(12000),
});

// Characters that may appear in an attack/spell dice expression. The dice
// service parses it fully at roll time; this only keeps junk out of storage.
const DICE_RE = /^[0-9dDkKhHlL!%+\- ]*$/;
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F​-‏‪-‮⁦-⁩﻿]/g;

/** A random id, safe in both browsers (also on plain http) and Node. */
export function newId() {
  const bytes = new Uint8Array(9);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(36).padStart(2, '0')).join('').slice(0, 14);
}

/**
 * Clean one leaf value against its schema node. `strict` throws SheetError on
 * bad input (live edits); otherwise falls back to the default (imports).
 */
function cleanLeaf(node, value, strict, field) {
  const fail = (msg) => {
    if (strict) throw new SheetError(msg);
    return structuredClone(node.def);
  };
  switch (node.t) {
    case 'str': {
      if (value === null || value === undefined) value = '';
      if (typeof value !== 'string' && typeof value !== 'number') return fail(`${field} must be text`);
      let s = String(value);
      if (node.multiline) s = s.replace(/\r\n?/g, '\n').replace(/\t/g, '  ').replace(CONTROL_RE, '');
      else s = s.replace(CONTROL_RE, '').replace(/\s+/g, ' ').trim();
      return s.length > node.max ? s.slice(0, node.max) : s;
    }
    case 'int':
    case 'num': {
      const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
      if (!Number.isFinite(n)) return fail(`${field} must be a number`);
      const c = Math.min(node.max, Math.max(node.min, n));
      return node.t === 'int' ? Math.round(c) : Math.round(c * 100) / 100;
    }
    case 'bool':
      if (typeof value === 'boolean') return value;
      if (value === 0 || value === 1) return value === 1;
      return fail(`${field} must be true or false`);
    case 'enum':
      return node.values.includes(value) ? value : fail(`${field} has an invalid value`);
    case 'dice': {
      const s = typeof value === 'string' ? value.trim().toLowerCase().replace(/\s+/g, '') : value === null || value === undefined ? '' : null;
      if (s === null || s.length > node.max || !DICE_RE.test(s)) return fail(`${field}: use dice like 1d8+2`);
      return s;
    }
    case 'color':
      return typeof value === 'string' && COLOR_RE.test(value) ? value.toLowerCase() : fail(`${field} must be a colour`);
    default:
      throw new Error(`Unknown schema node ${node.t}`);
  }
}

/** Build a clean value for `node` from arbitrary input (lenient; used for imports and defaults). */
function build(node, raw) {
  if (node.t === 'obj') {
    const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const out = {};
    for (const [k, child] of Object.entries(node.fields)) {
      out[k] = Object.hasOwn(src, k) ? build(child, src[k]) : build(child, undefined);
    }
    return out;
  }
  if (node.t === 'list') {
    const src = Array.isArray(raw) ? raw.slice(0, node.max) : [];
    const seen = new Set();
    return src
      .filter((x) => x && typeof x === 'object' && !Array.isArray(x))
      .map((x) => {
        let id = typeof x.id === 'string' && ID_RE.test(x.id) && !seen.has(x.id) ? x.id : newId();
        while (seen.has(id)) id = newId();
        seen.add(id);
        return { id, ...build(node.item, x) };
      });
  }
  if (raw === undefined) return structuredClone(node.def);
  return cleanLeaf(node, raw, false, 'value');
}

/** A brand new sheet's data. */
export function defaultSheet(overrides = {}) {
  return normalizeSheet(overrides);
}

/**
 * Normalise any object (a JSON import, an old stored sheet) into a valid sheet.
 * Accepts the export wrapper `{ format: 'rollhaven-sheet', data }` too.
 */
export function normalizeSheet(raw) {
  const src = raw && typeof raw === 'object' && raw.format === 'rollhaven-sheet' && raw.data ? raw.data : raw;
  return migrateSheet(build(SCHEMA, src));
}

/**
 * Bring a clean sheet up to SHEET_VERSION (idempotent). v3: a single-class
 * Warlock's slots move to `pact` (Pact Magic comes back on a short rest);
 * multiclass entries are made consistent with `level`; hit dice spent per die
 * are reconciled with `hitDiceUsed`.
 */
export function migrateSheet(d) {
  if (d.v < 3) {
    const cls = classesOf(d);
    if (cls.length === 1 && findClass(cls[0].name)?.caster === 'pact' && d.pact.max === 0) {
      const lvl = [...SPELL_LEVELS].reverse().find((l) => d.slots[l].max > 0);
      if (lvl && lvl <= 5) {
        d.pact = { level: lvl, max: Math.min(4, d.slots[lvl].max), used: Math.min(4, d.slots[lvl].used) };
        for (const l of SPELL_LEVELS) d.slots[l] = { max: 0, used: 0 };
      }
    }
  }
  if (d.classes.length >= 2) {
    d.level = Math.min(20, d.classes.reduce((n, c) => n + c.level, 0));
    d.cls = d.classes[0].name;
    d.subclass = d.classes[0].subclass;
  }
  d.pact.used = Math.min(d.pact.used, d.pact.max);
  for (const l of SPELL_LEVELS) d.slots[l].used = Math.min(d.slots[l].used, d.slots[l].max);
  for (const r of d.resources) r.used = Math.min(r.used, r.max);
  d.hitDiceUsed = Math.min(d.hitDiceUsed, d.level);
  d.v = Math.max(d.v, SHEET_VERSION);
  return d;
}

/** Classes with levels: the multiclass list, or the single class from cls/subclass/level. */
export function classesOf(d) {
  if (d.classes?.length >= 2) return d.classes.map((c) => ({ name: c.name, subclass: c.subclass, level: c.level }));
  return d.cls ? [{ name: d.cls, subclass: d.subclass, level: d.level }] : [];
}

/**
 * Hit dice per die size: [{ die, total, used }] (largest die first). Single-class
 * sheets have one pool (the sheet's hitDie). For multiclass sheets, the spent
 * counts come from hitDiceSpent, reconciled with the hitDiceUsed total (an older
 * client may have changed only the total: the difference goes to the largest dice).
 */
export function hitDicePools(d) {
  const cls = classesOf(d);
  const totals = new Map();
  if (cls.length >= 2) for (const c of cls) {
    const die = findClass(c.name)?.hitDie ?? d.hitDie;
    totals.set(die, (totals.get(die) ?? 0) + c.level);
  }
  else totals.set(d.hitDie, d.level);
  const pools = [...totals].map(([die, total]) => ({ die, total, used: 0 })).sort((a, b) => Number(b.die.slice(1)) - Number(a.die.slice(1)));
  if (pools.length === 1) {
    pools[0].used = Math.min(pools[0].total, d.hitDiceUsed);
    return pools;
  }
  let left = Math.min(d.hitDiceUsed, pools.reduce((n, p) => n + p.total, 0));
  for (const p of pools) {
    p.used = Math.min(p.total, d.hitDiceSpent?.[p.die] ?? 0, left);
    left -= p.used;
  }
  for (const p of pools) {
    const more = Math.min(p.total - p.used, left);
    p.used += more;
    left -= more;
  }
  return pools;
}

/** The export file for a sheet. */
export function exportSheet(data) {
  return { format: 'rollhaven-sheet', version: SHEET_VERSION, exportedAt: new Date().toISOString(), srd: SRD_ATTRIBUTION, data };
}

// -------------------------------------------------------------------- ops
//
// Edits travel as small operations so concurrent editors of different fields
// never overwrite each other:
//   { op: 'set',    path: ['abilities', 'str'], value: 14 }
//   { op: 'set',    path: ['attacks', '<itemId>', 'damage'], value: '1d8' }
//   { op: 'add',    path: ['attacks'], item: { id?, ...fields }, index? }
//   { op: 'remove', path: ['attacks'], id: '<itemId>' }
//   { op: 'move',   path: ['attacks'], id: '<itemId>', index: 0 }
// applyOp() validates an op, applies it to `data` and returns the clean op
// (with generated ids filled in). Applying the same op twice is harmless.

function resolve(path) {
  if (!Array.isArray(path) || path.length === 0 || path.length > 4 || !path.every((p) => typeof p === 'string' && p.length <= 40)) {
    throw new SheetError('Invalid field');
  }
  return path;
}

/** Walk `path` (except the last segment) from the schema root. */
function walk(data, path) {
  let node = SCHEMA;
  let target = data;
  for (let i = 0; i < path.length - 1; i++) {
    const seg = path[i];
    if (node.t === 'obj') {
      if (!Object.hasOwn(node.fields, seg)) throw new SheetError('Unknown field');
      node = node.fields[seg];
      target = target?.[seg];
    } else if (node.t === 'list') {
      target = Array.isArray(target) ? target.find((x) => x.id === seg) : undefined;
      node = node.item;
      if (!target) return { node: null, target: null }; // the item is gone: ignore
    } else {
      throw new SheetError('Unknown field');
    }
  }
  return { node, target };
}

export function applyOp(data, op) {
  if (!op || typeof op !== 'object') throw new SheetError('Invalid edit');
  const path = resolve(op.path);
  const last = path[path.length - 1];

  if (op.op === 'set') {
    const { node: parent, target } = walk(data, path);
    if (!parent) return { op: 'set', path, value: null, skipped: true };
    if (parent.t !== 'obj' || !Object.hasOwn(parent.fields, last)) throw new SheetError('Unknown field');
    const node = parent.fields[last];
    if (node.t === 'obj' || node.t === 'list') throw new SheetError('Set a single field at a time');
    const value = cleanLeaf(node, op.value, true, last);
    target[last] = value;
    return { op: 'set', path, value };
  }

  // List operations: the path names the list itself.
  const { node: parent, target } = walk(data, path);
  if (!parent) throw new SheetError('Unknown list');
  const node = parent.t === 'obj' ? parent.fields[last] : null;
  if (!node || node.t !== 'list' || !Object.hasOwn(parent.fields, last)) throw new SheetError('Unknown list');
  const arr = target[last];

  if (op.op === 'add') {
    const raw = op.item && typeof op.item === 'object' && !Array.isArray(op.item) ? op.item : {};
    const id = raw.id === undefined ? newId() : raw.id;
    if (typeof id !== 'string' || !ID_RE.test(id)) throw new SheetError('Invalid item id');
    if (arr.some((x) => x.id === id)) return { op: 'add', path, item: arr.find((x) => x.id === id), skipped: true };
    if (arr.length >= node.max) throw new SheetError(`At most ${node.max} entries`);
    const item = { id };
    for (const [k, child] of Object.entries(node.item.fields)) {
      item[k] = Object.hasOwn(raw, k) ? cleanLeaf(child, raw[k], true, k) : structuredClone(child.def);
    }
    const index = Number.isInteger(op.index) ? Math.min(arr.length, Math.max(0, op.index)) : arr.length;
    arr.splice(index, 0, item);
    return { op: 'add', path, item, index };
  }
  if (op.op === 'remove' || op.op === 'move') {
    if (typeof op.id !== 'string' || !ID_RE.test(op.id)) throw new SheetError('Invalid item id');
    const at = arr.findIndex((x) => x.id === op.id);
    if (op.op === 'remove') {
      if (at >= 0) arr.splice(at, 1);
      return { op: 'remove', path, id: op.id };
    }
    if (!Number.isInteger(op.index)) throw new SheetError('Invalid position');
    const index = Math.min(Math.max(0, arr.length - 1), Math.max(0, op.index));
    if (at >= 0) arr.splice(index, 0, ...arr.splice(at, 1));
    return { op: 'move', path, id: op.id, index };
  }
  throw new SheetError('Unknown edit');
}

// ----------------------------------------------------------------- derived

export const abilityMod = (score) => Math.floor(((Number(score) || 10) - 10) / 2);
export const profBonus = (level) => 2 + Math.floor((Math.min(20, Math.max(1, Number(level) || 1)) - 1) / 4);
export const fmtMod = (n) => (n >= 0 ? `+${n}` : `−${Math.abs(n)}`);
export const abilityLabel = (key) => ABILITY_BY_KEY[key]?.label ?? key;
export const skillInfo = (key) => SKILL_BY_KEY[key] ?? null;

/** Every computed number on the sheet. */
export function derive(d) {
  const pb = profBonus(d.level);
  const half = d.jack ? Math.floor(pb / 2) : 0;
  const mods = Object.fromEntries(ABILITY_KEYS.map((k) => [k, abilityMod(d.abilities[k])]));
  const saves = Object.fromEntries(ABILITY_KEYS.map((k) => [k, mods[k] + (d.saves[k] ? pb : 0)]));
  const skills = Object.fromEntries(
    SKILLS.map((s) => {
      const level = d.skills[s.key] ?? 0;
      const bonus = level === 2 ? pb * 2 : level === 1 ? pb : half;
      return [s.key, mods[s.ability] + bonus];
    })
  );
  const checks = Object.fromEntries(ABILITY_KEYS.map((k) => [k, mods[k] + half]));
  const spellMod = d.spellAbility ? mods[d.spellAbility] : null;
  const attacks = Object.fromEntries(
    d.attacks.map((a) => {
      const abil = a.ability === 'spell' ? d.spellAbility || null : a.ability === 'none' ? null : a.ability;
      const mod = abil ? mods[abil] : 0;
      return [a.id, { toHit: mod + (a.prof ? pb : 0) + a.bonus, damage: damageExpression(a.damage, a.damageMod ? mod : 0) }];
    })
  );
  const weight = d.inventory.reduce((sum, i) => sum + i.qty * i.weight, 0);
  return {
    pb,
    mods,
    saves,
    skills,
    checks,
    init: mods.dex + half + d.initBonus,
    passivePerception: 10 + skills.perception,
    spellMod,
    spellDC: spellMod === null ? null : 8 + pb + spellMod,
    spellAttack: spellMod === null ? null : pb + spellMod,
    // F-068: multiclass sheets cast each class's spells with that class's ability.
    spellByClass: spellByClass(d, mods, pb),
    attacks,
    hitDiceLeft: Math.max(0, d.level - d.hitDiceUsed),
    hitDice: hitDicePools(d),
    weight: Math.round(weight * 100) / 100,
    capacity: d.abilities.str * 15,
  };
}

const withMod = (expr, mod) => (mod ? `${expr}${mod > 0 ? '+' : '-'}${Math.abs(mod)}` : expr);

// ------------------------------------------------ per-class spellcasting (F-068)

/** The SRD class a spell row's `source` belongs to (a class or SRD subclass name), or null (species, custom). */
export function spellClassOf(source) {
  const s = String(source ?? '').trim().toLowerCase();
  if (!s) return null;
  return CLASSES.find((c) => c.spell && (c.name.toLowerCase() === s || c.subclass.toLowerCase() === s)) ?? null;
}

/** { [Class name]: { ability, mod, dc, attack } } for every spellcasting class of a sheet. */
function spellByClass(d, mods, pb) {
  const out = {};
  for (const c of classesOf(d)) {
    const info = findClass(c.name);
    if (!info?.spell) continue;
    const mod = mods[info.spell];
    out[info.name] = { ability: info.spell, mod, dc: 8 + pb + mod, attack: pb + mod };
  }
  return out;
}

/**
 * Spellcasting numbers for one spell: { ability, mod, dc, attack } | null.
 * Multiclass sheets (2+ classes) use the ability of the class the spell comes
 * from (row.source, or the first sheet class whose SRD list has the spell);
 * single-class sheets, species spells and custom rows use the sheet's
 * spellcasting ability, as before.
 */
export function spellStatsFor(d, { source = '', classes = null } = {}, x = derive(d)) {
  const own = x.spellMod === null ? null : { ability: d.spellAbility, mod: x.spellMod, dc: x.spellDC, attack: x.spellAttack };
  if (classesOf(d).length < 2) return own;
  let cls = spellClassOf(source);
  if (!cls && !source && Array.isArray(classes)) {
    cls = classesOf(d).map((c) => findClass(c.name)).find((c) => c?.spell && classes.includes(c.name)) ?? null;
  }
  return (cls && x.spellByClass[cls.name]) || own;
}

/**
 * Combine every answer of the shared `services.rollAdjusters` hooks (F-067 conditions,
 * F-068 features...). Each answer is { mode?, adv?, dis?, bonus?, dice?, note?, autoFail? };
 * an answer without adv/dis flags is read from its mode against the chosen one (a
 * 'normal' answer to an advantage roll means a disadvantage came in). Advantage and
 * disadvantage from any source cancel. -> { mode, bonus, dice: [expr], notes: [text], autoFail } | null
 */
export function combineRollAdjustments(chosen, answers) {
  const list = (answers ?? []).filter((a) => a && typeof a === 'object');
  if (!list.length) return null;
  let adv = chosen === 'adv';
  let dis = chosen === 'dis';
  let bonus = 0;
  const dice = [];
  const notes = [];
  let autoFail = false;
  for (const a of list) {
    if (a.adv || a.dis) {
      adv ||= !!a.adv;
      dis ||= !!a.dis;
    } else if (a.mode === 'adv') adv = true;
    else if (a.mode === 'dis') dis = true;
    else if (a.mode === 'normal' && chosen === 'adv') dis = true;
    else if (a.mode === 'normal' && chosen === 'dis') adv = true;
    bonus += Math.trunc(Number(a.bonus) || 0);
    for (const x of Array.isArray(a.dice) ? a.dice : a.dice ? [a.dice] : []) if (/^\d{1,2}d(4|6|8|10|12|20)$/.test(String(x))) dice.push(String(x));
    if (a.note) notes.push(String(a.note).slice(0, 160));
    autoFail ||= !!a.autoFail;
  }
  return { mode: adv && dis ? 'normal' : adv ? 'adv' : dis ? 'dis' : 'normal', bonus, dice, notes, autoFail };
}

/** "1d8" + mod 3 -> "1d8+3". Empty dice -> '' (no damage roll). */
export function damageExpression(diceExpr, mod = 0) {
  const base = String(diceExpr ?? '').trim();
  if (!base) return '';
  return withMod(base, mod);
}

/** Double every dice count for a critical hit: "1d8+2d6+3" -> "2d8+4d6+3". */
export function critExpression(expr) {
  return String(expr).replace(/(^|[+\-])(\d*)d(\d+|%)/gi, (_, sign, n, sides) => `${sign}${(Number(n) || 1) * 2}d${sides}`);
}

const D20 = { normal: '1d20', adv: '2d20kh1', dis: '2d20kl1' };
const MODE_NOTE = { normal: '', adv: ' (advantage)', dis: ' (disadvantage)' };

export const ROLL_KINDS = ['ability', 'save', 'skill', 'init', 'attack', 'damage', 'spellattack', 'spell', 'hitdie', 'deathsave'];

/**
 * The dice expression and chat label for a roll from the sheet. Throws
 * SheetError when there is nothing to roll.
 *   { kind: 'skill', key: 'stealth', mode: 'adv' }
 *   { kind: 'damage', key: '<attackId>', crit: true }
 */
export function buildRoll(d, { kind, key, mode = 'normal', crit = false } = {}) {
  const m = Object.hasOwn(D20, mode) ? mode : 'normal';
  const x = derive(d);
  const who = d.name || 'Character';
  const d20 = (mod, what) => ({ expression: withMod(D20[m], mod), label: `${who} · ${what}${MODE_NOTE[m]}`, d20: true });

  switch (kind) {
    case 'ability':
      if (!ABILITY_KEYS.includes(key)) break;
      return d20(x.checks[key], `${abilityLabel(key)} check`);
    case 'save':
      if (!ABILITY_KEYS.includes(key)) break;
      return d20(x.saves[key], `${abilityLabel(key)} save`);
    case 'skill': {
      const s = skillInfo(key);
      if (!s) break;
      return d20(x.skills[key], `${s.label} (${ABILITY_BY_KEY[s.ability].short})`);
    }
    case 'init':
      return { ...d20(x.init, 'Initiative'), init: true };
    case 'deathsave':
      return { ...d20(0, 'Death save'), deathSave: true };
    case 'attack': {
      const a = d.attacks.find((i) => i.id === key);
      if (!a) break;
      return d20(x.attacks[a.id].toHit, `${a.name} — attack`);
    }
    case 'damage': {
      const a = d.attacks.find((i) => i.id === key);
      if (!a) break;
      const expr = x.attacks[a.id].damage;
      if (!expr) throw new SheetError(`${a.name} has no damage dice`);
      const type = a.damageType ? ` ${a.damageType}` : '';
      return { expression: crit ? critExpression(expr) : expr, label: `${who} · ${a.name} —${type} damage${crit ? ' (critical)' : ''}` };
    }
    case 'spellattack': {
      const row = key ? d.spells.find((s) => s.id === key) : null;
      const stats = spellStatsFor(d, { source: row?.source ?? '' }, x);
      if (!stats) throw new SheetError('Choose a spellcasting ability first');
      return d20(stats.attack, row ? `${row.name} — spell attack` : 'Spell attack');
    }
    case 'spell': {
      const s = d.spells.find((i) => i.id === key);
      if (!s) break;
      if (!s.roll) throw new SheetError(`${s.name} has no dice to roll`);
      return { expression: crit ? critExpression(s.roll) : s.roll, label: `${who} · ${s.name}${crit ? ' (critical)' : ''}` };
    }
    case 'hitdie': {
      if (x.hitDiceLeft <= 0) throw new SheetError('No hit dice left');
      // key: a die size to spend (multiclass); default the largest die with any left.
      const pools = hitDicePools(d);
      const pool = (HIT_DICE.includes(key) ? pools.find((p) => p.die === key) : null) ?? pools.find((p) => p.used < p.total);
      if (!pool || pool.used >= pool.total) throw new SheetError(`No ${key ?? ''} hit dice left`.replace('  ', ' '));
      return { expression: withMod(`1${pool.die}`, x.mods.con), label: `${who} · Hit die (${pool.die})`, hitDie: pool.die };
    }
    default:
  }
  throw new SheetError('Nothing to roll');
}

/**
 * Sheet changes caused by a roll's result (death saves and hit dice), as ops.
 * Death save: 10+ success, 1 counts two failures, 20 regains 1 HP.
 */
export function rollEffects(d, built, roll) {
  const ops = [];
  if (built.deathSave) {
    const nat = roll.crit === 'success' ? 20 : roll.crit === 'fail' ? 1 : null;
    if (nat === 20) {
      ops.push({ op: 'set', path: ['hp'], value: Math.max(1, d.hp) });
      ops.push({ op: 'set', path: ['deathSaves', 'success'], value: 0 });
      ops.push({ op: 'set', path: ['deathSaves', 'failure'], value: 0 });
    } else if (roll.total >= 10) {
      ops.push({ op: 'set', path: ['deathSaves', 'success'], value: Math.min(3, d.deathSaves.success + 1) });
    } else {
      ops.push({ op: 'set', path: ['deathSaves', 'failure'], value: Math.min(3, d.deathSaves.failure + (nat === 1 ? 2 : 1)) });
    }
  }
  if (built.hitDie) {
    ops.push({ op: 'set', path: ['hitDiceUsed'], value: Math.min(d.level, d.hitDiceUsed + 1) });
    if (typeof built.hitDie === 'string' && classesOf(d).length >= 2) {
      const pool = hitDicePools(d).find((p) => p.die === built.hitDie);
      ops.push({ op: 'set', path: ['hitDiceSpent', built.hitDie], value: Math.min(20, (pool?.used ?? 0) + 1) });
    }
    ops.push({ op: 'set', path: ['hp'], value: Math.min(d.hpMax, Math.max(0, d.hp) + Math.max(0, roll.total)) });
  }
  return ops;
}

/** The small public summary shown in sheet lists (and used by F-019). */
export function summarize(d) {
  return {
    name: d.name,
    cls: d.cls,
    subclass: d.subclass,
    level: d.level,
    species: d.species,
    color: d.color,
    hp: d.hp,
    hpMax: d.hpMax,
    hpTemp: d.hpTemp,
    ac: d.ac,
    init: derive(d).init,
    classes: classesOf(d).map((c) => `${c.name} ${c.level}`).join(' / '),
    concentration: d.concentration,
  };
}
