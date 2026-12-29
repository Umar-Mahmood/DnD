// Turn a compendium stat block (server/modules/compendium/schema.js) into
// character-sheet data (public/js/modules/sheets-rules.js) so a spawned
// monster can get a linked NPC sheet (F-044): HP, AC, abilities, saves,
// skills and rollable attacks. Pure: no I/O.
//
// The sheet derives proficiency from level, so the level is chosen to give
// the monster's CR proficiency bonus (CR 0-4 +2 ... CR 17+ +6; the sheet tops
// out at level 20 = +6). Attacks keep the stat block's exact to-hit and damage:
// ability 'none', no proficiency, the printed bonus as the magic bonus and the
// damage dice with their modifier already included.

import { SKILLS, HIT_DICE, LIMITS, normalizeSheet } from '../../../public/js/modules/sheets-rules.js';

const ABILITIES = ['str', 'dex', 'con', 'int', 'wis', 'cha'];
const mod = (score) => Math.floor(((Number(score) || 10) - 10) / 2);

/** 5e proficiency bonus by challenge rating. */
export function crProficiency(crValue) {
  const cr = Number(crValue) || 0;
  return Math.max(2, Math.min(9, 2 + Math.floor((Math.max(1, Math.ceil(cr)) - 1) / 4)));
}

/** The lowest character level with that proficiency bonus (+2 -> 1, +3 -> 5, ...; at most 17). */
const levelForPb = (pb) => Math.min(17, 1 + (Math.min(6, pb) - 2) * 4);

/** Closest proficiency multiple (0, 1, 2) that explains a printed bonus. */
function profLevel(total, base, pb) {
  let best = 0;
  let bestDiff = Infinity;
  for (const lvl of [0, 1, 2]) {
    const diff = Math.abs(total - (base + lvl * pb));
    if (diff < bestDiff) {
      best = lvl;
      bestDiff = diff;
    }
  }
  return best;
}

const SKILL_KEY = Object.fromEntries(SKILLS.map((s) => [s.label.toLowerCase(), s]));

function attacksOf(monster) {
  const out = [];
  for (const action of monster.actions ?? []) {
    const a = action.attack;
    if (!a || out.length >= LIMITS.attacks) continue;
    const parts = (a.damage ?? []).filter((d) => d && d.dice);
    const damage = parts.map((d) => String(d.dice).replace(/\s+/g, '')).join('+');
    const types = [...new Set(parts.map((d) => d.type).filter(Boolean))].join('/');
    const range = /(reach|range) ([\d/]+ ?ft\.?)/i.exec(action.text ?? '');
    out.push({
      name: String(action.name ?? 'Attack').slice(0, 60),
      ability: 'none',
      prof: false,
      bonus: Math.max(-20, Math.min(20, Math.round(Number(a.bonus) || 0))),
      damage: damage.length <= 40 && /^[0-9d+\-]*$/i.test(damage) ? damage.toLowerCase() : '',
      damageMod: false,
      damageType: types.slice(0, 20),
      range: range ? `${range[1]} ${range[2]}`.slice(0, 30) : '',
      notes: String(action.text ?? '').slice(0, 200),
    });
  }
  return out;
}

const block = (title, entries) =>
  entries?.length ? `${title}\n${entries.map((e) => `• ${e.name}. ${e.text}`).join('\n')}` : '';

/**
 * Sheet data for one spawned monster.
 *   monster: compendium stat block; opts: { name?, hp? (rolled or average HP), color? }
 */
export function monsterSheetData(monster, { name, hp, color } = {}) {
  const m = monster ?? {};
  const pb = crProficiency(m.crValue);
  const abilities = Object.fromEntries(ABILITIES.map((k) => [k, Math.max(1, Math.min(30, Number(m.abilities?.[k]) || 10))]));
  const mods = Object.fromEntries(ABILITIES.map((k) => [k, mod(abilities[k])]));
  const saves = Object.fromEntries(ABILITIES.map((k) => [k, Number.isFinite(m.saves?.[k]) && profLevel(m.saves[k], mods[k], pb) > 0]));
  const skills = {};
  for (const [label, total] of Object.entries(m.skills ?? {})) {
    const s = SKILL_KEY[String(label).toLowerCase()];
    if (s && Number.isFinite(total)) skills[s.key] = profLevel(total, mods[s.ability], pb);
  }
  const hitDie = /d(\d+)/.exec(m.hitDice ?? '')?.[0];
  const maxHp = Math.max(1, Math.round(Number(hp ?? m.hp) || 1));
  const speed = Number(/\d+/.exec(m.speed ?? '')?.[0] ?? 30);
  const type = [m.size, m.type, m.subtype ? `(${m.subtype})` : ''].filter(Boolean).join(' ');

  const stat = [
    m.acNote ? `AC ${m.ac} (${m.acNote})` : '',
    m.hitDice ? `Hit dice ${m.hitDice}` : '',
    m.speed ? `Speed ${m.speed}` : '',
    m.senses ? `Senses ${m.senses}` : '',
    m.languages ? `Languages ${m.languages}` : '',
    m.vulnerabilities ? `Vulnerabilities ${m.vulnerabilities}` : '',
    m.resistances ? `Resistances ${m.resistances}` : '',
    m.immunities ? `Immunities ${m.immunities}` : '',
    m.conditionImmunities ? `Condition immunities ${m.conditionImmunities}` : '',
    `CR ${m.cr ?? '?'} (${m.xp ?? 0} XP)`,
  ].filter(Boolean);
  const features = [
    stat.join('\n'),
    block('Traits', m.traits),
    block('Actions', m.actions),
    block('Reactions', m.reactions),
    m.legendary ? [m.legendary.intro, block('Legendary actions', m.legendary.actions)].filter(Boolean).join('\n') : '',
  ]
    .filter(Boolean)
    .join('\n\n')
    .slice(0, 12000);

  return normalizeSheet({
    name: String(name || m.name || 'Monster').slice(0, 60),
    cls: `CR ${m.cr ?? '?'}`.slice(0, 40),
    species: type.slice(0, 40),
    alignment: String(m.alignment ?? '').slice(0, 30),
    level: levelForPb(pb),
    color: color,
    abilities,
    saves,
    skills,
    ac: Math.max(0, Math.min(99, Math.round(Number(m.ac) || 10))),
    hp: maxHp,
    hpMax: maxHp,
    speed: Number.isFinite(speed) ? speed : 30,
    hitDie: HIT_DICE.includes(hitDie) ? hitDie : 'd8',
    attacks: attacksOf(m),
    proficiencies: [m.languages ? `Languages: ${m.languages}` : '', m.senses ? `Senses: ${m.senses}` : ''].filter(Boolean).join('\n'),
    features,
    notes: 'NPC sheet created from the compendium (SRD 5.1, CC BY 4.0). It is deleted with its last token.',
  });
}
