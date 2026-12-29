// Small helpers shared by the built-in backup contributors. Everything read
// from an archive is untrusted: these helpers never throw on odd shapes, they
// return safe empties so a contributor can skip a record and warn.

import crypto from 'node:crypto';

export const newId = (prefix, bytes = 6) => `${prefix}${crypto.randomBytes(bytes).toString('base64url')}`;

/** A plain object or null. */
export const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);

/** An array (truncated to `max`, with a warning) or []. */
export function list(v, max, warn, what) {
  if (!Array.isArray(v)) return [];
  if (v.length > max) {
    warn?.(`only the first ${max} ${what} were restored`);
    return v.slice(0, max);
  }
  return v;
}

/** Own entries of a plain object, capped. */
export function entries(v, max = 10000) {
  const o = obj(v);
  return o ? Object.entries(o).slice(0, max) : [];
}

/** Run fn on each item; a throwing item is skipped with one warning per item (bounded). */
export async function each(items, warn, what, fn) {
  let failed = 0;
  for (const item of items) {
    try {
      await fn(item);
    } catch (err) {
      failed++;
      if (failed <= 5) warn(`skipped a damaged ${what} (${err?.message ?? 'invalid'})`);
    }
  }
  if (failed > 5) warn(`skipped ${failed - 5} more damaged ${what}s`);
}

export const finite = (v, fallback) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
export const timestamp = (v) => {
  const n = finite(v, 0);
  return n > 0 && n < 8.64e15 ? Math.round(n) : Date.now();
};
export const isId = (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);

/** Rows of `table` for a room, JSON-decoded from `column` (corrupt rows skipped). */
export function rowsOf(db, table, code, column = 'data', orderBy = 'rowid') {
  try {
    return db
      .prepare(`SELECT ${column} AS j FROM ${table} WHERE room_code = ? ORDER BY ${orderBy}`)
      .all(code)
      .map((r) => {
        try {
          return JSON.parse(r.j);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return []; // module (table) not installed
  }
}
