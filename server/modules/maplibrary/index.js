// Map library (F-020): a personal, cross-room library of battle maps.
//
// Who owns a library:
//   - a signed-in account (F-013 cookie session; writes need X-CSRF-Token), or
//   - a guest device: a random token the client keeps in localStorage and sends
//     as X-Library-Device (only its SHA-256 is stored). Smaller quota; the UI
//     asks guests to sign in, and "Move to my account" adopts a device library.
//
// Storage: content-addressed blobs `<dataDir>/maplibrary/<sha256>.<ext>`
// (table maplibrary_blobs), shared by every item and owner that has the same
// bytes, so saving a map twice costs nothing. Items (table maplibrary_items)
// hold the metadata, the grid, walls + vision settings, an optional fog preset
// and optional tokens. `files` lists every blob an item uses (map, thumbnail,
// token portraits); quota = distinct blob bytes per owner. Blobs nobody uses
// are deleted with the last item; housekeeping sees all of them through
// registerRefs('maplibrary', ..., { dir }), so its sweep never removes one.
//
// Authorization: library files are served only through GET
// /api/maplibrary/items/:id/(image|thumb), which re-checks the owner on every
// request (uniform 404). "Use in this room" hard-links the blob into /uploads
// under a new random name (copy if linking fails), so only maps actually used
// in a room become public room files. Within a room the same map image is
// reused (maps carry `libHash`), so using one map three times stores one file.
//
// Starter maps: five procedurally generated originals (starters.js), rendered
// lazily in a worker on first use, stored as blobs, not counted in any quota.
//
// HTTP:
//   GET    /api/maplibrary                       -> { owner, items, starters, usage, deviceItems }
//   GET    /api/maplibrary/items/:id/image|thumb (owner; starters: anyone)
//   PATCH  /api/maplibrary/items/:id             { name?, folder?, tags?, notes? }
//   DELETE /api/maplibrary/items/:id
//   POST   /api/maplibrary/claim-device          (signed in + X-Library-Device) move the device library to the account
//   POST   /api/rooms/:code/maplibrary/save      (GM) multipart: mapId, name?, folder?, tags?, notes?,
//                                                walls? (default true), fog? (false), tokens? (false), thumb file?
//   POST   /api/rooms/:code/maplibrary/use       (GM) { id, name?, walls?, tokens?, fog?: 'preset'|'fogged'|'clear' }
//                                                -> new scene prepped privately for that GM
// Env: MAPLIBRARY_QUOTA_MB (250), MAPLIBRARY_DEVICE_QUOTA_MB (50), MAPLIBRARY_STARTER_SCALE (1; tests use less).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { sniffImage, uploadName } from '../../core/uploads.js';
import { MAX_MAPS, DEFAULT_GRID } from '../maps/index.js';
import { STARTERS, STARTER_VERSION } from './starters.js';
import { libraryScenePlan } from '../../../public/js/modules/visibility-logic.js';

export const order = 170; // after maps, tokens, fog, scenes, lighting (150), accounts (5)

const MB = 1024 * 1024;
const envNum = (name, fallback) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};
export const LIMITS = Object.freeze({
  maxItems: 200,
  maxImageBytes: 20 * MB, // same as a scene upload
  maxThumbBytes: 512 * 1024,
  maxTokenImageBytes: 5 * MB,
  maxTokens: 200,
  maxWalls: 2000,
  maxFogOps: 800,
  maxTags: 12,
});
const BLOB_RE = /^[a-f0-9]{64}\.(png|jpg|webp)$/;
const ITEM_RE = /^l_[A-Za-z0-9_-]{8,16}$/;
const DEVICE_RE = /^[A-Za-z0-9_-]{32,64}$/;
const MIME = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' };
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

