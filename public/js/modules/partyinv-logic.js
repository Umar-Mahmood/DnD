// Party inventory (F-049): pure rules shared by the server, the browser and
// the tests. Coin math (SRD 5.1 exchange rates), fair splits, encumbrance
// (SRD 5.1 "Lifting and Carrying" + the optional variant), loot parsing and
// the per-viewer redaction of stash items.
//
// SRD 5.1 rules used here (System Reference Document 5.1 by Wizards of the
// Coast LLC, CC BY 4.0): 1 pp = 10 gp, 1 gp = 2 ep = 10 sp = 100 cp; fifty
// coins weigh a pound; carrying capacity = Strength x 15, push/drag/lift =
// Strength x 30; variant encumbrance: over 5 x Strength = encumbered (speed
// -10 ft), over 10 x Strength = heavily encumbered (speed -20 ft and
// disadvantage on Str/Dex/Con ability checks, attack rolls and saves).

export const COINS = ['cp', 'sp', 'ep', 'gp', 'pp'];
export const CP = { cp: 1, sp: 10, ep: 50, gp: 100, pp: 1000 };
export const COIN_NAMES = { cp: 'copper', sp: 'silver', ep: 'electrum', gp: 'gold', pp: 'platinum' };
export const COINS_PER_POUND = 50;
export const MAX_COIN = 999_999_999; // per denomination (same cap as a sheet's currency)

export const LIMITS = {
  stash: 500,
  pending: 200,
  log: 300,
  logView: 80,
  name: 80,
  notes: 500,
  tags: 8,
  tag: 24,
  qty: 99_999,
  weight: 9_999,
  value: 10_000_000,
  lootLines: 100,
  lootText: 8_000,
  split: 12,
};

export class InvError extends Error {}

export const emptyCoins = () => ({ cp: 0, sp: 0, ep: 0, gp: 0, pp: 0 });

/** Clean coins from untrusted input: non-negative integers (or signed with `signed`). */
export function cleanCoins(raw, { signed = false } = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = emptyCoins();
  for (const k of COINS) {
    const n = typeof src[k] === 'number' ? src[k] : typeof src[k] === 'string' && src[k].trim() !== '' ? Number(src[k]) : 0;
    if (!Number.isFinite(n)) throw new InvError(`${k} must be a number`);
    const v = Math.trunc(n);
    out[k] = Math.max(signed ? -MAX_COIN : 0, Math.min(MAX_COIN, v));
  }
  return out;
}

export const coinValueCp = (c) => COINS.reduce((s, k) => s + (c?.[k] ?? 0) * CP[k], 0);
export const coinCount = (c) => COINS.reduce((s, k) => s + Math.max(0, c?.[k] ?? 0), 0);
export const coinWeight = (c) => Math.round((coinCount(c) / COINS_PER_POUND) * 100) / 100;
export const isZero = (c) => COINS.every((k) => !c?.[k]);
export const negate = (c) => Object.fromEntries(COINS.map((k) => [k, -(c?.[k] ?? 0) || 0]));

/** a + b; throws InvError when a denomination would go negative or past the cap. */
export function addCoins(a, b) {
  const out = emptyCoins();
  for (const k of COINS) {
    const v = (a?.[k] ?? 0) + (b?.[k] ?? 0);
    if (v < 0) throw new InvError(`Not enough ${COIN_NAMES[k]} (${k})`);
    if (v > MAX_COIN) throw new InvError(`Too many ${k}`);
    out[k] = v;
  }
  return out;
}

/** "1,250 gp, 30 sp" (largest first); "no coins" when empty. */
export function formatCoins(c) {
  const parts = [...COINS].reverse().filter((k) => c?.[k]).map((k) => `${Number(c[k]).toLocaleString('en-US')} ${k}`);
  return parts.length ? parts.join(', ') : 'no coins';
}

/** "12.5 gp" style value of an amount of copper. */
export function formatGp(cp) {
  const gp = Math.round(cp) / 100;
  return `${gp.toLocaleString('en-US', { maximumFractionDigits: 2 })} gp`;
}

/** Fewest coins of the same value (no electrum unless `ep`, no platinum if `pp` is false). */
export function consolidate(c, { ep = false, pp = true } = {}) {
  let left = coinValueCp(c);
  const out = emptyCoins();
  const order = ['pp', 'gp', 'ep', 'sp', 'cp'].filter((k) => (k !== 'ep' || ep) && (k !== 'pp' || pp));
  for (const k of order) {
    out[k] = Math.floor(left / CP[k]);
    left -= out[k] * CP[k];
  }
  for (const k of COINS) if (out[k] > MAX_COIN) throw new InvError(`Too many ${k}`);
  return out;
}

