// SRD 5.1 condition effects (F-067), shared by the server (combat, sheet rolls)
// and the client (combat cards, token popover). Pure: no DOM, no I/O.
// A helper of combat.js; NOT listed in index.json.
//
// Everything works on plain inputs:
//   conds       Set / array of condition keys, or a per-key boolean object
//               (sheets keep `conditions: { poisoned: true }`)
//   exhaustion  0–6
//   version     '5.1' (levels with fixed effects, the SRD 5.1 table) or
//               '5.2' (−2 per level on every d20 test, −5 ft speed per level)
//
// Reasons are { effect, text, about } objects:
//   effect  'adv' | 'dis' | 'crit' (hits are critical) | 'fail' (auto-fail)
//           | 'penalty' (5.2 exhaustion, `value`) | 'block' (may not act) | 'note'
//   about   whose state the reason reveals: 'attacker' (the roller's own token),
//           'target', or 'both' (vision between them). Callers redact per viewer:
//           a reason is shown only to viewers who may see every token it is about.
//   text    player-safe wording; it never names a hidden token (frightened /
//           charmed sources are never named).

import { isHex, isGridless, tokenHexes, hexDistance } from './hex-geometry.js';

export const CONDITION_LABEL = Object.freeze({
  blinded: 'Blinded',
  charmed: 'Charmed',
  deafened: 'Deafened',
  frightened: 'Frightened',
  grappled: 'Grappled',
  incapacitated: 'Incapacitated',
  invisible: 'Invisible',
  paralyzed: 'Paralyzed',
  petrified: 'Petrified',
  poisoned: 'Poisoned',
  prone: 'Prone',
  restrained: 'Restrained',
  stunned: 'Stunned',
  unconscious: 'Unconscious',
});
export const CONDITION_KEYS = Object.freeze(Object.keys(CONDITION_LABEL));

/** Conditions that include "incapacitated" (no actions or reactions). */
export const INCAPACITATING = Object.freeze(['incapacitated', 'paralyzed', 'petrified', 'stunned', 'unconscious']);
/** Conditions whose STR and DEX saving throws fail automatically. */
export const AUTO_FAIL_STR_DEX = Object.freeze(['paralyzed', 'petrified', 'stunned', 'unconscious']);
/** Attacks against these have advantage. */
export const ATTACKED_WITH_ADV = Object.freeze(['blinded', 'paralyzed', 'petrified', 'restrained', 'stunned', 'unconscious']);
/** A hit from within 5 ft is a critical hit (SRD: paralyzed, unconscious only). */
export const AUTO_CRIT = Object.freeze(['paralyzed', 'unconscious']);

export const AUTOMATION_MODES = Object.freeze(['auto', 'suggest', 'off']);
export const EXHAUSTION_RULES = Object.freeze(['5.1', '5.2']);
export const MAX_EXHAUSTION = 6;
export const ADJACENT_FT = 5;

const label = (c) => CONDITION_LABEL[c] ?? c;

/** Any accepted shape -> Set of known condition keys. */
export function condSet(conds) {
  if (conds instanceof Set) return new Set([...conds].filter((c) => c in CONDITION_LABEL));
  if (Array.isArray(conds)) return new Set(conds.filter((c) => c in CONDITION_LABEL));
  if (conds && typeof conds === 'object') return new Set(Object.keys(conds).filter((c) => conds[c] === true && c in CONDITION_LABEL));
  return new Set();
}

const clampExh = (n) => Math.max(0, Math.min(MAX_EXHAUSTION, Math.trunc(Number(n)) || 0));
const cleanVersion = (v) => (v === '5.2' ? '5.2' : '5.1');

/**
 * Exhaustion effects for a level.
 *   5.1: 1 disadvantage on ability checks, 2 speed halved, 3 disadvantage on
 *        attack rolls and saving throws, 4 hit point maximum halved, 5 speed 0,
 *        6 death (effects are cumulative).
 *   5.2: every d20 test −2 × level, speed −5 ft × level, 6 death.
 */
export function exhaustionEffects(level, version = '5.1') {
  const n = clampExh(level);
  if (cleanVersion(version) === '5.2') {
    return { level: n, version: '5.2', checkDis: false, attackDis: false, saveDis: false, speedHalved: false, speedZero: false, hpMaxHalved: false, d20Penalty: n >= 1 && n < 6 ? -2 * n : 0, speedPenaltyFt: n >= 1 && n < 6 ? 5 * n : 0, dead: n >= 6 };
  }
  return { level: n, version: '5.1', checkDis: n >= 1, speedHalved: n >= 2, attackDis: n >= 3, saveDis: n >= 3, hpMaxHalved: n >= 4, speedZero: n >= 5, dead: n >= 6, d20Penalty: 0, speedPenaltyFt: 0 };
}

