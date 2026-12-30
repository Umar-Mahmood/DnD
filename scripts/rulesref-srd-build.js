#!/usr/bin/env node
// SRD 5.1 rules quick-reference build + audit (F-028 `rulesref`, F-071 GM screen).
//
// Builds public/js/modules/rulesref-srd.json (shipped to the browser: the
// search runs client-side, offline too) and an audit report
// server/modules/rulesref/srd-rules.audit.json from the official PDF only:
//
//   --raw   `pdftotext -raw SRD_CC_v5.1.pdf srd-raw.txt`  (content-stream order)
//   --pdf   `pdftotext SRD_CC_v5.1.pdf srd.txt`            (reading order)
//           https://media.wizards.com/2023/downloads/dnd/SRD_CC_v5.1.pdf
//           (sha256 2504d2a0abb0a4d491a939be4f17910a2dde0312570ab8d208080225ccf0a1f0)
// Download it into a scratch directory yourself; it is untrusted input and is
// only read as text here, never executed.
//
// How it works (the PDF is the only source; nothing is retyped by hand):
//   - every entry below (SECTIONS) names the heading it starts at, the heading
//     it ends before and, for repeated headings, an anchor heading to search
//     after. Its text is cut from the raw text (raw mode keeps the rules
//     chapters in their logical order, and keeps table rows on one line).
//   - lines without tabs are headings (sub-headings become `h` blocks),
//     indented lines start a paragraph, "•" lines are list items; page footers
//     are dropped; words split at a line-end hyphen are rejoined.
//   - tables are written as structured rows in this file and are CHECKED: the
//     table's cells must occur, in order, in the PDF lines the table occupies
//     (which are then cut from the prose). A single wrong number fails.
//   - every prose block is then checked against the OTHER extraction (reading
//     order): its text must occur there (presentation ignored: case,
//     punctuation, quotes, dashes), or at least 90% of its 6-word shingles must
//     (column and page breaks split some paragraphs).
//   - FIXES patch PDF typos; each is listed in the report as a decision.
// Anything that cannot be confirmed is "unresolved" and the build fails
// (exit 1) unless there are none.
//
// Usage:
//   node scripts/rulesref-srd-build.js --raw srd-raw.txt --pdf srd.txt [--out file] [--report file] [-v] [--draft]
//
// This work includes material taken from the System Reference Document 5.1
// ("SRD 5.1") by Wizards of the Coast LLC and available at
// https://dnd.wizards.com/resources/systems-reference-document. The SRD 5.1 is
// licensed under the Creative Commons Attribution 4.0 International License
// available at https://creativecommons.org/licenses/by/4.0/legalcode.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RULES_SCHEMA_VERSION, CATEGORIES, checkRules } from '../public/js/modules/rulesref-logic.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_OUT = path.join(ROOT, 'public/js/modules/rulesref-srd.json');
const DEFAULT_REPORT = path.join(ROOT, 'server/modules/rulesref/srd-rules.audit.json');

const ATTRIBUTION =
  'This work includes material taken from the System Reference Document 5.1 ("SRD 5.1") by Wizards of the Coast LLC and available at https://dnd.wizards.com/resources/systems-reference-document. The SRD 5.1 is licensed under the Creative Commons Attribution 4.0 International License available at https://creativecommons.org/licenses/by/4.0/legalcode.';

// ---------------------------------------------------------------- sections
// at: heading the entry starts at; to: heading it ends before; after: anchor
// heading to search from (default: the previous entry's start).
// tables: { id, caption, first, last, columns, rows } — `first`/`last` are the
// first and last PDF lines of the table (normalised text), cut from the prose.
// breaks: line starts that begin a new paragraph although not indented (sidebars).
// title defaults to `at`.
const C = (key, title, extra = {}) => ({ id: key, at: title, cat: 'conditions', ...extra });
const CONDITION_ORDER = ['Blinded', 'Charmed', 'Deafened', 'Exhaustion', 'Frightened', 'Grappled', 'Incapacitated', 'Invisible', 'Paralyzed', 'Petrified', 'Poisoned', 'Prone', 'Restrained', 'Stunned', 'Unconscious'];

