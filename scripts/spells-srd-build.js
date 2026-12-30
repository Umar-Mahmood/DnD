#!/usr/bin/env node
// SRD 5.1 spell compendium build + audit (Sheets v3).
//
// Builds server/modules/spells/data/srd-spells.json and an audit report from
// three sources, the same way scripts/srd-audit.js does for monsters:
//
//   --pdf     the official SRD 5.1 (CC-BY-4.0 edition) from Wizards of the
//             Coast, as text: `pdftotext -raw SRD_CC_v5.1.pdf srd-raw.txt`
//             https://media.wizards.com/2023/downloads/dnd/SRD_CC_v5.1.pdf
//   --pdf-text the same PDF in reading order: `pdftotext SRD_CC_v5.1.pdf srd.txt`.
//             Raw mode finds every spell header reliably but interleaves the two
//             columns inside some spells; reading order keeps paragraphs whole,
//             so it is what the PDF fallback text (below) is cut from.
//             https://media.wizards.com/2023/downloads/dnd/SRD_CC_v5.1.pdf
//   --bits    5e-bits/5e-database (structured SRD 5.1 transcription)
//             https://raw.githubusercontent.com/5e-bits/5e-database/main/src/2014/en/5e-SRD-Spells.json
//   --open5e  Open5e API, document "wotc-srd" (another structured transcription)
//             https://api.open5e.com/v1/spells/?document__slug=wotc-srd&limit=500
// Download them into a scratch directory yourself. They are untrusted input:
// only parsed as JSON / text, never executed. The spell content in all three
// is SRD 5.1 by Wizards of the Coast LLC, licensed CC-BY-4.0.
//
// How each field is decided (the PDF is the arbiter):
//   - the spell list (319 names), level, school, ritual tag, casting time,
//     range, components (+ material) and duration are read from the PDF's
//     spell header; class lists from the PDF's "Spell Lists" chapter.
//   - description and "At Higher Levels" paragraphs: the 5e-bits paragraphs
//     (they keep paragraph breaks and tables), then Open5e's, are accepted only
//     if every piece of their text occurs in the PDF spell chapter (presentation
//     ignored: case, punctuation, quotes, dashes) AND every line of the PDF
//     block is covered by the candidate (or belongs to another spell, which
//     happens where the PDF's two columns interleave). TEXT_FIXES patch known
//     transcription slips; each fix is then re-checked against the PDF.
//   - mechanics (attack type, save, damage/heal dice per slot or character
//     level, area) come from 5e-bits and are each confirmed by the accepted
//     description text (e.g. "Dexterity saving throw", "8d6 fire damage",
//     "20-foot-radius"); MECH_FIXES override or add mechanics where the
//     transcription is wrong or silent, and are checked the same way.
// Anything that cannot be confirmed is "unresolved"; the build fails (exit 1)
// unless there are none. Usage:
//   node scripts/spells-srd-build.js --pdf srd.txt --bits 5e-SRD-Spells.json --open5e open5e.json [--out file] [--report file] [-v]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkSpell, SPELL_SCHEMA_VERSION, SCHOOLS, SPELL_CLASSES, DAMAGE_TYPES } from '../public/js/modules/spells-rules.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_OUT = path.join(ROOT, 'server/modules/spells/data/srd-spells.json');
const DEFAULT_REPORT = path.join(ROOT, 'server/modules/spells/data/srd-spells.audit.json');

/**
 * Transcription slips, as [spellId, field ('desc'|'higher'), from, to]; `from`
 * null replaces the whole field with `to` (paragraphs). Re-checked against the PDF.
 */
export const TEXT_FIXES = [
  ['phantasmal-killer', 'desc', "At the start of each of the target's turns", "At the end of each of the target's turns"],
  ['spike-growth', 'desc', 'at the time the spell is cast can make', 'at the time the spell is cast must make'],
  ['spiritual-weapon', 'higher', 'slot levels above the 2nd', 'slot levels above 2nd'],
  // 5e-bits lost the At Higher Levels paragraph (wording per SRD_TYPOS).
  ['animal-friendship', 'higher', null, ['When you cast this spell using a spell slot of 2nd level or higher, you can affect one additional beast for each slot level above 1st.']],
  // 5e-bits and Open5e both carry a loose re-translation of this spell.
  ['fire-shield', 'desc', null, [
    'Thin and wispy flames wreathe your body for the duration, shedding bright light in a 10-foot radius and dim light for an additional 10 feet. You can end the spell early by using an action to dismiss it.',
    'The flames provide you with a warm shield or a chill shield, as you choose. The warm shield grants you resistance to cold damage, and the chill shield grants you resistance to fire damage.',
    'In addition, whenever a creature within 5 feet of you hits you with a melee attack, the shield erupts with flame. The attacker takes 2d8 fire damage from a warm shield, or 2d8 cold damage from a cold shield.',
  ]],
];

