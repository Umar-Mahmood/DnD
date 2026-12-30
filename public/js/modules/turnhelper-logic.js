// "My turn" helper (F-070): pure rules shared by the server (authoritative
// turn state) and the client (HUD). No DOM, no I/O.
// A helper of turnhelper.js; NOT listed in index.json.
//
// Movement accounting
//   A turn's movement is a path of waypoints: where the token stood when the
//   turn began, then every place it came to rest between drags. Each leg
//   carries a cost multiplier fixed when the leg started (SRD: difficult
//   terrain and crawling each cost 1 extra foot per foot, so crawling through
//   difficult terrain costs 3). The live leg runs from the last waypoint to the
//   token's current position. Distances come from measure-geometry's
//   measurePath, so the scene's grid type (square with its diagonal rule, hex,
//   gridless) and feet per square apply exactly as on the ruler.
//
// Condition rules are NOT here: speed and "can act" come from
// services.combat.conditions (conditions-rules.js, F-067).

import { measurePath } from './measure-geometry.js';
import { isGridless } from './hex-geometry.js';
import { classifyAttack, tokenDistanceFt } from './conditions-rules.js';

export const MAX_WAYPOINTS = 300;
export const DEFAULT_SPEED = 30;

/** The SRD "Actions in Combat" a creature can take (besides Attack and Cast a Spell). */
export const SRD_ACTIONS = Object.freeze([
  { id: 'dash', label: 'Dash', icon: '»', text: 'Gain extra movement equal to your speed for this turn.' },
  { id: 'disengage', label: 'Disengage', icon: '↶', text: 'Your movement doesn’t provoke opportunity attacks for the rest of the turn.' },
  { id: 'dodge', label: 'Dodge', icon: '◈', text: 'Until the start of your next turn, attacks against you have disadvantage if you can see the attacker, and you have advantage on DEX saves.' },
  { id: 'help', label: 'Help', icon: '✋', text: 'An ally gains advantage on their next ability check, or on their next attack against a creature within 5 ft of you.' },
  { id: 'hide', label: 'Hide', icon: '◐', text: 'Make a Dexterity (Stealth) check to hide.' },
  { id: 'ready', label: 'Ready', icon: '⏱', text: 'Choose a trigger and an action; you can take it with your reaction before your next turn.' },
  { id: 'search', label: 'Search', icon: '⌕', text: 'Make a Wisdom (Perception) or Intelligence (Investigation) check to find something.' },
  { id: 'object', label: 'Use an Object', icon: '⚗', text: 'Interact with a second object, or use one that needs an action (a potion, a lever…).' },
]);
export const SRD_ACTION_IDS = Object.freeze(SRD_ACTIONS.map((a) => a.id));
/** Actions a rogue's Cunning Action (level 2+) allows as a bonus action. */
export const CUNNING_ACTIONS = Object.freeze(['dash', 'disengage', 'hide']);

/**
 * Class / species actions from sheet resources (F-033 keys), until F-068
 * automates their effects: what they cost in the action economy and which
 * built-in effect they reuse. `cost` = resource uses spent per use.
 */
export const FEATURE_ACTIONS = Object.freeze([
  { id: 'second-wind', key: 'second-wind', label: 'Second Wind', slot: 'bonus', cost: 1 },
  { id: 'action-surge', key: 'action-surge', label: 'Action Surge', slot: 'free', cost: 1, effect: 'surge' },
  { id: 'rage', key: 'rage', label: 'Rage', slot: 'bonus', cost: 1 },
  { id: 'bardic-inspiration', key: 'bardic-inspiration', label: 'Bardic Inspiration', slot: 'bonus', cost: 1 },
  { id: 'channel-divinity', key: 'channel-divinity', label: 'Channel Divinity', slot: 'action', cost: 1 },
  { id: 'wild-shape', key: 'wild-shape', label: 'Wild Shape', slot: 'action', cost: 1 },
  { id: 'divine-sense', key: 'divine-sense', label: 'Divine Sense', slot: 'action', cost: 1 },
  { id: 'lay-on-hands', key: 'lay-on-hands', label: 'Lay on Hands', slot: 'action', cost: 0 }, // an HP pool: spend it on the sheet
  { id: 'flurry', key: 'ki', label: 'Flurry of Blows', slot: 'bonus', cost: 1 },
  { id: 'patient-defense', key: 'ki', label: 'Patient Defense', slot: 'bonus', cost: 1, effect: 'dodge' },
  { id: 'step-of-the-wind', key: 'ki', label: 'Step of the Wind', slot: 'bonus', cost: 1, effect: 'dash' },
  { id: 'breath-weapon', key: 'breath-weapon', label: 'Breath Weapon', slot: 'action', cost: 1 },
  { id: 'hellish-rebuke', key: 'hellish-rebuke', label: 'Hellish Rebuke', slot: 'reaction', cost: 1 },
]);
export const featureAction = (id) => FEATURE_ACTIONS.find((f) => f.id === id) ?? null;

