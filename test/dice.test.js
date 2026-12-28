import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDice, rollDice, DiceError, LIMITS } from '../server/modules/dice/parser.js';

/** RNG that returns the given values in order (then repeats the last). */
const seq = (...values) => {
  let i = 0;
  return () => values[Math.min(i++, values.length - 1)];
};

test('parses simple and compound expressions', () => {
  assert.deepEqual(parseDice('d20'), [{ kind: 'dice', sign: 1, count: 1, sides: 20, keep: null, explode: false }]);
  const terms = parseDice('2d20kh1 + 5');
  assert.equal(terms.length, 2);
  assert.deepEqual(terms[0].keep, { mode: 'kh', n: 1 });
  assert.deepEqual(terms[1], { kind: 'const', sign: 1, value: 5 });
  assert.equal(parseDice('d%')[0].sides, 100);
  assert.equal(parseDice('D100')[0].sides, 100);
  assert.deepEqual(parseDice('4d6k3')[0].keep, { mode: 'kh', n: 3 });
  assert.equal(parseDice('1d20-1d4')[1].sign, -1);
  assert.equal(parseDice('-2+d6')[0].sign, -1);
});

test('rolls 2d20kh1+5 keeping the highest', () => {
  const r = rollDice('2d20kh1+5', { rng: seq(7, 15) });
  assert.equal(r.total, 20);
  assert.deepEqual(r.terms[0].rolls.map((x) => x.kept), [false, true]);
  assert.equal(r.expression, '2d20kh1+5');
  assert.equal(r.text, '2d20kh1 [~7~, 15] + 5 = 20');
});

test('rolls 2d20kl1 keeping the lowest (disadvantage)', () => {
  const r = rollDice('2d20kl1', { rng: seq(7, 15) });
  assert.equal(r.total, 7);
});

test('rolls 4d6dl1 dropping the lowest', () => {
  const r = rollDice('4d6dl1', { rng: seq(3, 1, 6, 4) });
  assert.equal(r.total, 13);
  assert.deepEqual(r.terms[0].rolls.map((x) => x.kept), [true, false, true, true]);
});

test('drop highest and ties are stable', () => {
  const r = rollDice('3d6dh1', { rng: seq(5, 5, 2) });
  assert.equal(r.total, 7);
  assert.deepEqual(r.terms[0].rolls.map((x) => x.kept), [true, false, true]);
});

test('d100 and subtraction', () => {
  assert.equal(rollDice('d100', { rng: seq(42) }).total, 42);
  assert.equal(rollDice('1d20 - 1d4 - 2', { rng: seq(10, 3) }).total, 5);
  assert.equal(rollDice('1d20 - 1d4 - 2', { rng: seq(10, 3) }).expression, '1d20-1d4-2');
});

test('exploding dice', () => {
  const r = rollDice('2d6!', { rng: seq(6, 6, 2, 3) });
  assert.equal(r.total, 17);
  assert.equal(r.terms[0].rolls.length, 4);
  assert.equal(r.terms[0].rolls[0].exploded, true);
});

test('exploding dice are capped', () => {
  const r = rollDice('1d6!', { rng: () => 6 });
  assert.equal(r.terms[0].rolls.length, LIMITS.maxExplosions + 1);
});

test('natural 20 and natural 1 are flagged on single d20 rolls', () => {
  assert.equal(rollDice('1d20+3', { rng: seq(20) }).crit, 'success');
  assert.equal(rollDice('d20', { rng: seq(1) }).crit, 'fail');
  assert.equal(rollDice('2d20kh1', { rng: seq(1, 20) }).crit, 'success');
  assert.equal(rollDice('d20', { rng: seq(12) }).crit, null);
  assert.equal(rollDice('2d20', { rng: seq(20, 20) }).crit, null);
});

test('default RNG stays within bounds', () => {
  for (let i = 0; i < 300; i++) {
    const r = rollDice('3d6');
    for (const roll of r.terms[0].rolls) assert.ok(roll.value >= 1 && roll.value <= 6);
    assert.ok(r.total >= 3 && r.total <= 18);
  }
});

test('rejects invalid expressions with friendly errors', () => {
  const bad = ['', '   ', 'abc', '2d', 'd', '5', '1d20+', '1d20++2', '1d20*2', '<script>', '101d6', '1d1001', '3d6kh4', '2d6kh1kl1', '0d6', `${'1d6+'.repeat(30)}1`, 'x'.repeat(500), 'd20dz'];
  for (const expr of bad) assert.throws(() => rollDice(expr), DiceError, `expected "${expr}" to be rejected`);
  assert.throws(() => rollDice(null), DiceError);
  assert.throws(() => rollDice('100d6+100d6+1d6'), /Too many dice/);
});