/**
 * Mechanics the transcription gets wrong or leaves out. `set` replaces the
 * named mechanic fields of that spell; `confirm` phrases must occur in its
 * text and stand in for the automatic checks of the fields in `set` (and in
 * `covers`, for kept 5e-bits values the automatic check cannot read).
 */
export const MECH_FIXES = {
  'arcane-hand': {
    why: 'Clenched Fist is a melee spell attack; 5e-bits has no attack or damage',
    set: { attack: 'melee', damage: [{ type: 'force', scaling: 'slot', dice: { 5: '4d8', 6: '6d8', 7: '8d8', 8: '10d8', 9: '12d8' }, mod: false }] },
    confirm: ['Make a melee spell attack for the hand', '4d8 force damage', 'clenched fist option increases by 2d8'],
  },
  'dispel-evil-and-good': { why: 'Dismissal is a melee spell attack', set: { attack: 'melee' }, confirm: ['make a melee spell attack'] },
  'faithful-hound': {
    why: "the hound's bite uses your spell attack bonus",
    set: { attack: 'melee', damage: [{ type: 'piercing', scaling: 'slot', dice: { 4: '4d8' }, mod: false }] },
    confirm: ['attack bonus is equal to your spellcasting ability modifier + your proficiency bonus', '4d8 piercing damage'],
  },
  'fire-storm': { why: 'ten 10-foot cubes', set: { area: { type: 'cube', size: 10 } }, confirm: ['ten 10-foot cubes'] },
  'flame-blade': {
    why: 'melee spell attack with the blade; 5e-bits has none',
    set: { attack: 'melee', damage: [{ type: 'fire', scaling: 'slot', dice: { 2: '3d6', 4: '4d6', 6: '5d6', 8: '6d6' }, mod: false }] },
    confirm: ['make a melee spell attack with the fiery blade', '3d6 fire damage', 'increases by 1d6 for every two slot levels above 2nd'],
  },
  forbiddance: { why: 'warded area is in square feet, not a template', set: { area: null }, confirm: [] },
  'guards-and-wards': { why: 'warded area is in square feet, not a template', set: { area: null }, confirm: [] },
  'mirage-arcane': { why: 'area is a square mile, not a template', set: { area: null }, confirm: [] },
  'magic-missile': { why: 'three darts of 1d4 + 1 as one total, one more dart per slot level', set: {}, covers: ['damage'], confirm: ['three glowing darts', '1d4 + 1 force damage', 'creates one more dart for each slot level above 1st'] },
  aid: { why: 'raises maximum and current hit points: not healing', set: { heal: null }, confirm: ['hit point maximum and current hit points increase by 5'] },
  'call-lightning': { why: 'save missing in 5e-bits', set: { save: { ability: 'dex', onSuccess: 'half' } }, confirm: ['must make a Dexterity saving throw', 'half as much damage on a successful one'] },
  'flaming-sphere': { why: 'save missing in 5e-bits', set: { save: { ability: 'dex', onSuccess: 'half' } }, confirm: ['must make a Dexterity saving throw', 'half as much damage on a successful one'] },
  'sleet-storm': { why: 'save missing in 5e-bits', set: { save: { ability: 'dex', onSuccess: 'none' } }, confirm: ['must make a Dexterity saving throw'] },
  web: { why: 'save missing in 5e-bits', set: { save: { ability: 'dex', onSuccess: 'none' } }, confirm: ['must make a Dexterity saving throw'] },
  'spirit-guardians': {
    why: 'save and damage missing in 5e-bits',
    set: { save: { ability: 'wis', onSuccess: 'half' }, damage: [{ type: 'radiant', scaling: 'slot', dice: { 3: '3d8', 4: '4d8', 5: '5d8', 6: '6d8', 7: '7d8', 8: '8d8', 9: '9d8' }, mod: false }] },
    confirm: ['must make a Wisdom saving throw', 'takes 3d8 radiant damage (if you are good or neutral) or 3d8 necrotic damage (if you are evil)', 'the damage increases by 1d8 for each slot level above 3rd'],
  },
  'scorching-ray': {
    why: 'one ranged spell attack per ray; 5e-bits has no attack',
    set: { attack: 'ranged', damage: [{ type: 'fire', scaling: 'slot', dice: { 2: '2d6' }, mod: false }] },
    confirm: ['Make a ranged spell attack for each ray', '2d6 fire damage', 'create one additional ray for each slot level above 2nd'],
  },
};