/** What a reminder of each condition says at the start of a turn (SRD 5.1 wording, short). */
export const CONDITION_REMINDERS = Object.freeze({
  blinded: 'Blinded: you can’t see; your attacks have disadvantage, attacks against you have advantage.',
  charmed: 'Charmed: you can’t attack your charmer.',
  deafened: 'Deafened: you can’t hear.',
  frightened: 'Frightened: disadvantage on checks and attacks while the source is in sight; you can’t move closer to it.',
  grappled: 'Grappled: your speed is 0.',
  incapacitated: 'Incapacitated: you can’t take actions or reactions.',
  invisible: 'Invisible: your attacks have advantage, attacks against you have disadvantage.',
  paralyzed: 'Paralyzed: you can’t move, speak, act or react.',
  petrified: 'Petrified: you can’t move, speak, act or react.',
  poisoned: 'Poisoned: disadvantage on attack rolls and ability checks.',
  prone: 'Prone: standing up costs half your speed; crawling costs double.',
  restrained: 'Restrained: speed 0, disadvantage on your attacks and DEX saves.',
  stunned: 'Stunned: you can’t move or act and fail STR and DEX saves.',
  unconscious: 'Unconscious: you can’t move or act and drop what you hold.',
});

const finite = (n, d = 0) => (Number.isFinite(Number(n)) ? Number(n) : d);

/**
 * Sample points for measuring a token's centre path. Even-sized tokens sit on
 * grid corners, where "which cell is this?" is a coin toss under float noise:
 * a small constant nudge moves every point the same way, so a move by whole
 * cells always measures whole cells.
 */
function nudge(p, grid) {
  if (isGridless(grid)) return { x: p.x, y: p.y };
  const s = grid?.size > 0 ? grid.size : 70;
  return { x: p.x + s * 0.013, y: p.y + s * 0.007 };
}

/**
 * Feet of movement used.
 *   move    { points: [{x, y}], mults: [n per committed leg], cur: n (live leg), extraFt }
 *   current { x, y } the token's position now (null: no live leg)
 *   opts    { grid, feetPerSquare, diagonal }
 * Returns { ft, legs: [ft per leg incl. the live one] }.
 */
export function movementUsed(move, current, { grid, feetPerSquare = 5, diagonal = '5' } = {}) {
  const pts = Array.isArray(move?.points) ? move.points.filter((p) => p && Number.isFinite(p.x) && Number.isFinite(p.y)) : [];
  if (!pts.length) return { ft: finite(move?.extraFt), legs: [] };
  const all = current && Number.isFinite(current.x) && Number.isFinite(current.y) ? [...pts, current] : pts;
  const g = { offsetX: 0, offsetY: 0, ...grid, size: grid?.size > 0 ? grid.size : 70 };
  const { segments } = measurePath(all.map((p) => nudge(p, g)), { grid: g, feetPerSquare: feetPerSquare > 0 ? feetPerSquare : 5, diagonal });
  const mults = Array.isArray(move.mults) ? move.mults : [];
  const legs = segments.map((ft, i) => ft * Math.max(1, finite(i < mults.length ? mults[i] : move.cur, 1)));
  const ft = legs.reduce((a, b) => a + b, finite(move.extraFt));
  return { ft: Math.round(ft * 100) / 100, legs };
}

/** Cost multiplier of a new leg: 1 + 1 for difficult terrain + 1 for crawling (prone). */
export const legMultiplier = ({ difficult = false, prone = false } = {}) => 1 + (difficult ? 1 : 0) + (prone ? 1 : 0);

