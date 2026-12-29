// GM generators (F-048): the generator definitions and the reproducible
// "recipe" model, shared by the server (chat commands, journal, NPC sheets),
// the browser (instant results) and tests.
//
// A result is fully described by its recipe:
//   { type, seed, opts, over: { lineKey: lineSeed }, locked: { lineKey: text } }
// - `seed` decides everything not overridden (the layout: how many lines, and
//   each line's own seed `${seed}|${key}`).
// - Rerolling one line stores a new seed for it in `over`.
// - Locking a line stores its text in `locked`; it then survives a new seed.
// The same recipe gives the same result everywhere (see test/generators.test.js).

import { createRng, randomSeed, SEED_RE, capitalize, article } from './generators-engine.js';
import * as D from './generators-data.js';
import { EQUIPMENT, MAGIC_ITEMS, LODGING, SRD_ATTRIBUTION } from './generators-srd.js';

export { SRD_ATTRIBUTION, randomSeed, SEED_RE };
export const LIMITS = { lockedText: 300, lines: 40, title: 80 };

// ------------------------------------------------------------------ money

const UNIT_CP = { cp: 1, sp: 10, ep: 50, gp: 100, pp: 1000 };
/** A price in copper as the coins a shopkeeper would quote: 250 -> "2 gp 5 sp". */
export function formatCp(cp) {
  cp = Math.max(0, Math.round(cp));
  if (cp === 0) return '0 cp';
  const gp = Math.floor(cp / 100);
  const sp = Math.floor((cp % 100) / 10);
  const c = cp % 10;
  const parts = [];
  if (gp) parts.push(`${gp.toLocaleString('en-US')} gp`);
  if (sp) parts.push(`${sp} sp`);
  if (c) parts.push(`${c} cp`);
  return parts.join(' ');
}
const fmtN = (n) => Math.round(n).toLocaleString('en-US');
const priceOf = (row) => row[1] * UNIT_CP[row[2]];
const eqLabel = (row) => (row[5] > 1 ? `${row[0]} (${row[5]})` : row[0]);

/** A pick that avoids values already used by earlier lines of the same result. */
function pickFresh(rng, table, used, show = (v) => String(v)) {
  const fresh = table.filter((e) => {
    const v = Array.isArray(e) && typeof e[0] === 'number' && e.length === 2 ? e[1] : e;
    const s = show(v).toLowerCase();
    return !used.some((u) => u.toLowerCase().includes(s));
  });
  return rng.pick(fresh.length ? fresh : table);
}
const usedTexts = (c, prefix) => c.lines().filter((l) => l.key.startsWith(prefix)).map((l) => l.text);

// ------------------------------------------------------------------ people helpers

function genderOf(rng, g) {
  return g === 'f' || g === 'm' || g === 'n' ? g : rng.pick([[9, 'f'], [9, 'm'], [2, 'n']]);
}
function givenName(rng, culture, g) {
  const c = D.CULTURES[culture];
  let name = rng.pick(c.start) + rng.pick(c.mid) + rng.pick(c.end[g]);
  name = name.replace(/(.)\1\1+/g, '$1$1');
  return capitalize(name.toLowerCase());
}
/** "Given Family" for a culture (some cultures often go without a family name). */
export function personName(rng, ancestry, g) {
  const a = D.ANCESTRIES[ancestry] ?? D.ANCESTRIES.human;
  const culture = rng.pick(a.cultures);
  const gender = genderOf(rng, g);
  const given = givenName(rng, culture, gender);
  const family = D.CULTURES[culture].family(rng, given);
  return { name: family ? `${given} ${family}` : given, culture };
}
const ancestryKey = (rng, value) => (D.ANCESTRIES[value] ? value : rng.pick(D.ANCESTRY_WEIGHTS));
const ancestryFromLabel = (text) => Object.keys(D.ANCESTRIES).find((k) => D.ANCESTRIES[k].label.toLowerCase() === String(text).trim().toLowerCase()) ?? 'human';
function shortNpc(rng, ancestry = null) {
  const a = ancestryKey(rng, ancestry);
  const { name } = personName(rng, a, 'any');
  return `${name} (${D.ANCESTRIES[a].label.toLowerCase()}) — ${rng.pick(D.TRAITS).replace(/\.$/, '').toLowerCase()}`;
}

// ------------------------------------------------------------------ option lists