/**
 * Misprints in the SRD PDF that we do not reproduce, as [spellId, printed,
 * intended]. The text is checked with `intended` put back to `printed`.
 */
export const SRD_TYPOS = [
  // "...one additional beast t level above 1st." (words lost in the PDF)
  ['animal-friendship', 'additional beast t level above 1st', 'additional beast for each slot level above 1st'],
];

/** Spells whose PDF text holds a table: never rebuilt from PDF lines (fix the transcription instead). */
const PDF_TABLES = new Set(['confusion', 'control-weather', 'teleport', 'reincarnate', 'prismatic-spray', 'prismatic-wall', 'symbol', 'sending']);

// ------------------------------------------------------------------ helpers

const args = (() => {
  const out = { v: false };
  const a = process.argv.slice(2);
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '-v') out.v = true;
    else if (a[i].startsWith('--')) out[a[i].slice(2)] = a[++i];
  }
  return out;
})();

/** Presentation-free form for comparisons. */
export const norm = (s) =>
  String(s ?? '')
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/×/g, 'x')
    .replace(/[^a-z0-9]+/g, '');

const cleanLine = (l) =>
  l
    .replace(/\r/g, '')
    .replace(/[­‐-‒-]+/g, '-')
    .replace(/[–]/g, '–')
    .replace(/\s+/g, ' ')
    .trim();
