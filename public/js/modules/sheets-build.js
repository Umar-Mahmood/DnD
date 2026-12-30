// Sheets v3 character rules: builder wizard, level-up, class resources and
// rests (F-033). Pure: no DOM, no Node APIs. Shared by the server (which
// validates and applies everything) and the client (which previews it).
//
// SRD data (server/modules/sheets/data/srd-character.json, served to clients
// by `sheets:srd`) is passed in as `srd`; spell records (spells module) as
// `spells` (a Map id -> record, or a lookup function). Dice are rolled by the
// caller through `roll(expr) -> { total, text }` so the server's dice service
// stays the only source of randomness.

import {
  ABILITY_KEYS,
  SKILLS,
  HIT_DICE,
  SPELL_LEVELS,
  abilityMod,
  profBonus,
  findClass,
  slotsForClasses,
  classesOf,
  hitDicePools,
  normalizeSheet,
  newId,
  SHEET_VERSION,
} from './sheets-rules.js';

export class BuildError extends Error {}
const fail = (msg) => {
  throw new BuildError(msg);
};

// ------------------------------------------------------------ ability scores

export const STANDARD_ARRAY = [15, 14, 13, 12, 10, 8];
export const POINT_BUY = { budget: 27, min: 8, max: 15, cost: { 8: 0, 9: 1, 10: 2, 11: 3, 12: 4, 13: 5, 14: 7, 15: 9 } };
export const ABILITY_METHODS = ['pointbuy', 'standard', 'roll'];

export const pointBuyCost = (scores) => ABILITY_KEYS.reduce((n, k) => n + (POINT_BUY.cost[scores?.[k]] ?? Infinity), 0);

/** Check base scores for a method. `rolled` = the six server-rolled totals (roll method). */
export function checkBaseScores(method, base, rolled = null) {
  if (!ABILITY_METHODS.includes(method)) fail('Pick how to generate ability scores');
  const vals = ABILITY_KEYS.map((k) => base?.[k]);
  if (!vals.every((v) => Number.isInteger(v))) fail('Assign all six ability scores');
  const sorted = (a) => [...a].sort((x, y) => y - x).join(',');
  if (method === 'pointbuy') {
    if (vals.some((v) => v < POINT_BUY.min || v > POINT_BUY.max)) fail('Point buy scores are 8 to 15');
    const cost = pointBuyCost(base);
    if (cost > POINT_BUY.budget) fail(`That costs ${cost} points; you have ${POINT_BUY.budget}`);
  } else if (method === 'standard') {
    if (sorted(vals) !== sorted(STANDARD_ARRAY)) fail('Use each standard array score (15, 14, 13, 12, 10, 8) once');
  } else {
    if (!Array.isArray(rolled) || rolled.length !== 6) fail('Roll your ability scores first');
    if (sorted(vals) !== sorted(rolled)) fail('Assign each rolled score once');
  }
  return true;
}

// ------------------------------------------------------------------ lookups

const KEYIFY = (s) => String(s ?? '').trim().toLowerCase();
export const classByKey = (srd, key) => srd.classes.find((c) => c.key === KEYIFY(key) || KEYIFY(c.name) === KEYIFY(key)) ?? null;
export const speciesByKey = (srd, key) => srd.species.find((s) => s.key === KEYIFY(key) || KEYIFY(s.name) === KEYIFY(key)) ?? null;
export const backgroundByKey = (srd, key) => srd.backgrounds.find((b) => b.key === KEYIFY(key)) ?? null;
export const featByKey = (srd, key) => srd.feats.find((f) => f.key === KEYIFY(key)) ?? null;
const spellLookup = (spells) => (typeof spells === 'function' ? spells : (id) => spells?.get?.(id) ?? null);

// Species details the 5e-bits structure does not carry as data (SRD 5.1 traits).
export const SPECIES_EXTRA = {
  'hill-dwarf': { hpPerLevel: 1, toolChoice: ["Smith's tools", "Brewer's supplies", "Mason's tools"] },
  'high-elf': { skills: ['perception'], cantripFrom: 'Wizard' },
  'lightfoot-halfling': {},
  human: {},
  dragonborn: { ancestry: true },
  'rock-gnome': {},
  'half-elf': { skillChoice: 2 },
  'half-orc': { skills: ['intimidation'] },
  tiefling: { cantrips: ['thaumaturgy'] },
};
export const DRACONIC_ANCESTRY = [
  { key: 'black', label: 'Black', type: 'acid', shape: '5 by 30 ft. line', save: 'dex' },
  { key: 'blue', label: 'Blue', type: 'lightning', shape: '5 by 30 ft. line', save: 'dex' },
  { key: 'brass', label: 'Brass', type: 'fire', shape: '5 by 30 ft. line', save: 'dex' },
  { key: 'bronze', label: 'Bronze', type: 'lightning', shape: '5 by 30 ft. line', save: 'dex' },
  { key: 'copper', label: 'Copper', type: 'acid', shape: '5 by 30 ft. line', save: 'dex' },
  { key: 'gold', label: 'Gold', type: 'fire', shape: '15 ft. cone', save: 'dex' },
  { key: 'green', label: 'Green', type: 'poison', shape: '15 ft. cone', save: 'con' },
  { key: 'red', label: 'Red', type: 'fire', shape: '15 ft. cone', save: 'dex' },
  { key: 'silver', label: 'Silver', type: 'cold', shape: '15 ft. cone', save: 'con' },
  { key: 'white', label: 'White', type: 'cold', shape: '15 ft. cone', save: 'con' },
];
export const breathDice = (level) => (level >= 16 ? '5d6' : level >= 11 ? '4d6' : level >= 6 ? '3d6' : '2d6');
export const LANGUAGES = ['Common', 'Dwarvish', 'Elvish', 'Giant', 'Gnomish', 'Goblin', 'Halfling', 'Orc', 'Abyssal', 'Celestial', 'Draconic', 'Deep Speech', 'Infernal', 'Primordial', 'Sylvan', 'Undercommon'];
export const CUSTOM_BACKGROUND = { key: 'custom', name: 'Custom background', skillChoice: 2, languageChoice: 0 };

// Spellcasting style per SRD class: how many spells the character has ready.
//   known     a fixed number known (class table)
//   prepared  ability modifier + class level (half level for paladins), min 1
//   spellbook wizard: 6 spells at 1st level + 2 per level, prepares like `prepared`
export const SPELL_STYLE = { bard: 'known', cleric: 'prepared', druid: 'prepared', paladin: 'prepared', ranger: 'known', sorcerer: 'known', warlock: 'known', wizard: 'spellbook' };

/** Spellcasting numbers for one class at a level (null for non-casters / too low). */
export function spellcastingFor(srd, classKey, level, abilities) {
  const c = classByKey(srd, classKey);
  if (!c?.spellcasting || level < c.spellcasting.level) return null;
  const row = c.table[Math.min(20, level) - 1]?.spellcasting ?? { cantrips: 0, known: null, slots: [] };
  const style = SPELL_STYLE[c.key];
  const mod = abilityMod(abilities?.[c.spellcasting.ability] ?? 10);
  const slots = row.slots ?? [];
  const maxLevel = c.key === 'warlock' ? Math.min(5, Math.ceil(level / 2)) : Math.max(0, ...slots.map((n, i) => (n > 0 ? i + 1 : 0)));
  const prepared = style === 'known' ? null : Math.max(1, mod + (c.key === 'paladin' ? Math.floor(level / 2) : level));
  return {
    ability: c.spellcasting.ability,
    style,
    cantrips: row.cantrips ?? 0,
    known: style === 'known' ? (row.known ?? 0) : null,
    spellbook: style === 'spellbook' ? 6 + 2 * (level - 1) : null,
    prepared,
    maxLevel,
  };
}

