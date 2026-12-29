// Journal text format (F-017): a small, safe markdown subset with @-links.
//
// This module is PURE (no DOM, no imports) and is shared by the server
// (validation, search, excerpts, backlinks) and the client (rendering).
// `parse(text)` returns a block tree; the client builds DOM from it with
// createElement/textContent only, so user text never reaches innerHTML.
//
// Blocks (one per line start):
//   # Heading / ## Heading / ### Heading
//   > quote                    consecutive lines join one quote
//   - item / * item            bullet list;  - [ ] task / - [x] done task
//   1. item                    numbered list
//   ---                        divider
// Blank lines separate paragraphs; a single newline is a line break.
// Inline: **bold**, *italic* or _italic_, ~~struck~~, `code`,
//   @[Label](entry:ID) / (sheet:ID) / (scene:ID) / (handout:ID) / (token:ID)
//   @[Entry title]             links to the journal entry with that title

export const LIMITS = Object.freeze({
  title: 120,
  body: 20000,
  folder: 80,
  folderDepth: 4,
  tags: 12,
  tag: 32,
  linkLabel: 120,
});

export const LINK_KINDS = Object.freeze(['entry', 'sheet', 'scene', 'handout', 'token']);

// Groups: 1/2 code, 3-6 link (label, kind, id), 7/8 bold, 9/10 strike, 11/12 italic, 13-15 _italic_.
const INLINE_RE =
  /(`([^`\n]{1,500})`)|(@\[([^[\]\n]{1,120})\](?:\((entry|sheet|scene|handout|token):([A-Za-z0-9_-]{1,64})\))?)|(\*\*([^*\n]+?)\*\*)|(~~([^~\n]+?)~~)|(\*([^*\n]+?)\*)|((^|[^\w])_([^_\n]+?)_(?=$|[^\w]))/;

/**
 * Inline text -> spans: { text, b?, i?, s? } | { code } | { link: { kind, id, label } }.
 * A title link (`@[Title]`) has kind 'title' and id null.
 */
export function parseInline(text, marks = {}) {
  const out = [];
  let rest = String(text ?? '');
  let guard = 0;
  while (rest && guard++ < 4000) {
    const m = INLINE_RE.exec(rest);
    if (!m) break;
    let start = m.index;
    if (m[1] !== undefined) {
      if (start > 0) push(out, rest.slice(0, start), marks);
      out.push({ code: m[2] });
    } else if (m[3] !== undefined) {
      if (start > 0) push(out, rest.slice(0, start), marks);
      const label = m[4].trim();
      const span = { link: m[5] ? { kind: m[5], id: m[6], label } : { kind: 'title', id: null, label } };
      if (marks.b) span.b = true;
      if (marks.i) span.i = true;
      if (marks.s) span.s = true;
      out.push(span);
    } else {
      let inner;
      let mark;
      if (m[7] !== undefined) [inner, mark] = [m[8], 'b'];
      else if (m[9] !== undefined) [inner, mark] = [m[10], 's'];
      else if (m[11] !== undefined) [inner, mark] = [m[12], 'i'];
      else {
        start += m[14].length; // keep the boundary character as text
        [inner, mark] = [m[15], 'i'];
      }
      if (start > 0) push(out, rest.slice(0, start), marks);
      if (marks[mark]) push(out, inner, marks);
      else out.push(...parseInline(inner, { ...marks, [mark]: true }));
    }
    rest = rest.slice(m.index + m[0].length);
  }
  if (rest) push(out, rest, marks);
  return out;
}

function push(out, text, marks) {
  if (!text) return;
  const span = { text };
  if (marks.b) span.b = true;
  if (marks.i) span.i = true;
  if (marks.s) span.s = true;
  const last = out[out.length - 1];
  if (last && last.text !== undefined && !!last.b === !!span.b && !!last.i === !!span.i && !!last.s === !!span.s) last.text += text;
  else out.push(span);
}

/**
 * Parse journal text into blocks:
 *   { type: 'h', level, spans } | { type: 'p', lines: [spans] } | { type: 'quote', lines }
 *   { type: 'ul', items: [{ spans, task: null|true|false }] } | { type: 'ol', start, items } | { type: 'hr' }
 */
export function parse(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').slice(0, LIMITS.body).split('\n');
  const blocks = [];
  let cur = null;
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    let m;
    if (!line.trim()) {
      cur = null;
    } else if ((m = /^\s*(#{1,3})\s+(.*)$/.exec(line))) {
      cur = null;
      blocks.push({ type: 'h', level: m[1].length, spans: parseInline(m[2]) });
    } else if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      cur = null;
      blocks.push({ type: 'hr' });
    } else if ((m = /^\s*>\s?(.*)$/.exec(line))) {
      if (cur?.type !== 'quote') blocks.push((cur = { type: 'quote', lines: [] }));
      cur.lines.push(parseInline(m[1]));
    } else if ((m = /^\s*[-*•](?:\s+(?:\[([ xX])\](?=\s|$))?\s*(.*))?$/.exec(line))) {
      // A bare "-" or "- [ ]" is an empty item (templates leave them for the GM to fill).
      if (cur?.type !== 'ul') blocks.push((cur = { type: 'ul', items: [] }));
      cur.items.push({ spans: parseInline(m[2] ?? ''), task: m[1] === undefined ? null : m[1] !== ' ' });
    } else if ((m = /^\s*(\d{1,4})[.)](?:\s+(.*))?$/.exec(line))) {
      if (cur?.type !== 'ol') blocks.push((cur = { type: 'ol', start: Number(m[1]), items: [] }));
      cur.items.push({ spans: parseInline(m[2] ?? ''), task: null });
    } else {
      if (cur?.type !== 'p') blocks.push((cur = { type: 'p', lines: [] }));
      cur.lines.push(parseInline(line.trim()));
    }
  }
  return blocks;
}

const spanText = (s) => (s.link ? s.link.label : s.code ?? s.text ?? '');

/** Markup-free text of a whole body (for search and excerpts). */
export function plainText(text) {
  return parse(text)
    .filter((b) => b.type !== 'hr')
    .map((b) => {
      const rows = b.spans ? [b.spans] : b.lines ?? b.items?.map((it) => it.spans) ?? [];
      return rows.map((spans) => spans.map(spanText).join('')).join('\n');
    })
    .join('\n');
}

/** One-line plain excerpt for list previews. */
export function excerpt(text, max = 120) {
  const plain = plainText(text).replace(/\s+/g, ' ').trim();
  return plain.length > max ? `${plain.slice(0, max - 1).trimEnd()}…` : plain;
}

/** Every @-link in a body: [{ kind, id, label }] (kind 'title' for @[Title]). */
export function extractLinks(text) {
  const out = [];
  const walk = (spans) => {
    for (const s of spans) if (s.link) out.push(s.link);
  };
  for (const b of parse(text)) {
    if (b.spans) walk(b.spans);
    for (const l of b.lines ?? []) walk(l);
    for (const it of b.items ?? []) walk(it.spans);
  }
  return out;
}

/** Markup for a link to insert into a body (labels lose brackets and newlines). */
export function linkMarkup(kind, id, label) {
  const clean = String(label ?? '').replace(/[[\]\n\r]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, LIMITS.linkLabel) || kind;
  return LINK_KINDS.includes(kind) && /^[A-Za-z0-9_-]{1,64}$/.test(id ?? '') ? `@[${clean}](${kind}:${id})` : `@[${clean}]`;
}

/**
 * Folder path: segments separated by "/", trimmed, empty ones dropped, at most
 * LIMITS.folderDepth deep and LIMITS.folder characters. '' = no folder.
 */
export function normalizeFolder(value) {
  const s = typeof value === 'string' ? value : '';
  const parts = s
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .split('/')
    .map((p) => p.replace(/\s+/g, ' ').trim().slice(0, 40))
    .filter(Boolean)
    .slice(0, LIMITS.folderDepth);
  return parts.join('/').slice(0, LIMITS.folder);
}

/** Tags: lower-case words (letters, digits, - and _), de-duplicated, capped. */
export function normalizeTags(value) {
  const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[,#\s]+/) : [];
  const out = [];
  for (const raw of list.slice(0, 50)) {
    if (typeof raw !== 'string') continue;
    const t = raw
      .toLowerCase()
      .normalize('NFKC')
      .replace(/[^\p{L}\p{N}_-]+/gu, '')
      .slice(0, LIMITS.tag);
    if (t && !out.includes(t)) out.push(t);
    if (out.length >= LIMITS.tags) break;
  }
  return out;
}

/** Split a search query into lower-case words and #tags. */
export function parseQuery(q) {
  const words = [];
  const tags = [];
  for (const w of String(q ?? '').toLowerCase().slice(0, 200).split(/\s+/)) {
    if (!w) continue;
    if (w.startsWith('#') && w.length > 1) tags.push(...normalizeTags([w.slice(1)]));
    else words.push(w);
  }
  return { words: words.slice(0, 8), tags: tags.slice(0, 4) };
}

/** Does an entry ({ title, body, folder, tags }) match a parsed query? */
export function matches(entry, { words, tags }) {
  if (tags.length && !tags.every((t) => entry.tags?.includes(t))) return false;
  if (!words.length) return true;
  const hay = `${entry.title}\n${entry.folder}\n${(entry.tags ?? []).join(' ')}\n${plainText(entry.body ?? '')}`.toLowerCase();
  return words.every((w) => hay.includes(w));
}

/** A short plain snippet around the first query word in the body. */
export function snippet(body, words, max = 160) {
  const plain = plainText(body).replace(/\s+/g, ' ').trim();
  const low = plain.toLowerCase();
  let at = -1;
  for (const w of words) {
    at = low.indexOf(w);
    if (at >= 0) break;
  }
  if (at < 0) return plain.length > max ? `${plain.slice(0, max - 1)}…` : plain;
  const start = Math.max(0, at - Math.floor(max / 3));
  const piece = plain.slice(start, start + max);
  return `${start > 0 ? '…' : ''}${piece}${start + max < plain.length ? '…' : ''}`;
}
