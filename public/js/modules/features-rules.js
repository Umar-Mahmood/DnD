// SRD 5.1 class features (F-068): pure rules shared by the server module
// (server/modules/features, authoritative), the client (features.js: buttons,
// previews) and tests. No DOM, no I/O. A helper of features.js; NOT listed in
// index.json.
//
// What lives here: the feature catalogue (who gets what at which class level,
// its action-economy slot and its resource), the numbers (rage damage, sneak
// attack dice, martial arts die, smite dice, wild shape limits, metamagic and
// invocation counts, font of magic costs...) and eligibility checks. Condition
// rules are NOT here: they come from services.combat.conditions
// (conditions-rules.js, F-067). Resource maxima and recharge come from
// sheets-build.js resourcesFor (F-033); features only spend them.

import { abilityMod, profBonus, classesOf, CLASSES, SPELL_LEVELS } from './sheets-rules.js';

export const CARD = 'feature';
export const NS = 'features';
const KEY = (s) => String(s ?? '').trim().toLowerCase();

// ------------------------------------------------------------ class levels

/** Word in each SRD subclass name that identifies it (sheets may hold free text). */
const SUBCLASS_WORD = {
  barbarian: 'berserker',
  bard: 'lore',
  cleric: 'life',
  druid: 'land',
  fighter: 'champion',
  monk: 'open hand',
  paladin: 'devotion',
  ranger: 'hunter',
  rogue: 'thief',
  sorcerer: 'draconic',
  warlock: 'fiend',
  wizard: 'evocation',
};

/**
 * Class levels of a sheet: { levels: { barbarian: 3, ... }, sub: { barbarian: true (SRD subclass) }, total }.
 * Unknown (non-SRD) class names are ignored.
 */
export function classLevels(d) {
  const levels = {};
  const sub = {};
  for (const c of classesOf(d)) {
    const info = CLASSES.find((x) => KEY(x.name) === KEY(c.name));
    if (!info) continue;
    const k = KEY(info.name);
    levels[k] = (levels[k] ?? 0) + Math.max(1, Math.min(20, Number(c.level) || 1));
    if (c.subclass && KEY(c.subclass).includes(SUBCLASS_WORD[k])) sub[k] = true;
  }
  return { levels, sub, total: Math.max(1, Math.min(20, Number(d.level) || 1)) };
}

// ------------------------------------------------------------------ numbers

export const rageDamage = (L) => (L >= 16 ? 4 : L >= 9 ? 3 : 2);
export const sneakAttackDice = (L) => `${Math.ceil(Math.max(1, L) / 2)}d6`;
export const martialArtsDie = (L) => (L >= 17 ? 'd10' : L >= 11 ? 'd8' : L >= 5 ? 'd6' : 'd4');
export const bardicDie = (L) => (L >= 15 ? 'd12' : L >= 10 ? 'd10' : L >= 5 ? 'd8' : 'd6');
export const brutalCriticalDice = (L) => (L >= 17 ? 3 : L >= 13 ? 2 : L >= 9 ? 1 : 0);
export const divineStrikeDice = (L) => (L >= 14 ? '2d8' : L >= 8 ? '1d8' : '');
export const championCritRange = (L) => (L >= 15 ? 18 : L >= 3 ? 19 : 20);
export const secondWindHeal = (L) => `1d10+${L}`;
export const layOnHandsPool = (L) => 5 * L;
export const preserveLifePool = (L) => 5 * L;
export const recoveryBudget = (L) => Math.ceil(Math.max(1, L) / 2); // Arcane / Natural Recovery: combined slot levels
export const discipleOfLifeBonus = (spellLevel) => (spellLevel >= 1 ? 2 + spellLevel : 0);
/** Turn Undead: undead of this CR or lower are destroyed on a failed save (Destroy Undead), null before 5th level. */
export const destroyUndeadCR = (L) => (L >= 17 ? 4 : L >= 14 ? 3 : L >= 11 ? 2 : L >= 8 ? 1 : L >= 5 ? 0.5 : null);
/** Wild Shape limits by druid level (SRD table: CR 1/4 no swim/fly; 4th CR 1/2 no fly; 8th CR 1). */
export function wildShapeLimits(L) {
  if (L < 2) return null;
  return { cr: L >= 8 ? 1 : L >= 4 ? 0.5 : 0.25, swim: L >= 4, fly: L >= 8, hours: Math.floor(L / 2) };
}
/** Divine Smite: 2d8 at 1st-level slot, +1d8 per slot level above 1st, max 5d8; +1d8 vs undead / fiend. */
export function smiteDice(slotLevel, { undeadOrFiend = false } = {}) {
  const n = Math.min(5, 1 + Math.max(1, Number(slotLevel) || 1)) + (undeadOrFiend ? 1 : 0);
  return `${n}d8`;
}
export const metamagicKnown = (L) => (L >= 17 ? 4 : L >= 10 ? 3 : L >= 3 ? 2 : 0);
const INVOCATION_TABLE = [[18, 8], [15, 7], [12, 6], [9, 5], [7, 4], [5, 3], [2, 2]];
export const invocationsKnown = (L) => INVOCATION_TABLE.find(([at]) => L >= at)?.[1] ?? 0;
/** Font of Magic: sorcery points to create a slot of each level (no slot above 5th). */
export const FONT_COST = Object.freeze({ 1: 2, 2: 3, 3: 5, 4: 6, 5: 7 });
/** Ki save DC / spell-like DCs: 8 + proficiency + ability modifier. */
export const featureDC = (d, ability) => 8 + profBonus(d.level) + abilityMod(d.abilities?.[ability] ?? 10);
export const unarmedToHit = (d) => profBonus(d.level) + Math.max(abilityMod(d.abilities.str), abilityMod(d.abilities.dex));
export const unarmedMod = (d) => Math.max(abilityMod(d.abilities.str), abilityMod(d.abilities.dex));

