// Encounter math (F-016), shared by the server (server/modules/encounter) and
// the client (encounter.js). Pure functions only: no DOM, no I/O.
//
// 5e encounter building (2014 rules):
//   1. Each character's XP thresholds by level (easy / medium / hard / deadly)
//      are summed into the party's thresholds.
//   2. The monsters' base XP is summed, then multiplied by a factor that grows
//      with the number of monsters (more attackers = harder than raw XP says).
//   3. Party size shifts the multiplier one step: fewer than 3 characters use
//      the next higher multiplier, 6 or more the next lower.
//   4. The adjusted XP is compared with the party thresholds. Characters are
//      awarded the *base* XP, split evenly.

/** XP value of each challenge rating. */
import { isHex, hexSpawnPositions, snapDelta, snapTokenCenter } from './hex-geometry.js';

export const CR_XP = Object.freeze({
  0: 10, '1/8': 25, '1/4': 50, '1/2': 100, 1: 200, 2: 450, 3: 700, 4: 1100, 5: 1800, 6: 2300, 7: 2900, 8: 3900, 9: 5000, 10: 5900,
  11: 7200, 12: 8400, 13: 10000, 14: 11500, 15: 13000, 16: 15000, 17: 18000, 18: 20000, 19: 22000, 20: 25000, 21: 33000,
  22: 41000, 23: 50000, 24: 62000, 25: 75000, 26: 90000, 27: 105000, 28: 120000, 29: 135000, 30: 155000,
});

export const DIFFICULTIES = Object.freeze(['easy', 'medium', 'hard', 'deadly']);

/** XP thresholds per character level: [easy, medium, hard, deadly]. */
export const XP_THRESHOLDS = Object.freeze({
  1: [25, 50, 75, 100], 2: [50, 100, 150, 200], 3: [75, 150, 225, 400], 4: [125, 250, 375, 500],
  5: [250, 500, 750, 1100], 6: [300, 600, 900, 1400], 7: [350, 750, 1100, 1700], 8: [450, 900, 1400, 2100],
  9: [550, 1100, 1600, 2400], 10: [600, 1200, 1900, 2800], 11: [800, 1600, 2400, 3600], 12: [1000, 2000, 3000, 4500],
  13: [1100, 2200, 3400, 5100], 14: [1250, 2500, 3800, 5700], 15: [1400, 2800, 4300, 6400], 16: [1600, 3200, 4800, 7200],
  17: [2000, 3900, 5900, 8800], 18: [2100, 4200, 6300, 9500], 19: [2400, 4900, 7300, 10900], 20: [2800, 5700, 8500, 12700],
});

/** The multiplier ladder; party size moves one step along it. */
export const MULTIPLIER_STEPS = Object.freeze([0.5, 1, 1.5, 2, 2.5, 3, 4, 5]);

export const MAX_LEVEL = 20;
export const clampLevel = (level) => Math.min(MAX_LEVEL, Math.max(1, Math.trunc(Number(level)) || 1));

/** Numeric value of a CR string ("1/4" -> 0.25). */
export function crValue(cr) {
  const s = String(cr);
  if (s.includes('/')) {
    const [a, b] = s.split('/').map(Number);
    return b ? a / b : 0;
  }
  return Number(s) || 0;
}

/** Sum of the party's thresholds: { easy, medium, hard, deadly }. */
export function partyThresholds(levels) {
  const out = { easy: 0, medium: 0, hard: 0, deadly: 0 };
  for (const level of levels ?? []) {
    const row = XP_THRESHOLDS[clampLevel(level)];
    DIFFICULTIES.forEach((d, i) => {
      out[d] += row[i];
    });
  }
  return out;
}

/** Encounter multiplier for `monsterCount` monsters against `partySize` characters. */
export function multiplierFor(monsterCount, partySize = 4) {
  const n = Math.max(0, Math.trunc(monsterCount) || 0);
  if (!n) return 1;
  let i;
  if (n === 1) i = 1;
  else if (n === 2) i = 2;
  else if (n <= 6) i = 3;
  else if (n <= 10) i = 4;
  else if (n <= 14) i = 5;
  else i = 6;
  const size = Math.max(0, Math.trunc(partySize) || 0);
  if (size > 0 && size < 3) i += 1;
  else if (size >= 6) i -= 1;
  return MULTIPLIER_STEPS[Math.max(0, Math.min(MULTIPLIER_STEPS.length - 1, i))];
}

