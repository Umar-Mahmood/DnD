// SRD 5.1 spell rules (Sheets v3), pure: no DOM, no Node APIs. Shared by the
// server (spells module, build/audit script, tests) and the client. Not in
// index.json; imported by spells.js / sheets-view.js. Record format, from the build/audit script
// (scripts/spells-srd-build.js), the spells module and the tests.
//
// A record:
//   { id, name, level 0-9, school, ritual, concentration,
//     castingTime, range, components: { v, s, m, material }, duration,
//     classes: ['Bard', ...]  (SRD 5.1 class spell lists),
//     desc: [paragraph...], higher: [paragraph...],
//     attack: 'ranged' | 'melee' | null,
//     save: { ability: 'dex', onSuccess: 'half' | 'none' } | null,
//     damage: [{ type, scaling: 'slot' | 'character' | 'none', dice: { [level]: '8d6' }, mod: bool }],
//     heal: { scaling: 'slot', dice: { [level]: '1d8' }, mod: bool } | null,
//     area: { type: 'sphere' | 'cone' | 'cube' | 'cylinder' | 'line', size: feet } | null }
// `dice` maps a slot level (or, for cantrips, the character level the step
// starts at) to a dice expression without modifiers; `mod: true` adds the
// spellcasting ability modifier. Paragraphs are plain text; a table row is a
// paragraph starting with "|" (markdown pipe table).