/**
 * Commit the live leg: the token came to rest at `at` and starts a new leg.
 * Mutates and returns `move`. Too many waypoints fold the oldest leg into extraFt.
 */
export function commitLeg(move, at, mult, measureOpts) {
  const last = move.points.at(-1);
  if (last && (Math.abs(last.x - at.x) > 1e-6 || Math.abs(last.y - at.y) > 1e-6)) {
    move.points.push({ x: at.x, y: at.y });
    move.mults.push(Math.max(1, finite(move.cur, 1)));
  }
  move.cur = Math.max(1, finite(mult, 1));
  while (move.points.length > MAX_WAYPOINTS) {
    const first = movementUsed({ points: move.points.slice(0, 2), mults: move.mults.slice(0, 1), cur: 1 }, null, measureOpts).ft;
    move.extraFt = finite(move.extraFt) + first;
    move.points.shift();
    move.mults.shift();
  }
  return move;
}

/** A fresh movement record starting at a token's position. */
export const newMove = (token, mult = 1) => ({ mapId: token?.mapId ?? null, points: [{ x: finite(token?.x), y: finite(token?.y) }], mults: [], cur: Math.max(1, mult), extraFt: 0, lastAt: 0 });

/**
 * Movement budget: speed (after conditions) for the turn, plus that much again
 * per Dash. Returns { speed, budget }.
 */
export function movementBudget(effectiveSpeed, dashes = 0) {
  const speed = Math.max(0, Math.floor(finite(effectiveSpeed)));
  return { speed, budget: speed * (1 + Math.max(0, Math.trunc(finite(dashes)))) };
}

/** Standing up from prone costs half your speed (SRD), rounded down. */
export const standUpCost = (speed) => Math.floor(Math.max(0, finite(speed)) / 2);

/**
 * Attacks per Attack action from a sheet: Extra Attack (barbarian, fighter,
 * monk, paladin, ranger 5+; fighter 11: three, 20: four), else a stat block's
 * "Multiattack … makes two/three attacks", else 1.
 */
export function attacksPerAction(data, classes = []) {
  let n = 1;
  for (const c of classes ?? []) {
    const key = String(c?.name ?? '').toLowerCase();
    const L = finite(c?.level);
    if (key === 'fighter') n = Math.max(n, L >= 20 ? 4 : L >= 11 ? 3 : L >= 5 ? 2 : 1);
    else if (['barbarian', 'monk', 'paladin', 'ranger'].includes(key) && L >= 5) n = Math.max(n, 2);
  }
  for (const f of data?.featureList ?? []) {
    const m = /^extra attack(?:\s*\((\d)\))?/i.exec(String(f?.name ?? ''));
    if (m) n = Math.max(n, m[1] ? Number(m[1]) + 1 : 2);
  }
  if (n === 1) {
    const text = String(data?.features ?? '');
    const m = /multiattack[\s\S]{0,120}?\bmakes\s+(two|three|four|five)\b/i.exec(text);
    if (m) n = { two: 2, three: 3, four: 4, five: 5 }[m[1].toLowerCase()];
  }
  return Math.min(8, n);
}

/** Does the sheet have a rogue's Cunning Action (rogue level 2+, or the feature by name)? */
export function hasCunningAction(data, classes = []) {
  if ((classes ?? []).some((c) => String(c?.name ?? '').toLowerCase() === 'rogue' && finite(c?.level) >= 2)) return true;
  return (data?.featureList ?? []).some((f) => /^cunning action/i.test(String(f?.name ?? '')));
}

/** Action-economy slot of a spell's casting time ("1 action", "1 bonus action", "1 reaction, which…"), or null. */
export function castingSlot(castingTime) {
  const s = String(castingTime ?? '').toLowerCase().trim();
  if (/^1 bonus action/.test(s)) return 'bonus';
  if (/^1 reaction/.test(s)) return 'reaction';
  if (/^1 action/.test(s)) return 'action';
  return null;
}

/** Melee reach (ft) of a creature from its attack list (classifyAttack), at least 5 ft. */
export function reachOf(attacks = []) {
  let reach = 5;
  for (const a of attacks ?? []) {
    const c = classifyAttack({ range: a?.range, kind: a?.kind ?? 'weapon' });
    if (!c.ranged && Number.isFinite(c.reachFt)) reach = Math.max(reach, Math.min(30, c.reachFt));
  }
  return reach;
}