/** Difficulty for an adjusted XP against party thresholds: 'trivial' | easy | medium | hard | deadly. */
export function difficultyOf(adjustedXp, thresholds) {
  if (!thresholds || !thresholds.easy) return null;
  let out = 'trivial';
  for (const d of DIFFICULTIES) if (adjustedXp >= thresholds[d]) out = d;
  return out;
}

/**
 * Rate an encounter.
 *   monsters: [{ xp, count }]   levels: [characterLevel, ...]
 * -> { baseXp, count, multiplier, adjustedXp, thresholds, difficulty, partySize, perCharacter }
 * perCharacter is the base XP each character gets when it is split evenly.
 */
export function rateEncounter(monsters, levels) {
  let baseXp = 0;
  let count = 0;
  for (const m of monsters ?? []) {
    const c = Math.max(0, Math.trunc(Number(m?.count ?? 1)) || 0);
    const xp = Math.max(0, Number(m?.xp) || 0);
    baseXp += xp * c;
    count += c;
  }
  const partySize = (levels ?? []).length;
  const multiplier = multiplierFor(count, partySize || 4);
  const adjustedXp = Math.round(baseXp * multiplier);
  const thresholds = partyThresholds(levels);
  return {
    baseXp,
    count,
    multiplier,
    adjustedXp,
    thresholds,
    partySize,
    difficulty: partySize ? difficultyOf(adjustedXp, thresholds) : null,
    perCharacter: partySize ? Math.floor(baseXp / partySize) : 0,
  };
}

/** Split `total` XP among `n` characters: { each, remainder }. */
export function splitXp(total, n) {
  const t = Math.max(0, Math.trunc(total) || 0);
  const k = Math.max(0, Math.trunc(n) || 0);
  if (!k) return { each: 0, remainder: t };
  return { each: Math.floor(t / k), remainder: t % k };
}

/**
 * Adjusted-XP window a random encounter of `difficulty` should land in:
 * from that difficulty's threshold up to (not including) the next one. Deadly
 * is capped at 1.5x the deadly threshold so "deadly" does not mean "a TPK".
 */
export function targetWindow(difficulty, thresholds) {
  const i = DIFFICULTIES.indexOf(difficulty);
  if (i < 0 || !thresholds?.easy) return null;
  const lo = thresholds[difficulty];
  const hi = i < DIFFICULTIES.length - 1 ? thresholds[DIFFICULTIES[i + 1]] - 1 : Math.round(thresholds.deadly * 1.5);
  return { lo, hi, mid: Math.round((lo + hi) / 2) };
}

/**
 * Random encounter generator.
 *   candidates: [{ id, xp }]  (already filtered by environment and CR band)
 *   levels: party levels, difficulty: one of DIFFICULTIES
 *   rng: () => [0, 1)  (Math.random by default; injectable for tests)
 * Tries a few hundred shapes (a lone brute, a leader with minions, a pack, a
 * mixed band) and keeps the one whose adjusted XP lands nearest the middle of
 * the difficulty's window. Returns { groups: [{ id, count }], rating } or null
 * when nothing fits.
 */