/** SRD spell ids on a class list, up to a spell level (0 = cantrips only). */
export function classSpells(spellList, className, maxLevel) {
  return spellList.filter((s) => s.classes.includes(className) && s.level <= maxLevel);
}

// ---------------------------------------------------------------- resources

/** SRD limited-use features for a set of classes (+ species), with recharge. */
export function resourcesFor(srd, { classes, abilities, speciesKey, level }) {
  const out = [];
  const mod = (k) => abilityMod(abilities?.[k] ?? 10);
  const add = (key, name, max, recharge, die = '') => max > 0 && out.push({ key, name, max, recharge, die });
  for (const c of classes) {
    const info = classByKey(srd, c.name);
    if (!info) continue;
    const L = c.level;
    const spec = info.table[L - 1]?.specific ?? {};
    const sub = c.subclass && info.subclass && KEYIFY(c.subclass) === KEYIFY(info.subclass.name) ? info.subclass.key : '';
    switch (info.key) {
      case 'barbarian':
        if (L < 20) add('rage', 'Rage', spec.rage_count ?? 2, 'long');
        break;
      case 'bard': {
        const die = L >= 15 ? 'd12' : L >= 10 ? 'd10' : L >= 5 ? 'd8' : 'd6';
        add('bardic-inspiration', 'Bardic Inspiration', Math.max(1, mod('cha')), L >= 5 ? 'short' : 'long', die);
        break;
      }
      case 'cleric':
        if (L >= 2) add('channel-divinity', 'Channel Divinity', L >= 18 ? 3 : L >= 6 ? 2 : 1, 'short');
        break;
      case 'druid':
        if (L >= 2 && L < 20) add('wild-shape', 'Wild Shape', 2, 'short');
        if (sub === 'land' && L >= 2) add('natural-recovery', 'Natural Recovery', 1, 'long');
        break;
      case 'fighter':
        add('second-wind', 'Second Wind', 1, 'short');
        if (L >= 2) add('action-surge', 'Action Surge', L >= 17 ? 2 : 1, 'short');
        if (L >= 9) add('indomitable', 'Indomitable', L >= 17 ? 3 : L >= 13 ? 2 : 1, 'long');
        break;
      case 'monk':
        if (L >= 2) add('ki', 'Ki Points', L, 'short');
        if (sub === 'open-hand' && L >= 6) add('wholeness-of-body', 'Wholeness of Body', 1, 'long');
        break;
      case 'paladin':
        add('divine-sense', 'Divine Sense', 1 + Math.max(0, mod('cha')), 'long');
        add('lay-on-hands', 'Lay on Hands (HP pool)', 5 * L, 'long');
        if (L >= 3) add('channel-divinity', 'Channel Divinity', 1, 'short');
        break;
      case 'sorcerer':
        if (L >= 2) add('sorcery-points', 'Sorcery Points', L, 'long');
        break;
      case 'warlock':
        for (const [lvl, at] of [[6, 11], [7, 13], [8, 15], [9, 17]]) if (L >= at) add(`mystic-arcanum-${lvl}`, `Mystic Arcanum (${lvl}th level)`, 1, 'long');
        if (sub === 'fiend' && L >= 6) add('dark-ones-own-luck', "Dark One's Own Luck", 1, 'short');
        if (sub === 'fiend' && L >= 14) add('hurl-through-hell', 'Hurl Through Hell', 1, 'long');
        break;
      case 'wizard':
        add('arcane-recovery', 'Arcane Recovery', 1, 'long');
        break;
      case 'rogue':
        if (L >= 20) add('stroke-of-luck', 'Stroke of Luck', 1, 'short');
        break;
      default:
    }
  }
  if (speciesKey === 'dragonborn') add('breath-weapon', 'Breath Weapon', 1, 'short');
  if (speciesKey === 'half-orc') add('relentless-endurance', 'Relentless Endurance', 1, 'long');
  if (speciesKey === 'tiefling' && level >= 3) add('hellish-rebuke', 'Hellish Rebuke (2nd level)', 1, 'long');
  if (speciesKey === 'tiefling' && level >= 5) add('darkness', 'Darkness (Infernal Legacy)', 1, 'long');
  // Channel Divinity from two classes is one pool (SRD multiclassing): keep the larger.
  const cd = out.filter((r) => r.key === 'channel-divinity');
  if (cd.length > 1) {
    const keep = cd.reduce((a, b) => (b.max > a.max ? b : a));
    return out.filter((r) => r.key !== 'channel-divinity' || r === keep);
  }
  return out;
}

/** Merge SRD resources into a sheet's list: new ones added, `max`/recharge/die of known ones updated, custom ones kept. */
export function mergeResources(current, wanted) {
  const ops = [];
  for (const w of wanted) {
    const have = current.find((r) => r.key === w.key);
    if (!have) ops.push({ op: 'add', path: ['resources'], item: { name: w.name, key: w.key, max: w.max, used: 0, recharge: w.recharge, die: w.die } });
    else {
      if (have.max !== w.max) ops.push({ op: 'set', path: ['resources', have.id, 'max'], value: w.max });
      if (have.used > w.max) ops.push({ op: 'set', path: ['resources', have.id, 'used'], value: w.max });
      if (have.recharge !== w.recharge) ops.push({ op: 'set', path: ['resources', have.id, 'recharge'], value: w.recharge });
      if ((have.die ?? '') !== w.die) ops.push({ op: 'set', path: ['resources', have.id, 'die'], value: w.die });
      if (have.name !== w.name) ops.push({ op: 'set', path: ['resources', have.id, 'name'], value: w.name });
    }
  }
  return ops;
}

// ------------------------------------------------------------------- armor

/** AC from equipment and class (Unarmored Defense). items: [{ armor?, name, equipped }]. */
export function armorClass({ items, abilities, classes }) {
  const dex = abilityMod(abilities.dex);
  const armor = items.filter((i) => i.armor && i.armor.category !== 'Shield' && i.equipped !== false);
  const shield = items.some((i) => (i.armor?.category === 'Shield' || /^shield$/i.test(i.name)) && i.equipped !== false) ? 2 : 0;
  let best = 10 + dex;
  for (const a of armor) {
    const bonus = a.armor.dex ? (a.armor.max === null || a.armor.max === undefined ? dex : Math.min(a.armor.max, dex)) : 0;
    best = Math.max(best, a.armor.base + bonus);
  }
  if (!armor.length) {
    const names = classes.map((c) => KEYIFY(c.name));
    if (names[0] === 'barbarian' || (names.includes('barbarian') && !names.includes('monk'))) best = Math.max(best, 10 + dex + abilityMod(abilities.con));
    if (names[0] === 'monk' || (names.includes('monk') && !names.includes('barbarian'))) {
      if (!shield) best = Math.max(best, 10 + dex + abilityMod(abilities.wis));
    }
  }
  return best + shield;
}

/** A sheet attack row for an SRD weapon item. */
export function weaponAttack(item, { abilities, proficient }) {
  const w = item.weapon;
  const str = abilityMod(abilities.str);
  const dex = abilityMod(abilities.dex);
  const ability = w.ranged ? 'dex' : w.finesse && dex > str ? 'dex' : 'str';
  const notes = (w.props ?? []).filter((p) => p !== 'monk').map((p) => p.replace(/-/g, ' ')).join(', ');
  return { name: item.name.slice(0, 60), ability, prof: !!proficient, bonus: 0, damage: w.dice, damageMod: true, damageType: w.type, range: w.range.slice(0, 30), notes: notes.slice(0, 200) };
}

