// Campaign backup export / import (F-036).
//
// The GM downloads the whole campaign as ONE versioned ZIP archive and can
// restore it into a NEW room. Every id is freshly generated on import and
// remapped consistently across modules; every file is re-validated by its
// magic bytes; every record goes through the same limits and cleaning as user
// input. The archive is never trusted (see zip.js for the container checks).
//
// Archive layout (format "rollhaven-campaign", FORMAT_VERSION below):
//   manifest.json        { format, version, app, createdAt, room: { name },
//                          players: [{ id, name, role }], options: { chat },
//                          modules: { [name]: { version, file } }, files: { [path]: { bytes } },
//                          warnings: [] }
//   data/<module>.json   one JSON document per contributing module
//   files/<sha256/32>.<ext>  binary files (map/token images, fog player views,
//                        handout images, audio tracks), named by content hash
//
// Contributor registry. Every module's data is produced and consumed by a
// contributor registered with
//   services.backup.register(name, {
//     version: 1,                    // bump when the data shape changes
//     order: 100,                    // import order (lower first: maps 10, tokens 20, ...)
//     export(ctx) -> data | null,    // JSON-serialisable; null = nothing to save
//     import(ctx, data, ids),        // may be async; skip bad records with ctx.warn()
//   })
// A module that registers a contributor under a name that already exists
// replaces it (so a module can take over the built-in contributor written for
// it in ./contributors/). The backup module loads first (order 1), so any
// module can register in its own register(). Unknown modules found in an
// archive are skipped with a warning; an archive module whose version is newer
// than the installed contributor is skipped with a warning too.
//
// Export ctx: { code, room, options, players, uploadRef(url), fileRef(absPath),
//               bufferRef(buffer, ext), warn(msg), rooms, db, services, config }
// Import ctx: { code, room, gm, version, ids, warn(msg), invoke(event, data),
//               upload(ref, { maxBytes, share }), privateFile(ref, { dir, sniff, maxBytes }),
//               rooms, db, services, validate, UserError, config, log }
// ids (IdMap): set(kind, oldId, newId), get(kind, oldId), player(oldId), links(text)
//   kinds used by the built-ins: player, map, token, sheet, entry, pin, handout,
//   track, playlist, monster, encounter, deployment, drawing, template, initiative.
//
// Players: the importing GM becomes the GM (every GM id of the archive maps to
// them). Other players become unclaimed "seats" (same names, keys nobody
// knows); the GM hands each player a one-time invite link
// (/table.html?room=CODE#key=...) that resumes that identity, with its sheets,
// tokens, notes and whispers.
//
// HTTP
//   GET  /api/rooms/:code/backup?chat=1            (GM) -> application/zip download
//   POST /api/rooms/:code/backup/import            (GM, multipart `file`) -> 201 { room, me, key, report }
//   GET  /api/rooms/:code/backup/snapshots/:name   (GM) -> stored snapshot archive
// Socket (GM)
//   backup:seats       {}            -> { seats: [{ id, name, claimed }] }
//   backup:seat:link   { playerId }  -> { link }   (new key for an unclaimed seat)
//   backup:snapshots   {}            -> { snapshots: [{ name, bytes, createdAt }], auto }
//   backup:snapshot    {}            -> { snapshot }  save one now
// Automatic snapshots: rooms with someone connected are saved every
// BACKUP_SNAPSHOT_HOURS (default 6, 0 = off) into <dataDir>/backups/<code>/,
// keeping the last BACKUP_SNAPSHOT_KEEP (default 5).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sniffImage } from '../../core/uploads.js';
import { writeZip, readZip, ZipError } from './zip.js';
import { registerBoardContributors } from './contributors/board.js';
import { registerContentContributors } from './contributors/content.js';
import { registerLightingContributor } from './contributors/lighting.js';

export const order = 1; // first: services.backup must exist before other modules register contributors

export const FORMAT = 'rollhaven-campaign';
export const FORMAT_VERSION = 1;
const APP_VERSION = '0.1.0';

