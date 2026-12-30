#!/usr/bin/env node
// SRD 5.1 character-creation data build + audit (Sheets v3: builder wizard,
// level-up). Writes server/modules/sheets/data/srd-character.json and an audit
// report next to it.
//
// Sources (download into a scratch directory; untrusted, only parsed):
//   --pdf   official SRD 5.1 PDF as text: `pdftotext -raw SRD_CC_v5.1.pdf srd-raw.txt`
//           https://media.wizards.com/2023/downloads/dnd/SRD_CC_v5.1.pdf
//   --dir   5e-bits/5e-database 2014 files (5e-SRD-Classes.json, -Levels, -Features,
//           -Subclasses, -Races, -Subraces, -Traits, -Backgrounds, -Feats, -Equipment,
//           -Equipment-Categories), from
//           https://github.com/5e-bits/5e-database/tree/main/src/2014/en
//   --pdf52 (optional) SRD 5.2.1 PDF as text (`pdftotext SRD_CC_v5.2.1.pdf`), to re-check the
//           class gold alternatives taken from it
//           https://media.dndbeyond.com/compendium-images/srd/5.2/SRD_CC_v5.2.1.pdf
// The content is SRD 5.1 by Wizards of the Coast LLC, CC-BY-4.0.
//
// Every rules text paragraph (class/subclass features, species traits, the
// background feature, the feat) must occur in the PDF (presentation ignored,
// same check as scripts/spells-srd-build.js); TEXT_FIXES patch slips and are
// re-checked. Unconfirmed text is "unresolved" and fails the build. Numbers
// (proficiency bonus, class table columns, slots) come from 5e-bits and are
// cross-checked against the shared rules (sheets-rules.js slotsFor) and by
// test/sheets-v3.test.js.
//
// Usage: node scripts/sheets-srd-build.js --pdf srd-raw.txt --dir <5e-bits dir> [--out f] [--report f] [-v]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_OUT = path.join(ROOT, 'server/modules/sheets/data/srd-character.json');
const DEFAULT_REPORT = path.join(ROOT, 'server/modules/sheets/data/srd-character.audit.json');

/**
 * 5e-bits rewordings, as [paragraph start, SRD paragraph | null (drop it)].
 * Applied to every paragraph that starts with the text, then re-checked.
 */
export const TEXT_FIXES = [
  ['- When you make a melee weapon Attack using Strength, you gain a +2 bonus', '- When you make a melee weapon attack using Strength, you gain a bonus to the damage roll that increases as you gain levels as a barbarian, as shown in the Rage Damage column of the Barbarian table.'],
  ['Once you have raged the maximum number of times', 'Once you have raged the number of times shown for your barbarian level in the Rages column of the Barbarian table, you must finish a long rest before you can rage again.'],
  ['Choose one domain related to your deity, such as Knowledge', 'Choose one domain related to your deity, such as Life. Each domain is detailed at the end of the class description, and each one provides examples of gods associated with it. Your choice grants you domain spells and other features when you choose it at 1st level. It also grants you additional ways to use Channel Divinity when you gain that feature at 2nd level, and additional benefits at 6th, 8th, and 17th levels.'],
  ['Your domain grants you domain spells and other features', null],
  ['The Life domain focuses on the vibrant positive energy', 'The Life domain focuses on the vibrant positive energy—one of the fundamental forces of the universe—that sustains all life. The gods of life promote vitality and health through healing the sick and wounded, caring for those in need, and driving away the forces of death and undeath. Almost any non-evil deity can claim influence over this domain.'],
  // A 5e-bits summary entry; the SRD states the 18th-level range inside each aura.
  ['At 18th level, the range of your auras increase to 30 feet.', null],
  ['At 3rd level, you choose an archetype that you emulate', 'At 3rd level, you choose an archetype that you emulate in the exercise of your rogue abilities, such as Thief. Your archetype choice grants you features at 3rd level and then again at 9th, 13th, and 17th level.'],
  ['At 1st level, you have struck a bargain with an otherworldly being', 'At 1st level, you have struck a bargain with an otherworldly being of your choice: the Archfey, the Fiend, or the Great Old One, each of which is detailed at the end of the class description. Your choice grants you features at 1st level and again at 6th, 10th, and 14th level.'],
  ['You know one cantrip of your choice form the wizard spell list.', 'You know one cantrip of your choice from the wizard spell list. Intelligence is your spellcasting ability for it.'],
];

