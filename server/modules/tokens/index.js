// Tokens: creatures/characters on the map, synced in realtime.
//
// State (rooms ns "tokens"): { [id]: { id, name, color, image, x, y, size, ownerId, mapId } }
//   x, y   centre in map pixel coordinates
//   size   footprint in grid cells (1 = medium, 2 = large, 0.5 = tiny...)
//   mapId  map the token belongs to (null = no map); clients show tokens of the active map
//
// Permissions: the GM controls everything; players control the tokens they own.
//
// Visibility: other modules may hide tokens from players with
// services.tokens.addVisibilityFilter((code, token, player) => boolean) (e.g. fog
// of war). The GM always sees every token; the owner does too, unless the filter
// was added with { strict: true } (GM layer / hidden flag, scenes). With
// { secret: true } (layers) a removal is also not announced to players who never saw the token. While any
// filter exists, token events are sent per player: a token that becomes visible
// arrives as token:added, one that becomes hidden as token:removed, and the
// domain event 'token:visibility' { roomCode, playerId, tokenId, visible } fires
// so modules with per-token data (HP, initiative) can follow. Call
// services.tokens.refresh(code, { playerIds?, tokenIds? }) when the outcome of a filter may have changed.
// services.tokens.canSee(code, token, player) is THE shared "may this player
// know about this token" check; other modules must use it for token-scoped data.
//
// Layers (F-007): token.layer is one of LAYERS (default 'tokens') and
// token.hidden a boolean; both are only set by the GM. The `layers` module adds
// the strict filter and move guards (services.tokens.addMoveGuard).
//
// Move guards get the target position (code, token, player, { x, y }); when one
// refuses, the sender gets token:moved with the server position (snap back).
// Domain events: 'token:added' { roomCode, token }, 'token:moved' { roomCode,
// token, from } (F-045 lighting recomputes vision), plus updated/removed.

import crypto from 'node:crypto';

const NS = 'tokens';
const MAX_TOKENS = 500;
const MAX_TOKEN_IMAGE_BYTES = 5 * 1024 * 1024;
const COORD_LIMIT = 100000;
export const LAYERS = ['map', 'objects', 'tokens', 'gm'];