const WEAPON_PROFS = {
  simple: /Simple Weapons/i,
  martial: /Martial Weapons/i,
};
/** Is the character proficient with this weapon, from the proficiency strings. */
export function weaponProficient(item, profs) {
  const all = profs.join('|');
  if (item.weapon.martial ? WEAPON_PROFS.martial.test(all) : WEAPON_PROFS.simple.test(all)) return true;
  const base = item.name.replace(/,.*$/, '').toLowerCase();
  return profs.some((p) => {
    const q = p.toLowerCase().replace(/s$/, '');
    return q === base || q === item.name.toLowerCase() || `${q}s` === item.name.toLowerCase();
  });
}

// -------------------------------------------------------------- equipment

/**
 * Resolve the equipment choices: `picks[i] = { option: n, items: { [pickIndex]: [itemName...] } }`.
 * Returns a flat item list (packs unpacked into their contents).
 */
export function resolveEquipment(srd, equipment, picks = []) {
  const out = [...(equipment.fixed ?? [])];
  equipment.choices.forEach((choice, i) => {
    const p = picks[i] ?? { option: 0 };
    const optIndex = Number.isInteger(p.option) && p.option >= 0 && p.option < choice.options.length ? p.option : 0;
    choice.options[optIndex].forEach((entry, j) => {
      if (entry.name) return void out.push(entry);
      const chosen = Array.isArray(p.items?.[j]) ? p.items[j] : [];
      const pool = entry.pick ? (srd.categories[entry.pick]?.items ?? []) : entry.oneOf ? entry.oneOf.flat().filter((x) => x.name) : [];
      const picked = [];
      for (let n = 0; n < entry.count; n++) {
        const name = chosen[n];
        const item = pool.find((x) => x.name === name) ?? (chosen.length ? null : pool[0]);
        if (!item) fail(`Pick ${entry.label || 'an item'} from the list`);
        picked.push(item);
      }
      for (const item of picked) out.push({ ...item, qty: item.qty ?? 1 });
    });
  });
  // Unpack equipment packs so the inventory lists what is actually carried.
  const flat = [];
  for (const item of out) {
    if (item.contents) for (const c of item.contents) flat.push({ name: c.name, qty: c.qty });
    else flat.push(item);
  }
  const merged = [];
  for (const it of flat) {
    const same = merged.find((m) => m.name === it.name && !m.weapon === !it.weapon && !m.armor === !it.armor);
    if (same) same.qty += it.qty;
    else merged.push({ ...it });
  }
  return merged;
}

// ----------------------------------------------------------------- features

/** SRD class + subclass features for levels (from, to], as featureList entries. */
export function featuresBetween(srd, classKey, from, to, { subclass = true } = {}) {
  const c = classByKey(srd, classKey);
  if (!c) return [];
  const out = [];
  for (let L = from + 1; L <= to; L++) {
    for (const f of c.features[L] ?? []) {
      // Subclass placeholder features ("Divine Domain feature") are replaced by the real ones below.
      if (/ feature$/i.test(f.name) && c.subclass && (c.subclass.features[L] ?? []).length && subclass) continue;
      out.push({ name: f.name, source: `${c.name} ${L}`, level: L, text: f.text.join('\n\n') });
    }
    if (subclass && c.subclass) for (const f of c.subclass.features[L] ?? []) out.push({ name: f.name, source: `${c.subclass.name} ${L}`, level: L, text: f.text.join('\n\n') });
  }
  return out;
}

/** Levels at which a class grants an ASI (or SRD feat). */
export function asiLevels(srd, classKey) {
  const c = classByKey(srd, classKey);
  if (!c) return [];
  const out = [];
  let prev = 0;
  for (const row of c.table) {
    if (row.asi > prev) out.push(row.level);
    prev = row.asi;
  }
  return out;
}

/** Apply one ASI / feat choice to ability scores. Returns { abilities, feat|null }. */
export function applyAsi(srd, abilities, choice) {
  const next = { ...abilities };
  if (choice?.kind === 'feat') {
    const feat = featByKey(srd, choice.feat);
    if (!feat) fail('Pick an SRD feat');
    for (const p of feat.prerequisites) if ((abilities[p.ability] ?? 0) < p.min) fail(`${feat.name} needs ${p.ability.toUpperCase()} ${p.min}`);
    return { abilities: next, feat };
  }
  const inc = choice?.abilities ?? {};
  const keys = Object.keys(inc).filter((k) => inc[k]);
  const total = keys.reduce((n, k) => n + inc[k], 0);
  if (!keys.every((k) => ABILITY_KEYS.includes(k) && Number.isInteger(inc[k]) && inc[k] > 0 && inc[k] <= 2) || total !== 2) {
    fail('An ability score improvement is +2 to one score or +1 to two');
  }
  for (const k of keys) {
    if (next[k] + inc[k] > 20) fail(`${k.toUpperCase()} cannot go above 20`);
    next[k] += inc[k];
  }
  return { abilities: next, feat: null };
}

// ---------------------------------------------------------------- multiclass

/** Can a character with these scores and classes take a level in `classKey`? -> null or reason. */
export function multiclassBlock(srd, abilities, currentClasses, classKey) {
  const target = classByKey(srd, classKey);
  if (!target) return 'Unknown class';
  if (currentClasses.some((c) => KEYIFY(c.name) === target.key)) return null;
  const need = (c) => {
    const all = c.multiclass.all.every((p) => (abilities[p.ability] ?? 0) >= p.min);
    const any = !c.multiclass.any.length || c.multiclass.any.some((p) => (abilities[p.ability] ?? 0) >= p.min);
    return all && any;
  };
  const describe = (c) =>
    [...c.multiclass.all.map((p) => `${p.ability.toUpperCase()} ${p.min}`), c.multiclass.any.length ? c.multiclass.any.map((p) => `${p.ability.toUpperCase()} ${p.min}`).join(' or ') : ''].filter(Boolean).join(' and ');
  if (!need(target)) return `${target.name} needs ${describe(target)}`;
  for (const c of currentClasses) {
    const info = classByKey(srd, c.name);
    if (info && !need(info)) return `Leaving ${info.name} needs ${describe(info)}`;
  }
  if (currentClasses.length >= 4) return 'At most four classes';
  return null;
}

// --------------------------------------------------------------------- HP

export const hitDieSize = (die) => Number(String(die).replace(/^d/, '')) || 8;
export const averageHp = (die) => hitDieSize(die) / 2 + 1;

// ---------------------------------------------------------------- the wizard

export const WIZARD_LIMITS = { maxLevel: 20, name: 60 };

/**
 * Build a complete sheet from wizard choices. Throws BuildError with a message
 * for the user. `rolledScores`: server-rolled 4d6-drop-lowest totals (method
 * 'roll'); `roll(expr)` rolls HP above 1st level when choices.hp === 'roll'.
 *
 * choices = {
 *   name, color?, alignment?, level (1-20),
 *   species: key, speciesChoices: { abilities: [k, k] (half-elf +1s), skills: [..], ancestry, tool, cantrip, languages: [..] },
 *   classKey, skills: [skill keys],
 *   background: 'acolyte' | 'custom', backgroundName?, backgroundSkills?: [..], languages?: [..],
 *   abilityMethod, baseScores: { str.. },
 *   asi: [{ level, kind: 'asi'|'feat', abilities?, feat? }]  (one per ASI level up to `level`),
 *   hp: 'average' | 'roll',
 *   equipment: { mode: 'gear' | 'gold', picks: [...] },
 *   spells: { cantrips: [id], known: [id] }   (known = known spells, spellbook, or prepared picks)
 * }
 */