export const METAMAGIC = Object.freeze([
  { id: 'careful', name: 'Careful Spell', cost: 1, text: 'Up to CHA modifier creatures automatically succeed on the spell’s saving throw.' },
  { id: 'distant', name: 'Distant Spell', cost: 1, text: 'Double the range (touch becomes 30 feet).' },
  { id: 'empowered', name: 'Empowered Spell', cost: 1, text: 'Reroll up to CHA modifier damage dice (can combine with another metamagic).' },
  { id: 'extended', name: 'Extended Spell', cost: 1, text: 'Double a duration of 1 minute or longer (max 24 hours).' },
  { id: 'heightened', name: 'Heightened Spell', cost: 3, text: 'One target has disadvantage on its first saving throw against the spell.' },
  { id: 'quickened', name: 'Quickened Spell', cost: 2, text: 'A spell with a casting time of 1 action is cast as a bonus action.' },
  { id: 'subtle', name: 'Subtle Spell', cost: 1, text: 'No verbal or somatic components.' },
  { id: 'twinned', name: 'Twinned Spell', cost: 'level', text: 'A second creature is targeted by a single-target spell (cost: spell level, 1 for cantrips).' },
]);
export const metamagicById = (id) => METAMAGIC.find((m) => m.id === id) ?? null;
export const metamagicCost = (id, spellLevel) => {
  const m = metamagicById(id);
  if (!m) return null;
  return m.cost === 'level' ? Math.max(1, Number(spellLevel) || 0) : m.cost;
};

/** SRD 5.1 eldritch invocations (prerequisite level, pact boon, or the eldritch blast cantrip). */
export const INVOCATIONS = Object.freeze([
  { id: 'agonizing-blast', name: 'Agonizing Blast', req: 'eldritch-blast', auto: true, text: 'Add your Charisma modifier to eldritch blast damage on a hit.' },
  { id: 'armor-of-shadows', name: 'Armor of Shadows', text: 'Cast mage armor on yourself at will.' },
  { id: 'ascendant-step', name: 'Ascendant Step', level: 9, text: 'Cast levitate on yourself at will.' },
  { id: 'beast-speech', name: 'Beast Speech', text: 'Cast speak with animals at will.' },
  { id: 'beguiling-influence', name: 'Beguiling Influence', text: 'Proficiency in Deception and Persuasion.' },
  { id: 'bewitching-whispers', name: 'Bewitching Whispers', level: 7, text: 'Cast compulsion once with a warlock slot per long rest.' },
  { id: 'book-of-ancient-secrets', name: 'Book of Ancient Secrets', pact: 'tome', text: 'Inscribe ritual spells in your Book of Shadows.' },
  { id: 'chains-of-carceri', name: 'Chains of Carceri', level: 15, pact: 'chain', text: 'Cast hold monster at will on a celestial, fiend or elemental.' },
  { id: 'devils-sight', name: 'Devil’s Sight', text: 'See normally in darkness, magical and nonmagical, to 120 feet.' },
  { id: 'dreadful-word', name: 'Dreadful Word', level: 7, text: 'Cast confusion once with a warlock slot per long rest.' },
  { id: 'eldritch-sight', name: 'Eldritch Sight', text: 'Cast detect magic at will.' },
  { id: 'eldritch-spear', name: 'Eldritch Spear', req: 'eldritch-blast', auto: true, text: 'Eldritch blast has a range of 300 feet.' },
  { id: 'eyes-of-the-rune-keeper', name: 'Eyes of the Rune Keeper', text: 'You can read all writing.' },
  { id: 'fiendish-vigor', name: 'Fiendish Vigor', text: 'Cast false life on yourself at will as a 1st-level spell.' },
  { id: 'gaze-of-two-minds', name: 'Gaze of Two Minds', text: 'Perceive through a willing humanoid’s senses.' },
  { id: 'lifedrinker', name: 'Lifedrinker', level: 12, pact: 'blade', text: 'Pact weapon hits deal extra necrotic damage equal to your CHA modifier (min 1).' },
  { id: 'mask-of-many-faces', name: 'Mask of Many Faces', text: 'Cast disguise self at will.' },
  { id: 'master-of-myriad-forms', name: 'Master of Myriad Forms', level: 15, text: 'Cast alter self at will.' },
  { id: 'minions-of-chaos', name: 'Minions of Chaos', level: 9, text: 'Cast conjure elemental once with a warlock slot per long rest.' },
  { id: 'mire-the-mind', name: 'Mire the Mind', level: 5, text: 'Cast slow once with a warlock slot per long rest.' },
  { id: 'misty-visions', name: 'Misty Visions', text: 'Cast silent image at will.' },
  { id: 'one-with-shadows', name: 'One with Shadows', level: 5, text: 'In dim light or darkness, use your action to become invisible until you move or act.' },
  { id: 'otherworldly-leap', name: 'Otherworldly Leap', level: 9, text: 'Cast jump on yourself at will.' },
  { id: 'repelling-blast', name: 'Repelling Blast', req: 'eldritch-blast', auto: true, text: 'Push a creature hit by eldritch blast up to 10 feet away.' },
  { id: 'sculptor-of-flesh', name: 'Sculptor of Flesh', level: 7, text: 'Cast polymorph once with a warlock slot per long rest.' },
  { id: 'sign-of-ill-omen', name: 'Sign of Ill Omen', level: 5, text: 'Cast bestow curse once with a warlock slot per long rest.' },
  { id: 'thief-of-five-fates', name: 'Thief of Five Fates', text: 'Cast bane once with a warlock slot per long rest.' },
  { id: 'thirsting-blade', name: 'Thirsting Blade', level: 5, pact: 'blade', text: 'Attack twice with your pact weapon when you take the Attack action.' },
  { id: 'visions-of-distant-realms', name: 'Visions of Distant Realms', level: 15, text: 'Cast arcane eye at will.' },
  { id: 'voice-of-the-chain-master', name: 'Voice of the Chain Master', pact: 'chain', text: 'Communicate telepathically with and speak through your familiar.' },
  { id: 'whispers-of-the-grave', name: 'Whispers of the Grave', level: 9, text: 'Cast speak with dead at will.' },
  { id: 'witch-sight', name: 'Witch Sight', level: 15, text: 'See the true form of shapechangers and illusions within 30 feet.' },
]);
export const invocationById = (id) => INVOCATIONS.find((i) => i.id === id) ?? null;
export const PACT_BOONS = ['', 'chain', 'blade', 'tome'];