export function generateEncounter({ candidates, levels, difficulty, rng = Math.random, attempts = 400, maxMonsters = 12 }) {
  const thresholds = partyThresholds(levels);
  const win = targetWindow(difficulty, thresholds);
  if (!win) return null;
  const partySize = levels.length;
  // Only monsters that fit the budget on their own (base XP, no multiplier) are useful.
  const pool = (candidates ?? []).filter((m) => m.xp > 0 && m.xp <= win.hi);
  if (!pool.length) return null;
  const pick = (list) => list[Math.floor(rng() * list.length) % list.length];
  const score = (groups) => {
    const count = groups.reduce((n, g) => n + g.count, 0);
    const base = groups.reduce((n, g) => n + g.xp * g.count, 0);
    const adjusted = base * multiplierFor(count, partySize);
    const inside = adjusted >= win.lo && adjusted <= win.hi;
    return { adjusted, inside, distance: Math.abs(adjusted - win.mid) };
  };
  /** Largest count of `m` (with `others` already in) whose adjusted XP stays <= win.hi. */
  const fill = (m, others, cap) => {
    let best = 0;
    for (let c = 1; c <= cap; c++) {
      const s = score([...others, { ...m, count: c }]);
      if (s.adjusted > win.hi) break;
      best = c;
      if (s.adjusted >= win.mid) break;
    }
    return best;
  };

  let best = null;
  for (let a = 0; a < attempts; a++) {
    const shape = Math.floor(rng() * 4); // 0 solo, 1 pack, 2 leader + minions, 3 mixed band
    const groups = [];
    if (shape === 0) {
      groups.push({ ...pick(pool), count: 1 });
    } else if (shape === 1) {
      const m = pick(pool);
      const c = fill(m, [], maxMonsters);
      if (!c) continue;
      groups.push({ ...m, count: c });
    } else {
      const kinds = shape === 2 ? 2 : 2 + Math.floor(rng() * 2);
      let lead = pick(pool);
      if (shape === 2) {
        // Leader: one of the stronger picks; minions: something weaker.
        for (let t = 0; t < 4; t++) {
          const x = pick(pool);
          if (x.xp > lead.xp) lead = x;
        }
        groups.push({ ...lead, count: 1 });
      }
      for (let k = groups.length; k < kinds; k++) {
        const weaker = pool.filter((m) => !groups.some((g) => g.id === m.id) && (shape !== 2 || m.xp < lead.xp));
        if (!weaker.length) break;
        const m = pick(weaker);
        const left = maxMonsters - groups.reduce((n, g) => n + g.count, 0);
        const cap = k === kinds - 1 ? left : Math.max(1, Math.min(left, 1 + Math.floor(rng() * 4)));
        const c = k === kinds - 1 ? fill(m, groups, cap) : Math.min(cap, fill(m, groups, cap) || 0);
        if (!c) continue;
        groups.push({ ...m, count: c });
      }
      if (!groups.length) continue;
    }
    const s = score(groups);
    const better = !best || (s.inside && !best.s.inside) || (s.inside === best.s.inside && s.distance < best.s.distance);
    if (better) best = { groups, s };
    if (s.inside && s.distance < (win.hi - win.lo) * 0.08) break; // close enough to the middle
  }
  if (!best || !best.s.inside) return null;
  const groups = best.groups.map((g) => ({ id: g.id, count: g.count }));
  return { groups, rating: rateEncounter(best.groups, levels) };
}

/**
 * Deploy formation: each monster group is a compact square block (the same
 * block the compendium's spawn lays out), and the blocks sit side by side with
 * a one-cell gap, up to `perRow` blocks per row, the whole formation centred
 * on (x, y). Returns, per group, the anchor point to pass to
 * services.compendium.spawn (its first token) plus the block rectangle.
 *   groups: [{ cells, count }]  grid: { size, snap, offsetX, offsetY }
 */
export function formation(groups, x, y, cellPx, grid = null, perRow = 3) {
  if (isHex(grid)) return hexFormation(groups, x, y, cellPx, grid, perRow);
  const blocks = groups.map((g) => {
    const cells = Math.max(0.25, Number(g.cells) || 1);
    const count = Math.max(1, Math.trunc(g.count) || 1);
    const step = Math.max(1, cells) * cellPx;
    const cols = Math.ceil(Math.sqrt(count));
    const rows = Math.ceil(count / cols);
    return { cells, count, step, cols, rows, w: cols * step, h: rows * step };
  });
  const gap = cellPx;
  const rowsOf = [];
  for (let i = 0; i < blocks.length; i += perRow) rowsOf.push(blocks.slice(i, i + perRow));
  const rowH = rowsOf.map((r) => Math.max(...r.map((b) => b.h)));
  const totalH = rowH.reduce((a, b) => a + b, 0) + gap * Math.max(0, rowsOf.length - 1);
  const out = [];
  let top = y - totalH / 2;
  rowsOf.forEach((row, ri) => {
    const rowW = row.reduce((a, b) => a + b.w, 0) + gap * (row.length - 1);
    let left = x - rowW / 2;
    for (const b of row) {
      const bTop = top + (rowH[ri] - b.h) / 2;
      let ax = left + b.step / 2 + Math.floor((b.cols - 1) / 2) * b.step;
      let ay = bTop + b.step / 2 + Math.floor((b.rows - 1) / 2) * b.step;
      if (grid?.snap) ({ x: ax, y: ay } = snapCenter(ax, ay, b.cells, grid));
      const dx = ax - (left + b.step / 2 + Math.floor((b.cols - 1) / 2) * b.step);
      const dy = ay - (bTop + b.step / 2 + Math.floor((b.rows - 1) / 2) * b.step);
      const positions = [];
      for (let k = 0; k < b.count; k++) {
        const c = k % b.cols;
        const r = Math.floor(k / b.cols);
        positions.push({ x: ax + (c - Math.floor((b.cols - 1) / 2)) * b.step, y: ay + (r - Math.floor((b.rows - 1) / 2)) * b.step });
      }
      out.push({ x: ax, y: ay, rect: { x: left + dx, y: bTop + dy, w: b.w, h: b.h }, step: b.step, cols: b.cols, rows: b.rows, count: b.count, cells: b.cells, positions });
      left += b.w + gap;
    }
    top += rowH[ri] + gap;
  });
  return out;
}

