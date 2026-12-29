// Housekeeping (F-042): orphaned file cleanup and per-room storage usage.
//
// Which files are in use is answered by a reference registry:
//
//   services.housekeeping.registerRefs(name, fn, { dir? })
//     fn() -> iterable (or Promise of one) of references; each is a string
//     ('/uploads/x.png', or a file name inside `dir`) or { file, room }.
//     With `dir` (a folder under the data dir), that folder is swept too;
//     without it, the references count for /uploads.
//
// On top of the registry, a built-in source ('data') scans every table in the
// database and every room's in-memory state for anything that looks like a
// stored file name (core FILE_TOKEN_RE), attributing it to the row's
// room_code. So a module that forgets to register can never lose a file that
// its data still mentions; registering is needed for private folders (only
// registered folders are swept) and for references kept outside the DB.
//
// Sweep (daily, first one 10 min after start; also the GM "Clean up" button,
// at most once per 10 min server-wide): every file in /uploads and in the
// registered folders that nothing references and that is older than the
// grace period (1 h) is deleted. If any reference source fails, the sweep
// deletes nothing. Folders never swept: the data dir itself, backups/
// (snapshot zips, managed by the backup module) and anything unregistered.
// Rooms nobody joined for HOUSEKEEPING_STALE_DAYS are reported, never deleted.
//
// When a room is deleted (core rooms.deleteRoom -> 'room:deleted' { files }),
// the files its data mentioned are deleted at once if nothing else uses them.
//
// Env: HOUSEKEEPING_DRY_RUN=1 (log what would be deleted, delete nothing),
//      HOUSEKEEPING_GRACE_MIN (60), HOUSEKEEPING_EVERY_HOURS (24, 0 = off),
//      HOUSEKEEPING_STALE_DAYS (180).
//
// Socket (GM): housekeeping:usage -> { usage }, housekeeping:sweep -> { result, usage }
// services.housekeeping: { registerRefs, sweep, usage, release, lastReport, config }

import fs from 'node:fs';
import path from 'node:path';
import { FILE_TOKEN_RE, uploadName } from '../../core/uploads.js';

export const order = 1; // before every module that registers references

const envNum = (name, fallback) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
};
const NAME_RE = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/;
const BATCH_ROWS = 1000;
const MANUAL_COOLDOWN_MS = 10 * 60 * 1000;
const MAX_LISTED = 200;
const yieldToLoop = () => new Promise((resolve) => setImmediate(resolve));

