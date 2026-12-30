// Pure combat rules for F-031 (attack -> damage), shared by the server module
// (server/modules/combat), the client (combat.js) and tests. No DOM, no I/O.
// It is a helper of combat.js; it is NOT listed in index.json.

import { containsPoint, pxPerFoot } from './measure-geometry.js';
import { isHex, tokenHexes, hexToPixel } from './hex-geometry.js';
import { critExpression } from './sheets-rules.js';

export { critExpression };

export const ABILITIES = [
  { key: 'str', label: 'Strength', short: 'STR' },
  { key: 'dex', label: 'Dexterity', short: 'DEX' },
  { key: 'con', label: 'Constitution', short: 'CON' },
  { key: 'int', label: 'Intelligence', short: 'INT' },
  { key: 'wis', label: 'Wisdom', short: 'WIS' },
  { key: 'cha', label: 'Charisma', short: 'CHA' },
];
export const ABILITY_KEYS = ABILITIES.map((a) => a.key);
export const abilityShort = (key) => ABILITIES.find((a) => a.key === key)?.short ?? String(key ?? '').toUpperCase();

export const MODES = ['normal', 'adv', 'dis'];
/** The d20 part of an attack roll or save for a mode. */
export const d20For = (mode) => (mode === 'adv' ? '2d20kh1' : mode === 'dis' ? '2d20kl1' : '1d20');
/** "1d20" + 5 -> "1d20+5". */
export const withMod = (expr, mod) => (mod ? `${expr}${mod > 0 ? '+' : '-'}${Math.abs(mod)}` : expr);

/** Damage multipliers offered when applying damage: immune, resistant, normal, vulnerable. */
export const MULTIPLIERS = [0, 0.5, 1, 2];
export const MULTIPLIER_LABEL = { 0: 'Immune (0)', 0.5: 'Resist (½)', 1: 'Full', 2: 'Vulnerable (×2)' };

export const LIMITS = Object.freeze({ targets: 30, undo: 30, label: 60, damageExpr: 60 });

// Characters a damage expression may contain (the dice service parses it fully).
export const DAMAGE_RE = /^[0-9dDkKhHlL!%+\- ]*$/;

/** 5e concentration check DC: half the damage taken, at least 10. */
export function concentrationDC(damage) {
  return Math.max(10, Math.floor((Number(damage) || 0) / 2));
}

/**
 * Damage actually dealt to one target.
 *   base   rolled damage
 *   saved  true when the target made its saving throw (save effects only)
 *   half   "half damage on a successful save" (false: no damage on a success)
 *   mult   resistance (0.5) / vulnerability (2) / immunity (0); 5e rounds down
 */
export function finalDamage(base, { saved = false, half = true, mult = 1 } = {}) {
  let dmg = Math.max(0, Math.floor(Number(base) || 0));
  if (saved) dmg = half ? Math.floor(dmg / 2) : 0;
  const m = MULTIPLIERS.includes(mult) ? mult : 1;
  return Math.floor(dmg * m);
}

/**
 * Attack outcome against an AC. A natural 20 always hits (critical), a
 * natural 1 always misses. AC null (unknown) -> hit null (the GM decides).
 */
export function attackOutcome(roll, ac) {
  const crit = roll?.crit === 'success';
  const fumble = roll?.crit === 'fail';
  if (crit) return { hit: true, crit: true, fumble: false };
  if (fumble) return { hit: false, crit: false, fumble: true };
  if (ac === null || ac === undefined || !Number.isFinite(Number(ac))) return { hit: null, crit: false, fumble: false };
  return { hit: roll.total >= Number(ac), crit: false, fumble: false };
}

/** Does a token (centre x, y; `size` cells) stand in template t? Any covered cell centre counts. */
export function tokenInTemplate(t, token, grid, feetPerSquare) {
  const g = grid?.size > 0 ? grid : { size: 70, offsetX: 0, offsetY: 0 };
  const ppf = pxPerFoot(g, feetPerSquare);
  if (containsPoint(t, token.x, token.y, ppf)) return true;
  const n = Math.max(1, Math.round(Number(token.size) || 1));
  if (n <= 1) return false;
  if (isHex(g)) {
    // Hex scenes (F-035): any hex of the token's cluster (3 for large, 7 for huge...).
    return tokenHexes(g, token.x, token.y, n).some((h) => {
      const c = hexToPixel(g, h.q, h.r);
      return containsPoint(t, c.x, c.y, ppf);
    });
  }
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      const x = token.x + (i - (n - 1) / 2) * g.size;
      const y = token.y + (j - (n - 1) / 2) * g.size;
      if (containsPoint(t, x, y, ppf)) return true;
    }
  }
  return false;
}

/**
 * Damage defences from stat-block text (compendium NPC sheets keep
 * "Resistances ...", "Immunities ...", "Vulnerabilities ..." lines in
 * their features). Returns lower-case lists of the text after each keyword.
 */
export function parseDefenses(text) {
  const out = { vulnerable: [], resistant: [], immune: [] };
  const lines = String(text ?? '').split('\n');
  for (const line of lines) {
    const m = /^\s*(Vulnerabilities|Resistances|Immunities)\s+(.+)$/i.exec(line);
    if (!m) continue;
    const key = { vulnerabilities: 'vulnerable', resistances: 'resistant', immunities: 'immune' }[m[1].toLowerCase()];
    out[key].push(m[2].toLowerCase());
  }
  return out;
}

/**
 * Suggested multiplier for a damage type against parsed defences (or null).
 * "bludgeoning, piercing, and slashing from nonmagical attacks" counts: the
 * GM still confirms with one click.
 */
export function suggestMultiplier(defenses, damageType) {
  const types = String(damageType ?? '')
    .toLowerCase()
    .split(/[\/,]+/)
    .map((s) => s.replace(/[^a-z]/g, ''))
    .filter(Boolean);
  if (!types.length || !defenses) return null;
  const has = (list) => types.some((ty) => list.some((entry) => new RegExp(`\\b${ty}\\b`).test(entry)));
  if (has(defenses.immune)) return 0;
  if (has(defenses.resistant)) return 0.5;
  if (has(defenses.vulnerable)) return 2;
  return null;
}