export function register({ app, db, rooms, uploads, events, services, validate, UserError, httpRateLimit }) {
  const all = (code) => rooms.getState(code, NS, null) ?? {};

  // ------------------------------------------------------ portrait cleanup
  // Portraits uploaded through token-images are recorded per room. One that no
  // token (or scene) of its room references any more is deleted: right away
  // when its token is removed or given another image, and, for uploads never
  // used, by a sweep (at most every SWEEP_MS per room, on sync) once older than
  // UNUSED_GRACE_MS (QA O9). Other upload URLs (maps, imports) are never touched.
  db.exec(`
    CREATE TABLE IF NOT EXISTS token_images (
      url        TEXT PRIMARY KEY,
      room_code  TEXT NOT NULL REFERENCES rooms(code) ON DELETE CASCADE,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_token_images_room ON token_images(room_code);
  `);
  const imgStmt = {
    insert: db.prepare('INSERT OR IGNORE INTO token_images (url, room_code, created_at) VALUES (?, ?, ?)'),
    get: db.prepare('SELECT url FROM token_images WHERE url = ? AND room_code = ?'),
    older: db.prepare('SELECT url FROM token_images WHERE room_code = ? AND created_at < ?'),
    remove: db.prepare('DELETE FROM token_images WHERE url = ?'),
  };
  const UNUSED_GRACE_MS = 60 * 60 * 1000;
  const SWEEP_MS = 10 * 60 * 1000;
  const lastSweep = new Map(); // code -> ms

  function imageInUse(code, url) {
    if (Object.values(all(code)).some((t) => t.image === url)) return true;
    const maps = rooms.getState(code, 'maps', null)?.maps ?? [];
    return maps.some((m) => m.url === url || m.thumb === url);
  }

  /** Delete `url` if it is a portrait uploaded to this room that nothing references. */
  function releaseImage(code, url) {
    if (!url || !imgStmt.get.get(url, code) || imageInUse(code, url)) return false;
    imgStmt.remove.run(url);
    uploads.remove(url).catch(() => {});
    return true;
  }

  function sweepImages(code, { force = false, graceMs = UNUSED_GRACE_MS } = {}) {
    const now = Date.now();
    if (!force && now - (lastSweep.get(code) ?? 0) < SWEEP_MS) return 0;
    lastSweep.set(code, now);
    let n = 0;
    for (const { url } of imgStmt.older.all(code, now - graceMs)) if (releaseImage(code, url)) n++;
    return n;
  }

  // ------------------------------------------------------------ visibility
  const filters = [];
  const strictFilters = [];
  const secretFilters = []; // strict filters whose tokens' very existence is secret (see unpublish)
  const moveGuards = []; // (code, token, player, to = { x, y }) => error message | null
  const seenByRoom = new Map(); // code -> Map(playerId -> Set(tokenId)) tokens each online player has been sent
  events.on('room:deleted', ({ roomCode }) => {
    seenByRoom.delete(roomCode);
    lastSweep.delete(roomCode);
  });
  const seenSet = (code, playerId) => {
    let byPlayer = seenByRoom.get(code);
    if (!byPlayer) seenByRoom.set(code, (byPlayer = new Map()));
    let seen = byPlayer.get(playerId);
    if (!seen) byPlayer.set(playerId, (seen = new Set()));
    return seen;
  };
  const filtered = () => filters.length + strictFilters.length > 0;
  const canSee = (code, token, player) =>
    player.role === 'gm' ||
    (strictFilters.every((f) => f(code, token, player)) &&
      (token.ownerId === player.id || filters.every((f) => f(code, token, player))));
  const visibilityChanged = (roomCode, playerId, tokenId, visible) =>
    events.emit('token:visibility', { roomCode, playerId, tokenId, visible });

  /** Send a token change ('added' | 'moved' | 'updated'), respecting visibility. `sender` is skipped for moves. */
  function publish(room, token, kind, sender = null) {
    const payload = kind === 'moved' ? { id: token.id, x: token.x, y: token.y } : token;
    if (!filtered()) {
      (sender ? sender.to(room.code) : rooms.io.to(room.code)).emit(`token:${kind}`, payload);
      return;
    }
    for (const playerId of new Set(room.members.values())) {
      const player = room.players.get(playerId);
      if (!player) continue;
      const target = sender ? sender.to(`${room.code}:p:${playerId}`) : rooms.io.to(`${room.code}:p:${playerId}`);
      const seen = seenSet(room.code, playerId);
      if (canSee(room.code, token, player)) {
        if (seen.has(token.id)) target.emit(`token:${kind}`, payload);
        else {
          seen.add(token.id);
          target.emit('token:added', token);
          if (kind !== 'added') visibilityChanged(room.code, playerId, token.id, true);
        }
      } else if (seen.delete(token.id)) {
        target.emit('token:removed', { id: token.id });
        visibilityChanged(room.code, playerId, token.id, false);
      }
    }
  }

  /**
   * Tell clients a token is gone. A token concealed by a `secret` filter (GM
   * layer / hidden) is only announced to players who were sent it, so its
   * removal does not reveal that it existed.
   */
  function unpublish(code, token) {
    const id = token.id;
    const room = rooms.getRoom(code);
    const secretFor = (player) => player.role !== 'gm' && !secretFilters.every((f) => f(code, token, player));
    if (!room || !secretFilters.length) rooms.emit(code, 'token:removed', { id });
    else {
      for (const playerId of new Set(room.members.values())) {
        const player = room.players.get(playerId);
        if (!player) continue;
        if (!secretFor(player) || seenByRoom.get(code)?.get(playerId)?.has(id)) {
          rooms.emitToPlayer(code, playerId, 'token:removed', { id });
        }
      }
    }
    for (const seen of seenByRoom.get(code)?.values() ?? []) seen.delete(id);
  }

  /**
   * Re-check every token for every online player and send the differences:
   * a single change as token:added / token:removed, several at once (fog
   * reveal, scene change) as ONE `tokens:diff { added: [token], removed: [id] }`
   * per player. The client fans a diff out to the usual per-token listeners.
   */
  // `playerIds` / `tokenIds` limit the re-check when the caller knows only those can have
  // changed (lighting: a moving vision source, QA P1). Default: everyone, every token.
  function refresh(code, { playerIds = null, tokenIds = null } = {}) {
    const room = rooms.getRoom(code);
    if (!room || !filtered()) return;
    const tokens = tokenIds ? tokenIds.map((id) => all(code)[id]).filter(Boolean) : Object.values(all(code));
    for (const playerId of playerIds ?? new Set(room.members.values())) {
      if (playerIds && ![...room.members.values()].includes(playerId)) continue;
      const player = room.players.get(playerId);
      if (!player || player.role === 'gm') continue;
      const seen = seenSet(code, playerId);
      const added = [];
      const removed = [];
      for (const token of tokens) {
        const visible = canSee(code, token, player);
        if (visible && !seen.has(token.id)) {
          seen.add(token.id);
          added.push(token);
        } else if (!visible && seen.delete(token.id)) removed.push(token.id);
      }
      if (added.length + removed.length === 0) continue;
      if (added.length + removed.length === 1) {
        if (added.length) rooms.emitToPlayer(code, playerId, 'token:added', added[0]);
        else rooms.emitToPlayer(code, playerId, 'token:removed', { id: removed[0] });
      } else rooms.emitToPlayer(code, playerId, 'tokens:diff', { added, removed });
      // After the tokens themselves, so per-token data (HP, links) arrives second.
      for (const id of removed) visibilityChanged(code, playerId, id, false);
      for (const t of added) visibilityChanged(code, playerId, t.id, true);
    }
  }

  /**
   * Change a token from another module (e.g. layers). `fn(token)` mutates it;
   * the result is persisted and published (respecting visibility) like token:update.
   */
  function patch(code, id, fn) {
    const room = rooms.getRoom(code);
    const token = all(code)[id];
    if (!room || !token) throw new UserError('Token not found', 404);
    const prevOwnerId = token.ownerId;
    fn(token);
    rooms.setState(code, NS, all(code));
    publish(room, token, 'updated');
    events.emit('token:updated', { roomCode: code, token, prevOwnerId });
    return token;
  }

  services.tokens = {
    LAYERS,
    // strict: applies to owners too. secret: (implies strict) removal is not announced to players who never saw it.
    addVisibilityFilter: (fn, { strict = false, secret = false } = {}) => {
      (strict || secret ? strictFilters : filters).push(fn);
      if (secret) secretFilters.push(fn);
    },
    addMoveGuard: (fn) => moveGuards.push(fn),
    refresh,
    /** Delete unreferenced token portraits of a room older than `graceMs` (default 1 h). Returns the count. */
    sweepImages: (code, { graceMs } = {}) => sweepImages(code, { force: true, graceMs }),
    canSee: (code, token, player) => canSee(code, token, player),
    get: (code, id) => all(code)[id] ?? null,
    patch,
    // Create a token on behalf of `player` (e.g. compendium "add to map"); same validation as token:add.
    add: (code, player, data = {}) => {
      const room = rooms.getRoom(code);
      if (!room) throw new UserError('Room not found', 404);
      return addToken(room, player, data);
    },
  };

  const canControl = (player, token) => player.role === 'gm' || token.ownerId === player.id;

  // A token the player may not see does not exist as far as they are concerned.
  const findToken = (code, id, player) => {
    const token = all(code)[validate.cleanId(id, 'token id')];
    if (!token || (player && !canSee(code, token, player))) throw new UserError('Token not found', 404);
    return token;
  };

  const cleanLayer = (v) => {
    if (v === undefined || v === null) return 'tokens';
    if (!LAYERS.includes(v)) throw new UserError('Invalid layer');
    return v;
  };

  // The scene the player is looking at (F-009 scenes); falls back to the main scene.
  const activeMapId = (code, player) => services.maps?.viewOf?.(code, player) ?? rooms.getState(code, 'maps', null)?.activeId ?? null;

  const cleanOwner = (room, ownerId) => {
    if (ownerId === null || ownerId === '') return null;
    const id = validate.cleanId(ownerId, 'owner');
    if (!room.players.has(id)) throw new UserError('Unknown player');
    return id;
  };

  // Any member may upload portraits, so cap how fast one player fills the disk.
  const imageLimit = httpRateLimit({ name: 'token-image', key: 'player', windowMs: 60_000, max: 10, message: 'You are uploading too fast, try again in a minute' });

  // Token portrait upload (any member). multipart/form-data: file
  app.post(
    '/api/rooms/:code/token-images',
    rooms.httpAuth(),
    imageLimit,
    uploads.single({ field: 'file', maxBytes: MAX_TOKEN_IMAGE_BYTES }),
    async (req, res) => {
      const { url } = await uploads.saveImage(req.file);
      imgStmt.insert.run(url, req.room.code, Date.now());
      res.status(201).json({ ok: true, url });
    }
  );

  rooms.on('token:add', { rate: 5 }, ({ room, player, data }) => ({ token: addToken(room, player, data) }));

  /** Create a token as `player` would with token:add (validated; GM-only fields need a GM). */
  function addToken(room, player, data) {
    if (Object.keys(all(room.code)).length >= MAX_TOKENS) throw new UserError(`Too many tokens (max ${MAX_TOKENS})`);
    const token = {
      id: `t_${crypto.randomBytes(6).toString('base64url')}`,
      name: validate.cleanName(data.name || 'Token', 'token name'),
      color: validate.cleanColor(data.color, '#8b1e1e'),
      image: validate.cleanUploadUrl(data.image),
      x: validate.clampNumber(data.x ?? 0, -COORD_LIMIT, COORD_LIMIT, { field: 'x' }),
      y: validate.clampNumber(data.y ?? 0, -COORD_LIMIT, COORD_LIMIT, { field: 'y' }),
      size: validate.clampNumber(data.size ?? 1, 0.25, 10, { field: 'size' }),
      ownerId: player.role === 'gm' && 'ownerId' in data ? cleanOwner(room, data.ownerId) : player.id,
      mapId: activeMapId(room.code, player),
      // GM only: stage tokens straight onto a layer / hidden, so they are never sent to players.
      layer: player.role === 'gm' ? cleanLayer(data.layer) : 'tokens',
      hidden: player.role === 'gm' && 'hidden' in data ? validate.bool(data.hidden) : false,
    };
    rooms.mutate(room.code, NS, {}, (s) => {
      s[token.id] = token;
    });
    publish(room, token, 'added');
    events.emit('token:added', { roomCode: room.code, token });
    return token;
  }

  // High-frequency: sent while dragging. Echo to everyone but the sender.
  rooms.on('token:move', { rate: 40 }, ({ socket, room, player, data }) => {
    const token = findToken(room.code, data.id, player);
    if (!canControl(player, token)) throw new UserError('You do not control that token', 403);
    const to = {
      x: validate.clampNumber(data.x, -COORD_LIMIT, COORD_LIMIT, { field: 'x' }),
      y: validate.clampNumber(data.y, -COORD_LIMIT, COORD_LIMIT, { field: 'y' }),
    };
    for (const guard of moveGuards) {
      const reason = guard(room.code, token, player, to);
      if (reason) {
        // Put the sender's dragged token back where the server has it (e.g. stopped by a wall, F-045).
        socket.emit('token:moved', { id: token.id, x: token.x, y: token.y });
        throw new UserError(reason, 423);
      }
    }
    const from = { x: token.x, y: token.y };
    token.x = to.x;
    token.y = to.y;
    rooms.setState(room.code, NS, all(room.code));
    publish(room, token, 'moved', socket);
    events.emit('token:moved', { roomCode: room.code, token, from });
  });

  rooms.on('token:update', { rate: 10 }, ({ room, player, data }) => {
    const token = findToken(room.code, data.id, player);
    if (!canControl(player, token)) throw new UserError('You do not control that token', 403);
    if ('name' in data) token.name = validate.cleanName(data.name, 'token name');
    if ('color' in data) token.color = validate.cleanColor(data.color, token.color);
    const prevImage = token.image;
    if ('image' in data) token.image = validate.cleanUploadUrl(data.image);
    if ('size' in data) token.size = validate.clampNumber(data.size, 0.25, 10, { field: 'size' });
    const prevOwnerId = token.ownerId;
    if ('ownerId' in data) {
      if (player.role !== 'gm') throw new UserError('Only the GM can change ownership', 403);
      token.ownerId = cleanOwner(room, data.ownerId);
    }
    rooms.setState(room.code, NS, all(room.code));
    publish(room, token, 'updated');
    events.emit('token:updated', { roomCode: room.code, token, prevOwnerId });
    if (prevImage && prevImage !== token.image) releaseImage(room.code, prevImage);
    return { token };
  });

  rooms.on('token:remove', { rate: 10 }, ({ room, player, data }) => {
    const token = findToken(room.code, data.id, player);
    if (!canControl(player, token)) throw new UserError('You do not control that token', 403);
    rooms.mutate(room.code, NS, {}, (s) => {
      delete s[token.id];
    });
    unpublish(room.code, token);
    events.emit('token:removed', { roomCode: room.code, tokenId: token.id });
    if (token.image) releaseImage(room.code, token.image);
  });

  // Tokens on a deleted map go with it.
  events.on('map:removed', ({ roomCode, mapId }) => {
    const removed = [];
    rooms.mutate(roomCode, NS, {}, (s) => {
      for (const [id, t] of Object.entries(s)) {
        if (t.mapId === mapId) {
          delete s[id];
          removed.push(t);
        }
      }
    });
    for (const t of removed) {
      unpublish(roomCode, t);
      events.emit('token:removed', { roomCode, tokenId: t.id });
    }
    for (const url of new Set(removed.map((t) => t.image).filter(Boolean))) releaseImage(roomCode, url);
  });

  rooms.onSync(({ socket, room, player }) => {
    const tokens = Object.values(all(room.code)).filter((t) => canSee(room.code, t, player));
    // All of a player's sockets share one "seen" set; a fresh sync resets it to what this socket now holds.
    if (filtered()) {
      const seen = seenSet(room.code, player.id);
      seen.clear();
      for (const t of tokens) seen.add(t.id);
    }
    socket.emit('tokens:state', { tokens });
    sweepImages(room.code);
  });

  rooms.onLeave(({ room, player }) => {
    seenByRoom.get(room.code)?.delete(player.id);
  });
}
