// Prefabs & content packs (F-051).
//
// PREFABS. The GM drags a box over part of a scene; everything inside it
// (tokens with HP/conditions/vision and their NPC sheets, walls and doors,
// drawings, AoE templates, journal pins with their entries) is saved as a
// prefab in the GM's personal library: the signed-in account, else a guest
// device library (the same X-Library-Device token as the map library). A
// prefab is stamped onto any scene at a clicked point, turned in 90° steps,
// snapped to the grid and scaled to the target grid; every object gets a fresh
// id from its own module (see prefab.js). Token portraits are content-addressed
// blobs in <dataDir>/packs/ (housekeeping knows them); stamping hard-links a
// blob into /uploads under a new random name, like the map library does.
//
// CONTENT PACKS. A GM exports a curated bundle (homebrew monsters, encounters,
// journal entries, handout templates, generator favourites from the room;
// prefabs and maps from their library) as a versioned .rhpack (pack.js), with
// title, version, author, licence and attribution; packs that contain SRD
// material carry this server's SRD 5.1 notice. Importing shows a preview
// (licence and attribution, every item, name conflicts) and applies the GM's
// selection with rename / skip / replace per item. Room content goes through
// the owning modules' handlers (rooms.invoke: their validation and limits),
// library content through the map library's and this module's cleaners.
// A built-in original starter pack, "Roadside Encounters" (starter.js), goes
// through exactly the same writer and reader.
//
// HTTP (library routes: account cookie + X-CSRF-Token for writes, or X-Library-Device):
//   GET    /api/packs/prefabs                          -> { owner, items, usage }
//   PATCH  /api/packs/prefabs/:id                      { name?, folder?, tags?, notes? }
//   DELETE /api/packs/prefabs/:id
//   POST   /api/packs/claim-device                     move this device's prefabs to the account
//   GET    /api/packs/starters                         -> { starters }
//   GET    /api/packs/starters/:id/download            -> .rhpack
// Room routes (GM, X-Player-Key):
//   POST   /api/rooms/:code/packs/prefabs/preview      { rect, include? } -> { counts, anchor }
//   POST   /api/rooms/:code/packs/prefabs              { name, folder?, tags?, notes?, rect, include? } -> { item }
//   POST   /api/rooms/:code/packs/prefabs/:id/stamp    { x, y, rot?, snap? } -> { created, warnings, place }
//   GET    /api/rooms/:code/packs/sources              -> what can go into a pack
//   POST   /api/rooms/:code/packs/export               { meta, select: { [kind]: [id] } } -> .rhpack
//   POST   /api/rooms/:code/packs/inspect              multipart file | starter -> preview
//   POST   /api/rooms/:code/packs/import               multipart file | starter, plan (JSON) -> report
// Env: PACKS_QUOTA_MB (50), PACKS_DEVICE_QUOTA_MB (10), PACKS_MAX_MB (100).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sniffImage, uploadName } from '../../core/uploads.js';
import {
  KINDS, KIND_INFO, LICENSES, RESOLUTIONS, placement, prefabBounds, prefabCounts, uniqueName, packFileName,
} from '../../../public/js/modules/packs-logic.js';
import { capture, cleanPrefab, isEmptyPrefab, stamp } from './prefab.js';
import { PACK_LIMITS, PackError, buildPack, cleanMeta, fileCollector, readPack } from './pack.js';
import { STARTER_META, starterItems } from './starter.js';

export const order = 190; // after every module it captures from or imports into (maplibrary 170, generators 170, ...)

const MB = 1024 * 1024;
const envNum = (name, fallback) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};
export const LIMITS = Object.freeze({ maxPrefabs: 300, maxPortraitBytes: 5 * MB });
const BLOB_RE = /^[a-f0-9]{64}\.(png|jpg|webp)$/;
const ITEM_RE = /^p_[A-Za-z0-9_-]{8,16}$/;
const DEVICE_RE = /^[A-Za-z0-9_-]{32,64}$/;
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

