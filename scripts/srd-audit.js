#!/usr/bin/env node
// SRD 5.1 compendium audit (F-043).
//
// Diffs server/modules/compendium/data/srd-monsters.json field by field
// against the SRD 5.1 monster stat blocks and, with --fix, rewrites the
// bundled data so that every field agrees with the SRD.
//
// Reference data (download it yourself into a scratch directory; it is NOT
// bundled and is only ever parsed, never executed):
//   --pdf        the official SRD 5.1 (CC-BY-4.0 edition) from Wizards of the
//                Coast, as text: `pdftotext -raw SRD_CC_v5.1.pdf srd.txt`
//                https://media.wizards.com/2023/downloads/dnd/SRD_CC_v5.1.pdf
//   --source     Open5e API, document "wotc-srd" (structured SRD 5.1 transcription)
//                https://api.open5e.com/v1/monsters/?document__slug=wotc-srd&limit=500
//   --secondary  5e-bits/5e-database (another structured SRD 5.1 transcription)
//                https://raw.githubusercontent.com/5e-bits/5e-database/main/src/2014/en/5e-SRD-Monsters.json
// The monster content in all three is SRD 5.1 by Wizards of the Coast LLC,
// licensed CC-BY-4.0 (https://creativecommons.org/licenses/by/4.0/legalcode).
//
// How a field's correct value is decided: the structured transcriptions give
// the candidates (ours, Open5e, 5e-database). The official PDF text is the
// arbiter: the candidate whose printed form appears in that monster's section
// of the PDF wins. When the PDF text cannot tell them apart (PDF columns
// scramble ability scores, a paragraph broken by a page), the value the two
// transcriptions agree on wins, then Open5e. Where every transcription is
// wrong, CORRECTIONS set the value printed in the PDF (each one must then be
// confirmed by the PDF text). Entries that do not occur anywhere in the SRD
// text (the transcriptions carry some Monster Manual sidebars) are dropped.
// Obvious SRD misprints we do not reproduce are listed in SRD_TYPOS.
//
// Usage:
//   node scripts/srd-audit.js --source open5e.json --pdf srd.txt [--secondary 5e-db.json] [--fix] [--report out.json] [-v]
//
//   (no --fix)  print every mismatch; exit 1 if there are any
//   --fix       rewrite srd-monsters.json (adds missing SRD monsters, fixes
//               every mismatching field, drops entries that are not in the SRD)
//   --report    write a machine-readable summary (counts, decisions, notes)
//
// Comparison ignores presentation only (whitespace, punctuation, quotes,
// dashes, "feet" vs "ft.", markdown), so our wording is kept whenever it says
// the same thing as the SRD.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CR_XP, SKILLS, ABILITIES, SIZES, MONSTER_SCHEMA_VERSION, crValue, checkMonster, prettyFormula } from '../server/modules/compendium/schema.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_FILE = path.join(ROOT, 'server/modules/compendium/data/srd-monsters.json');
export const SCHEMA_VERSION = MONSTER_SCHEMA_VERSION;

/**
 * Values every transcription (and our old data) got wrong, set to what the
 * SRD 5.1 PDF prints. `entry` is "<list>.<name>"; `replace` is [from, to] in
 * that entry's text, `rename` its new name, `set` header fields. The audit
 * fails if a corrected value is not then confirmed by the PDF text.
 */
export const CORRECTIONS = [
  { monster: 'Assassin', entry: 'traits.Sneak Attack (1/Turn)', rename: 'Sneak Attack', replace: ['The assassin deals an extra 13 (4d6)', 'Once per turn, the assassin deals an extra 14 (4d6)'] },
  { monster: 'Doppelganger', entry: 'traits.Ambusher', replace: ['The doppelganger has advantage', 'In the first round of a combat, the doppelganger has advantage'] },
  { monster: 'Efreeti', entry: 'traits.Elemental Demise', replace: ['the djinni was wearing', 'the efreeti was wearing'] },
  { monster: 'Giant Elk', set: { ac: 14, acNote: 'natural armor' } },
  // The SRD sidebar replaces only the bite; the transcription lost the giant rat's traits.
  { monster: 'Giant Rat (Diseased)', set: { traits: [
    { name: 'Keen Smell', text: 'The rat has advantage on Wisdom (Perception) checks that rely on smell.' },
    { name: 'Pack Tactics', text: "The rat has advantage on an attack roll against a creature if at least one of the rat's allies is within 5 feet of the creature and the ally isn't incapacitated." },
  ] } },
  { monster: 'Half-Red Dragon Veteran', set: { skills: { Athletics: 5, Perception: 2 } } },
  { monster: 'Hezrou', entry: 'actions.Claws', rename: 'Claw' },
  { monster: 'Ice Devil', entry: 'actions.Wall of Ice', rename: 'Wall of Ice (Recharge 6)' },
  { monster: 'Kraken', entry: 'actions.Bite', replace: ['+7 to hit', '+17 to hit'] },
  { monster: 'Kraken', entry: 'actions.Tentacle', replace: ['+7 to hit', '+17 to hit'] },
  { monster: 'Magmin', entry: 'actions.Touch', replace: ['Until a target takes', 'Until a creature takes'] },
  { monster: 'Marilith', entry: 'traits.Reactive', replace: ['every turn in combat', 'every turn in a combat'] },
  { monster: 'Marilith', entry: 'actions.Multiattack', replace: ['The marilith can make seven', 'The marilith makes seven'] },
  { monster: 'Solar', entry: 'actions.Slaying Longbow', replace: ['190 hit points', '100 hit points'] },
  { monster: 'Swarm of Ravens', set: { skills: { Perception: 5 } } },
  { monster: 'Weasel', entry: 'actions.Bite', replace: ['one creature', 'one target'] },
  { monster: 'Werewolf', entry: 'actions.Multiattack (Humanoid or Hybrid Form Only)', replace: ['two attacks: two with its spear (humanoid form) or one with its bite and one with its claws (hybrid form).', 'two attacks: one with its bite and one with its claws or spear.'] },
  { monster: 'Wolf', entry: 'traits.Pack Tactics', replace: ['advantage on an attack roll against', 'advantage on attack rolls against'] },
];