const SECTIONS = [
  // ------------------------------------------------ ability checks & saves
  { id: 'advantage', at: 'Advantage and Disadvantage', to: 'Proficiency Bonus', after: 'Ability Scores and Modifiers', cat: 'checks', aliases: ['advantage', 'disadvantage', 'adv', 'dis'] },
  { id: 'proficiency-bonus', at: 'Proficiency Bonus', to: 'Ability Checks', cat: 'checks', aliases: ['proficiency', 'pb', 'expertise'] },
  {
    id: 'ability-checks', at: 'Ability Checks', to: 'Contests', cat: 'checks', aliases: ['dc', 'difficulty class', 'typical dcs', 'check'],
    tables: [{ id: 'dc', caption: 'Typical Difficulty Classes', first: 'Typical Difficulty Classes', last: 'Nearly impossible 30', columns: ['Task Difficulty', 'DC'],
      rows: [['Very easy', '5'], ['Easy', '10'], ['Medium', '15'], ['Hard', '20'], ['Very hard', '25'], ['Nearly impossible', '30']] }],
  },
  { id: 'contests', at: 'Contests', to: 'Skills', cat: 'checks', aliases: ['contest', 'opposed check'] },
  { id: 'skills', at: 'Skills', to: 'Passive Checks', cat: 'checks', aliases: ['skill list', 'athletics', 'acrobatics', 'stealth', 'arcana', 'history', 'investigation', 'nature', 'religion', 'insight', 'medicine', 'perception', 'survival', 'deception', 'intimidation', 'performance', 'persuasion', 'sleight of hand', 'animal handling'] },
  { id: 'passive-checks', at: 'Passive Checks', to: 'Working Together', cat: 'checks', aliases: ['passive perception', 'passive score', 'passive insight', 'passive investigation'] },
  { id: 'working-together', at: 'Working Together', to: 'Using Each Ability', cat: 'checks', aliases: ['help', 'group checks', 'group check'] },
  { id: 'lifting-carrying', at: 'Lifting and Carrying', to: 'Dexterity', after: 'Strength Checks', cat: 'checks', aliases: ['carrying capacity', 'encumbrance', 'push drag lift', 'encumbered'] },
  { id: 'hiding', at: 'Hiding', to: 'Constitution', after: 'Dexterity Checks', cat: 'checks', aliases: ['hide', 'stealth', 'unseen', 'passive perception'] },
  { id: 'saving-throws', at: 'Saving Throws', to: 'Time', after: 'Charisma Checks', cat: 'checks', aliases: ['save', 'saves', 'saving throw'] },

  // ------------------------------------------------ adventuring
  {
    id: 'travel-pace', at: 'Travel Pace', to: 'Difficult Terrain', after: 'Movement', cat: 'adventuring', aliases: ['travel', 'forced march', 'pace', 'overland', 'miles per day'],
    tables: [{ id: 'travel', caption: 'Travel Pace', first: 'Travel Pace', last: 'Able to use stealth', columns: ['Pace', 'Minute', 'Hour', 'Day', 'Effect'],
      rows: [['Fast', '400 feet', '4 miles', '30 miles', '−5 penalty to passive Wisdom (Perception) scores'], ['Normal', '300 feet', '3 miles', '24 miles', '—'], ['Slow', '200 feet', '2 miles', '18 miles', 'Able to use stealth']] }],
    lastTable: true,
  },
  { id: 'difficult-terrain-travel', title: 'Difficult Terrain (travel)', at: 'Difficult Terrain', to: 'Special Types of Movement', cat: 'adventuring', aliases: ['difficult terrain', 'half speed'] },
  { id: 'climbing-swimming', at: 'Climbing, Swimming, and Crawling', to: 'Jumping', cat: 'adventuring', aliases: ['climb', 'swim', 'crawl', 'climbing', 'swimming', 'crawling'] },
  { id: 'jumping', at: 'Jumping', to: 'The Environment', cat: 'adventuring', aliases: ['jump', 'long jump', 'high jump'] },
  { id: 'falling', at: 'Falling', to: 'Suffocating', cat: 'adventuring', aliases: ['fall', 'fall damage', 'falling damage'] },
  { id: 'suffocating', at: 'Suffocating', to: 'Vision and Light', cat: 'adventuring', aliases: ['hold breath', 'breath', 'drowning', 'choking', 'suffocation'] },
  { id: 'vision-and-light', at: 'Vision and Light', to: 'Blindsight', cat: 'adventuring', aliases: ['light', 'darkness', 'dim light', 'bright light', 'lightly obscured', 'heavily obscured', 'obscured', 'vision'] },
  { id: 'blindsight', at: 'Blindsight', to: 'Darkvision', cat: 'adventuring', aliases: ['senses'] },
  { id: 'darkvision', at: 'Darkvision', to: 'Truesight', cat: 'adventuring', aliases: ['senses', 'see in the dark'] },
  { id: 'truesight', at: 'Truesight', to: 'Food and Water', cat: 'adventuring', aliases: ['senses'] },
  { id: 'food-and-water', at: 'Food and Water', to: 'Interacting with Objects', cat: 'adventuring', aliases: ['food', 'water', 'starvation', 'thirst', 'rations'] },
  { id: 'interacting-objects', title: 'Interacting with Objects', at: 'Interacting with Objects', to: 'Resting', cat: 'adventuring', aliases: ['break door', 'object'] },
  { id: 'resting', at: 'Resting', to: 'Short Rest', cat: 'adventuring', aliases: ['rest'] },
  { id: 'short-rest', at: 'Short Rest', to: 'Long Rest', cat: 'adventuring', aliases: ['hit dice', 'short rest', 'spend hit dice'] },
  { id: 'long-rest', at: 'Long Rest', to: 'Between Adventures', cat: 'adventuring', aliases: ['long rest', 'sleep', 'regain hit dice'] },

  // ------------------------------------------------ combat
  { id: 'combat-step-by-step', at: 'Combat Step by Step', to: 'Surprise', after: 'The Order of Combat', cat: 'combat', aliases: ['round', 'combat order', 'order of combat'] },
  { id: 'surprise', at: 'Surprise', to: 'Initiative', cat: 'combat', aliases: ['surprised', 'ambush'] },
  { id: 'initiative', at: 'Initiative', to: 'Your Turn', cat: 'combat', aliases: ['init', 'turn order'] },
  { id: 'your-turn', at: 'Your Turn', to: 'Bonus Actions', cat: 'combat', aliases: ['turn', 'action economy'] },
  { id: 'bonus-actions', at: 'Bonus Actions', to: 'Other Activity on Your Turn', cat: 'combat', aliases: ['bonus action', 'ba'] },
  { id: 'other-activity', at: 'Other Activity on Your Turn', to: 'Reactions', cat: 'combat', aliases: ['free action', 'object interaction', 'communicate'] },
  { id: 'reactions', at: 'Reactions', to: 'Movement and Position', cat: 'combat', aliases: ['reaction'] },
  { id: 'movement-and-position', at: 'Movement and Position', to: 'Difficult Terrain', cat: 'combat', aliases: ['movement', 'move', 'breaking up your move', 'speed', 'moving between attacks', 'using different speeds'] },
  { id: 'difficult-terrain', at: 'Difficult Terrain', to: 'Being Prone', cat: 'combat', aliases: ['difficult terrain', 'rough terrain'] },
  { id: 'being-prone', at: 'Being Prone', to: 'Interacting with Objects Around You', cat: 'combat', aliases: ['prone', 'drop prone', 'stand up', 'standing up'] },
  { id: 'objects-around-you', at: 'Interacting with Objects Around You', to: 'Moving Around Other Creatures', cat: 'combat', aliases: ['draw weapon', 'open door', 'free object interaction'] },
  { id: 'moving-around-creatures', at: 'Moving Around Other Creatures', to: 'Flying Movement', cat: 'combat', aliases: ['move through', 'hostile creature space', 'ally space'] },
  { id: 'flying-movement', at: 'Flying Movement', to: 'Creature Size', cat: 'combat', aliases: ['fly', 'flying', 'hover'] },
  {
    id: 'creature-size', at: 'Creature Size', to: 'Squeezing into a Smaller Space', cat: 'combat', aliases: ['size', 'space', 'tiny', 'small', 'medium', 'large', 'huge', 'gargantuan', 'size categories'],
    tables: [{ id: 'size', caption: 'Size Categories', first: 'Size Categories', last: 'Gargantuan 20 by 20 ft. or larger', columns: ['Size', 'Space'],
      rows: [['Tiny', '2½ by 2½ ft.'], ['Small', '5 by 5 ft.'], ['Medium', '5 by 5 ft.'], ['Large', '10 by 10 ft.'], ['Huge', '15 by 15 ft.'], ['Gargantuan', '20 by 20 ft. or larger']] }],
  },
  { id: 'squeezing', at: 'Squeezing into a Smaller Space', to: 'Actions in Combat', cat: 'combat', aliases: ['squeeze', 'squeezing'] },
  { id: 'actions-in-combat', at: 'Actions in Combat', to: 'Attack', cat: 'actions', aliases: ['actions', 'action list', 'improvise an action'] },
  { id: 'attack-action', title: 'Attack (action)', at: 'Attack', to: 'Cast a Spell', cat: 'actions', aliases: ['attack action', 'extra attack'] },
  { id: 'cast-a-spell', title: 'Cast a Spell (action)', at: 'Cast a Spell', to: 'Dash', cat: 'actions', aliases: ['cast'] },
  { id: 'dash', title: 'Dash', at: 'Dash', to: 'Disengage', cat: 'actions', aliases: ['dash action', 'run'] },
  { id: 'disengage', title: 'Disengage', at: 'Disengage', to: 'Dodge', cat: 'actions', aliases: ['disengage action', 'withdraw'] },
  { id: 'dodge', title: 'Dodge', at: 'Dodge', to: 'Help', cat: 'actions', aliases: ['dodge action'] },
  { id: 'help', title: 'Help', at: 'Help', to: 'Hide', cat: 'actions', aliases: ['help action', 'aid', 'assist'] },
  { id: 'hide', title: 'Hide (action)', at: 'Hide', to: 'Ready', cat: 'actions', aliases: ['hide action'] },
  { id: 'ready', title: 'Ready', at: 'Ready', to: 'Search', cat: 'actions', aliases: ['ready action', 'readied action', 'trigger', 'hold action'] },
  { id: 'search', title: 'Search', at: 'Search', to: 'Use an Object', cat: 'actions', aliases: ['search action'] },
  { id: 'use-an-object', title: 'Use an Object', at: 'Use an Object', to: 'Making an Attack', cat: 'actions', aliases: ['use object', 'potion'] },
  { id: 'making-an-attack', at: 'Making an Attack', to: 'Attack Rolls', cat: 'combat', aliases: ['attack'] },
  { id: 'attack-rolls', at: 'Attack Rolls', to: 'Unseen Attackers and Targets', cat: 'combat', aliases: ['to hit', 'natural 20', 'natural 1', 'rolling 1 or 20', 'crit', 'attack roll', 'modifiers to the roll'] },
  { id: 'unseen-attackers', at: 'Unseen Attackers and Targets', to: 'Ranged Attacks', cat: 'combat', aliases: ['unseen', 'invisible attacker', 'hidden attacker', 'attacking blind'] },
  { id: 'ranged-attacks', at: 'Ranged Attacks', to: 'Melee Attacks', cat: 'combat', aliases: ['range', 'long range', 'ranged attack in melee', 'close combat'] },
  { id: 'melee-attacks', at: 'Melee Attacks', to: 'Opportunity Attacks', cat: 'combat', aliases: ['reach', 'unarmed strike', 'melee'] },
  { id: 'opportunity-attacks', at: 'Opportunity Attacks', to: 'Two-Weapon Fighting', cat: 'combat', aliases: ['opportunity attack', 'aoo', 'oa', 'attack of opportunity', 'provoke'] },
  { id: 'two-weapon-fighting', at: 'Two-Weapon Fighting', to: 'Grappling', after: 'Opportunity Attacks', cat: 'combat', aliases: ['dual wield', 'twf', 'offhand', 'off-hand', 'light weapon'] },
  { id: 'grappling', at: 'Grappling', to: 'Shoving a Creature', cat: 'combat', aliases: ['grapple', 'escape grapple', 'escape', 'moving a grappled creature', 'contests in combat'] },
  { id: 'shoving', title: 'Shoving a Creature', at: 'Shoving a Creature', to: 'Cover', cat: 'combat', aliases: ['shove', 'push', 'knock prone'] },
  {
    id: 'cover', at: 'Cover', to: 'Damage and Healing', cat: 'combat', aliases: ['half cover', 'three-quarters cover', 'total cover', 'behind cover'],
  },
  { id: 'hit-points', title: 'Hit Points', at: 'Damage and Healing', to: 'Damage Rolls', cat: 'combat', aliases: ['hp', 'hit point maximum', 'damage and healing'] },
  { id: 'damage-rolls', at: 'Damage Rolls', to: 'Critical Hits', cat: 'combat', aliases: ['damage', 'damage roll'] },
  { id: 'critical-hits', at: 'Critical Hits', to: 'Damage Types', cat: 'combat', aliases: ['crit', 'critical', 'critical hit', 'natural 20'] },
  { id: 'damage-types', at: 'Damage Types', to: 'Damage Resistance and Vulnerability', cat: 'combat', aliases: ['acid', 'bludgeoning', 'cold', 'fire', 'force', 'lightning', 'necrotic', 'piercing', 'poison', 'psychic', 'radiant', 'slashing', 'thunder'] },
  { id: 'resistance-vulnerability', title: 'Damage Resistance and Vulnerability', at: 'Damage Resistance and Vulnerability', to: 'Healing', cat: 'combat', aliases: ['resistance', 'vulnerability', 'immunity', 'resist', 'vulnerable', 'immune'] },
  { id: 'healing', at: 'Healing', to: 'Dropping to 0 Hit Points', cat: 'combat', aliases: ['heal', 'regain hit points'] },
  { id: 'dropping-to-0', title: 'Dropping to 0 Hit Points', at: 'Dropping to 0 Hit Points', to: 'Death Saving Throws', cat: 'combat', aliases: ['0 hp', 'zero hit points', 'instant death', 'massive damage', 'falling unconscious', 'down', 'dying'] },
  { id: 'death-saves', title: 'Death Saving Throws', at: 'Death Saving Throws', to: 'Stabilizing a Creature', cat: 'combat', aliases: ['death save', 'death saves', 'death saving throw', 'dying'] },
  { id: 'stabilizing', title: 'Stabilizing a Creature', at: 'Stabilizing a Creature', to: 'Monsters and Death', cat: 'combat', aliases: ['stabilize', 'stable', 'medicine check', 'spare the dying'] },
  { id: 'monsters-and-death', at: 'Monsters and Death', to: 'Knocking a Creature Out', cat: 'combat', aliases: ['monster death'] },
  { id: 'knocking-out', title: 'Knocking a Creature Out', at: 'Knocking a Creature Out', to: 'Temporary Hit Points', cat: 'combat', aliases: ['knock out', 'nonlethal', 'non-lethal', 'subdue'] },
  { id: 'temporary-hit-points', at: 'Temporary Hit Points', to: 'Mounted Combat', cat: 'combat', aliases: ['temp hp', 'thp', 'temporary hp'] },
  { id: 'mounted-combat', at: 'Mounted Combat', to: 'Underwater Combat', cat: 'combat', aliases: ['mount', 'mounted', 'riding', 'dismount', 'controlling a mount', 'horse'] },
  { id: 'underwater-combat', at: 'Underwater Combat', to: 'Spellcasting', cat: 'combat', aliases: ['underwater', 'swimming combat', 'water'] },

  // ------------------------------------------------ spellcasting
  { id: 'spell-slots', at: 'Spell Slots', to: 'Cantrips', after: 'Known and Prepared Spells', cat: 'spellcasting', aliases: ['slots', 'upcast', 'higher level', 'casting in armor', 'spell slot'] },
  { id: 'cantrips', at: 'Cantrips', to: 'Rituals', cat: 'spellcasting', aliases: ['cantrip'] },
  { id: 'rituals', at: 'Rituals', to: 'Casting a Spell', cat: 'spellcasting', aliases: ['ritual', 'ritual casting'] },
  { id: 'casting-time', at: 'Casting Time', to: 'Range', cat: 'spellcasting', aliases: ['bonus action spell', 'bonus action spells', 'reaction spell', 'longer casting times'] },
  { id: 'spell-range', title: 'Range (spells)', at: 'Range', to: 'Components', cat: 'spellcasting', aliases: ['spell range', 'self', 'touch'] },
  { id: 'components', at: 'Components', to: 'Duration', cat: 'spellcasting', aliases: ['verbal', 'somatic', 'material', 'v s m', 'component pouch', 'focus', 'spellcasting focus'] },
  { id: 'duration', title: 'Duration (spells)', at: 'Duration', to: 'Concentration', cat: 'spellcasting', aliases: ['spell duration', 'instantaneous'] },
  { id: 'concentration', at: 'Concentration', to: 'Targets', cat: 'spellcasting', aliases: ['concentrate', 'concentration check', 'lose concentration'] },
  { id: 'targets', title: 'Targets (spells)', at: 'Targets', to: 'Areas of Effect', cat: 'spellcasting', aliases: ['clear path', 'target yourself', 'line of effect'] },
  { id: 'areas-of-effect', at: 'Areas of Effect', to: 'Saving Throws', cat: 'spellcasting', aliases: ['aoe', 'area', 'cone', 'cube', 'cylinder', 'line', 'sphere', 'template'] },
  { id: 'spell-saving-throws', title: 'Spell Saving Throws', at: 'Saving Throws', to: 'Attack Rolls', cat: 'spellcasting', aliases: ['spell save dc', 'save dc', 'spell dc'] },
  { id: 'spell-attack-rolls', title: 'Spell Attack Rolls', at: 'Attack Rolls', to: 'The Schools of Magic', cat: 'spellcasting', aliases: ['spell attack', 'spell attack bonus'] },
  { id: 'combining-magical-effects', at: 'Combining Magical Effects', to: 'Spell Lists', cat: 'spellcasting', aliases: ['stacking', 'stack', 'same spell twice'] },

  // ------------------------------------------------ GM: traps & objects
  {
    id: 'traps', at: 'Traps', to: 'Sample Traps', after: 'Zone of Truth', cat: 'gm', aliases: ['trap', 'trap dc', 'damage severity', 'improvised damage', 'setback', 'dangerous', 'deadly', 'complex traps'],
    tables: [
      { id: 'trap-dcs', caption: 'Trap Save DCs and Attack Bonuses', first: 'Trap Save DCs and Attack Bonuses', last: 'Deadly 16–20 +9 to +12', columns: ['Trap Danger', 'Save DC', 'Attack Bonus'],
        rows: [['Setback', '10–11', '+3 to +5'], ['Dangerous', '12–15', '+6 to +8'], ['Deadly', '16–20', '+9 to +12']] },
      { id: 'damage-severity', caption: 'Damage Severity by Level', first: 'Damage Severity by Level', last: '17th–20th 10d10 18d10 24d10', columns: ['Character Level', 'Setback', 'Dangerous', 'Deadly'],
        rows: [['1st–4th', '1d10', '2d10', '4d10'], ['5th–10th', '2d10', '4d10', '10d10'], ['11th–16th', '4d10', '10d10', '18d10'], ['17th–20th', '10d10', '18d10', '24d10']] },
    ],
  },
  {
    id: 'objects', at: 'Objects', to: 'Poisons', after: 'Madness Effects', cat: 'gm', aliases: ['object ac', 'object hp', 'object hit points', 'break', 'damage threshold', 'destroy object'],
    tables: [
      { id: 'object-ac', caption: 'Object Armor Class', first: 'Object Armor Class', last: 'Adamantine 23', columns: ['Substance', 'AC'],
        rows: [['Cloth, paper, rope', '11'], ['Crystal, glass, ice', '13'], ['Wood, bone', '15'], ['Stone', '17'], ['Iron, steel', '19'], ['Mithral', '21'], ['Adamantine', '23']] },
      { id: 'object-hp', caption: 'Object Hit Points', first: 'Object Hit Points', last: 'Large (cart, 10-ft.-by-10-ft. window) 5 (1d10) 27 (5d10)', columns: ['Size', 'Fragile', 'Resilient'],
        rows: [['Tiny (bottle, lock)', '2 (1d4)', '5 (2d4)'], ['Small (chest, lute)', '3 (1d6)', '10 (3d6)'], ['Medium (barrel, chandelier)', '4 (1d8)', '18 (4d8)'], ['Large (cart, 10-ft.-by-10-ft. window)', '5 (1d10)', '27 (5d10)']] },
    ],
  },

  // ------------------------------------------------ conditions (Appendix PH-A)
  { id: 'conditions', title: 'Conditions', at: 'Conditions', to: 'Blinded', after: 'Appendix PH-A:', cat: 'conditions', aliases: ['condition', 'status'] },
  ...CONDITION_ORDER.map((name, i) => C(name.toLowerCase(), name, {
    to: CONDITION_ORDER[i + 1] ?? 'Appendix PH-B:',
    ...(name === 'Exhaustion'
      ? {
          aliases: ['exhausted', 'fatigue', 'exhaustion levels'],
          breaks: ['If an already exhausted', 'A creature suffers the effect', 'An effect that removes exhaustion', 'Finishing a long rest reduces'],
          tables: [{ id: 'exhaustion', caption: 'Exhaustion', captionIsHeading: true, first: 'Level Effect', last: '6 Death', columns: ['Level', 'Effect'],
            rows: [['1', 'Disadvantage on ability checks'], ['2', 'Speed halved'], ['3', 'Disadvantage on attack rolls and saving throws'], ['4', 'Hit point maximum halved'], ['5', 'Speed reduced to 0'], ['6', 'Death']] }],
        }
      : {}),
  })),
];

