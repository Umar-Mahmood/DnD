// Monster stat-block schema: constants, dice helpers, a structural checker
// (used by the tests on every bundled SRD stat block) and the sanitiser for
// GM homebrew monsters. Pure: no I/O, no room state.
//
// Monster = {
//   id, name, size, type, subtype, alignment,
//   ac, acNote, hp, hitDice ("7d10+21", may be "" for homebrew), speed,
//   abilities: { str, dex, con, int, wis, cha },
//   saves: { dex: 5, ... }, skills: { Perception: 4, ... },
//   vulnerabilities, resistances, immunities, conditionImmunities, senses, languages,
//   passivePerception, cr ("1/4"), crValue (0.25), xp,
//   traits: [{ name, text }], actions: [{ name, text, attack? }], reactions: [{ name, text }],
//   legendary: { intro, actions: [{ name, text }] } | null,
// }
// attack = { kind: 'melee'|'ranged'|'melee or ranged', spell, bonus, damage: [{ dice, type }] }

export const SIZES = ['Tiny', 'Small', 'Medium', 'Large', 'Huge', 'Gargantuan'];
/** Token footprint in grid cells (tokens module `size`). */
export const SIZE_CELLS = { Tiny: 0.5, Small: 1, Medium: 1, Large: 2, Huge: 3, Gargantuan: 4 };
export const TYPES = [
  'aberration', 'beast', 'celestial', 'construct', 'dragon', 'elemental', 'fey', 'fiend',
  'giant', 'humanoid', 'monstrosity', 'ooze', 'plant', 'undead',
];
export const ABILITIES = ['str', 'dex', 'con', 'int', 'wis', 'cha'];
export const SKILLS = [
  'Acrobatics', 'Animal Handling', 'Arcana', 'Athletics', 'Deception', 'History', 'Insight', 'Intimidation',
  'Investigation', 'Medicine', 'Nature', 'Perception', 'Performance', 'Persuasion', 'Religion',
  'Sleight of Hand', 'Stealth', 'Survival',
];
export const CR_XP = {
  '0': 10, '1/8': 25, '1/4': 50, '1/2': 100, '1': 200, '2': 450, '3': 700, '4': 1100, '5': 1800, '6': 2300,
  '7': 2900, '8': 3900, '9': 5000, '10': 5900, '11': 7200, '12': 8400, '13': 10000, '14': 11500, '15': 13000,
  '16': 15000, '17': 18000, '18': 20000, '19': 22000, '20': 25000, '21': 33000, '22': 41000, '23': 50000,
  '24': 62000, '25': 75000, '26': 90000, '27': 105000, '28': 120000, '29': 135000, '30': 155000,
};
export const CRS = Object.keys(CR_XP).sort((a, b) => crValue(a) - crValue(b));

export function crValue(cr) {
  const s = String(cr);
  if (s.includes('/')) {
    const [n, d] = s.split('/').map(Number);
    return n / d;
  }
  return Number(s);
}

export const abilityMod = (score) => Math.floor((score - 10) / 2);

/** "type" for filtering: swarms of Tiny beasts are beasts. */
export const baseType = (type) => (/^swarm of /i.test(type) ? type.replace(/^swarm of \w+ /i, '').replace(/s$/, '') : type);

// Plain NdS[+/-M] formulas: hit dice and damage.
const DICE_RE = /^(\d{1,3})d(\d{1,3})(?:([+-])(\d{1,5}))?$/;

export function parseFormula(expr) {
  const m = DICE_RE.exec(String(expr ?? '').replace(/\s+/g, ''));
  if (!m) return null;
  const count = Number(m[1]);
  const sides = Number(m[2]);
  if (count < 1 || count > 100 || sides < 2 || sides > 100) return null;
  const bonus = m[3] ? (m[3] === '-' ? -1 : 1) * Number(m[4]) : 0;
  return { count, sides, bonus };
}

/** Average of NdS+M, rounded down (the 5e convention for hit points and damage). */
export function averageOf(expr) {
  const f = parseFormula(expr);
  if (!f) return null;
  return Math.floor((f.count * (f.sides + 1)) / 2 + f.bonus);
}

/** "2d6+3" -> "2d6 + 3" (as printed in stat blocks). */
export const prettyFormula = (expr) => String(expr).replace(/\s+/g, '').replace(/([+-])/g, ' $1 ').trim();