export const SPELL_SCHEMA_VERSION = 1;
export const SCHOOLS = ['Abjuration', 'Conjuration', 'Divination', 'Enchantment', 'Evocation', 'Illusion', 'Necromancy', 'Transmutation'];
export const SPELL_CLASSES = ['Bard', 'Cleric', 'Druid', 'Paladin', 'Ranger', 'Sorcerer', 'Warlock', 'Wizard'];
export const SAVE_ABILITIES = ['str', 'dex', 'con', 'int', 'wis', 'cha'];
export const AREA_TYPES = ['sphere', 'cone', 'cube', 'cylinder', 'line'];
export const DAMAGE_TYPES = ['acid', 'bludgeoning', 'cold', 'fire', 'force', 'lightning', 'necrotic', 'piercing', 'poison', 'psychic', 'radiant', 'slashing', 'thunder'];
// Dice with an optional flat bonus, or a flat amount alone (Heal: 70 hit points).
export const DICE_RE = /^(\d{1,2}d(4|6|8|10|12|20)(\+\d{1,2}d(4|6|8|10|12|20))*(\+\d{1,3})?|\d{1,4})$/;
const ID_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** Problems with one record (empty list = valid). */
export function checkSpell(s) {
  const p = [];
  const isStr = (v, max, field, empty = false) => {
    if (typeof v !== 'string' || (!empty && !v.trim()) || v.length > max) p.push(`${field} must be text up to ${max} chars`);
  };
  if (!s || typeof s !== 'object') return ['not an object'];
  if (typeof s.id !== 'string' || !ID_RE.test(s.id) || s.id.length > 60) p.push('id must be a slug');
  isStr(s.name, 60, 'name');
  if (!Number.isInteger(s.level) || s.level < 0 || s.level > 9) p.push('level must be 0-9');
  if (!SCHOOLS.includes(s.school)) p.push(`unknown school ${s.school}`);
  for (const f of ['ritual', 'concentration']) if (typeof s[f] !== 'boolean') p.push(`${f} must be boolean`);
  isStr(s.castingTime, 120, 'castingTime');
  isStr(s.range, 60, 'range');
  isStr(s.duration, 60, 'duration');
  if (s.concentration !== /^Concentration/.test(s.duration ?? '')) p.push('concentration must match the duration');
  const c = s.components;
  if (!c || typeof c !== 'object' || !['v', 's', 'm'].every((k) => typeof c[k] === 'boolean')) p.push('components must be { v, s, m }');
  else {
    if (!c.v && !c.s && !c.m) p.push('a spell needs a component');
    if (c.m) isStr(c.material, 500, 'material');
    else if (c.material) p.push('material text without M');
  }
  if (!Array.isArray(s.classes) || !s.classes.length || !s.classes.every((x) => SPELL_CLASSES.includes(x)) || new Set(s.classes).size !== s.classes.length) p.push('classes must be SRD spellcasting classes');
  for (const f of ['desc', 'higher']) {
    if (!Array.isArray(s[f]) || !s[f].every((x) => typeof x === 'string' && x.trim() && x.length <= 4000)) p.push(`${f} must be paragraphs`);
  }
  if (Array.isArray(s.desc) && !s.desc.length) p.push('desc is empty');
  if (s.level === 0 && s.higher?.length) p.push('cantrips have no higher-level text');
  if (s.attack !== null && s.attack !== 'ranged' && s.attack !== 'melee') p.push('attack must be ranged, melee or null');
  if (s.save !== null) {
    if (!s.save || !SAVE_ABILITIES.includes(s.save.ability) || !['half', 'none'].includes(s.save.onSuccess)) p.push('save must be { ability, onSuccess }');
  }
  const checkDice = (dice, field, scaling) => {
    if (!dice || typeof dice !== 'object' || !Object.keys(dice).length) return void p.push(`${field}.dice is empty`);
    for (const [lvl, expr] of Object.entries(dice)) {
      const n = Number(lvl);
      const ok = scaling === 'character' ? [1, 5, 11, 17].includes(n) : Number.isInteger(n) && n >= Math.max(1, s.level) && n <= 9;
      if (!ok) p.push(`${field}: bad level ${lvl}`);
      if (typeof expr !== 'string' || !DICE_RE.test(expr)) p.push(`${field}: bad dice ${expr}`);
    }
  };
  if (!Array.isArray(s.damage)) p.push('damage must be a list');
  else {
    for (const [i, d] of s.damage.entries()) {
      if (!DAMAGE_TYPES.includes(d?.type)) p.push(`damage[${i}].type unknown`);
      if (!['slot', 'character', 'none'].includes(d?.scaling)) p.push(`damage[${i}].scaling invalid`);
      if (typeof d?.mod !== 'boolean') p.push(`damage[${i}].mod must be boolean`);
      if ((d?.scaling === 'character') !== (s.level === 0)) p.push(`damage[${i}]: only cantrips scale by character level`);
      checkDice(d?.dice, `damage[${i}]`, d?.scaling);
    }
  }
  if (s.heal !== null) {
    if (!s.heal || s.heal.scaling !== 'slot' || typeof s.heal.mod !== 'boolean') p.push('heal must be { scaling: slot, dice, mod }');
    else checkDice(s.heal.dice, 'heal', 'slot');
  }
  if (s.area !== null) {
    if (!s.area || !AREA_TYPES.includes(s.area.type) || !Number.isInteger(s.area.size) || s.area.size < 1 || s.area.size > 10000) p.push('area must be { type, size }');
  }
  return p;
}

/** The dice for a damage / heal entry when cast with `slot` (spell level) or by a character of `charLevel`. */
export function diceAt(entry, { slot, charLevel = 1 } = {}) {
  if (!entry?.dice) return '';
  const steps = Object.keys(entry.dice).map(Number).sort((a, b) => a - b);
  if (!steps.length) return '';
  const want = entry.scaling === 'character' ? charLevel : slot;
  let pick = steps[0];
  for (const s of steps) if (s <= want) pick = s;
  return entry.dice[String(pick)];
}

// ------------------------------------------------------------------ casting

const ORD = ['', '1st', '2nd', '3rd', '4th', '5th', '6th', '7th', '8th', '9th'];
export const ordinal = (n) => ORD[n] ?? `${n}th`;
export const levelLabel = (n) => (n === 0 ? 'Cantrip' : `${ordinal(n)} level`);

const withMod = (expr, mod) => (!expr ? '' : mod ? `${expr}${mod > 0 ? '+' : '-'}${Math.abs(mod)}` : expr);

/**
 * Slot choices for casting a spell of `level` from a sheet:
 * [{ key: 'pact' | '1'..'9', level, left, label }] (only those with a slot left).
 */