const ANCESTRY_CHOICES = [['', 'Any ancestry'], ...Object.entries(D.ANCESTRIES).map(([k, a]) => [k, a.label])];
const ROLE_CHOICES = [['', 'Any role'], ...Object.keys(D.ROLES).map((k) => [k, capitalize(k)])];
const GENDER_CHOICES = [['', 'Any names'], ['f', 'Feminine names'], ['m', 'Masculine names'], ['n', 'Neutral names']];
const BAND_CHOICES = Object.entries(D.LOOT_BANDS).map(([k, b]) => [k, b.label]);
const MODE_CHOICES = [['hoard', 'Hoard'], ['individual', 'Individual']];
const QUALITY_CHOICES = [['', 'Any quality'], ...Object.entries(D.TAVERN_QUALITY).map(([k, q]) => [k, q.label])];
const THEME_CHOICES = [['', 'Any theme'], ...Object.entries(D.DUNGEON_THEMES).map(([k, t]) => [k, t.label])];
const CLIMATE_CHOICES = Object.entries(D.CLIMATES).map(([k, c]) => [k, c.label]);
const SEASON_CHOICES = D.SEASONS.map((s) => [s, capitalize(s)]);
const TONE_CHOICES = [['', 'Any tone'], ...Object.keys(D.HOOKS.tones).map((k) => [k, capitalize(k)])];
const NAME_KINDS = { mixed: 'Mixed', person: 'People', town: 'Towns & villages', region: 'Regions', ship: 'Ships', tavern: 'Taverns & inns', shop: 'Shops' };

// ------------------------------------------------------------------ shops

const eqWhere = (fn) => EQUIPMENT.filter(fn);
const named = (...names) => EQUIPMENT.filter((r) => names.includes(r[0]));
export const SHOP_KINDS = {
  general: { label: 'General store', stock: () => eqWhere((r) => r[3] === 'Adventuring Gear' && ['Standard Gear', 'Ammunition', 'Equipment Packs'].includes(r[4])) },
  blacksmith: { label: 'Blacksmith & armorer', stock: () => eqWhere((r) => (r[3] === 'Weapon' && r[4].endsWith('melee')) || (r[3] === 'Armor' && ['Medium', 'Heavy', 'Shield'].includes(r[4]))) },
  bowyer: { label: 'Bowyer & fletcher', stock: () => eqWhere((r) => (r[3] === 'Weapon' && r[4].endsWith('ranged')) || r[4] === 'Ammunition' || /^Case, crossbow|^Quiver/.test(r[0])) },
  leather: { label: 'Leatherworker', stock: () => eqWhere((r) => (r[3] === 'Armor' && r[4] === 'Light') || /^(Backpack|Pouch|Saddlebags|Waterskin|Whip|Sling|Saddle)/.test(r[0]) || r[0] === "Leatherworker's Tools") },
  alchemist: { label: 'Alchemist & herbalist', stock: () => named('Acid (vial)', "Alchemist's fire (flask)", 'Antitoxin (vial)', "Healer's Kit", 'Herbalism Kit', "Poisoner's Kit", 'Perfume (vial)', 'Vial', 'Oil (flask)', "Alchemist's Supplies", 'Soap', 'Bottle, glass', 'Potion of healing', 'Poison, basic (vial)') },
  tools: { label: 'Tools & instruments', stock: () => eqWhere((r) => r[3] === 'Tools') },
  stable: { label: 'Stable & cartwright', stock: () => eqWhere((r) => r[3] === 'Mounts and Vehicles' && r[4] !== 'Waterborne Vehicles' && !r[0].startsWith('Barding')) },
  temple: { label: 'Temple supplier', stock: () => eqWhere((r) => r[4] === 'Holy Symbols' || r[4] === 'Druidic Foci' || ['Holy water (flask)', 'Candle', 'Book', "Priest's Pack", 'Robes', 'Bell', 'Lamp', 'Ink (1 ounce bottle)', 'Parchment (one sheet)'].includes(r[0])) },
  arcane: { label: 'Arcane curios', stock: () => eqWhere((r) => r[4] === 'Arcane Foci' || ['Component pouch', 'Spellbook', 'Ink (1 ounce bottle)', 'Ink pen', 'Paper (one sheet)', 'Hourglass', 'Magnifying glass', 'Vial', 'Scale, merchant\'s', "Scholar's Pack"].includes(r[0])), magic: true },
};
const SHOP_CHOICES = [['', 'Any shop'], ...Object.entries(SHOP_KINDS).map(([k, s]) => [k, s.label])];

// House asking prices for magic items (not SRD data: the SRD gives none).
const MAGIC_PRICE = { common: [50, 100], uncommon: [150, 500], rare: [1000, 5000], 'very rare': [8000, 40000], legendary: [60000, 200000] };
const magicOf = (rarity) => MAGIC_ITEMS.filter((m) => m[1] === rarity);
const SRD_WEAPON_NAMES = EQUIPMENT.filter((r) => r[3] === 'Weapon').map((r) => r[0].toLowerCase());
const SRD_ARMOR_NAMES = EQUIPMENT.filter((r) => r[3] === 'Armor' && r[4] !== 'Shield').map((r) => r[0].toLowerCase());
/** Display text of a magic item; generic "Weapon, +1" style items get a concrete SRD base item. */
function magicText(rng, item) {
  const [name, rarity, cat] = item;
  let detail = '';
  if (/^(Weapon|Ammunition), \+/.test(name) || /of (Sharpness|Wounding|Life Stealing|Warning)|Vicious|Flame Tongue|Frost Brand|Dragon Slayer|Giant Slayer|Holy Avenger|Defender|Luck Blade|Vorpal|Dancing|Nine Lives/.test(name)) {
    if (cat === 'Weapon') detail = rng.pick(SRD_WEAPON_NAMES);
    if (cat === 'Ammunition') detail = rng.pick(['arrows', 'crossbow bolts', 'sling bullets']);
  } else if (/^(Armor, \+|Armor of|Adamantine|Mithral)/.test(name)) {
    detail = rng.pick(SRD_ARMOR_NAMES);
  }
  return { text: `${name}${detail ? ` (${detail})` : ''} — ${rarity}`, meta: { srd: name, rarity } };
}