/**
 * Pull structured attack data out of stat-block prose ("Melee Weapon Attack:
 * +4 to hit ... Hit: 5 (1d6 + 2) slashing damage plus 3 (1d6) fire damage.").
 */
export function deriveAttack(text) {
  const m = /^(Melee or Ranged|Melee|Ranged) (Weapon|Spell) Attack:\s*([+-]\d+) to hit/i.exec(String(text ?? ''));
  if (!m) return null;
  const damage = [];
  const hit = String(text).split(/Hit:/i)[1] ?? '';
  const re = /\d+ \((\d+d\d+(?:\s*[+-]\s*\d+)?)\) ([a-z]+) damage/gi;
  let d;
  while ((d = re.exec(hit)) && damage.length < 4) damage.push({ dice: d[1].replace(/\s+/g, ''), type: d[2].toLowerCase() });
  return { kind: m[1].toLowerCase(), spell: m[2].toLowerCase() === 'spell', bonus: Number(m[3]), damage };
}

const isStr = (v) => typeof v === 'string';
const isInt = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;

/**
 * Structural check of a stat block. Returns a list of problems ([] = valid).
 * `strict` (SRD data) also checks the arithmetic: hit points from hit dice,
 * printed damage averages, XP for the CR and passive Perception.
 */
export function checkMonster(mon, { strict = false } = {}) {
  const p = [];
  const at = (msg) => p.push(`${mon?.name ?? mon?.id ?? '?'}: ${msg}`);
  if (!mon || typeof mon !== 'object') return ['not an object'];
  if (!isStr(mon.id) || !/^[a-z0-9_-]{1,64}$/i.test(mon.id)) at('bad id');
  if (!isStr(mon.name) || !mon.name.trim()) at('missing name');
  if (!SIZES.includes(mon.size)) at(`bad size ${mon.size}`);
  if (!isStr(mon.type) || !TYPES.includes(baseType(mon.type))) at(`bad type ${mon.type}`);
  for (const k of ['subtype', 'alignment', 'acNote', 'speed', 'vulnerabilities', 'resistances', 'immunities', 'conditionImmunities', 'senses', 'languages']) {
    if (!isStr(mon[k])) at(`${k} must be a string`);
  }
  if (!mon.alignment) at('missing alignment');
  if (!mon.speed) at('missing speed');
  if (!isInt(mon.ac, 1, 40)) at(`bad AC ${mon.ac}`);
  if (!isInt(mon.hp, 1, 9999)) at(`bad HP ${mon.hp}`);
  if (mon.hitDice && !parseFormula(mon.hitDice)) at(`bad hit dice ${mon.hitDice}`);
  if (strict && !mon.hitDice) at('missing hit dice');
  if (!mon.abilities || ABILITIES.some((a) => !isInt(mon.abilities[a], 1, 30))) at('bad abilities');
  for (const [k, v] of Object.entries(mon.saves ?? {})) if (!ABILITIES.includes(k) || !isInt(v, -10, 30)) at(`bad save ${k}`);
  for (const [k, v] of Object.entries(mon.skills ?? {})) if (!SKILLS.includes(k) || !isInt(v, -10, 30)) at(`bad skill ${k}`);
  if (!(String(mon.cr) in CR_XP)) at(`bad CR ${mon.cr}`);
  else {
    if (mon.crValue !== crValue(mon.cr)) at('crValue does not match CR');
    if (mon.xp !== CR_XP[String(mon.cr)]) at('XP does not match CR');
  }
  if (!isInt(mon.passivePerception, 1, 50)) at('bad passive Perception');
  for (const list of ['traits', 'actions', 'reactions']) {
    if (!Array.isArray(mon[list])) at(`${list} must be a list`);
    else for (const e of mon[list]) if (!isStr(e?.name) || !e.name || !isStr(e.text) || !e.text) at(`bad ${list} entry`);
  }
  if (mon.legendary !== null && mon.legendary !== undefined) {
    const lg = mon.legendary;
    if (!isStr(lg.intro) || !Array.isArray(lg.actions) || !lg.actions.length) at('bad legendary actions');
    else for (const e of lg.actions) if (!isStr(e?.name) || !isStr(e?.text) || !e.text) at('bad legendary entry');
  }
  for (const a of mon.actions ?? []) {
    if (!a.attack) continue;
    if (!isInt(a.attack.bonus, -5, 30)) at(`${a.name}: bad attack bonus`);
    for (const d of a.attack.damage ?? []) if (!parseFormula(d.dice) || !isStr(d.type)) at(`${a.name}: bad damage ${d.dice}`);
  }

  if (strict && !p.length) {
    // Hit points are the hit-dice average, and the hit-dice bonus is (count x CON modifier).
    const f = parseFormula(mon.hitDice);
    if (averageOf(mon.hitDice) !== mon.hp) at(`HP ${mon.hp} is not the average of ${mon.hitDice}`);
    if (f.bonus !== f.count * abilityMod(mon.abilities.con)) at(`hit dice bonus does not match CON for ${mon.hitDice}`);
    const pp = 10 + (mon.skills.Perception ?? abilityMod(mon.abilities.wis));
    if (mon.passivePerception !== pp) at(`passive Perception should be ${pp}`);
    if (!mon.senses.includes(`passive Perception ${mon.passivePerception}`)) at('senses must state passive Perception');
    // Every printed "N (XdY + Z)" must use the floored average.
    const all = [...mon.traits, ...mon.actions, ...mon.reactions, ...(mon.legendary?.actions ?? [])];
    for (const e of all) {
      for (const m of e.text.matchAll(/(\d+) \((\d+d\d+(?: [+-] \d+)?)\)/g)) {
        const avg = Math.max(1, averageOf(m[2]));
        if (avg !== Number(m[1])) at(`${e.name}: ${m[0]} should average ${avg}`);
      }
      if (e.attack) {
        const derived = deriveAttack(e.text);
        if (!derived || derived.bonus !== e.attack.bonus) at(`${e.name}: attack text and data disagree`);
      }
    }
  }
  return p;
}

