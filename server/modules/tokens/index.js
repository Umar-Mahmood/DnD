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
// of war). The GM and the token's owner always see it. While any filter exists,
// token events are sent per player: a token that becomes visible arrives as
// token:added, one that becomes hidden as token:removed. Call
// services.tokens.refresh(code) when the outcome of a filter may have changed.

import crypto from 'node:crypto';

const NS = 'tokens';
const MAX_TOKENS = 500;
const MAX_TOKEN_IMAGE_BYTES = 5 * 1024 * 1024;
const COORD_LIMIT = 100000;

export function register({ app, rooms, uploads, events, services, validate, UserError }) {
  const all = (code) => rooms.getState(code, NS, null) ?? {};

  // ------------------------------------------------------------ visibility
  const filters = [];
  const seenByRoom = new Map(); // code -> Map(playerId -> Set(tokenId)) tokens each online player has been sent
  const seenSet = (code, playerId) => {
    let byPlayer = seenByRoom.get(code);
    if (!byPlayer) seenByRoom.set(code, (byPlayer = new Map()));
    let seen = byPlayer.get(playerId);
    if (!seen) byPlayer.set(playerId, (seen = new Set()));
    return seen;
  };
  const canSee = (code, token, player) =>
    player.role === 'gm' || token.ownerId === player.id || filters.every((f) => f(code, token, player));

  /** Send a token change ('added' | 'moved' | 'updated'), respecting visibility. `sender` is skipped for moves. */
  function publish(room, token, kind, sender = null) {
    const payload = kind === 'moved' ? { id: token.id, x: token.x, y: token.y } : token;
    if (!filters.length) {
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
        }
      } else if (seen.delete(token.id)) {
        target.emit('token:removed', { id: token.id });
      }
    }
  }

  function unpublish(code, id) {
    rooms.emit(code, 'token:removed', { id });
    for (const seen of seenByRoom.get(code)?.values() ?? []) seen.delete(id);
  }

  /** Re-check every token for every online player and send the differences. */
  function refresh(code) {
    const room = rooms.getRoom(code);
    if (!room || !filters.length) return;
    const tokens = Object.values(all(code));
    for (const playerId of new Set(room.members.values())) {
      const player = room.players.get(playerId);
      if (!player || player.role === 'gm') continue;
      const seen = seenSet(code, playerId);
      for (const token of tokens) {
        const visible = canSee(code, token, player);
        if (visible && !seen.has(token.id)) {
          seen.add(token.id);
          rooms.emitToPlayer(code, playerId, 'token:added', token);
        } else if (!visible && seen.delete(token.id)) {
          rooms.emitToPlayer(code, playerId, 'token:removed', { id: token.id });
        }
      }
    }
  }

  services.tokens = {
    addVisibilityFilter: (fn) => filters.push(fn),
    refresh,
    canSee: (code, token, player) => canSee(code, token, player),
  };

  const canControl = (player, token) => player.role === 'gm' || token.ownerId === player.id;

  const findToken = (code, id) => {
    const token = all(code)[validate.cleanId(id, 'token id')];
    if (!token) throw new UserError('Token not found', 404);
    return token;
  };

  const activeMapId = (code) => rooms.getState(code, 'maps', null)?.activeId ?? null;

  const cleanOwner = (room, ownerId) => {
    if (ownerId === null || ownerId === '') return null;
    const id = validate.cleanId(ownerId, 'owner');
    if (!room.players.has(id)) throw new UserError('Unknown player');
    return id;
  };

  // Token portrait upload (any member). multipart/form-data: file
  app.post(
    '/api/rooms/:code/token-images',
    rooms.httpAuth(),
    uploads.single({ field: 'file', maxBytes: MAX_TOKEN_IMAGE_BYTES }),
    async (req, res) => {
      const { url } = await uploads.saveImage(req.file);
      res.status(201).json({ ok: true, url });
    }
  );

  rooms.on('token:add', { rate: 5 }, ({ room, player, data }) => {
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
      mapId: activeMapId(room.code),
    };
    rooms.mutate(room.code, NS, {}, (s) => {
      s[token.id] = token;
    });
    publish(room, token, 'added');
    return { token };
  });

  // High-frequency: sent while dragging. Echo to everyone but the sender.
  rooms.on('token:move', { rate: 40 }, ({ socket, room, player, data }) => {
    const token = findToken(room.code, data.id);
    if (!canControl(player, token)) throw new UserError('You do not control that token', 403);
    token.x = validate.clampNumber(data.x, -COORD_LIMIT, COORD_LIMIT, { field: 'x' });
    token.y = validate.clampNumber(data.y, -COORD_LIMIT, COORD_LIMIT, { field: 'y' });
    rooms.setState(room.code, NS, all(room.code));
    publish(room, token, 'moved', socket);
  });

  rooms.on('token:update', { rate: 10 }, ({ room, player, data }) => {
    const token = findToken(room.code, data.id);
    if (!canControl(player, token)) throw new UserError('You do not control that token', 403);
    if ('name' in data) token.name = validate.cleanName(data.name, 'token name');
    if ('color' in data) token.color = validate.cleanColor(data.color, token.color);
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
    return { token };
  });

  rooms.on('token:remove', { rate: 10 }, ({ room, player, data }) => {
    const token = findToken(room.code, data.id);
    if (!canControl(player, token)) throw new UserError('You do not control that token', 403);
    rooms.mutate(room.code, NS, {}, (s) => {
      delete s[token.id];
    });
    unpublish(room.code, token.id);
    events.emit('token:removed', { roomCode: room.code, tokenId: token.id });
  });

  // Tokens on a deleted map go with it.
  events.on('map:removed', ({ roomCode, mapId }) => {
    const removed = [];
    rooms.mutate(roomCode, NS, {}, (s) => {
      for (const [id, t] of Object.entries(s)) {
        if (t.mapId === mapId) {
          delete s[id];
          removed.push(id);
        }
      }
    });
    for (const id of removed) {
      unpublish(roomCode, id);
      events.emit('token:removed', { roomCode, tokenId: id });
    }
  });

  rooms.onSync(({ socket, room, player }) => {
    const tokens = Object.values(all(room.code)).filter((t) => canSee(room.code, t, player));
    // All of a player's sockets share one "seen" set; a fresh sync resets it to what this socket now holds.
    if (filters.length) {
      const seen = seenSet(room.code, player.id);
      seen.clear();
      for (const t of tokens) seen.add(t.id);
    }
    socket.emit('tokens:state', { tokens });
  });

  rooms.onLeave(({ room, player }) => {
    seenByRoom.get(room.code)?.delete(player.id);
  });
}