/**
 * Validate a warlock's invocation picks. -> list of ids, or throws Error.
 * ctx: { level (warlock), pact ('' | chain | blade | tome), hasEldritchBlast }
 */
export function checkInvocations(ids, { level, pact = '', hasEldritchBlast = false }) {
  if (!Array.isArray(ids)) throw new Error('Invocations must be a list');
  const list = [...new Set(ids.map(String))];
  const max = invocationsKnown(level);
  if (list.length > max) throw new Error(`A level ${level} warlock knows ${max} invocation${max === 1 ? '' : 's'}`);
  for (const id of list) {
    const inv = invocationById(id);
    if (!inv) throw new Error('Unknown invocation');
    if (inv.level && level < inv.level) throw new Error(`${inv.name} needs warlock level ${inv.level}`);
    if (inv.pact && inv.pact !== pact) throw new Error(`${inv.name} needs the Pact of the ${inv.pact[0].toUpperCase()}${inv.pact.slice(1)}`);
    if (inv.req === 'eldritch-blast' && !hasEldritchBlast) throw new Error(`${inv.name} needs the eldritch blast cantrip`);
  }
  return list;
}

/** Validate metamagic picks for a sorcerer level. -> ids or throws Error. */
export function checkMetamagic(ids, level) {
  if (!Array.isArray(ids)) throw new Error('Metamagic must be a list');
  const list = [...new Set(ids.map(String))];
  const max = metamagicKnown(level);
  if (list.length > max) throw new Error(max ? `A level ${level} sorcerer knows ${max} Metamagic options` : 'Metamagic starts at sorcerer level 3');
  for (const id of list) if (!metamagicById(id)) throw new Error('Unknown Metamagic option');
  return list;
}