/**
 * SRD 5.1 misprints we deliberately do not reproduce: [monster, our text, PDF text].
 * The audit verifies the entry against the PDF with the misprint put back.
 */
export const SRD_TYPOS = [
  ['Young White Dragon', 'extra movement', 'extra moment'],
  ['Adult White Dragon', 'extra movement', 'extra moment'],
  ['Ancient White Dragon', 'extra movement', 'extra moment'],
  ['Bandit', 'range 80/320 ft.', 'range 80 ft./320 ft.'],
  ['Salamander', 'range 20/60 ft.', 'range 20 ft./60 ft.'],
  ['Giant Sea Horse', 'If the target is a creature, it must succeed', 'It the target is a creature, it must succeed'],
  ['Gladiator', 'reach 5 ft. or range 20/60 ft.', 'reach 5 ft. and range 20/60 ft.'],
  ['Scout', 'range 150/600 ft.', 'ranged 150/600 ft.'],
];

/** Final values the SRD prints in a form our schema cannot hold (reported, not failures). */
export const FORMAT_LIMITS = {
  'Swarm of Centipedes :: actions.Bites': 'the Insect Swarms sidebar rule (creatures reduced to 0 hit points are paralyzed) is appended to the Bites text',
  'Shadow :: skills': 'SRD prints "Stealth +4 (+6 in dim light or darkness)"; skills are numbers, and the Shadow Stealth trait carries the rest',
};

// ------------------------------------------------------------- text helpers

/** Reference markup -> plain text: drop markdown bold/italics and list bullets, single newlines. */
export function cleanText(t) {
  return String(t ?? '')
    .replace(/\r/g, '')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/(^|[\s(])_([^_\n]+)_(?=[\s.,;:)]|$)/g, '$1$2')
    .replace(/^\s*[*•-]\s+/gm, '')
    .replace(/\n{2,}/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}

/** "Enslave (3/day)" -> "Enslave (3/Day)", "(Recharge 5-6)" -> "(Recharge 5–6)". */
export function cleanName(n) {
  return String(n ?? '').trim()
    .replace(/\((\d+)\/day\)/gi, '($1/Day)')
    .replace(/\((\d+)\/day each\)/gi, '($1/Day Each)')
    .replace(/Recharge (\d)-(\d)/g, 'Recharge $1–$2');
}

/**
 * The SRD writes distances in prose as "30 feet"; the transcriptions abbreviate
 * them. Restore "feet" except in attack headers ("reach 5 ft.", "range 80/320 ft.").
 */
export function proseFeet(t) {
  return String(t).replace(/(?<!(?:reach|range) [\d/]*)\b(\d+) ft\.(?=(,?)(\s|$))/g, (m, n, comma, sp, off, all) => {
    const after = all.slice(off + m.length);
    const endsSentence = !comma && (/^\s*$/.test(after) || /^\n/.test(after) || /^ [A-Z]/.test(after));
    return `${n} feet${endsSentence ? '.' : ''}`;
  }).replace(/\bon its ft\./g, 'on its feet').replace(/(?<![\d/] ?)\bft\.(?= [a-z])/g, 'feet');
}

/** Presentation-insensitive form of a text value. */
export function norm(t) {
  return cleanText(t)
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[‒-―−]/g, '-')
    .replace(/×/g, 'x')
    .replace(/\b(\d+)[- ]?(feet|foot)\b/gi, '$1 ft.')
    .replace(/\s+/g, ' ')
    .toLowerCase()
    .trim();
}

/** Letters, digits and "+" only: robust against PDF line breaks, hyphenation and punctuation. */
export const squash = (t) => norm(t).replace(/[^a-z0-9+]/g, '');
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const slugify = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const sortObj = (o) => Object.fromEntries(Object.entries(o ?? {}).sort(([a], [b]) => a.localeCompare(b)));
const baseName = (n) => norm(n).replace(/\s*\(.*\)\s*$/, '').replace(/^variant: /, '');

// ------------------------------------------------------------- conversion

const SKILL_BY_KEY = Object.fromEntries(SKILLS.map((s) => [s.toLowerCase().replace(/\s+/g, '_'), s]));
const SPEED_ORDER = ['walk', 'burrow', 'climb', 'fly', 'swim'];
const ABILITY_FULL = { str: 'strength', dex: 'dexterity', con: 'constitution', int: 'intelligence', wis: 'wisdom', cha: 'charisma' };

function speedText(sp = {}) {
  const ft = (v) => (typeof v === 'number' ? `${v} ft.` : String(v));
  const parts = [];
  for (const k of SPEED_ORDER) {
    if (sp[k] === undefined || sp[k] === null) continue;
    if (k === 'walk') parts.push(ft(sp[k]));
    else parts.push(`${k} ${ft(sp[k])}${k === 'fly' && sp.hover ? ' (hover)' : ''}`);
  }
  if (sp.walk === undefined) parts.unshift('0 ft.');
  let out = parts.join(', ');
  if (sp.notes) out += ` (${sp.notes})`;
  return out;
}

/**
 * Structured attack data as the compendium uses it: the to-hit bonus plus the
 * damage dealt on a hit (the first damage clause and any "plus N (XdY) type"
 * riders). Alternatives ("or 6 (1d8 + 2) ... with two hands") and damage from
 * saves or later effects are not part of the hit.
 */
