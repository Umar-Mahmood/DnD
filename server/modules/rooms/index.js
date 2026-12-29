// Rooms: create a game room (creator = GM), join by code, presence.
// The membership mechanics live in core (RoomManager); this module exposes
// them over HTTP and sockets.

export const order = 0; // load first: other modules assume rooms exist

// HTTP limits (core httpRateLimit, per client address; loopback is exempt and,
// behind a reverse proxy on loopback, req.ip is the real client):
//  - room creation is unauthenticated: 10 per hour
//  - room lookup by code: 60 per minute (slows down code guessing)
export const ROOM_CREATE_LIMIT = { windowMs: 60 * 60 * 1000, max: 10 };
export const ROOM_LOOKUP_LIMIT = { windowMs: 60 * 1000, max: 60 };

export function register({ app, rooms, validate, httpRateLimit }) {
  const createLimit = httpRateLimit({ name: 'room-create', key: 'ip', ...ROOM_CREATE_LIMIT, message: 'Too many new tables, try again later' });
  const lookupLimit = httpRateLimit({ name: 'room-lookup', key: 'ip', ...ROOM_LOOKUP_LIMIT });

  // Create a room. Returns the code and the GM's secret player key.
  app.post('/api/rooms', createLimit, (req, res) => {
    const body = validate.asObject(req.body);
    const { room, player, key } = rooms.createRoom({ name: body.roomName, gmName: body.playerName });
    res.status(201).json({ ok: true, room: rooms.publicRoom(room), me: player, key });
  });

  // Public room lookup (used by the landing page to validate a code).
  app.get('/api/rooms/:code', lookupLimit, (req, res) => {
    const room = rooms.requireRoom(req.params.code);
    rooms.checkJoin({ phase: 'lookup', room, player: null, socket: null, ip: req.ip ?? null, request: {} }); // F-061: bans look like 404
    res.json({ ok: true, room: rooms.publicRoom(room) });
  });

  // Join (or re-join) a room. A valid key resumes an identity incl. GM role.
  rooms.on('room:join', { room: false, rate: 2 }, ({ socket, data }) => {
    // The whole payload goes to join guards (F-061 reads `invite` and `approval`).
    const result = rooms.join(socket, data.code, data);
    return result.key ? result : { ...result, key: undefined };
  });

  // Client has initialised its modules and wants every module's snapshot.
  rooms.on('room:sync', { rate: 2 }, async ({ socket }) => {
    await rooms.sync(socket);
  });

  rooms.on('room:leave', { rate: 2 }, ({ socket }) => {
    rooms.leave(socket);
  });

  rooms.on('room:rename', { gm: true, rate: 2 }, ({ room, data }) => {
    rooms.renameRoom(room.code, data.name);
  });

  rooms.onSync(({ socket, room }) => {
    socket.emit('room:presence', rooms.presence(room.code));
  });
}