// ---------------------------------------------------------------- catalogue
//
// slot: action-economy cost ('action' | 'bonus' | 'reaction' | 'free' | 'passive')
// resource: sheet resource key it spends (F-033 keys), cost: uses per press
// use: how the client offers it:
//   self    one button, no target
//   target  needs a target token (current combat targets or a picked one)
//   hit     a button on an attack card row you hit with (combat card)
//   toggle  on / off (rage)
//   pick    opens a small form (amount, slots, beast...)
//   passive shown with its number, no button
export const FEATURES = Object.freeze([
  // Barbarian
  { id: 'rage', name: 'Rage', cls: 'barbarian', level: 1, slot: 'bonus', resource: 'rage', cost: 1, use: 'toggle', text: 'Advantage on STR checks and saves, bonus melee damage with STR, resistance to bludgeoning, piercing and slashing. 1 minute.' },
  { id: 'reckless-attack', name: 'Reckless Attack', cls: 'barbarian', level: 2, slot: 'free', use: 'self', text: 'This turn: advantage on melee weapon attacks using STR; attacks against you have advantage until your next turn.' },
  { id: 'danger-sense', name: 'Danger Sense', cls: 'barbarian', level: 2, slot: 'passive', use: 'passive', text: 'Advantage on DEX saves against effects you can see (not while blinded, deafened or incapacitated).' },
  { id: 'feral-instinct', name: 'Feral Instinct', cls: 'barbarian', level: 7, slot: 'passive', use: 'passive', text: 'Advantage on initiative rolls.' },
  { id: 'brutal-critical', name: 'Brutal Critical', cls: 'barbarian', level: 9, slot: 'passive', use: 'passive', text: 'Extra weapon damage dice on a melee critical hit.' },
  { id: 'frenzy', name: 'Frenzy', cls: 'barbarian', sub: true, level: 3, slot: 'passive', use: 'passive', text: 'Rage in a frenzy: a melee weapon attack as a bonus action each turn; one level of exhaustion when the rage ends.' },
  // Bard
  { id: 'bardic-inspiration', name: 'Bardic Inspiration', cls: 'bard', level: 1, slot: 'bonus', resource: 'bardic-inspiration', cost: 1, use: 'target', text: 'Give a creature an inspiration die to add to one ability check, attack roll or saving throw within 10 minutes.' },
  { id: 'cutting-words', name: 'Cutting Words', cls: 'bard', sub: true, level: 3, slot: 'reaction', resource: 'bardic-inspiration', cost: 1, use: 'self', text: 'Roll an inspiration die and subtract it from a creature’s attack roll, ability check or damage roll.' },
  // Cleric
  { id: 'turn-undead', name: 'Turn Undead', cls: 'cleric', level: 2, slot: 'action', resource: 'channel-divinity', cost: 1, use: 'target', text: 'Undead within 30 ft make a WIS save or are turned for 1 minute (destroyed at low CR from 5th level).' },
  { id: 'preserve-life', name: 'Preserve Life', cls: 'cleric', sub: true, level: 2, slot: 'action', resource: 'channel-divinity', cost: 1, use: 'pick', text: 'Restore 5 × cleric level HP split among creatures within 30 ft, none above half its maximum.' },
  { id: 'disciple-of-life', name: 'Disciple of Life', cls: 'cleric', sub: true, level: 1, slot: 'passive', use: 'passive', text: 'Healing spells of 1st level or higher restore an extra 2 + the spell’s level.' },
  { id: 'divine-strike', name: 'Divine Strike', cls: 'cleric', sub: true, level: 8, slot: 'free', use: 'hit', once: 'turn', text: 'Once on each of your turns, a weapon hit deals an extra 1d8 radiant damage (2d8 at 14th).' },
  // Druid
  { id: 'wild-shape', name: 'Wild Shape', cls: 'druid', level: 2, slot: 'action', resource: 'wild-shape', cost: 1, use: 'pick', text: 'Become a beast you have seen (CR and movement limits by level). Its hit points act as a buffer; you revert at 0.' },
  { id: 'wild-shape-end', name: 'Revert form', cls: 'druid', level: 2, slot: 'bonus', use: 'self', state: 'wildShape', text: 'Return to your normal form.' },
  { id: 'natural-recovery', name: 'Natural Recovery', cls: 'druid', sub: true, level: 2, slot: 'free', resource: 'natural-recovery', cost: 1, use: 'pick', text: 'On a short rest, recover spell slots with a combined level up to half your druid level (none 6th or higher).' },
  // Fighter
  { id: 'second-wind', name: 'Second Wind', cls: 'fighter', level: 1, slot: 'bonus', resource: 'second-wind', cost: 1, use: 'self', text: 'Regain 1d10 + fighter level hit points.' },
  { id: 'action-surge', name: 'Action Surge', cls: 'fighter', level: 2, slot: 'free', resource: 'action-surge', cost: 1, use: 'self', text: 'Take one additional action this turn.' },
  { id: 'improved-critical', name: 'Improved Critical', cls: 'fighter', sub: true, level: 3, slot: 'passive', use: 'passive', text: 'Weapon attacks score a critical hit on 19–20 (18–20 at 15th).' },
  { id: 'indomitable', name: 'Indomitable', cls: 'fighter', level: 9, slot: 'free', resource: 'indomitable', cost: 1, use: 'pick', text: 'Reroll a saving throw you fail.' },
  // Monk
  { id: 'martial-arts', name: 'Martial Arts strike', cls: 'monk', level: 1, slot: 'bonus', use: 'target', text: 'After the Attack action, one unarmed strike as a bonus action (martial arts die, DEX or STR).' },
  { id: 'flurry-of-blows', name: 'Flurry of Blows', cls: 'monk', level: 2, slot: 'bonus', resource: 'ki', cost: 1, use: 'target', text: 'Two unarmed strikes as a bonus action.' },
  { id: 'patient-defense', name: 'Patient Defense', cls: 'monk', level: 2, slot: 'bonus', resource: 'ki', cost: 1, use: 'self', text: 'Dodge as a bonus action: attacks against you have disadvantage, advantage on DEX saves until your next turn.' },
  { id: 'step-of-the-wind', name: 'Step of the Wind', cls: 'monk', level: 2, slot: 'bonus', resource: 'ki', cost: 1, use: 'pick', text: 'Disengage or Dash as a bonus action; your jump distance doubles.' },
  { id: 'deflect-missiles', name: 'Deflect Missiles', cls: 'monk', level: 3, slot: 'reaction', use: 'self', text: 'Reduce ranged weapon damage by 1d10 + DEX + monk level.' },
  { id: 'slow-fall', name: 'Slow Fall', cls: 'monk', level: 4, slot: 'reaction', use: 'self', text: 'Reduce falling damage by 5 × monk level.' },
  { id: 'stunning-strike', name: 'Stunning Strike', cls: 'monk', level: 5, slot: 'free', resource: 'ki', cost: 1, use: 'hit', text: 'After a melee weapon hit: the target makes a CON save or is stunned until the end of your next turn.' },
  // Paladin
  { id: 'divine-sense', name: 'Divine Sense', cls: 'paladin', level: 1, slot: 'action', resource: 'divine-sense', cost: 1, use: 'self', text: 'Know the location of celestials, fiends and undead within 60 ft until the end of your next turn.' },
  { id: 'lay-on-hands', name: 'Lay on Hands', cls: 'paladin', level: 1, slot: 'action', resource: 'lay-on-hands', cost: 'var', use: 'pick', text: 'Restore hit points from a pool of 5 × paladin level, or spend 5 to cure a disease or neutralise a poison.' },
  { id: 'divine-smite', name: 'Divine Smite', cls: 'paladin', level: 2, slot: 'free', use: 'hit', text: 'After a melee weapon hit, expend a spell slot: 2d8 radiant +1d8 per slot level above 1st (max 5d8), +1d8 vs undead or fiends.' },
  { id: 'sacred-weapon', name: 'Sacred Weapon', cls: 'paladin', sub: true, level: 3, slot: 'action', resource: 'channel-divinity', cost: 1, use: 'self', text: 'For 1 minute, add your CHA modifier to weapon attack rolls.' },
  { id: 'turn-the-unholy', name: 'Turn the Unholy', cls: 'paladin', sub: true, level: 3, slot: 'action', resource: 'channel-divinity', cost: 1, use: 'target', text: 'Fiends and undead within 30 ft make a WIS save or are turned for 1 minute.' },
  { id: 'improved-divine-smite', name: 'Improved Divine Smite', cls: 'paladin', level: 11, slot: 'passive', use: 'passive', text: 'Every melee weapon hit deals an extra 1d8 radiant damage.' },
  // Ranger
  { id: 'favored-enemy', name: 'Favored Enemy', cls: 'ranger', level: 1, slot: 'passive', use: 'passive', text: 'Advantage on Survival checks to track and INT checks to recall information about your favored enemies.' },
  { id: 'hunters-mark-move', name: 'Move Hunter’s Mark', cls: 'ranger', level: 2, slot: 'bonus', use: 'target', state: 'mark', text: 'Move your Hunter’s Mark to a new creature (after the marked one drops to 0 HP).' },
  { id: 'colossus-slayer', name: 'Colossus Slayer', cls: 'ranger', sub: true, level: 3, slot: 'free', use: 'hit', once: 'turn', text: 'Once per turn, a weapon hit on a creature below its HP maximum deals an extra 1d8.' },
  // Rogue
  { id: 'sneak-attack', name: 'Sneak Attack', cls: 'rogue', level: 1, slot: 'free', use: 'hit', once: 'turn', text: 'Once per turn, extra damage on a finesse or ranged weapon hit with advantage, or with another enemy of the target within 5 ft (and no disadvantage).' },
  { id: 'cunning-action', name: 'Cunning Action', cls: 'rogue', level: 2, slot: 'bonus', use: 'pick', text: 'Dash, Disengage or Hide as a bonus action.' },
  { id: 'uncanny-dodge', name: 'Uncanny Dodge', cls: 'rogue', level: 5, slot: 'reaction', use: 'self', text: 'Halve the damage of an attack that hits you (the GM applies half).' },
  // Sorcerer
  { id: 'font-of-magic', name: 'Font of Magic', cls: 'sorcerer', level: 2, slot: 'bonus', resource: 'sorcery-points', cost: 'var', use: 'pick', text: 'Turn a spell slot into sorcery points, or points into a slot (no higher than 5th).' },
  { id: 'metamagic', name: 'Metamagic', cls: 'sorcerer', level: 3, slot: 'passive', resource: 'sorcery-points', use: 'passive', text: 'Pick options when you cast a spell; they cost sorcery points.' },
  // Warlock
  { id: 'eldritch-invocations', name: 'Eldritch Invocations', cls: 'warlock', level: 2, slot: 'passive', use: 'passive', text: 'Agonizing Blast adds CHA to eldritch blast damage automatically.' },
  { id: 'dark-ones-blessing', name: 'Dark One’s Blessing', cls: 'warlock', sub: true, level: 1, slot: 'free', use: 'hit', text: 'When you reduce a hostile creature to 0 HP, gain CHA modifier + warlock level temporary HP.' },
  { id: 'dark-ones-own-luck', name: 'Dark One’s Own Luck', cls: 'warlock', sub: true, level: 6, slot: 'free', resource: 'dark-ones-own-luck', cost: 1, use: 'self', text: 'Add a d10 to an ability check or saving throw.' },
  // Wizard
  { id: 'arcane-recovery', name: 'Arcane Recovery', cls: 'wizard', level: 1, slot: 'free', resource: 'arcane-recovery', cost: 1, use: 'pick', text: 'Once a day on a short rest, recover spell slots with a combined level up to half your wizard level (none 6th or higher).' },
  { id: 'empowered-evocation', name: 'Empowered Evocation', cls: 'wizard', sub: true, level: 10, slot: 'passive', use: 'passive', text: 'Add your INT modifier to one damage roll of a wizard evocation spell.' },
]);
export const featureById = (id) => FEATURES.find((f) => f.id === id) ?? null;