/**
 * Stat-block schema version. 2 = the F-043 audited SRD data (same fields as 1;
 * every SRD block checked against the SRD 5.1 text by scripts/srd-audit.js).
 */
export const MONSTER_SCHEMA_VERSION = 2;

/**
 * Bring a stored monster (homebrew rows saved by an older version) up to the
 * current schema: fills fields that older records may lack. Pure; returns a copy.
 */
export function migrateMonster(m) {
  if (!m || typeof m !== 'object') return m;
  const out = { ...m };
  for (const k of ['subtype', 'acNote', 'vulnerabilities', 'resistances', 'immunities', 'conditionImmunities', 'senses', 'hitDice']) if (typeof out[k] !== 'string') out[k] = '';
  for (const k of ['traits', 'actions', 'reactions']) if (!Array.isArray(out[k])) out[k] = [];
  for (const k of ['saves', 'skills']) if (!out[k] || typeof out[k] !== 'object') out[k] = {};
  if (out.legendary === undefined) out.legendary = null;
  if (out.crValue === undefined && String(out.cr) in CR_XP) out.crValue = crValue(out.cr);
  if (out.xp === undefined && String(out.cr) in CR_XP) out.xp = CR_XP[String(out.cr)];
  if (typeof out.languages !== 'string' || !out.languages) out.languages = '—';
  return out;
}

// ------------------------------------------------------------------ homebrew
export const HOMEBREW_LIMITS = Object.freeze({ entries: 20, entryText: 2000, legendary: 10 });

/**
 * Sanitise a homebrew monster from a client. Throws UserError on invalid
 * input; returns a normalised Monster (without id).
 */
