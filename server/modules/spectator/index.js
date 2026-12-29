// Spectator & stream mode (F-046).
//
// A spectator is a read-only viewer who joins with a secret link instead of a
// player key. Every spectator of a room shares ONE in-memory viewer identity
// `{ id: 's_…', role: 'spectator' }` (core `rooms.joinSpectator`), so all the
// per-player filtering that already exists (tokens/fog/layers/scenes/lighting,
// HP bars, initiative, chat visibility, sheets, journal, handouts) treats them
// as one player who owns nothing and is on the players' main scene. On top:
//
//   - core refuses every socket event a spectator sends unless it is marked
//     read-only (`rooms.allowSpectator`, below), and every non-GET HTTP call;
//   - chat never shows them a non-public message and they can't be whispered;
//   - lighting gives them party vision (what the players see together).
//
// Links: /table.html#watch=TOKEN (read-only table) and
//        /stream.html?…#watch=TOKEN (chrome-less OBS view). The token alone
// identifies the room, so a link does not spell out the room code.
//
// Storage: table spectator_invites (one row per link; `room_code` so
// rooms.deleteRoom drops them). The viewer id lives in room state `spectator`.
// Links are secrets and are deliberately not part of a campaign backup.
//
// Socket events
//   spectator:join          { token }                     (anyone, no room) -> { room, me, players }
//   spectator:invite:create { label?, max? }              (GM) -> { invite }
//   spectator:invite:update { id, label?, max? }          (GM)
//   spectator:invite:revoke { id }                        (GM) disconnects its spectators
//   spectator:kick          { sid }                       (GM) disconnect one spectator session
//   spectator:director      { on, x?, y?, w? }            (GM) drive the stream camera
// Server -> client
//   spectator:state   (GM)          { invites, sessions, director }
//   spectator:count   (players)     { count }
//   spectator:camera  (spectators)  { mode: 'director'|'off', x, y, w, mapId }
//   spectator:kicked  (spectator)   { reason }

import crypto from 'node:crypto';

export const order = 210; // after every module whose read-only events it allow-lists

export const MAX_INVITES = 10;
export const MAX_SPECTATORS = 50; // hard cap per link
const TOKEN_RE = /^[A-Za-z0-9_-]{24,64}$/;

/** Read-only socket events of other modules (each returns a per-viewer filtered view). */
export const READ_ONLY_EVENTS = [
  'audio:get', 'audio:time',
  'draw:get',
  'fog:get',
  'journal:get', 'journal:pins:get', 'journal:search',
  'lighting:get',
  'sheets:get',
];