// ------------------------------------------------------------------ loot helpers

function coins(rng, spec) {
  const out = [];
  for (const [unit, dice, p] of spec) if (p >= 1 || rng.chance(p)) out.push([unit, rng.dice(dice)]);
  const kept = out.filter(([, n]) => n > 0);
  if (!kept.length) kept.push([spec[0][0], Math.max(1, rng.dice(spec[0][1]))]);
  return kept;
}
const coinsText = (list) => list.map(([u, n]) => `${fmtN(n)} ${u}`).join(', ');
function parseCoinsGp(text) {
  let cp = 0;
  for (const m of String(text).matchAll(/([\d,]+)\s*(cp|sp|ep|gp|pp)\b/g)) cp += Number(m[1].replace(/,/g, '')) * UNIT_CP[m[2]];
  return cp / 100;
}
const parseValuablesGp = (text) => {
  const m = /^(\d+)\s*×\s*([\d,]+)\s*gp/.exec(String(text));
  return m ? Number(m[1]) * Number(m[2].replace(/,/g, '')) : 0;
};

// ------------------------------------------------------------------ generators
//
// lines(layoutRng, opts) -> [{ key, label, gen(rng, c) -> string | { text, meta }, parse?(text) -> meta }]
// c = { opts, text(key), meta(key) } gives access to the lines generated before.

