// SRD rules quick-reference (F-028) + GM screen (F-071): pure logic shared by
// the server module, the browser and tests. No DOM, no I/O.
//
//   - rules data checks (checkRules) for the build script and tests;
//   - a fuzzy search index over any entries { id, title, aliases?, text? }:
//     exact / prefix / word / alias / typo-tolerant title matches rank far
//     above body-text matches, and every query word has to match somewhere;
//   - chat command parsing (/rule, /condition: visibility flags);
//   - GM screen layout cleaning (panels, order, columns).

export const RULES_SCHEMA_VERSION = 1;

export const CATEGORIES = Object.freeze([
  { id: 'conditions', label: 'Conditions' },
  { id: 'actions', label: 'Actions' },
  { id: 'combat', label: 'Combat' },
  { id: 'checks', label: 'Checks & saves' },
  { id: 'adventuring', label: 'Adventuring' },
  { id: 'spellcasting', label: 'Spellcasting' },
  { id: 'gm', label: 'GM: traps & objects' },
]);
const CAT_IDS = new Set(CATEGORIES.map((c) => c.id));
const BLOCK_TYPES = new Set(['p', 'li', 'h', 'table']);

/** Structural problems in a rules data file ([] when valid). */
export function checkRules(data) {
  const problems = [];
  if (!data || data.format !== 'rollhaven-srd-rules') problems.push('format must be "rollhaven-srd-rules"');
  if (data?.schemaVersion !== RULES_SCHEMA_VERSION) problems.push(`schemaVersion must be ${RULES_SCHEMA_VERSION}`);
  if (data?.license !== 'CC-BY-4.0' || !/System Reference Document 5\.1/.test(data?.attribution ?? '')) problems.push('CC-BY-4.0 attribution missing');
  const ids = new Set();
  for (const s of data?.sections ?? []) {
    const where = `section ${s?.id ?? '?'}`;
    if (!s || typeof s.id !== 'string' || !/^[a-z0-9-]{2,40}$/.test(s.id)) problems.push(`${where}: bad id`);
    if (ids.has(s.id)) problems.push(`${where}: duplicate id`);
    ids.add(s.id);
    if (typeof s.title !== 'string' || !s.title.trim()) problems.push(`${where}: no title`);
    if (!CAT_IDS.has(s.cat)) problems.push(`${where}: unknown category ${s.cat}`);
    if (!Array.isArray(s.aliases) || s.aliases.some((a) => typeof a !== 'string')) problems.push(`${where}: aliases must be strings`);
    if (!Array.isArray(s.blocks) || !s.blocks.length) problems.push(`${where}: no blocks`);
    for (const b of s.blocks ?? []) {
      if (!BLOCK_TYPES.has(b?.t)) problems.push(`${where}: bad block type ${b?.t}`);
      else if (b.t === 'table') {
        if (!Array.isArray(b.columns) || !Array.isArray(b.rows) || !b.rows.length) problems.push(`${where}: table ${b.id} malformed`);
        else if (b.rows.some((r) => !Array.isArray(r) || r.length !== b.columns.length || r.some((c) => typeof c !== 'string'))) problems.push(`${where}: table ${b.id} row width`);
      } else if (typeof b.text !== 'string' || !b.text.trim()) problems.push(`${where}: empty ${b.t} block`);
    }
  }
  if (!(data?.sections?.length > 0)) problems.push('no sections');
  return problems;
}

// ------------------------------------------------------------------ text