export function register({ io, db, rooms, services, events, validate, UserError, log }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS spectator_invites (
      id TEXT PRIMARY KEY,
      room_code TEXT NOT NULL,
      token TEXT NOT NULL UNIQUE,
      label TEXT NOT NULL DEFAULT '',
      max INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS spectator_invites_room ON spectator_invites (room_code);
  `);
  const stmt = {
    byToken: db.prepare('SELECT id, room_code AS code, token, label, max, created_at AS createdAt FROM spectator_invites WHERE token = ?'),
    byRoom: db.prepare('SELECT id, token, label, max, created_at AS createdAt FROM spectator_invites WHERE room_code = ? ORDER BY created_at'),
    count: db.prepare('SELECT COUNT(*) AS n FROM spectator_invites WHERE room_code = ?'),
    insert: db.prepare('INSERT INTO spectator_invites (id, room_code, token, label, max, created_at) VALUES (?, ?, ?, ?, ?, ?)'),
    update: db.prepare('UPDATE spectator_invites SET label = ?, max = ? WHERE id = ? AND room_code = ?'),
    remove: db.prepare('DELETE FROM spectator_invites WHERE id = ? AND room_code = ?'),
  };

  rooms.allowSpectator(READ_ONLY_EVENTS);

  // ------------------------------------------------------------ in memory
  // code -> Map(socketId -> { sid, inviteId, since })
  const sessions = new Map();
  // code -> { on, x, y, w, mapId, by }
  const director = new Map();
  const roomSessions = (code) => {
    let m = sessions.get(code);
    if (!m) sessions.set(code, (m = new Map()));
    return m;
  };
  events.on('room:deleted', ({ roomCode }) => {
    sessions.delete(roomCode);
    director.delete(roomCode);
  });

  /** The room's shared spectator viewer id (stable, so per-viewer memory such as lighting's explored area is kept once). */
  function viewerId(code) {
    let id = rooms.getState(code, 'spectator', null)?.viewerId;
    if (typeof id !== 'string' || !/^s_[A-Za-z0-9_-]{6,40}$/.test(id)) {
      id = 's_' + crypto.randomBytes(9).toString('base64url');
      rooms.setState(code, 'spectator', { viewerId: id }, { immediate: true });
    }
    return id;
  }
  const viewerOf = (code) => ({ id: viewerId(code), name: 'Spectators', role: 'spectator' });

  /** Live spectator sessions (sockets still joined as the viewer). */
  function liveSessions(code) {
    const room = rooms.getRoom(code);
    const m = sessions.get(code);
    if (!room || !m) return [];
    const vid = rooms.getState(code, 'spectator', null)?.viewerId;
    for (const sockId of [...m.keys()]) if (room.members.get(sockId) !== vid) m.delete(sockId);
    return [...m.values()];
  }

  const publicInvite = (row) => ({ id: row.id, token: row.token, label: row.label, max: row.max, createdAt: Number(row.createdAt) });

  function gmState(code) {
    const live = liveSessions(code);
    const invites = stmt.byRoom.all(code).map((r) => ({ ...publicInvite(r), watching: live.filter((s) => s.inviteId === r.id).length }));
    return {
      invites,
      sessions: live.map((s) => ({ sid: s.sid, inviteId: s.inviteId, since: s.since })),
      director: !!director.get(code)?.on,
    };
  }

  function announce(code) {
    rooms.emitToGM(code, 'spectator:state', gmState(code));
    const count = liveSessions(code).length;
    const room = rooms.getRoom(code);
    if (!room) return;
    for (const pid of new Set(room.members.values())) {
      const p = room.players.get(pid);
      if (p && p.role === 'player') rooms.emitToPlayer(code, pid, 'spectator:count', { count });
    }
  }

  /** Disconnect spectator sockets matching `pred(session)`. */
  function disconnect(code, pred, reason) {
    const m = sessions.get(code);
    if (!m) return 0;
    let n = 0;
    for (const [sockId, s] of [...m]) {
      if (!pred(s)) continue;
      m.delete(sockId);
      const socket = io.sockets.sockets.get(sockId);
      if (!socket) continue;
      socket.emit('spectator:kicked', { reason });
      rooms.leave(socket);
      socket.disconnect(true);
      n++;
    }
    return n;
  }

  // ------------------------------------------------------ director camera
  /** Camera payload for the spectators: only while the GM looks at the spectators' scene. */
  function cameraFor(code) {
    const d = director.get(code);
    if (!d?.on) return { mode: 'off' };
    const spectatorScene = services.maps?.viewOf?.(code, viewerOf(code)) ?? null;
    if (d.mapId !== spectatorScene) return { mode: 'off', paused: true };
    return { mode: 'director', x: d.x, y: d.y, w: d.w, mapId: d.mapId };
  }
  const pushCamera = (code) => {
    const vid = rooms.getState(code, 'spectator', null)?.viewerId;
    if (vid) rooms.emitToPlayer(code, vid, 'spectator:camera', cameraFor(code));
  };

  // -------------------------------------------------------------- sockets
  rooms.on('spectator:join', { room: false, rate: 2 }, ({ socket, data }) => {
    const token = typeof data.token === 'string' ? data.token : '';
    const row = TOKEN_RE.test(token) ? stmt.byToken.get(token) : null;
    if (!row) throw new UserError('This spectator link is not valid any more', 404);
    const code = row.code;
    const live = liveSessions(code);
    const mine = sessions.get(code)?.get(socket.id);
    if (!mine && row.max > 0 && live.filter((s) => s.inviteId === row.id).length >= row.max) {
      throw new UserError('This stream link is full', 403);
    }
    const result = rooms.joinSpectator(socket, code, viewerOf(code));
    roomSessions(code).set(socket.id, { sid: mine?.sid ?? crypto.randomBytes(6).toString('base64url'), inviteId: row.id, since: mine?.since ?? Date.now() });
    if (!socket.virtual && !socket.data.spectatorHooked) {
      socket.data.spectatorHooked = true;
      // A later room:join (switching identity) or a disconnect ends the session.
      const done = () => setImmediate(() => {
        const c = socket.data.spectatorRoom;
        if (c) announce(c);
      });
      socket.on('disconnect', () => {
        const c = socket.data.spectatorRoom;
        sessions.get(c)?.delete(socket.id);
        done();
      });
      socket.on('room:join', done);
    }
    socket.data.spectatorRoom = code;
    announce(code);
    return result;
  });

  rooms.on('spectator:invite:create', { gm: true, rate: 2 }, ({ room, data }) => {
    if (stmt.count.get(room.code).n >= MAX_INVITES) throw new UserError(`At most ${MAX_INVITES} spectator links per table`);
    const label = validate.cleanString(data.label ?? '', { max: 40, allowEmpty: true, field: 'Label' });
    const max = data.max === undefined || data.max === null ? 0 : validate.clampInt(data.max, 0, MAX_SPECTATORS, { field: 'Spectator limit' });
    const row = { id: 'sv_' + crypto.randomBytes(6).toString('base64url'), token: crypto.randomBytes(24).toString('base64url'), label, max, createdAt: Date.now() };
    stmt.insert.run(row.id, room.code, row.token, row.label, row.max, row.createdAt);
    announce(room.code);
    return { invite: publicInvite(row) };
  });

  rooms.on('spectator:invite:update', { gm: true, rate: 4 }, ({ room, data }) => {
    const id = validate.cleanId(data.id, 'link');
    const row = stmt.byRoom.all(room.code).find((r) => r.id === id);
    if (!row) throw new UserError('That spectator link no longer exists', 404);
    const label = data.label === undefined ? row.label : validate.cleanString(data.label, { max: 40, allowEmpty: true, field: 'Label' });
    const max = data.max === undefined ? row.max : validate.clampInt(data.max ?? 0, 0, MAX_SPECTATORS, { field: 'Spectator limit' });
    stmt.update.run(label, max, id, room.code);
    announce(room.code);
  });

  rooms.on('spectator:invite:revoke', { gm: true, rate: 4 }, ({ room, data }) => {
    const id = validate.cleanId(data.id, 'link');
    if (!stmt.remove.run(id, room.code).changes) throw new UserError('That spectator link no longer exists', 404);
    const kicked = disconnect(room.code, (s) => s.inviteId === id, 'The GM closed this spectator link.');
    announce(room.code);
    return { kicked };
  });

  rooms.on('spectator:kick', { gm: true, rate: 6 }, ({ room, data }) => {
    const sid = validate.cleanString(data.sid, { max: 20, field: 'Session' });
    const kicked = disconnect(room.code, (s) => s.sid === sid, 'The GM removed you from the audience.');
    if (!kicked) throw new UserError('That spectator has already left', 404);
    announce(room.code);
  });

  rooms.on('spectator:director', { gm: true, rate: 20 }, ({ room, player, data }) => {
    const code = room.code;
    const on = validate.bool(data.on);
    const was = !!director.get(code)?.on;
    if (!on) {
      director.delete(code);
    } else {
      const x = validate.clampNumber(data.x, -1e6, 1e6, { field: 'x' });
      const y = validate.clampNumber(data.y, -1e6, 1e6, { field: 'y' });
      const w = validate.clampNumber(data.w, 10, 1e6, { field: 'w' });
      director.set(code, { on: true, x, y, w, mapId: services.maps?.viewOf?.(code, player) ?? null, by: player.id });
    }
    pushCamera(code);
    if (was !== on) rooms.emitToGM(code, 'spectator:state', gmState(code));
  });

  rooms.onSync(({ socket, room, player }) => {
    if (player.role === 'gm') socket.emit('spectator:state', gmState(room.code));
    else if (player.role === 'spectator') socket.emit('spectator:camera', cameraFor(room.code));
    else socket.emit('spectator:count', { count: liveSessions(room.code).length });
  });

  // HTTP: a spectator token works as X-Player-Key for read-only routes (handout images…).
  rooms.addKeyResolver((room, key) => {
    if (!TOKEN_RE.test(key)) return null;
    const row = stmt.byToken.get(key);
    return row && row.code === room.code ? viewerOf(room.code) : null;
  });

  // Links are secrets and spectator sessions are live state: nothing to back up (on purpose).
  services.backup?.register?.('spectator', { version: 1, order: 99, export: () => null, import: () => {} });

  services.spectator = {
    viewerId,
    sessions: (code) => liveSessions(code).map((s) => ({ ...s })),
    camera: cameraFor,
  };
  log.debug?.('[spectator] ready');
}