/**
 * Hex scenes (F-035): every group is the compendium's hex pack
 * (hexSpawnPositions) laid out at a snapped anchor; its block is the bounding
 * box of the footprints. Blocks are placed like the square formation, then
 * moved by whole lattice vectors (snapDelta), so the spawn the server lays out
 * from the anchor is exactly the ghost.
 */
function hexFormation(groups, x, y, cellPx, grid, perRow) {
  const g = { ...grid, size: cellPx };
  const blocks = groups.map((gr) => {
    const cells = Math.max(0.25, Number(gr.cells) || 1);
    const count = Math.max(1, Math.trunc(gr.count) || 1);
    const anchor = snapTokenCenter(x, y, cells, g);
    const positions = hexSpawnPositions(anchor.x, anchor.y, count, cells, g);
    const rad = (Math.max(1, cells) * cellPx) / 2;
    const x1 = Math.min(...positions.map((p) => p.x)) - rad;
    const y1 = Math.min(...positions.map((p) => p.y)) - rad;
    const x2 = Math.max(...positions.map((p) => p.x)) + rad;
    const y2 = Math.max(...positions.map((p) => p.y)) + rad;
    return { cells, count, anchor, positions, x1, y1, w: x2 - x1, h: y2 - y1, step: Math.max(1, cells) * cellPx };
  });
  const gap = cellPx;
  const rowsOf = [];
  for (let i = 0; i < blocks.length; i += perRow) rowsOf.push(blocks.slice(i, i + perRow));
  const rowH = rowsOf.map((r) => Math.max(...r.map((b) => b.h)));
  const totalH = rowH.reduce((a, b) => a + b, 0) + gap * Math.max(0, rowsOf.length - 1);
  const out = [];
  let top = y - totalH / 2;
  rowsOf.forEach((row, ri) => {
    const rowW = row.reduce((a, b) => a + b.w, 0) + gap * (row.length - 1);
    let left = x - rowW / 2;
    for (const b of row) {
      const bTop = top + (rowH[ri] - b.h) / 2;
      const raw = { x: left - b.x1, y: bTop - b.y1 };
      const d = grid?.snap === false ? raw : snapDelta(raw.x, raw.y, g);
      out.push({
        x: b.anchor.x + d.x, y: b.anchor.y + d.y,
        rect: { x: b.x1 + d.x, y: b.y1 + d.y, w: b.w, h: b.h },
        step: b.step, cols: b.count, rows: 1, count: b.count, cells: b.cells,
        positions: b.positions.map((p) => ({ x: p.x + d.x, y: p.y + d.y })),
      });
      left += b.w + gap;
    }
    top += rowH[ri] + gap;
  });
  return out;
}

/** Snap a token centre like the tokens module (square: corners for even footprints, cell centres for odd; hex: F-035). */
export function snapCenter(x, y, cells, grid) {
  return snapTokenCenter(x, y, cells, grid);
}

/** "3× Goblin, Bugbear" style summary of groups [{ name, count }]. */
export const groupsLabel = (groups) => groups.map((g) => (g.count > 1 ? `${g.count}× ${g.name}` : g.name)).join(', ');
