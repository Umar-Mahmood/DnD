// Rooms: create a game room (creator = GM), join by code, presence.
// The membership mechanics live in core (RoomManager); this module exposes
// them over HTTP and sockets.

export const order = 0; // load first: other modules assume rooms exist

// Room creation is unauthenticated: limit it per client address (token bucket).
// Local requests (dev, tests) are not limited; behind a reverse proxy on
// loopback, req.ip is the real client address (trust proxy 'loopback').
const CREATE_PER_MINUTE = 10;
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export function register({ app, rooms, validate, UserError }) {
  const createBuckets = new Map(); // ip -> { tokens, at }
  function allowCreate(ip) {
    if (LOOPBACK.has(ip)) return true;
    const now = Date.now();
    if (createBuckets.size > 10000) createBuckets.clear(); // bounded memory
    const b = createBuckets.get(ip) ?? { tokens: CREATE_PER_MINUTE, at: now };
    b.tokens = Math.min(CREATE_PER_MINUTE, b.tokens + ((now - b.at) / 60000) * CREATE_PER_MINUTE);
    b.at = now;
    createBuckets.set(ip, b);
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  // Create a room. Returns the code and the GM's secret player key.
  app.post('/api/rooms', (req, res) => {
    if (!allowCreate(req.ip ?? '')) throw new UserError('Too many new tables, try again in a minute', 429);
    const body = validate.asObject(req.body);
    const { room, player, key } = rooms.createRoom({ name: body.roomName, gmName: body.playerName });
    res.status(201).json({ ok: true, room: rooms.publicRoom(room), me: player, key });
  });

  // Public room lookup (used by the landing page to validate a code).
  app.get('/api/rooms/:code', (req, res) => {
    const room = rooms.requireRoom(req.params.code);
    res.json({ ok: true, room: rooms.publicRoom(room) });
  });

  // Join (or re-join) a room. A valid key resumes an identity incl. GM role.
  rooms.on('room:join', { room: false, rate: 2 }, ({ socket, data }) => {
    const result = rooms.join(socket, data.code, { name: data.name, key: data.key });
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