const envNum = (name, fallback) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};
export const LIMITS = Object.freeze({
  archiveBytes: envNum('BACKUP_MAX_MB', 600) * 1024 * 1024, // upload size
  unpackedBytes: 1536 * 1024 * 1024,
  entries: 6000,
  manifestBytes: 4 * 1024 * 1024,
  moduleBytes: 64 * 1024 * 1024, // one data/<module>.json
  players: 100,
  warnings: 200,
});
const SNAPSHOT_HOURS = envNum('BACKUP_SNAPSHOT_HOURS', 6);
const SNAPSHOT_KEEP = Math.max(1, Math.round(envNum('BACKUP_SNAPSHOT_KEEP', 5)));
const SNAPSHOT_MAX_BYTES = envNum('BACKUP_SNAPSHOT_MAX_MB', 200) * 1024 * 1024;
const SNAPSHOT_CHECK_MS = 15 * 60 * 1000;

const NAME_RE = /^[a-z][a-z0-9_-]{0,39}$/;
const REF_RE = /^files\/[a-f0-9]{32}\.[a-z0-9]{2,4}$/;
const UPLOAD_URL_RE = /^\/uploads\/([A-Za-z0-9_-]{8,64}\.(png|jpg|webp))$/;
const SNAP_RE = /^snap-\d{13}\.zip$/;
const LINK_RE = /\((entry|sheet|scene|handout|token):([A-Za-z0-9_-]{1,64})\)/g;
const LINK_KIND = { entry: 'entry', sheet: 'sheet', scene: 'map', handout: 'handout', token: 'token' };

const hashKey = (key) => crypto.createHash('sha256').update(String(key)).digest('hex');
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/** Old id -> new id, per kind. */
export class IdMap {
  constructor() {
    this.maps = new Map();
  }
  set(kind, oldId, newId) {
    if (typeof oldId !== 'string') return;
    if (!this.maps.has(kind)) this.maps.set(kind, new Map());
    this.maps.get(kind).set(oldId, newId);
  }
  get(kind, oldId) {
    return typeof oldId === 'string' ? this.maps.get(kind)?.get(oldId) : undefined;
  }
  has(kind, oldId) {
    return this.get(kind, oldId) !== undefined;
  }
  /** New player id (the importing GM for archive GMs, a seat otherwise), or null. */
  player(oldId) {
    return this.get('player', oldId) ?? null;
  }
  /** Rewrite @-links `(kind:ID)` in text; links to things that did not survive stay as they were. */
  links(text) {
    if (typeof text !== 'string') return text;
    return text.replace(LINK_RE, (all, kind, id) => {
      const next = this.get(LINK_KIND[kind], id);
      return next ? `(${kind}:${next})` : all;
    });
  }
  count(kind) {
    return this.maps.get(kind)?.size ?? 0;
  }
}

/** Fixed-window counter for HTTP routes. */
function createLimiter(max, windowMs) {
  const hits = new Map();
  return (key) => {
    const now = Date.now();
    let h = hits.get(key);
    if (!h || now - h.start >= windowMs) {
      h = { start: now, n: 0 };
      hits.set(key, h);
      if (hits.size > 5000) for (const [k, v] of hits) if (now - v.start >= windowMs) hits.delete(k);
    }
    return ++h.n <= max;
  };
}