export const GENERATORS = {
  npc: {
    label: 'NPC',
    options: [
      { key: 'ancestry', label: 'Ancestry', choices: ANCESTRY_CHOICES },
      { key: 'role', label: 'Role', choices: ROLE_CHOICES },
      { key: 'gender', label: 'Names', choices: GENDER_CHOICES },
    ],
    title: (c) => c.text('name'),
    lines: () => [
      { key: 'ancestry', label: 'Ancestry', gen: (rng, c) => { const k = ancestryKey(rng, c.opts.ancestry); return { text: D.ANCESTRIES[k].label, meta: { key: k } }; }, parse: (t) => ({ key: ancestryFromLabel(t) }) },
      { key: 'name', label: 'Name', gen: (rng, c) => personName(rng, c.meta('ancestry')?.key ?? 'human', c.opts.gender).name },
      { key: 'role', label: 'Occupation', gen: (rng, c) => rng.pick(D.ROLES[c.opts.role] ?? D.ROLES[rng.pick(Object.keys(D.ROLES))]) },
      {
        key: 'age', label: 'Age',
        gen: (rng, c) => {
          const [lo, hi] = D.ANCESTRIES[c.meta('ancestry')?.key ?? 'human'].age;
          const age = Math.round(lo + (hi - lo) * rng.next() ** 1.4);
          const span = (age - lo) / (hi - lo);
          return `${age} (${span < 0.2 ? 'young' : span < 0.55 ? 'adult' : span < 0.8 ? 'middle-aged' : 'old'})`;
        },
      },
      { key: 'appearance', label: 'Appearance', gen: (rng) => capitalize(`${rng.pick(D.APPEARANCE.build)}, with ${rng.pick(D.APPEARANCE.hair)} and ${rng.pick(D.APPEARANCE.clothes)}.`) },
      { key: 'feature', label: 'Distinctive', gen: (rng) => capitalize(`${rng.pick(D.FEATURES)}.`) },
      { key: 'trait', label: 'Personality', gen: (rng) => rng.pick(D.TRAITS) },
      { key: 'ideal', label: 'Ideal', gen: (rng) => rng.pick(D.IDEALS) },
      { key: 'bond', label: 'Bond', gen: (rng) => rng.pick(D.BONDS) },
      { key: 'flaw', label: 'Flaw', gen: (rng) => rng.pick(D.FLAWS) },
      { key: 'voice', label: 'Voice', gen: (rng) => capitalize(`${rng.pick(D.VOICES)}.`) },
      { key: 'mannerism', label: 'Mannerism', gen: (rng) => capitalize(`${rng.pick(D.MANNERISMS)}.`) },
      { key: 'motive', label: 'Wants', gen: (rng) => capitalize(`${rng.pick(D.MOTIVES)}.`) },
      { key: 'secret', label: 'Secret', gen: (rng) => capitalize(`${rng.pick(D.SECRETS)}.`) },
      { key: 'alignment', label: 'Leans', gen: (rng) => rng.pick(D.ALIGNMENT_LEAN) },
    ],
  },

  tavern: {
    label: 'Tavern',
    options: [{ key: 'quality', label: 'Quality', choices: QUALITY_CHOICES }],
    title: (c) => c.text('name'),
    lines: (rng) => [
      { key: 'name', label: 'Name', gen: (r) => r.expand(r.pick(D.TAVERN.pattern), { ...D.TAVERN, ...D.PLACE }) },
      { key: 'quality', label: 'Quality', gen: (r, c) => { const k = D.TAVERN_QUALITY[c.opts.quality] ? c.opts.quality : r.pick([[2, 'poor'], [5, 'modest'], [3, 'comfortable'], [1, 'wealthy']]); return { text: D.TAVERN_QUALITY[k].label, meta: { key: k } }; }, parse: (t) => ({ key: Object.keys(D.TAVERN_QUALITY).find((k) => D.TAVERN_QUALITY[k].label === t) ?? 'modest' }) },
      { key: 'owner', label: 'Owner', gen: (r) => shortNpc(r) },
      { key: 'staff', label: 'Staff', gen: (r) => `${r.pick(['Barkeep', 'Cook', 'Serving hand', 'Bouncer', 'Stable hand'])}: ${shortNpc(r)}` },
      { key: 'feature', label: 'Notable', gen: (r) => r.pick(D.TAVERN_FEATURES) },
      ...Array.from({ length: rng.int(3, 4) }, (_, i) => ({
        key: `dish${i + 1}`, label: i ? 'Menu' : 'Menu',
        gen: (r, c) => {
          const q = c.meta('quality')?.key ?? 'modest';
          const base = LODGING.meals[D.TAVERN_QUALITY[q].meal] / 2;
          return `${capitalize(pickFresh(r, D.DISHES[q], usedTexts(c, 'dish')))} — ${formatCp(Math.max(1, base * (0.75 + r.next() * 0.5)))}`;
        },
      })),
      ...Array.from({ length: 2 }, (_, i) => ({
        key: `drink${i + 1}`, label: 'Drink',
        gen: (r, c) => {
          const q = c.meta('quality')?.key ?? 'modest';
          const [name, price] = r.pick(D.DRINKS);
          const cp = { aleMug: LODGING.aleMug, aleMugX2: LODGING.aleMug * 2, aleMugHalf: LODGING.aleMug / 2, wineCommon: LODGING.wineCommon, shotStrong: 15 }[price];
          const mult = { poor: 1, modest: 1, comfortable: 1.5, wealthy: 3 }[q];
          return `${capitalize(name)} — ${formatCp(Math.max(1, cp * mult))}`;
        },
      })),
      { key: 'room', label: 'Rooms', gen: (r, c) => { const q = c.meta('quality')?.key ?? 'modest'; return `${formatCp(LODGING.inn[D.TAVERN_QUALITY[q].inn])} a night, ${r.pick(['shared loft', 'small private rooms', 'two good rooms and a common room', 'cots by the fire', 'rooms above the stable'])}`; } },
      ...Array.from({ length: 3 }, (_, i) => ({ key: `patron${i + 1}`, label: 'Patron', gen: (r, c) => capitalize(pickFresh(r, D.PATRONS, usedTexts(c, 'patron'))) })),
      ...Array.from({ length: 3 }, (_, i) => ({ key: `rumor${i + 1}`, label: 'Rumour', gen: (r) => r.expand(r.pick(D.RUMOR.pattern), D.RUMOR) })),
      { key: 'trouble', label: 'Tonight', gen: (r) => r.pick(D.TAVERN_TROUBLE) },
    ],
  },

  shop: {
    label: 'Shop',
    options: [{ key: 'kind', label: 'Shop', choices: SHOP_CHOICES }],
    title: (c) => c.text('name'),
    lines: (rng, opts) => {
      const kind = SHOP_KINDS[opts.kind] ? opts.kind : rng.pick(Object.keys(SHOP_KINDS));
      const shop = SHOP_KINDS[kind];
      const stock = shop.stock();
      const n = Math.min(stock.length, rng.int(6, 9));
      const magicN = shop.magic ? rng.int(1, 3) : 0;
      return [
        { key: 'name', label: 'Name', gen: (r) => r.expand(r.pick(D.SHOP_NAME.pattern), D.SHOP_NAME) },
        { key: 'kind', label: 'Trade', gen: () => shop.label },
        { key: 'owner', label: 'Owner', gen: (r) => shortNpc(r) },
        { key: 'quirk', label: 'Quirk', gen: (r) => r.pick(D.SHOP_QUIRKS) },
        ...Array.from({ length: n }, (_, i) => ({
          key: `item${i + 1}`, label: 'Stock',
          gen: (r, c) => {
            const row = pickFresh(r, stock, usedTexts(c, 'item').map((t) => t.split(' — ')[0]), (row) => eqLabel(row));
            const qty = r.pick([[3, 1], [3, 2], [2, 3], [1, 5], [1, 10]]);
            return { text: `${eqLabel(row)} — ${formatCp(priceOf(row))} (${qty} in stock)`, meta: { srd: row[0] } };
          },
        })),
        ...Array.from({ length: magicN }, (_, i) => ({
          key: `magic${i + 1}`, label: 'Curio',
          gen: (r, c) => {
            const rarity = r.pick([[6, 'common'], [3, 'uncommon'], [1, 'rare']]);
            const m = magicText(r, pickFresh(r, magicOf(rarity), usedTexts(c, 'magic'), (m) => `${m[0]} `));
            const [lo, hi] = MAGIC_PRICE[rarity];
            const gp = Math.round((lo + (hi - lo) * r.next()) / 10) * 10;
            return { text: `${m.text}, asking ${fmtN(gp)} gp (house price)`, meta: m.meta };
          },
        })),
      ];
    },
  },

  loot: {
    label: 'Loot',
    options: [
      { key: 'band', label: 'Challenge', choices: BAND_CHOICES },
      { key: 'mode', label: 'Kind', choices: MODE_CHOICES },
    ],
    defaults: { band: '0-4', mode: 'hoard' },
    title: (c) => `${c.opts.mode === 'individual' ? 'Individual treasure' : 'Treasure hoard'} (${D.LOOT_BANDS[c.opts.band].label})`,
    lines: (rng, opts) => {
      const band = D.LOOT_BANDS[opts.band];
      const hoard = opts.mode !== 'individual';
      const lines = [{ key: 'coins', label: 'Coins', gen: (r) => { const list = coins(r, hoard ? band.hoard : band.individual); return { text: coinsText(list), meta: { gp: parseCoinsGp(coinsText(list)) } }; }, parse: (t) => ({ gp: parseCoinsGp(t) }) }];
      if (hoard) {
        const [vlo, vhi] = band.valuables;
        const valuables = rng.int(vlo, vhi);
        const kinds = valuables ? (rng.chance(0.5) ? ['gems'] : rng.chance(0.5) ? ['art'] : ['gems', 'art']) : [];
        for (const kind of kinds) {
          lines.push({
            key: kind, label: kind === 'gems' ? 'Gems' : 'Art objects',
            gen: (r) => {
              const value = r.pick(band[kind]);
              const count = Math.max(1, Math.round(valuables / kinds.length) + r.int(-1, 1));
              const names = r.sample(D[kind === 'gems' ? 'GEMS' : 'ART'][value], Math.min(count, 4));
              const text = `${count} × ${fmtN(value)} gp ${kind === 'gems' ? 'gems' : 'art objects'}: ${names.join(', ')}${count > names.length ? ', …' : ''}`;
              return { text, meta: { gp: count * value } };
            },
            parse: (t) => ({ gp: parseValuablesGp(t) }),
          });
        }
        const [mlo, mhi] = band.magic;
        const magicN = rng.int(mlo, mhi);
        for (let i = 0; i < magicN; i++) {
          lines.push({ key: `magic${i + 1}`, label: 'Magic item', gen: (r, c) => magicText(r, pickFresh(r, magicOf(r.pick(band.rarity)), usedTexts(c, 'magic'), (m) => `${m[0]} `)) });
        }
      }
      if (!hoard || rng.chance(0.6)) lines.push({ key: 'trinket', label: 'Trinket', gen: (r) => capitalize(r.pick(D.TRINKETS)) });
      lines.push({
        key: 'total', label: 'Value',
        gen: (r, c) => {
          const gp = (c.meta('coins')?.gp ?? 0) + (c.meta('gems')?.gp ?? 0) + (c.meta('art')?.gp ?? 0);
          return `≈ ${fmtN(gp)} gp in coins and valuables${c.text('magic1') ? ', plus magic items' : ''}`;
        },
        derived: true,
      });
      return lines;
    },
  },

  trinket: {
    label: 'Trinkets',
    options: [],
    title: () => 'Trinkets',
    lines: () => Array.from({ length: 6 }, (_, i) => ({ key: `t${i + 1}`, label: `Trinket ${i + 1}`, gen: (r, c) => capitalize(pickFresh(r, D.TRINKETS, usedTexts(c, 't'))) })),
  },

  dungeon: {
    label: 'Dungeon room',
    options: [{ key: 'theme', label: 'Theme', choices: THEME_CHOICES }],
    title: (c) => `${c.text('theme')}: ${c.text('purpose')}`,
    lines: () => [
      { key: 'theme', label: 'Theme', gen: (r, c) => { const k = D.DUNGEON_THEMES[c.opts.theme] ? c.opts.theme : r.pick(Object.keys(D.DUNGEON_THEMES)); return { text: D.DUNGEON_THEMES[k].label, meta: { key: k } }; }, parse: (t) => ({ key: Object.keys(D.DUNGEON_THEMES).find((k) => D.DUNGEON_THEMES[k].label === t) ?? 'ruin' }) },
      { key: 'purpose', label: 'Room', gen: (r, c) => capitalize(r.pick(D.DUNGEON_THEMES[c.meta('theme')?.key ?? 'ruin'].purpose)) },
      { key: 'size', label: 'Size', gen: (r) => `${r.pick([10, 15, 20, 20, 30, 40])} × ${r.pick([10, 20, 20, 30, 40, 60])} ft, ceiling ${r.pick([8, 10, 12, 20, 30])} ft` },
      { key: 'sense', label: 'First impression', gen: (r, c) => capitalize(`${r.pick(D.DUNGEON_THEMES[c.meta('theme')?.key ?? 'ruin'].sense)}.`) },
      { key: 'feature', label: 'Feature', gen: (r, c) => capitalize(`${r.pick(D.DUNGEON_THEMES[c.meta('theme')?.key ?? 'ruin'].feature)}.`) },
      { key: 'furnishing', label: 'Contents', gen: (r) => capitalize(`${r.sample(D.DUNGEON_COMMON.furnishing, 2).join(' and ')}.`) },
      { key: 'curiosity', label: 'Curiosity', gen: (r) => capitalize(r.pick(D.DUNGEON_COMMON.curiosity)) },
      { key: 'hazard', label: 'Hazard', gen: (r) => capitalize(r.pick(D.DUNGEON_COMMON.hazard)) },
      { key: 'occupant', label: 'Occupant', gen: (r) => capitalize(r.pick(D.DUNGEON_COMMON.occupant)) },
      { key: 'exits', label: 'Exits', gen: (r) => capitalize(r.pick(D.DUNGEON_COMMON.exits)) },
    ],
  },

  weather: {
    label: 'Weather',
    options: [
      { key: 'climate', label: 'Climate', choices: CLIMATE_CHOICES },
      { key: 'season', label: 'Season', choices: SEASON_CHOICES },
    ],
    defaults: { climate: 'temperate', season: 'spring' },
    title: (c) => `Weather: ${D.CLIMATES[c.opts.climate].label.toLowerCase()} ${c.opts.season}`,
    lines: () => [
      {
        key: 'temp', label: 'Temperature',
        gen: (r, c) => {
          const [lo, hi] = D.CLIMATES[c.opts.climate].temps[c.opts.season];
          const t = Math.round(lo + (hi - lo) * ((r.next() + r.next()) / 2));
          const feel = t <= -18 ? 'bitter, dangerous cold' : t <= 0 ? 'freezing' : t <= 10 ? 'cold' : t <= 18 ? 'cool' : t <= 26 ? 'mild' : t <= 37 ? 'hot' : 'scorching, dangerous heat';
          return { text: `${t} °C / ${Math.round(t * 1.8 + 32)} °F, ${feel}`, meta: { c: t } };
        },
        parse: (t) => ({ c: Number.parseInt(t, 10) || 10 }),
      },
      { key: 'sky', label: 'Sky', gen: (r, c) => { const wet = r.chance(D.CLIMATES[c.opts.climate].wet); return { text: capitalize(r.pick(wet ? D.WEATHER.skyWet : D.WEATHER.skyDry)), meta: { wet } }; }, parse: (t) => ({ wet: D.WEATHER.skyWet.includes(t.toLowerCase()) }) },
      {
        key: 'precip', label: 'Precipitation',
        gen: (r, c) => {
          if (!c.meta('sky')?.wet) return capitalize(r.pick(c.opts.climate === 'desert' ? D.WEATHER.desertPrecip : D.WEATHER.dryPrecip));
          return capitalize(r.pick((c.meta('temp')?.c ?? 10) <= 0 ? D.WEATHER.snow : D.WEATHER.rain));
        },
      },
      { key: 'wind', label: 'Wind', gen: (r) => capitalize(r.pick(D.WEATHER.wind)) },
      { key: 'omen', label: 'Locals say', gen: (r) => r.pick(D.WEATHER.omen) },
      { key: 'trend', label: 'Outlook', gen: (r) => capitalize(r.pick(D.WEATHER.trend)) },
    ],
  },

  hook: {
    label: 'Plot hook',
    options: [{ key: 'tone', label: 'Tone', choices: TONE_CHOICES }],
    title: (c) => `Plot hook${c.opts.tone ? ` (${c.opts.tone})` : ''}`,
    lines: () => [
      { key: 'hook', label: 'Hook', gen: (r, c) => capitalize(r.expand(r.pick(D.HOOKS.tones[c.opts.tone] ?? D.HOOKS.tones[r.pick(Object.keys(D.HOOKS.tones))]), D.HOOKS)) },
      { key: 'complication', label: 'Complication', gen: (r) => r.pick(D.HOOKS.complication) },
      { key: 'twist', label: 'Twist', gen: (r) => r.pick(D.HOOKS.twist) },
      { key: 'reward', label: 'Reward', gen: (r) => capitalize(r.expand(r.pick(D.HOOKS.reward), { gold: [String(r.int(2, 20) * 50)] })) },
    ],
  },

  names: {
    label: 'Names',
    options: [{ key: 'kind', label: 'Kind', choices: Object.entries(NAME_KINDS) }],
    defaults: { kind: 'mixed' },
    title: (c) => `Names: ${NAME_KINDS[c.opts.kind].toLowerCase()}`,
    lines: (rng, opts) => {
      const kinds = opts.kind === 'mixed' ? ['person', 'person', 'town', 'town', 'region', 'ship', 'ship', 'tavern', 'tavern', 'shop'] : Array(8).fill(opts.kind);
      const label = { person: 'Person', town: 'Town', region: 'Region', ship: 'Ship', tavern: 'Tavern', shop: 'Shop' };
      return kinds.map((k, i) => ({ key: `n${i + 1}`, label: label[k], gen: (r) => wildName(r, k) }));
    },
  },
};