export function buildCharacter(srd, spellList, choices, { rolledScores = null, roll = null } = {}) {
  const ch = choices && typeof choices === 'object' ? choices : {};
  const level = Number.isInteger(ch.level) ? ch.level : 1;
  if (level < 1 || level > WIZARD_LIMITS.maxLevel) fail('Level must be 1 to 20');
  const species = speciesByKey(srd, ch.species);
  if (!species) fail('Pick a species');
  const cls = classByKey(srd, ch.classKey);
  if (!cls) fail('Pick a class');
  const extra = SPECIES_EXTRA[species.key] ?? {};
  const sc = ch.speciesChoices ?? {};
  const getSpell = (id) => spellList.find((s) => s.id === id) ?? null;

  // Ability scores: base -> species bonuses -> ASIs.
  checkBaseScores(ch.abilityMethod, ch.baseScores, rolledScores);
  let abilities = Object.fromEntries(ABILITY_KEYS.map((k) => [k, ch.baseScores[k] + (species.abilityBonuses[k] ?? 0)]));
  if (species.abilityChoice) {
    const picks = Array.isArray(sc.abilities) ? sc.abilities : [];
    const allowed = species.abilityChoice.from;
    if (picks.length !== species.abilityChoice.count || new Set(picks).size !== picks.length || !picks.every((k) => allowed.includes(k))) {
      fail(`${species.name}: choose ${species.abilityChoice.count} different abilities to increase by ${species.abilityChoice.bonus}`);
    }
    for (const k of picks) abilities[k] += species.abilityChoice.bonus;
  }
  const asiAt = asiLevels(srd, cls.key).filter((l) => l <= level);
  const asiChoices = Array.isArray(ch.asi) ? ch.asi : [];
  const feats = [];
  for (const L of asiAt) {
    const c = asiChoices.find((a) => a?.level === L);
    if (!c) fail(`Choose your level ${L} ability score improvement`);
    const res = applyAsi(srd, abilities, c);
    abilities = res.abilities;
    if (res.feat) feats.push({ ...res.feat, level: L });
  }

  // Skills: class choices + background + species.
  const skills = new Set();
  const addFixed = (list) => list.forEach((k) => skills.add(k));
  const bg = ch.background === 'custom' ? CUSTOM_BACKGROUND : backgroundByKey(srd, ch.background);
  if (!bg) fail('Pick a background');
  if (bg.key === 'custom') {
    const picks = Array.isArray(ch.backgroundSkills) ? ch.backgroundSkills : [];
    if (picks.length !== 2 || new Set(picks).size !== 2 || !picks.every((k) => SKILLS.some((s) => s.key === k))) fail('Custom background: choose two skills');
    addFixed(picks);
  } else addFixed(bg.skills);
  addFixed(extra.skills ?? []);
  const classPicks = Array.isArray(ch.skills) ? ch.skills : [];
  if (classPicks.length !== cls.skillChoices.count || new Set(classPicks).size !== classPicks.length || !classPicks.every((k) => cls.skillChoices.from.includes(k))) {
    fail(`${cls.name}: choose ${cls.skillChoices.count} skills from the class list`);
  }
  for (const k of classPicks) {
    if (skills.has(k)) fail(`You already have ${SKILLS.find((s) => s.key === k)?.label} from your background or species; pick another`);
    skills.add(k);
  }
  if (extra.skillChoice) {
    const picks = Array.isArray(sc.skills) ? sc.skills : [];
    if (picks.length !== extra.skillChoice || new Set(picks).size !== picks.length || !picks.every((k) => SKILLS.some((s) => s.key === k)) || picks.some((k) => skills.has(k))) {
      fail(`${species.name}: choose ${extra.skillChoice} more skills you are not already proficient in`);
    }
    addFixed(picks);
  }

  // Species options.
  let ancestry = null;
  if (extra.ancestry) {
    ancestry = DRACONIC_ANCESTRY.find((a) => a.key === sc.ancestry);
    if (!ancestry) fail('Dragonborn: choose your draconic ancestry');
  }
  if (extra.toolChoice && !extra.toolChoice.includes(sc.tool)) fail(`${species.name}: choose a tool proficiency`);
  const langCount = species.languageChoice + (bg.languageChoice ?? 0);
  const langs = [...species.languages];
  const langPicks = [...(Array.isArray(sc.languages) ? sc.languages : []), ...(Array.isArray(ch.languages) ? ch.languages : [])].filter((l) => typeof l === 'string');
  if (langPicks.length !== langCount || !langPicks.every((l) => LANGUAGES.includes(l) && !langs.includes(l)) || new Set(langPicks).size !== langPicks.length) {
    if (langCount) fail(`Choose ${langCount} extra language${langCount > 1 ? 's' : ''}`);
  }
  langs.push(...langPicks);

  // HP: max at 1st level, then average or rolled per level; CON each level; Hill Dwarf +1/level.
  const con = abilityMod(abilities.con);
  const die = cls.hitDie;
  let hpMax = die + con;
  const hpRolls = [];
  for (let L = 2; L <= level; L++) {
    if (ch.hp === 'roll') {
      if (!roll) fail('Rolling hit points needs the server');
      const r = roll(`1d${die}`);
      hpRolls.push(r.total);
      hpMax += Math.max(1, r.total + con);
    } else hpMax += Math.max(1, averageHp(die) + con);
  }
  if (level === 1) hpMax = Math.max(1, hpMax);
  hpMax += (extra.hpPerLevel ?? 0) * level;

  // Subclass from its level (SRD 5.1: one per class).
  const subclass = cls.subclass && level >= cls.subclass.level ? cls.subclass.name : '';

  // Spells.
  const sp = spellcastingFor(srd, cls.key, level, abilities);
  const spellRows = [];
  const spellPicks = ch.spells ?? {};
  const cantripIds = Array.isArray(spellPicks.cantrips) ? spellPicks.cantrips : [];
  const knownIds = Array.isArray(spellPicks.known) ? spellPicks.known : [];
  if (sp) {
    if (cantripIds.length !== sp.cantrips || new Set(cantripIds).size !== cantripIds.length) fail(`Choose ${sp.cantrips} cantrips`);
    for (const id of cantripIds) {
      const s = getSpell(id);
      if (!s || s.level !== 0 || !s.classes.includes(cls.name)) fail(`${s?.name ?? id} is not a ${cls.name} cantrip`);
      spellRows.push(spellRow(s, { prepared: true, source: cls.name }));
    }
    const want = sp.style === 'known' ? sp.known : sp.style === 'spellbook' ? sp.spellbook : Math.min(sp.prepared, 999);
    if (knownIds.length !== want || new Set(knownIds).size !== knownIds.length) {
      fail(sp.style === 'known' ? `Choose ${want} spells known` : sp.style === 'spellbook' ? `Choose ${want} spells for your spellbook` : `Choose ${want} spells to prepare`);
    }
    for (const id of knownIds) {
      const s = getSpell(id);
      if (!s || s.level < 1 || s.level > sp.maxLevel || !s.classes.includes(cls.name)) fail(`${s?.name ?? id} is not a ${cls.name} spell you can learn yet`);
      spellRows.push(spellRow(s, { prepared: sp.style !== 'spellbook', source: cls.name }));
    }
    if (sp.style === 'spellbook') {
      // A wizard prepares from the spellbook: mark the first `prepared` ones.
      spellRows.filter((r) => r.level > 0).forEach((r, i) => (r.prepared = i < sp.prepared));
    }
  } else if (cantripIds.length || knownIds.length) fail(`${cls.name}s do not cast spells at level ${level}`);
  // Subclass always-prepared spells (Life Domain, Oath of Devotion) up to the class's spell level.
  if (subclass && cls.subclass?.spells?.length && cls.key !== 'warlock' && cls.key !== 'druid') {
    for (const entry of cls.subclass.spells) {
      if (entry.level > level) continue;
      const s = spellList.find((x) => x.name.toLowerCase() === entry.spell.toLowerCase());
      if (s && !spellRows.some((r) => r.srd === s.id)) spellRows.push(spellRow(s, { prepared: true, always: true, source: cls.subclass.name }));
    }
  }
  // Species cantrips.
  if (extra.cantripFrom) {
    const s = getSpell(sc.cantrip);
    if (!s || s.level !== 0 || !s.classes.includes(extra.cantripFrom)) fail(`${species.name}: choose a ${extra.cantripFrom.toLowerCase()} cantrip`);
    if (!spellRows.some((r) => r.srd === s.id)) spellRows.push(spellRow(s, { prepared: true, source: species.name }));
  }
  for (const id of extra.cantrips ?? []) {
    const s = getSpell(id);
    if (s && !spellRows.some((r) => r.srd === s.id)) spellRows.push(spellRow(s, { prepared: true, source: species.name }));
  }

  // Equipment.
  const eq = ch.equipment ?? {};
  let items = [];
  let gold = 0;
  if (eq.mode === 'gold') gold += cls.gold52 ?? 0;
  else items = resolveEquipment(srd, cls.equipment, Array.isArray(eq.picks) ? eq.picks : []);
  if (bg.key !== 'custom') {
    items.push(...resolveEquipment(srd, bg.equipment, Array.isArray(eq.bgPicks) ? eq.bgPicks : []));
    gold += bg.equipment.gold ?? 0;
  }
  const profs = [...cls.proficiencies, ...species.proficiencies];
  // Equip one armor (the best) and a shield when proficient-ish: the wizard suggests, the player can change.
  const armorItems = items.filter((i) => i.armor && i.armor.category !== 'Shield');
  const bestArmor = armorItems.sort((a, b) => b.armor.base - a.armor.base)[0] ?? null;
  for (const i of items) i.equipped = i === bestArmor || (i.armor?.category === 'Shield' || /^shield$/i.test(i.name)) || !!i.weapon;
  const ac = armorClass({ items: items.filter((i) => i.equipped), abilities, classes: [{ name: cls.name, level }] });
  const attacks = items.filter((i) => i.weapon).slice(0, 10).map((i) => weaponAttack(i, { abilities, proficient: weaponProficient(i, profs) }));
  if (ancestry) {
    attacks.push({ name: `Breath Weapon (${ancestry.type})`, ability: 'none', prof: false, bonus: 0, damage: breathDice(level), damageMod: false, damageType: ancestry.type, range: ancestry.shape.slice(0, 30), notes: `${ancestry.save.toUpperCase()} save DC ${8 + con + profBonus(level)}, half on a success` });
  }

  // Features & traits.
  const featureList = [];
  for (const t of species.traits) featureList.push({ name: t.name, source: species.name, level: 0, text: t.text.join('\n\n') });
  if (ancestry) featureList.push({ name: 'Draconic Ancestry', source: species.name, level: 0, text: `${ancestry.label} dragon: ${ancestry.type} damage, ${ancestry.shape} (${ancestry.save.toUpperCase()} save). Resistance to ${ancestry.type} damage.` });
  featureList.push(...featuresBetween(srd, cls.key, 0, level, { subclass: !!subclass }));
  if (bg.feature) featureList.push({ name: bg.feature.name, source: bg.name, level: 0, text: bg.feature.text.join('\n\n') });
  for (const f of feats) featureList.push({ name: f.name, source: `Feat (level ${f.level})`, level: f.level, text: f.text.join('\n\n') });

  // Proficiency text.
  const tools = [...(extra.toolChoice ? [sc.tool] : [])];
  const proficiencies = [
    `Armor & weapons: ${profs.filter((p) => !/tools|kit|supplies|instrument|set/i.test(p)).join(', ') || 'none'}`,
    `Tools: ${[...profs.filter((p) => /tools|kit|supplies|instrument|set/i.test(p)), ...tools].join(', ') || 'none'}`,
    `Languages: ${langs.join(', ')}`,
  ].join('\n');

  const slots = slotsForClasses([{ name: cls.name, level }]);
  const resources = resourcesFor(srd, { classes: [{ name: cls.name, level, subclass }], abilities, speciesKey: species.key, level });
  const data = normalizeSheet({
    v: SHEET_VERSION,
    name: String(ch.name ?? '').trim().slice(0, WIZARD_LIMITS.name) || 'New Adventurer',
    color: typeof ch.color === 'string' ? ch.color : undefined,
    alignment: typeof ch.alignment === 'string' ? ch.alignment.slice(0, 30) : '',
    cls: cls.name,
    subclass,
    level,
    species: species.name,
    background: bg.key === 'custom' ? String(ch.backgroundName ?? '').trim().slice(0, 40) || 'Custom' : bg.name,
    abilities,
    saves: Object.fromEntries(ABILITY_KEYS.map((k) => [k, cls.saves.includes(k)])),
    skills: Object.fromEntries(SKILLS.map((s) => [s.key, skills.has(s.key) ? 1 : 0])),
    jack: cls.key === 'bard' && level >= 2,
    ac,
    hp: hpMax,
    hpMax,
    speed: species.speed,
    hitDie: `d${die}`,
    attacks,
    spellAbility: sp?.ability ?? '',
    slots: Object.fromEntries(SPELL_LEVELS.map((l) => [l, { max: slots.slots[l], used: 0 }])),
    pact: { level: slots.pact.level, max: slots.pact.max, used: 0 },
    spells: spellRows,
    inventory: items.slice(0, 300).map((i) => ({ name: i.name.slice(0, 60), qty: Math.min(99999, i.qty ?? 1), weight: i.weight ?? 0, equipped: !!i.equipped })),
    currency: { gp: gold },
    resources: resources.map((r) => ({ name: r.name, key: r.key, max: r.max, used: 0, recharge: r.recharge, die: r.die })),
    featureList,
    proficiencies,
  });
  return { data, hpRolls };
}