// Text fixes: [section id, from, to, reason]. Each must match exactly once.
const FIXES = [
  ['grappled', 'thunder-wave spell', 'thunderwave spell', 'PDF typo: the spell is "thunderwave" (one word everywhere else in the SRD)'],
  ['unconscious', 'unaware of its surroundings', 'unaware of its surroundings.', 'PDF bullet lacks its full stop'],
];

// Paragraphs with run-in titles ("Forced March. The Travel Pace table…") get a
// `lead`: the bold run-in as printed. Only Title Case phrases of up to 6 words.
const RUN_IN = /^((?:[A-Z][\w’'()-]*)(?: (?:[A-Z][\w’'()-]*|of|and|or|the|a|an|in|to|with|on|at|by|for|into|out|vs\.)){0,6}\.) (?=[A-Z0-9“(])/;
const NOT_RUN_IN = new Set(['Yes.', 'No.', 'Thus.', 'Otherwise.', 'However.', 'Similarly.', 'Finally.']);

// ---------------------------------------------------------------- text utils
export const cleanLine = (s) =>
  String(s)
    .replace(/[\t\r ]+/g, ' ')
    .replace(/-?[­‐‑]+/g, '-')
    .replace(/ʼ/g, '’')
    .replace(/\u0336/g, '—') // the PDF sets some em dashes as a combining long stroke
    .replace(/ +/g, ' ')
    .trim();
/** Presentation-insensitive form for comparing text from different extractions. */
export const cmp = (s) =>
  String(s)
    .toLowerCase()
    .replace(/[’‘ʼ']/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[­‐‑‒–—−-]/g, '')
    .replace(/[^a-z0-9½+%/ ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const FOOTER = /^System Reference Document 5\.1(?: \d+)?$/;
const isHeadingRaw = (raw) => {
  if (raw.includes('\t')) return false;
  const t = cleanLine(raw);
  if (!t || FOOTER.test(t) || /^\d+$/.test(t)) return false;
  if (/^[a-z•]/.test(t) || /[.,;]$/.test(t)) return false;
  return true;
};

function args(argv) {
  const out = { v: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-v') out.v = true;
    else if (a === '--draft') out.draft = true; // write the data even with unresolved items (debugging only)
    else if (a.startsWith('--')) out[a.slice(2)] = argv[++i];
  }
  return out;
}

// ---------------------------------------------------------------- tables
/**
 * Why a hand-structured table does not match the PDF lines it was cut from
 * (null when it matches). Raw mode prints a table row by row, so the rows,
 * joined in order, must be ONE contiguous run of the region's text: a wrong,
 * missing, extra or swapped cell breaks it. Column headers and the caption
 * must occur as phrases too.
 */
export function tableProblem(table, regionText) {
  const hay = ` ${cmp(regionText)} `;
  const body = cmp(table.rows.map((r) => r.join(' ')).join(' '));
  if (!hay.includes(` ${body} `)) {
    // Name the first row that is off, for the report.
    let run = '';
    for (const row of table.rows) {
      run = cmp(`${run} ${row.join(' ')}`);
      if (!hay.includes(` ${run}`)) return `rows differ from the PDF from: ${row.join(' | ')}`;
    }
    return 'rows differ from the PDF';
  }
  for (const c of table.columns) if (!hay.includes(` ${cmp(c)} `)) return `column "${c}" not in the PDF table`;
  if (!table.captionIsHeading && !hay.includes(` ${cmp(table.caption)} `)) return `caption "${table.caption}" not in the PDF`;
  return null;
}

// ---------------------------------------------------------------- build
export function build({ rawText, pdfText, verbose = false }) {
  const rawLines = rawText.split('\n');
  // Headings: merge two-line headings ("Advantage and" / "Disadvantage").
  const lines = [];
  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i];
    let heading = isHeadingRaw(raw);
    let text = cleanLine(raw);
    if (heading && /\b(?:and|of|the|Using Ability)$/.test(text) && i + 1 < rawLines.length && isHeadingRaw(rawLines[i + 1])) {
      text = `${text} ${cleanLine(rawLines[++i])}`;
    }
    const indented = /^\t/.test(raw) || /^ ? {2,}/.test(raw.replace(/\t/g, ''));
    lines.push({ text, heading, indented, n: i + 1 });
  }
  const headingIndex = (name, from) => {
    for (let i = from; i < lines.length; i++) if (lines[i].heading && lines[i].text === name) return i;
    return -1;
  };

  // The reading-order text as one string: footers and page numbers dropped,
  // words split at a line-end hyphen or dash rejoined (as the raw cut does).
  const joinLines = (list) => list.map(cleanLine).filter((t) => t && !FOOTER.test(t) && !/^\d+$/.test(t)).reduce((acc, t) => (/[-—]$/.test(acc) ? acc + t : `${acc} ${t}`), '');
  const pdfCmp = cmp(joinLines(pdfText.split('\n')));
  const pdfShingles = pdfCmp; // substring checks
  const rawCmp = cmp(rawLines.map(cleanLine).join(' '));

  const decisions = [];
  const unresolved = [];
  const stats = { sections: 0, blocks: 0, tables: 0, exact: 0, shingle: 0, fixes: 0 };

  function verifyProse(id, text) {
    const n = cmp(text);
    if (!n) return true;
    if (pdfShingles.includes(n)) {
      stats.exact++;
      return true;
    }
    const w = n.split(' ');
    if (w.length >= 6) {
      let hit = 0;
      let tot = 0;
      for (let i = 0; i + 6 <= w.length; i += 2) {
        tot++;
        if (pdfShingles.includes(w.slice(i, i + 6).join(' '))) hit++;
      }
      if (hit / tot >= 0.9) {
        stats.shingle++;
        return true;
      }
    }
    unresolved.push({ section: id, field: 'text', msg: `not found in the reading-order extraction: "${text.slice(0, 90)}…"` });
    return false;
  }

  function verifyTable(id, table, regionText) {
    const problem = tableProblem(table, regionText);
    if (problem) unresolved.push({ section: id, field: `table ${table.id}`, msg: problem });
    return !problem;
  }

  const out = [];
  let cursor = 0;
  for (const spec of SECTIONS) {
    const from = spec.after ? headingIndex(spec.after, cursor) : cursor;
    if (from < 0) {
      unresolved.push({ section: spec.id, field: 'location', msg: `anchor "${spec.after}" not found` });
      continue;
    }
    const start = headingIndex(spec.at, from);
    const end = start < 0 ? -1 : headingIndex(spec.to, start + 1);
    if (start < 0 || end < 0) {
      unresolved.push({ section: spec.id, field: 'location', msg: `heading "${start < 0 ? spec.at : spec.to}" not found` });
      continue;
    }
    cursor = start;
    const body = lines.slice(start + 1, end);

    // Tables: cut their lines and remember where they go.
    const cutAt = new Map(); // body index -> table
    const cut = new Set();
    for (const t of spec.tables ?? []) {
      const a = body.findIndex((l) => l.text === t.first);
      let b = t.last === null ? -1 : body.findIndex((l, i) => i > a && l.text === t.last);
      if (t.last === null && a >= 0) {
        // Table runs to the end of the section (minus the footer).
        b = body.length - 1;
        while (b > a && FOOTER.test(body[b].text)) b--;
      }
      if (a < 0 || b < 0) {
        unresolved.push({ section: spec.id, field: `table ${t.id}`, msg: `table lines "${t.first}" … "${t.last}" not found` });
        continue;
      }
      const region = body.slice(a, b + 1).map((l) => l.text).join(' ');
      if (verifyTable(spec.id, t, region)) stats.tables++;
      for (let i = a; i <= b; i++) cut.add(i);
      cutAt.set(a, t);
    }

    const blocks = [];
    let cur = null;
    const flush = () => {
      if (cur && cur.text) blocks.push(cur);
      cur = null;
    };
    const append = (text) => {
      if (!cur.text) cur.text = text;
      else if (/[-—]$/.test(cur.text) && !/ [-—]$/.test(cur.text)) cur.text += text;
      else cur.text += ` ${text}`;
    };
    body.forEach((l, i) => {
      if (cutAt.has(i)) {
        flush();
        const t = cutAt.get(i);
        blocks.push({ t: 'table', id: t.id, caption: t.caption, columns: t.columns, rows: t.rows });
        return;
      }
      if (cut.has(i) || !l.text || FOOTER.test(l.text) || /^\d+$/.test(l.text)) return;
      if (l.heading) {
        flush();
        blocks.push({ t: 'h', text: l.text });
        return;
      }
      if (l.text.startsWith('•') || /^\d\. [A-Z]/.test(l.text)) {
        // Bullets and numbered steps ("1. Determine surprise.") are list items.
        flush();
        cur = { t: 'li', text: '' };
        append(l.text.replace(/^•\s*/, ''));
        return;
      }
      const forced = (spec.breaks ?? []).some((b) => l.text.startsWith(b));
      if (!cur || l.indented || forced) {
        flush();
        cur = { t: 'p', text: '' };
      }
      append(l.text);
    });
    flush();

    // Fixes.
    for (const [sid, a, b, why] of FIXES) {
      if (sid !== spec.id) continue;
      const hits = blocks.filter((bl) => bl.text?.includes(a));
      if (hits.length !== 1) {
        unresolved.push({ section: spec.id, field: 'fix', msg: `fix "${a}" matched ${hits.length} blocks` });
        continue;
      }
      hits[0].text = hits[0].text.replace(a, b);
      stats.fixes++;
      decisions.push({ section: spec.id, field: 'text', msg: `FIXES: "${a}" -> "${b}" (${why})` });
    }

    // Verify prose against the other extraction; mark run-in leads.
    for (const bl of blocks) {
      if (bl.t === 'table') continue;
      stats.blocks++;
      const fixed = FIXES.find(([sid, , b]) => sid === spec.id && bl.text.includes(b));
      verifyProse(spec.id, fixed ? bl.text.replace(fixed[2], fixed[1]) : bl.text);
      if (bl.t === 'p') {
        const m = RUN_IN.exec(bl.text);
        if (m && !NOT_RUN_IN.has(m[1]) && m[1].split(' ').length <= 7) bl.lead = m[1];
      }
    }
    if (!blocks.some((b) => b.t !== 'h')) unresolved.push({ section: spec.id, field: 'text', msg: 'empty section' });
    if (!rawCmp.includes(cmp(spec.at))) unresolved.push({ section: spec.id, field: 'title', msg: 'heading not in PDF' });

    stats.sections++;
    const entry = { id: spec.id, title: spec.title ?? spec.at, cat: spec.cat, aliases: spec.aliases ?? [], page: pageOf(rawLines, lines[start].n), blocks };
    out.push(entry);
    if (verbose) console.error(`${entry.id} (${entry.title}) p.${entry.page}: ${blocks.length} blocks`);
  }

  const data = {
    format: 'rollhaven-srd-rules',
    schemaVersion: RULES_SCHEMA_VERSION,
    source: 'System Reference Document 5.1',
    license: 'CC-BY-4.0',
    attribution: ATTRIBUTION,
    categories: CATEGORIES,
    sections: out,
  };
  const problems = checkRules(data);
  for (const p of problems) unresolved.push({ section: '-', field: 'schema', msg: p });
  const report = {
    generated: new Date().toISOString(),
    counts: { sections: out.length, ...stats, decisions: decisions.length, unresolved: unresolved.length },
    decisions,
    unresolved,
  };
  return { data, report };
}

/** PDF page of a raw line: the next footer "System Reference Document 5.1 N" names it. */
function pageOf(rawLines, n) {
  for (let i = n; i < rawLines.length && i < n + 400; i++) {
    const m = /^System Reference Document 5\.1 (\d+)$/.exec(cleanLine(rawLines[i]));
    if (m) return Number(m[1]);
  }
  return null;
}

// ---------------------------------------------------------------- main
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = args(process.argv.slice(2));
  if (!a.raw || !a.pdf) {
    console.error('Usage: node scripts/rulesref-srd-build.js --raw srd-raw.txt --pdf srd.txt [--out file] [--report file] [-v]');
    process.exit(2);
  }
  const { data, report } = build({ rawText: fs.readFileSync(a.raw, 'utf8'), pdfText: fs.readFileSync(a.pdf, 'utf8'), verbose: a.v });
  const outFile = a.out ?? DEFAULT_OUT;
  const reportFile = a.report ?? DEFAULT_REPORT;
  fs.writeFileSync(reportFile, `${JSON.stringify(report, null, 1)}\n`);
  console.log(JSON.stringify(report.counts));
  for (const u of report.unresolved) console.log(`UNRESOLVED ${u.section} ${u.field}: ${u.msg}`);
  if (report.unresolved.length && !a.draft) process.exit(1);
  fs.writeFileSync(outFile, `${JSON.stringify(data)}\n`);
  console.log(`wrote ${path.relative(ROOT, outFile)} (${fs.statSync(outFile).size} bytes)`);
}