/**
 * Exchange `amount` coins of `from` into `to` at SRD rates. The result must be
 * a whole number of coins (e.g. 3 sp cannot become gold). Returns the delta.
 */
export function exchange(from, to, amount) {
  if (!CP[from] || !CP[to]) throw new InvError('Unknown coin');
  const n = Math.trunc(Number(amount));
  if (!Number.isFinite(n) || n <= 0) throw new InvError('Exchange at least one coin');
  if (from === to) throw new InvError('Pick two different coins');
  const cp = n * CP[from];
  if (cp % CP[to]) throw new InvError(`${n} ${from} is not a whole number of ${to}`);
  const delta = emptyCoins();
  delta[from] = -n;
  delta[to] = cp / CP[to];
  return delta;
}

/**
 * Split coins between `n` shares of equal value.
 * - convert: false keeps denominations (each coin type is divided on its own;
 *   what cannot be divided stays in the remainder).
 * - convert: true breaks leftover coins into smaller ones (pp -> gp -> sp -> cp,
 *   ep -> sp) so the remainder is at most n - 1 copper.
 * Returns { shares: coins[n], remainder: coins, each: cp value of one share }.
 */
export function splitCoins(c, n, { convert = true } = {}) {
  const count = Math.trunc(n);
  if (!Number.isFinite(count) || count < 1) throw new InvError('Split between at least one character');
  const share = emptyCoins();
  const rest = { ...emptyCoins(), ...cleanCoins(c) };
  const down = { pp: ['gp', 10], gp: ['sp', 10], ep: ['sp', 5], sp: ['cp', 10] };
  for (const k of ['pp', 'gp', 'ep', 'sp', 'cp']) {
    share[k] = Math.floor(rest[k] / count);
    rest[k] -= share[k] * count;
    if (convert && rest[k] && down[k]) {
      const [to, rate] = down[k];
      rest[to] += rest[k] * rate;
      rest[k] = 0;
    }
  }
  return { shares: Array.from({ length: count }, () => ({ ...share })), remainder: rest, each: coinValueCp(share) };
}

/** What `split` must take out of the source: the shares together, as a signed delta (with conversions). */
export function splitDelta(source, result) {
  // After the split the source holds exactly the remainder (conversions included).
  return Object.fromEntries(COINS.map((k) => [k, result.remainder[k] - (source?.[k] ?? 0)]));
}

/**
 * Fair split of items by value between `n` people (longest-processing-time
 * greedy: the most valuable unit goes to whoever has the least so far; ties
 * go to the person with fewer units). Items: [{ id, qty, value }].
 * Returns { shares: [[{ id, qty }]], totals: [gp] }.
 */
export function fairSplitItems(items, n) {
  const count = Math.trunc(n);
  if (!Number.isFinite(count) || count < 1) throw new InvError('Split between at least one character');
  const units = [];
  for (const it of items) {
    const qty = Math.max(0, Math.min(LIMITS.qty, Math.trunc(it.qty) || 0));
    for (let i = 0; i < qty && units.length < 5000; i++) units.push({ id: it.id, value: Math.max(0, Number(it.value) || 0) });
  }
  units.sort((a, b) => b.value - a.value || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const totals = Array(count).fill(0);
  const sizes = Array(count).fill(0);
  const maps = Array.from({ length: count }, () => new Map());
  for (const u of units) {
    let best = 0;
    for (let i = 1; i < count; i++) {
      if (totals[i] < totals[best] - 1e-9 || (Math.abs(totals[i] - totals[best]) < 1e-9 && sizes[i] < sizes[best])) best = i;
    }
    totals[best] += u.value;
    sizes[best] += 1;
    maps[best].set(u.id, (maps[best].get(u.id) ?? 0) + 1);
  }
  return {
    shares: maps.map((m) => [...m].map(([id, qty]) => ({ id, qty }))),
    totals: totals.map((t) => Math.round(t * 100) / 100),
  };
}

// ------------------------------------------------------------ encumbrance

/**
 * Load of a sheet (data as in sheets-rules SCHEMA). `variant` turns on the SRD
 * variant encumbrance, `coins` counts coin weight (50 coins = 1 lb).
 */
export function encumbrance(data, { variant = false, coins = false } = {}) {
  const str = Math.max(1, Math.min(30, Number(data?.abilities?.str) || 10));
  const items = (Array.isArray(data?.inventory) ? data.inventory : []).reduce((s, i) => s + (Number(i.qty) || 0) * (Number(i.weight) || 0), 0);
  const coinLb = coins ? coinWeight(data?.currency) : 0;
  const weight = Math.round((items + coinLb) * 100) / 100;
  const capacity = str * 15;
  const push = str * 30;
  let status = 'ok';
  let speed = 0;
  if (weight > capacity) {
    status = weight > push ? 'immobile' : 'over';
    speed = null; // pushing/dragging only: speed 5 ft (or cannot move)
  } else if (variant && weight > str * 10) {
    status = 'heavy';
    speed = -20;
  } else if (variant && weight > str * 5) {
    status = 'encumbered';
    speed = -10;
  }
  return { str, weight, items: Math.round(items * 100) / 100, coinLb, capacity, push, encumberedAt: str * 5, heavyAt: str * 10, status, speed, variant: !!variant };
}

export const STATUS_TEXT = {
  ok: 'Unencumbered',
  encumbered: 'Encumbered (speed −10 ft)',
  heavy: 'Heavily encumbered (speed −20 ft; disadvantage on Str/Dex/Con checks, attacks and saves)',
  over: 'Over capacity: can only push or drag (speed 5 ft)',
  immobile: 'Over push/drag limit: cannot move it',
};

// ------------------------------------------------------------ items

// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001F\u007F-\u009F​-‏‪-‮⁦-⁩﻿]/g;
const clip = (s, max) => String(s ?? '').replace(CONTROL_RE, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const clipNotes = (s, max) => String(s ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000B-\u001F\u007F-\u009F​-‏‪-‮⁦-⁩﻿]/g, '').slice(0, max);
const numIn = (v, min, max, def, int = false) => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  if (!Number.isFinite(n)) return def;
  const c = Math.min(max, Math.max(min, n));
  return int ? Math.round(c) : Math.round(c * 100) / 100;
};
export const SRD_KEY_RE = /^[a-z0-9][a-z0-9-]{0,79}$/;