/**
 * Sensible default choices for a class / species / level (the wizard's
 * starting point, and what the tests build every combination from):
 * standard array placed by the class's priorities, the first allowed skills,
 * equipment option (a), the first spells on the class list, +2 ASIs.
 */
export const CLASS_PRIORITY = {
  barbarian: ['str', 'con', 'dex', 'wis', 'cha', 'int'], bard: ['cha', 'dex', 'con', 'wis', 'int', 'str'],
  cleric: ['wis', 'con', 'str', 'cha', 'dex', 'int'], druid: ['wis', 'con', 'dex', 'int', 'cha', 'str'],
  fighter: ['str', 'con', 'dex', 'wis', 'cha', 'int'], monk: ['dex', 'wis', 'con', 'str', 'int', 'cha'],
  paladin: ['str', 'cha', 'con', 'wis', 'dex', 'int'], ranger: ['dex', 'wis', 'con', 'str', 'int', 'cha'],
  rogue: ['dex', 'con', 'int', 'wis', 'cha', 'str'], sorcerer: ['cha', 'con', 'dex', 'wis', 'int', 'str'],
  warlock: ['cha', 'con', 'dex', 'wis', 'int', 'str'], wizard: ['int', 'con', 'dex', 'wis', 'cha', 'str'],
};
export function suggestChoices(srd, spellList, { classKey, species: speciesKey, level = 1, name = '' } = {}) {
  const cls = classByKey(srd, classKey) ?? srd.classes[0];
  const species = speciesByKey(srd, speciesKey) ?? srd.species[0];
  const extra = SPECIES_EXTRA[species.key] ?? {};
  const order = CLASS_PRIORITY[cls.key] ?? ABILITY_KEYS;
  const baseScores = Object.fromEntries(order.map((k, i) => [k, STANDARD_ARRAY[i]]));
  const bg = srd.backgrounds[0];
  const taken = new Set([...(bg?.skills ?? []), ...(extra.skills ?? [])]);
  const skills = cls.skillChoices.from.filter((k) => !taken.has(k)).slice(0, cls.skillChoices.count);
  skills.forEach((k) => taken.add(k));
  const speciesChoices = {};
  if (species.abilityChoice) speciesChoices.abilities = species.abilityChoice.from.filter((k) => !species.abilityBonuses[k]).sort((a, b) => order.indexOf(a) - order.indexOf(b)).slice(0, species.abilityChoice.count);
  if (extra.skillChoice) speciesChoices.skills = SKILLS.map((x) => x.key).filter((k) => !taken.has(k)).slice(0, extra.skillChoice);
  if (extra.ancestry) speciesChoices.ancestry = 'red';
  if (extra.toolChoice) speciesChoices.tool = extra.toolChoice[0];
  if (extra.cantripFrom) speciesChoices.cantrip = classSpells(spellList, extra.cantripFrom, 0)[0]?.id;
  const langCount = species.languageChoice + (bg?.languageChoice ?? 0);
  speciesChoices.languages = LANGUAGES.filter((l) => !species.languages.includes(l)).slice(0, langCount);
  // ASIs: +2 to the class's top score while it stays <= 20, else the next.
  let scores = Object.fromEntries(ABILITY_KEYS.map((k) => [k, baseScores[k] + (species.abilityBonuses[k] ?? 0) + (speciesChoices.abilities?.includes(k) ? species.abilityChoice.bonus : 0)]));
  const asi = [];
  for (const L of asiLevels(srd, cls.key).filter((l) => l <= level)) {
    const k = order.find((x) => scores[x] <= 18) ?? order[0];
    if (scores[k] <= 18) {
      asi.push({ level: L, kind: 'asi', abilities: { [k]: 2 } });
      scores[k] += 2;
    } else {
      const two = order.filter((x) => scores[x] <= 19).slice(0, 2);
      asi.push({ level: L, kind: 'asi', abilities: Object.fromEntries(two.map((x) => [x, 1])) });
      for (const x of two) scores[x] += 1;
    }
  }
  const sp = spellcastingFor(srd, cls.key, level, scores);
  const spells = { cantrips: [], known: [] };
  if (sp) {
    const avoid = new Set([speciesChoices.cantrip, ...(extra.cantrips ?? [])]);
    spells.cantrips = classSpells(spellList, cls.name, 0).filter((x) => !avoid.has(x.id)).slice(0, sp.cantrips).map((x) => x.id);
    const want = sp.style === 'known' ? sp.known : sp.style === 'spellbook' ? sp.spellbook : sp.prepared;
    // Highest levels first so a high-level build gets useful spells, then fill from 1st.
    const pool = classSpells(spellList, cls.name, sp.maxLevel).filter((x) => x.level > 0);
    const byLevel = [...pool].sort((a, b) => b.level - a.level || a.name.localeCompare(b.name));
    const pickList = [];
    for (let l = sp.maxLevel; l >= 1 && pickList.length < want; l--) {
      const at = byLevel.filter((x) => x.level === l);
      for (const x of at.slice(0, Math.max(1, Math.ceil(want / sp.maxLevel)))) if (pickList.length < want) pickList.push(x.id);
    }
    for (const x of pool) if (pickList.length < want && !pickList.includes(x.id)) pickList.push(x.id);
    spells.known = pickList;
  }
  const picks = cls.equipment.choices.map((c) => ({ option: 0, items: Object.fromEntries(c.options[0].map((e, j) => [j, e.pick ? (srd.categories[e.pick]?.items ?? []).slice(0, e.count).map((x) => x.name) : e.oneOf ? e.oneOf.flat().filter((x) => x.name).slice(0, e.count).map((x) => x.name) : []])) }));
  const bgPicks = (bg?.equipment.choices ?? []).map((c) => ({ option: 0, items: Object.fromEntries(c.options[0].map((e, j) => [j, e.pick ? (srd.categories[e.pick]?.items ?? []).slice(0, e.count).map((x) => x.name) : []])) }));
  return {
    name: name || `${species.name} ${cls.name}`,
    level,
    species: species.key,
    speciesChoices,
    classKey: cls.key,
    skills,
    background: bg?.key ?? 'custom',
    backgroundSkills: bg ? [] : ['history', 'insight'],
    abilityMethod: 'standard',
    baseScores,
    asi,
    hp: 'average',
    equipment: { mode: 'gear', picks, bgPicks },
    spells,
  };
}

