import crypto from 'node:crypto';
import { UserError, forbidden, notFound } from './errors.js';
import { asObject, cleanName, cleanRoomCode } from './validate.js';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
const CODE_LENGTH = 6;
export const MAX_PLAYERS_PER_ROOM = 100; // identities, online or not (bounds room:join spam)

const randomId = (prefix, bytes = 9) => prefix + crypto.randomBytes(bytes).toString('base64url');
const hashKey = (key) => crypto.createHash('sha256').update(String(key)).digest('hex');

function randomCode() {
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return code;
}

/**
 * RoomManager — the heart of the server.
 *
 *  - Rooms and their players are persisted in SQLite and cached in memory
 *    while anyone is connected.
 *  - Per-room feature state lives under a namespace (`getState`/`setState`/
 *    `mutate`). It is kept in memory and flushed to SQLite in the background
 *    (debounced), so high-frequency updates such as token drags are cheap.
 *  - Socket events are registered with `rooms.on(event, opts, handler)`. The
 *    core wraps every handler with payload validation, room membership and
 *    GM checks, rate limiting and uniform `{ ok, error }` acknowledgements.
 *  - `rooms.onSync(fn)` lets a module push its snapshot to a client that just
 *    (re)joined; `rooms.onLeave(fn)` fires when a player's last socket leaves.
 */
export class RoomManager {
  constructor({ db, io, log = console, flushIntervalMs = 1000, evictAfterMs = 10 * 60 * 1000 }) {
    this.db = db;
    this.io = io;
    this.log = log;
    this.evictAfterMs = evictAfterMs;
    this.cache = new Map(); // code -> room
    this.handlers = new Map(); // event -> { opts, fn }
    this.syncHooks = [];
    this.leaveHooks = [];

    this.stmt = {
      insertRoom: db.prepare('INSERT INTO rooms (code, name, created_at) VALUES (?, ?, ?)'),
      getRoom: db.prepare('SELECT code, name, created_at FROM rooms WHERE code = ?'),
      renameRoom: db.prepare('UPDATE rooms SET name = ? WHERE code = ?'),
      insertPlayer: db.prepare(
        'INSERT INTO room_players (id, room_code, key_hash, name, role, created_at, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ),
      playersByRoom: db.prepare('SELECT id, name, role FROM room_players WHERE room_code = ? ORDER BY created_at'),
      playerByKey: db.prepare('SELECT id FROM room_players WHERE room_code = ? AND key_hash = ?'),
      touchPlayer: db.prepare('UPDATE room_players SET name = ?, last_seen = ? WHERE id = ?'),
      stateByRoom: db.prepare('SELECT ns, json FROM room_state WHERE room_code = ?'),
      upsertState: db.prepare(
        `INSERT INTO room_state (room_code, ns, json, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(room_code, ns) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`
      ),
    };

    this.flushTimer = setInterval(() => this.flush(), flushIntervalMs);
    this.flushTimer.unref();
  }

  // ---------------------------------------------------------------- rooms

  /** Create a room; the creator becomes its GM. Returns { room, player, key }. */
  createRoom({ name, gmName }) {
    const roomName = cleanName(name, 'room name', 60);
    const playerName = cleanName(gmName, 'your name');
    let code;
    for (let attempt = 0; ; attempt++) {
      code = randomCode();
      if (!this.stmt.getRoom.get(code)) break;
      if (attempt > 20) throw new Error('Could not allocate room code');
    }
    this.stmt.insertRoom.run(code, roomName, Date.now());
    const room = this.getRoom(code);
    const { player, key } = this.#addPlayer(room, playerName, 'gm');
    return { room, player, key };
  }

  /** Returns the cached room (loading it from SQLite if needed) or null. */
  getRoom(code) {
    if (typeof code !== 'string') return null;
    const cached = this.cache.get(code);
    if (cached) return cached;
    const row = this.stmt.getRoom.get(code);
    if (!row) return null;
    const room = {
      code: row.code,
      name: row.name,
      createdAt: row.created_at,
      players: new Map(),
      members: new Map(), // socketId -> playerId
      state: new Map(),
      dirty: new Set(),
      evictTimer: null,
    };
    for (const p of this.stmt.playersByRoom.all(code)) room.players.set(p.id, { id: p.id, name: p.name, role: p.role });
    for (const s of this.stmt.stateByRoom.all(code)) {
      try {
        room.state.set(s.ns, JSON.parse(s.json));
      } catch (err) {
        this.log.error(`[rooms] corrupt state ${code}/${s.ns}:`, err.message);
      }
    }
    this.cache.set(code, room);
    return room;
  }

  /** Like getRoom but throws a 404 UserError. Accepts unnormalised codes. */
  requireRoom(code) {
    const room = this.getRoom(cleanRoomCode(code));
    if (!room) throw notFound('Room not found');
    return room;
  }

  renameRoom(code, name) {
    const room = this.requireRoom(code);
    room.name = cleanName(name, 'room name', 60);
    this.stmt.renameRoom.run(room.name, room.code);
    this.emit(room.code, 'room:updated', this.publicRoom(room));
    return room;
  }

  publicRoom(room) {
    return { code: room.code, name: room.name, createdAt: room.createdAt };
  }

  // -------------------------------------------------------------- players

  #addPlayer(room, name, role) {
    const key = crypto.randomBytes(24).toString('base64url');
    const player = { id: randomId('p_'), name, role };
    const now = Date.now();
    this.stmt.insertPlayer.run(player.id, room.code, hashKey(key), name, role, now, now);
    room.players.set(player.id, player);
    return { player, key };
  }