export function register({ app, db, rooms, uploads, services, events, validate, UserError, httpRateLimit, config, log }) {
  const quotaAccount = envNum('MAPLIBRARY_QUOTA_MB', 250) * MB;
  const quotaDevice = envNum('MAPLIBRARY_DEVICE_QUOTA_MB', 50) * MB;
  const starterScale = Math.min(1, envNum('MAPLIBRARY_STARTER_SCALE', 1));
  const dir = path.join(config.dataDir, 'maplibrary');
  fs.mkdirSync(dir, { recursive: true });

  db.exec(`
    CREATE TABLE IF NOT EXISTS maplibrary_blobs (
      file       TEXT PRIMARY KEY,
      bytes      INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS maplibrary_items (
      id         TEXT PRIMARY KEY,
      owner      TEXT NOT NULL,
      name       TEXT NOT NULL,
      folder     TEXT NOT NULL DEFAULT '',
      tags       TEXT NOT NULL DEFAULT '[]',
      notes      TEXT NOT NULL DEFAULT '',
      image      TEXT NOT NULL,
      thumb      TEXT,
      files      TEXT NOT NULL,
      data       TEXT NOT NULL DEFAULT '{}',
      w          INTEGER NOT NULL DEFAULT 0,
      h          INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      used_at    INTEGER,
      uses       INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_maplibrary_items_owner ON maplibrary_items(owner);
    CREATE TABLE IF NOT EXISTS maplibrary_starters (
      id      TEXT PRIMARY KEY,
      version INTEGER NOT NULL,
      image   TEXT NOT NULL,
      thumb   TEXT NOT NULL,
      w       INTEGER NOT NULL,
      h       INTEGER NOT NULL
    );
  `);
  const q = {
    blob: db.prepare('SELECT file, bytes FROM maplibrary_blobs WHERE file = ?'),
    addBlob: db.prepare('INSERT OR IGNORE INTO maplibrary_blobs (file, bytes, created_at) VALUES (?, ?, ?)'),
    dropBlob: db.prepare('DELETE FROM maplibrary_blobs WHERE file = ?'),
    blobUsed: db.prepare("SELECT 1 FROM maplibrary_items WHERE instr(files, ?) > 0 LIMIT 1"),
    starterUses: db.prepare('SELECT 1 FROM maplibrary_starters WHERE image = ? OR thumb = ? LIMIT 1'),
    items: db.prepare('SELECT * FROM maplibrary_items WHERE owner = ? ORDER BY updated_at DESC'),
    itemCount: db.prepare('SELECT COUNT(*) AS n FROM maplibrary_items WHERE owner = ?'),
    filesOf: db.prepare('SELECT files FROM maplibrary_items WHERE owner = ?'),
    item: db.prepare('SELECT * FROM maplibrary_items WHERE id = ?'),
    insert: db.prepare(`INSERT INTO maplibrary_items (id, owner, name, folder, tags, notes, image, thumb, files, data, w, h, created_at, updated_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    patch: db.prepare('UPDATE maplibrary_items SET name = ?, folder = ?, tags = ?, notes = ?, updated_at = ? WHERE id = ?'),
    used: db.prepare('UPDATE maplibrary_items SET used_at = ?, uses = uses + 1 WHERE id = ?'),
    remove: db.prepare('DELETE FROM maplibrary_items WHERE id = ?'),
    removeOwner: db.prepare('DELETE FROM maplibrary_items WHERE owner = ? RETURNING files'),
    reown: db.prepare('UPDATE maplibrary_items SET owner = ? WHERE owner = ?'),
    allFiles: db.prepare('SELECT files FROM maplibrary_items'),
    starters: db.prepare('SELECT * FROM maplibrary_starters'),
    putStarter: db.prepare('INSERT OR REPLACE INTO maplibrary_starters (id, version, image, thumb, w, h) VALUES (?, ?, ?, ?, ?, ?)'),
  };

  const blobPath = (file) => {
    if (!BLOB_RE.test(file)) throw new Error(`bad blob name ${file}`);
    return path.join(dir, file);
  };
  const parse = (s, fallback) => {
    try {
      return JSON.parse(s);
    } catch {
      return fallback;
    }
  };

  // ------------------------------------------------------------ blobs
  /** Store bytes content-addressed (validated image). Returns { file, bytes, fresh }. */
  async function storeBuffer(buf, { maxBytes = LIMITS.maxImageBytes } = {}) {
    if (!buf?.length) throw new UserError('Empty image');
    if (buf.length > maxBytes) throw new UserError(`Image too large (max ${Math.round(maxBytes / MB)} MB)`, 413);
    const kind = sniffImage(buf);
    if (!kind) throw new UserError('Only PNG, JPEG and WebP images can go into the library', 415);
    const file = `${sha256(buf)}.${kind.ext}`;
    const abs = blobPath(file);
    let fresh = false;
    if (!fs.existsSync(abs)) {
      // Dot-prefixed temp name: housekeeping never lists dot files, so a half-written blob is never swept.
      const tmp = path.join(dir, `.tmp-${crypto.randomBytes(6).toString('hex')}`);
      await fs.promises.writeFile(tmp, buf, { flag: 'wx' });
      await fs.promises.rename(tmp, abs);
      fresh = true;
    }
    q.addBlob.run(file, buf.length, Date.now());
    return { file, bytes: buf.length, fresh };
  }

  /** Store a room's /uploads file (by URL) in the library. */
  async function storeUpload(url, opts) {
    const name = uploadName(url);
    if (!name) throw new UserError('That scene has no stored image');
    const buf = await fs.promises.readFile(path.join(uploads.dir, name)).catch(() => null);
    if (!buf) throw new UserError('The scene image is missing on the server', 404);
    return storeBuffer(buf, opts);
  }

  /** Delete blobs that no item and no starter uses any more. */
  async function gcBlobs(files) {
    for (const file of new Set(files)) {
      if (!BLOB_RE.test(file) || q.blobUsed.get(file) || q.starterUses.get(file, file)) continue;
      q.dropBlob.run(file);
      await fs.promises.unlink(blobPath(file)).catch(() => {});
    }
  }

  /** Make a blob a room file: a fresh /uploads name hard-linked to the blob (copied if linking fails). */
  async function publish(file) {
    const ext = file.split('.').pop();
    const name = `${crypto.randomBytes(12).toString('base64url')}.${ext}`;
    const tmp = path.join(uploads.dir, `.ml-${crypto.randomBytes(6).toString('hex')}`);
    try {
      await fs.promises.link(blobPath(file), tmp);
    } catch {
      await fs.promises.copyFile(blobPath(file), tmp);
    }
    const now = new Date();
    await fs.promises.utimes(tmp, now, now); // "young" for housekeeping's grace period until the room state names it
    await fs.promises.rename(tmp, path.join(uploads.dir, name));
    return `/uploads/${name}`;
  }

  // ------------------------------------------------------------ owners
  function identify(req) {
    const acct = services.accounts?.fromRequest?.(req);
    if (acct) return { kind: 'account', owner: `a:${acct.id}`, label: acct.displayName || acct.username, quota: quotaAccount };
    const dev = req.get('x-library-device');
    if (typeof dev === 'string' && DEVICE_RE.test(dev)) return { kind: 'device', owner: `d:${sha256(dev)}`, label: 'This device', quota: quotaDevice };
    return null;
  }
  /** Middleware: req.lib = owner. Cookie writes go through accounts.requireSession (CSRF + origin). */
  const needOwner = ({ write = false, optional = false } = {}) => (req, res, next) => {
    const id = identify(req);
    if (!id) return optional ? next() : next(new UserError('Sign in to keep a map library', 401));
    req.lib = id;
    if (id.kind === 'account' && write) return services.accounts.requireSession(req, res, next);
    next();
  };

  function usageOf(owner) {
    const files = new Set();
    for (const row of q.filesOf.all(owner)) for (const f of parse(row.files, [])) files.add(f);
    let bytes = 0;
    for (const f of files) bytes += q.blob.get(f)?.bytes ?? 0;
    return { bytes, files };
  }
  const usageFor = (lib) => ({ bytes: usageOf(lib.owner).bytes, quota: lib.quota, items: q.itemCount.get(lib.owner).n, maxItems: LIMITS.maxItems });

  // ------------------------------------------------------------ starters
  const starterRows = new Map(); // id -> row (ready)
  let rendering = null;
  for (const r of q.starters.all()) {
    if (r.version === STARTER_VERSION && fs.existsSync(path.join(dir, r.image)) && fs.existsSync(path.join(dir, r.thumb))) starterRows.set(r.id, r);
  }
  /** Render missing starters once (worker thread). Resolves when all are stored. */
  function ensureStarters() {
    const missing = STARTERS.filter((s) => !starterRows.has(s.id)).map((s) => s.id);
    if (!missing.length) return Promise.resolve();
    rendering ??= new Promise((resolve, reject) => {
      const worker = new Worker(new URL('./starters-worker.js', import.meta.url), { workerData: { ids: missing, scale: starterScale } });
      worker.unref();
      let chain = Promise.resolve();
      worker.on('message', (m) => {
        chain = chain.then(async () => {
          const image = await storeBuffer(Buffer.from(m.image), { maxBytes: Infinity });
          const thumb = await storeBuffer(Buffer.from(m.thumb), { maxBytes: Infinity });
          q.putStarter.run(m.id, STARTER_VERSION, image.file, thumb.file, m.w, m.h);
          starterRows.set(m.id, q.starters.all().find((r) => r.id === m.id));
        });
        // QA2: a failed store must not be an unhandled rejection (that crashes the server);
        // the 'exit' handler below still sees it through `chain`.
        chain.catch(() => {});
      });
      worker.once('error', reject);
      worker.once('exit', (code) => (code === 0 ? chain.then(resolve, reject) : reject(new Error(`starter worker exited with ${code}`))));
    })
      .catch((err) => log.error?.('[maplibrary] starter maps could not be rendered', err))
      .finally(() => (rendering = null));
    return rendering;
  }

  const starterMeta = (s) => {
    const row = starterRows.get(s.id);
    return {
      id: s.id, starter: true, ready: !!row, name: s.name, folder: 'Starter maps', tags: s.tags, notes: s.notes,
      w: s.w, h: s.h, grid: s.grid, hasThumb: true, bytes: 0,
      has: { walls: s.walls.length, fog: false, tokens: 0, lighting: s.lighting.enabled },
    };
  };

  // ------------------------------------------------------------ items
  function itemMeta(row) {
    const data = parse(row.data, {});
    let bytes = 0;
    for (const f of parse(row.files, [])) bytes += q.blob.get(f)?.bytes ?? 0;
    return {
      id: row.id, name: row.name, folder: row.folder, tags: parse(row.tags, []), notes: row.notes,
      w: row.w, h: row.h, grid: data.grid ?? null, hasThumb: !!row.thumb, bytes,
      has: { walls: data.walls?.length ?? 0, fog: !!data.fog, tokens: data.tokens?.length ?? 0, lighting: !!data.lighting?.enabled },
      createdAt: row.created_at, updatedAt: row.updated_at, usedAt: row.used_at, uses: row.uses,
    };
  }

  /** The item (or starter) `id` as seen by `lib`; uniform 404 for anything else. */
  function findItem(id, lib) {
    if (typeof id === 'string' && id.startsWith('s_')) {
      const s = STARTERS.find((m) => m.id === id);
      if (s) return { starter: s };
    }
    const row = typeof id === 'string' && ITEM_RE.test(id) ? q.item.get(id) : null;
    if (!row || !lib || row.owner !== lib.owner) throw new UserError('Map not found', 404);
    return { row };
  }

  const cleanTags = (v) => {
    const list = Array.isArray(v) ? v : typeof v === 'string' ? (v.trim().startsWith('[') ? parse(v, []) : v.split(',')) : [];
    const out = [];
    for (const t of list) {
      if (typeof t !== 'string') continue;
      const tag = t.trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 24);
      if (tag && !out.includes(tag)) out.push(tag);
      if (out.length >= LIMITS.maxTags) break;
    }
    return out;
  };
  const cleanMeta = (b, prev = {}) => ({
    name: 'name' in b ? validate.cleanString(b.name, { max: 60, field: 'name' }) : prev.name,
    folder: 'folder' in b ? validate.cleanString(b.folder ?? '', { max: 40, field: 'folder', allowEmpty: true }) : (prev.folder ?? ''),
    tags: 'tags' in b ? cleanTags(b.tags) : (prev.tags ?? []),
    notes: 'notes' in b ? validate.cleanString(b.notes ?? '', { max: 2000, field: 'notes', allowEmpty: true, multiline: true }) : (prev.notes ?? ''),
  });
  const flag = (v, fallback) => (v === undefined || v === '' ? fallback : validate.bool(v));

  // ------------------------------------------------------------ routes
  const libLimit = httpRateLimit({ name: 'maplibrary-write', key: (req) => req.lib?.owner ?? null, windowMs: 60_000, max: 30, exemptLoopback: false, message: 'Too many library changes, try again in a minute' });
  const roomLimit = httpRateLimit({ name: 'maplibrary-room', key: 'player', windowMs: 60_000, max: 12, message: 'Too many library actions, try again in a minute' });

  app.get('/api/maplibrary', needOwner({ optional: true }), (req, res) => {
    if (STARTERS.some((s) => !starterRows.has(s.id))) ensureStarters();
    const lib = req.lib ?? null;
    let deviceItems = 0;
    const dev = req.get('x-library-device');
    if (lib?.kind === 'account' && typeof dev === 'string' && DEVICE_RE.test(dev)) deviceItems = q.itemCount.get(`d:${sha256(dev)}`).n;
    res.json({
      ok: true,
      owner: lib && { kind: lib.kind, label: lib.label },
      items: lib ? q.items.all(lib.owner).map(itemMeta) : [],
      starters: STARTERS.map(starterMeta),
      usage: lib ? usageFor(lib) : null,
      deviceItems,
    });
  });

  app.get('/api/maplibrary/items/:id/:kind', needOwner({ optional: true }), async (req, res) => {
    const kind = req.params.kind;
    if (kind !== 'image' && kind !== 'thumb') throw new UserError('Not found', 404);
    const found = findItem(req.params.id, req.lib);
    let file;
    if (found.starter) {
      await ensureStarters();
      const row = starterRows.get(found.starter.id);
      if (!row) throw new UserError('Starter maps are not ready yet, try again shortly', 503);
      file = kind === 'image' ? row.image : row.thumb;
    } else {
      file = kind === 'image' ? found.row.image : found.row.thumb ?? found.row.image;
    }
    const etag = `"${file.slice(0, 32)}"`;
    res.set({
      'Content-Type': MIME[file.split('.').pop()],
      'Cache-Control': 'private, max-age=86400',
      ETag: etag,
      'Content-Security-Policy': "default-src 'none'; sandbox",
      Vary: 'Cookie, X-Library-Device',
    });
    if (req.get('if-none-match') === etag) return res.status(304).end();
    const stream = fs.createReadStream(blobPath(file));
    stream.on('error', () => (res.headersSent ? res.destroy() : res.status(404).json({ ok: false, error: 'Map not found' })));
    stream.pipe(res);
  });

  app.patch('/api/maplibrary/items/:id', needOwner({ write: true }), libLimit, (req, res) => {
    const { row } = findItem(req.params.id, req.lib);
    if (!row) throw new UserError('Starter maps cannot be edited; use one and save it to your library', 400);
    const m = cleanMeta(validate.asObject(req.body), { name: row.name, folder: row.folder, tags: parse(row.tags, []), notes: row.notes });
    q.patch.run(m.name, m.folder, JSON.stringify(m.tags), m.notes, Date.now(), row.id);
    res.json({ ok: true, item: itemMeta(q.item.get(row.id)) });
  });

  app.delete('/api/maplibrary/items/:id', needOwner({ write: true }), libLimit, async (req, res) => {
    const { row } = findItem(req.params.id, req.lib);
    if (!row) throw new UserError('Starter maps cannot be deleted', 400);
    q.remove.run(row.id);
    await gcBlobs(parse(row.files, []));
    res.json({ ok: true, usage: usageFor(req.lib) });
  });

  app.post('/api/maplibrary/claim-device', needOwner({ write: true }), libLimit, (req, res) => {
    if (req.lib.kind !== 'account') throw new UserError('Sign in first', 401);
    const dev = req.get('x-library-device');
    if (typeof dev !== 'string' || !DEVICE_RE.test(dev)) throw new UserError('This device has no library', 400);
    const from = `d:${sha256(dev)}`;
    const moving = q.itemCount.get(from).n;
    if (!moving) return res.json({ ok: true, moved: 0, usage: usageFor(req.lib) });
    if (q.itemCount.get(req.lib.owner).n + moving > LIMITS.maxItems) throw new UserError(`Your library would hold more than ${LIMITS.maxItems} maps`, 413);
    const mine = usageOf(req.lib.owner).files;
    let bytes = usageOf(req.lib.owner).bytes;
    for (const f of usageOf(from).files) if (!mine.has(f)) bytes += q.blob.get(f)?.bytes ?? 0;
    if (bytes > req.lib.quota) throw new UserError('Not enough library space in your account for this device\'s maps', 413);
    q.reown.run(req.lib.owner, from);
    res.json({ ok: true, moved: moving, usage: usageFor(req.lib) });
  });

  // Save one of the room's scenes into the library.
  app.post(
    '/api/rooms/:code/maplibrary/save',
    rooms.httpAuth({ gm: true }),
    needOwner({ write: true }),
    roomLimit,
    uploads.single({ field: 'thumb', maxBytes: LIMITS.maxThumbBytes }),
    async (req, res) => {
      const code = req.room.code;
      const lib = req.lib;
      const b = validate.asObject(req.body ?? {});
      const mapId = validate.cleanId(b.mapId, 'map id');
      const map = services.maps.state(code).maps.find((m) => m.id === mapId);
      if (!map) throw new UserError('Scene not found', 404);
      if (q.itemCount.get(lib.owner).n >= LIMITS.maxItems) throw new UserError(`Your library is full (max ${LIMITS.maxItems} maps)`, 413);
      const meta = cleanMeta({ name: map.name, ...b }, {});
      const withWalls = flag(b.walls, true);
      const withFog = flag(b.fog, false);
      const withTokens = flag(b.tokens, false);

      const stored = [];
      try {
        const image = await storeUpload(map.url);
        stored.push(image.file);
        let thumb = null;
        if (req.file?.buffer?.length) thumb = await storeBuffer(req.file.buffer, { maxBytes: LIMITS.maxThumbBytes });
        else if (map.thumb) thumb = await storeUpload(map.thumb, { maxBytes: LIMITS.maxThumbBytes }).catch(() => null);
        if (thumb) stored.push(thumb.file);

        const data = { grid: { ...DEFAULT_GRID, ...services.maps.gridOf(code, mapId) } };
        if (withWalls && services.lighting) {
          data.walls = services.lighting.walls(code, mapId).slice(0, LIMITS.maxWalls).map((w) => {
            const out = { x1: w.x1, y1: w.y1, x2: w.x2, y2: w.y2, t: w.t };
            if (w.s) out.s = w.s;
            return out;
          });
          data.lighting = services.lighting.settings(code, mapId);
        }
        if (withFog && services.fog) {
          const f = services.fog.state(code, mapId);
          data.fog = { enabled: !!f.enabled, ops: (f.ops ?? []).slice(-LIMITS.maxFogOps) };
        }
        if (withTokens) {
          data.tokens = [];
          const tokens = Object.values(rooms.getState(code, 'tokens', null) ?? {}).filter((t) => t.mapId === mapId).slice(0, LIMITS.maxTokens);
          const portraits = new Map();
          for (const t of tokens) {
            let image = null;
            if (t.image) {
              if (!portraits.has(t.image)) portraits.set(t.image, await storeUpload(t.image, { maxBytes: LIMITS.maxTokenImageBytes }).catch(() => null));
              const p = portraits.get(t.image);
              if (p) {
                image = p.file;
                stored.push(p.file);
              }
            }
            data.tokens.push({ name: t.name, color: t.color, image, x: t.x, y: t.y, size: t.size, layer: t.layer ?? 'tokens', hidden: !!t.hidden });
          }
        }

        // Quota: only bytes this owner does not already store count.
        const { bytes: used, files: mine } = usageOf(lib.owner);
        let added = 0;
        for (const f of new Set(stored)) if (!mine.has(f)) added += q.blob.get(f)?.bytes ?? 0;
        if (used + added > lib.quota) {
          throw new UserError(`Not enough library space: this map needs ${(added / MB).toFixed(1)} MB, ${((lib.quota - used) / MB).toFixed(1)} MB left`, 413);
        }
        const dup = q.items.all(lib.owner).find((r) => r.image === image.file);
        const id = `l_${crypto.randomBytes(9).toString('base64url')}`;
        const now = Date.now();
        const w = validate.clampInt(b.w ?? 0, 0, 30000, { field: 'width' });
        const h = validate.clampInt(b.h ?? 0, 0, 30000, { field: 'height' });
        q.insert.run(id, lib.owner, meta.name, meta.folder, JSON.stringify(meta.tags), meta.notes, image.file, thumb?.file ?? null,
          JSON.stringify([...new Set(stored)]), JSON.stringify(data), w, h, now, now);
        res.status(201).json({ ok: true, item: itemMeta(q.item.get(id)), usage: usageFor(lib), duplicateOf: dup?.id ?? null });
      } catch (err) {
        await gcBlobs(stored);
        throw err;
      }
    }
  );

  // Use a library map (or a starter) in this room: a new scene, prepped privately for this GM.
  app.post('/api/rooms/:code/maplibrary/use', rooms.httpAuth({ gm: true }), needOwner({ optional: true }), roomLimit, async (req, res) => {
    const code = req.room.code;
    const gm = req.room.players.get(req.player.id) ?? req.player;
    const b = validate.asObject(req.body);
    const found = findItem(b.id, req.lib);
    let src;
    if (found.starter) {
      await ensureStarters();
      const row = starterRows.get(found.starter.id);
      if (!row) throw new UserError('Starter maps are not ready yet, try again shortly', 503);
      const s = found.starter;
      src = { name: s.name, image: row.image, thumb: row.thumb, data: { grid: s.grid, walls: s.walls, lighting: s.lighting } };
    } else {
      src = { name: found.row.name, image: found.row.image, thumb: found.row.thumb, data: parse(found.row.data, {}) };
    }
    const name = b.name != null && b.name !== '' ? validate.cleanString(b.name, { max: 60, field: 'scene name' }) : src.name;
    const fogMode = b.fog ?? (src.data.fog ? 'preset' : null);
    if (fogMode != null && !['preset', 'fogged', 'clear'].includes(fogMode)) throw new UserError('Unknown fog option');
    if (services.maps.state(code).maps.length >= MAX_MAPS) throw new UserError(`Scene list is full (max ${MAX_MAPS})`);

    // Reuse this room's copy of the same image when one is still in use (dedupe by content hash).
    const hash = src.image.split('.')[0];
    const twin = services.maps.state(code).maps.find((m) => m.libHash === hash && uploadName(m.url) && fs.existsSync(path.join(uploads.dir, uploadName(m.url))));
    const url = twin ? twin.url : await publish(src.image);
    const thumb = twin?.thumb ?? (src.thumb ? await publish(src.thumb) : null);
    const map = { id: `m_${crypto.randomBytes(6).toString('base64url')}`, name, url, createdAt: Date.now(), grid: { ...DEFAULT_GRID, ...src.data.grid }, libHash: hash };
    if (thumb) map.thumb = thumb;
    try {
      services.maps.update(code, (s) => {
        if (s.maps.length >= MAX_MAPS) throw new UserError(`Scene list is full (max ${MAX_MAPS})`);
        s.maps.push(map);
        s.gmViews[gm.id] = map.id; // prep privately: only this GM switches to it
      });
    } catch (err) {
      if (!twin) await uploads.remove(url);
      if (thumb && thumb !== twin?.thumb) await uploads.remove(thumb);
      throw err;
    }
    rooms.flushRoom(req.room);

    const warnings = [];
    const attempt = async (what, fn) => {
      try {
        await fn();
      } catch (err) {
        warnings.push(`${what}: ${err.message}`);
      }
    };
    const walls = flag(b.walls, true) ? (src.data.walls ?? []).slice(0, LIMITS.maxWalls) : [];
    if (walls.length && rooms.hasHandler('lighting:walls:add')) {
      await attempt('walls', async () => {
        for (let i = 0; i < walls.length; i += 500) await rooms.invoke('lighting:walls:add', code, gm, { mapId: map.id, walls: walls.slice(i, i + 500) });
      });
    }
    // UX pass: the same visibility defaults as every other scene (visibility-logic.js):
    // walls and no saved vision (starters) -> vision + remembered fog, fog off; saved vision on -> fog off.
    const vplan = libraryScenePlan({ walls: walls.length, saved: found.starter ? null : (src.data.lighting ?? null), fogChoice: fogMode });
    if ((src.data.lighting || vplan.vision !== null) && rooms.hasHandler('lighting:settings')) {
      const { enabled, light, explore, party } = src.data.lighting ?? {};
      const patch = { mapId: map.id, enabled: vplan.vision ?? !!enabled, explore: vplan.explore ?? explore !== false, party: !!party };
      if (light === 'bright' || light === 'dark') patch.light = light;
      await attempt('vision settings', () => rooms.invoke('lighting:settings', code, gm, patch));
    }
    if (!fogMode && vplan.fog === false && rooms.hasHandler('fog:enable')) {
      await attempt('fog', () => rooms.invoke('fog:enable', code, gm, { mapId: map.id, enabled: false }));
    }
    if (fogMode && rooms.hasHandler('fog:enable')) {
      await attempt('fog', async () => {
        if (fogMode === 'clear') return void (await rooms.invoke('fog:enable', code, gm, { mapId: map.id, enabled: false }));
        if (fogMode === 'fogged' || !src.data.fog) return void (await rooms.invoke('fog:enable', code, gm, { mapId: map.id, enabled: true }));
        await rooms.invoke('fog:enable', code, gm, { mapId: map.id, enabled: !!src.data.fog.enabled });
        for (const op of (src.data.fog.ops ?? []).slice(0, LIMITS.maxFogOps)) {
          if (op?.t === 'all') await rooms.invoke('fog:revealAll', code, gm, { mapId: map.id });
          else await rooms.invoke('fog:op', code, gm, { mapId: map.id, op });
        }
      });
    }
    let placed = 0;
    const tokens = flag(b.tokens, true) ? (src.data.tokens ?? []).slice(0, LIMITS.maxTokens) : [];
    if (tokens.length && services.tokens) {
      const portraits = new Map();
      await attempt('tokens', async () => {
        for (const t of tokens) {
          let image = null;
          if (typeof t.image === 'string' && BLOB_RE.test(t.image) && fs.existsSync(blobPath(t.image))) {
            if (!portraits.has(t.image)) portraits.set(t.image, await publish(t.image));
            image = portraits.get(t.image);
          }
          // Tokens land on the GM's view, which is the new scene; ownerId = GM, so they are NPCs.
          const token = services.tokens.add(code, gm, { name: t.name, color: t.color, image, x: t.x, y: t.y, size: t.size, layer: t.layer, hidden: t.hidden });
          if (token.mapId !== map.id) services.tokens.patch(code, token.id, (tk) => {
            tk.mapId = map.id;
          });
          placed++;
        }
      });
    }
    if (found.row) q.used.run(Date.now(), found.row.id);
    res.status(201).json({ ok: true, map: { id: map.id, name: map.name }, reused: !!twin, tokens: placed, walls: walls.length, warnings });
  });

  // ------------------------------------------------------------ lifecycle
  services.housekeeping?.registerRefs(
    'maplibrary',
    () => {
      const refs = new Set();
      for (const r of q.allFiles.all()) for (const f of parse(r.files, [])) refs.add(f);
      for (const r of q.starters.all()) refs.add(r.image).add(r.thumb);
      return refs;
    },
    { dir }
  );

  async function dropOwner(owner) {
    const files = q.removeOwner.all(owner).flatMap((r) => parse(r.files, []));
    await gcBlobs(files);
    return files.length;
  }
  events.on('account:deleted', ({ accountId }) => {
    if (accountId) dropOwner(`a:${accountId}`).catch((err) => log.warn?.('[maplibrary] could not drop a deleted account\'s library', err));
  });
  // Libraries of accounts deleted while this module was not listening.
  try {
    const hasAccounts = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'accounts'").get();
    if (hasAccounts) {
      const orphans = db.prepare("SELECT DISTINCT owner FROM maplibrary_items WHERE owner LIKE 'a:%' AND substr(owner, 3) NOT IN (SELECT id FROM accounts)").all();
      for (const { owner } of orphans) dropOwner(owner).catch(() => {});
    }
  } catch (err) {
    log.warn?.('[maplibrary] orphan check failed', err);
  }

  // ------------------------------------------------------------ content packs (F-051)
  // Trusted helpers for the packs module: read an item (or starter) with its
  // file bytes, and add an item from UNTRUSTED pack data (every field cleaned
  // here, every image magic-byte checked by storeBuffer, quota enforced).
  const WALL_T = ['wall', 'door', 'secret', 'window', 'oneway', 'illusion']; // lighting-geometry WALL_TYPES
  const DOOR_S = ['closed', 'open', 'locked'];
  const TOKEN_LAYERS = ['map', 'objects', 'tokens', 'gm'];
  const num = (v, lo, hi, fb) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fb);
  function cleanItemData(raw, portraitFile) {
    const d = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const g = d.grid && typeof d.grid === 'object' ? d.grid : {};
    const r2 = (v) => Math.round(v * 100) / 100;
    const grid = {
      type: ['square', 'hex-pointy', 'hex-flat', 'none'].includes(g.type) ? g.type : 'square', // F-035
      enabled: g.enabled !== false, snap: g.snap !== false,
      size: r2(num(g.size, 10, 400, DEFAULT_GRID.size)), color: validate.cleanColor(g.color, DEFAULT_GRID.color),
      opacity: num(g.opacity, 0, 1, DEFAULT_GRID.opacity), offsetX: r2(num(g.offsetX, -400, 400, 0)), offsetY: r2(num(g.offsetY, -400, 400, 0)),
    };
    const out = { grid };
    const walls = [];
    for (const w of Array.isArray(d.walls) ? d.walls.slice(0, LIMITS.maxWalls) : []) {
      if (!w || typeof w !== 'object' || !WALL_T.includes(w.t ?? 'wall')) continue;
      const c = ['x1', 'y1', 'x2', 'y2'].map((k) => num(w[k], -100000, 100000, NaN));
      if (c.some(Number.isNaN) || (c[0] === c[2] && c[1] === c[3])) continue;
      const wall = { x1: c[0], y1: c[1], x2: c[2], y2: c[3], t: w.t ?? 'wall' };
      if (wall.t === 'door' || wall.t === 'secret') wall.s = DOOR_S.includes(w.s) ? w.s : 'closed';
      walls.push(wall);
    }
    if (walls.length) out.walls = walls;
    if (d.lighting && typeof d.lighting === 'object') {
      const l = d.lighting;
      out.lighting = { enabled: l.enabled === true, light: l.light === 'dark' ? 'dark' : 'bright', explore: l.explore !== false, party: l.party === true };
    }
    const tokens = [];
    for (const t of Array.isArray(d.tokens) ? d.tokens.slice(0, LIMITS.maxTokens) : []) {
      if (!t || typeof t !== 'object') continue;
      tokens.push({
        name: validate.cleanString(t.name, { max: 32, allowEmpty: true }) || 'Token',
        color: validate.cleanColor(t.color, '#8b1e1e'),
        image: portraitFile(t.image),
        x: num(t.x, -100000, 100000, 0), y: num(t.y, -100000, 100000, 0), size: num(t.size, 0.25, 10, 1),
        layer: TOKEN_LAYERS.includes(t.layer) ? t.layer : 'tokens', hidden: t.hidden === true,
      });
    }
    if (tokens.length) out.tokens = tokens;
    return out;
  }

  /** Item `id` (or a starter) with its bytes: { name, folder, tags, notes, w, h, data, image, thumb, portraits: { file: Buffer } }. */
  async function exportItem(lib, id) {
    const found = findItem(id, lib);
    let src;
    if (found.starter) {
      await ensureStarters();
      const row = starterRows.get(found.starter.id);
      if (!row) throw new UserError('Starter maps are not ready yet, try again shortly', 503);
      const s = found.starter;
      src = { name: s.name, folder: '', tags: [...s.tags], notes: s.notes, w: row.w, h: row.h, image: row.image, thumb: row.thumb, data: { grid: s.grid, walls: s.walls, lighting: s.lighting } };
    } else {
      const r = found.row;
      const data = parse(r.data, {});
      delete data.fog; // fog presets stay private to the library
      src = { name: r.name, folder: r.folder, tags: parse(r.tags, []), notes: r.notes, w: r.w, h: r.h, image: r.image, thumb: r.thumb, data };
    }
    const read = (f) => fs.promises.readFile(blobPath(f));
    const portraits = {};
    for (const t of src.data.tokens ?? []) {
      if (typeof t.image === 'string' && BLOB_RE.test(t.image) && !portraits[t.image]) portraits[t.image] = await read(t.image).catch(() => null);
    }
    return { ...src, image: await read(src.image), thumb: src.thumb ? await read(src.thumb).catch(() => null) : null, portraits };
  }

  /**
   * Add an item from untrusted data. item: { name, folder?, tags?, notes?, w?, h?, data, image: Buffer,
   * thumb?: Buffer, portraits?: Map(key -> Buffer) } where data.tokens[].image is a key of `portraits`.
   */
  async function importItem(lib, item) {
    if (!lib) throw new UserError('Sign in (or allow this browser\'s library) to keep maps', 401);
    if (q.itemCount.get(lib.owner).n >= LIMITS.maxItems) throw new UserError(`Your map library is full (max ${LIMITS.maxItems} maps)`, 413);
    const meta = cleanMeta({ name: item.name, folder: item.folder ?? '', tags: item.tags ?? [], notes: item.notes ?? '' }, {});
    const stored = [];
    try {
      const image = await storeBuffer(item.image);
      stored.push(image.file);
      let thumb = null;
      if (item.thumb) thumb = await storeBuffer(item.thumb, { maxBytes: LIMITS.maxThumbBytes }).catch(() => null);
      if (thumb) stored.push(thumb.file);
      const portraitFiles = new Map();
      for (const [key, buf] of item.portraits ?? []) {
        const p = await storeBuffer(buf, { maxBytes: LIMITS.maxTokenImageBytes }).catch(() => null);
        if (p) {
          portraitFiles.set(key, p.file);
          stored.push(p.file);
        }
      }
      const data = cleanItemData(item.data, (key) => portraitFiles.get(key) ?? null);
      const { bytes: used, files: mine } = usageOf(lib.owner);
      let added = 0;
      for (const f of new Set(stored)) if (!mine.has(f)) added += q.blob.get(f)?.bytes ?? 0;
      if (used + added > lib.quota) throw new UserError(`Not enough map library space for "${meta.name}"`, 413);
      const id = `l_${crypto.randomBytes(9).toString('base64url')}`;
      const now = Date.now();
      const w = validate.clampInt(item.w ?? 0, 0, 30000, { fallback: 0 });
      const h = validate.clampInt(item.h ?? 0, 0, 30000, { fallback: 0 });
      q.insert.run(id, lib.owner, meta.name, meta.folder, JSON.stringify(meta.tags), meta.notes, image.file, thumb?.file ?? null,
        JSON.stringify([...new Set(stored)]), JSON.stringify(data), w, h, now, now);
      return itemMeta(q.item.get(id));
    } catch (err) {
      await gcBlobs(stored);
      throw err;
    }
  }

  async function removeItem(lib, id) {
    const { row } = findItem(id, lib);
    if (!row) throw new UserError('Starter maps cannot be deleted', 400);
    q.remove.run(row.id);
    await gcBlobs(parse(row.files, []));
  }

  services.maplibrary = {
    ensureStarters, usage: (owner) => usageOf(owner).bytes, dir,
    // F-051 content packs
    identify, items: (lib) => (lib ? q.items.all(lib.owner).map(itemMeta) : []), starters: () => STARTERS.map(starterMeta),
    exportItem, importItem, removeItem,
  };
}