function wildName(r, kind) {
  switch (kind) {
    case 'person': { const a = r.pick(D.ANCESTRY_WEIGHTS); return `${personName(r, a, 'any').name} (${D.ANCESTRIES[a].label.toLowerCase()})`; }
    case 'town': return r.expand(r.pick(D.PLACE.townPattern), D.PLACE);
    case 'region': return capitalize(r.expand(r.pick(D.PLACE.region), D.PLACE));
    case 'ship': return r.expand(r.pick(D.SHIP.pattern), D.SHIP);
    case 'tavern': return r.expand(r.pick(D.TAVERN.pattern), { ...D.TAVERN, ...D.PLACE });
    default: return r.expand(r.pick(D.SHOP_NAME.pattern), D.SHOP_NAME);
  }
}

export const TYPES = Object.keys(GENERATORS);

// ------------------------------------------------------------------ recipes

/** Options limited to known choices (first choice / `defaults` otherwise). */
export function normalizeOpts(type, raw = {}) {
  const g = GENERATORS[type];
  const out = {};
  for (const o of g.options) {
    const v = typeof raw?.[o.key] === 'string' ? raw[o.key] : undefined;
    out[o.key] = o.choices.some(([k]) => k === v) ? v : (g.defaults?.[o.key] ?? o.choices[0][0]);
  }
  return out;
}