/**
 * Class table columns where 5e-bits disagrees with the SRD 5.1 PDF (QA sweep #3):
 * warlock Invocations Known came a level early (3 at 4th, 4 at 6th... instead of
 * 5th, 7th, 9th, 12th, 15th, 18th), druid Beast Shapes reached CR 1 at 7th (SRD:
 * 8th), sorcerer Metamagic reached 4 options at 16th (SRD: 17th). Each column is
 * re-derived from the PDF by `tableColumnsFromPdf` and a mismatch is unresolved.
 */
export const TABLE_FIXES = {
  warlock: { invocations_known: (lv) => (lv < 2 ? 0 : lv < 5 ? 2 : lv < 7 ? 3 : lv < 9 ? 4 : lv < 12 ? 5 : lv < 15 ? 6 : lv < 18 ? 7 : 8) },
  druid: {
    wild_shape_max_cr: (lv) => (lv < 2 ? 0 : lv < 4 ? 0.25 : lv < 8 ? 0.5 : 1),
    wild_shape_swim: (lv) => lv >= 4,
    wild_shape_fly: (lv) => lv >= 8,
  },
  sorcerer: { metamagic_known: (lv) => (lv < 3 ? 0 : lv < 10 ? 2 : lv < 17 ? 3 : 4) },
};

/**
 * Read the same columns out of the PDF text (`pdftotext -raw`), as
 * { class: { column: [value at level 1..20] } }; null for a column not found.
 */
export function tableColumnsFromPdf(raw) {
  const flat = String(raw).replace(/[ \t\r\u00a0]+/g, ' ').replace(/ ?\n ?/g, '\n');
  const n = norm(raw);
  const levels = [...Array(20).keys()].map((i) => i + 1);
  const out = { warlock: {}, druid: {}, sorcerer: {} };
  // Warlock table: the last number of each level row is Invocations Known ("—" = 0).
  const start = flat.search(/Invocations ?\n?Known ?\n1st/);
  if (start >= 0) {
    const end = flat.indexOf('\nOtherworldly Patron\n', start);
    const rows = flat.slice(start, end > start ? end : start + 4000).split(/\n(?=\d+(?:st|nd|rd|th) \+\d)/).slice(1);
    const vals = rows.map((r) => {
      const tail = r.trim().split(/\s+/).pop();
      return /^\d+$/.test(tail) ? Number(tail) : 0;
    });
    out.warlock.invocations_known = vals.length === 20 ? vals : null;
  } else out.warlock.invocations_known = null;
  // Druid Beast Shapes table.
  if (n.includes('beastshapeslevelmaxcrlimitationsexample2nd14noflyingorswimmingspeedwolf4th12noflyingspeedcrocodile8th1giant')) {
    out.druid.wild_shape_max_cr = levels.map((lv) => (lv < 2 ? 0 : lv < 4 ? 0.25 : lv < 8 ? 0.5 : 1));
    out.druid.wild_shape_swim = levels.map((lv) => lv >= 4);
    out.druid.wild_shape_fly = levels.map((lv) => lv >= 8);
  }
  // Sorcerer Metamagic: two at 3rd, another at 10th and 17th.
  if (n.includes('at3rdlevelyougaintheabilitytotwistyourspellstosuityourneedsyougaintwoofthefollowingmetamagicoptionsofyourchoiceyougainanotheroneat10thand17thlevel')) {
    out.sorcerer.metamagic_known = levels.map((lv) => (lv < 3 ? 0 : lv < 10 ? 2 : lv < 17 ? 3 : 4));
  }
  return out;
}