/** Ids the server accepts on features:use (recipient side and helpers included). */
export const EXTRA_ACTIONS = Object.freeze(['use-inspiration', 'rage-end']);

/** Does a sheet have a feature (class level, SRD subclass)? */
export function hasFeature(d, id, lv = classLevels(d)) {
  const f = featureById(id);
  if (!f) return false;
  const L = lv.levels[f.cls] ?? 0;
  return L >= f.level && (!f.sub || !!lv.sub[f.cls]);
}

/** Sheet resource by key -> { id, key, name, max, used, left } | null. */
export function resourceOf(d, key) {
  const r = (d.resources ?? []).find((x) => x.key === key);
  return r ? { id: r.id, key, name: r.name, max: r.max, used: r.used, left: Math.max(0, r.max - r.used), die: r.die } : null;
}

/** The number a feature card shows next to its name ("+2", "3d6", "d8"...). */
export function featureDetail(d, id, lv = classLevels(d)) {
  const L = (cls) => lv.levels[cls] ?? 0;
  switch (id) {
    case 'rage':
      return `+${rageDamage(L('barbarian'))} damage`;
    case 'bardic-inspiration':
    case 'cutting-words':
      return bardicDie(L('bard'));
    case 'turn-undead': {
      const cr = destroyUndeadCR(L('cleric'));
      return `DC ${featureDC(d, 'wis')}${cr !== null ? ` · destroys CR ≤ ${cr === 0.5 ? '1/2' : cr}` : ''}`;
    }
    case 'preserve-life':
      return `${preserveLifePool(L('cleric'))} HP`;
    case 'divine-strike':
      return `${divineStrikeDice(L('cleric'))} radiant`;
    case 'wild-shape': {
      const w = wildShapeLimits(L('druid'));
      return w ? `CR ≤ ${w.cr === 0.25 ? '1/4' : w.cr === 0.5 ? '1/2' : w.cr}${w.fly ? '' : w.swim ? ' · no fly' : ' · no swim/fly'}` : '';
    }
    case 'natural-recovery':
      return `${recoveryBudget(L('druid'))} slot levels`;
    case 'second-wind':
      return secondWindHeal(L('fighter'));
    case 'improved-critical':
      return `${championCritRange(L('fighter'))}–20`;
    case 'martial-arts':
    case 'flurry-of-blows':
      return `1${martialArtsDie(L('monk'))}`;
    case 'stunning-strike':
      return `DC ${featureDC(d, 'wis')}`;
    case 'deflect-missiles':
      return `1d10+${abilityMod(d.abilities.dex) + L('monk')}`;
    case 'slow-fall':
      return `${5 * L('monk')}`;
    case 'lay-on-hands':
      return `${layOnHandsPool(L('paladin'))} pool`;
    case 'divine-smite':
      return '2d8+';
    case 'sacred-weapon':
      return `+${Math.max(1, abilityMod(d.abilities.cha))} to hit`;
    case 'turn-the-unholy':
      return `DC ${featureDC(d, 'cha')}`;
    case 'colossus-slayer':
      return '1d8';
    case 'sneak-attack':
      return sneakAttackDice(L('rogue'));
    case 'brutal-critical':
      return `+${brutalCriticalDice(L('barbarian'))} die`;
    case 'arcane-recovery':
      return `${recoveryBudget(L('wizard'))} slot levels`;
    case 'dark-ones-blessing':
      return `${Math.max(1, abilityMod(d.abilities.cha) + L('warlock'))} temp HP`;
    case 'metamagic':
      return `${metamagicKnown(L('sorcerer'))} known`;
    case 'eldritch-invocations':
      return `${invocationsKnown(L('warlock'))} known`;
    case 'empowered-evocation':
      return `+${abilityMod(d.abilities.int)}`;
    default:
      return '';
  }
}