export function attackOf(text) {
  const m = /^(Melee or Ranged|Melee|Ranged) (Weapon|Spell) Attack:\s*([+-]\d+) to hit/i.exec(String(text ?? ''));
  if (!m) return null;
  const hit = String(text).split(/Hit:/i)[1] ?? '';
  const damage = [];
  const first = /^\s*\d+ \((\d+d\d+(?:\s*[+-]\s*\d+)?)\) ([a-z]+) damage/i.exec(hit);
  if (first) {
    damage.push({ dice: first[1].replace(/\s+/g, ''), type: first[2].toLowerCase() });
    let tail = hit.slice(first[0].length);
    const plus = /^,? plus \d+ \((\d+d\d+(?:\s*[+-]\s*\d+)?)\) ([a-z]+) damage/i;
    let p;
    while ((p = plus.exec(tail)) && damage.length < 4) {
      damage.push({ dice: p[1].replace(/\s+/g, ''), type: p[2].toLowerCase() });
      tail = tail.slice(p[0].length);
    }
  }
  return { kind: m[1].toLowerCase(), spell: m[2].toLowerCase() === 'spell', bonus: Number(m[3]), damage };
}

const withAttacks = (list) => list.map(({ attack, ...e }) => {
  const a = attackOf(e.text);
  return a ? { ...e, attack: a } : e;
});

/** One Open5e (wotc-srd) monster -> our Monster schema. */
export function fromOpen5e(s) {
  const entries = (list) => (list ?? []).map((e) => ({ name: cleanName(e.name), text: proseFeet(cleanText(e.desc)) }));
  const isSwarm = /^swarm$/i.test(s.subtype ?? '');
  const cr = String(s.challenge_rating);
  const saves = {};
  for (const a of ABILITIES) {
    const v = s[`${ABILITY_FULL[a]}_save`];
    if (v !== null && v !== undefined) saves[a] = v;
  }
  const skills = {};
  for (const [k, v] of Object.entries(s.skills ?? {})) {
    const name = SKILL_BY_KEY[k.toLowerCase().replace(/\s+/g, '_')];
    if (!name) throw new Error(`${s.name}: unknown skill ${k}`);
    skills[name] = v;
  }
  const senses = String(s.senses ?? '').trim();
  let acNote = cleanText(s.armor_desc ?? '');
  if (acNote.startsWith(`${s.armor_class} `)) acNote = acNote.slice(String(s.armor_class).length + 1);
  return {
    id: slugify(s.slug ?? s.name),
    name: s.name.trim(),
    size: s.size,
    type: isSwarm ? `swarm of Tiny ${s.type.toLowerCase()}s` : s.type.toLowerCase(),
    subtype: isSwarm ? '' : String(s.subtype ?? '').trim(),
    alignment: String(s.alignment ?? '').trim(),
    ac: s.armor_class,
    acNote,
    hp: s.hit_points,
    hitDice: String(s.hit_dice ?? '').replace(/\s+/g, ''),
    speed: speedText(s.speed),
    abilities: Object.fromEntries(ABILITIES.map((a) => [a, s[ABILITY_FULL[a]]])),
    saves,
    skills,
    vulnerabilities: String(s.damage_vulnerabilities ?? '').trim(),
    resistances: String(s.damage_resistances ?? '').trim(),
    immunities: String(s.damage_immunities ?? '').trim(),
    conditionImmunities: String(s.condition_immunities ?? '').trim(),
    senses,
    passivePerception: Number((/passive Perception (\d+)/.exec(senses) ?? [])[1]),
    languages: String(s.languages ?? '').trim() || '—',
    cr,
    crValue: crValue(cr),
    xp: CR_XP[cr],
    traits: entries(s.special_abilities),
    actions: withAttacks(entries(s.actions)),
    reactions: entries(s.reactions),
    legendary: s.legendary_actions?.length ? { intro: proseFeet(cleanText(s.legendary_desc)), actions: entries(s.legendary_actions) } : null,
  };
}

/** One 5e-database monster -> the subset of our schema it can vouch for. */
export function fromFiveEDb(s) {
  const usage = (u) => {
    if (!u) return '';
    if (u.type === 'per day') return ` (${u.times}/Day)`;
    if (u.type === 'recharge on roll') return u.min_value === 6 ? ' (Recharge 6)' : ` (Recharge ${u.min_value}–6)`;
    if (u.type === 'recharge after rest') return ' (Recharges after a Short or Long Rest)';
    return '';
  };
  const entries = (list) => (list ?? []).map((e) => ({ name: cleanName(e.name + (/\(/.test(e.name) ? '' : usage(e.usage))), text: proseFeet(cleanText(e.desc)) }));
  const prof = (prefix) => Object.fromEntries((s.proficiencies ?? [])
    .filter((p) => p.proficiency.index.startsWith(prefix))
    .map((p) => [p.proficiency.index.slice(prefix.length), p.value]));
  const skills = {};
  for (const [k, v] of Object.entries(prof('skill-'))) skills[SKILL_BY_KEY[k.replace(/-/g, '_')] ?? k] = v;
  const dmg = (list) => {
    const simple = list.filter((x) => !x.includes(','));
    const complex = list.filter((x) => x.includes(','));
    return [simple.join(', '), ...complex].filter(Boolean).join('; ');
  };
  const senseOrder = ['blindsight', 'darkvision', 'tremorsense', 'truesight'];
  const senses = [...senseOrder.filter((k) => s.senses?.[k]).map((k) => `${k} ${s.senses[k]}`), `passive Perception ${s.senses?.passive_perception}`].join(', ');
  const cr = s.challenge_rating > 0 && s.challenge_rating < 1 ? `1/${Math.round(1 / s.challenge_rating)}` : String(s.challenge_rating);
  return {
    name: s.name,
    size: s.size,
    type: s.type,
    subtype: s.subtype ?? '',
    alignment: s.alignment,
    ac: s.armor_class?.[0]?.value,
    hp: s.hit_points,
    hitDice: String(s.hit_points_roll ?? '').replace(/\s+/g, ''),
    speed: speedText(s.speed),
    abilities: Object.fromEntries(ABILITIES.map((a) => [a, s[ABILITY_FULL[a]]])),
    saves: prof('saving-throw-'),
    skills,
    vulnerabilities: dmg(s.damage_vulnerabilities ?? []),
    resistances: dmg(s.damage_resistances ?? []),
    immunities: dmg(s.damage_immunities ?? []),
    conditionImmunities: (s.condition_immunities ?? []).map((c) => c.name.toLowerCase()).join(', '),
    senses,
    passivePerception: s.senses?.passive_perception,
    languages: s.languages || '—',
    cr,
    traits: entries(s.special_abilities),
    actions: entries(s.actions),
    reactions: entries(s.reactions),
    legendary: s.legendary_actions?.length ? { intro: null, actions: entries(s.legendary_actions) } : null,
  };
}

// ------------------------------------------------------------ the SRD text

const HEADER_LABELS = ['Armor Class', 'Hit Points', 'Speed', 'STR DEX CON INT WIS CHA', 'Saving Throws', 'Skills', 'Damage Vulnerabilities',
  'Damage Resistances', 'Damage Resistance', 'Damage Immunities', 'Condition Immunities', 'Senses', 'Languages', 'Challenge'];

/**
 * The official SRD 5.1 text (`pdftotext -raw` output, which keeps each stat
 * block in reading order), split into per-monster sections. A section runs
 * from a stat-block heading (the name on its own line followed by
 * "<Size> <type>, <alignment>") to the next heading. Each section's header
 * lines are parsed into printed field values; the rest is the entry text.
 */
export class SrdText {
  constructor(raw) {
    const lines = String(raw).replace(/\r/g, '').split('\n')
      .map((l) => l.replace(/[\s ]+/g, ' ').replace(/­/g, '').trim())
      .filter((l) => !/^System Reference Document 5\.1( \d+)?$/.test(l) && !/^\d{1,3}$/.test(l)); // page footers
    this.heads = [];
    const sizeLine = new RegExp(`^(${SIZES.join('|')}) [a-z].*, `);
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i] || lines[i].length > 60) continue;
      let j = i + 1;
      while (j < lines.length && !lines[j]) j++;
      // A stat block: "<Size> <type>, <alignment>" then "Armor Class" within a few lines.
      const ac = lines.slice(j + 1, j + 5).some((l) => l.startsWith('Armor Class'));
      if (j < lines.length && sizeLine.test(lines[j]) && ac && /^[A-Z]/.test(lines[i])) this.heads.push({ name: lines[i], line: i });
    }
    this.all = squash(pdfClean(lines.join(' ')));
    this.byName = new Map();
    this.heads.forEach((h, k) => {
      const end = this.heads[k + 1]?.line ?? lines.length;
      const text = pdfClean(lines.slice(h.line + 1, end).join(' '));
      const key = squash(h.name);
      if (!this.byName.has(key)) this.byName.set(key, parseSection(h.name, text));
    });
  }

  section(name) {
    return this.byName.get(squash(name)) ?? null;
  }
}