/** Clean the editable fields of an item (missing fields get defaults unless `partial`). */
export function cleanItemFields(raw, { partial = false } = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {};
  const has = (k) => Object.hasOwn(src, k);
  if (!partial || has('name')) out.name = clip(src.name, LIMITS.name) || 'Item';
  if (!partial || has('qty')) out.qty = numIn(src.qty, 1, LIMITS.qty, 1, true);
  if (!partial || has('weight')) out.weight = numIn(src.weight, 0, LIMITS.weight, 0);
  if (!partial || has('value')) out.value = numIn(src.value, 0, LIMITS.value, 0);
  if (!partial || has('notes')) out.notes = clipNotes(src.notes, LIMITS.notes);
  if (!partial || has('tags')) {
    const tags = [];
    for (const t of Array.isArray(src.tags) ? src.tags : typeof src.tags === 'string' ? src.tags.split(',') : []) {
      const c = clip(t, LIMITS.tag).toLowerCase();
      if (c && !tags.includes(c) && tags.length < LIMITS.tags) tags.push(c);
    }
    out.tags = tags;
  }
  if (!partial || has('srd')) out.srd = typeof src.srd === 'string' && SRD_KEY_RE.test(src.srd) ? src.srd : null;
  if (!partial || has('hidden')) out.hidden = src.hidden === true;
  if (!partial || has('unid')) out.unid = src.unid === true;
  if (!partial || has('alias')) out.alias = clip(src.alias, LIMITS.name);
  return out;
}

/** The name players see for an item. */
export const shownName = (item) => (item.unid ? item.alias || 'Unidentified item' : item.name);

/**
 * What a non-GM viewer receives for an item: nothing for hidden items; only
 * the placeholder name, qty and weight for unidentified ones.
 */
export function itemView(item, gm) {
  if (gm) return { ...item };
  if (item.hidden) return null;
  if (item.unid) return { id: item.id, name: shownName(item), qty: item.qty, weight: item.weight, value: null, notes: '', tags: [], srd: null, unid: true };
  const { hidden: _h, alias: _a, addedBy: _b, ...rest } = item;
  return { ...rest, unid: false };
}

/** Two stash entries that may merge into one stack. */
export function sameStack(a, b) {
  return (
    a.name.toLowerCase() === b.name.toLowerCase() && a.weight === b.weight && (a.value ?? 0) === (b.value ?? 0) && (a.srd ?? null) === (b.srd ?? null) &&
    !!a.hidden === !!b.hidden && !!a.unid === !!b.unid && (a.alias ?? '') === (b.alias ?? '') && (a.notes ?? '') === (b.notes ?? '')
  );
}

// ------------------------------------------------------------ loot parsing