/**
 * Features a sheet has, for the sheet panel / token menu:
 * [{ id, name, cls, slot, use, once, text, detail, resource: {...} | null, cost, ready, why }]
 * `state` (optional) is the server's per-sheet feature state (rage on, inspiration...).
 */
export function featuresFor(d, state = {}) {
  const lv = classLevels(d);
  const out = [];
  for (const f of FEATURES) {
    if (!hasFeature(d, f.id, lv)) continue;
    if (f.id === 'rage' && lv.levels.barbarian >= 20) {
      out.push({ ...f, detail: featureDetail(d, f.id, lv), resource: null, cost: 0, ready: true, why: '' });
      continue;
    }
    if (f.state === 'wildShape' && !state.wildShape) continue;
    if (f.state === 'mark' && !state.mark) continue;
    const resource = f.resource ? resourceOf(d, f.resource) : null;
    let ready = true;
    let why = '';
    if (f.resource && f.use !== 'passive') {
      const need = f.cost === 'var' ? 1 : (f.cost ?? 1);
      if (!resource) {
        ready = false;
        why = 'Track this resource on the sheet first (level up or add a tracker)';
      } else if (resource.left < need && !(f.id === 'rage' && state.rage?.on)) {
        ready = false;
        why = `No ${resource.name} left`;
      }
    }
    out.push({ ...f, detail: featureDetail(d, f.id, lv), resource, cost: f.cost ?? 0, ready, why });
  }
  return out;
}

// --------------------------------------------------------------- spending

/** Ops spending `amount` of a sheet resource, or throws Error. */
export function spendOps(d, key, amount = 1) {
  const r = resourceOf(d, key);
  if (!r) throw new Error('That feature has no tracker on the sheet');
  if (amount < 0 || r.left < amount) throw new Error(`No ${r.name} left`);
  return amount ? [{ op: 'set', path: ['resources', r.id, 'used'], value: r.used + amount }] : [];
}

/** Ops regaining `amount` of a resource (capped at its maximum). */
export function regainOps(d, key, amount) {
  const r = resourceOf(d, key);
  if (!r) throw new Error('That feature has no tracker on the sheet');
  return [{ op: 'set', path: ['resources', r.id, 'used'], value: Math.max(0, r.used - amount) }];
}

/**
 * Arcane / Natural Recovery: picks = { '1': 2, '3': 1 } slot levels -> counts.
 * Combined level <= budget, no slot of 6th level or higher, only spent slots.
 * Returns { ops, total } or throws Error.
 */
export function recoveryOps(d, picks, budget) {
  const ops = [];
  let total = 0;
  for (const [lvlRaw, nRaw] of Object.entries(picks ?? {})) {
    const lvl = Number(lvlRaw);
    const n = Math.trunc(Number(nRaw) || 0);
    if (!n) continue;
    if (!SPELL_LEVELS.includes(lvl) || n < 0) throw new Error('Unknown spell slot');
    if (lvl >= 6) throw new Error('Slots of 6th level or higher cannot be recovered this way');
    const s = d.slots?.[lvl];
    if (!s || s.used < n) throw new Error(`You have not spent ${n} ${lvl}${['', 'st', 'nd', 'rd'][lvl] ?? 'th'}-level slot${n > 1 ? 's' : ''}`);
    total += lvl * n;
    ops.push({ op: 'set', path: ['slots', String(lvl), 'used'], value: s.used - n });
  }
  if (!total) throw new Error('Pick the slots to recover');
  if (total > budget) throw new Error(`You can recover slots with a combined level of ${budget} at most`);
  return { ops, total };
}