export function cleanHomebrew(input, { validate, UserError }) {
  const data = validate.asObject(input);
  const str = (v, field, max = 200) => validate.cleanString(v, { max, allowEmpty: true, field });
  const name = validate.cleanString(data.name, { max: 60, field: 'name' });
  const size = SIZES.includes(data.size) ? data.size : 'Medium';
  const type = TYPES.includes(data.type) ? data.type : null;
  if (!type) throw new UserError('Pick a creature type');
  const cr = String(data.cr ?? '');
  if (!(cr in CR_XP)) throw new UserError('Pick a challenge rating');

  const abilities = {};
  const rawAb = validate.asObject(data.abilities);
  for (const a of ABILITIES) abilities[a] = validate.clampInt(rawAb[a] ?? 10, 1, 30, { field: a.toUpperCase() });

  const bonuses = (raw, keys, label) => {
    const out = {};
    const obj = validate.asObject(raw);
    for (const k of keys) {
      if (obj[k] === undefined || obj[k] === null || obj[k] === '') continue;
      out[k] = validate.clampInt(obj[k], -10, 30, { field: `${label} ${k}` });
    }
    return out;
  };
  const saves = bonuses(data.saves, ABILITIES, 'save');
  const skills = bonuses(data.skills, SKILLS, 'skill');

  let hitDice = str(data.hitDice, 'hit dice', 20).replace(/\s+/g, '');
  if (hitDice && !parseFormula(hitDice)) throw new UserError('Hit dice must look like 7d10+21');
  let hp = data.hp === undefined || data.hp === null || data.hp === '' ? null : validate.clampInt(data.hp, 1, 9999, { field: 'hit points' });
  if (hp === null) {
    if (!hitDice) throw new UserError('Give hit points or hit dice');
    hp = Math.max(1, averageOf(hitDice));
  }

  const entryList = (raw, label, max = HOMEBREW_LIMITS.entries) => {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw)) throw new UserError(`Invalid ${label}`);
    if (raw.length > max) throw new UserError(`Too many ${label} (max ${max})`);
    const out = [];
    for (const e of raw) {
      const o = validate.asObject(e);
      const n = str(o.name, `${label} name`, 80);
      const text = validate.cleanString(o.text, { max: HOMEBREW_LIMITS.entryText, allowEmpty: true, multiline: true, field: `${label} text` });
      if (!n && !text) continue; // blank rows from the editor
      if (!n) throw new UserError(`Every ${label.replace(/s$/, '')} needs a name`);
      const entry = { name: n, text: text || '—' };
      const attack = deriveAttack(entry.text);
      if (attack) entry.attack = attack;
      out.push(entry);
    }
    return out;
  };

  let legendary = null;
  if (data.legendary && typeof data.legendary === 'object') {
    const lg = validate.asObject(data.legendary);
    const actions = entryList(lg.actions, 'legendary actions', HOMEBREW_LIMITS.legendary);
    if (actions.length) {
      legendary = {
        intro: validate.cleanString(lg.intro, { max: 600, allowEmpty: true, multiline: true, field: 'legendary intro' }) ||
          `The ${name.toLowerCase()} can take 3 legendary actions, choosing from the options below. Only one legendary action option can be used at a time and only at the end of another creature's turn. The ${name.toLowerCase()} regains spent legendary actions at the start of its turn.`,
        actions: actions.map(({ name: n, text }) => ({ name: n, text })),
      };
    }
  }

  const passivePerception = 10 + (skills.Perception ?? abilityMod(abilities.wis));
  const extraSenses = str(data.senses, 'senses').replace(/,?\s*passive Perception \d+/i, '').replace(/^,\s*|,\s*$/g, '');

  return {
    name,
    size,
    type,
    subtype: str(data.subtype, 'subtype', 60),
    alignment: str(data.alignment, 'alignment', 60) || 'unaligned',
    ac: validate.clampInt(data.ac ?? 10, 1, 40, { field: 'armor class' }),
    acNote: str(data.acNote, 'armor note', 80).replace(/^\(|\)$/g, ''),
    hp,
    hitDice,
    speed: str(data.speed, 'speed', 120) || '30 ft.',
    abilities,
    saves,
    skills,
    vulnerabilities: str(data.vulnerabilities, 'vulnerabilities'),
    resistances: str(data.resistances, 'resistances'),
    immunities: str(data.immunities, 'immunities'),
    conditionImmunities: str(data.conditionImmunities, 'condition immunities'),
    senses: [extraSenses, `passive Perception ${passivePerception}`].filter(Boolean).join(', '),
    passivePerception,
    languages: str(data.languages, 'languages') || '—',
    cr,
    crValue: crValue(cr),
    xp: CR_XP[cr],
    traits: entryList(data.traits, 'traits').map(({ name: n, text }) => ({ name: n, text })),
    actions: entryList(data.actions, 'actions'),
    reactions: entryList(data.reactions, 'reactions').map(({ name: n, text }) => ({ name: n, text })),
    legendary,
  };
}

/** Compact entry for lists/search results. */
export const summary = (m) => ({
  id: m.id, name: m.name, size: m.size, type: m.type, subtype: m.subtype, cr: m.cr, crValue: m.crValue,
  xp: m.xp, ac: m.ac, hp: m.hp, homebrew: !!m.homebrew,
});
