// Dice expression parser and roller.
//
// Supported grammar (case-insensitive, whitespace ignored):
//   expr     := ['+'|'-'] term (('+'|'-') term)*
//   term     := dice | integer
//   dice     := [count] 'd' (sides | '%') modifier*
//   modifier := 'kh'[n] | 'kl'[n] | 'k'[n]   keep highest/lowest n (default 1; 'k' = 'kh')
//             | 'dh'[n] | 'dl'[n]            drop highest/lowest n (default 1)
//             | '!'                          exploding dice (re-roll and add on max)
//
// Examples: d20, 2d20kh1+5, 4d6dl1, d100, d%, 3d8!+2, 1d20 - 1d4

import crypto from 'node:crypto';
import { UserError } from '../../core/errors.js';

export class DiceError extends UserError {
  constructor(message) {
    super(message);
    this.name = 'DiceError';
  }
}

export const LIMITS = Object.freeze({
  maxLength: 120,
  maxTerms: 20,
  maxCount: 100, // dice in one group
  maxTotalDice: 200,
  maxSides: 1000,
  maxConstant: 100000,
  maxExplosions: 100, // extra dice per group
});

const defaultRng = (sides) => crypto.randomInt(1, sides + 1);

/** Parse an expression into terms. Throws DiceError on invalid input. */
export function parseDice(input) {
  if (typeof input !== 'string') throw new DiceError('Dice expression must be text');
  const src = input.replace(/\s+/g, '').toLowerCase();
  if (!src) throw new DiceError('Empty dice expression');
  if (src.length > LIMITS.maxLength) throw new DiceError(`Dice expression too long (max ${LIMITS.maxLength} characters)`);

  let i = 0;
  const peek = () => src[i];
  const readInt = () => {
    const start = i;
    while (i < src.length && src[i] >= '0' && src[i] <= '9') i++;
    if (i === start) return null;
    if (i - start > 7) throw new DiceError('Number too large');
    return Number.parseInt(src.slice(start, i), 10);
  };

  const terms = [];
  let totalDice = 0;
  let sign = 1;
  if (peek() === '+' || peek() === '-') sign = src[i++] === '-' ? -1 : 1;

  for (;;) {
    if (terms.length >= LIMITS.maxTerms) throw new DiceError(`Too many terms (max ${LIMITS.maxTerms})`);
    const startPos = i;
    const n = readInt();

    if (peek() === 'd') {
      i++;
      const count = n ?? 1;
      let sides;
      if (peek() === '%') {
        i++;
        sides = 100;
      } else {
        sides = readInt();
        if (sides === null) throw new DiceError(`Missing die size at position ${i + 1}`);
      }
      if (count < 1 || count > LIMITS.maxCount) throw new DiceError(`Dice count must be 1-${LIMITS.maxCount}`);
      if (sides < 1 || sides > LIMITS.maxSides) throw new DiceError(`Die size must be 1-${LIMITS.maxSides}`);
      totalDice += count;
      if (totalDice > LIMITS.maxTotalDice) throw new DiceError(`Too many dice (max ${LIMITS.maxTotalDice})`);

      const term = { kind: 'dice', sign, count, sides, keep: null, explode: false };
      // Modifiers
      for (;;) {
        const two = src.slice(i, i + 2);
        if (two === 'kh' || two === 'kl' || two === 'dh' || two === 'dl') {
          if (term.keep) throw new DiceError('Only one keep/drop modifier per dice group');
          i += 2;
          term.keep = { mode: two, n: readInt() ?? 1 };
        } else if (peek() === 'k') {
          if (term.keep) throw new DiceError('Only one keep/drop modifier per dice group');
          i += 1;
          term.keep = { mode: 'kh', n: readInt() ?? 1 };
        } else if (peek() === '!') {
          if (term.explode) throw new DiceError('Duplicate "!" modifier');
          i += 1;
          term.explode = true;
        } else {
          break;
        }
      }
      if (term.keep) {
        const { mode, n: k } = term.keep;
        if (k < 0 || k > count) throw new DiceError(`Cannot ${mode[0] === 'k' ? 'keep' : 'drop'} ${k} of ${count} dice`);
      }
      if (term.explode && sides < 2) throw new DiceError('Exploding dice need at least 2 sides');
      terms.push(term);
    } else if (n !== null) {
      if (n > LIMITS.maxConstant) throw new DiceError(`Constant too large (max ${LIMITS.maxConstant})`);
      terms.push({ kind: 'const', sign, value: n });
    } else {
      const ch = src[startPos];
      throw new DiceError(ch === undefined ? 'Expression ends unexpectedly' : `Unexpected "${ch}" at position ${startPos + 1}`);
    }

    if (i >= src.length) break;
    const op = src[i++];
    if (op !== '+' && op !== '-') throw new DiceError(`Unexpected "${op}" at position ${i}`);
    sign = op === '-' ? -1 : 1;
    if (i >= src.length) throw new DiceError('Expression ends unexpectedly');
  }

  if (!terms.some((t) => t.kind === 'dice')) throw new DiceError('Expression must contain at least one die (e.g. d20)');
  return terms;
}

