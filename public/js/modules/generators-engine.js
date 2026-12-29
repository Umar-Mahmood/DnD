// Seeded random tables (F-048), shared by the server, the browser and tests.
//
// Everything a generator does is driven by a string seed: the same seed always
// gives the same result, on every machine. Weighted tables are arrays whose
// entries are either a value (weight 1) or `[weight, value]` (`w()` builds one).
//
// This is also the weighted-table engine the backlog asks F-037 (`tables`) to
// share: the server publishes it as `services.tables` when nobody else has.

const SEED_CHARS = 'abcdefghjkmnpqrstuvwxyz23456789'; // no look-alikes (i/l/1/o/0)
export const SEED_RE = /^[A-Za-z0-9_-]{1,24}$/;

/** 32-bit hash of a string (xmur3-style): the seed for the PRNG. */
export function hashSeed(str) {
  let h = 1779033703 ^ str.length;
  for (let i = 0; i < str.length; i++) {
    h = Math.imul(h ^ str.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  h = Math.imul(h ^ (h >>> 16), 2246822507);
  h = Math.imul(h ^ (h >>> 13), 3266489909);
  return (h ^= h >>> 16) >>> 0;
}

/** A fresh random seed (6 easy-to-read characters). */
export function randomSeed(len = 6) {
  const bytes = new Uint8Array(len);
  globalThis.crypto.getRandomValues(bytes);
  let s = '';
  for (const b of bytes) s += SEED_CHARS[b % SEED_CHARS.length];
  return s;
}

/** A weighted entry: `w(3, 'common thing')`. */
export const w = (weight, value) => [weight, value];
const isWeighted = (e) => Array.isArray(e) && e.length === 2 && typeof e[0] === 'number';

/**
 * Seeded RNG (mulberry32) with table helpers.
 *   rng.next() -> [0, 1)   rng.int(a, b) inclusive   rng.pick(table)   rng.chance(p)
 *   rng.dice('3d6+2')      rng.sample(table, n) (distinct)   rng.expand(text, tables)
 */
export function createRng(seed) {
  let a = hashSeed(String(seed));
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (min, max) => min + Math.floor(next() * (max - min + 1));
  const pickIndex = (table) => {
    if (!Array.isArray(table) || !table.length) throw new Error('Empty table');
    let total = 0;
    for (const e of table) total += isWeighted(e) ? e[0] : 1;
    let r = next() * total;
    for (let i = 0; i < table.length; i++) {
      r -= isWeighted(table[i]) ? table[i][0] : 1;
      if (r < 0) return i;
    }
    return table.length - 1;
  };
  const valueAt = (table, i) => (isWeighted(table[i]) ? table[i][1] : table[i]);
  const rng = {
    next,
    int,
    chance: (p) => next() < p,
    pick: (table) => valueAt(table, pickIndex(table)),
    /** `n` distinct entries (fewer if the table is smaller). */
    sample(table, n) {
      const pool = [...table];
      const out = [];
      while (out.length < n && pool.length) {
        const i = pickIndex(pool);
        out.push(valueAt(pool, i));
        pool.splice(i, 1);
      }
      return out;
    },
    /** Sum of a simple dice expression: `NdS`, `NdS+K`, `NdS×M` (`x` or `*` too), or a number. */
    dice(expr) {
      const m = /^\s*(\d+)d(\d+)\s*(?:([+-])\s*(\d+))?\s*(?:[x×*]\s*(\d+))?\s*$/i.exec(String(expr));
      if (!m) {
        const n = Number(expr);
        if (Number.isFinite(n)) return n;
        throw new Error(`Bad dice expression "${expr}"`);
      }
      let sum = 0;
      for (let i = 0; i < Number(m[1]); i++) sum += int(1, Number(m[2]));
      if (m[3]) sum += (m[3] === '-' ? -1 : 1) * Number(m[4]);
      if (m[5]) sum *= Number(m[5]);
      return Math.max(0, sum);
    },
    /** Replace `{name}` with a pick from `tables[name]` (recursively, 6 levels at most). */
    expand(text, tables, depth = 0) {
      return String(text).replace(/\{([a-zA-Z][\w.]*)\}/g, (all, key) => {
        const table = tables[key];
        if (!table || depth > 5) return all;
        const v = rng.pick(table);
        return rng.expand(typeof v === 'function' ? v(rng) : v, tables, depth + 1);
      });
    },
  };
  return rng;
}

/** Roll once on a weighted table with a seed (what F-037 `/table` needs). */
export function rollTable(table, seed = randomSeed()) {
  return { seed, value: createRng(seed).pick(table) };
}

export const capitalize = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
export const article = (s) => (/^[aeiou]/i.test(s) ? `an ${s}` : `a ${s}`);