export function register(ctx) {
  const { app, db, rooms, uploads, services, events, validate, UserError, log, config } = ctx;
  const contributors = new Map(); // name -> { name, version, order, export, import }

  function registerContributor(name, c) {
    if (!NAME_RE.test(name)) throw new Error(`Invalid backup contributor name "${name}"`);
    if (typeof c?.export !== 'function' || typeof c?.import !== 'function') throw new Error(`Backup contributor "${name}" needs export() and import()`);
    const version = Number.isInteger(c.version) && c.version > 0 ? c.version : 1;
    contributors.set(name, { name, version, order: Number.isFinite(c.order) ? c.order : 100, export: c.export, import: c.import });
  }
  const sorted = () => [...contributors.values()].sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));

  // ------------------------------------------------------------------ export
  async function exportRoom(code, { chat = false } = {}) {
    const room = rooms.requireRoom(code);
    const files = new Map(); // ref -> Buffer
    const warnings = [];
    const warn = (msg) => warnings.length < LIMITS.warnings && warnings.push(String(msg));

    const bufferRef = (buf, ext) => {
      if (!Buffer.isBuffer(buf) || !buf.length || !/^[a-z0-9]{2,4}$/.test(ext)) return null;
      const ref = `files/${sha(buf).slice(0, 32)}.${ext}`;
      if (!files.has(ref)) files.set(ref, buf);
      return ref;
    };
    const fileRef = async (absPath) => {
      const ext = path.extname(absPath).slice(1).toLowerCase();
      try {
        return bufferRef(await fs.promises.readFile(absPath), ext);
      } catch {
        warn(`A file is missing on the server and was not saved (${path.basename(absPath)})`);
        return null;
      }
    };
    const uploadRef = async (url) => {
      const m = typeof url === 'string' && UPLOAD_URL_RE.exec(url);
      if (!m) return null;
      return fileRef(path.join(uploads.dir, m[1]));
    };

    const players = [...room.players.values()].map((p) => ({ id: p.id, name: p.name, role: p.role }));
    const xctx = { code: room.code, room, options: { chat: !!chat }, players, uploadRef, fileRef, bufferRef, warn, rooms, db, services, config, log };
    const modules = {};
    const entries = [];
    for (const c of sorted()) {
      try {
        const data = await c.export(xctx);
        if (data === null || data === undefined) continue;
        const file = `data/${c.name}.json`;
        entries.push({ name: file, data: Buffer.from(JSON.stringify(data)) });
        modules[c.name] = { version: c.version, file };
      } catch (err) {
        log.error?.(`[backup] export of "${c.name}" failed:`, err);
        warn(`${c.name}: could not be exported`);
      }
    }
    const manifest = {
      format: FORMAT,
      version: FORMAT_VERSION,
      app: APP_VERSION,
      createdAt: Date.now(),
      room: { name: room.name, code: room.code, createdAt: room.createdAt },
      players,
      options: { chat: !!chat },
      modules,
      files: Object.fromEntries([...files].map(([ref, buf]) => [ref, { bytes: buf.length }])),
      warnings,
    };
    const zipEntries = [
      { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2)) },
      ...entries,
      ...[...files].map(([ref, buf]) => ({ name: ref, data: buf, store: !ref.endsWith('.wav') })),
    ];
    return { buffer: writeZip(zipEntries), manifest };
  }

  // ------------------------------------------------------------------ import
  const stmt = {
    insertSeat: db.prepare('INSERT INTO room_players (id, room_code, key_hash, name, role, created_at, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    setKey: db.prepare('UPDATE room_players SET key_hash = ? WHERE id = ? AND room_code = ?'),
  };

  function uniqueName(room, name) {
    const taken = new Set([...room.players.values()].map((p) => p.name.toLowerCase()));
    if (!taken.has(name.toLowerCase())) return name;
    for (let n = 2; n < 1000; n++) {
      const suffix = ` (${n})`;
      const candidate = `${name.slice(0, 32 - suffix.length).trimEnd()}${suffix}`;
      if (!taken.has(candidate.toLowerCase())) return candidate;
    }
    return `${name.slice(0, 20)} ${crypto.randomBytes(3).toString('hex')}`;
  }

  /** A player identity nobody can log into until the GM issues a seat link. */
  function addSeat(room, rawName) {
    let name;
    try {
      name = validate.cleanName(rawName, 'player name');
    } catch {
      name = 'Player';
    }
    name = uniqueName(room, name);
    const id = `p_${crypto.randomBytes(9).toString('base64url')}`;
    const now = Date.now();
    stmt.insertSeat.run(id, room.code, hashKey(crypto.randomBytes(32).toString('base64url')), name, 'player', now, now);
    const player = { id, name, role: 'player' };
    room.players.set(id, player);
    return player;
  }

  function parseJson(buf, what) {
    try {
      return JSON.parse(buf.toString('utf8'));
    } catch {
      throw new UserError(`The backup is damaged (${what} is not valid JSON)`);
    }
  }

  function readManifest(zip) {
    if (!zip.has('manifest.json')) throw new UserError('This is not a Rollhaven campaign backup (no manifest)');
    const m = parseJson(zip.read('manifest.json', LIMITS.manifestBytes), 'manifest');
    if (!m || typeof m !== 'object' || Array.isArray(m) || m.format !== FORMAT) throw new UserError('This is not a Rollhaven campaign backup');
    if (!Number.isInteger(m.version) || m.version < 1) throw new UserError('The backup has an invalid format version');
    if (m.version > FORMAT_VERSION) throw new UserError('This backup was made by a newer version of Rollhaven');
    if (!m.modules || typeof m.modules !== 'object' || Array.isArray(m.modules)) throw new UserError('The backup manifest lists no modules');
    if (m.players !== undefined && !Array.isArray(m.players)) throw new UserError('The backup manifest is damaged (players)');
    return m;
  }

  /** Delete a half-imported room and every file written for it. */
  function discardRoom(code, written) {
    try {
      if (services.onboarding?.deleteRoom) services.onboarding.deleteRoom(code, { force: true });
      else {
        const tables = db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
          .all()
          .map((r) => r.name)
          .filter((n) => /^[A-Za-z0-9_]+$/.test(n) && db.prepare(`PRAGMA table_info(${n})`).all().some((c) => c.name === 'room_code'));
        for (const t of tables) db.prepare(`DELETE FROM ${t} WHERE room_code = ?`).run(code);
        db.prepare('DELETE FROM rooms WHERE code = ?').run(code);
        const room = rooms.cache?.get(code);
        if (room) {
          room.dirty.clear();
          clearTimeout(room.evictTimer);
          rooms.cache.delete(code);
        }
        events.emit('room:deleted', { roomCode: code });
      }
    } catch (err) {
      log.error?.(`[backup] could not discard room ${code}:`, err);
    }
    for (const url of written.uploads) uploads.remove(url).catch(() => {});
    for (const file of written.private) fs.promises.unlink(file).catch(() => {});
  }

  /**
   * Restore an archive into a brand-new room whose GM is `gmName`.
   * Returns { room, me, key, report: { modules, warnings, skipped, seats } }.
   */
  async function importArchive(buffer, { gmName, roomName } = {}) {
    let zip;
    try {
      zip = readZip(buffer, { maxEntries: LIMITS.entries, maxTotalBytes: LIMITS.unpackedBytes });
    } catch (err) {
      if (err instanceof ZipError) throw new UserError(`Not a valid backup archive: ${err.message}`, 400);
      throw err;
    }
    const manifest = readManifest(zip);

    let name;
    try {
      name = validate.cleanName(roomName || manifest.room?.name || 'Restored campaign', 'room name', 60);
    } catch {
      name = 'Restored campaign';
    }
    const { room, player: gm, key } = rooms.createRoom({ name, gmName });
    const code = room.code;
    const written = { uploads: [], private: [] };
    const warnings = [];
    const warn = (msg) => warnings.length < LIMITS.warnings && warnings.push(String(msg).slice(0, 300));
    const report = { modules: {}, warnings, skipped: [], seats: [] };

    try {
      // Players: GMs -> the importer; everyone else -> an unclaimed seat.
      const ids = new IdMap();
      const seats = {};
      const players = (manifest.players ?? []).slice(0, LIMITS.players);
      for (const raw of players) {
        if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(raw.id)) continue;
        if (ids.has('player', raw.id)) continue;
        if (raw.role === 'gm') ids.set('player', raw.id, gm.id);
        else {
          const seat = addSeat(room, raw.name);
          ids.set('player', raw.id, seat.id);
          seats[seat.id] = { name: seat.name, claimed: false };
          report.seats.push({ id: seat.id, name: seat.name });
        }
      }

      // Files are read lazily, checked against their content hash and sniffed by the caller.
      const shared = new Map(); // `${share}\n${ref}` -> url
      const readRef = (ref, maxBytes) => {
        if (typeof ref !== 'string' || !REF_RE.test(ref) || !zip.has(ref)) return null;
        try {
          const buf = zip.read(ref, maxBytes);
          if (sha(buf).slice(0, 32) !== ref.slice(6, 38)) {
            warn(`A file in the backup is damaged and was skipped (${ref})`);
            return null;
          }
          return buf;
        } catch (err) {
          warn(err instanceof ZipError ? err.message : `Could not read ${ref}`);
          return null;
        }
      };
      async function upload(ref, { maxBytes = 20 * 1024 * 1024, share = null } = {}) {
        if (ref === null || ref === undefined) return null;
        const cacheKey = share ? `${share}\n${ref}` : null;
        if (cacheKey && shared.has(cacheKey)) return shared.get(cacheKey);
        const buf = readRef(ref, maxBytes);
        if (!buf) return null;
        if (!sniffImage(buf)) {
          warn('A file in the backup is not a PNG, JPEG or WebP image and was skipped');
          return null;
        }
        const { url } = await uploads.saveImage({ buffer: buf });
        written.uploads.push(url);
        if (cacheKey) shared.set(cacheKey, url);
        return url;
      }
      async function privateFile(ref, { dir, sniff, maxBytes }) {
        if (ref === null || ref === undefined) return null;
        const buf = readRef(ref, maxBytes);
        if (!buf) return null;
        const kind = sniff(buf);
        if (!kind) {
          warn('A file in the backup has an unexpected type and was skipped');
          return null;
        }
        const file = `${crypto.randomBytes(18).toString('base64url')}.${kind.ext}`;
        await fs.promises.mkdir(dir, { recursive: true });
        const abs = path.join(dir, file);
        await fs.promises.writeFile(abs, buf, { flag: 'wx' });
        written.private.push(abs);
        return { file, ext: kind.ext, mime: kind.mime, bytes: buf.length };
      }
      async function invoke(event, data) {
        const h = rooms.handlers.get(event);
        if (!h) throw new UserError(`${event} is not available`);
        return (await h.fn({ socket: null, io: rooms.io, room, player: gm, data })) ?? {};
      }

      for (const modName of Object.keys(manifest.modules)) {
        if (!contributors.has(modName)) {
          report.skipped.push(String(modName).slice(0, 40));
          warn(`Unknown module "${String(modName).slice(0, 40)}" was skipped (made by a newer or extended Rollhaven?)`);
        }
      }

      for (const c of sorted()) {
        const meta = manifest.modules[c.name];
        if (!meta || typeof meta !== 'object' || !Object.hasOwn(manifest.modules, c.name)) continue;
        const version = Number.isInteger(meta.version) && meta.version > 0 ? meta.version : 1;
        if (version > c.version) {
          warn(`${c.name}: saved by a newer version (v${version}) and skipped`);
          report.modules[c.name] = { ok: false, skipped: true };
          continue;
        }
        const file = `data/${c.name}.json`;
        if (!zip.has(file)) {
          warn(`${c.name}: data missing from the backup`);
          report.modules[c.name] = { ok: false };
          continue;
        }
        let before = warnings.length;
        try {
          const data = parseJson(zip.read(file, LIMITS.moduleBytes), `${c.name} data`);
          before = warnings.length;
          const modWarn = (msg) => warn(`${c.name}: ${msg}`);
          await c.import(
            { code, room, gm, version, ids, warn: modWarn, invoke, upload, privateFile, rooms, db, services, validate, UserError, config, log },
            data,
            ids
          );
          report.modules[c.name] = { ok: true, warnings: warnings.length - before };
        } catch (err) {
          if (!(err instanceof UserError) && !(err instanceof ZipError)) log.error?.(`[backup] import of "${c.name}" failed:`, err);
          warn(`${c.name}: could not be restored (${err instanceof UserError || err instanceof ZipError ? err.message : 'internal error'})`);
          report.modules[c.name] = { ok: false, warnings: warnings.length - before };
        }
      }

      rooms.setState(code, 'backup', {
        importedAt: Date.now(),
        source: { name: String(manifest.room?.name ?? '').slice(0, 60), createdAt: Number(manifest.createdAt) || null },
        seats,
      });
      rooms.flushRoom(room);
    } catch (err) {
      discardRoom(code, written);
      throw err;
    }
    log.info?.(`[backup] restored a campaign into ${code} (${warnings.length} warning(s))`);
    return { room: rooms.publicRoom(room), me: { ...gm }, key, report };
  }

  services.backup = {
    FORMAT,
    FORMAT_VERSION,
    register: registerContributor,
    contributors: () => sorted().map(({ name, version, order: o }) => ({ name, version, order: o })),
    exportRoom,
    importArchive,
    IdMap,
  };

  registerBoardContributors(services.backup.register);
  registerContentContributors(services.backup.register);
  registerLightingContributor(services.backup.register);

  // -------------------------------------------------------------------- HTTP
  const exportLimit = createLimiter(6, 60_000);
  const importLimit = createLimiter(5, 10 * 60_000);
  const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'campaign';
  const stamp = (t) => new Date(t).toISOString().slice(0, 16).replace(/[:T]/g, '-');

  app.get('/api/rooms/:code/backup', rooms.httpAuth({ gm: true }), async (req, res, next) => {
    try {
      if (!exportLimit(req.room.code)) throw new UserError('Too many exports, try again in a minute', 429);
      const { buffer, manifest } = await exportRoom(req.room.code, { chat: validate.bool(req.query.chat) });
      res.set({
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="rollhaven-${slug(req.room.name)}-${stamp(manifest.createdAt)}.zip"`,
        'Cache-Control': 'private, no-store',
      });
      res.send(buffer);
    } catch (err) {
      next(err);
    }
  });

  app.post(
    '/api/rooms/:code/backup/import',
    rooms.httpAuth({ gm: true }),
    (req, _res, next) => next(importLimit(req.player.id) ? undefined : new UserError('Too many imports, try again in a few minutes', 429)),
    uploads.single({ field: 'file', maxBytes: LIMITS.archiveBytes }),
    async (req, res, next) => {
      try {
        if (!req.file?.buffer?.length) throw new UserError('Choose a backup file to import');
        const roomName = req.body?.name ? validate.cleanString(req.body.name, { max: 60, allowEmpty: true, field: 'room name' }) : '';
        const result = await importArchive(req.file.buffer, { gmName: req.player.name, roomName });
        res.status(201).json({ ok: true, ...result });
      } catch (err) {
        next(err);
      }
    }
  );

  // ------------------------------------------------------------------ seats
  const seatState = (code) => rooms.getState(code, 'backup', null);
  function seatList(code) {
    const st = seatState(code);
    const room = rooms.getRoom(code);
    if (!st?.seats || !room) return [];
    return Object.entries(st.seats)
      .filter(([id]) => room.players.has(id))
      .map(([id, s]) => ({ id, name: room.players.get(id).name, claimed: !!s.claimed }));
  }

  rooms.on('backup:seats', { gm: true, rate: 5 }, ({ room }) => ({ seats: seatList(room.code) }));

  rooms.on('backup:seat:link', { gm: true, rate: 3 }, ({ room, data }) => {
    const id = validate.cleanId(data.playerId, 'player');
    const seat = seatState(room.code)?.seats?.[id];
    if (!seat || !room.players.has(id)) throw new UserError('Seat not found', 404);
    if (seat.claimed) throw new UserError('That player has already taken their seat');
    const key = crypto.randomBytes(24).toString('base64url');
    stmt.setKey.run(hashKey(key), id, room.code);
    return { link: `/table.html?room=${room.code}#key=${key}`, name: room.players.get(id).name };
  });

  // A seat is claimed the first time its player joins.
  rooms.onSync(({ room, player }) => {
    const st = seatState(room.code);
    const seat = st?.seats?.[player.id];
    if (!seat || seat.claimed) return;
    rooms.mutate(room.code, 'backup', {}, (s) => {
      s.seats[player.id].claimed = true;
    });
    rooms.emitToGM(room.code, 'backup:seats', { seats: seatList(room.code) });
  });

  // -------------------------------------------------------------- snapshots
  const snapRoot = path.join(config.dataDir, 'backups');
  const snapDir = (code) => path.join(snapRoot, validate.cleanRoomCode(code));

  async function listSnapshots(code) {
    let names = [];
    try {
      names = (await fs.promises.readdir(snapDir(code))).filter((n) => SNAP_RE.test(n));
    } catch {
      return [];
    }
    const out = [];
    for (const n of names.sort().reverse()) {
      const st = await fs.promises.stat(path.join(snapDir(code), n)).catch(() => null);
      if (st) out.push({ name: n, bytes: st.size, createdAt: Number(n.slice(5, 18)) });
    }
    return out;
  }

  const lastSnapshot = new Map(); // code -> ms
  async function snapshot(code) {
    const { buffer } = await exportRoom(code, { chat: true });
    if (buffer.length > SNAPSHOT_MAX_BYTES) throw new UserError('This campaign is too large for automatic snapshots; use Export instead');
    const dir = snapDir(code);
    await fs.promises.mkdir(dir, { recursive: true });
    const now = Date.now();
    const name = `snap-${now}.zip`;
    await fs.promises.writeFile(path.join(dir, name), buffer, { flag: 'wx' });
    lastSnapshot.set(code, now);
    const all = await listSnapshots(code);
    for (const old of all.slice(SNAPSHOT_KEEP)) await fs.promises.unlink(path.join(dir, old.name)).catch(() => {});
    return { name, bytes: buffer.length, createdAt: now };
  }

  rooms.on('backup:snapshots', { gm: true, rate: 3 }, async ({ room }) => ({
    snapshots: await listSnapshots(room.code),
    auto: SNAPSHOT_HOURS > 0 ? { everyHours: SNAPSHOT_HOURS, keep: SNAPSHOT_KEEP } : null,
  }));

  rooms.on('backup:snapshot', { gm: true, rate: 1 }, async ({ room }) => ({ snapshot: await snapshot(room.code) }));

  app.get('/api/rooms/:code/backup/snapshots/:name', rooms.httpAuth({ gm: true }), (req, res, next) => {
    try {
      if (!SNAP_RE.test(req.params.name)) throw new UserError('Not found', 404);
      const file = path.join(snapDir(req.room.code), req.params.name);
      res.set({ 'Content-Type': 'application/zip', 'Cache-Control': 'private, no-store' });
      res.download(file, `rollhaven-${slug(req.room.name)}-${req.params.name}`, { dotfiles: 'deny' }, (err) => {
        if (err && !res.headersSent) next(new UserError('Not found', 404));
      });
    } catch (err) {
      next(err);
    }
  });

  if (SNAPSHOT_HOURS > 0) {
    const due = async (code) => {
      if (!lastSnapshot.has(code)) lastSnapshot.set(code, (await listSnapshots(code))[0]?.createdAt ?? 0);
      return Date.now() - lastSnapshot.get(code) >= SNAPSHOT_HOURS * 3600 * 1000;
    };
    const timer = setInterval(async () => {
      for (const room of [...(rooms.cache?.values() ?? [])]) {
        if (!room.members.size) continue;
        try {
          if (await due(room.code)) await snapshot(room.code);
        } catch (err) {
          lastSnapshot.set(room.code, Date.now()); // do not retry every tick
          log.warn?.(`[backup] snapshot of ${room.code} failed: ${err.message}`);
        }
      }
    }, SNAPSHOT_CHECK_MS);
    timer.unref();
  }

  events.on('room:deleted', ({ roomCode }) => {
    lastSnapshot.delete(roomCode);
    try {
      fs.promises.rm(snapDir(roomCode), { recursive: true, force: true }).catch(() => {});
    } catch {
      /* invalid code: nothing stored */
    }
  });
}