const cleanText = (s, max) => String(s).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/** A recipe from untrusted input: unknown types throw; bad fields are dropped. */
export function normalizeRecipe(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  if (!Object.hasOwn(GENERATORS, r.type)) throw new Error('Unknown generator');
  const seed = typeof r.seed === 'string' && SEED_RE.test(r.seed) ? r.seed : randomSeed();
  const over = {};
  const locked = {};
  const keyOk = (k) => /^[a-z][a-z0-9]{0,15}$/.test(k);
  if (r.over && typeof r.over === 'object') {
    for (const [k, v] of Object.entries(r.over).slice(0, LIMITS.lines)) if (keyOk(k) && typeof v === 'string' && SEED_RE.test(v)) over[k] = v;
  }
  if (r.locked && typeof r.locked === 'object') {
    for (const [k, v] of Object.entries(r.locked).slice(0, LIMITS.lines)) {
      const t = typeof v === 'string' ? cleanText(v, LIMITS.lockedText) : '';
      if (keyOk(k) && t) locked[k] = t;
    }
  }
  return { type: r.type, seed, opts: normalizeOpts(r.type, r.opts), over, locked };
}

/** Run a recipe: { ...recipe, title, lines: [{ key, label, text, meta?, locked, seed }] }. */
export function generate(input) {
  const recipe = normalizeRecipe(input);
  const g = GENERATORS[recipe.type];
  const specs = g.lines(createRng(`${recipe.type}|${recipe.seed}|layout`), recipe.opts);
  const byKey = new Map();
  const lines = [];
  const c = { opts: recipe.opts, text: (k) => byKey.get(k)?.text ?? '', meta: (k) => byKey.get(k)?.meta, lines: () => lines };
  for (const spec of specs) {
    const seed = recipe.over[spec.key] ?? `${recipe.seed}|${spec.key}`;
    let line;
    if (Object.hasOwn(recipe.locked, spec.key) && !spec.derived) {
      const text = recipe.locked[spec.key];
      line = { key: spec.key, label: spec.label, text, ...(spec.parse ? { meta: spec.parse(text) } : {}), locked: true, seed };
    } else {
      const out = spec.gen(createRng(`${recipe.type}|${seed}`), c);
      const o = typeof out === 'string' ? { text: out } : out;
      line = { key: spec.key, label: spec.label, text: o.text || '—', ...(o.meta ? { meta: o.meta } : {}), locked: false, seed, ...(spec.derived ? { derived: true } : {}) };
    }
    byKey.set(spec.key, line);
    lines.push(line);
  }
  // Locks/overrides for lines this layout does not have are dropped.
  const keys = new Set(lines.map((l) => l.key));
  for (const k of Object.keys(recipe.over)) if (!keys.has(k)) delete recipe.over[k];
  for (const k of Object.keys(recipe.locked)) if (!keys.has(k)) delete recipe.locked[k];
  const title = cleanText(g.title(c) || g.label, LIMITS.title);
  return { ...recipe, label: g.label, title, lines };
}