export function slotChoices(data, level) {
  if (level === 0) return [];
  const out = [];
  if (data.pact?.max > 0 && data.pact.level >= level) {
    out.push({ key: 'pact', level: data.pact.level, left: data.pact.max - data.pact.used, label: `Pact slot (${ordinal(data.pact.level)})` });
  }
  for (let l = level; l <= 9; l++) {
    const s = data.slots?.[l];
    if (s && s.max > 0) out.push({ key: String(l), level: l, left: s.max - s.used, label: `${ordinal(l)} level` });
  }
  return out;
}

/**
 * Plan casting `spell` (an SRD record, or null for a custom sheet row) from a
 * sheet. `row` is the sheet's spell entry (may carry a custom `roll`).
 * opts = { slot: 'pact' | '1'..'9' | null, ritual: bool, spellMod, spellAttack, spellDC, charLevel }.
 * Returns { level, castLevel, ops (slot spend + concentration), slotLabel,
 *   attack: { toHit, damage, damageType } | null,
 *   save: { ability, dc, damage, damageType, half } | null,
 *   heal: expr | '', damage: expr | '', damageType, concentration: name | null }.
 * Throws Error(message) for a cast that is not allowed.
 */
export function planCast(data, spell, row, opts = {}) {
  const level = spell ? spell.level : (row?.level ?? 0);
  const name = spell?.name ?? row?.name ?? 'Spell';
  const ops = [];
  let castLevel = level;
  let slotLabel = level === 0 ? 'Cantrip' : '';
  if (level > 0) {
    if (opts.ritual) {
      if (!(spell?.ritual ?? row?.ritual)) throw new Error(`${name} is not a ritual`);
      slotLabel = 'Ritual (no slot, +10 minutes)';
    } else {
      const key = opts.slot === undefined || opts.slot === null ? null : String(opts.slot);
      const choices = slotChoices(data, level);
      const pick = key ? choices.find((c) => c.key === key) : choices.find((c) => c.left > 0 && c.level === level) ?? choices.find((c) => c.left > 0);
      if (!pick) throw new Error(key ? `You cannot cast ${name} with that slot` : `No spell slots of ${ordinal(level)} level or higher left`);
      if (pick.left <= 0) throw new Error(`No ${pick.label.toLowerCase()} slots left`);
      castLevel = pick.level;
      if (pick.key === 'pact') ops.push({ op: 'set', path: ['pact', 'used'], value: data.pact.used + 1 });
      else ops.push({ op: 'set', path: ['slots', pick.key, 'used'], value: data.slots[pick.key].used + 1 });
      slotLabel = pick.key === 'pact' ? `Pact slot (${ordinal(castLevel)})` : `${ordinal(castLevel)}-level slot`;
    }
  }
  const mod = opts.spellMod ?? 0;
  const charLevel = opts.charLevel ?? data.level ?? 1;
  let damage = '';
  let damageType = '';
  if (spell?.damage?.length) {
    const parts = spell.damage.map((d) => withMod(diceAt(d, { slot: castLevel, charLevel }), d.mod ? mod : 0)).filter(Boolean);
    damage = parts.join('+').replace(/\+-/g, '-');
    damageType = [...new Set(spell.damage.map((d) => d.type))].join(' + ');
  } else if (!spell && row?.roll && !row.notes?.match(/heal/i)) damage = row.roll;
  const heal = spell?.heal ? withMod(diceAt(spell.heal, { slot: castLevel, charLevel }), spell.heal.mod ? mod : 0) : '';
  const isAttack = spell ? !!spell.attack : !!row?.attack;
  const attack = isAttack ? { toHit: opts.spellAttack ?? 0, damage, damageType } : null;
  const save = spell?.save ? { ability: spell.save.ability, dc: opts.spellDC ?? 10, damage, damageType, half: spell.save.onSuccess === 'half' } : null;
  const concentration = (spell?.concentration ?? row?.concentration) ? name : null;
  if (concentration) ops.push({ op: 'set', path: ['concentration'], value: name.slice(0, 60) });
  return { level, castLevel, ops, slotLabel, attack, save, heal, damage, damageType, concentration, ritual: !!opts.ritual };
}