/** Hit point maximum after exhaustion (5.1 level 4+: halved, rounded down). */
export function effectiveMaxHp(max, exhaustion, version = '5.1') {
  const m = Math.max(0, Math.trunc(Number(max)) || 0);
  return exhaustionEffects(exhaustion, version).hpMaxHalved ? Math.floor(m / 2) : m;
}

/**
 * Speed after conditions and exhaustion. Returns { speed, reasons: [text] }.
 * Grappled, restrained (and the incapacitating conditions that say "can't move")
 * set it to 0; exhaustion halves it (5.1 level 2), sets it to 0 (level 5) or
 * lowers it by 5 ft per level (5.2).
 */
export function speedFor(base, conds, exhaustion = 0, version = '5.1') {
  const c = condSet(conds);
  let speed = Math.max(0, Number(base) || 0);
  const reasons = [];
  const zero = ['grappled', 'restrained', 'paralyzed', 'petrified', 'stunned', 'unconscious'].filter((k) => c.has(k));
  const ex = exhaustionEffects(exhaustion, version);
  if (zero.length) reasons.push(...zero.map(label));
  if (ex.speedZero || ex.dead) reasons.push(`Exhaustion ${ex.level}`);
  if (zero.length || ex.speedZero || ex.dead) return { speed: 0, reasons };
  if (ex.speedHalved) {
    speed = Math.floor(speed / 2);
    reasons.push(`Exhaustion ${ex.level} (halved)`);
  }
  if (ex.speedPenaltyFt) {
    speed = Math.max(0, speed - ex.speedPenaltyFt);
    reasons.push(`Exhaustion ${ex.level} (−${ex.speedPenaltyFt} ft)`);
  }
  if (c.has('prone')) reasons.push('Prone (crawling costs double)');
  return { speed, reasons };
}

/** Can the creature act? { actions, reactions, reasons: [text] } (incapacitated and the conditions that include it). */
export function canAct(conds, exhaustion = 0) {
  const c = condSet(conds);
  const reasons = INCAPACITATING.filter((k) => c.has(k)).map(label);
  if (clampExh(exhaustion) >= MAX_EXHAUSTION) reasons.push('Exhaustion 6 (dead)');
  return { actions: !reasons.length, reactions: !reasons.length, reasons };
}

/**
 * Classify an attack as melee or ranged from its range text ("5 ft",
 * "reach 10 ft", "30/120 ft", "range 80/320 ft") and kind. An explicit `reach`
 * ('melee' | 'ranged') wins. Returns { ranged, reachFt }.
 */