export function register({ app, db, rooms, uploads, services, events, validate, UserError, httpRateLimit, config, log }) {
  const quotaAccount = envNum('PACKS_QUOTA_MB', 50) * MB;
  const quotaDevice = envNum('PACKS_DEVICE_QUOTA_MB', 10) * MB;
  const dir = path.join(config.dataDir, 'packs');
  fs.mkdirSync(dir, { recursive: true });

  db.exec(`
    CREATE TABLE IF NOT EXISTS packs_blobs (
      file       TEXT PRIMARY KEY,
      bytes      INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS packs_prefabs (
      id         TEXT PRIMARY KEY,
      owner      TEXT NOT NULL,
      name       TEXT NOT NULL,
      folder     TEXT NOT NULL DEFAULT '',
      tags       TEXT NOT NULL DEFAULT '[]',
      notes      TEXT NOT NULL DEFAULT '',
      data       TEXT NOT NULL,
      files      TEXT NOT NULL DEFAULT '[]',
      source     TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      used_at    INTEGER,
      uses       INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_packs_prefabs_owner ON packs_prefabs(owner);
  `);
  const q = {
    blob: db.prepare('SELECT file, bytes FROM packs_blobs WHERE file = ?'),
    addBlob: db.prepare('INSERT OR IGNORE INTO packs_blobs (file, bytes, created_at) VALUES (?, ?, ?)'),
    dropBlob: db.prepare('DELETE FROM packs_blobs WHERE file = ?'),
    blobUsed: db.prepare('SELECT 1 FROM packs_prefabs WHERE instr(files, ?) > 0 LIMIT 1'),
    items: db.prepare('SELECT * FROM packs_prefabs WHERE owner = ? ORDER BY updated_at DESC'),
    count: db.prepare('SELECT COUNT(*) AS n FROM packs_prefabs WHERE owner = ?'),
    filesOf: db.prepare('SELECT files FROM packs_prefabs WHERE owner = ?'),
    item: db.prepare('SELECT * FROM packs_prefabs WHERE id = ?'),
    insert: db.prepare(`INSERT INTO packs_prefabs (id, owner, name, folder, tags, notes, data, files, source, created_at, updated_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    replace: db.prepare('UPDATE packs_prefabs SET data = ?, files = ?, source = ?, folder = ?, tags = ?, notes = ?, updated_at = ? WHERE id = ?'),
    patch: db.prepare('UPDATE packs_prefabs SET name = ?, folder = ?, tags = ?, notes = ?, updated_at = ? WHERE id = ?'),
    used: db.prepare('UPDATE packs_prefabs SET used_at = ?, uses = uses + 1 WHERE id = ?'),
    remove: db.prepare('DELETE FROM packs_prefabs WHERE id = ?'),
    removeOwner: db.prepare('DELETE FROM packs_prefabs WHERE owner = ? RETURNING files'),
    reown: db.prepare('UPDATE packs_prefabs SET owner = ? WHERE owner = ?'),
    allFiles: db.prepare('SELECT files FROM packs_prefabs'),
    encounters: db.prepare('SELECT data FROM encounters WHERE room_code = ? ORDER BY updated_at DESC'),
  };
  const parse = (s, fb) => {
    try {
      return JSON.parse(s);
    } catch {
      return fb;
    }
  };
  const blobPath = (file) => {
    if (!BLOB_RE.test(file)) throw new Error(`bad blob name ${file}`);
    return path.join(dir, file);
  };
  /** Errors from helper code: user-facing ones become UserError. */
  const userErr = (err, status = 400) => {
    if (err instanceof UserError) return err;
    if (err instanceof PackError || err?.user) return new UserError(err.message, status);
    return err;
  };

  // ------------------------------------------------------------ blobs
  async function storeBuffer(buf, { maxBytes = LIMITS.maxPortraitBytes } = {}) {
    if (!buf?.length || buf.length > maxBytes) throw new UserError('Image too large', 413);
    const kind = sniffImage(buf);
    if (!kind) throw new UserError('Only PNG, JPEG and WebP images can be stored', 415);
    const file = `${sha256(buf)}.${kind.ext}`;
    const abs = blobPath(file);
    if (!fs.existsSync(abs)) {
      const tmp = path.join(dir, `.tmp-${crypto.randomBytes(6).toString('hex')}`); // dot files are never swept
      await fs.promises.writeFile(tmp, buf, { flag: 'wx' });
      await fs.promises.rename(tmp, abs);
    }
    q.addBlob.run(file, buf.length, Date.now());
    return file;
  }
  async function gcBlobs(files) {
    for (const file of new Set(files)) {
      if (!BLOB_RE.test(file) || q.blobUsed.get(file)) continue;
      q.dropBlob.run(file);
      await fs.promises.unlink(blobPath(file)).catch(() => {});
    }
  }
  /** A blob as a fresh /uploads file (hard link, copy as fallback). */
  async function publish(file) {
    if (!BLOB_RE.test(file) || !fs.existsSync(blobPath(file))) return null;
    const name = `${crypto.randomBytes(12).toString('base64url')}.${file.split('.').pop()}`;
    const tmp = path.join(uploads.dir, `.pk-${crypto.randomBytes(6).toString('hex')}`);
    try {
      await fs.promises.link(blobPath(file), tmp);
    } catch {
      await fs.promises.copyFile(blobPath(file), tmp);
    }
    const now = new Date();
    await fs.promises.utimes(tmp, now, now);
    await fs.promises.rename(tmp, path.join(uploads.dir, name));
    return `/uploads/${name}`;
  }
  const readUpload = async (url) => {
    const name = uploadName(url);
    return name ? fs.promises.readFile(path.join(uploads.dir, name)).catch(() => null) : null;
  };

  // ------------------------------------------------------------ owners
  function identify(req) {
    const acct = services.accounts?.fromRequest?.(req);
    if (acct) return { kind: 'account', owner: `a:${acct.id}`, label: acct.displayName || acct.username, quota: quotaAccount };
    const dev = req.get('x-library-device');
    if (typeof dev === 'string' && DEVICE_RE.test(dev)) return { kind: 'device', owner: `d:${sha256(dev)}`, label: 'This device', quota: quotaDevice };
    return null;
  }
  const needOwner = ({ write = false, optional = false } = {}) => (req, res, next) => {
    const id = identify(req);
    if (!id) return optional ? next() : next(new UserError('Sign in (or use this browser\'s library) to keep prefabs', 401));
    req.lib = id;
    if (id.kind === 'account' && write) return services.accounts.requireSession(req, res, next);
    next();
  };
  function usageOf(owner) {
    const files = new Set();
    for (const r of q.filesOf.all(owner)) for (const f of parse(r.files, [])) files.add(f);
    let bytes = 0;
    for (const f of files) bytes += q.blob.get(f)?.bytes ?? 0;
    return { bytes, files };
  }
  const usageFor = (lib) => ({ bytes: usageOf(lib.owner).bytes, quota: lib.quota, items: q.count.get(lib.owner).n, maxItems: LIMITS.maxPrefabs });
  function checkQuota(lib, stored) {
    const { bytes, files } = usageOf(lib.owner);
    let added = 0;
    for (const f of new Set(stored)) if (!files.has(f)) added += q.blob.get(f)?.bytes ?? 0;
    if (bytes + added > lib.quota) throw new UserError('Not enough prefab library space for this', 413);
  }

  // ------------------------------------------------------------ library items
  /** A light outline for thumbnails and the stamp ghost (no sheets, no texts beyond labels). */
  function sketchOf(p) {
    const thin = (pts) => {
      if (pts.length <= 40) return pts;
      const step = Math.ceil(pts.length / 2 / 20);
      const out = [];
      for (let i = 0; i < pts.length / 2; i += step) out.push(pts[i * 2], pts[i * 2 + 1]);
      out.push(pts[pts.length - 2], pts[pts.length - 1]);
      return out;
    };
    return {
      cell: p.cell,
      bounds: prefabBounds(p),
      tokens: p.tokens.map((t) => ({ x: t.x, y: t.y, size: t.size, color: t.color, name: t.name, layer: t.layer })),
      walls: p.walls.slice(0, 600).map((w) => ({ x1: w.x1, y1: w.y1, x2: w.x2, y2: w.y2, t: w.t })),
      drawings: p.drawings.slice(0, 150).map((d) => ({ kind: d.kind, color: d.color, width: d.width, fill: d.fill, pts: thin(d.pts), text: d.kind === 'text' ? d.text.slice(0, 40) : undefined, size: d.size })),
      templates: p.templates.map((t) => ({ shape: t.shape, x: t.x, y: t.y, angle: t.angle, size: t.size, color: t.color })),
      pins: p.pins.map((x) => ({ x: x.x, y: x.y, title: x.entry.title })),
    };
  }
  function itemMeta(row) {
    const data = parse(row.data, null) ?? { tokens: [], walls: [], drawings: [], templates: [], pins: [], sheets: [] };
    let bytes = 0;
    for (const f of parse(row.files, [])) bytes += q.blob.get(f)?.bytes ?? 0;
    return {
      id: row.id, name: row.name, folder: row.folder, tags: parse(row.tags, []), notes: row.notes,
      counts: prefabCounts(data), sketch: sketchOf(data), source: parse(row.source, null), bytes,
      createdAt: row.created_at, updatedAt: row.updated_at, usedAt: row.used_at, uses: row.uses,
    };
  }
  function findPrefab(id, lib) {
    const row = typeof id === 'string' && ITEM_RE.test(id) ? q.item.get(id) : null;
    if (!row || !lib || row.owner !== lib.owner) throw new UserError('Prefab not found', 404);
    return row;
  }
  const cleanTags = (v) => {
    const list = Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : [];
    const out = [];
    for (const t of list) {
      if (typeof t !== 'string') continue;
      const tag = t.trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 24);
      if (tag && !out.includes(tag)) out.push(tag);
      if (out.length >= 12) break;
    }
    return out;
  };
  const cleanItemMeta = (b, prev = {}) => ({
    name: 'name' in b ? validate.cleanString(b.name, { max: 60, field: 'name' }) : prev.name,
    folder: 'folder' in b ? validate.cleanString(b.folder ?? '', { max: 40, field: 'folder', allowEmpty: true }) : (prev.folder ?? ''),
    tags: 'tags' in b ? cleanTags(b.tags) : (prev.tags ?? []),
    notes: 'notes' in b ? validate.cleanString(b.notes ?? '', { max: 2000, field: 'notes', allowEmpty: true, multiline: true }) : (prev.notes ?? ''),
  });

  /**
   * Store a prefab whose token images are pack refs / room URLs, resolved by `bytesOf(ref)`.
   * `replaceId` overwrites that item's content instead of adding one.
   */
  async function savePrefab(lib, { meta, prefab, bytesOf, source = null, replaceId = null }) {
    if (!replaceId && q.count.get(lib.owner).n >= LIMITS.maxPrefabs) throw new UserError(`Your prefab library is full (max ${LIMITS.maxPrefabs})`, 413);
    const stored = [];
    try {
      const files = new Map();
      for (const t of prefab.tokens) {
        if (!t.image || files.has(t.image)) continue;
        const buf = await bytesOf(t.image);
        files.set(t.image, buf ? await storeBuffer(buf).catch(() => null) : null);
      }
      const data = { ...prefab, tokens: prefab.tokens.map((t) => ({ ...t, image: t.image ? files.get(t.image) ?? null : null })) };
      for (const f of files.values()) if (f) stored.push(f);
      checkQuota(lib, stored);
      const now = Date.now();
      const filesJson = JSON.stringify([...new Set(stored)]);
      if (replaceId) {
        const old = q.item.get(replaceId);
        q.replace.run(JSON.stringify(data), filesJson, source && JSON.stringify(source), meta.folder, JSON.stringify(meta.tags), meta.notes, now, replaceId);
        await gcBlobs(parse(old?.files, []));
        return itemMeta(q.item.get(replaceId));
      }
      const id = `p_${crypto.randomBytes(9).toString('base64url')}`;
      q.insert.run(id, lib.owner, meta.name, meta.folder, JSON.stringify(meta.tags), meta.notes, JSON.stringify(data), filesJson, source && JSON.stringify(source), now, now);
      return itemMeta(q.item.get(id));
    } catch (err) {
      await gcBlobs(stored);
      throw err;
    }
  }

  const libLimit = httpRateLimit({ name: 'packs-library', key: (req) => req.lib?.owner ?? null, windowMs: 60_000, max: 30, exemptLoopback: false, message: 'Too many library changes, try again in a minute' });
  const roomLimit = httpRateLimit({ name: 'packs-room', key: 'player', windowMs: 60_000, max: 30, message: 'Too many prefab actions, try again in a minute' });
  const starterLimit = httpRateLimit({ name: 'packs-starter', key: 'ip', windowMs: 60_000, max: 10, message: 'Too many downloads, try again in a minute' });
  const packLimit = httpRateLimit({ name: 'packs-io', key: 'player', windowMs: 60_000, max: 20, message: 'Too many pack imports or exports, try again in a minute' });

  app.get('/api/packs/prefabs', needOwner({ optional: true }), (req, res) => {
    const lib = req.lib ?? null;
    let deviceItems = 0;
    const dev = req.get('x-library-device');
    if (lib?.kind === 'account' && typeof dev === 'string' && DEVICE_RE.test(dev)) deviceItems = q.count.get(`d:${sha256(dev)}`).n;
    res.json({ ok: true, owner: lib && { kind: lib.kind, label: lib.label }, items: lib ? q.items.all(lib.owner).map(itemMeta) : [], usage: lib ? usageFor(lib) : null, deviceItems });
  });

  app.patch('/api/packs/prefabs/:id', needOwner({ write: true }), libLimit, (req, res) => {
    const row = findPrefab(req.params.id, req.lib);
    const m = cleanItemMeta(validate.asObject(req.body), { name: row.name, folder: row.folder, tags: parse(row.tags, []), notes: row.notes });
    q.patch.run(m.name, m.folder, JSON.stringify(m.tags), m.notes, Date.now(), row.id);
    res.json({ ok: true, item: itemMeta(q.item.get(row.id)) });
  });

  app.delete('/api/packs/prefabs/:id', needOwner({ write: true }), libLimit, async (req, res) => {
    const row = findPrefab(req.params.id, req.lib);
    q.remove.run(row.id);
    await gcBlobs(parse(row.files, []));
    res.json({ ok: true, usage: usageFor(req.lib) });
  });

  app.post('/api/packs/claim-device', needOwner({ write: true }), libLimit, (req, res) => {
    if (req.lib.kind !== 'account') throw new UserError('Sign in first', 401);
    const dev = req.get('x-library-device');
    if (typeof dev !== 'string' || !DEVICE_RE.test(dev)) throw new UserError('This device has no prefabs', 400);
    const from = `d:${sha256(dev)}`;
    const moving = q.count.get(from).n;
    if (moving && q.count.get(req.lib.owner).n + moving > LIMITS.maxPrefabs) throw new UserError(`Your library would hold more than ${LIMITS.maxPrefabs} prefabs`, 413);
    if (moving) q.reown.run(req.lib.owner, from);
    res.json({ ok: true, moved: moving, usage: usageFor(req.lib) });
  });

  // ------------------------------------------------------------ capture & stamp
  const COORD = 100000;
  function cleanRect(raw) {
    const r = validate.asObject(raw);
    const x = validate.clampNumber(r.x, -COORD, COORD, { field: 'x' });
    const y = validate.clampNumber(r.y, -COORD, COORD, { field: 'y' });
    const w = validate.clampNumber(r.w, 1, 2 * COORD, { field: 'width' });
    const h = validate.clampNumber(r.h, 1, 2 * COORD, { field: 'height' });
    return { x, y, w, h };
  }
  const cleanInclude = (raw) => {
    const o = raw && typeof raw === 'object' ? raw : {};
    return Object.fromEntries(['tokens', 'walls', 'drawings', 'templates', 'pins'].map((k) => [k, o[k] === undefined ? true : validate.bool(o[k])]));
  };
  const gmOf = (req) => req.room.players.get(req.player.id) ?? req.player;
  /** Capture + clean (images stay room URLs). */
  function captureClean(req, b) {
    let got;
    try {
      got = capture({ rooms, services }, req.room.code, gmOf(req), cleanRect(b.rect), cleanInclude(b.include));
    } catch (err) {
      throw userErr(err);
    }
    const warnings = [];
    const prefab = cleanPrefab(got.prefab, { validate, warn: (m) => warnings.push(m), image: (u) => (uploadName(u) ? u : null) });
    return { prefab, anchor: got.anchor, warnings };
  }

  app.post('/api/rooms/:code/packs/prefabs/preview', rooms.httpAuth({ gm: true }), roomLimit, (req, res) => {
    const { prefab, anchor, warnings } = captureClean(req, validate.asObject(req.body));
    res.json({ ok: true, counts: prefabCounts(prefab), anchor, sketch: sketchOf(prefab), warnings });
  });

  app.post('/api/rooms/:code/packs/prefabs', rooms.httpAuth({ gm: true }), needOwner({ write: true }), roomLimit, async (req, res) => {
    const b = validate.asObject(req.body);
    const meta = cleanItemMeta({ folder: '', tags: [], notes: '', ...b });
    const { prefab, warnings } = captureClean(req, b);
    if (isEmptyPrefab(prefab)) throw new UserError('Nothing in the selection to save', 400);
    const item = await savePrefab(req.lib, { meta, prefab, bytesOf: readUpload });
    res.status(201).json({ ok: true, item, usage: usageFor(req.lib), warnings });
  });

  app.post('/api/rooms/:code/packs/prefabs/:id/stamp', rooms.httpAuth({ gm: true }), needOwner(), roomLimit, async (req, res) => {
    const row = findPrefab(req.params.id, req.lib);
    const b = validate.asObject(req.body);
    const code = req.room.code;
    const gm = gmOf(req);
    const mapId = services.maps?.viewOf?.(code, gm);
    if (!mapId) throw new UserError('Open a scene first');
    const prefab = cleanPrefab(parse(row.data, null), { validate, image: (f) => (BLOB_RE.test(f) ? f : null) });
    const place = placement(prefab, {
      x: validate.clampNumber(b.x, -COORD, COORD, { field: 'x' }),
      y: validate.clampNumber(b.y, -COORD, COORD, { field: 'y' }),
      rot: validate.clampInt(b.rot ?? 0, -5, 5, { field: 'rotation' }), // quarter turns, or 60° steps on hex scenes (F-035)
      grid: services.maps.gridOf(code, mapId),
      snap: b.snap === undefined ? true : validate.bool(b.snap),
    });
    let result;
    try {
      result = await stamp({ rooms, services, log }, code, gm, prefab, place, { imageUrl: publish });
    } catch (err) {
      throw userErr(err);
    }
    q.used.run(Date.now(), row.id);
    res.status(201).json({ ok: true, ...result, place });
  });

  // ------------------------------------------------------------ pack sources
  const srdAttribution = () => services.compendium?.attribution ?? 'This work includes material from the System Reference Document 5.1 by Wizards of the Coast LLC, licensed under CC-BY-4.0.';
  const roomEncounters = (code) => {
    try {
      return q.encounters.all(code).map((r) => parse(r.data, null)).filter(Boolean);
    } catch {
      return []; // encounter module not installed
    }
  };
  const favorites = (code) => rooms.getState(code, 'generators', null)?.favorites ?? [];
  const journalFor = (code, gm) => (services.journal?.list(code, gm) ?? []).filter((e) => services.journal.canView(code, e.id, gm));

  app.get('/api/rooms/:code/packs/sources', rooms.httpAuth({ gm: true }), (req, res) => {
    const code = req.room.code;
    const gm = gmOf(req);
    const lib = identify(req);
    const mlLib = services.maplibrary?.identify?.(req) ?? null;
    res.json({
      ok: true,
      owner: lib && { kind: lib.kind, label: lib.label },
      kinds: {
        monsters: (services.compendium?.homebrew(code) ?? []).map((m) => ({ id: m.id, name: m.name, info: `CR ${m.cr} ${m.type}` })),
        encounters: roomEncounters(code).map((e) => ({ id: e.id, name: e.name, info: e.groups.map((g) => `${g.count}× ${g.monsterId}`).join(', '), srd: e.groups.some((g) => !g.monsterId.startsWith('hb_')) })),
        journal: journalFor(code, gm).map((e) => ({ id: e.id, name: e.title, info: e.folder || '' })),
        handouts: (services.handouts?.list(code, gm) ?? []).map((h) => ({ id: h.id, name: h.title, info: h.image ? 'with picture' : 'text' })),
        generators: favorites(code).map((f) => ({ id: f.id, name: f.name, info: f.recipe.type })),
        maps: [...(services.maplibrary?.items(mlLib) ?? []), ...(services.maplibrary?.starters() ?? [])].map((m) => ({ id: m.id, name: m.name, info: m.starter ? 'starter map' : m.folder || '' })),
        prefabs: lib ? q.items.all(lib.owner).map((r) => ({ id: r.id, name: r.name, info: r.folder || '' })) : [],
      },
      licenses: LICENSES,
    });
  });

  // ------------------------------------------------------------ export
  async function collectExport(req, select) {
    const code = req.room.code;
    const gm = gmOf(req);
    const lib = identify(req);
    const mlLib = services.maplibrary?.identify?.(req) ?? null;
    const files = fileCollector();
    const items = {};
    const ids = (kind) => {
      const v = select?.[kind];
      if (v === undefined) return [];
      if (!Array.isArray(v) || v.length > PACK_LIMITS.items[kind]) throw new UserError(`Too many ${KIND_INFO[kind].label.toLowerCase()} (max ${PACK_LIMITS.items[kind]})`);
      return [...new Set(v.map((x) => validate.cleanId(x, 'id')))];
    };
    let srd = false;
    // Encounters first: their homebrew monsters come along automatically.
    const monsterIds = new Set(ids('monsters'));
    const encounters = roomEncounters(code);
    items.encounters = ids('encounters').map((id) => {
      const e = encounters.find((x) => x.id === id);
      if (!e) throw new UserError('Encounter not found', 404);
      for (const g of e.groups) if (g.monsterId.startsWith('hb_')) monsterIds.add(g.monsterId);
      else srd = true;
      return { key: e.id, name: e.name, notes: e.notes ?? '', environment: e.environment ?? '', groups: e.groups.map((g) => ({ monster: g.monsterId.startsWith('hb_') ? `pack:${g.monsterId}` : g.monsterId, count: g.count })) };
    });
    items.monsters = [...monsterIds].map((id) => {
      const m = services.compendium?.get(code, id);
      if (!m || !m.homebrew) throw new UserError('Homebrew monster not found', 404);
      const { id: _id, homebrew, source, ...monster } = m;
      return { key: id, name: m.name, monster };
    });
    items.journal = ids('journal').map((id) => {
      if (!services.journal?.canView(code, id, gm)) throw new UserError('Journal entry not found', 404);
      const e = services.journal.get(code, id);
      return { key: id, name: e.title, body: e.body, folder: e.folder ?? '', tags: e.tags ?? [] };
    });
    items.handouts = [];
    for (const id of ids('handouts')) {
      const h = services.handouts?.get(code, id);
      if (!h) throw new UserError('Handout not found', 404);
      let image = null;
      const p = h.image?.file && services.handouts.imagePath?.(h.image.file);
      if (p) image = files.refFor(await fs.promises.readFile(p).catch(() => null));
      items.handouts.push({ key: id, name: h.title, body: h.body, style: h.style, image, w: h.image?.w ?? null, h: h.image?.h ?? null });
    }
    const favs = favorites(code);
    items.generators = ids('generators').map((id) => {
      const f = favs.find((x) => x.id === id);
      if (!f) throw new UserError('Favourite not found', 404);
      return { key: id, name: f.name, recipe: f.recipe };
    });
    items.maps = [];
    for (const id of ids('maps')) {
      if (!services.maplibrary?.exportItem) throw new UserError('The map library is not available', 503);
      const m = await services.maplibrary.exportItem(mlLib, id);
      const portraitRefs = new Map(Object.entries(m.portraits).map(([f, buf]) => [f, files.refFor(buf)]));
      items.maps.push({
        key: id.replace(/[^A-Za-z0-9_-]/g, ''), name: m.name, folder: m.folder, tags: m.tags, notes: m.notes, w: m.w, h: m.h,
        image: files.refFor(m.image), thumb: m.thumb ? files.refFor(m.thumb) : null,
        data: { grid: m.data.grid, walls: m.data.walls ?? [], lighting: m.data.lighting ?? null, tokens: (m.data.tokens ?? []).map((t) => ({ ...t, image: t.image ? portraitRefs.get(t.image) ?? null : null })) },
      });
    }
    items.prefabs = [];
    for (const id of ids('prefabs')) {
      const row = findPrefab(id, lib);
      const prefab = parse(row.data, null);
      for (const t of prefab.tokens) {
        if (t.monster) srd = true;
        t.image = t.image && BLOB_RE.test(t.image) ? files.refFor(await fs.promises.readFile(blobPath(t.image)).catch(() => null)) : null;
      }
      items.prefabs.push({ key: row.id, name: row.name, folder: row.folder, tags: parse(row.tags, []), notes: row.notes, prefab });
    }
    return { items, files: files.files, srd };
  }

  app.post('/api/rooms/:code/packs/export', rooms.httpAuth({ gm: true }), packLimit, async (req, res) => {
    const b = validate.asObject(req.body);
    const { items, files, srd } = await collectExport(req, validate.asObject(b.select ?? {}));
    let meta;
    try {
      const m = validate.asObject(b.meta ?? {});
      meta = cleanMeta(validate, { ...m, srd: m.srd === true || srd }, { srdAttribution: srdAttribution() });
      const buffer = buildPack({ meta, items, files });
      if (buffer.length > PACK_LIMITS.archiveBytes) throw new PackError('The pack would be too large; leave some maps out');
      res.set({
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="${packFileName(meta.title, meta.version)}"`,
        'Cache-Control': 'private, no-store',
      });
      res.send(buffer);
    } catch (err) {
      throw userErr(err);
    }
  });

  // ------------------------------------------------------------ starter pack
  let starterBuffer = null;
  async function starterPack() {
    if (starterBuffer) return starterBuffer;
    const files = fileCollector();
    const items = starterItems();
    try {
      const m = await services.maplibrary?.exportItem?.(null, STARTER_META.map);
      if (m) {
        items.maps = [{
          key: 'kings-road', name: m.name, folder: 'Roadside Encounters', tags: [...m.tags, 'starter'], notes: m.notes, w: m.w, h: m.h,
          image: files.refFor(m.image), thumb: m.thumb ? files.refFor(m.thumb) : null, data: { grid: m.data.grid, walls: m.data.walls ?? [], lighting: m.data.lighting ?? null, tokens: [] },
        }];
      }
    } catch (err) {
      log.warn?.(`[packs] starter map unavailable: ${err.message}`);
      return buildPack({ meta: { ...STARTER_META, srdAttribution: srdAttribution() }, items, files: files.files }); // not cached: retry the map later
    }
    starterBuffer = buildPack({ meta: { ...STARTER_META, srdAttribution: srdAttribution() }, items, files: files.files });
    return starterBuffer;
  }
  const starterList = () => [{ id: STARTER_META.id, title: STARTER_META.title, version: STARTER_META.version, author: STARTER_META.author, license: STARTER_META.license, description: STARTER_META.description, srd: true }];

  app.get('/api/packs/starters', (req, res) => res.json({ ok: true, starters: starterList() }));
  app.get('/api/packs/starters/:id/download', starterLimit, async (req, res) => {
    if (req.params.id !== STARTER_META.id) throw new UserError('Not found', 404);
    const buf = await starterPack();
    res.set({ 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="${packFileName(STARTER_META.title, STARTER_META.version)}"`, 'Cache-Control': 'public, max-age=3600' });
    res.send(buf);
  });

  // ------------------------------------------------------------ import
  async function packFrom(req) {
    let buf = req.file?.buffer ?? null;
    if (!buf?.length) {
      if (req.body?.starter === STARTER_META.id) buf = await starterPack();
      else throw new UserError('Choose a pack file (.rhpack) to import');
    }
    try {
      return readPack(buf, { validate, UserError, srdAttribution: srdAttribution() });
    } catch (err) {
      throw userErr(err);
    }
  }

  /** Existing names per kind (lower case -> id), where the item would go. */
  function existing(req, kind) {
    const code = req.room.code;
    const gm = gmOf(req);
    const pairs = {
      monsters: () => (services.compendium?.homebrew(code) ?? []).map((m) => [m.name, m.id]),
      encounters: () => roomEncounters(code).map((e) => [e.name, e.id]),
      journal: () => journalFor(code, gm).map((e) => [e.title, e.id]),
      handouts: () => (services.handouts?.list(code, gm) ?? []).map((h) => [h.title, h.id]),
      generators: () => favorites(code).map((f) => [f.name, f.id]),
      maps: () => (services.maplibrary?.items(services.maplibrary.identify(req)) ?? []).map((m) => [m.name, m.id]),
      prefabs: () => {
        const lib = identify(req);
        return lib ? q.items.all(lib.owner).map((r) => [r.name, r.id]) : [];
      },
    }[kind]();
    return new Map(pairs.map(([n, id]) => [String(n).toLowerCase(), id]));
  }
  const ROOM_HANDLER = { monsters: 'compendium:homebrew:save', encounters: 'encounter:save', journal: 'journal:create', handouts: 'handouts:create', generators: 'gen:fav:add' };
  const kindAvailable = (req, kind) => {
    if (kind === 'maps') return !!services.maplibrary?.identify?.(req);
    if (kind === 'prefabs') return !!identify(req);
    return rooms.hasHandler(ROOM_HANDLER[kind]);
  };

  const importUpload = uploads.single({ field: 'file', maxBytes: PACK_LIMITS.archiveBytes });

  app.post('/api/rooms/:code/packs/inspect', rooms.httpAuth({ gm: true }), needOwner({ optional: true }), packLimit, importUpload, async (req, res) => {
    const pack = await packFrom(req);
    const kinds = {};
    for (const kind of KINDS) {
      const list = pack.items[kind];
      if (!list?.length) continue;
      const names = existing(req, kind);
      kinds[kind] = {
        dest: KIND_INFO[kind].dest,
        available: kindAvailable(req, kind),
        items: list.map((it) => ({ key: it.key, name: it.name, info: it.info ?? '', conflict: names.has(it.name.toLowerCase()) })),
      };
    }
    const lic = LICENSES.find((l) => l.id === pack.meta.license);
    res.json({ ok: true, manifest: { ...pack.meta, licenseLabel: lic?.label ?? pack.meta.license, licenseUrl: lic?.url ?? null }, kinds, warnings: pack.warnings });
  });

  app.post('/api/rooms/:code/packs/import', rooms.httpAuth({ gm: true }), needOwner({ write: true, optional: true }), packLimit, importUpload, async (req, res) => {
    const pack = await packFrom(req);
    const plan = typeof req.body?.plan === 'string' ? (parse(req.body.plan, null) ?? {}) : (req.body?.plan ?? {});
    const select = plan && typeof plan.select === 'object' && plan.select ? plan.select : null; // null = everything
    const resolveOf = (kind, key) => {
      const r = plan?.resolve?.[kind]?.[key] ?? plan?.defaultResolve;
      return RESOLUTIONS.includes(r) ? r : 'rename';
    };
    const code = req.room.code;
    const gm = gmOf(req);
    const invoke = (event, data) => rooms.invoke(event, code, gm, data);
    const source = { title: pack.meta.title, version: pack.meta.version, author: pack.meta.author, license: pack.meta.license, attribution: pack.meta.attribution, srd: pack.meta.srd };
    const report = {};
    const warn = pack.warn;
    const monsterMap = new Map(); // pack key -> room monster id

    for (const kind of KINDS) {
      const list = pack.items[kind] ?? [];
      const chosen = select ? new Set(Array.isArray(select[kind]) ? select[kind].filter((k) => typeof k === 'string') : []) : null;
      const r = (report[kind] = { added: 0, replaced: 0, renamed: 0, skipped: 0, failed: 0 });
      if (!list.length) continue;
      const names = existing(req, kind);
      const taken = new Set(names.keys());
      for (const it of list) {
        const existingId = names.get(it.name.toLowerCase()) ?? null;
        if (chosen && !chosen.has(it.key)) {
          if (kind === 'monsters' && existingId) monsterMap.set(it.key, existingId);
          continue;
        }
        if (!kindAvailable(req, kind)) {
          r.failed++;
          warn(`${it.name}: ${KIND_INFO[kind].dest === 'library' ? 'sign in or allow a browser library to import into your library' : 'not available on this server'}`);
          continue;
        }
        let how = existingId ? resolveOf(kind, it.key) : 'add';
        if (how === 'skip') {
          r.skipped++;
          if (kind === 'monsters') monsterMap.set(it.key, existingId); // encounters use the one already here
          continue;
        }
        let name = it.name;
        if (how === 'rename') name = uniqueName(it.name, taken, kind === 'journal' ? 120 : 60);
        taken.add(name.toLowerCase());
        const replaceId = how === 'replace' ? existingId : null;
        try {
          await IMPORT[kind]({ it, name, replaceId, pack, invoke, req, code, gm, monsterMap, source, warn });
          r[how === 'replace' ? 'replaced' : how === 'rename' ? 'renamed' : 'added']++;
        } catch (err) {
          r.failed++;
          warn(`${KIND_INFO[kind].one} "${it.name}": ${err instanceof UserError || err instanceof PackError ? err.message : 'could not be imported'}`);
          if (!(err instanceof UserError || err instanceof PackError)) log.warn?.('[packs] import item failed', err);
        }
      }
    }
    log.info?.(`[packs] imported "${pack.meta.title}" into ${code}`);
    res.json({ ok: true, report, warnings: pack.warnings, manifest: pack.meta });
  });

  const IMPORT = {
    async monsters({ it, name, replaceId, invoke, monsterMap }) {
      const res = await invoke('compendium:homebrew:save', { monster: { ...it.monster, name, ...(replaceId ? { id: replaceId } : {}) } });
      monsterMap.set(it.key, res.monster.id);
    },
    async encounters({ it, name, replaceId, invoke, monsterMap, warn }) {
      const groups = [];
      for (const g of it.groups) {
        if (g.monster.startsWith('pack:')) {
          const id = monsterMap.get(g.monster.slice(5));
          if (id) groups.push({ monsterId: id, count: g.count });
          else warn(`encounter "${name}": its monster "${g.monster.slice(5)}" was not imported and was left out`);
        } else if (services.compendium?.get(null, g.monster)) groups.push({ monsterId: g.monster, count: g.count });
        else warn(`encounter "${name}": unknown SRD monster "${g.monster}" was left out`);
      }
      if (!groups.length) throw new UserError('none of its monsters are available');
      await invoke('encounter:save', { encounter: { name, notes: it.notes, environment: it.environment || undefined, groups, ...(replaceId ? { id: replaceId } : {}) } });
    },
    async journal({ it, name, replaceId, invoke }) {
      const fields = { title: name, body: it.body, folder: it.folder, tags: it.tags };
      if (replaceId) await invoke('journal:update', { id: replaceId, fields, base: {}, force: true });
      else await invoke('journal:create', { ...fields, vis: 'private' }); // a GM secret until the GM shares it
    },
    async handouts({ it, name, replaceId, invoke, pack, code, warn }) {
      const res = replaceId
        ? await invoke('handouts:update', { id: replaceId, title: name, body: it.body, style: it.style })
        : await invoke('handouts:create', { title: name, body: it.body, style: it.style });
      if (it.image) {
        const buf = pack.file(it.image, PACK_LIMITS.handoutBytes);
        if (buf) await services.handouts.setImage(code, res.handout.id, buf, { w: it.w, h: it.h });
        else warn(`handout "${name}": its picture was skipped`);
      }
    },
    async generators({ it, name, replaceId, invoke }) {
      if (replaceId) await invoke('gen:fav:remove', { id: replaceId });
      await invoke('gen:fav:add', { recipe: it.recipe, name });
    },
    async maps({ it, name, replaceId, pack, req }) {
      const mlLib = services.maplibrary.identify(req);
      const image = pack.file(it.image, PACK_LIMITS.mapBytes);
      if (!image) throw new PackError('its image is missing or damaged');
      const portraits = new Map();
      for (const t of it.data.tokens) {
        if (t.image && !portraits.has(t.image)) {
          const buf = pack.file(t.image, PACK_LIMITS.portraitBytes);
          if (buf) portraits.set(t.image, buf);
        }
      }
      await services.maplibrary.importItem(mlLib, {
        name, folder: it.folder, tags: it.tags, notes: it.notes, w: it.w, h: it.h, data: it.data, image,
        thumb: it.thumb ? pack.file(it.thumb, PACK_LIMITS.thumbBytes) : null, portraits,
      });
      if (replaceId) await services.maplibrary.removeItem(mlLib, replaceId);
    },
    async prefabs({ it, name, replaceId, pack, req, source }) {
      const lib = identify(req);
      const meta = { name, folder: it.folder, tags: it.tags, notes: it.notes };
      await savePrefab(lib, { meta, prefab: it.prefab, bytesOf: (ref) => pack.file(ref, PACK_LIMITS.portraitBytes), source, replaceId });
    },
  };

  // ------------------------------------------------------------ lifecycle
  services.housekeeping?.registerRefs(
    'packs',
    () => {
      const refs = new Set();
      for (const r of q.allFiles.all()) for (const f of parse(r.files, [])) refs.add(f);
      return refs;
    },
    { dir }
  );
  async function dropOwner(owner) {
    await gcBlobs(q.removeOwner.all(owner).flatMap((r) => parse(r.files, [])));
  }
  events.on('account:deleted', ({ accountId }) => {
    if (accountId) dropOwner(`a:${accountId}`).catch((err) => log.warn?.('[packs] could not drop a deleted account\'s prefabs', err));
  });

  services.packs = { identify, dir, starterPack };
}
