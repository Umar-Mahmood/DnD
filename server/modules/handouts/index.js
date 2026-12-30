// Handouts (F-012): letters, maps, portraits and notices the GM prepares in
// private and hands to all players or chosen ones.
//
// Hidden information never leaves the server:
//   - A handout is sent only to players it is shared with (and to GMs). Every
//     emit goes per player through `canView`; snapshots are filtered the same
//     way, and players never see who else holds a handout.
//   - Images are NOT stored under the public /uploads static route. They live
//     in <dataDir>/handouts/ with random names and are served only through
//     GET /api/rooms/:code/handouts/:id/image, which authenticates the player
//     key and re-checks `canView` on every request (404 when not allowed, so a
//     player cannot even tell a private handout exists). Revoking access works
//     immediately for the image too.
//
// Storage: own table `handouts` (one JSON document per handout, written
// through on every change, cached per room). Image files in <dataDir>/handouts.
//
// Socket events (client -> server), all GM-only:
//   handouts:create { title, body?, style? }                  -> { handout }
//   handouts:update { id, title?, body?, style? }             -> { handout }
//   handouts:remove { id }
//   handouts:share  { id, all: bool, playerIds: [] }          -> { handout }   (replaces the share list;
//                                                                 all:false + [] revokes everything)
//   handouts:show   { id }   share with everyone and open it full screen for the whole table
//   handouts:unshow { }      close the full-screen presentation for everyone
// HTTP (multipart `file`, PNG/JPEG/WebP, max 10 MB):
//   POST   /api/rooms/:code/handouts/:id/image   (GM)
//   DELETE /api/rooms/:code/handouts/:id/image   (GM)
//   GET    /api/rooms/:code/handouts/:id/image   (member who may view it; X-Player-Key header)
// Server -> client:
//   handouts:state   { handouts }                     snapshot on sync (filtered)
//   handouts:upsert  { handout, reason }              reason: created|updated|received|shown
//   handouts:removed { id }                           deleted, or access revoked
//   handouts:show    { id, by }   /  handouts:unshow { id }
//
// services.handouts: list(code, player), get(code, id), canView(code, id, player).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sniffImage } from '../../core/uploads.js';
import { STYLES, LIMITS } from '../../../public/js/modules/handouts-format.js';
import { createRateLimiter } from '../../core/ratelimit.js';

const MAX_HANDOUTS = 100; // per room
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_SHARE_IDS = 100;
const IMAGE_UPLOADS_PER_MIN = 20; // per room
const IMAGE_GETS_PER_MIN = 240; // per player
const FILE_RE = /^[A-Za-z0-9_-]{16,64}\.(png|jpg|webp)$/;
const MIME = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' };

const newId = () => `h_${crypto.randomBytes(9).toString('base64url')}`;

/** Fixed-window counters for HTTP routes (sockets use the core limiter). */
function createLimiter(perMinute) {
  const limiter = createRateLimiter({ windowMs: 60_000, max: perMinute }); // shared core limiter
  return (key) => limiter.hit(key).allowed;
}