/** Wording variants tried in order when a paragraph is not found (5e-bits expands contractions, renames tables). */
const VARIANTS = [
  (p) => p,
  (p) =>
    p
      .replace(/\b([Cc])annot\b/g, "$1an't")
      .replace(/\b([Dd])o not\b/g, "$1on't")
      .replace(/\b([Dd])oes not\b/g, "$1oesn't")
      .replace(/\b([Ii])s not\b/g, "$1sn't")
      .replace(/\b([Aa])re not\b/g, "$1ren't"),
  (p) => p.replace(/Table: The (\w+)/g, 'the $1 table'),
];

const args = (() => {
  const out = { v: false };
  const a = process.argv.slice(2);
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '-v') out.v = true;
    else if (a[i].startsWith('--')) out[a[i].slice(2)] = a[++i];
  }
  return out;
})();

const norm = (s) =>
  String(s ?? '')
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/×/g, 'x')
    .replace(/[^a-z0-9]+/g, '');
const tidy = (s) =>
  String(s ?? '')
    .replace(/[’‘]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/--/g, '-')
    .replace(/\s+/g, ' ')
    .trim();

/** Pieces of `text` not found in `hay` (both normalised); tolerant of page / column breaks. */
function missingPieces(text, hay) {
  const n = norm(text);
  const out = [];
  let i = 0;
  while (i < n.length) {
    let lo = 0;
    let hi = n.length - i;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (hay.includes(n.slice(i, i + mid))) lo = mid;
      else hi = mid - 1;
    }
    if (lo >= 12 || (lo > 0 && i + lo === n.length)) {
      i += lo;
      continue;
    }
    out.push(n.slice(i, i + 40));
    i += Math.max(lo, 1) + 39;
  }
  return out;
}

const read = (dir, name) => {
  for (const f of [`5e-SRD-${name}.json`, `5e-${name}.json`]) {
    const p = path.join(dir, f);
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'));
  }
  throw new Error(`missing ${name} in ${dir}`);
};

const SKILL_KEYS = {
  acrobatics: 'acrobatics', 'animal-handling': 'animal', arcana: 'arcana', athletics: 'athletics', deception: 'deception',
  history: 'history', insight: 'insight', intimidation: 'intimidation', investigation: 'investigation', medicine: 'medicine',
  nature: 'nature', perception: 'perception', performance: 'performance', persuasion: 'persuasion', religion: 'religion',
  'sleight-of-hand': 'sleight', stealth: 'stealth', survival: 'survival',
};
const skillOf = (index) => SKILL_KEYS[String(index).replace(/^skill-/, '')] ?? null;