/** The recipe of a result with one line rerolled (`lineSeed` defaults to a random one). */
export function rerollLine(recipe, key, lineSeed = randomSeed()) {
  const locked = { ...recipe.locked };
  delete locked[key];
  return { ...recipe, over: { ...recipe.over, [key]: lineSeed }, locked };
}
/** Lock (or unlock) a line of a result, keeping its current text. */
export function toggleLock(result, key) {
  const line = result.lines.find((l) => l.key === key);
  const locked = { ...result.locked };
  if (!line || line.derived) return recipeOf(result);
  if (Object.hasOwn(locked, key)) delete locked[key];
  else locked[key] = line.text.slice(0, LIMITS.lockedText);
  return { ...recipeOf(result), locked };
}
/** A new seed for everything that is not locked. */
export function rerollAll(recipe, seed = randomSeed()) {
  return { ...recipe, seed, over: {} };
}
export const recipeOf = (r) => ({ type: r.type, seed: r.seed, opts: { ...r.opts }, over: { ...r.over }, locked: { ...r.locked } });

// ------------------------------------------------------------------ output

export function toText(result, { seed = true } = {}) {
  const width = Math.max(...result.lines.map((l) => l.label.length));
  const rows = result.lines.map((l) => `${`${l.label}:`.padEnd(width + 1)} ${l.text}`);
  return [`${result.title} (${result.label.toLowerCase()})`, ...rows, ...(seed ? [`seed ${result.seed}`] : [])].join('\n');
}