export function register({ app, db, rooms, uploads, services, events, validate, UserError, log, config }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS handouts (
      id          TEXT PRIMARY KEY,
      room_code   TEXT NOT NULL REFERENCES rooms(code) ON DELETE CASCADE,
      data        TEXT NOT NULL,
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_handouts_room ON handouts(room_code);
  `);
  const stmt = {
    byRoom: db.prepare('SELECT data FROM handouts WHERE room_code = ? ORDER BY created_at'),
    upsert: db.prepare(
      `INSERT INTO handouts (id, room_code, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`
    ),
    remove: db.prepare('DELETE FROM handouts WHERE id = ? AND room_code = ?'),
  };

  // Private image store, outside the public /uploads static route.
  const imageDir = path.join(config.dataDir, 'handouts');
  fs.mkdirSync(imageDir, { recursive: true });
  const imagePath = (file) => (FILE_RE.test(file) ? path.join(imageDir, file) : null);
  const deleteImage = (file) => {
    const p = file && imagePath(file);
    if (p) fs.promises.unlink(p).catch(() => {});
  };

  // Housekeeping: image files the handouts table still points at are in use.
  const allImages = db.prepare('SELECT room_code, data FROM handouts');
  services.housekeeping?.registerRefs(
    'handouts',
    () => {
      const out = [];
      for (const row of allImages.iterate()) {
        const file = /"file"\s*:\s*"([^"]+)"/.exec(row.data)?.[1];
        if (file) out.push({ file, room: row.room_code });
      }
      return out;
    },
    { dir: imageDir }
  );

  const uploadLimit = createLimiter(IMAGE_UPLOADS_PER_MIN);
  const getLimit = createLimiter(IMAGE_GETS_PER_MIN);

  // ------------------------------------------------------------- storage
  const cache = new Map(); // room code -> Map(id -> handout)
  const presenting = new Map(); // room code -> { id, by } (not persisted)
  events.on('room:deleted', ({ roomCode }) => {
    cache.delete(roomCode);
    presenting.delete(roomCode);
  });

  function all(code) {
    let map = cache.get(code);
    if (!map) {
      map = new Map();
      for (const row of stmt.byRoom.all(code)) {
        try {
          const h = JSON.parse(row.data);
          map.set(h.id, h);
        } catch (err) {
          log.warn?.('[handouts] skipping unreadable row', err);
        }
      }
      cache.set(code, map);
    }
    return map;
  }

  function save(code, h) {
    stmt.upsert.run(h.id, code, JSON.stringify(h), h.createdAt, h.updatedAt);
  }

  function find(code, id) {
    const h = all(code).get(validate.cleanId(id, 'handout id'));
    if (!h) throw new UserError('Handout not found', 404);
    return h;
  }

  // ------------------------------------------------------------ visibility
  const isGM = (player) => rooms.isGM(player);
  const canView = (h, player) => !!h && !!player && (isGM(player) || h.share.all || h.share.players.includes(player.id));

  /** When this player got access (for "received" ordering), or null. */
  function receivedAt(h, player) {
    const times = [];
    if (h.share.all && h.share.allAt) times.push(h.share.allAt);
    if (h.share.grants[player.id]) times.push(h.share.grants[player.id]);
    return times.length ? Math.min(...times) : null;
  }

  /** The handout as `player` may see it. GMs get the share list; players never do. */
  function view(h, player) {
    const base = {
      id: h.id,
      title: h.title,
      body: h.body,
      style: h.style,
      image: h.image ? { rev: h.image.rev, w: h.image.w ?? null, h: h.image.h ?? null } : null,
      rev: h.rev,
      updatedAt: h.updatedAt,
    };
    if (isGM(player)) {
      return {
        ...base,
        createdAt: h.createdAt,
        share: { all: h.share.all, players: [...h.share.players] },
        presenting: presenting.get(h.roomCode)?.id === h.id,
      };
    }
    return { ...base, receivedAt: receivedAt(h, player) };
  }

  const roomPlayers = (code) => [...(rooms.getRoom(code)?.players.values() ?? [])];

  /** Send the current handout to everyone who may see it (GMs always). */
  function broadcast(code, h, reason, { newlyFor = new Set() } = {}) {
    for (const p of roomPlayers(code)) {
      if (isGM(p)) continue;
      if (!canView(h, p)) continue;
      rooms.emitToPlayer(code, p.id, 'handouts:upsert', { handout: view(h, p), reason: newlyFor.has(p.id) ? 'received' : reason });
    }
    rooms.emitToGM(code, 'handouts:upsert', { handout: view(h, { role: 'gm' }), reason });
  }

  /** Recompute access after a share change: deliver to new holders, withdraw from revoked ones. */
  function reshare(code, h, before, reason = 'updated') {
    const gained = new Set();
    for (const p of roomPlayers(code)) {
      if (isGM(p)) continue;
      const had = before.has(p.id);
      const has = canView(h, p);
      if (had && !has) rooms.emitToPlayer(code, p.id, 'handouts:removed', { id: h.id });
      if (!had && has) gained.add(p.id);
    }
    broadcast(code, h, reason, { newlyFor: gained });
  }

  const holders = (code, h) => new Set(roomPlayers(code).filter((p) => !isGM(p) && canView(h, p)).map((p) => p.id));

  function touch(code, h, { content = false } = {}) {
    h.updatedAt = Date.now();
    if (content) h.rev += 1;
    save(code, h);
  }

  // --------------------------------------------------------- validation
  const cleanTitle = (v) => validate.cleanString(v, { max: LIMITS.title, field: 'Title' });
  const cleanBody = (v) => {
    if (typeof v === 'string' && v.length > LIMITS.body * 2) throw new UserError(`Text is too long (max ${LIMITS.body} characters)`);
    return validate.cleanString(v, { max: LIMITS.body, multiline: true, allowEmpty: true, field: 'Text' });
  };
  const cleanStyle = (v, fallback = 'parchment') => (STYLES.includes(v) ? v : fallback);

  // ------------------------------------------------------------- sockets
  rooms.onSync(({ socket, room, player }) => {
    const list = [...all(room.code).values()].filter((h) => canView(h, player)).map((h) => view(h, player));
    socket.emit('handouts:state', { handouts: list });
    const show = presenting.get(room.code);
    if (show) {
      const h = all(room.code).get(show.id);
      if (h && canView(h, player)) socket.emit('handouts:show', { id: h.id, by: show.by, resume: true });
    }
  });

  rooms.on('handouts:create', { gm: true, rate: 3 }, ({ room, data }) => {
    const map = all(room.code);
    if (map.size >= MAX_HANDOUTS) throw new UserError(`A room can hold at most ${MAX_HANDOUTS} handouts`);
    const now = Date.now();
    const h = {
      id: newId(),
      roomCode: room.code,
      title: cleanTitle(data.title),
      body: cleanBody(data.body),
      style: cleanStyle(data.style),
      image: null,
      share: { all: false, allAt: null, players: [], grants: {} },
      rev: 1,
      createdAt: now,
      updatedAt: now,
    };
    map.set(h.id, h);
    save(room.code, h);
    // Private while prepping: only GMs hear about it.
    rooms.emitToGM(room.code, 'handouts:upsert', { handout: view(h, { role: 'gm' }), reason: 'created' });
    return { handout: view(h, { role: 'gm' }) };
  });

  rooms.on('handouts:update', { gm: true, rate: 6 }, ({ room, data }) => {
    const h = find(room.code, data.id);
    const next = {
      title: data.title !== undefined ? cleanTitle(data.title) : h.title,
      body: data.body !== undefined ? cleanBody(data.body) : h.body,
      style: data.style !== undefined ? cleanStyle(data.style, h.style) : h.style,
    };
    if (next.title === h.title && next.body === h.body && next.style === h.style) return { handout: view(h, { role: 'gm' }) };
    Object.assign(h, next);
    touch(room.code, h, { content: true });
    broadcast(room.code, h, 'updated');
    return { handout: view(h, { role: 'gm' }) };
  });

  rooms.on('handouts:remove', { gm: true, rate: 5 }, ({ room, data }) => {
    const h = find(room.code, data.id);
    const before = holders(room.code, h);
    all(room.code).delete(h.id);
    stmt.remove.run(h.id, room.code);
    deleteImage(h.image?.file);
    if (presenting.get(room.code)?.id === h.id) {
      presenting.delete(room.code);
      rooms.emit(room.code, 'handouts:unshow', { id: h.id });
    }
    for (const pid of before) rooms.emitToPlayer(room.code, pid, 'handouts:removed', { id: h.id });
    rooms.emitToGM(room.code, 'handouts:removed', { id: h.id });
  });

  rooms.on('handouts:share', { gm: true, rate: 5 }, ({ room, data }) => {
    const h = find(room.code, data.id);
    const shareAll = validate.bool(data.all);
    const raw = data.playerIds ?? [];
    if (!Array.isArray(raw) || raw.length > MAX_SHARE_IDS) throw new UserError('Invalid player list');
    const known = new Map(roomPlayers(room.code).map((p) => [p.id, p]));
    const ids = [];
    for (const id of raw) {
      const p = known.get(validate.cleanId(id, 'player id'));
      if (!p) throw new UserError('Unknown player', 404);
      if (!isGM(p) && !ids.includes(p.id)) ids.push(p.id); // GMs see everything anyway
    }
    const before = holders(room.code, h);
    const now = Date.now();
    const wasAll = h.share.all;
    h.share.all = shareAll;
    h.share.allAt = shareAll ? h.share.allAt ?? now : null;
    h.share.players = ids;
    const grants = {};
    for (const id of ids) grants[id] = h.share.grants[id] ?? now;
    h.share.grants = grants;
    // Closing the presentation if the audience lost access.
    if (presenting.get(room.code)?.id === h.id && !shareAll) {
      presenting.delete(room.code);
      rooms.emit(room.code, 'handouts:unshow', { id: h.id });
    }
    touch(room.code, h);
    reshare(room.code, h, before);
    if (shareAll && !wasAll) events.emit('handouts:sharedAll', { roomCode: room.code, id: h.id, title: h.title }); // F-059 webhooks
    return { handout: view(h, { role: 'gm' }) };
  });

  rooms.on('handouts:show', { gm: true, rate: 2 }, ({ room, player, data }) => {
    const h = find(room.code, data.id);
    if (!h.share.all) {
      h.share.all = true;
      h.share.allAt = Date.now();
      touch(room.code, h);
      events.emit('handouts:sharedAll', { roomCode: room.code, id: h.id, title: h.title }); // F-059 webhooks
    }
    presenting.set(room.code, { id: h.id, by: player.name });
    // Everyone gets it as 'shown' (no separate seal reveal): the full-screen show is the reveal.
    broadcast(room.code, h, 'shown');
    rooms.emit(room.code, 'handouts:show', { id: h.id, by: player.name });
    return { handout: view(h, { role: 'gm' }) };
  });

  rooms.on('handouts:unshow', { gm: true, rate: 4 }, ({ room }) => {
    const show = presenting.get(room.code);
    if (!show) return;
    presenting.delete(room.code);
    rooms.emit(room.code, 'handouts:unshow', { id: show.id });
    const h = all(room.code).get(show.id);
    if (h) rooms.emitToGM(room.code, 'handouts:upsert', { handout: view(h, { role: 'gm' }), reason: 'updated' });
  });

  /** Store `buffer` (magic-byte checked) as handout `id`'s image; { w, h } are optional pixel dimensions. */
  async function setImage(code, id, buffer, dims = {}) {
    const h = find(code, id);
    if (!Buffer.isBuffer(buffer) || !buffer.length) throw new UserError('No file uploaded');
    if (buffer.length > MAX_IMAGE_BYTES) throw new UserError('Image too large', 413);
    const kind = sniffImage(buffer);
    if (!kind) throw new UserError('Only PNG, JPEG and WebP images are allowed', 415);
    const file = `${crypto.randomBytes(18).toString('base64url')}.${kind.ext}`;
    await fs.promises.writeFile(path.join(imageDir, file), buffer, { flag: 'wx' });
    // The handout may have been deleted while the file was being written.
    if (all(code).get(h.id) !== h) {
      deleteImage(file);
      throw new UserError('Handout not found', 404);
    }
    const old = h.image?.file;
    const w = validate.clampInt(dims.w, 0, 20000, { fallback: 0 }) || null;
    const hgt = validate.clampInt(dims.h, 0, 20000, { fallback: 0 }) || null;
    h.image = { file, rev: (h.image?.rev ?? 0) + 1, w, h: hgt, bytes: buffer.length };
    touch(code, h, { content: true });
    deleteImage(old);
    broadcast(code, h, 'updated');
    return h;
  }

  // ---------------------------------------------------------------- HTTP
  const imageRoute = '/api/rooms/:code/handouts/:id/image';

  app.post(imageRoute, rooms.httpAuth({ gm: true }), (req, _res, next) => {
    if (!uploadLimit(req.room.code)) return next(new UserError('Too many uploads, slow down', 429));
    next();
  }, uploads.single({ field: 'file', maxBytes: MAX_IMAGE_BYTES }), async (req, res, next) => {
    try {
      if (!req.file?.buffer?.length) throw new UserError('No file uploaded');
      const h = await setImage(req.room.code, req.params.id, req.file.buffer, req.body ?? {});
      res.status(201).json({ ok: true, handout: view(h, req.player) });
    } catch (err) {
      next(err);
    }
  });

  app.delete(imageRoute, rooms.httpAuth({ gm: true }), (req, res, next) => {
    try {
      const code = req.room.code;
      const h = find(code, req.params.id);
      if (h.image) {
        deleteImage(h.image.file);
        h.image = null;
        touch(code, h, { content: true });
        broadcast(code, h, 'updated');
      }
      res.json({ ok: true, handout: view(h, req.player) });
    } catch (err) {
      next(err);
    }
  });

  app.get(imageRoute, rooms.httpAuth(), (req, res, next) => {
    try {
      if (!getLimit(`${req.room.code}:${req.player.id}`)) throw new UserError('Too many requests', 429);
      let h = null;
      try {
        h = find(req.room.code, req.params.id);
      } catch {
        /* fall through to the uniform 404 */
      }
      // Same answer for "does not exist", "not shared with you" and "no image":
      // a player learns nothing about handouts they may not see.
      const p = h && canView(h, req.player) && h.image ? imagePath(h.image.file) : null;
      if (!p) throw new UserError('Not found', 404);
      const ext = h.image.file.split('.').pop();
      res.set({ 'Content-Type': MIME[ext], 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
      res.sendFile(p, { dotfiles: 'deny' }, (err) => {
        if (err && !res.headersSent) next(new UserError('Not found', 404));
      });
    } catch (err) {
      next(err);
    }
  });

  // ------------------------------------------------------------ services
  services.handouts = {
    list: (code, player) => [...all(code).values()].filter((h) => canView(h, player)).map((h) => view(h, player)),
    get: (code, id) => {
      const h = all(code).get(id);
      return h ? structuredClone(h) : null;
    },
    canView: (code, id, player) => canView(all(code).get(id), player),
    /** Trusted (F-051 content packs): set a handout's image from a buffer (magic-byte checked). */
    setImage: async (code, id, buffer, dims) => view(await setImage(code, id, buffer, dims), { role: 'gm' }),
    /** Absolute path of a stored handout image file name, or null. */
    imagePath: (file) => (typeof file === 'string' ? imagePath(file) : null),
  };
}