/** Lower case, accents/quotes/dashes folded, punctuation to spaces. */
export function normalize(s) {
  return String(s ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[’‘ʼ']/g, '')
    .replace(/[^a-z0-9½+]+/g, ' ')
    .trim();
}
const words = (s) => normalize(s).split(' ').filter(Boolean);

/** Plain text of a rules entry (tables as "a | b" lines). */
export function entryText(entry, { maxChars = Infinity } = {}) {
  const out = [];
  let len = 0;
  for (const b of entry?.blocks ?? []) {
    let line;
    if (b.t === 'table') line = [b.caption, b.columns.join(' | '), ...b.rows.map((r) => r.join(' | '))].join('\n');
    else if (b.t === 'li') line = `• ${b.text}`;
    else line = b.text;
    if (len + line.length > maxChars) {
      const room = maxChars - len;
      if (room > 40) out.push(`${line.slice(0, room).replace(/\s+\S*$/, '')}…`);
      return { text: out.join('\n'), truncated: true };
    }
    out.push(line);
    len += line.length + 1;
  }
  return { text: out.join('\n'), truncated: false };
}

/** First sentence-ish preview of an entry (for search results). */
export function entrySnippet(entry, max = 140) {
  const first = (entry?.blocks ?? []).find((b) => b.t === 'p' || b.t === 'li');
  const t = first?.text ?? '';
  return t.length > max ? `${t.slice(0, max).replace(/\s+\S*$/, '')}…` : t;
}

/** Blocks cut to roughly `maxChars` of text (tables count their cells). */
export function clipBlocks(blocks, maxChars) {
  const out = [];
  let len = 0;
  for (const b of blocks ?? []) {
    const size = b.t === 'table' ? b.rows.flat().join(' ').length + b.columns.join(' ').length : b.text.length;
    if (len + size > maxChars && out.length) return { blocks: out, truncated: true };
    out.push(b);
    len += size;
  }
  return { blocks: out, truncated: false };
}

// ------------------------------------------------------------------ fuzzy search

/** Rules sections as search entries (title, aliases, body text; conditions rank a little higher). */
export const rulesIndexEntries = (sections) => sections.map((s) => ({ ...s, kind: 'rule', text: entryText(s).text, boost: s.cat === 'conditions' ? 15 : 0 }));

/** Optimal-string-alignment distance, stops early above `max`. */
export function editDistance(a, b, max = 2) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const n = a.length;
  const m = b.length;
  let prev2 = null;
  let prev = Array.from({ length: m + 1 }, (_, j) => j);
  for (let i = 1; i <= n; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= m; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (prev2 && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2] + 1);
      cur.push(v);
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    prev2 = prev;
    prev = cur;
  }
  return prev[m];
}
const typoBudget = (w) => (w.length >= 8 ? 2 : w.length >= 4 ? 1 : 0);

/**
 * Index entries for search. Each entry: { id, title, aliases?, text?, kind?, boost? }.
 * Returns an opaque index for `search`.
 */
export function buildIndex(entries) {
  return entries.map((e) => {
    const title = normalize(e.title);
    const aliases = (e.aliases ?? []).map(normalize).filter(Boolean);
    const titleWords = title.split(' ').filter(Boolean);
    const aliasWords = [...new Set(aliases.flatMap((a) => a.split(' ')))];
    const body = ` ${normalize(e.text ?? '')} `;
    return { e, title, aliases, titleWords, aliasWords, body, boost: Number(e.boost) || 0 };
  });
}

/** How well one query word matches a list of words: 3 exact, 2 prefix, 1 typo, 0 none. */
function wordMatch(q, list) {
  let best = 0;
  const budget = typoBudget(q);
  for (const w of list) {
    if (w === q) return 3;
    if (q.length >= 2 && w.startsWith(q)) best = Math.max(best, 2);
    else if (budget && best < 1) {
      // A typo in a whole word ("grapled"), or in the start of one ("parlyz" for "paralyzed").
      if (editDistance(q, w, budget) <= budget) best = 1;
      else if (q.length >= 5 && w.length > q.length && editDistance(q, w.slice(0, q.length), 1) <= 1) best = 1;
    }
  }
  return best;
}

/**
 * Ranked matches: [{ entry, score }]. Every query word must match the title,
 * an alias or the body. Title/alias hits dominate; body hits break ties.
 */
export function search(index, query, { limit = 20, filter = null } = {}) {
  const q = normalize(query);
  if (!q) return [];
  const qWords = q.split(' ');
  const out = [];
  for (const it of index) {
    if (filter && !filter(it.e)) continue;
    let score = 0;
    if (it.title === q) score += 1000;
    else if (it.aliases.includes(q)) score += 850;
    else if (it.title.startsWith(q)) score += 600;
    else if (it.aliases.some((a) => a.startsWith(q))) score += 450;
    else if (q.length >= 4 && it.title.includes(q)) score += 350;
    let all = true;
    for (const w of qWords) {
      const t = wordMatch(w, it.titleWords);
      const a = t === 3 ? 0 : wordMatch(w, it.aliasWords);
      if (t || a) {
        score += t ? [0, 60, 110, 150][t] : [0, 40, 70, 100][a];
        continue;
      }
      if (w.length >= 3 && it.body.includes(` ${w}`)) {
        score += 12 + Math.min(18, (it.body.split(` ${w}`).length - 1) * 3);
        continue;
      }
      all = false;
      break;
    }
    if (!all || score <= 0) continue;
    // Shorter titles win among equals ("Prone" before "Being Prone").
    score += it.boost - Math.min(20, it.title.length / 4);
    out.push({ entry: it.e, score });
  }
  out.sort((a, b) => b.score - a.score || a.entry.title.localeCompare(b.entry.title));
  return out.slice(0, limit);
}