  /**
   * Display names are unique per room (case-insensitive): a newcomer called
   * like someone else becomes "Borin (2)". Otherwise a second "Borin" would
   * receive whispers meant for the first one and could pass for them in chat.
   */
  #uniqueName(room, name, selfId = null) {
    const taken = new Set();
    for (const p of room.players.values()) if (p.id !== selfId) taken.add(p.name.toLowerCase());
    if (!taken.has(name.toLowerCase())) return name;
    for (let n = 2; n < 1000; n++) {
      const suffix = ` (${n})`;
      const candidate = `${name.slice(0, 32 - suffix.length).trimEnd()}${suffix}`;
      if (!taken.has(candidate.toLowerCase())) return candidate;
    }
    return name;
  }

  /** Resolve a player from their secret key, or null. */
  authenticate(code, key) {
    if (typeof key !== 'string' || key.length < 16 || key.length > 128) return null;
    const room = this.getRoom(code);
    if (!room) return null;
    const row = this.stmt.playerByKey.get(room.code, hashKey(key));
    return row ? room.players.get(row.id) ?? null : null;
  }

  isGM(player) {
    return player?.role === 'gm';
  }

  /** All known players with an `online` flag. */
  presence(code) {
    const room = this.getRoom(code);
    if (!room) return [];
    const online = new Set(room.members.values());
    return [...room.players.values()].map((p) => ({ ...p, online: online.has(p.id) }));
  }

  // ---------------------------------------------------------------- state

  /** Read namespaced room state. Returns the live object — use mutate() to change it. */
  getState(code, ns, fallback = null) {
    const room = this.getRoom(code);
    if (!room) return fallback;
    return room.state.has(ns) ? room.state.get(ns) : fallback;
  }

  /** Replace namespaced room state; persisted asynchronously (or now with {immediate:true}). */
  setState(code, ns, value, { immediate = false } = {}) {
    const room = this.getRoom(code);
    if (!room) throw notFound('Room not found');
    room.state.set(ns, value);
    room.dirty.add(ns);
    if (immediate) this.flushRoom(room);
    return value;
  }

  /**
   * Mutate namespaced state in place: `fn(state)` may mutate the object and/or
   * return a replacement. `init` is used (deep-cloned) when no state exists.
   */
  mutate(code, ns, init, fn) {
    const room = this.getRoom(code);
    if (!room) throw notFound('Room not found');
    const current = room.state.has(ns) ? room.state.get(ns) : structuredClone(init);
    const returned = fn(current);
    return this.setState(code, ns, returned === undefined ? current : returned);
  }

  flushRoom(room) {
    if (!room.dirty.size) return;
    const now = Date.now();
    for (const ns of room.dirty) {
      try {
        this.stmt.upsertState.run(room.code, ns, JSON.stringify(room.state.get(ns) ?? null), now);
      } catch (err) {
        this.log.error(`[rooms] failed to persist ${room.code}/${ns}:`, err);
      }
    }
    room.dirty.clear();
  }

  flush() {
    for (const room of this.cache.values()) this.flushRoom(room);
  }

  close() {
    clearInterval(this.flushTimer);
    for (const room of this.cache.values()) clearTimeout(room.evictTimer);
    this.flush();
  }

  // --------------------------------------------------------------- events

  /**
   * Register a socket event handler for every connection.
   *
   * opts.room  (default true)  require the socket to have joined a room
   * opts.gm    (default false) require the GM role
   * opts.rate  (default 10)    max events/second per socket (burst = 2x)
   *
   * handler({ socket, io, room, player, data }) may return an object (merged
   * into the ack as `{ ok: true, ...result }`) or throw a UserError.
   */
  on(event, opts, fn) {
    if (typeof opts === 'function') [fn, opts] = [opts, {}];
    if (this.handlers.has(event)) throw new Error(`Socket event "${event}" registered twice`);
    this.handlers.set(event, { opts: { room: true, gm: false, rate: 10, ...opts }, fn });
  }

  /** fn({ socket, room, player }) — push initial state to a client that just joined. */
  onSync(fn) {
    this.syncHooks.push(fn);
  }

  /** fn({ room, player }) — a player's last socket left the room. */
  onLeave(fn) {
    this.leaveHooks.push(fn);
  }

  /** Called by the server for each new socket connection. */
  attachSocket(socket) {
    const buckets = new Map();
    const allow = (event, rate) => {
      const now = Date.now();
      let b = buckets.get(event);
      if (!b) buckets.set(event, (b = { tokens: rate * 2, at: now }));
      b.tokens = Math.min(rate * 2, b.tokens + ((now - b.at) / 1000) * rate);
      b.at = now;
      if (b.tokens < 1) return false;
      b.tokens -= 1;
      return true;
    };

    for (const [event, { opts, fn }] of this.handlers) {
      socket.on(event, async (data, ack) => {
        if (typeof data === 'function') [ack, data] = [data, undefined];
        const reply = typeof ack === 'function' ? ack : () => {};
        try {
          if (!allow(event, opts.rate)) throw new UserError('You are doing that too fast', 429);
          const ctx = { socket, io: this.io, data: asObject(data), room: null, player: null };
          if (opts.room) {
            const room = this.getRoom(socket.data.roomCode);
            const player = room?.players.get(socket.data.playerId);
            if (!room || !player) throw new UserError('Join a room first', 401);
            if (opts.gm && player.role !== 'gm') throw forbidden();
            ctx.room = room;
            ctx.player = player;
          }
          const result = await fn(ctx);
          reply({ ok: true, ...(result && typeof result === 'object' ? result : {}) });
        } catch (err) {
          if (err instanceof UserError) {
            reply({ ok: false, error: err.message });
          } else {
            this.log.error(`[socket] ${event} failed:`, err);
            reply({ ok: false, error: 'Internal error' });
          }
        }
      });
    }

    socket.on('disconnect', () => this.leave(socket));
  }

  /**
   * Put a socket into a room. With a valid `key` the socket resumes that
   * player's identity (and role); otherwise a new player is created and the
   * returned `key` must be stored by the client.
   */
  join(socket, code, { name, key }) {
    const room = this.requireRoom(code);
    const cleanedName = cleanName(name, 'your name');
    if (socket.data.roomCode) this.leave(socket);

    let player = this.authenticate(room.code, key);
    let newKey = null;
    if (!player) {
      if (room.players.size >= MAX_PLAYERS_PER_ROOM) throw new UserError('This table is full', 403);
      ({ player, key: newKey } = this.#addPlayer(room, this.#uniqueName(room, cleanedName), 'player'));
    } else {
      player.name = this.#uniqueName(room, cleanedName, player.id);
    }
    this.stmt.touchPlayer.run(player.name, Date.now(), player.id);

    clearTimeout(room.evictTimer);
    room.evictTimer = null;
    room.members.set(socket.id, player.id);
    socket.data.roomCode = room.code;
    socket.data.playerId = player.id;
    socket.join([room.code, `${room.code}:p:${player.id}`]);
    if (player.role === 'gm') socket.join(`${room.code}:gm`);

    this.emit(room.code, 'room:presence', this.presence(room.code));
    return { room: this.publicRoom(room), me: { ...player }, key: newKey, players: this.presence(room.code) };
  }

  /** Run every module's onSync hook for this socket. */
  async sync(socket) {
    const room = this.getRoom(socket.data.roomCode);
    const player = room?.players.get(socket.data.playerId);
    if (!room || !player) throw new UserError('Join a room first', 401);
    for (const hook of this.syncHooks) {
      try {
        await hook({ socket, room, player });
      } catch (err) {
        this.log.error('[rooms] sync hook failed:', err);
      }
    }
  }

  leave(socket) {
    const room = this.getRoom(socket.data.roomCode);
    const playerId = socket.data.playerId;
    socket.data.roomCode = null;
    socket.data.playerId = null;
    if (!room) return;
    socket.leave(room.code);
    socket.leave(`${room.code}:p:${playerId}`);
    socket.leave(`${room.code}:gm`);
    room.members.delete(socket.id);

    const stillOnline = [...room.members.values()].includes(playerId);
    const player = room.players.get(playerId);
    if (!stillOnline && player) {
      for (const hook of this.leaveHooks) {
        try {
          hook({ room, player });
        } catch (err) {
          this.log.error('[rooms] leave hook failed:', err);
        }
      }
    }
    this.emit(room.code, 'room:presence', this.presence(room.code));

    if (room.members.size === 0) {
      this.flushRoom(room);
      room.evictTimer = setTimeout(() => {
        if (room.members.size === 0) {
          this.flushRoom(room);
          this.cache.delete(room.code);
        }
      }, this.evictAfterMs);
      room.evictTimer.unref();
    }
  }

  // ------------------------------------------------------------- emitting

  /** Emit to everyone in the room. */
  emit(code, event, data) {
    this.io.to(code).emit(event, data);
  }

  /** Emit to every socket of one player. */
  emitToPlayer(code, playerId, event, data) {
    this.io.to(`${code}:p:${playerId}`).emit(event, data);
  }

  /** Emit to the GM(s) of a room. */
  emitToGM(code, event, data) {
    this.io.to(`${code}:gm`).emit(event, data);
  }

  // ----------------------------------------------------------------- http

  /**
   * Express middleware authenticating `X-Player-Key` against the room in
   * `req.params.code`. Sets req.room and req.player.
   */
  httpAuth({ gm = false } = {}) {
    return (req, _res, next) => {
      try {
        const room = this.requireRoom(req.params.code);
        const player = this.authenticate(room.code, req.get('x-player-key'));
        if (!player) throw new UserError('Not a member of this room', 401);
        if (gm && player.role !== 'gm') throw forbidden();
        req.room = room;
        req.player = player;
        next();
      } catch (err) {
        next(err);
      }
    };
  }
}
