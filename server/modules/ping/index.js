// Ping & laser pointer (F-003).
//
// Client -> server
//   ping:send   { x, y, focus? }      ripple at a map point; `focus` (GM only) pans everyone there
//   ping:laser  { points: [[x,y],...], end? }   a batch of laser-trail points while dragging
//   ping:color  { color }             choose your pointer colour
// Server -> client
//   ping:show   { x, y, by, name, color, focus }
//   ping:laser  { by, color, points, end }
//   ping:colors { [playerId]: '#rrggbb' }   resolved colour for every player in the room
//
// Pings and laser batches go to everyone *except* the sending socket: the
// sender draws its own feedback immediately, without waiting a round trip.
// A GM's ping or laser that a player cannot see (fog, or out of their sight on
// a scene with vision: services.visibility, QA O6/O11) is not sent to that
// player, except a focus ping, which deliberately pans everyone there.

/** Vivid, distinguishable pointer colours that read well on dark and parchment maps. */
export const PALETTE = ['#f3d77a', '#e5534b', '#4fb3e8', '#5fd08a', '#c77dff', '#ff9f43', '#ff6fb5', '#3fd6c6', '#a3e635', '#f8f4e8'];

const COORD_LIMIT = 1e5;
const PING_RATE = 5; // per player per second (AC: <= 5/sec/user), shared across that player's sockets
const MAX_LASER_POINTS = 40; // per batch; clients send ~20 batches/sec

/** Stable default colour for a player id (same hash as the client fallback). */
export function defaultColor(id) {
  let h = 0;
  for (const ch of String(id)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length];
}

export function register({ rooms, services, events, validate, UserError }) {
  const NS = 'ping';
  const buckets = new Map(); // `${code}:${playerId}` -> { tokens, at }
  events.on('room:deleted', ({ roomCode }) => {
    for (const k of buckets.keys()) if (k.startsWith(`${roomCode}:`)) buckets.delete(k);
  });

  /** Token bucket per player (not per socket), so extra tabs don't multiply the limit. */
  function allowPing(code, playerId) {
    const key = `${code}:${playerId}`;
    const now = Date.now();
    let b = buckets.get(key);
    if (!b) buckets.set(key, (b = { tokens: PING_RATE, at: now }));
    b.tokens = Math.min(PING_RATE, b.tokens + ((now - b.at) / 1000) * PING_RATE);
    b.at = now;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  const stored = (code) => rooms.getState(code, NS, null)?.colors ?? {};
  const colorOf = (code, playerId) => stored(code)[playerId] ?? defaultColor(playerId);

  function colorsFor(room) {
    const out = {};
    for (const id of room.players.keys()) out[id] = colorOf(room.code, id);
    return out;
  }

  const coord = (v, field) => validate.clampNumber(v, -COORD_LIMIT, COORD_LIMIT, { field });

  rooms.onSync(({ socket, room }) => socket.emit('ping:colors', colorsFor(room)));

  // Pings and lasers only reach players looking at the same scene (F-009), so a
  // GM prepping another scene never pings or pans the players' view.
  // `forPlayer(p)` (GM pings/lasers, QA O6/O11): what non-GM viewer `p` gets
  // instead of `data`; null = nothing. Omitted: everyone gets `data`.
  const toScene = (socket, room, player, event, data, forPlayer = null) => {
    const maps = services.maps;
    if (!maps?.emitToMap) return void socket.to(room.code).emit(event, data);
    const mapId = maps.viewOf(room.code, player);
    if (!forPlayer) return maps.emitToMap(room.code, mapId, event, data, { sender: socket, gms: 'viewing' });
    // GMs viewing the scene get everything; each player what they may see.
    const full = [];
    const alt = new Map(); // payload -> targets
    for (const id of new Set(room.members.values())) {
      const p = room.players.get(id);
      if (!p || maps.viewOf(room.code, p) !== mapId) continue;
      const out = rooms.isGM(p) ? data : forPlayer(p, mapId);
      if (out === data) full.push(`${room.code}:p:${id}`);
      else if (out) alt.set(out, [...(alt.get(out) ?? []), `${room.code}:p:${id}`]);
    }
    if (full.length) socket.to(full).emit(event, data);
    for (const [out, targets] of alt) socket.to(targets).emit(event, out);
  };
  /** Can non-GM `p` see every one of the GM's points on `mapId`? (fog + vision) */
  const seesAll = (code, p, mapId, points) =>
    !mapId || !services.visibility || points.every((pt) => services.visibility.pointVisibleTo(code, mapId, p, pt));

  rooms.onLeave(({ room, player }) => buckets.delete(`${room.code}:${player.id}`));

  rooms.on('ping:send', { rate: PING_RATE }, ({ socket, room, player, data }) => {
    const x = coord(data.x, 'x');
    const y = coord(data.y, 'y');
    const focus = validate.bool(data.focus);
    if (focus && !rooms.isGM(player)) throw new UserError('Only the GM can focus everyone’s view', 403);
    if (!allowPing(room.code, player.id)) throw new UserError('Easy there — too many pings', 429);
    const color = colorOf(room.code, player.id);
    const ping = { x, y, by: player.id, name: player.name, color, focus };
    // A GM ping a player cannot see stays away from them, unless it deliberately pans everyone there.
    const filter = rooms.isGM(player) && !focus ? (p, mapId) => (seesAll(room.code, p, mapId, [[x, y]]) ? ping : null) : null;
    toScene(socket, room, player, 'ping:show', ping, filter);
    return { color };
  });

  rooms.on('ping:laser', { rate: 30 }, ({ socket, room, player, data }) => {
    const raw = data.points ?? [];
    if (!Array.isArray(raw)) throw new UserError('points must be a list');
    const points = [];
    for (const p of raw.slice(0, MAX_LASER_POINTS)) {
      if (!Array.isArray(p) || p.length !== 2) throw new UserError('Invalid laser point');
      points.push([coord(p[0], 'x'), coord(p[1], 'y')]);
    }
    const end = validate.bool(data.end);
    if (!points.length && !end) return {};
    const batch = { by: player.id, color: colorOf(room.code, player.id), points, end };
    // A GM laser batch touching a spot a player cannot see only ends that player's trail
    // (no line across the fog or into the dark).
    const cut = { by: batch.by, color: batch.color, points: [], end: true };
    const filter = rooms.isGM(player) ? (p, mapId) => (seesAll(room.code, p, mapId, points) ? batch : cut) : null;
    toScene(socket, room, player, 'ping:laser', batch, filter);
    return {};
  });

  rooms.on('ping:color', { rate: 2 }, ({ room, player, data }) => {
    const color = validate.cleanColor(data.color, null);
    if (!color) throw new UserError('Pick a colour like #e5534b');
    rooms.mutate(room.code, NS, { colors: {} }, (state) => {
      state.colors ??= {};
      state.colors[player.id] = color;
    });
    rooms.emit(room.code, 'ping:colors', colorsFor(room));
    return { color };
  });
}