/** A sheet spell row from an SRD record. */
export function spellRow(s, { prepared = false, always = false, source = '' } = {}) {
  return {
    name: s.name,
    level: s.level,
    prepared,
    ritual: s.ritual,
    concentration: s.concentration,
    attack: !!s.attack,
    roll: '',
    notes: `${s.castingTime} · ${s.range} · ${s.duration}`.slice(0, 300),
    srd: s.id,
    always,
    source: String(source).slice(0, 40),
  };
}

// ------------------------------------------------------------------ level-up

/**
 * What a level in `classKey` gives this sheet (preview for the client, checks for the server).
 * Returns { classKey, className, newClassLevel, newLevel, multiclass, block, hitDie, hpAverage,
 *   features, asi, subclass (name when this level picks it), spellcasting: { before, after },
 *   newCantrips, newKnown, slots, pact, resources, pb }.
 */
export function levelUpPlan(srd, data, classKey) {
  const cls = classByKey(srd, classKey);
  if (!cls) fail('Pick a class');
  const current = classesOf(data);
  const entry = current.find((c) => KEYIFY(c.name) === cls.key);
  const multiclass = !entry;
  const newClassLevel = (entry?.level ?? 0) + 1;
  const newLevel = data.level + 1;
  if (newLevel > 20) fail('Level 20 is the highest level');
  const block = multiclass && current.length ? multiclassBlock(srd, data.abilities, current, cls.key) : null;
  const after = multiclass ? [...current, { name: cls.name, subclass: '', level: 1 }] : current.map((c) => (KEYIFY(c.name) === cls.key ? { ...c, level: c.level + 1 } : c));
  if (!current.length) after.splice(0, after.length, { name: cls.name, subclass: '', level: newClassLevel });
  const subNow = cls.subclass && cls.subclass.level === newClassLevel ? cls.subclass.name : '';
  const hasSub = !!(entry?.subclass || subNow || (cls.subclass && newClassLevel > cls.subclass.level));
  const spBefore = entry ? spellcastingFor(srd, cls.key, entry.level, data.abilities) : null;
  const spAfter = spellcastingFor(srd, cls.key, newClassLevel, data.abilities);
  const slots = slotsForClasses(after);
  const featureLevel = featuresBetween(srd, cls.key, newClassLevel - 1, newClassLevel, { subclass: hasSub });
  return {
    classKey: cls.key,
    className: cls.name,
    newClassLevel,
    newLevel,
    multiclass: multiclass && current.length > 0,
    block,
    hitDie: `d${cls.hitDie}`,
    hpAverage: Math.max(1, averageHp(cls.hitDie) + abilityMod(data.abilities.con)),
    features: featureLevel,
    asi: asiLevels(srd, cls.key).includes(newClassLevel),
    subclass: subNow,
    spellcasting: { before: spBefore, after: spAfter },
    newCantrips: Math.max(0, (spAfter?.cantrips ?? 0) - (spBefore?.cantrips ?? 0)),
    newKnown: spAfter?.style === 'known' ? Math.max(0, (spAfter.known ?? 0) - (spBefore?.known ?? 0)) : spAfter?.style === 'spellbook' ? (spBefore ? 2 : 6) : 0,
    slots: slots.slots,
    pact: slots.pact,
    classesAfter: after,
    pb: profBonus(newLevel),
    multiclassProficiencies: multiclass && current.length ? cls.multiclass.proficiencies : [],
    multiclassSkills: multiclass && current.length ? cls.multiclass.skillChoices : null,
  };
}

