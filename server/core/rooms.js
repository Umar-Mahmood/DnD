import crypto from 'node:crypto';
import { UserError, forbidden, notFound } from './errors.js';
import { asObject, cleanName, cleanRoomCode } from './validate.js';
import { FILE_TOKEN_RE } from './uploads.js';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
const CODE_LENGTH = 6;
export const MAX_PLAYERS_PER_ROOM = 100; // identities, online or not (bounds room:join spam)
/** Read-only viewer role (F-046). Spectators live in memory only, never in room_players. */
export const SPECTATOR = 'spectator';
const SPECTATOR_DENIED = 'Spectators can only watch';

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
const REPLAY_TTL_MS = 10 * 60 * 1000;
const REPLAY_MAX = 5000;

export class RoomManager {
  constructor({ db, io, events = null, log = console, flushIntervalMs = 1000, evictAfterMs = 10 * 60 * 1000 }) {
    this.db = db;
    this.io = io;
    this.events = events; // server-side domain events ('room:deleted')
    this.log = log;
    this.evictAfterMs = evictAfterMs;
    this.cache = new Map(); // code -> room
    this.handlers = new Map(); // event -> { opts, fn }
    this.syncHooks = [];
    this.leaveHooks = [];
    // F-046: socket events a spectator may call (read-only), and resolvers that
    // turn an X-Player-Key that is not a player key (a spectator token) into a viewer.
    this.spectatorEvents = new Set(['room:sync', 'room:leave']);
    this.keyResolvers = [];
    this.joinGuards = []; // F-061: fn(ctx) may throw to refuse a join or a room lookup
    // F-053: idempotency keys. A request carrying `_rid` (client retries after a lost
    // ack) gets the first call's ack again instead of running twice.
    this.replays = new Map(); // `${room}|${player}|${event}|${rid}` -> { at, ack: Promise }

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
      setKeyHash: db.prepare('UPDATE room_players SET key_hash = ? WHERE id = ? AND room_code = ?'),
      setRole: db.prepare('UPDATE room_players SET role = ? WHERE id = ? AND room_code = ?'),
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

  /** Rooms currently held in memory (someone is or was recently connected). Read-only use. */
  loadedRooms() {
    return [...this.cache.values()];
  }

  /**
   * Delete a room and everything it owns: its rows in every table with a
   * `room_code` column (core and module tables), its room state and players.
   * Connected sockets are disconnected. Returns false (and does nothing) when
   * someone is connected, unless `force`.
   *
   * Emits the domain event 'room:deleted' { roomCode, files } where `files`
   * are the upload / private file names the room's data mentioned; the
   * housekeeping module deletes those that nothing else references. Modules
   * that keep per-room data in memory must drop it on this event.
   */
  deleteRoom(code, { force = false } = {}) {
    if (typeof code !== 'string' || !/^[A-Z0-9]{4,12}$/.test(code)) return false;
    const room = this.cache.get(code) ?? null;
    if (room && room.members.size && !force) return false;

    const files = new Set();
    const scan = (value) => {
      if (typeof value === 'string') for (const m of value.matchAll(FILE_TOKEN_RE)) files.add(m[0]);
    };
    if (room) for (const value of room.state.values()) scan(JSON.stringify(value));

    // Leave memory first, so disconnect/leave hooks cannot flush state back.
    if (room) {
      clearTimeout(room.evictTimer);
      room.dirty.clear();
      this.cache.delete(code);
      for (const socketId of room.members.keys()) {
        const socket = this.io.sockets.sockets.get(socketId);
        if (!socket) continue;
        socket.data.roomCode = null;
        socket.data.playerId = null;
        socket.emit('room:deleted', { code });
        socket.disconnect(true);
      }
      room.members.clear();
    }

    this.db.exec('BEGIN');
    try {
      for (const table of this.#roomTables()) {
        for (const row of this.db.prepare(`SELECT * FROM "${table}" WHERE room_code = ?`).iterate(code)) for (const v of Object.values(row)) scan(v);
        this.db.prepare(`DELETE FROM "${table}" WHERE room_code = ?`).run(code);
      }
      this.db.prepare('DELETE FROM rooms WHERE code = ?').run(code);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    this.events?.emit('room:deleted', { roomCode: code, files: [...files] });
    return true;
  }

  /** Tables (module tables included, created lazily) that hold per-room rows in `room_code`. */
  #roomTables() {
    const names = this.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name);
    return names.filter((n) => /^[A-Za-z0-9_]+$/.test(n) && this.db.prepare(`PRAGMA table_info("${n}")`).all().some((c) => c.name === 'room_code'));
  }