function notation(term) {
  let s = `${term.count}d${term.sides}`;
  if (term.explode) s += '!';
  if (term.keep) s += `${term.keep.mode}${term.keep.n}`;
  return s;
}

/**
 * Roll an expression. `rng(sides)` must return an integer in [1, sides]
 * (defaults to crypto.randomInt). Returns a JSON-safe result:
 * { expression, total, terms: [...], text, crit }
 */
export function rollDice(input, { rng = defaultRng } = {}) {
  const terms = parseDice(input);
  const out = [];
  let total = 0;

  for (const term of terms) {
    if (term.kind === 'const') {
      out.push({ kind: 'const', sign: term.sign, value: term.value });
      total += term.sign * term.value;
      continue;
    }

    const rolls = [];
    let explosions = 0;
    for (let d = 0; d < term.count; d++) {
      let value = rng(term.sides);
      rolls.push({ value, kept: true, exploded: false });
      while (term.explode && value === term.sides && explosions < LIMITS.maxExplosions) {
        explosions++;
        rolls[rolls.length - 1].exploded = true;
        value = rng(term.sides);
        rolls.push({ value, kept: true, exploded: false, bonus: true });
      }
    }

    if (term.keep) {
      // Sort indexes by value; ties resolved by original order for stability.
      const idx = rolls.map((_, k) => k).sort((a, b) => rolls[a].value - rolls[b].value || a - b);
      const { mode, n } = term.keep;
      const len = rolls.length;
      let drop;
      if (mode === 'kh') drop = idx.slice(0, Math.max(0, len - n));
      else if (mode === 'kl') drop = idx.slice(Math.min(n, len));
      else if (mode === 'dl') drop = idx.slice(0, n);
      else drop = idx.slice(Math.max(0, len - n)); // dh
      for (const k of drop) rolls[k].kept = false;
    }

    const value = rolls.reduce((sum, r) => sum + (r.kept ? r.value : 0), 0);
    total += term.sign * value;
    out.push({ kind: 'dice', sign: term.sign, count: term.count, sides: term.sides, notation: notation(term), rolls, value });
  }

  // Normalised expression and a human-readable breakdown.
  let expression = '';
  let text = '';
  out.forEach((t, k) => {
    const op = t.sign < 0 ? (k === 0 ? '-' : ' - ') : k === 0 ? '' : ' + ';
    expression += t.sign < 0 ? '-' : k === 0 ? '' : '+';
    if (t.kind === 'const') {
      expression += t.value;
      text += op + t.value;
    } else {
      expression += t.notation;
      const shown = t.rolls.map((r) => (r.kept ? String(r.value) : `~${r.value}~`) + (r.exploded ? '!' : '')).join(', ');
      text += `${op}${t.notation} [${shown}]`;
    }
  });
  text += ` = ${total}`;

  // Natural 20 / natural 1 on a d20 check (single kept d20 in the expression).
  let crit = null;
  const d20 = out.filter((t) => t.kind === 'dice' && t.sides === 20);
  if (d20.length === 1) {
    const kept = d20[0].rolls.filter((r) => r.kept);
    if (kept.length === 1) crit = kept[0].value === 20 ? 'success' : kept[0].value === 1 ? 'fail' : null;
  }

  return { expression, total, terms: out, text, crit };
}