export function classifyAttack({ range = '', kind = 'weapon', reach = null } = {}) {
  const s = String(range ?? '').toLowerCase();
  const nums = (s.match(/\d+/g) ?? []).map(Number);
  let ranged;
  if (reach === 'melee' || reach === 'ranged') ranged = reach === 'ranged';
  else if (/ranged|range\b|\//.test(s)) ranged = true;
  else if (/reach|melee|touch/.test(s)) ranged = false;
  else if (nums.length) ranged = nums[0] > 10;
  else ranged = kind === 'spell'; // no range text: weapons melee, spell attacks ranged (Fire Bolt…)
  const reachFt = ranged ? (nums[0] ?? null) : nums.length ? Math.max(5, nums[0]) : 5;
  return { ranged, reachFt };
}

/**
 * Distance in feet between two tokens, edge to edge as on the table: the gap
 * between the nearest cells they occupy, so adjacent creatures are 5 ft apart
 * (on a 5-ft grid) and a creature is 0 ft from itself.
 *   a, b  { x, y, size }  (centres in px, size in cells)
 *   opts  { grid: { size, type? }, feetPerSquare = 5, diagonal: '5' | '5105' | 'euclid' }
 * Square grids measure cell to cell with the scene's diagonal rule, hex grids
 * count hex steps between the nearest hexes of both footprints (F-035), and
 * gridless scenes measure straight lines.
 */
export function tokenDistanceFt(a, b, { grid, feetPerSquare = 5, diagonal = '5' } = {}) {
  if (!a || !b) return null;
  const size = grid?.size > 0 ? grid.size : 70;
  const fps = feetPerSquare > 0 ? feetPerSquare : 5;
  const na = Math.max(1, Number(a.size) || 1);
  const nb = Math.max(1, Number(b.size) || 1);
  const g = { ...grid, size };
  if (isHex(g)) {
    let best = Infinity;
    const ha = tokenHexes(g, a.x, a.y, na);
    const hb = tokenHexes(g, b.x, b.y, nb);
    for (const p of ha) for (const q of hb) best = Math.min(best, hexDistance(p, q));
    if (Number.isFinite(best)) return best * fps;
  }
  const reach = (na - 1) / 2 + (nb - 1) / 2;
  const gx = Math.max(0, Math.abs(a.x - b.x) / size - reach);
  const gy = Math.max(0, Math.abs(a.y - b.y) / size - reach);
  const gridded = !isHex(g) && !isGridless(g) && diagonal !== 'euclid';
  if (gridded) {
    const dx = Math.round(gx);
    const dy = Math.round(gy);
    const straight = Math.max(dx, dy);
    const diag = Math.min(dx, dy);
    return (diagonal === '5105' ? straight + Math.floor(diag / 2) : straight) * fps;
  }
  // Gridless / euclidean: centre distance minus the bodies, +1 cell so touching = 5 ft.
  const d = Math.hypot(a.x - b.x, a.y - b.y) / size - (na + nb) / 2 + 1;
  return Math.max(0, Math.round(d * fps * 100) / 100);
}

/** Within 5 ft? Unknown distance (null) -> null. */
export const withinFive = (ft) => (ft === null || ft === undefined || !Number.isFinite(ft) ? null : ft <= ADJACENT_FT + 1e-6);

/**
 * Condition effects on one attack roll.
 *   attacker { conds, exhaustion }        target { conds, exhaustion }
 *   ranged        melee or ranged attack (classifyAttack)
 *   distanceFt    tokenDistanceFt, or null when unknown
 *   targetSees    can the target see the attacker?  true / false / null (unknown: no vision data)
 *   attackerSees  can the attacker see the target?  true / false / null
 *   frightenedInSight  is the source of the attacker's fear in sight? (null = assume yes)
 *   charmedByTarget    the target is the attacker's charmer
 *   version       exhaustion rules
 * Returns { reasons, autoCrit, blocked, penalty }.
 */
export function attackEffects({ attacker = {}, target = {}, ranged = false, distanceFt = null, targetSees = null, attackerSees = null, frightenedInSight = null, charmedByTarget = false, version = '5.1' } = {}) {
  const a = condSet(attacker.conds);
  const t = condSet(target.conds);
  const near = withinFive(distanceFt);
  const close = near ?? !ranged; // unknown distance: melee counts as within 5 ft
  const reasons = [];
  const add = (effect, text, about, extra) => reasons.push({ effect, text, about, ...extra });

  // --- the attacker's own state
  const blocked = canAct(a, attacker.exhaustion);
  for (const r of blocked.reasons) add('block', r, 'attacker');
  if (charmedByTarget && a.has('charmed')) add('block', 'Charmed (can’t attack the charmer)', 'both');
  if (a.has('blinded')) add('dis', 'Blinded', 'attacker');
  if (a.has('poisoned')) add('dis', 'Poisoned', 'attacker');
  if (a.has('prone')) add('dis', 'Prone', 'attacker');
  if (a.has('restrained')) add('dis', 'Restrained', 'attacker');
  if (a.has('frightened') && frightenedInSight !== false) add('dis', 'Frightened (source in sight)', 'attacker');
  if (a.has('invisible') && targetSees !== true) add('adv', 'Invisible', 'attacker');
  else if (targetSees === false) add('adv', 'target can’t see the attacker', 'both');
  const ex = exhaustionEffects(attacker.exhaustion, version);
  if (ex.attackDis) add('dis', `Exhaustion ${ex.level}`, 'attacker');
  if (ex.d20Penalty) add('penalty', `Exhaustion ${ex.level} (${ex.d20Penalty})`, 'attacker', { value: ex.d20Penalty });

  // --- the target's state
  for (const k of ATTACKED_WITH_ADV) if (t.has(k)) add('adv', `target ${label(k)}`, 'target');
  if (t.has('prone')) {
    if (close) add('adv', `target Prone (${near === null ? 'melee' : 'within 5 ft'})`, 'target');
    else add('dis', `target Prone (${near === null ? 'ranged' : 'beyond 5 ft'})`, 'target');
  }
  if (t.has('invisible') && attackerSees !== true) add('dis', 'target Invisible', 'target');
  else if (attackerSees === false && !a.has('blinded')) add('dis', 'target unseen', 'both');

  const critBy = AUTO_CRIT.filter((k) => t.has(k));
  const autoCrit = critBy.length > 0 && close;
  if (autoCrit) add('crit', `target ${label(critBy[0])} (within 5 ft)`, 'target');

  return { reasons, autoCrit, blocked: reasons.filter((r) => r.effect === 'block'), penalty: ex.d20Penalty };
}

/**
 * Condition effects on a saving throw of `ability` ('str'…'cha'; null for a
 * death save). Returns { reasons, autoFail, penalty }.
 */
export function saveEffects({ conds, exhaustion = 0, ability = null, version = '5.1' } = {}) {
  const c = condSet(conds);
  const reasons = [];
  let autoFail = false;
  if (ability === 'str' || ability === 'dex') {
    const by = AUTO_FAIL_STR_DEX.filter((k) => c.has(k));
    if (by.length) {
      autoFail = true;
      reasons.push({ effect: 'fail', text: label(by[0]), about: 'target' });
    }
  }
  if (ability === 'dex' && c.has('restrained')) reasons.push({ effect: 'dis', text: 'Restrained (DEX save)', about: 'target' });
  const ex = exhaustionEffects(exhaustion, version);
  if (ex.saveDis) reasons.push({ effect: 'dis', text: `Exhaustion ${ex.level}`, about: 'target' });
  if (ex.d20Penalty) reasons.push({ effect: 'penalty', text: `Exhaustion ${ex.level} (${ex.d20Penalty})`, about: 'target', value: ex.d20Penalty });
  return { reasons, autoFail, penalty: ex.d20Penalty };
}

/**
 * Condition effects on an ability check (skills and initiative are checks).
 * Blinded / deafened only fail checks that need sight / hearing: notes, the
 * GM decides. Returns { reasons, penalty }.
 */
export function checkEffects({ conds, exhaustion = 0, frightenedInSight = null, version = '5.1' } = {}) {
  const c = condSet(conds);
  const reasons = [];
  if (c.has('poisoned')) reasons.push({ effect: 'dis', text: 'Poisoned', about: 'attacker' });
  if (c.has('frightened') && frightenedInSight !== false) reasons.push({ effect: 'dis', text: 'Frightened (source in sight)', about: 'attacker' });
  const ex = exhaustionEffects(exhaustion, version);
  if (ex.checkDis) reasons.push({ effect: 'dis', text: `Exhaustion ${ex.level}`, about: 'attacker' });
  if (ex.d20Penalty) reasons.push({ effect: 'penalty', text: `Exhaustion ${ex.level} (${ex.d20Penalty})`, about: 'attacker', value: ex.d20Penalty });
  if (c.has('blinded')) reasons.push({ effect: 'note', text: 'Blinded (fails checks that need sight)', about: 'attacker' });
  if (c.has('deafened')) reasons.push({ effect: 'note', text: 'Deafened (fails checks that need hearing)', about: 'attacker' });
  return { reasons, penalty: ex.d20Penalty };
}

/**
 * Combine the roller's chosen mode with condition reasons (SRD: advantage and
 * disadvantage cancel, however many of each). Returns
 * { mode, adv: bool, dis: bool, cancelled: bool }.
 */
export function combineMode(chosen = 'normal', reasons = []) {
  const adv = chosen === 'adv' || reasons.some((r) => r.effect === 'adv');
  const dis = chosen === 'dis' || reasons.some((r) => r.effect === 'dis');
  return { mode: adv && dis ? 'normal' : adv ? 'adv' : dis ? 'dis' : 'normal', adv, dis, cancelled: adv && dis };
}

/**
 * Reasons a viewer may see: `can(about)` says whether the viewer may see the
 * token(s) a reason is about ('attacker' | 'target' | 'both').
 */
export function visibleReasons(reasons, can) {
  return (reasons ?? []).filter((r) => can(r.about));
}

const EFFECT_WORD = { adv: 'Advantage', dis: 'Disadvantage', crit: 'Hits are critical', fail: 'Fails automatically', penalty: 'Penalty', block: 'Can’t act', note: 'Note' };

/**
 * "Disadvantage: Poisoned; Advantage: target Prone (within 5 ft)" — the why
 * line for a card. Returns [] when there is nothing to say. With `cancelled`
 * it ends with "cancel out".
 */
export function describeReasons(reasons, { cancelled = false } = {}) {
  const groups = new Map();
  for (const r of reasons ?? []) {
    const w = EFFECT_WORD[r.effect] ?? r.effect;
    if (!groups.has(w)) groups.set(w, []);
    if (!groups.get(w).includes(r.text)) groups.get(w).push(r.text);
  }
  const out = [...groups].map(([w, list]) => `${w}: ${list.join(', ')}`);
  if (cancelled) out.push('advantage and disadvantage cancel out');
  return out;
}