  /**
   * Run another module's socket handler as `player`, with the same payload,
   * room and GM checks a client gets (no rate limit). Used by seeding and
   * restore code (onboarding, backup) so their data passes normal validation.
   * Returns the handler's result object; throws its UserError.
   *
   * The handler gets a virtual socket: `socket.emit` (a reply to the sender)
   * goes nowhere, and `socket.to(room)` broadcasts to everyone in it.
   */
  async invoke(event, room, player, data = {}) {
    const h = this.handlers.get(event);
    if (!h) throw new Error(`Socket event "${event}" is not registered`);
    if (typeof room === 'string') room = this.requireRoom(room);
    if (h.opts.room) {
      if (!room || !player || !room.players.has(player.id)) throw new UserError('Join a room first', 401);
      player = room.players.get(player.id);
      if (player.role === SPECTATOR && !this.spectatorMay(event, h.opts)) throw new UserError(SPECTATOR_DENIED, 403);
      if (h.opts.gm && player.role !== 'gm') throw forbidden();
    }
    const io = this.io;
    const socket = {
      id: `virtual:${player?.id ?? 'server'}`,
      virtual: true,
      data: { roomCode: room?.code ?? null, playerId: player?.id ?? null },
      rooms: new Set(),
      emit() {},
      to: (target) => io.to(target),
      join() {},
      leave() {},
    };
    const result = await h.fn({ socket, io, room: room ?? null, player: player ?? null, data: asObject(data) });
    return result && typeof result === 'object' ? result : {};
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

  /**
   * Add a player identity nobody can log into yet (e.g. a restored player's
   * seat): call `resetPlayerKey` to issue the key. The name is made unique.
   */
  addSeat(code, name, { role = 'player' } = {}) {
    const room = this.requireRoom(code);
    if (role !== 'player' && role !== 'gm') throw new Error('addSeat: invalid role');
    if (room.players.size >= MAX_PLAYERS_PER_ROOM) throw new UserError('This table is full', 403);
    let clean;
    try {
      clean = cleanName(name, 'player name');
    } catch {
      clean = role === 'gm' ? 'Game Master' : 'Player';
    }
    return this.#addPlayer(room, this.#uniqueName(room, clean), role).player;
  }

  /** Issue a fresh secret key for a player (the old one stops working). Returns the key. */
  resetPlayerKey(code, playerId) {
    const room = this.requireRoom(code);
    if (!room.players.has(playerId)) throw notFound('Player not found');
    const key = crypto.randomBytes(24).toString('base64url');
    this.stmt.setKeyHash.run(hashKey(key), playerId, room.code);
    return key;
  }

  /**
   * Change a player's role ('player' | 'gm') (F-061 co-GM). Connected sockets
   * join or leave the GM channel at once; presence is re-sent. Emits the domain
   * event 'player:role' { roomCode, playerId, role }. Clients build GM UI at
   * start-up, so the caller should tell that player's client to reload.
   */
  setRole(code, playerId, role) {
    const room = this.requireRoom(code);
    const player = room.players.get(playerId);
    if (!player || player.role === SPECTATOR) throw notFound('Player not found');
    if (role !== 'player' && role !== 'gm') throw new Error('setRole: invalid role');
    if (player.role === role) return player;
    this.stmt.setRole.run(role, playerId, room.code);
    player.role = role;
    for (const [socketId, pid] of room.members) {
      if (pid !== playerId) continue;
      const socket = this.io.sockets.sockets.get(socketId);
      if (role === 'gm') socket?.join(`${room.code}:gm`);
      else socket?.leave(`${room.code}:gm`);
    }
    this.emit(room.code, 'room:presence', this.presence(room.code));
    this.events?.emit('player:role', { roomCode: room.code, playerId, role });
    return player;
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

  isSpectator(player) {
    return player?.role === SPECTATOR;
  }

  /** All known players with an `online` flag. Spectators are not players and are not listed. */
  presence(code) {
    const room = this.getRoom(code);
    if (!room) return [];
    const online = new Set(room.members.values());
    return [...room.players.values()].filter((p) => p.role !== SPECTATOR).map((p) => ({ ...p, online: online.has(p.id) }));
  }

  // ----------------------------------------------------------- spectators (F-046)

  /** Mark socket events as safe (read-only) for spectators. Everything else is refused centrally. */
  allowSpectator(...events) {
    for (const e of events.flat()) this.spectatorEvents.add(e);
  }

  spectatorMay(event, opts = this.handlers.get(event)?.opts) {
    return opts?.spectator === true || this.spectatorEvents.has(event);
  }

  /**
   * F-061: `fn({ phase, room, player, socket, ip, request })` runs before every
   * `room:join` (phase 'join') and public room lookup (phase 'lookup') and may
   * throw a UserError to refuse it. `room` is null for an unknown code (so a
   * guard can count guesses), `player` is the identity a valid key resumes
   * (null: a new player would be created), `request` the raw join payload.
   */
  addJoinGuard(fn) {
    this.joinGuards.push(fn);
  }

  checkJoin(ctx) {
    for (const guard of this.joinGuards) guard(ctx);
  }

  /** fn(room, key) -> viewer | null, consulted by httpAuth when the key is not a player key. */
  addKeyResolver(fn) {
    this.keyResolvers.push(fn);
  }

  /**
   * Put a socket into a room as a read-only spectator. All spectators of a
   * room share one in-memory viewer identity `{ id, name, role: 'spectator' }`
   * (so per-player filtering treats them as one player with no tokens); it is
   * never written to room_players and disappears when its last socket leaves.
   */
  joinSpectator(socket, code, { id, name = 'Spectators' }) {
    const room = this.requireRoom(code);
    if (typeof id !== 'string' || !/^s_[A-Za-z0-9_-]{6,40}$/.test(id)) throw new Error('joinSpectator: invalid id');
    if (socket.data.roomCode) this.leave(socket);
    let viewer = room.players.get(id);
    if (viewer && viewer.role !== SPECTATOR) throw new Error('joinSpectator: id belongs to a player');
    if (!viewer) room.players.set(id, (viewer = { id, name, role: SPECTATOR }));
    clearTimeout(room.evictTimer);
    room.evictTimer = null;
    room.members.set(socket.id, id);
    socket.data.roomCode = room.code;
    socket.data.playerId = id;
    socket.join([room.code, `${room.code}:p:${id}`]);
    return { room: this.publicRoom(room), me: { ...viewer }, players: this.presence(room.code) };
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
    this.closed = true;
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
   * opts.spectator (default false) read-only: spectators may call it (F-046).
   *            Every other room event is refused for spectators here, centrally.
   *
   * handler({ socket, io, room, player, data }) may return an object (merged
   * into the ack as `{ ok: true, ...result }`) or throw a UserError.
   */
  on(event, opts, fn) {
    if (typeof opts === 'function') [fn, opts] = [opts, {}];
    if (this.handlers.has(event)) throw new Error(`Socket event "${event}" registered twice`);
    this.handlers.set(event, { opts: { room: true, gm: false, rate: 10, ...opts }, fn });
  }

  /** Is a socket event registered (by any module)? */
  hasHandler(event) {
    return this.handlers.has(event);
  }

  /** fn({ socket, room, player }) — push initial state to a client that just joined. */
  onSync(fn) {
    this.syncHooks.push(fn);
  }

  /** fn({ room, player }) — a player's last socket left the room. */
  onLeave(fn) {
    this.leaveHooks.push(fn);
  }

  /** Run a handler and turn its result or error into an ack object. */
  async #run(event, fn, ctx) {
    try {
      const result = await fn(ctx);
      return { ok: true, ...(result && typeof result === 'object' ? result : {}) };
    } catch (err) {
      if (err instanceof UserError) return { ok: false, error: err.message, ...(typeof err.code === 'string' ? { code: err.code } : {}) };
      this.log.error(`[socket] ${event} failed:`, err);
      return { ok: false, error: 'Internal error' };
    }
  }

  /** F-053: the first ack for an idempotency key is replayed for 10 minutes. */
  #once(key, run) {
    const now = Date.now();
    const hit = this.replays.get(key);
    if (hit && now - hit.at < REPLAY_TTL_MS) return hit.ack;
    if (this.replays.size >= REPLAY_MAX) {
      for (const [k, v] of this.replays) {
        if (this.replays.size < REPLAY_MAX && now - v.at < REPLAY_TTL_MS) break;
        this.replays.delete(k); // oldest first (Map keeps insertion order)
      }
    }
    const ack = run();
    this.replays.set(key, { at: now, ack });
    return ack;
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
          const rid = ctx.data._rid;
          if (rid !== undefined) {
            ctx.data = { ...ctx.data };
            delete ctx.data._rid;
          }
          if (opts.room) {
            const room = this.getRoom(socket.data.roomCode);
            const player = room?.players.get(socket.data.playerId);
            if (!room || !player) throw new UserError('Join a room first', 401);
            if (player.role === SPECTATOR && !this.spectatorMay(event, opts)) throw new UserError(SPECTATOR_DENIED, 403);
            if (opts.gm && player.role !== 'gm') throw forbidden();
            ctx.room = room;
            ctx.player = player;
          }
          if (typeof rid === 'string' && /^[A-Za-z0-9_-]{6,40}$/.test(rid)) {
            const key = `${ctx.room?.code ?? ''}|${ctx.player?.id ?? socket.id}|${event}|${rid}`;
            return reply(await this.#once(key, () => this.#run(event, fn, ctx)));
          }
          reply(await this.#run(event, fn, ctx));
        } catch (err) {
          if (err instanceof UserError) {
            reply({ ok: false, error: err.message, ...(typeof err.code === 'string' ? { code: err.code } : {}) });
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
  join(socket, code, request = {}) {
    const { name, key } = request;
    const room = this.getRoom(cleanRoomCode(code));
    let player = room ? this.authenticate(room.code, key) : null;
    this.checkJoin({ phase: 'join', room, player, socket, ip: socket.data?.ip ?? null, request });
    if (!room) throw notFound('Room not found');
    // A known seat may rejoin without a name (seat links): it keeps its own (QA2).
    const cleanedName = player && (name === undefined || name === null || name === '') ? player.name : cleanName(name, 'your name');
    if (socket.data.roomCode) this.leave(socket);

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
    if (player?.role === SPECTATOR) {
      if (!stillOnline) room.players.delete(playerId); // spectators are not in presence: nothing to announce
    } else this.emit(room.code, 'room:presence', this.presence(room.code));

    if (room.members.size === 0) {
      this.flushRoom(room);
      if (this.closed) return; // shutting down: the final flush follows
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
        const key = req.get('x-player-key');
        let player = this.authenticate(room.code, key);
        if (!player && typeof key === 'string' && key.length >= 16 && key.length <= 128) {
          for (const resolve of this.keyResolvers) if ((player = resolve(room, key) ?? null)) break;
        }
        if (!player) throw new UserError('Not a member of this room', 401);
        if (gm && player.role !== 'gm') throw forbidden();
        // Spectators are read-only on HTTP too: no writes or uploads, whatever the route.
        if (player.role === SPECTATOR && req.method !== 'GET' && req.method !== 'HEAD') throw new UserError(SPECTATOR_DENIED, 403);
        req.room = room;
        req.player = player;
        next();
      } catch (err) {
        next(err);
      }
    };
  }
}