/**
 * The sheet ops for a level-up. choice = { classKey, hp: 'average' | 'roll',
 * asi?: { kind, abilities?, feat? }, spells?: { cantrips: [id], known: [id] }, skills?: [..] (multiclass) }.
 * Returns { ops, summary: { lines: [], hpGain, roll? }, plan }.
 */
export function levelUpOps(srd, spellList, data, choice, { roll = null } = {}) {
  const plan = levelUpPlan(srd, data, choice?.classKey);
  if (plan.block) fail(plan.block);
  const ops = [];
  const lines = [];
  const set = (path, value) => ops.push({ op: 'set', path, value });

  // Ability scores first: a CON increase changes this level's HP (and, SRD, earlier levels too).
  let abilities = { ...data.abilities };
  if (plan.asi) {
    const res = applyAsi(srd, abilities, choice.asi);
    for (const k of ABILITY_KEYS) if (res.abilities[k] !== abilities[k]) {
      set(['abilities', k], res.abilities[k]);
      lines.push(`${k.toUpperCase()} ${abilities[k]} → ${res.abilities[k]}`);
    }
    if (res.feat) {
      ops.push({ op: 'add', path: ['featureList'], item: { name: res.feat.name, source: `Feat (level ${plan.newLevel})`, level: plan.newLevel, text: res.feat.text.join('\n\n') } });
      lines.push(`Feat: ${res.feat.name}`);
    }
    abilities = res.abilities;
  }
  const conBefore = abilityMod(data.abilities.con);
  const conAfter = abilityMod(abilities.con);
  const die = hitDieSize(plan.hitDie);
  let gain;
  let rolled = null;
  if (choice?.hp === 'roll') {
    if (!roll) fail('Rolling hit points needs the server');
    rolled = roll(`1d${die}`);
    gain = Math.max(1, rolled.total + conAfter);
  } else gain = Math.max(1, averageHp(die) + conAfter);
  // A Constitution increase adds 1 HP per earlier level too.
  gain += (conAfter - conBefore) * data.level;
  const dwarf = KEYIFY(data.species) === 'hill dwarf' ? 1 : 0;
  gain += dwarf;
  const hpMax = Math.max(1, data.hpMax + gain);
  set(['hpMax'], hpMax);
  set(['hp'], Math.min(hpMax, Math.max(0, data.hp) + Math.max(0, gain)));
  lines.push(`HP +${gain}${rolled ? ` (rolled ${rolled.total} on 1${plan.hitDie})` : ' (average)'}`);

  // Level and classes.
  set(['level'], plan.newLevel);
  const after = plan.classesAfter.map((c) => (KEYIFY(c.name) === plan.classKey && plan.subclass ? { ...c, subclass: plan.subclass } : c));
  if (after.length >= 2) {
    // Rewrite the classes list (remove + add keeps ids simple; the list is tiny).
    for (const c of data.classes) ops.push({ op: 'remove', path: ['classes'], id: c.id });
    for (const c of after) ops.push({ op: 'add', path: ['classes'], item: { name: c.name, subclass: c.subclass, level: c.level } });
    // Keep the per-die spent counts explicit when becoming multiclass.
    if (data.classes.length < 2) set(['hitDiceSpent', data.hitDie], Math.min(20, data.hitDiceUsed));
    lines.push(`${plan.className} ${plan.newClassLevel}${plan.multiclass ? ' (multiclass)' : ''}`);
  } else {
    if (!data.cls) set(['cls'], plan.className);
    if (plan.subclass) set(['subclass'], plan.subclass);
    if (!data.cls) set(['hitDie'], plan.hitDie);
    lines.push(`${plan.className} ${plan.newClassLevel}`);
  }
  if (plan.subclass) lines.push(`Subclass: ${plan.subclass}`);

  // Multiclass proficiencies and skills.
  if (plan.multiclass) {
    const profs = plan.multiclassProficiencies;
    if (profs.length) set(['proficiencies'], `${data.proficiencies}${data.proficiencies ? '\n' : ''}${plan.className} (multiclass): ${profs.join(', ')}`.slice(0, 4000));
    if (plan.multiclassSkills) {
      const picks = Array.isArray(choice.skills) ? choice.skills : [];
      if (picks.length !== plan.multiclassSkills.count || !picks.every((k) => plan.multiclassSkills.from.includes(k) && !data.skills[k]) || new Set(picks).size !== picks.length) {
        fail(`${plan.className}: choose ${plan.multiclassSkills.count} new skill${plan.multiclassSkills.count > 1 ? 's' : ''}`);
      }
      for (const k of picks) set(['skills', k], 1);
    }
  }
  if (plan.classKey === 'bard' && plan.newClassLevel === 2 && !data.jack) set(['jack'], true);

  // Features.
  for (const f of plan.features) {
    ops.push({ op: 'add', path: ['featureList'], item: { name: f.name.slice(0, 80), source: f.source.slice(0, 60), level: plan.newLevel, text: f.text.slice(0, 6000) } });
  }
  if (plan.features.length) lines.push(`New: ${plan.features.map((f) => f.name).join(', ')}`);

  // Spell slots and spells.
  for (const l of SPELL_LEVELS) if (data.slots[l].max !== plan.slots[l]) set(['slots', String(l), 'max'], plan.slots[l]);
  if (data.pact.level !== plan.pact.level || data.pact.max !== plan.pact.max) {
    set(['pact', 'level'], plan.pact.level);
    set(['pact', 'max'], plan.pact.max);
    if (data.pact.used > plan.pact.max) set(['pact', 'used'], plan.pact.max);
  }
  const sp = plan.spellcasting.after;
  if (sp && !data.spellAbility) set(['spellAbility'], sp.ability);
  const picks = choice?.spells ?? {};
  const cantrips = Array.isArray(picks.cantrips) ? picks.cantrips : [];
  const known = Array.isArray(picks.known) ? picks.known : [];
  const have = new Set(data.spells.map((s) => s.srd).filter(Boolean));
  const getSpell = (id) => spellList.find((s) => s.id === id) ?? null;
  if (cantrips.length !== plan.newCantrips) fail(`Choose ${plan.newCantrips} new cantrip${plan.newCantrips === 1 ? '' : 's'}`);
  const wantKnown = plan.newKnown;
  if (known.length !== wantKnown) fail(sp?.style === 'spellbook' ? `Add ${wantKnown} spells to your spellbook` : `Choose ${wantKnown} new spell${wantKnown === 1 ? '' : 's'}`);
  const added = [];
  for (const id of [...cantrips, ...known]) {
    const s = getSpell(id);
    const isCantrip = cantrips.includes(id);
    if (!s || !s.classes.includes(plan.className) || (isCantrip ? s.level !== 0 : s.level < 1 || s.level > (sp?.maxLevel ?? 0))) fail(`${s?.name ?? id} is not a ${plan.className} ${isCantrip ? 'cantrip' : 'spell you can learn'}`);
    if (have.has(id) || added.includes(id)) fail(`You already know ${s.name}`);
    added.push(id);
    ops.push({ op: 'add', path: ['spells'], item: spellRow(s, { prepared: sp.style !== 'spellbook' || isCantrip, source: plan.className }) });
  }
  if (added.length) lines.push(`Spells: ${added.map((id) => getSpell(id).name).join(', ')}`);
  // Subclass always-prepared spells.
  const cls = classByKey(srd, plan.classKey);
  const subName = after.find((c) => KEYIFY(c.name) === plan.classKey)?.subclass;
  if (subName && cls.subclass?.spells?.length && cls.key !== 'warlock' && cls.key !== 'druid') {
    for (const e of cls.subclass.spells) {
      if (e.level !== plan.newClassLevel && !(plan.subclass && e.level <= plan.newClassLevel)) continue;
      const s = spellList.find((x) => x.name.toLowerCase() === e.spell.toLowerCase());
      if (s && !have.has(s.id) && !added.includes(s.id)) {
        added.push(s.id);
        ops.push({ op: 'add', path: ['spells'], item: spellRow(s, { prepared: true, always: true, source: cls.subclass.name }) });
      }
    }
  }

  // Resources.
  const speciesKey = srd.species.find((s) => KEYIFY(s.name) === KEYIFY(data.species))?.key ?? '';
  const wanted = resourcesFor(srd, { classes: after, abilities, speciesKey, level: plan.newLevel });
  const resOps = mergeResources(data.resources, wanted);
  ops.push(...resOps);
  // Breath weapon damage grows with level.
  const breath = data.attacks.find((a) => /^Breath Weapon/.test(a.name));
  if (breath && breath.damage !== breathDice(plan.newLevel)) set(['attacks', breath.id, 'damage'], breathDice(plan.newLevel));
  if (profBonus(plan.newLevel) !== profBonus(data.level)) lines.push(`Proficiency bonus +${profBonus(plan.newLevel)}`);

  return { ops, summary: { lines, hpGain: gain, roll: rolled }, plan };
}