const tidy = (s) =>
  String(s ?? '')
    .replace(/[’‘]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
const slug = (name) => norm(name.replace(/\//g, ' ').replace(/'/g, '')) && name.toLowerCase().replace(/[’']/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const FOOTER = /^System Reference Document 5\.1( \d+)?$|^\d{1,3}$/;
const HEAD = /^(\d)(?:st|nd|rd|th)-level (\w+)( \(ritual\))?$|^(\w+) cantrip( \(ritual\))?$/i;

// ------------------------------------------------------------------ PDF

function parsePdf(text) {
  const lines = text.split('\n').map((raw) => ({ raw, t: cleanLine(raw) }));
  const at = (label, from = 0) => lines.findIndex((l, i) => i >= from && l.t === label);
  const listStart = at('Spell Lists');
  const descStart = at('Spell Descriptions', listStart);
  const descEnd = at('Traps', descStart);
  if (listStart < 0 || descStart < 0 || descEnd < 0) throw new Error('PDF text: spell chapter not found');

  // Class spell lists.
  const classes = new Map(); // norm(name) -> Set(class)
  let cls = null;
  for (let i = listStart + 1; i < descStart; i++) {
    const t = lines[i].t;
    const m = /^(\w+) Spells$/.exec(t);
    if (m && SPELL_CLASSES.includes(m[1])) {
      cls = m[1];
      continue;
    }
    if (!t || FOOTER.test(t) || /^Cantrips \(0 Level\)$|^\d(st|nd|rd|th) Level$/.test(t) || !cls) continue;
    const k = norm(t);
    if (!classes.has(k)) classes.set(k, new Set());
    classes.get(k).add(cls);
  }

  // Spell blocks.
  const starts = [];
  const nextLine = (i) => {
    let j = i + 1;
    while (j < descEnd && (!lines[j].t || FOOTER.test(lines[j].t))) j++;
    return j;
  };
  for (let i = descStart + 1; i < descEnd; i++) {
    if (lines[i].t && !FOOTER.test(lines[i].t) && HEAD.test(lines[nextLine(i)]?.t ?? '')) starts.push([i, nextLine(i)]);
  }
  const blocks = starts.map(([s, h], n) => {
    const end = n + 1 < starts.length ? starts[n + 1][0] : descEnd;
    const body = lines.slice(h + 1, end).filter((l) => l.t && !FOOTER.test(l.t));
    const m = HEAD.exec(lines[h].t);
    const header = {};
    let k = 0;
    // Casting Time / Range / Components (may wrap) / Duration.
    const take = (label) => {
      // The PDF misprints one header as "Component:" (Contagion).
      const lab = [label, label.replace(/s$/, '')].find((x) => body[k]?.t.startsWith(`${x}:`));
      if (!lab) return null;
      let v = body[k++].t.slice(lab.length + 1).trim();
      while (label === 'Components' && body[k] && !body[k].t.startsWith('Duration:')) v += ` ${body[k++].t}`;
      while (label === 'Casting Time' && body[k] && !body[k].t.startsWith('Range:')) v += ` ${body[k++].t}`;
      return v.replace(/\s+/g, ' ').trim();
    };
    header.castingTime = take('Casting Time');
    header.range = take('Range');
    header.components = take('Components');
    header.duration = take('Duration');
    const name = tidy(lines[s].t);
    return {
      name,
      level: m[1] ? Number(m[1]) : 0,
      school: cap(m[2] ?? m[4]),
      ritual: !!(m[3] || m[5]),
      header,
      body: body.slice(k).map((l) => l.t),
      rawBody: body.slice(k),
    };
  });
  const chapter = norm(lines.slice(descStart, descEnd).map((l) => l.t).join(' '));
  return { classes, blocks, chapter };
}
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();

function parseComponents(s) {
  const m = /^([VSM, ]+?)(?:\s*\((.*)\))?$/.exec(s.trim());
  if (!m) return null;
  const parts = m[1].split(',').map((x) => x.trim()).filter(Boolean);
  const material = m[2] ? tidy(m[2]) : '';
  return { v: parts.includes('V'), s: parts.includes('S'), m: parts.includes('M'), material };
}

// ----------------------------------------------------------- text checks

/** Pieces of `text` (normalised) that do not occur in `hay`. Splits at the first unmatched point, so a column break is tolerated. */
function missingPieces(text, hay) {
  const n = norm(text);
  const out = [];
  let i = 0;
  while (i < n.length) {
    // Longest prefix of n[i..] found in hay (binary search on length, min 1).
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
    // A short or empty match: an actual difference. Record ~40 chars and skip on.
    out.push(n.slice(i, i + 40));
    i += Math.max(lo, 1) + 39;
  }
  return out;
}

/** Lines of the PDF body not covered by the candidate (ignoring lines that belong to another spell). */
function uncoveredLines(bodyLines, candNorm, othersNorm) {
  const miss = [];
  for (const l of bodyLines) {
    const n = norm(l.replace(/^At Higher Levels\.\s*/, ''));
    if (n.length < 18) continue; // short lines are line-break fragments
    const mid = n.slice(3, -3); // hyphenation / joins at the line ends
    if (candNorm.includes(mid)) continue;
    if (othersNorm.includes(mid)) continue;
    miss.push(l);
  }
  return miss;
}

/**
 * Spell bodies from the reading-order text: name -> lines after the header.
 * A block starts at a spell name followed (blank and footer lines skipped) by
 * its level line and ends at the next such start.
 */
function parseReadingOrder(text, names) {
  const lines = text.split('\n').map((raw) => ({ raw, t: cleanLine(raw) }));
  const want = new Set(names.map(norm));
  const start = lines.findIndex((l) => l.t === 'Spell Descriptions');
  const end = lines.findIndex((l, i) => i > start && l.t === 'Traps');
  const skip = (j) => {
    while (j < end && (!lines[j].t || FOOTER.test(lines[j].t))) j++;
    return j;
  };
  const starts = [];
  for (let i = start + 1; i < end; i++) {
    if (want.has(norm(lines[i].t)) && HEAD.test(lines[skip(i + 1)]?.t ?? '')) starts.push([i, skip(i + 1)]);
  }
  const out = new Map();
  starts.forEach(([s, h], n) => {
    const stop = n + 1 < starts.length ? starts[n + 1][0] : end;
    const body = lines.slice(h + 1, stop).filter((l) => l.t && !FOOTER.test(l.t));
    let k = 0;
    // Skip the header fields (Casting Time ... Duration, which may wrap).
    while (k < body.length && !/^Duration:/.test(body[k].t)) k++;
    out.set(norm(lines[s].t), body.slice(k + 1));
  });
  return out;
}

/**
 * The reading-order PDF block as paragraphs: the last resort when both
 * transcriptions reword the SRD. A line indented in the PDF starts a paragraph.
 */
function pdfParagraphs(body) {
  const paras = [];
  for (const l of body) {
    if (!paras.length || /^\s{2,}\S/.test(l.raw) || /^\t/.test(l.raw)) paras.push(l.t);
    else paras[paras.length - 1] += /-$/.test(paras[paras.length - 1]) ? l.t : ` ${l.t}`;
  }
  const desc = [];
  const higher = [];
  for (const p of paras.map(tidy)) {
    if (/^At Higher Levels\.\s*/.test(p)) higher.push(p.replace(/^At Higher Levels\.\s*/, ''));
    else desc.push(p);
  }
  return { desc, higher };
}

// ------------------------------------------------------------ mechanics

const ABIL = { strength: 'str', dexterity: 'dex', constitution: 'con', intelligence: 'int', wisdom: 'wis', charisma: 'cha' };
const cleanDice = (expr) => String(expr).replace(/\s+/g, '').replace(/\+MOD$/i, '');

function bitsMechanics(b) {
  const damage = [];
  for (const d of Array.isArray(b.damage) ? b.damage : b.damage ? [b.damage] : []) {
    const type = d.damage_type?.index;
    const src = d.damage_at_slot_level ?? d.damage_at_character_level ?? null;
    if (!type || !src) continue;
    const scaling = d.damage_at_slot_level ? 'slot' : 'character';
    const dice = {};
    let mod = false;
    for (const [lvl, v] of Object.entries(src)) {
      const first = String(v).split(/\s+OR\s+/i)[0];
      if (/\+\s*MOD/i.test(first)) mod = true;
      dice[lvl] = cleanDice(first);
    }
    damage.push({ type, scaling, dice, mod });
  }
  let heal = null;
  if (b.heal_at_slot_level) {
    const dice = {};
    let mod = false;
    for (const [lvl, v] of Object.entries(b.heal_at_slot_level)) {
      if (/\+\s*MOD/i.test(v)) mod = true;
      dice[lvl] = cleanDice(v);
    }
    heal = { scaling: 'slot', dice, mod };
  }
  return {
    attack: b.attack_type === 'ranged' || b.attack_type === 'melee' ? b.attack_type : null,
    save: b.dc?.dc_type?.index ? { ability: b.dc.dc_type.index, onSuccess: b.dc.dc_success === 'half' ? 'half' : 'none' } : null,
    damage,
    heal,
    area: b.area_of_effect?.type ? { type: b.area_of_effect.type, size: Number(b.area_of_effect.size) } : null,
  };
}

/** Mechanics claims that the text does not support. */
function checkMechanics(spell) {
  const text = [...spell.desc, ...spell.higher].join(' ');
  const low = text.toLowerCase().replace(/[’]/g, "'");
  const nt = norm(text);
  const bad = [];
  if (spell.attack && !low.includes(`${spell.attack} spell attack`)) bad.push({ field: 'attack', msg: `attack ${spell.attack} not in text` });
  if (!spell.attack && /make a (ranged|melee) spell attack/.test(low)) bad.push({ field: 'attack', msg: 'text has a spell attack, data has none' });
  if (spell.save) {
    const word = Object.entries(ABIL).find(([, k]) => k === spell.save.ability)[0];
    if (!low.includes(`${word} saving throw`)) bad.push({ field: 'save', msg: `save ${spell.save.ability} not in text` });
    if (spell.save.onSuccess === 'half' && !/half as much|half damage|half the|halved/.test(low)) bad.push({ field: 'save', msg: 'half on success not in text' });
  }
  for (const d of spell.damage) {
    if (!DAMAGE_TYPES.includes(d.type)) bad.push({ field: 'damage', msg: `damage type ${d.type}` });
    const first = Object.entries(d.dice).sort((a, b) => Number(a[0]) - Number(b[0]))[0];
    if (first) {
      const dice = first[1].replace(/\+\d+$/, '');
      if (!nt.includes(norm(dice))) bad.push({ field: 'damage', msg: `damage ${dice} not in text` });
    }
    if (!low.includes(d.type)) bad.push({ field: 'damage', msg: `damage type ${d.type} not in text` });
  }
  if (spell.heal) {
    const first = Object.entries(spell.heal.dice).sort((a, b) => Number(a[0]) - Number(b[0]))[0];
    if (first && !nt.includes(norm(first[1]))) bad.push({ field: 'heal', msg: `heal ${first[1]} not in text` });
    if (spell.heal.mod && !/spellcasting ability modifier/.test(low)) bad.push({ field: 'heal', msg: 'heal + modifier not in text' });
  }
  if (spell.area && !nt.includes(norm(`${spell.area.size}-foot`)) && !nt.includes(norm(`${spell.area.size} feet`)) && !nt.includes(norm(`${spell.area.size}-mile`))) {
    bad.push({ field: 'area', msg: `area ${spell.area.size} not in text` });
  }
  return bad;
}

// ------------------------------------------------------------------ build

function main() {
  if (!args.pdf || !args.bits) {
    console.error('usage: node scripts/spells-srd-build.js --pdf srd.txt --bits 5e-SRD-Spells.json [--open5e open5e.json] [--out f] [--report f] [-v]');
    process.exit(2);
  }
  const pdf = parsePdf(fs.readFileSync(args.pdf, 'utf8'));
  const reading = args['pdf-text'] ? parseReadingOrder(fs.readFileSync(args['pdf-text'], 'utf8'), pdf.blocks.map((b) => b.name)) : null;
  const bits = JSON.parse(fs.readFileSync(args.bits, 'utf8'));
  const o5 = args.open5e ? JSON.parse(fs.readFileSync(args.open5e, 'utf8')) : null;
  const o5list = Array.isArray(o5) ? o5 : (o5?.results ?? []);
  const byNorm = (list, key) => new Map(list.map((x) => [norm(x[key]), x]));
  const bitsBy = byNorm(bits, 'name');
  const o5By = byNorm(o5list, 'name');

  const report = { generated: new Date().toISOString(), counts: {}, decisions: [], unresolved: [], notes: [] };
  const decide = (spell, field, msg) => report.decisions.push({ spell, field, msg });
  const unresolved = (spell, field, msg) => report.unresolved.push({ spell, field, msg });

  // All candidate texts, for the column-interleave coverage check.
  const allCand = new Map();
  for (const blk of pdf.blocks) {
    const b = bitsBy.get(norm(blk.name));
    allCand.set(blk.name, norm([...(b?.desc ?? []), ...(b?.higher_level ?? [])].join(' ')));
  }

  const out = [];
  for (const blk of pdf.blocks) {
    const key = norm(blk.name);
    const b = bitsBy.get(key);
    const o = o5By.get(key);
    const id = slug(blk.name);
    if (!b) {
      unresolved(blk.name, 'all', 'not in 5e-bits');
      continue;
    }

    // ---- header fields from the PDF
    const comps = parseComponents(blk.header.components ?? '');
    if (!comps) unresolved(blk.name, 'components', `cannot parse "${blk.header.components}"`);
    const spell = {
      id,
      name: blk.name,
      level: blk.level,
      school: blk.school,
      ritual: blk.ritual,
      concentration: /^Concentration/i.test(blk.header.duration ?? ''),
      castingTime: tidy(blk.header.castingTime ?? ''),
      range: tidy(blk.header.range ?? ''),
      components: comps ? { v: comps.v, s: comps.s, m: comps.m, material: comps.m ? capFirst(comps.material) : '' } : { v: false, s: false, m: false, material: '' },
      duration: tidy(blk.header.duration ?? ''),
      classes: SPELL_CLASSES.filter((c) => pdf.classes.get(key)?.has(c)),
      desc: [],
      higher: [],
      attack: null,
      save: null,
      damage: [],
      heal: null,
      area: null,
    };
    const cmp = (field, ours, theirs) => {
      if (theirs === undefined) return;
      if (norm(ours) !== norm(theirs)) decide(blk.name, field, `PDF "${ours}" over 5e-bits "${theirs}"`);
    };
    cmp('level', spell.level, b.level);
    cmp('school', spell.school, b.school?.name);
    cmp('ritual', spell.ritual, b.ritual);
    cmp('castingTime', spell.castingTime, b.casting_time);
    cmp('range', spell.range, b.range);
    cmp('duration', spell.duration.replace(/^Concentration, /, ''), String(b.duration).replace(/^Concentration, /, ''));
    cmp('material', spell.components.material, b.material ? String(b.material).replace(/\.$/, '') : '');
    cmp('classes', spell.classes.join(','), (b.classes ?? []).map((c) => c.name).filter((c) => SPELL_CLASSES.includes(c)).join(','));
    if (!SCHOOLS.includes(spell.school)) unresolved(blk.name, 'school', spell.school);
    if (!spell.classes.length) unresolved(blk.name, 'classes', 'not on any SRD class list');

    // ---- text
    const candidates = [
      { src: '5e-bits', desc: b.desc ?? [], higher: b.higher_level ?? [] },
      o && { src: 'open5e', desc: String(o.desc ?? '').split(/\n\n+/), higher: o.higher_level ? String(o.higher_level).split(/\n\n+/) : [] },
    ].filter(Boolean);
    const others = norm([...allCand].filter(([n]) => n !== blk.name).map(([, t]) => t).join(' '));
    if (!PDF_TABLES.has(id)) {
      const ro = reading?.get(key);
      if (ro?.length) candidates.push({ src: 'pdf', ...pdfParagraphs(ro) });
    }
    let chosen = null;
    const fails = [];
    for (const c of candidates) {
      const cand = {
        desc: c.desc.map(tidy).filter(Boolean),
        higher: c.higher.map(tidy).filter(Boolean).map((h) => (spell.level > 0 && !/^At Higher Levels/i.test(h) ? h : h)),
      };
      for (const [sid, field, from, to] of TEXT_FIXES) {
        if (sid !== id || c.src !== '5e-bits') continue;
        if (from === null) cand[field] = to.slice();
        else if (cand[field].some((p) => p.includes(from))) cand[field] = cand[field].map((p) => p.replace(from, to));
        else report.notes.push(`TEXT_FIXES entry for ${sid} no longer matches: "${from}"`);
      }
      if (c.src === 'pdf') {
        // Reading-order text can still pick up a neighbour's paragraphs: insist on
        // roughly the transcription's length and on no line of another spell.
        const len = norm([...cand.desc, ...cand.higher].join(' ')).length;
        const ref = (allCand.get(blk.name) ?? '').length;
        const ownRaw = norm(blk.body.join(' '));
        const foreign = [...cand.desc, ...cand.higher].some((p) => p.split(/(?<=\.) /).some((sent) => {
          const n = norm(sent);
          return n.length > 40 && others.includes(n) && !ownRaw.includes(n) && !(allCand.get(blk.name) ?? '').includes(n);
        }));
        if (ref && (len < ref * 0.85 || len > ref * 1.15 || foreign)) {
          fails.push({ src: c.src, miss: [`length ${len} vs ${ref}${foreign ? ', foreign text' : ''}`], uncovered: [] });
          continue;
        }
      }
      const asPrinted = (p) => SRD_TYPOS.reduce((t, [sid, printed, intended]) => (sid === id ? t.replace(intended, printed) : t), p);
      const miss = [...cand.desc, ...cand.higher].map(asPrinted).flatMap((p) => missingPieces(p, pdf.chapter));
      const uncovered = uncoveredLines(blk.body, norm([...cand.desc, ...cand.higher].map(asPrinted).join(' ')), others);
      if (!miss.length && !uncovered.length) {
        chosen = { ...cand, src: c.src };
        break;
      }
      fails.push({ src: c.src, miss: miss.slice(0, 4), uncovered: uncovered.slice(0, 4) });
      if (args.debug === id) console.log(c.src, JSON.stringify(cand, null, 1), miss, uncovered);
    }
    if (!chosen) {
      unresolved(blk.name, 'text', JSON.stringify(fails));
      continue;
    }
    if (chosen.src !== '5e-bits') decide(blk.name, 'text', `used ${chosen.src} (5e-bits: ${JSON.stringify(fails[0])})`);
    // Cantrips carry their scaling note in the description; leveled spells in `higher`.
    // Presentation only (the checks ignore case): 5e-bits lower-cases some ability names.
    const caps = (p) => p.replace(/\b(strength|dexterity|constitution|intelligence|wisdom|charisma)\b(?= (saving throw|check|\(|modifier|score))/g, (w) => cap(w));
    chosen.desc = chosen.desc.map(caps);
    chosen.higher = chosen.higher.map(caps);
    spell.desc = chosen.desc;
    spell.higher = spell.level === 0 ? [] : chosen.higher;
    if (spell.level === 0 && chosen.higher.length) spell.desc.push(...chosen.higher);

    // ---- mechanics
    Object.assign(spell, bitsMechanics(b));
    for (const d of spell.damage) if (spell.level === 0 && d.scaling !== 'character') d.scaling = 'character';
    for (const d of spell.damage) if (spell.level > 0) d.scaling = 'slot';
    const fix = MECH_FIXES[id];
    if (fix) {
      Object.assign(spell, structuredClone(fix.set));
      decide(blk.name, 'mechanics', `MECH_FIXES: ${Object.keys(fix.set).join(', ')}${fix.why ? ` (${fix.why})` : ''}`);
    }
    // A fix names the phrases that confirm it; they replace the automatic checks of the fields it sets.
    const textNorm = norm([...spell.desc, ...spell.higher].join(' '));
    for (const phrase of fix?.confirm ?? []) if (!textNorm.includes(norm(phrase))) unresolved(blk.name, 'mechanics', `fix not confirmed: "${phrase}"`);
    const covered = new Set([...Object.keys(fix?.set ?? {}), ...(fix?.covers ?? [])]);
    for (const { field, msg } of checkMechanics(spell)) if (!covered.has(field)) unresolved(blk.name, 'mechanics', msg);

    const problems = checkSpell(spell);
    for (const p of problems) unresolved(blk.name, 'schema', p);
    out.push(spell);
  }

  const bitsOnly = bits.filter((b) => !pdf.blocks.some((blk) => norm(blk.name) === norm(b.name)));
  for (const b of bitsOnly) report.notes.push(`5e-bits spell not in the SRD PDF, dropped: ${b.name}`);

  out.sort((a, b) => a.name.localeCompare(b.name));
  report.counts = {
    pdfSpells: pdf.blocks.length,
    built: out.length,
    byLevel: Object.fromEntries([...Array(10).keys()].map((l) => [l, out.filter((s) => s.level === l).length])),
    withAttack: out.filter((s) => s.attack).length,
    withSave: out.filter((s) => s.save).length,
    withDamage: out.filter((s) => s.damage.length).length,
    withHeal: out.filter((s) => s.heal).length,
    textFixes: TEXT_FIXES.length,
    mechFixes: Object.keys(MECH_FIXES).length,
    decisions: report.decisions.length,
    unresolved: report.unresolved.length,
  };

  const file = {
    format: 'rollhaven-srd-spells',
    schemaVersion: SPELL_SCHEMA_VERSION,
    source: 'System Reference Document 5.1',
    license: 'CC-BY-4.0',
    attribution:
      'This work includes material taken from the System Reference Document 5.1 ("SRD 5.1") by Wizards of the Coast LLC and available at https://dnd.wizards.com/resources/systems-reference-document. The SRD 5.1 is licensed under the Creative Commons Attribution 4.0 International License available at https://creativecommons.org/licenses/by/4.0/legalcode.',
    spells: out,
  };
  fs.mkdirSync(path.dirname(args.out ?? DEFAULT_OUT), { recursive: true });
  fs.writeFileSync(args.out ?? DEFAULT_OUT, `${JSON.stringify(file, null, 1)}\n`);
  fs.writeFileSync(args.report ?? DEFAULT_REPORT, `${JSON.stringify(report, null, 1)}\n`);
  console.log(JSON.stringify(report.counts));
  if (args.v) for (const u of report.unresolved) console.log('UNRESOLVED', u.spell, u.field, u.msg);
  process.exit(report.unresolved.length ? 1 : 0);
}
const capFirst = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