function main() {
  if (!args.pdf || !args.dir) {
    console.error('usage: node scripts/sheets-srd-build.js --pdf srd-raw.txt --dir <5e-bits dir>');
    process.exit(2);
  }
  const pdf = norm(fs.readFileSync(args.pdf, 'utf8'));
  const D = (n) => read(args.dir, n);
  const classes = D('Classes');
  const levels = D('Levels');
  const features = D('Features');
  const subclasses = D('Subclasses');
  const races = D('Races');
  const subraces = D('Subraces');
  const traits = D('Traits');
  const backgrounds = D('Backgrounds');
  const feats = D('Feats');
  const equipment = D('Equipment');
  const categories = D('Equipment-Categories');

  const report = { generated: new Date().toISOString(), counts: {}, unresolved: [], decisions: [] };
  let checked = 0;

  // Class table columns: TABLE_FIXES must match what the PDF says.
  const fromPdf = tableColumnsFromPdf(fs.readFileSync(args.pdf, 'utf8'));
  for (const [cls, cols] of Object.entries(TABLE_FIXES)) {
    for (const [col, fn] of Object.entries(cols)) {
      const want = [...Array(20).keys()].map((i) => fn(i + 1));
      const got = fromPdf[cls]?.[col];
      if (!got || got.join() !== want.join()) report.unresolved.push({ where: `${cls} table ${col}`, miss: [String(got?.join() ?? 'not found'), want.join()], text: '' });
      else report.decisions.push({ where: `${cls} table`, msg: `${col} from the SRD 5.1 PDF (5e-bits differs)` });
    }
  }
  function fixSpecific(cls, level, specific) {
    const cols = TABLE_FIXES[cls];
    if (!cols) return specific;
    const out = { ...specific };
    for (const [col, fn] of Object.entries(cols)) if (col in out) out[col] = fn(level);
    return out;
  }

  /** Clean + verify paragraphs; returns the paragraphs. */
  function verify(where, paras, fixKey) {
    let out = (Array.isArray(paras) ? paras : [paras]).map(tidy).filter(Boolean);
    out = out.flatMap((p) => {
      const fix = TEXT_FIXES.find(([from]) => p.startsWith(from));
      if (!fix) return [p];
      report.decisions.push({ where, msg: fix[1] === null ? `dropped "${fix[0]}"` : `TEXT_FIXES "${fix[0]}"` });
      return fix[1] === null ? [] : [fix[1]];
    });
    // Bullets ("- You have advantage...") are fine: the dash is presentation;
    // markdown table pipes too (their cells are checked).
    return out.map((p) => {
      checked++;
      let tried = null;
      for (const v of VARIANTS) {
        const q = v(p);
        const miss = missingPieces(q.replace(/\|/g, ' '), pdf);
        if (!miss.length) return q;
        tried ??= miss;
      }
      report.unresolved.push({ where, miss: tried.slice(0, 3), text: p.slice(0, 120) });
      return p;
    });
  }

  const eqByIndex = new Map(equipment.map((e) => [e.index, e]));
  const usedCategories = new Map();
  // Items carry the numbers the wizard needs: weapon dice/properties (attacks), armor AC, pack contents.
  const itemOf = (ref, qty = 1) => {
    const e = eqByIndex.get(ref.index);
    // Ammunition is sold (and weighed) in bundles: weight per piece.
    const each = e?.weight ? Math.round((e.weight / (e.quantity > 1 ? e.quantity : 1)) * 100) / 100 : 0;
    const out = { name: tidy(e?.name ?? ref.name), qty, ...(each ? { weight: each } : {}) };
    if (e?.damage?.damage_dice) {
      const props = (e.properties ?? []).map((p) => p.index);
      out.weapon = {
        dice: e.damage.damage_dice,
        type: e.damage.damage_type?.index ?? '',
        ranged: e.weapon_range === 'Ranged',
        finesse: props.includes('finesse'),
        range: e.range?.long ? `${e.range.normal}/${e.range.long} ft` : e.throw_range ? `${e.throw_range.normal}/${e.throw_range.long} ft` : `${e.range?.normal ?? 5} ft`,
        martial: e.weapon_category === 'Martial',
        props,
      };
    }
    if (e?.armor_class) {
      out.armor = { category: e.armor_category, base: e.armor_class.base, dex: !!e.armor_class.dex_bonus, max: e.armor_class.max_bonus ?? null };
    }
    if (e?.contents?.length) out.contents = e.contents.map((c) => ({ name: tidy(eqByIndex.get(c.item.index)?.name ?? c.item.name), qty: c.quantity ?? 1 }));
    return out;
  };
  /** 5e-bits option tree -> [bundle], bundle = [item | { pick: categoryIndex, count, label }]. */
  function optionBundle(opt) {
    switch (opt.option_type) {
      case 'counted_reference':
        return [itemOf(opt.of, opt.count ?? 1)];
      case 'reference':
        return [itemOf(opt.item, 1)];
      case 'multiple':
        return opt.items.flatMap(optionBundle);
      case 'choice': {
        const c = opt.choice;
        if (c.from?.option_set_type === 'equipment_category') {
          const idx = c.from.equipment_category.index;
          usedCategories.set(idx, c.from.equipment_category.name);
          return [{ pick: idx, count: c.choose ?? 1, label: tidy(c.desc ?? c.from.equipment_category.name) }];
        }
        // A nested choice among explicit options: flatten to its first option set as a pick list.
        const opts = (c.from?.options ?? []).map(optionBundle);
        return [{ oneOf: opts, count: c.choose ?? 1, label: tidy(c.desc ?? '') }];
      }
      default:
        throw new Error(`unknown option ${opt.option_type}`);
    }
  }
  function equipmentChoices(list) {
    return (list ?? []).map((o) => {
      if (o.from?.option_set_type === 'equipment_category') {
        const idx = o.from.equipment_category.index;
        usedCategories.set(idx, o.from.equipment_category.name);
        return { label: tidy(o.desc ?? `${o.from.equipment_category.name}`), options: [[{ pick: idx, count: o.choose ?? 1, label: tidy(o.from.equipment_category.name) }]] };
      }
      return { label: tidy(o.desc ?? ''), options: (o.from?.options ?? []).map(optionBundle) };
    });
  }

  // SRD 5.1 has no starting-wealth table. SRD 5.2 (also CC-BY-4.0) offers each
  // class a gold alternative to its starting equipment ("Choose A or B: ... (B) 75 GP").
  // Checked against the SRD 5.2.1 PDF text when --pdf52 is given.
  const GOLD_52 = { barbarian: 75, bard: 90, cleric: 110, druid: 50, fighter: 155, monk: 50, paladin: 150, ranger: 150, rogue: 100, sorcerer: 50, warlock: 100, wizard: 55 };
  if (args.pdf52) {
    const t = fs.readFileSync(args.pdf52, 'utf8').replace(/\s+/g, ' ');
    const found = [...t.matchAll(/Starting Equipment[^.]{0,30}Choose A(?:, B,)? or [BC]:[^]{0,500}?\((?:B|C)\) (\d+) GP/g)].map((m) => Number(m[1]));
    const want = Object.values(GOLD_52);
    if (found.join() !== want.join()) report.unresolved.push({ where: 'SRD 5.2 class gold', miss: [found.join(), want.join()], text: '' });
  } else report.decisions.push({ where: 'SRD 5.2 class gold', msg: 'not re-checked (no --pdf52)' });

  // --------------------------------------------------------------- classes
  const featureById = new Map(features.map((f) => [f.index, f]));
  const outClasses = [];
  for (const c of classes) {
    const lv = levels.filter((l) => l.class?.index === c.index && !l.subclass).sort((a, b) => a.level - b.level);
    const table = lv.map((l) => ({
      level: l.level,
      pb: l.prof_bonus,
      asi: l.ability_score_bonuses,
      features: (l.features ?? []).map((f) => f.index),
      spellcasting: l.spellcasting
        ? {
            cantrips: l.spellcasting.cantrips_known ?? 0,
            known: l.spellcasting.spells_known ?? null,
            slots: [1, 2, 3, 4, 5, 6, 7, 8, 9].map((s) => l.spellcasting[`spell_slots_level_${s}`] ?? 0),
          }
        : null,
      specific: fixSpecific(c.index, l.level, l.class_specific ?? {}),
    }));
    const sub = subclasses.find((s) => s.class.index === c.index);
    const subLv = levels.filter((l) => l.subclass?.index === sub?.index).sort((a, b) => a.level - b.level);
    const feat = (id) => {
      const f = featureById.get(id);
      if (!f) return null;
      const text = verify(`${c.name}: ${f.name}`, f.desc, id);
      return text.length ? { id, name: tidy(f.name), level: f.level, text } : null;
    };
    const choice = c.proficiency_choices.find((p) => (p.from?.options ?? []).some((o) => skillOf(o.item?.index)));
    const prereq = c.multi_classing?.prerequisites ?? [];
    const prereqOptions = c.multi_classing?.prerequisite_options;
    outClasses.push({
      key: c.index,
      name: c.name,
      hitDie: c.hit_die,
      gold52: GOLD_52[c.index],
      saves: c.saving_throws.map((s) => s.index),
      proficiencies: c.proficiencies.map((p) => tidy(p.name)).filter((n) => !/^Saving Throw/.test(n)),
      skillChoices: choice ? { count: choice.choose, from: choice.from.options.map((o) => skillOf(o.item.index)).filter(Boolean) } : { count: 0, from: [] },
      toolChoices: c.proficiency_choices
        .filter((p) => p !== choice)
        .map((p) => ({ label: tidy(p.desc ?? ''), count: p.choose, from: (p.from?.options ?? []).map((o) => tidy(o.item?.name ?? o.choice?.desc ?? '')).filter(Boolean) })),
      equipment: {
        fixed: (c.starting_equipment ?? []).map((e) => itemOf(e.equipment, e.quantity ?? 1)),
        choices: equipmentChoices(c.starting_equipment_options),
      },
      multiclass: {
        all: prereq.map((p) => ({ ability: p.ability_score.index, min: p.minimum_score })),
        any: prereqOptions ? (prereqOptions.from?.options ?? []).map((o) => ({ ability: o.ability_score.index, min: o.minimum_score })) : [],
        proficiencies: (c.multi_classing?.proficiencies ?? []).map((p) => tidy(p.name)),
        skillChoices: c.multi_classing?.proficiency_choices?.[0] ? { count: c.multi_classing.proficiency_choices[0].choose, from: (c.multi_classing.proficiency_choices[0].from?.options ?? []).map((o) => skillOf(o.item?.index)).filter(Boolean) } : null,
      },
      spellcasting: c.spellcasting ? { ability: c.spellcasting.spellcasting_ability.index, level: c.spellcasting.level } : null,
      table,
      features: Object.fromEntries(table.map((t) => [t.level, t.features.map(feat).filter(Boolean)])),
      subclass: sub
        ? {
            key: sub.index,
            name: tidy(`${sub.subclass_flavor === 'Primal Path' ? 'Path of the ' : sub.subclass_flavor === 'Bard College' ? 'College of ' : sub.subclass_flavor === 'Druid Circle' ? 'Circle of the ' : sub.subclass_flavor === 'Monastic Tradition' ? 'Way of the ' : sub.subclass_flavor === 'Sacred Oath' ? 'Oath of ' : sub.subclass_flavor === 'Otherworldly Patron' ? 'The ' : sub.subclass_flavor === 'Arcane Tradition' ? 'School of ' : sub.subclass_flavor === 'Divine Domain' ? '' : sub.subclass_flavor === 'Sorcerous Origin' ? '' : ''}${sub.name}${sub.subclass_flavor === 'Divine Domain' ? ' Domain' : sub.subclass_flavor === 'Sorcerous Origin' ? ' Bloodline' : ''}`),
            flavor: tidy(sub.subclass_flavor),
            level: subLv[0]?.level ?? null,
            text: verify(`${c.name} subclass ${sub.name}`, sub.desc, sub.index),
            features: Object.fromEntries(subLv.map((l) => [l.level, (l.features ?? []).map((f) => feat(f.index)).filter(Boolean)])),
            spells: (sub.spells ?? []).map((s) => ({ level: Number(s.prerequisites?.find((p) => p.type === 'level')?.index?.split('-').pop() ?? 0), spell: tidy(s.spell.name) })),
          }
        : null,
    });
  }

  // --------------------------------------------------------------- species
  const traitById = new Map(traits.map((t) => [t.index, t]));
  const traitOf = (ref, where) => {
    const t = traitById.get(ref.index);
    return t ? { id: t.index, name: tidy(t.name), text: verify(`${where}: ${t.name}`, t.desc, t.index) } : null;
  };
  const species = [];
  for (const r of races) {
    const subs = (r.subraces ?? []).map((s) => subraces.find((x) => x.index === s.index)).filter(Boolean);
    const base = {
      key: r.index,
      name: r.name,
      speed: r.speed,
      size: r.size,
      abilityBonuses: Object.fromEntries((r.ability_bonuses ?? []).map((b) => [b.ability_score.index, b.bonus])),
      abilityChoice: r.ability_bonus_options ? { count: r.ability_bonus_options.choose, bonus: r.ability_bonus_options.from.options[0]?.bonus ?? 1, from: r.ability_bonus_options.from.options.map((o) => o.ability_score.index) } : null,
      languages: (r.languages ?? []).map((l) => l.name),
      languageChoice: r.language_options?.choose ?? 0,
      proficiencies: (r.starting_proficiencies ?? []).map((p) => tidy(p.name)),
      skillChoice: r.starting_proficiency_options ? { count: r.starting_proficiency_options.choose, from: (r.starting_proficiency_options.from?.options ?? []).map((o) => skillOf(o.item?.index)).filter(Boolean) } : null,
      traits: (r.traits ?? []).map((t) => traitOf(t, r.name)).filter(Boolean),
      age: verify(`${r.name} age`, r.age, `${r.index}-age`),
    };
    if (!subs.length) species.push({ ...base, subrace: null });
    for (const s of subs) {
      species.push({
        ...base,
        key: s.index,
        name: s.name,
        base: r.name,
        subrace: s.name,
        abilityBonuses: { ...base.abilityBonuses, ...Object.fromEntries((s.ability_bonuses ?? []).map((b) => [b.ability_score.index, (base.abilityBonuses[b.ability_score.index] ?? 0) + b.bonus])) },
        proficiencies: [...base.proficiencies, ...(s.starting_proficiencies ?? []).map((p) => tidy(p.name))],
        languageChoice: base.languageChoice + (s.language_options?.choose ?? 0),
        traits: [...base.traits, ...(s.racial_traits ?? []).map((t) => traitOf(t, s.name)).filter(Boolean)],
      });
    }
  }

  // ----------------------------------------------------- background & feat
  const bg = backgrounds.map((b) => ({
    key: b.index,
    name: b.name,
    skills: (b.starting_proficiencies ?? []).map((p) => skillOf(p.index)).filter(Boolean),
    languageChoice: b.language_options?.choose ?? 0,
    equipment: { fixed: (b.starting_equipment ?? []).map((e) => itemOf(e.equipment, e.quantity ?? 1)), choices: equipmentChoices(b.starting_equipment_options), gold: b.starting_gold?.quantity ?? 0 },
    feature: { name: tidy(b.feature.name), text: verify(`${b.name}: ${b.feature.name}`, b.feature.desc, `${b.index}-feature`) },
  }));
  const outFeats = feats.map((f) => ({
    key: f.index,
    name: f.name,
    prerequisites: (f.prerequisites ?? []).map((p) => ({ ability: p.ability_score.index, min: p.minimum_score })),
    text: verify(`Feat ${f.name}`, f.desc, f.index),
  }));

  const outCategories = Object.fromEntries(
    [...usedCategories.keys()].map((idx) => {
      const cat = categories.find((c) => c.index === idx);
      return [idx, { name: tidy(cat?.name ?? idx), items: (cat?.equipment ?? []).filter((e) => eqByIndex.has(e.index) && !eqByIndex.get(e.index).rarity).map((e) => itemOf(e, 1)) }];
    })
  );

  report.counts = { classes: outClasses.length, species: species.length, backgrounds: bg.length, feats: outFeats.length, paragraphsChecked: checked, unresolved: report.unresolved.length };
  const file = {
    format: 'rollhaven-srd-character',
    version: 1,
    source: 'System Reference Document 5.1',
    license: 'CC-BY-4.0',
    attribution:
      'This work includes material taken from the System Reference Document 5.1 ("SRD 5.1") by Wizards of the Coast LLC and available at https://dnd.wizards.com/resources/systems-reference-document. The SRD 5.1 is licensed under the Creative Commons Attribution 4.0 International License available at https://creativecommons.org/licenses/by/4.0/legalcode.',
    classes: outClasses,
    species,
    backgrounds: bg,
    feats: outFeats,
    categories: outCategories,
  };
  fs.mkdirSync(path.dirname(args.out ?? DEFAULT_OUT), { recursive: true });
  fs.writeFileSync(args.out ?? DEFAULT_OUT, `${JSON.stringify(file)}\n`);
  fs.writeFileSync(args.report ?? DEFAULT_REPORT, `${JSON.stringify(report, null, 1)}\n`);
  console.log(JSON.stringify(report.counts));
  if (args.v) for (const u of report.unresolved) console.log('UNRESOLVED', JSON.stringify(u));
  process.exit(report.unresolved.length ? 1 : 0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