const COIN_RE = /([\d][\d,]*)\s*(cp|sp|ep|gp|pp)\b/gi;
/** Coins in a text such as "1,200 gp, 30 pp". */
export function parseCoinsText(text) {
  const out = emptyCoins();
  for (const m of String(text).matchAll(COIN_RE)) out[m[2].toLowerCase()] = Math.min(MAX_COIN, out[m[2].toLowerCase()] + Number(m[1].replace(/,/g, '')));
  return out;
}
const onlyCoins = (line) => line.replace(COIN_RE, '').replace(/\b(and|coins?)\b/gi, '').replace(/[\s,;.+&]/g, '') === '';

/**
 * Pasted loot, one entry per line:
 *   "250 gp, 30 sp"                  coins
 *   "3x Potion of healing" / "Rope x2" / "Torch (5)"   quantities
 *   "Silver ewer (25 gp)" / "Ruby - 500 gp"            value per item
 *   "Cloak of Elvenkind — uncommon"  trailing rarity is dropped
 * Returns { items: [{ name, qty, value }], coins }.
 */
export function parseLootText(text) {
  const coins = emptyCoins();
  const items = [];
  const lines = String(text ?? '').slice(0, LIMITS.lootText).split(/\r?\n/);
  for (let line of lines) {
    line = line.replace(/^[\s\-*•·]+/, '').trim();
    if (!line) continue;
    if (onlyCoins(line)) {
      const c = parseCoinsText(line);
      for (const k of COINS) coins[k] = Math.min(MAX_COIN, coins[k] + c[k]);
      continue;
    }
    if (items.length >= LIMITS.lootLines) break;
    let qty = 1;
    let value = 0;
    let m;
    line = line.replace(/\s+[—–-]\s+(common|uncommon|rare|very rare|legendary|artifact)\s*$/i, '');
    if ((m = /^(\d{1,5})\s*[x×]\s*(.+)$/i.exec(line)) || (m = /^(\d{1,5})\s+(.+)$/.exec(line))) {
      qty = Number(m[1]);
      line = m[2];
    } else if ((m = /^(.+?)\s*[x×]\s*(\d{1,5})$/i.exec(line))) {
      line = m[1];
      qty = Number(m[2]);
    }
    if ((m = /^(.+?)\s*(?:\(|[—–-]\s*)([\d][\d,.]*)\s*(cp|sp|ep|gp|pp)\)?(?:\s*each)?$/i.exec(line))) {
      line = m[1];
      value = (Number(m[2].replace(/,/g, '')) * CP[m[3].toLowerCase()]) / 100;
    } else if ((m = /^(.+?)\s*\((\d{1,5})\)$/.exec(line))) {
      line = m[1];
      qty *= Number(m[2]);
    }
    const name = clip(line, LIMITS.name);
    if (!name) continue;
    items.push({ name, qty: Math.max(1, Math.min(LIMITS.qty, qty)), value: Math.min(LIMITS.value, Math.round(value * 100) / 100) });
  }
  return { items, coins };
}

/**
 * Loot from an F-048 generator result (type 'loot'): coins, gem and art
 * object stacks, magic items (with their SRD name for linking) and trinkets.
 * Returns { items: [{ name, qty, value, notes, tags, srdName? }], coins }.
 */
export function lootFromResult(result) {
  const coins = emptyCoins();
  const items = [];
  for (const line of Array.isArray(result?.lines) ? result.lines : []) {
    const text = String(line.text ?? '');
    if (line.key === 'coins') {
      const c = parseCoinsText(text);
      for (const k of COINS) coins[k] += c[k];
    } else if (line.key === 'gems' || line.key === 'art') {
      const m = /^(\d+)\s*×\s*([\d,]+)\s*gp[^:]*:\s*(.*)$/.exec(text);
      if (!m) continue;
      const value = Number(m[2].replace(/,/g, ''));
      items.push({
        name: line.key === 'gems' ? `Gemstone (${value} gp)` : `Art object (${value} gp)`,
        qty: Number(m[1]),
        value,
        notes: m[3].replace(/,\s*…$/, ''),
        tags: [line.key === 'gems' ? 'gem' : 'art', 'valuable'],
      });
    } else if (/^magic\d+$/.test(line.key)) {
      const [name, rarity] = text.split(' — ');
      items.push({ name: clip(name, LIMITS.name), qty: 1, value: 0, notes: '', tags: ['magic', ...(rarity ? [rarity.trim()] : [])], srdName: line.meta?.srd ?? null });
    } else if (line.key === 'trinket') {
      items.push({ name: clip(text, LIMITS.name), qty: 1, value: 0, notes: text.length > LIMITS.name ? clipNotes(text, LIMITS.notes) : '', tags: ['trinket'] });
    }
  }
  return { items, coins };
}