/**
 * Opportunity attack check (SRD: a hostile creature you can see moves out of
 * your reach). Distances are edge to edge like everywhere else (tokenDistanceFt).
 *   reactor {x,y,size}, from / to {x,y,size} the mover before and after.
 * Returns true when the mover was within `reachFt` and now is not.
 */
export function leavesReach(reactor, from, to, reachFt, measureOpts) {
  const before = tokenDistanceFt(reactor, from, measureOpts);
  const after = tokenDistanceFt(reactor, to, measureOpts);
  if (before === null || after === null) return false;
  return before <= reachFt + 1e-6 && after > reachFt + 1e-6;
}

/** Fresh per-turn action economy. */
export const newEconomy = () => ({ actions: 1, actionsUsed: 0, bonus: false, attacksLeft: 0, attacksMade: 0, dash: 0, disengaged: false, taken: [], ready: '', bonusSpell: false, surged: false, standUpFt: 0, over: [] });

/**
 * Spend the Attack action for one attack: the first attack of an Attack action
 * uses an action and leaves the rest of its attacks (Extra Attack). Mutates
 * `eco`; returns 'attack' (one of the action's attacks), 'action' (a new action
 * was used) or 'over' (no action left: the HUD warns, the roll already happened).
 */
export function spendAttack(eco, perAction) {
  eco.attacksMade += 1;
  if (eco.attacksLeft > 0) {
    eco.attacksLeft -= 1;
    return 'attack';
  }
  if (eco.actionsUsed < eco.actions) {
    eco.actionsUsed += 1;
    eco.attacksLeft = Math.max(0, Math.trunc(perAction) - 1);
    eco.taken.push('Attack');
    return 'action';
  }
  eco.over.push('Attack');
  return 'over';
}

/**
 * Start-of-turn reminders for a creature.
 *   conds Set of conditions, exhaustion, canAct { actions, reasons }, speed { speed, reasons },
 *   concentration spell name or null, hp { hp, max } or null, isPC, standUp ft
 * Returns [{ kind: 'block' | 'warn' | 'info', text, condition? }].
 */
export function remindersFor({ conds = new Set(), exhaustion = 0, act = null, speed = null, concentration = null, hp = null, isPC = false, standUp = 0 } = {}) {
  const out = [];
  if (act && !act.actions) out.push({ kind: 'block', text: `Can’t act: ${act.reasons.join(', ')}` });
  if (hp && hp.max > 0 && hp.hp <= 0 && isPC) out.push({ kind: 'block', text: 'At 0 HP: roll a death saving throw.' , action: 'deathsave' });
  if (concentration) out.push({ kind: 'info', text: `Concentrating on ${concentration}. Taking damage means a CON save.` });
  if (speed && speed.speed === 0 && speed.reasons.length && (!act || act.actions)) out.push({ kind: 'warn', text: `Speed 0: ${speed.reasons.filter((r) => !/Prone/.test(r)).join(', ')}` });
  for (const c of conds) {
    if (!CONDITION_REMINDERS[c]) continue;
    const text = c === 'prone' && standUp > 0 ? `Prone: standing up costs half your speed (${standUp} ft); crawling costs double.` : CONDITION_REMINDERS[c];
    out.push({ kind: ['paralyzed', 'petrified', 'stunned', 'unconscious', 'incapacitated'].includes(c) ? 'block' : 'warn', text, condition: c });
  }
  if (exhaustion > 0) out.push({ kind: 'warn', text: `Exhaustion ${exhaustion}.`, condition: 'exhaustion' });
  return out;
}

/**
 * The next entry after the current turn in a visible initiative order (wraps).
 * Returns the entry or null.
 */
export function nextEntry(entries = [], turnId = null) {
  if (!entries.length || !turnId) return null;
  const i = entries.findIndex((e) => e.id === turnId);
  if (i === -1) return null;
  return entries.length > 1 ? entries[(i + 1) % entries.length] : null;
}

/** "25 ft" / "12.5 ft". */
export function feet(n) {
  const r = Math.round(finite(n) * 10) / 10;
  return `${Number.isInteger(r) ? r : r.toFixed(1)} ft`;
}