/** Spend one spell slot ('pact' or '1'..'9'): { ops, level } or throws Error. */
export function slotSpendOps(d, slot) {
  const key = String(slot ?? '');
  if (key === 'pact') {
    if (!(d.pact?.max > 0) || d.pact.used >= d.pact.max) throw new Error('No Pact Magic slots left');
    return { ops: [{ op: 'set', path: ['pact', 'used'], value: d.pact.used + 1 }], level: d.pact.level };
  }
  const lvl = Number(key);
  if (!SPELL_LEVELS.includes(lvl)) throw new Error('Pick a spell slot');
  const s = d.slots?.[lvl];
  if (!s || s.max - s.used <= 0) throw new Error(`No ${lvl}${['', 'st', 'nd', 'rd'][lvl] ?? 'th'}-level slots left`);
  return { ops: [{ op: 'set', path: ['slots', String(lvl), 'used'], value: s.used + 1 }], level: lvl };
}

/** Lowest available slot key ('1'..'9' or 'pact'), or null. */
export function lowestSlot(d) {
  for (const l of SPELL_LEVELS) if (d.slots?.[l] && d.slots[l].max - d.slots[l].used > 0) return String(l);
  return d.pact?.max > d.pact?.used ? 'pact' : null;
}

/**
 * Font of Magic. kind 'toPoints' (slot level -> that many points) or 'toSlot'
 * (points -> a slot of `level`, 1..5). Created slots above the maximum are
 * tracked by the caller (`extra`) and vanish on a long rest.
 * Returns { ops, points (+ gained / - spent), extra: bool } or throws Error.
 */
export function fontOps(d, { kind, level }, sorcererLevel) {
  const pts = resourceOf(d, 'sorcery-points');
  if (!pts) throw new Error('Track Sorcery Points on the sheet first');
  const lvl = Number(level);
  if (kind === 'toPoints') {
    if (lvl >= 6 && !(d.slots?.[lvl]?.max > 0)) throw new Error('Pick a spell slot');
    const spend = slotSpendOps(d, String(lvl));
    const gain = Math.min(lvl, pts.used);
    if (gain <= 0) throw new Error('Your sorcery points are already full');
    return { ops: [...spend.ops, ...regainOps(d, 'sorcery-points', gain)], points: gain, extra: false };
  }
  if (kind === 'toSlot') {
    const cost = FONT_COST[lvl];
    if (!cost) throw new Error('You can create spell slots of 1st to 5th level');
    if (pts.left < cost) throw new Error(`A ${lvl}${['', 'st', 'nd', 'rd'][lvl] ?? 'th'}-level slot costs ${cost} sorcery points`);
    if (sorcererLevel < 2) throw new Error('Font of Magic starts at sorcerer level 2');
    const s = d.slots[lvl];
    const ops = spendOps(d, 'sorcery-points', cost);
    if (s.used > 0) ops.push({ op: 'set', path: ['slots', String(lvl), 'used'], value: s.used - 1 });
    else {
      if (s.max >= 9) throw new Error('No room for another slot of that level');
      ops.push({ op: 'set', path: ['slots', String(lvl), 'max'], value: s.max + 1 });
    }
    return { ops, points: -cost, extra: s.used === 0 };
  }
  throw new Error('Pick a conversion');
}

// -------------------------------------------------------------- eligibility