/** PDF typography -> our plain text (curly quotes, the PDF's doubled hyphen glyphs). */
export const pdfClean = (t) => String(t).replace(/-?\u2010/g, '-').replace(/(\d)- (?=foot|feet)/g, '$1-')
  .replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"').replace(/\s+/g, ' ').trim();

function parseSection(name, text) {
  const out = { name, text, fields: {}, body: '' };
  const cm = /Challenge (\S+) \([\d,]+ XP\)/.exec(text);
  if (!cm) return out;
  const header = text.slice(0, cm.index + cm[0].length);
  out.body = squash(text.slice(cm.index + cm[0].length));
  const at = HEADER_LABELS.map((l) => ({ l, i: header.indexOf(`${l} `) })).filter((x) => x.i >= 0).sort((a, b) => a.i - b.i);
  const typeLine = header.slice(0, at[0]?.i ?? 0).trim();
  const tm = new RegExp(`^(${SIZES.join('|')}) (.+?)(?: \\((.+?)\\))?, (.+)$`).exec(typeLine);
  if (tm) Object.assign(out.fields, { size: tm[1], type: tm[2], subtype: tm[3] ?? '', alignment: tm[4] });
  const key = {
    'Armor Class': 'ac', 'Hit Points': 'hp', Speed: 'speed', 'STR DEX CON INT WIS CHA': 'abilities', 'Saving Throws': 'saves', Skills: 'skills',
    'Damage Vulnerabilities': 'vulnerabilities', 'Damage Resistances': 'resistances', 'Damage Resistance': 'resistances', 'Damage Immunities': 'immunities',
    'Condition Immunities': 'conditionImmunities', Senses: 'senses', Languages: 'languages', Challenge: 'cr',
  };
  // Every label the block does not print is an empty value.
  for (const l of HEADER_LABELS) out.fields[key[l]] = '';
  at.forEach(({ l, i }, k) => {
    out.fields[key[l]] = pdfClean(header.slice(i + l.length + 1, at[k + 1]?.i ?? header.length));
  });
  out.fields.cr = cm[1];
  out.fields.abilities = (out.fields.abilities.match(/\d+(?= \()/g) ?? []).slice(0, 6).map(Number).join(' ');
  out.complete = !!tm && at.some((x) => x.l === 'Armor Class') && out.fields.abilities.split(' ').length === 6;
  return out;
}

// ------------------------------------------------------------ reconciliation

const SCALARS = ['size', 'type', 'subtype', 'alignment'];
const TEXTS = ['speed', 'vulnerabilities', 'resistances', 'immunities', 'conditionImmunities', 'languages'];
const LISTS = ['traits', 'actions', 'reactions'];

const PDF_TEXT_FIELDS = ['subtype', 'alignment', 'speed', 'vulnerabilities', 'resistances', 'immunities', 'conditionImmunities', 'senses', 'languages'];
const fmtBonus = (v) => (v >= 0 ? `+${v}` : `-${-v}`);
const cap = (k) => `${k[0].toUpperCase()}${k.slice(1)}`;
/** The printed SRD form of a (possibly compound) field value, as in the stat-block header. */
const PRINTED = {
  ac: (v) => `${v.ac}${v.acNote ? ` (${v.acNote})` : ''}`,
  hp: (v) => (v.hitDice ? `${v.hp} (${prettyFormula(v.hitDice)})` : String(v.hp)),
  saves: (v) => ABILITIES.filter((a) => a in v).map((a) => `${cap(a)} ${fmtBonus(v[a])}`).join(', '),
  skills: (v) => Object.keys(v).sort().map((k) => `${k} ${fmtBonus(v[k])}`).join(', '),
  abilities: (v) => ABILITIES.map((a) => v[a]).join(' '),
  languages: (v) => (v === '—' ? '' : v),
};
const printed = (field, v) => (PRINTED[field] ? PRINTED[field](v) : String(v ?? ''));

/**
 * Pick the correct value among candidates ({ src, value, text } with `text`
 * the printed form). `pdf(text)` says whether the official text prints it
 * (true/false), or null when the PDF section cannot tell. Returns { value, src, how }.
 */
function decide(cands, pdf) {
  const uniq = [];
  for (const c of cands.filter((x) => x && x.value !== undefined && x.value !== null)) {
    const twin = uniq.find((u) => squash(u.text) === squash(c.text));
    if (twin) twin.alts.push(c.src);
    else uniq.push({ ...c, alts: [c.src] });
  }
  if (uniq.length === 1) return { ...uniq[0], how: 'agree', pdf: pdf ? pdf(uniq[0].text) : null };
  const verdicts = uniq.map((u) => (pdf ? pdf(u.text) : null));
  const yes = uniq.filter((u, i) => verdicts[i] === true);
  if (yes.length) {
    const best = yes.sort((a, b) => squash(b.text).length - squash(a.text).length)[0]; // the complete text over a truncated one
    return { ...best, how: 'pdf', pdf: true };
  }
  const consensus = uniq.find((u) => u.alts.includes('open5e') && u.alts.includes('5e-db'));
  if (consensus) return { ...consensus, how: 'consensus', pdf: verdicts[uniq.indexOf(consensus)] };
  const o5 = uniq.find((u) => u.alts.includes('open5e')) ?? uniq[0];
  return { ...o5, how: o5.alts.includes('open5e') ? 'open5e' : o5.src, pdf: verdicts[uniq.indexOf(o5)] };
}

/** Share of a text's sentences that occur in the (squashed) SRD text. */
function coverage(all, text) {
  const ps = norm(text).split(/(?<=[.:;!?])\s+|\n/).map(squash).filter((p) => p.length >= 6);
  return ps.length ? ps.filter((p) => all.includes(p)).length / ps.length : 0;
}

/** Our text with the SRD's known misprints put back (to compare with the PDF). */
const withTypos = (monster, t) => SRD_TYPOS.filter(([m]) => m === monster).reduce((acc, [, ours, pdf]) => acc.split(ours).join(pdf), String(t));

/** PDF verdict for a header field: the printed value equals the PDF's (null when the PDF section is unusable). */
const headerVerdict = (section, field) => (section?.complete ? (text) => squash(text) === squash(section.fields[field]) : null);
/** PDF verdict for entry text: "Name. text" appears in the section body. */
const entryVerdict = (section, monster) => (section?.body ? (text) => section.body.includes(squash(text)) || section.body.includes(squash(withTypos(monster, text))) : null);

/**
 * The SRD-correct block for one monster, built from the candidates. `log`
 * collects every decision where the candidates disagreed; `checks` counts
 * how many final values the PDF text confirmed.
 */
export function reconcile({ ours, o5, db, section, srdAll = null, log, checks = { pdf: 0, unverified: [], formatLimits: [], variantHeaders: new Set() } }) {
  const m = structuredClone(o5);
  if (ours) m.id = ours.id;
  const note = (field, r, cands) => {
    if (r.how !== 'agree') log.push({ monster: o5.name, field, how: r.how, chose: r.src, candidates: Object.fromEntries(cands.filter(Boolean).map((c) => [c.src, c.value])) });
  };
  const pick = (field, get) => {
    // Plain-text header fields can also be taken straight from the PDF (last resort).
    const pdfValue = section?.complete && PDF_TEXT_FIELDS.includes(field) ? { [field]: section.fields[field] || (field === 'languages' ? '—' : '') } : null;
    const cands = [['ours', ours], ['open5e', o5], ['5e-db', db], ['srd-pdf', pdfValue]].map(([src, mon]) => {
      const value = mon ? get(mon) : undefined;
      return value === undefined || (typeof value === 'object' && value !== null && Object.values(value).some((x) => x === undefined))
        ? null : { src, value, text: printed(field, value) };
    });
    const r = decide(cands, headerVerdict(section, field));
    note(field, r, cands);
    return r.value;
  };

  for (const f of [...SCALARS, ...TEXTS, 'senses']) m[f] = pick(f, (x) => x[f]);
  Object.assign(m, pick('ac', (x) => ({ ac: x.ac, acNote: x.acNote })));
  Object.assign(m, pick('hp', (x) => ({ hp: x.hp, hitDice: x.hitDice })));
  m.saves = { ...pick('saves', (x) => x.saves) };
  m.skills = { ...pick('skills', (x) => x.skills) };
  m.abilities = { ...pick('abilities', (x) => x.abilities) };
  m.passivePerception = Number((/passive Perception (\d+)/.exec(m.senses) ?? [])[1]);
  m.cr = pick('cr', (x) => x.cr);
  m.crValue = crValue(m.cr);
  m.xp = CR_XP[m.cr];

  // Entry lists: Open5e gives the structure (it keeps SRD variant entries); each
  // entry's name and text are decided like fields.
  const verdict = entryVerdict(section, o5.name);
  const lead = (t) => String(t).split(/\s+/).slice(0, 4).join(' ');
  const pickList = (key, mine, theirs, other) => theirs.map((w, i) => {
    const byName = (list) => list?.find((e) => baseName(e.name) === baseName(w.name));
    let h = byName(mine);
    if (!h && mine?.length === theirs.length && !theirs.some((x) => baseName(x.name) === baseName(mine[i].name))) h = mine[i];
    const d = byName(other);
    const label = `${key}.${w.name}`;
    // A name is printed as "Name. <first words of its text>".
    const nameC = [h && { src: 'ours', value: h.name, text: `${h.name}. ${lead(h.text)}` }, { src: 'open5e', value: w.name, text: `${w.name}. ${lead(w.text)}` }, d && { src: '5e-db', value: d.name, text: `${d.name}. ${lead(d.text)}` }];
    const rn = decide(nameC, verdict);
    const textC = [h && { src: 'ours', value: h.text, text: `${rn.value}. ${h.text}` }, { src: 'open5e', value: w.text, text: `${rn.value}. ${w.text}` }, d && { src: '5e-db', value: d.text, text: `${rn.value}. ${d.text}` }];
    const rt = decide(textC, verdict);
    // Not SRD text at all (the transcriptions add some Monster Manual sidebars): drop it.
    const printedSomewhere = (n) => srdAll.includes(squash(`${n}. ${lead(rt.value)}`));
    if (srdAll && rt.pdf !== true && coverage(srdAll, rt.value) < 0.5 && !nameC.some((c) => c && printedSomewhere(c.value))) {
      log.push({ monster: o5.name, field: label, how: 'not-in-srd', chose: 'dropped', candidates: { open5e: w.text.slice(0, 200) } });
      return null;
    }
    note(`${label}.name`, rn, nameC);
    note(`${label}.text`, rt, textC);
    return { name: rn.value, text: rt.value };
  }).filter(Boolean);
  for (const k of LISTS) m[k] = pickList(k, ours?.[k], o5[k], db?.[k]);
  m.actions = withAttacks(m.actions);
  if (o5.legendary) {
    const introC = [ours?.legendary && { src: 'ours', value: ours.legendary.intro, text: ours.legendary.intro }, { src: 'open5e', value: o5.legendary.intro, text: o5.legendary.intro }];
    const ri = decide(introC, verdict);
    note('legendary.intro', ri, introC);
    m.legendary = { intro: ri.value, actions: pickList('legendary', ours?.legendary?.actions, o5.legendary.actions, db?.legendary?.actions) };
    if (!m.legendary.actions.length) m.legendary = null;
  }
  for (const c of CORRECTIONS.filter((x) => x.monster === m.name)) {
    if (c.set) {
      if (Object.entries(c.set).every(([k, v]) => same(m[k], v))) continue;
      log.push({ monster: m.name, field: Object.keys(c.set).join(','), how: 'correction', chose: 'correction', candidates: { was: Object.fromEntries(Object.keys(c.set).map((k) => [k, m[k]])), now: c.set } });
      Object.assign(m, structuredClone(c.set));
      if (c.set.skills) m.passivePerception = 10 + (m.skills.Perception ?? Math.floor((m.abilities.wis - 10) / 2));
      if (c.set.skills) m.senses = m.senses.replace(/passive Perception \d+/, `passive Perception ${m.passivePerception}`);
      continue;
    }
    const [list, ...rest] = c.entry.split('.');
    const name = rest.join('.');
    const e = (list === 'legendary' ? m.legendary?.actions : m[list])?.find((x) => x.name === name || x.name === c.rename);
    if (!e) throw new Error(`Correction for ${m.name}: no entry ${c.entry}`);
    // Idempotent: data that is already corrected is left alone.
    const done = (!c.rename || e.name === c.rename) && (!c.replace || (!e.text.includes(c.replace[0]) && e.text.includes(c.replace[1])));
    if (done) continue;
    const before = { ...e };
    if (c.rename) e.name = c.rename;
    if (c.replace && !e.text.includes(c.replace[1])) {
      if (!e.text.includes(c.replace[0])) throw new Error(`Correction for ${m.name} ${c.entry}: text not found`);
      e.text = e.text.replace(c.replace[0], c.replace[1]);
    }
    log.push({ monster: m.name, field: c.entry, how: 'correction', chose: 'correction', candidates: { was: before, now: { ...e } } });
  }
  m.actions = withAttacks(m.actions);
  verifyBlock(m, section, checks);
  return m;
}

/** Count every final value the PDF prints identically (header fields and entries). */
function verifyBlock(m, section, checks) {
  const miss = (what) => {
    const key = `${m.name} :: ${what}`;
    if (FORMAT_LIMITS[key]) checks.formatLimits.push(`${key}: ${FORMAT_LIMITS[key]}`);
    else if (section && !section.complete && !what.includes('.')) checks.variantHeaders.add(m.name);
    else checks.unverified.push(key);
  };
  const hv = headerVerdict(section, 'ac') && ((field, v) => headerVerdict(section, field)(printed(field, v)));
  const fields = { size: m.size, type: m.type, subtype: m.subtype, alignment: m.alignment, speed: m.speed, vulnerabilities: m.vulnerabilities,
    resistances: m.resistances, immunities: m.immunities, conditionImmunities: m.conditionImmunities, senses: m.senses, languages: m.languages,
    ac: { ac: m.ac, acNote: m.acNote }, hp: { hp: m.hp, hitDice: m.hitDice }, saves: m.saves, skills: m.skills, abilities: m.abilities, cr: m.cr };
  for (const [f, v] of Object.entries(fields)) {
    if (hv && hv(f, v)) checks.pdf++;
    else miss(f);
  }
  const ev = entryVerdict(section, m.name);
  const all = [...LISTS.flatMap((k) => m[k].map((e) => [k, e])), ...(m.legendary?.actions ?? []).map((e) => ['legendary', e])];
  for (const [k, e] of all) {
    if (ev && ev(`${e.name}. ${e.text}`)) checks.pdf++;
    else miss(`${k}.${e.name}`);
  }
  if (m.legendary) {
    if (ev && ev(m.legendary.intro)) checks.pdf++;
    else miss('legendary.intro');
  }
}

/** Field-by-field differences (presentation-insensitive) between two blocks. */
export function diffMonster(a, b) {
  const out = [];
  const add = (field, have, want) => out.push({ field, have, want });
  for (const k of ['name', 'ac', 'hp', 'hitDice', 'cr', 'passivePerception', ...SCALARS]) if (!same(a[k], b[k])) add(k, a[k], b[k]);
  for (const k of [...TEXTS, 'senses']) if (squash(a[k]) !== squash(b[k])) add(k, a[k], b[k]);
  for (const x of ABILITIES) if (a.abilities?.[x] !== b.abilities[x]) add(`abilities.${x}`, a.abilities?.[x], b.abilities[x]);
  if (!same(sortObj(a.saves), sortObj(b.saves))) add('saves', a.saves, b.saves);
  if (!same(sortObj(a.skills), sortObj(b.skills))) add('skills', a.skills, b.skills);
  const lists = (o) => ({ ...Object.fromEntries(LISTS.map((k) => [k, o[k] ?? []])), legendary: o.legendary?.actions ?? [] });
  const la = lists(a);
  const lb = lists(b);
  for (const k of Object.keys(lb)) {
    if (!same(la[k].map((e) => norm(e.name)), lb[k].map((e) => norm(e.name)))) {
      add(`${k}[names]`, la[k].map((e) => e.name), lb[k].map((e) => e.name));
      continue;
    }
    lb[k].forEach((w, i) => {
      const h = la[k][i];
      if (squash(h.text) !== squash(w.text)) add(`${k}.${w.name}.text`, h.text, w.text);
      if (k === 'actions' && !same(h.attack ?? null, attackOf(w.text))) add(`${k}.${w.name}.attack`, h.attack ?? null, attackOf(w.text));
    });
  }
  if (!!a.legendary !== !!b.legendary) add('legendary', !!a.legendary, !!b.legendary);
  else if (b.legendary && squash(a.legendary.intro) !== squash(b.legendary.intro)) add('legendary.intro', a.legendary.intro, b.legendary.intro);
  return out;
}

/** Keep our exact wording where it is equivalent to the reconciled block. */
function keepWording(ours, m) {
  if (!ours) return m;
  const out = structuredClone(m);
  for (const k of [...TEXTS, 'senses']) if (squash(ours[k]) === squash(m[k])) out[k] = ours[k];
  const keep = (mine, theirs) => theirs.map((w) => {
    const h = mine?.find((e) => norm(e.name) === norm(w.name));
    return h && squash(h.text) === squash(w.text) ? { ...w, name: h.name, text: h.text } : w;
  });
  for (const k of LISTS) out[k] = keep(ours[k], m[k]);
  out.actions = withAttacks(out.actions);
  if (out.legendary && ours.legendary) {
    if (squash(ours.legendary.intro) === squash(m.legendary.intro)) out.legendary.intro = ours.legendary.intro;
    out.legendary.actions = keep(ours.legendary.actions, m.legendary.actions);
  }
  return out;
}

// -------------------------------------------------------------------- CLI

function args(argv) {
  const o = { fix: false, verbose: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--fix') o.fix = true;
    else if (a === '-v' || a === '--verbose') o.verbose = true;
    else if (['--source', '--secondary', '--pdf', '--report', '--data'].includes(a)) o[a.slice(2)] = argv[++i];
    else throw new Error(`Unknown argument ${a}`);
  }
  if (!o.source || !o.pdf) throw new Error('Usage: node scripts/srd-audit.js --source open5e.json --pdf srd.txt [--secondary 5e-db.json] [--fix] [--report out.json] [-v]');
  return o;
}

/** Stat blocks whose SRD heading differs from their name. */
const PDF_HEADING = { 'Deep Gnome (Svirfneblin)': 'Gnome, Deep (Svirfneblin)', Drow: 'Elf, Drow' };
/** Creatures the SRD prints as a variant sidebar of another stat block. */
const VARIANT_OF = {
  'Giant Rat (Diseased)': 'Giant Rat',
  'Swarm of Beetles': 'Swarm of Insects',
  'Swarm of Centipedes': 'Swarm of Insects',
  'Swarm of Spiders': 'Swarm of Insects',
  'Swarm of Wasps': 'Swarm of Insects',
};

const readJson = (file) => JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
/** Our entry for an SRD monster: same name, same id, or same id words (old "wyrmling-red-dragon" ids). */
function findOurs(ours, o5) {
  const words = (s) => s.split('-').sort().join('-');
  return ours.find((m) => m.name.toLowerCase() === o5.name.toLowerCase())
    ?? ours.find((m) => m.id === o5.id)
    ?? ours.find((m) => words(m.id) === words(o5.id))
    ?? null;
}

function main() {
  const opt = args(process.argv.slice(2));
  const dataFile = opt.data ? path.resolve(opt.data) : DATA_FILE;
  const data = readJson(dataFile);
  const raw = readJson(opt.source);
  const list = Array.isArray(raw) ? raw : raw.results;
  if (!Array.isArray(list) || !list.length) throw new Error('Reference file has no monsters');
  const foreign = list.filter((s) => s.document__slug && s.document__slug !== 'wotc-srd');
  if (foreign.length) throw new Error(`Reference contains non-SRD documents (${foreign[0].document__slug})`);
  const srd = new SrdText(fs.readFileSync(path.resolve(opt.pdf), 'utf8'));
  const dbList = opt.secondary ? readJson(opt.secondary).map(fromFiveEDb) : [];
  const dbByName = new Map(dbList.map((d) => [d.name.toLowerCase(), d]));

  const ours = data.monsters;
  const decisions = [];
  const checks = { pdf: 0, unverified: [], formatLimits: [], variantHeaders: new Set() };
  const used = new Set();
  const noSection = [];
  const reconciled = list.map((s) => {
    const o5 = fromOpen5e(s);
    const mine = findOurs(ours, o5);
    if (mine) used.add(mine.id);
    let section = srd.section(PDF_HEADING[o5.name] ?? o5.name);
    if (VARIANT_OF[o5.name]) {
      // SRD variants are printed as sidebars of their base creature: only the entry text can be checked.
      // The sidebar can sit pages after the base block, so entries are checked against the whole text.
      const base = srd.section(VARIANT_OF[o5.name]);
      section = base ? { ...base, complete: false, body: srd.all } : null;
    }
    if (!section) noSection.push(o5.name);
    const m = reconcile({ ours: mine, o5, db: dbByName.get(o5.name.toLowerCase()) ?? null, section, srdAll: srd.all, log: decisions, checks });
    return { mine, m: keepWording(mine, m), section };
  });

  const report = {
    sources: {
      arbiter: 'SRD 5.1 (CC-BY-4.0 edition), Wizards of the Coast, SRD_CC_v5.1.pdf',
      structured: ['Open5e API document wotc-srd', ...(opt.secondary ? ['5e-bits/5e-database src/2014'] : [])],
      license: 'SRD 5.1 content: CC-BY-4.0, Wizards of the Coast LLC (https://creativecommons.org/licenses/by/4.0/legalcode)',
    },
    referenceCount: list.length,
    bundledBefore: ours.length,
    missing: reconciled.filter((r) => !r.mine).map((r) => r.m.name),
    notInSrd: ours.filter((m) => !used.has(m.id)).map((m) => m.name),
    pdfSectionsFound: list.length - noSection.length,
    pdfSectionMissing: noSection,
    mismatched: {},
    fieldCounts: {},
    decisions: { total: decisions.length, byHow: {} },
    pdfConfirmedValues: checks.pdf,
    pdfUnverified: checks.unverified,
    formatLimits: checks.formatLimits,
    // SRD variant sidebars (diseased giant rats, insect swarms) print only what changes:
    // their entries are verified, their headers follow the base block plus the sidebar.
    variantHeadersNotPrinted: [...checks.variantHeaders],
  };
  for (const d of decisions) report.decisions.byHow[d.how] = (report.decisions.byHow[d.how] ?? 0) + 1;
  for (const { mine, m } of reconciled) {
    if (!mine) continue;
    const d = diffMonster(mine, m);
    if (d.length) report.mismatched[m.name] = d;
    for (const x of d) {
      const f = x.field.replace(/^(\w+)\..*\.(text|attack)$/, '$1.*.$2');
      report.fieldCounts[f] = (report.fieldCounts[f] ?? 0) + 1;
    }
  }
  const nMis = Object.values(report.mismatched).reduce((n, d) => n + d.length, 0);
  report.mismatchCount = nMis;

  console.log(`Reference: ${list.length} SRD 5.1 stat blocks (${report.pdfSectionsFound} located in the SRD PDF text); bundled: ${ours.length}`);
  console.log(`Missing from bundle: ${report.missing.length}; not in SRD: ${report.notInSrd.length}${report.notInSrd.length ? ` (${report.notInSrd.join(', ')})` : ''}`);
  console.log(`Field mismatches: ${nMis} in ${Object.keys(report.mismatched).length} monsters`);
  for (const [f, n] of Object.entries(report.fieldCounts).sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(4)}  ${f}`);
  console.log(`Disputed values decided: ${JSON.stringify(report.decisions.byHow)}`);
  console.log(`Values confirmed by the SRD PDF text: ${checks.pdf}; unconfirmed: ${checks.unverified.length}${checks.unverified.length ? ` (${checks.unverified.join('; ')})` : ''}`);
  console.log(`Format limits: ${checks.formatLimits.length}; variant creatures with unprinted headers: ${[...checks.variantHeaders].join(', ') || 'none'}`);
  console.log(`Corrections over all transcriptions: ${CORRECTIONS.length}; SRD misprints not reproduced: ${SRD_TYPOS.length}`);
  if (noSection.length) console.log(`No PDF section found for: ${noSection.join(', ')}`);
  if (opt.verbose || !opt.fix) {
    for (const [name, d] of Object.entries(report.mismatched)) {
      for (const x of d) console.log(`${name} :: ${x.field}\n   have: ${JSON.stringify(x.have)}\n   want: ${JSON.stringify(x.want)}`);
    }
  }
  if (opt.verbose) {
    for (const d of decisions.filter((x) => x.how !== 'pdf')) console.log(`[${d.how}] ${d.monster} :: ${d.field} -> ${d.chose} ${JSON.stringify(d.candidates).slice(0, 600)}`);
  }

  if (opt.fix) {
    const ids = new Set();
    const next = reconciled.map(({ m }) => {
      if (ids.has(m.id)) throw new Error(`Duplicate id ${m.id}`);
      ids.add(m.id);
      return m;
    }).sort((a, b) => a.name.localeCompare(b.name));
    const problems = next.flatMap((m) => checkMonster(m, { strict: true }));
    if (problems.length) console.log(`Strict check problems after fix (${problems.length}):\n  ${problems.join('\n  ')}`);
    const out = { schemaVersion: SCHEMA_VERSION, source: data.source, license: data.license, attribution: data.attribution, monsters: next };
    fs.writeFileSync(dataFile, `${JSON.stringify(out)}\n`);
    console.log(`Wrote ${next.length} monsters to ${path.relative(ROOT, dataFile)}`);
  }
  if (opt.report) {
    const cut = (v) => (typeof v === 'string' && v.length > 240 ? `${v.slice(0, 240)}…` : v);
    const slimMis = Object.fromEntries(Object.entries(report.mismatched).map(([k, d]) => [k, d.map((x) => ({ field: x.field, was: cut(x.have), now: cut(x.want) }))]));
    const slim = {
      generated: new Date().toISOString().slice(0, 10),
      mode: opt.fix ? 'fix (mismatches listed were fixed)' : 'check',
      unresolved: opt.fix ? 0 : nMis + report.missing.length + report.notInSrd.length + checks.unverified.length,
      ...report,
      mismatched: slimMis,
      decisions: { ...report.decisions, nonPdf: decisions.filter((d) => !['pdf', 'agree'].includes(d.how)).map((d) => ({ ...d, candidates: JSON.parse(JSON.stringify(d.candidates, (k, v) => cut(v))) })) },
      corrections: CORRECTIONS,
      srdTyposNotReproduced: SRD_TYPOS,
    };
    fs.writeFileSync(path.resolve(opt.report), `${JSON.stringify(slim, null, 1)}\n`);
  }
  if (!opt.fix && (nMis || report.missing.length || report.notInSrd.length || checks.unverified.length)) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error(err.stack ?? err.message);
    process.exitCode = 2;
  }
}