// ------------------------------------------------------------------ chat commands

const VIS_FLAGS = {
  '-gm': 'gm', '--gm': 'gm', '-g': 'gm', '-w': 'gm', '--whisper': 'gm',
  '-me': 'self', '--me': 'self', '-s': 'self', '-self': 'self', '--self': 'self', '-p': 'self', '--private': 'self',
  '-public': 'public', '--public': 'public', '-all': 'public',
};
export const RULE_USAGE = '/rule <query> [-gm|-me]  SRD rules card (also spells, items; -gm: you + GM, -me: only you)';
export const CONDITION_USAGE = '/condition <name> [-gm|-me]  SRD condition card (alias /cond)';
export const SPELL_USAGE = '/spell <name> [-gm|-me]  SRD spell card';

/** "/rule -gm grapple" -> { query: 'grapple', visibility: 'gm' }. Flags anywhere in the text. */
export function parseRuleArgs(args, { defaultVisibility = 'public' } = {}) {
  let visibility = defaultVisibility;
  const rest = [];
  for (const w of String(args ?? '').trim().split(/\s+/).filter(Boolean)) {
    const v = VIS_FLAGS[w.toLowerCase()];
    if (v) visibility = v;
    else rest.push(w);
  }
  return { query: rest.join(' ').slice(0, 80), visibility };
}

// ------------------------------------------------------------------ GM screen layout

/** Built-in GM screen panels (rules panels refer to rules section/table ids). */
export const GM_PANELS = Object.freeze([
  { id: 'party', label: 'Party overview', icon: '♙' },
  { id: 'initiative', label: 'Initiative', icon: '⚔' },
  { id: 'dc', label: 'Difficulty classes', icon: '◎' },
  { id: 'conditions', label: 'Conditions', icon: '☍' },
  { id: 'cover', label: 'Cover', icon: '▦' },
  { id: 'travel', label: 'Travel pace', icon: '⇢' },
  { id: 'damage', label: 'Improvised damage & traps', icon: '✸' },
  { id: 'objects', label: 'Objects (AC & HP)', icon: '▣' },
  { id: 'npc', label: 'Quick NPC', icon: '☺' },
  { id: 'actions', label: 'Actions in combat', icon: '➶' },
  { id: 'exhaustion', label: 'Exhaustion', icon: '☾' },
  { id: 'vision', label: 'Vision & light', icon: '◐' },
  { id: 'concentration', label: 'Concentration', icon: '◉' },
]);
export const DEFAULT_LAYOUT = Object.freeze({
  panels: ['party', 'initiative', 'dc', 'conditions', 'cover', 'damage', 'travel', 'npc'],
  collapsed: [],
  columns: 3,
});
export const MAX_PINNED_RULES = 12;
const PANEL_IDS = new Set(GM_PANELS.map((p) => p.id));
const RULE_PANEL = /^rule:[a-z0-9-]{2,40}$/;

/** A layout from untrusted input: known panels only, no duplicates, sane sizes. */
export function cleanLayout(raw, { ruleIds = null } = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const seen = new Set();
  const panels = [];
  let rules = 0;
  for (const id of Array.isArray(r.panels) ? r.panels.slice(0, 60) : DEFAULT_LAYOUT.panels) {
    if (typeof id !== 'string' || seen.has(id)) continue;
    const isRule = RULE_PANEL.test(id);
    if (!PANEL_IDS.has(id) && !isRule) continue;
    if (isRule && ((ruleIds && !ruleIds.has(id.slice(5))) || ++rules > MAX_PINNED_RULES)) continue;
    seen.add(id);
    panels.push(id);
  }
  const collapsed = Array.isArray(r.collapsed) ? [...new Set(r.collapsed.filter((id) => typeof id === 'string' && seen.has(id)))] : [];
  const columns = Number.isInteger(r.columns) && r.columns >= 1 && r.columns <= 4 ? r.columns : DEFAULT_LAYOUT.columns;
  return { panels, collapsed, columns };
}

/** Move panel `id` by `delta` places (or to index `to`). Returns a new layout. */
export function movePanel(layout, id, { delta = 0, to = null } = {}) {
  const panels = [...layout.panels];
  const at = panels.indexOf(id);
  if (at < 0) return layout;
  panels.splice(at, 1);
  const target = to === null ? at + delta : to;
  panels.splice(Math.max(0, Math.min(panels.length, target)), 0, id);
  return { ...layout, panels };
}

/** Passive score: 10 + the check modifier (SRD "Passive Checks"). */
export const passive = (mod) => 10 + (Number(mod) || 0);