// --------------------------------------------------------------------- rests

/**
 * Short rest: spend hit dice (each roll + CON, at least 0), restore short-rest
 * resources and Pact Magic. `spend` = { d8: 2, ... }; `roll(expr)` rolls one die.
 * Returns { ops, summary: { healed, dice: [{ die, total }], restored: [names] } }.
 */
export function shortRestOps(data, { spend = {}, roll = null } = {}) {
  const ops = [];
  const pools = hitDicePools(data);
  const con = abilityMod(data.abilities.con);
  const results = [];
  let healed = 0;
  let used = data.hitDiceUsed;
  const spentPer = {};
  for (const [die, countRaw] of Object.entries(spend ?? {})) {
    const count = Number(countRaw) || 0;
    if (!count) continue;
    if (!HIT_DICE.includes(die)) throw new BuildError('Unknown hit die');
    const pool = pools.find((p) => p.die === die);
    if (!pool || count < 0 || count > pool.total - pool.used) throw new BuildError(`Not enough ${die} hit dice left`);
    if (!roll) throw new BuildError('Rolling hit dice needs the server');
    for (let i = 0; i < count; i++) {
      const r = roll(`1${die}${con >= 0 ? '+' : '-'}${Math.abs(con)}`.replace(/[+-]0$/, ''));
      const gain = Math.max(0, r.total);
      results.push({ die, total: gain, text: r.text });
      healed += gain;
    }
    used += count;
    spentPer[die] = pool.used + count;
  }
  if (results.length) {
    const hp = Math.min(data.hpMax, Math.max(0, data.hp) + healed);
    ops.push({ op: 'set', path: ['hp'], value: hp });
    healed = hp - Math.max(0, data.hp);
    ops.push({ op: 'set', path: ['hitDiceUsed'], value: Math.min(data.level, used) });
    if (classesOf(data).length >= 2) for (const [die, n] of Object.entries(spentPer)) ops.push({ op: 'set', path: ['hitDiceSpent', die], value: Math.min(20, n) });
  }
  const restored = [];
  for (const r of data.resources) {
    if (r.recharge === 'short' && r.used > 0) {
      ops.push({ op: 'set', path: ['resources', r.id, 'used'], value: 0 });
      restored.push(r.name);
    }
  }
  if (data.pact.used > 0) {
    ops.push({ op: 'set', path: ['pact', 'used'], value: 0 });
    restored.push('Pact Magic slots');
  }
  return { ops, summary: { healed, dice: results, restored } };
}

/**
 * Long rest (SRD): regain all hit points, up to half your total hit dice (min 1),
 * all spell slots and every short/long-rest resource; death saves reset; one
 * level of exhaustion goes (with food and drink). Temporary HP are kept.
 */
export function longRestOps(data, { exhaustion = true } = {}) {
  const ops = [];
  const restored = [];
  const set = (path, value) => ops.push({ op: 'set', path, value });
  const healed = Math.max(0, data.hpMax - Math.max(0, data.hp));
  if (data.hp !== data.hpMax) set(['hp'], data.hpMax);
  const regain = Math.max(1, Math.floor(data.level / 2));
  const back = Math.min(regain, data.hitDiceUsed);
  if (back > 0) {
    set(['hitDiceUsed'], data.hitDiceUsed - back);
    if (classesOf(data).length >= 2) {
      // Largest dice come back first.
      let left = back;
      for (const p of hitDicePools(data)) {
        const n = Math.min(left, p.used);
        if (n) set(['hitDiceSpent', p.die], p.used - n);
        left -= n;
      }
    }
  }
  let slotsBack = 0;
  for (const l of SPELL_LEVELS) if (data.slots[l].used > 0) {
    slotsBack += data.slots[l].used;
    set(['slots', String(l), 'used'], 0);
  }
  if (slotsBack) restored.push(`${slotsBack} spell slot${slotsBack > 1 ? 's' : ''}`);
  if (data.pact.used > 0) {
    set(['pact', 'used'], 0);
    restored.push('Pact Magic slots');
  }
  for (const r of data.resources) {
    if (r.recharge !== 'none' && r.used > 0) {
      set(['resources', r.id, 'used'], 0);
      restored.push(r.name);
    }
  }
  if (data.deathSaves.success || data.deathSaves.failure) {
    set(['deathSaves', 'success'], 0);
    set(['deathSaves', 'failure'], 0);
  }
  // Eight hours outlast every SRD concentration spell a character could keep up through a rest.
  if (data.concentration) {
    set(['concentration'], '');
    restored.push(`ended concentration on ${data.concentration}`);
  }
  const exh = exhaustion && data.exhaustion > 0 ? data.exhaustion - 1 : data.exhaustion;
  if (exh !== data.exhaustion) set(['exhaustion'], exh);
  return { ops, summary: { healed, hitDice: back, restored, exhaustion: exh !== data.exhaustion ? exh : null } };
}

/** One line for chat. */
export function restSummaryText(name, kind, summary) {
  const parts = [];
  if (kind === 'short') {
    if (summary.dice.length) parts.push(`spent ${summary.dice.length} hit ${summary.dice.length === 1 ? 'die' : 'dice'} (${summary.dice.map((d) => `${d.die}: ${d.total}`).join(', ')}) and healed ${summary.healed} HP`);
  } else {
    if (summary.healed) parts.push(`healed ${summary.healed} HP`);
    if (summary.hitDice) parts.push(`regained ${summary.hitDice} hit ${summary.hitDice === 1 ? 'die' : 'dice'}`);
    if (summary.exhaustion !== null && summary.exhaustion !== undefined) parts.push(`exhaustion now ${summary.exhaustion}`);
  }
  if (summary.restored.length) parts.push(`recovered ${summary.restored.join(', ')}`);
  const what = kind === 'short' ? 'takes a short rest' : 'finishes a long rest';
  return `${name} ${what}${parts.length ? `: ${parts.join('; ')}` : '.'}`;
}

/** Resources a cast or a button press uses: next value or a BuildError. */
export function spendResource(data, id, amount = 1) {
  const r = data.resources.find((x) => x.id === id);
  if (!r) throw new BuildError('That resource is gone');
  if (r.used + amount > r.max) throw new BuildError(`No ${r.name} left`);
  return [{ op: 'set', path: ['resources', id, 'used'], value: r.used + amount }];
}

export { newId };