export function register({ db, rooms, uploads, services, events, health, UserError, log, config }) {
  const settings = {
    dryRun: /^(1|true|yes)$/i.test(process.env.HOUSEKEEPING_DRY_RUN ?? ''),
    graceMs: envNum('HOUSEKEEPING_GRACE_MIN', 60) * 60 * 1000,
    everyMs: envNum('HOUSEKEEPING_EVERY_HOURS', 24) * 3600 * 1000,
    staleDays: envNum('HOUSEKEEPING_STALE_DAYS', 180),
  };
  const dataDir = path.resolve(config.dataDir);
  const sources = new Map(); // name -> { fn, dir }
  const dirs = new Map([['uploads', path.resolve(uploads.dir)]]); // label -> absolute folder
  let lastReport = null;
  let running = null;
  let lastManual = 0;

  // ------------------------------------------------------------ registry
  function registerRefs(name, fn, { dir } = {}) {
    if (typeof name !== 'string' || !name || typeof fn !== 'function') throw new Error('registerRefs(name, fn, { dir? })');
    let abs = null;
    if (dir) {
      abs = path.resolve(dir);
      const rel = path.relative(dataDir, abs);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.split(path.sep)[0] === 'backups') {
        throw new Error(`housekeeping: "${name}" may only register a folder inside the data dir (not backups/)`);
      }
      dirs.set(name, abs);
    }
    sources.set(name, { fn, dir: abs });
  }

  const addRef = (refs, file, room = '*') => {
    if (!NAME_RE.test(file)) return;
    let set = refs.get(file);
    if (!set) refs.set(file, (set = new Set()));
    set.add(room);
  };
  const scanText = (refs, text, room) => {
    if (typeof text !== 'string' || text.length < 12) return;
    for (const m of text.matchAll(FILE_TOKEN_RE)) addRef(refs, m[0], room);
  };
  function normalise(ref) {
    const raw = typeof ref === 'string' ? ref : ref?.file ?? ref?.url;
    if (typeof raw !== 'string' || !raw) return null;
    const room = typeof ref === 'object' && typeof ref.room === 'string' ? ref.room : '*';
    return { file: uploadName(raw) ?? path.basename(raw), room };
  }

  function roomTables() {
    return db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map((r) => r.name)
      .filter((n) => /^[A-Za-z0-9_]+$/.test(n))
      .map((n) => ({ name: n, hasRoom: db.prepare(`PRAGMA table_info("${n}")`).all().some((c) => c.name === 'room_code') }));
  }

  function scanRow(refs, row, room) {
    for (const [k, v] of Object.entries(row)) if (k !== '__rid') scanText(refs, v, room);
  }

  /** Every referenced file name -> Set(room codes, '*' = not room specific). Throws if a source fails. */
  async function collectRefs({ room: only = null } = {}) {
    const refs = new Map();
    rooms.flush();
    // In-memory state first (cheap, and covers anything not yet flushed).
    for (const room of rooms.loadedRooms()) {
      if (only && room.code !== only) continue;
      for (const value of room.state.values()) scanText(refs, JSON.stringify(value), room.code);
    }
    // Whole database, in batches so a large chat table does not block the loop.
    for (const { name, hasRoom } of roomTables()) {
      if (only && !hasRoom) continue;
      const where = only ? 'AND room_code = ?' : '';
      const args = only ? [only] : [];
      let batched = true;
      try {
        db.prepare(`SELECT rowid AS __rid FROM "${name}" LIMIT 0`).all();
      } catch {
        batched = false; // WITHOUT ROWID table
      }
      if (!batched) {
        for (const row of db.prepare(`SELECT * FROM "${name}" WHERE 1 ${where}`).iterate(...args)) scanRow(refs, row, hasRoom ? row.room_code : '*');
        continue;
      }
      const page = db.prepare(`SELECT rowid AS __rid, * FROM "${name}" WHERE rowid > ? ${where} ORDER BY rowid LIMIT ${BATCH_ROWS}`);
      let last = -Infinity;
      for (;;) {
        const rows = page.all(last === -Infinity ? Number.MIN_SAFE_INTEGER : last, ...args);
        for (const row of rows) scanRow(refs, row, hasRoom ? row.room_code : '*');
        if (rows.length < BATCH_ROWS) break;
        last = rows[rows.length - 1].__rid;
        await yieldToLoop();
      }
    }
    // Registered sources: a failure aborts (the caller must not delete anything).
    for (const [name, { fn }] of sources) {
      let list;
      try {
        list = await fn();
      } catch (err) {
        throw new Error(`reference source "${name}" failed: ${err?.message ?? err}`);
      }
      for (const ref of list ?? []) {
        const r = normalise(ref);
        if (r && (!only || r.room === only)) addRef(refs, r.file, r.room);
      }
    }
    return refs;
  }

  async function listDir(dir) {
    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
    return entries.filter((e) => e.isFile() && !e.name.startsWith('.')).map((e) => e.name);
  }

  // --------------------------------------------------------------- sweep
  function staleRooms(now) {
    if (!settings.staleDays) return [];
    const cutoff = now - settings.staleDays * 86400 * 1000;
    return db
      .prepare(
        `SELECT r.code AS code, COALESCE(MAX(p.last_seen), r.created_at) AS last
         FROM rooms r LEFT JOIN room_players p ON p.room_code = r.code
         GROUP BY r.code HAVING last < ? ORDER BY last LIMIT ${MAX_LISTED}`
      )
      .all(cutoff)
      .map((r) => ({ code: r.code, lastSeen: r.last }));
  }

  async function runSweep({ dryRun = settings.dryRun, now = Date.now(), reason = 'scheduled' } = {}) {
    const started = Date.now();
    const report = { at: now, reason, dryRun, ok: true, deleted: 0, freedBytes: 0, orphans: [], young: 0, kept: 0, dirs: {}, staleRooms: [], error: null };
    let refs;
    try {
      refs = await collectRefs();
    } catch (err) {
      report.ok = false;
      report.error = err.message;
      log.error?.('[housekeeping] sweep aborted, nothing deleted', err);
      lastReport = report;
      return report;
    }
    for (const [label, dir] of dirs) {
      const d = (report.dirs[label] = { files: 0, bytes: 0, orphans: 0, orphanBytes: 0 });
      for (const name of await listDir(dir)) {
        const file = path.join(dir, name);
        const st = await fs.promises.stat(file).catch(() => null);
        if (!st?.isFile()) continue;
        d.files++;
        d.bytes += st.size;
        if (refs.has(name)) {
          report.kept++;
          continue;
        }
        if (now - st.mtimeMs < settings.graceMs) {
          report.young++;
          continue;
        }
        d.orphans++;
        d.orphanBytes += st.size;
        if (report.orphans.length < MAX_LISTED) report.orphans.push(`${label}/${name}`);
        if (dryRun) continue;
        try {
          await fs.promises.unlink(file);
          report.deleted++;
          report.freedBytes += st.size;
        } catch (err) {
          if (err.code !== 'ENOENT') log.warn?.(`[housekeeping] could not delete ${label}/${name}: ${err.message}`);
        }
      }
    }
    report.staleRooms = staleRooms(now);
    report.durationMs = Date.now() - started;
    const orphanCount = Object.values(report.dirs).reduce((n, d) => n + d.orphans, 0);
    if (dryRun) {
      for (const o of report.orphans.slice(0, 50)) log.info?.(`[housekeeping] dry run: would delete ${o}`);
      log.info?.(`[housekeeping] dry run: ${orphanCount} orphaned file(s) would be deleted`, { reason, orphans: orphanCount, young: report.young, kept: report.kept });
    } else if (report.deleted || report.staleRooms.length) {
      log.info?.(`[housekeeping] deleted ${report.deleted} orphaned file(s), ${Math.round(report.freedBytes / 1024)} KB freed`, {
        reason, kept: report.kept, young: report.young, staleRooms: report.staleRooms.length, ms: report.durationMs,
      });
    }
    if (report.staleRooms.length) log.info?.(`[housekeeping] ${report.staleRooms.length} room(s) untouched for ${settings.staleDays}+ days (not deleted)`);
    lastReport = report;
    return report;
  }

  /** One sweep at a time; concurrent callers share it. */
  function sweep(opts) {
    if (!running) running = runSweep(opts).finally(() => (running = null));
    return running;
  }

  // ------------------------------------------- files of a deleted room
  let pending = new Set();
  let scheduled = false;
  /** Delete these file names (in any swept folder) unless something references them. No grace period. */
  function release(files) {
    for (const f of files ?? []) if (typeof f === 'string' && NAME_RE.test(f)) pending.add(f);
    if (scheduled || !pending.size) return;
    scheduled = true;
    setImmediate(async () => {
      const batch = pending;
      pending = new Set();
      scheduled = false;
      try {
        const refs = await collectRefs();
        for (const name of batch) {
          if (refs.has(name)) continue;
          for (const [label, dir] of dirs) {
            const file = path.join(dir, name);
            if (!fs.existsSync(file)) continue;
            if (settings.dryRun) log.info?.(`[housekeeping] dry run: would delete ${label}/${name} (room deleted)`);
            else await fs.promises.unlink(file).catch(() => {});
          }
        }
      } catch (err) {
        log.warn?.(`[housekeeping] kept the files of a deleted room: ${err.message}`);
      }
    });
  }
  events.on('room:deleted', ({ files }) => release(files));

  // --------------------------------------------------------------- usage
  /** Storage used by one room: files its data references, per folder. */
  async function usage(code) {
    const refs = await collectRefs({ room: code });
    const out = { files: 0, bytes: 0, dirs: {} };
    for (const name of refs.keys()) {
      for (const [label, dir] of dirs) {
        const st = await fs.promises.stat(path.join(dir, name)).catch(() => null);
        if (!st?.isFile()) continue;
        const d = (out.dirs[label] ??= { files: 0, bytes: 0 });
        d.files++;
        d.bytes += st.size;
        out.files++;
        out.bytes += st.size;
        break;
      }
    }
    return out;
  }

  // -------------------------------------------------------------- socket
  rooms.on('housekeeping:usage', { gm: true, rate: 1 }, async ({ room }) => ({ usage: await usage(room.code) }));

  rooms.on('housekeeping:sweep', { gm: true, rate: 1 }, async ({ room }) => {
    const now = Date.now();
    if (running) await running;
    else if (now - lastManual < MANUAL_COOLDOWN_MS) {
      throw Object.assign(new UserError('Storage was cleaned up a few minutes ago. Try again later.', 429), { retryAfter: Math.ceil((lastManual + MANUAL_COOLDOWN_MS - now) / 1000) });
    } else {
      lastManual = now;
      await sweep({ reason: 'manual' });
    }
    const r = lastReport;
    return {
      result: { ok: r?.ok ?? false, dryRun: r?.dryRun ?? settings.dryRun, deleted: r?.deleted ?? 0, freedBytes: r?.freedBytes ?? 0 },
      usage: await usage(room.code),
    };
  });

  // ------------------------------------------------------------ schedule
  if (settings.everyMs > 0) {
    const first = setTimeout(() => sweep().catch((err) => log.error?.('[housekeeping] sweep failed', err)), 10 * 60 * 1000);
    first.unref();
    const timer = setInterval(() => sweep().catch((err) => log.error?.('[housekeeping] sweep failed', err)), settings.everyMs);
    timer.unref();
  }

  health?.add('housekeeping', () => ({
    dryRun: settings.dryRun,
    sources: [...sources.keys()],
    dirs: [...dirs.keys()],
    lastSweep: lastReport ? { at: lastReport.at, ok: lastReport.ok, deleted: lastReport.deleted, orphans: lastReport.orphans.length } : null,
  }));

  services.housekeeping = {
    registerRefs,
    sweep,
    usage,
    release,
    collectRefs,
    lastReport: () => lastReport,
    config: settings,
  };
}