export function toMarkdown(result) {
  const out = [`# ${result.title}`, '', `*Generated ${result.label.toLowerCase()}, seed \`${result.seed}\`.*`, ''];
  for (const l of result.lines) out.push(`- **${l.label}:** ${l.text}`);
  if (result.type === 'shop' || result.type === 'loot' || result.type === 'tavern') out.push('', `_${SRD_ATTRIBUTION}_`);
  return out.join('\n');
}

// ------------------------------------------------------------------ chat command arguments

const TYPE_ALIASES = { npc: 'npc', person: 'npc', tavern: 'tavern', inn: 'tavern', shop: 'shop', store: 'shop', loot: 'loot', treasure: 'loot', hoard: 'loot', trinket: 'trinket', trinkets: 'trinket', dungeon: 'dungeon', room: 'dungeon', weather: 'weather', hook: 'hook', hooks: 'hook', plot: 'hook', name: 'names', names: 'names' };

/** `/gen loot cr5 individual #abc` -> recipe, or null when the type is unknown. */
export function parseCommand(args) {
  const words = String(args).trim().toLowerCase().split(/\s+/).filter(Boolean);
  const type = TYPE_ALIASES[words.shift()];
  if (!type) return null;
  const g = GENERATORS[type];
  const opts = {};
  let seed;
  if (words[0] === 'hoard' && type === 'loot') opts.mode = 'hoard';
  for (const word of words) {
    const s = /^(?:#|seed=)([a-z0-9_-]{1,24})$/i.exec(word);
    if (s) { seed = s[1]; continue; }
    const cr = /^cr(\d+(?:\/\d+)?)$/.exec(word);
    if (cr && type === 'loot') {
      const n = cr[1].includes('/') ? 0 : Number(cr[1]);
      opts.band = n <= 4 ? '0-4' : n <= 10 ? '5-10' : n <= 16 ? '11-16' : '17+';
      continue;
    }
    const alias = { f: 'f', female: 'f', feminine: 'f', m: 'm', male: 'm', masculine: 'm', n: 'n', neutral: 'n', indiv: 'individual', single: 'individual' }[word] ?? word;
    for (const o of g.options) {
      const hit = o.choices.find(([k, label]) => k && (k === alias || label.toLowerCase() === alias || label.toLowerCase().split(/[\s&]+/)[0] === alias));
      if (hit) { opts[o.key] = hit[0]; break; }
    }
  }
  return { type, seed, opts };
}

export const COMMAND_USAGE = '/gen <npc|tavern|shop|loot|trinket|dungeon|weather|hook|names> [options] [#seed]  GM generators, e.g. /gen npc dwarf, /gen loot cr5';

/** NPC sheet data (sheets schema) from an NPC result. */
export function npcSheetData(result) {
  const t = (k) => result.lines.find((l) => l.key === k)?.text ?? '';
  const body = result.lines.filter((l) => !['name', 'ancestry'].includes(l.key)).map((l) => `${l.label}: ${l.text}`).join('\n');
  return {
    name: t('name').slice(0, 60) || 'NPC',
    species: t('ancestry').slice(0, 40),
    background: t('role').slice(0, 40),
    alignment: t('alignment').slice(0, 30),
    notes: `${body}\n\nGenerated NPC (seed ${result.seed}).`,
  };
}

export { article };