/** Weapon facts of a sheet attack row: { weapon, finesse, ranged, melee, str }. */
export function weaponFacts(row, { ranged = null } = {}) {
  if (!row) return { weapon: false, finesse: false, ranged: !!ranged, melee: !ranged, str: false };
  const notes = KEY(row.notes);
  const range = KEY(row.range);
  const isRanged = ranged ?? (/ranged|\//.test(range) || (/\d+/.test(range) && Number(range.match(/\d+/)[0]) > 10 && !/reach/.test(range)) || /ammunition/.test(notes));
  const weapon = row.ability !== 'spell';
  const finesse = /finesse/.test(notes);
  const ability = row.ability;
  return { weapon, finesse, ranged: !!isRanged, melee: !isRanged, str: ability === 'str' || (ability !== 'dex' && !isRanged && ability !== 'spell' && ability !== 'none') };
}

/**
 * Sneak Attack (SRD): a finesse or ranged weapon hit, with advantage on the
 * roll, or another enemy of the target within 5 ft of it that isn't
 * incapacitated, and no disadvantage. Once per turn.
 * facts: { hit, weapon: {weapon, finesse, ranged}, mode ('adv' | 'dis' | 'normal'), cancelled, allyAdjacent, usedThisTurn }
 * -> { ok, reason }
 */
export function sneakAttackCheck({ hit, weapon, mode = 'normal', cancelled = false, allyAdjacent = false, usedThisTurn = false }) {
  if (usedThisTurn) return { ok: false, reason: 'Sneak Attack was already used this turn' };
  if (hit !== true) return { ok: false, reason: 'Sneak Attack needs a hit' };
  if (!weapon?.weapon || !(weapon.finesse || weapon.ranged)) return { ok: false, reason: 'Sneak Attack needs a finesse or ranged weapon' };
  if (mode === 'adv') return { ok: true, reason: 'advantage' };
  if (mode === 'dis') return { ok: false, reason: 'Not with disadvantage on the attack roll' };
  if (allyAdjacent) return { ok: true, reason: cancelled ? 'an ally is next to the target (advantage and disadvantage cancelled)' : 'an ally is next to the target' };
  return { ok: false, reason: 'Sneak Attack needs advantage or another enemy of the target within 5 ft of it' };
}

/** Divine Smite / Stunning Strike: a melee weapon hit. -> { ok, reason } */
export function meleeHitCheck({ hit, weapon }, name) {
  if (hit !== true) return { ok: false, reason: `${name} needs a hit` };
  if (!weapon?.weapon || !weapon.melee) return { ok: false, reason: `${name} needs a melee weapon attack` };
  return { ok: true, reason: '' };
}

/** Is a creature type text ("Medium undead", "fiend (devil)") undead or fiend? */
export const isUndeadOrFiend = (type) => /\b(undead|fiend)\b/i.test(String(type ?? ''));
export const isUndead = (type) => /\bundead\b/i.test(String(type ?? ''));

/**
 * Wild Shape: may this druid take that beast's shape?
 * beast: compendium block { type, crValue, speed }. -> { ok, reason }
 */
export function wildShapeCheck(druidLevel, beast) {
  const lim = wildShapeLimits(druidLevel);
  if (!lim) return { ok: false, reason: 'Wild Shape starts at druid level 2' };
  if (!beast || KEY(beast.type) !== 'beast') return { ok: false, reason: 'Pick a beast' };
  if ((Number(beast.crValue) || 0) > lim.cr) return { ok: false, reason: `Your Wild Shape is limited to CR ${lim.cr === 0.25 ? '1/4' : lim.cr === 0.5 ? '1/2' : lim.cr}` };
  const speed = KEY(beast.speed);
  if (!lim.fly && /\bfly\b/.test(speed)) return { ok: false, reason: 'No flying beasts before druid level 8' };
  if (!lim.swim && /\bswim\b/.test(speed)) return { ok: false, reason: 'No swimming beasts before druid level 4' };
  return { ok: true, reason: '' };
}

/**
 * Preserve Life allocations: [{ tokenId, amount, hp, max }] -> total or throws.
 * Each creature at most up to half its maximum; the sum at most the pool.
 */
export function preserveLifeCheck(list, pool) {
  if (!Array.isArray(list) || !list.length) throw new Error('Pick the creatures to heal');
  let total = 0;
  for (const a of list) {
    const amount = Math.trunc(Number(a.amount) || 0);
    if (amount <= 0) throw new Error('Heal at least 1 hit point');
    const cap = Math.floor((Number(a.max) || 0) / 2) - (Number(a.hp) || 0);
    if (amount > Math.max(0, cap)) throw new Error('Preserve Life can’t raise a creature above half its hit point maximum');
    total += amount;
  }
  if (total > pool) throw new Error(`Preserve Life restores ${pool} hit points at most`);
  return total;
}

// ---------------------------------------------------------- roll adjusters

/**
 * Sheet-roll effects of active features: [{ effect: 'adv' | 'dis', text, about: 'attacker' }].
 * fx = { raging, dodging, inspiration (die or null, armed), dangerSenseOk, frenzy }
 * roll = { kind, key }
 */
export function rollReasons(d, fx, { kind, key }) {
  const lv = classLevels(d);
  const out = [];
  const add = (effect, text) => out.push({ effect, text, about: 'attacker' });
  if (fx.raging && ((kind === 'ability' && key === 'str') || (kind === 'save' && key === 'str') || (kind === 'skill' && key === 'athletics'))) add('adv', 'Rage');
  if (kind === 'save' && key === 'dex') {
    if (hasFeature(d, 'danger-sense', lv) && fx.dangerSenseOk) add('adv', 'Danger Sense');
    if (fx.dodging) add('adv', 'Dodging');
  }
  if (kind === 'init' && hasFeature(d, 'feral-instinct', lv)) add('adv', 'Feral Instinct');
  return out;
}

/** Conditions that switch off Danger Sense. */
export const DANGER_SENSE_OFF = ['blinded', 'deafened', 'incapacitated', 'paralyzed', 'petrified', 'stunned', 'unconscious'];

/** Rage ends: unconscious, or (unless Persistent Rage) no attack and no damage since your last turn. */
export function rageShouldEnd({ unconscious = false, rounds = 0, attacked = true, hurt = true, persistent = false }) {
  if (unconscious) return 'unconscious';
  if (rounds >= 10) return 'its minute is up';
  if (!persistent && !attacked && !hurt) return 'no attack or damage since your last turn';
  return null;
}

/** The natural d20 of an attack roll result (kept die), or null. */
export function naturalD20(roll) {
  const t = roll?.terms?.find((x) => x.kind === 'dice' && x.sides === 20);
  if (!t) return null;
  const kept = (t.rolls ?? []).filter((r) => r.kept !== false);
  return kept.length === 1 ? kept[0].value : (t.value ?? null);
}

/** Per-viewer card text helpers: a name or "a creature". */
export const nameFor = (entry, viewerId, isGM) => (isGM || entry.seen?.includes(viewerId) || entry.ownerId === viewerId ? entry.name : 'a creature');

/** All SRD classes (lower case) with features automated here. */
export const AUTOMATED_CLASSES = [...new Set(FEATURES.map((f) => f.cls))];
