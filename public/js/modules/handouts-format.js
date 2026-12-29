// Handout text format (F-012): a tiny, safe markdown subset.
//
// This module is PURE (no DOM, no imports) so the server tests can import it.
// `parse(text)` turns handout text into a small block tree; the client builds
// DOM from that tree with createElement/textContent only. No input ever
// reaches innerHTML, so "<script>" in a handout is just the word "<script>".
//
// Supported syntax (one feature per line start, inline marks inside text):
//   # Title / ## Heading / ### Small heading
//   > quoted text            (consecutive lines join one quote)
//   - item / * item          bullet list
//   1. item                  numbered list
//   ---                      ornamental divider
//   ~ Signature              right-aligned flourished signature
//   ^ centred line           centred text (inscriptions, poster lines)
//   **bold**  *italic* or _italic_  ~~struck~~
// Blank lines separate paragraphs; a single newline is a line break.

export const STYLES = ['parchment', 'letter', 'arcane', 'notice'];
export const LIMITS = { title: 80, body: 12000 };

const INLINE_RE = /(\*\*([^*\n]+?)\*\*|~~([^~\n]+?)~~|\*([^*\n]+?)\*|(^|[^\w])_([^_\n]+?)_(?=$|[^\w]))/;

/**
 * Inline marks -> array of spans: { text, b?, i?, s? }.
 * Marks inside a mark nest (e.g. **bold ~~and struck~~**) via recursion.
 */
export function parseInline(text, marks = {}) {
  const out = [];
  let rest = String(text ?? '');
  let guard = 0;
  while (rest && guard++ < 2000) {
    const m = INLINE_RE.exec(rest);
    if (!m) break;
    let start = m.index;
    let inner;
    let mark;
    if (m[2] !== undefined) [inner, mark] = [m[2], 'b'];
    else if (m[3] !== undefined) [inner, mark] = [m[3], 's'];
    else if (m[4] !== undefined) [inner, mark] = [m[4], 'i'];
    else {
      // `_italic_`: group 5 is the boundary char we must keep as text.
      start += m[5].length;
      [inner, mark] = [m[6], 'i'];
    }
    if (start > 0) push(out, rest.slice(0, start), marks);
    if (marks[mark]) push(out, inner, marks); // same mark nested: just text
    else out.push(...parseInline(inner, { ...marks, [mark]: true }));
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
  if (last && !!last.b === !!span.b && !!last.i === !!span.i && !!last.s === !!span.s) last.text += text;
  else out.push(span);
}

/**
 * Parse handout text into blocks:
 *   { type: 'h', level: 1-3, spans } | { type: 'p', lines: [spans...] }
 *   { type: 'quote', lines } | { type: 'ul' | 'ol', items: [spans...] }
 *   { type: 'hr' } | { type: 'sign', spans } | { type: 'center', lines }
 */
export function parse(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').slice(0, LIMITS.body).split('\n');
  const blocks = [];
  let cur = null; // block that consecutive lines may extend

  const close = () => {
    cur = null;
  };
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    let m;
    if (!line.trim()) {
      close();
      continue;
    }
    if ((m = /^\s*(#{1,3})\s+(.*)$/.exec(line))) {
      close();
      blocks.push({ type: 'h', level: m[1].length, spans: parseInline(m[2]) });
    } else if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      close();
      blocks.push({ type: 'hr' });
    } else if ((m = /^\s*>\s?(.*)$/.exec(line))) {
      if (cur?.type !== 'quote') blocks.push((cur = { type: 'quote', lines: [] }));
      cur.lines.push(parseInline(m[1]));
    } else if ((m = /^\s*[-*•]\s+(.*)$/.exec(line))) {
      if (cur?.type !== 'ul') blocks.push((cur = { type: 'ul', items: [] }));
      cur.items.push(parseInline(m[1]));
    } else if ((m = /^\s*(\d{1,3})[.)]\s+(.*)$/.exec(line))) {
      if (cur?.type !== 'ol') blocks.push((cur = { type: 'ol', start: Number(m[1]), items: [] }));
      cur.items.push(parseInline(m[2]));
    } else if ((m = /^\s*~\s+(.*)$/.exec(line))) {
      close();
      blocks.push({ type: 'sign', spans: parseInline(m[1]) });
    } else if ((m = /^\s*\^\s+(.*)$/.exec(line))) {
      if (cur?.type !== 'center') blocks.push((cur = { type: 'center', lines: [] }));
      cur.lines.push(parseInline(m[1]));
    } else {
      if (cur?.type !== 'p') blocks.push((cur = { type: 'p', lines: [] }));
      cur.lines.push(parseInline(line.trim()));
    }
  }
  return blocks;
}

/** Plain-text excerpt (markup removed) for list previews. */
export function excerpt(text, max = 110) {
  const plain = parse(text)
    .filter((b) => b.type !== 'hr')
    .map((b) => {
      const rows = b.spans ? [b.spans] : b.lines ?? b.items ?? [];
      return rows.map((spans) => spans.map((s) => s.text).join('')).join(' ');
    })
    .join(' · ')
    .replace(/\s+/g, ' ')
    .trim();
  return plain.length > max ? `${plain.slice(0, max - 1).trimEnd()}…` : plain;
}
