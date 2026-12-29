// Room security (F-061): join policy, join approval, invite links, kick, ban, co-GMs.
//
// Join policy (room state `roomsecurity.policy`):
//   open      anyone with the room code gets a seat (the default, as before F-061)
//   approval  a newcomer waits in a lobby until a GM approves (`roomsecurity:knock`)
//   locked    no new seats at all
// Existing seats (a valid player key) always rejoin, whatever the policy; GMs are
// never blocked. A player invite link (`/?code=CODE#invite=TOKEN`) skips approval
// AND the lock: when the policy is not open, the bare room code is not enough.
//
// Everything is enforced in one core join guard (`rooms.addJoinGuard`), which runs
// before `room:join` creates a player and before the public room lookup:
//   - join attempts that would create a seat (or name an unknown room) are rate
//     limited per client address (loopback exempt, like every IP limit here);
//   - banned visitors (by account, or by salted IP hash when the GM chose that)
//     get exactly the answer an unknown room code gets: 404 "Room not found".
//
// Kick: the player's sockets are disconnected; the seat is kept and may rejoin
// after KICK_COOLDOWN_MS. Ban: the seat's key is reset (core resetPlayerKey), its
// account link is removed (services.accounts.unlinkSeat) and new seats from the
// same account / IP hash are refused. Unban drops the record; the GM can then hand
// the seat out again with a fresh seat link (`roomsecurity:seatlink`).
//
// Roles: every GM can approve, invite, kick/ban players and add co-GMs. The room
// owner (the first GM, or whoever ownership was transferred to) alone can demote,
// kick or transfer ownership, so a co-GM cannot take the table over.
//
// Storage: room state `roomsecurity` { policy, ownerId, bans: [...] }; invite links
// in table `roomsecurity_invites` (room_code, so rooms.deleteRoom drops them).
// Pending requests, approval tickets, kick cooldowns and last-seen IP hashes are in
// memory only. The IP salt is `<dataDir>/roomsecurity/salt.key` (or ROOMSECURITY_SALT).
// Backups carry the policy and bans (mapped to restored seats), never invite tokens,
// IP hashes or account ids.
//
// Socket events (GM unless marked)
//   roomsecurity:get                                   -> { state }
//   roomsecurity:policy      { policy }
//   roomsecurity:invite:create { label?, maxUses?, expiresMin? } -> { invite } (with token)
//   roomsecurity:invite:revoke { id }
//   roomsecurity:decide      { id, approve }            answer a waiting newcomer
//   roomsecurity:kick        { playerId }
//   roomsecurity:ban         { playerId, ip? }
//   roomsecurity:unban       { id }
//   roomsecurity:seatlink    { playerId }               -> { link } (new key; old one stops working)
//   roomsecurity:promote     { playerId }               player -> co-GM
//   roomsecurity:demote      { playerId }               (owner) co-GM -> player
//   roomsecurity:transfer    { playerId }               (owner) make someone else the owner
//   roomsecurity:knock       { code, name }    (anyone, no room) -> { policy, requestId?, gmOnline? }
//   roomsecurity:cancel      {}                (anyone, no room) withdraw this socket's request
// Server -> client
//   roomsecurity:state     (GMs)        the GM view (policy, invites, bans, requests, owner)
//   roomsecurity:request   (GMs)        { id, name } a newcomer is waiting (toast)
//   roomsecurity:decision  (newcomer)   { approved, ticket? } -> room:join { approval: ticket }
//   roomsecurity:removed   (player)     { kind: 'kick'|'ban' } just before the disconnect
//   roomsecurity:role      (player)     { role } the client reloads to rebuild its UI
// HTTP
//   POST /api/roomsecurity/access { code, key?, invite? } -> { policy, seat, invite: 'valid'|'invalid'|null }

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRateLimiter, LOOPBACK } from '../../core/ratelimit.js';

export const order = 6; // after accounts (5), before feature modules

export const POLICIES = ['open', 'approval', 'locked'];
export const NS = 'roomsecurity';
export const MAX_INVITES = 20;
export const MAX_BANS = 200;
export const MAX_PENDING = 20; // newcomers waiting per room
export const MAX_INVITE_USES = 100;
export const MAX_INVITE_MINUTES = 60 * 24 * 30; // 30 days
export const KICK_COOLDOWN_MS = 60_000;
export const DENY_COOLDOWN_MS = 2 * 60_000;
export const TICKET_TTL_MS = 5 * 60_000;
// Join attempts that would create a seat or name an unknown room, per client address.
export const JOIN_LIMIT = { windowMs: 60_000, max: 20 };
export const ACCESS_LIMIT = { windowMs: 60_000, max: 30 };

const TOKEN_RE = /^[A-Za-z0-9_-]{24,64}$/;
const DENIED = 'join_denied'; // ack code: the table page shows the message as final
const randomToken = () => crypto.randomBytes(24).toString('base64url');
const randomId = (p) => p + crypto.randomBytes(8).toString('base64url');

/** IPv4-mapped addresses become IPv4; IPv6 is reduced to its /64 (one household or host). */
export function normalizeIp(ip) {
  if (typeof ip !== 'string' || !ip) return null;
  let a = ip.trim().toLowerCase();
  if (a.startsWith('::ffff:') && a.includes('.')) a = a.slice(7);
  if (!a.includes(':')) return a;
  const [head, tail = ''] = a.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const full = a.includes('::') ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right] : left;
  return full.slice(0, 4).map((h) => h.replace(/^0+(?=.)/, '')).join(':') + '::/64';
}

export function register({ app, io, db, rooms, services, events, validate, UserError, httpRateLimit, config, log }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS roomsecurity_invites (
      id TEXT PRIMARY KEY,
      room_code TEXT NOT NULL,
      token TEXT NOT NULL UNIQUE,
      label TEXT NOT NULL DEFAULT '',
      max_uses INTEGER NOT NULL DEFAULT 0,
      uses INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS roomsecurity_invites_room ON roomsecurity_invites (room_code);
  `);
  const stmt = {
    byRoom: db.prepare('SELECT * FROM roomsecurity_invites WHERE room_code = ? ORDER BY created_at'),
    count: db.prepare('SELECT COUNT(*) AS n FROM roomsecurity_invites WHERE room_code = ?'),
    insert: db.prepare('INSERT INTO roomsecurity_invites (id, room_code, token, label, max_uses, uses, expires_at, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)'),
    remove: db.prepare('DELETE FROM roomsecurity_invites WHERE id = ? AND room_code = ?'),
    valid: db.prepare('SELECT id FROM roomsecurity_invites WHERE room_code = ? AND token = ? AND (max_uses = 0 OR uses < max_uses) AND (expires_at = 0 OR expires_at > ?)'),
    use: db.prepare('UPDATE roomsecurity_invites SET uses = uses + 1 WHERE room_code = ? AND token = ? AND (max_uses = 0 OR uses < max_uses) AND (expires_at = 0 OR expires_at > ?)'),
    prune: db.prepare('DELETE FROM roomsecurity_invites WHERE room_code = ? AND ((expires_at > 0 AND expires_at <= ?) OR (max_uses > 0 AND uses >= max_uses))'),
  };

  // ------------------------------------------------------------ IP hashing
  const salt = loadSalt();
  function loadSalt() {
    if (process.env.ROOMSECURITY_SALT) return process.env.ROOMSECURITY_SALT;
    const dir = path.join(config.dataDir, 'roomsecurity');
    const file = path.join(dir, 'salt.key');
    try {
      return fs.readFileSync(file, 'utf8').trim();
    } catch {
      const s = crypto.randomBytes(32).toString('base64url');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, s, { mode: 0o600 });
      return s;
    }
  }
  const hashIp = (ip) => {
    const n = normalizeIp(ip);
    return n ? crypto.createHmac('sha256', salt).update(n).digest('base64url').slice(0, 22) : null;
  };
  const isLocal = (ip) => !ip || LOOPBACK.has(ip);

  // ------------------------------------------------------------ in memory
  const joinLimiter = createRateLimiter(JOIN_LIMIT);
  const requests = new Map(); // code -> Map(id -> { id, socketId, name, ipHash, local, at })
  const tickets = new Map(); // code -> Map(ticket -> { name, until })
  const kicked = new Map(); // code -> Map(playerId -> until)
  const lastIp = new Map(); // code -> Map(playerId -> ipHash)
  const denied = new Map(); // `${code}:${ipHash}` -> until
  const sub = (m, code) => {
    let x = m.get(code);
    if (!x) m.set(code, (x = new Map()));
    return x;
  };
  events.on('room:deleted', ({ roomCode }) => {
    for (const m of [requests, tickets, kicked, lastIp]) m.delete(roomCode);
    for (const k of denied.keys()) if (k.startsWith(`${roomCode}:`)) denied.delete(k);
  });

  // ------------------------------------------------------------ state
  const state = (code) => {
    const s = rooms.getState(code, NS, null) ?? {};
    return { policy: POLICIES.includes(s.policy) ? s.policy : 'open', ownerId: s.ownerId ?? null, bans: Array.isArray(s.bans) ? s.bans : [] };
  };
  const save = (code, s) => rooms.setState(code, NS, { policy: s.policy, ownerId: s.ownerId, bans: s.bans }, { immediate: true });

  /** The room owner: the stored owner while they are a GM, else the first GM seat. */
  function ownerOf(room) {
    const id = state(room.code).ownerId;
    if (id && room.players.get(id)?.role === 'gm') return id;
    for (const p of room.players.values()) if (p.role === 'gm') return p.id;
    return null;
  }

  const bannedSeat = (s, playerId) => s.bans.some((b) => b.playerId === playerId);
  const bannedVisitor = (s, { ipHash, accountId }) => s.bans.some((b) => (ipHash && b.ipHash === ipHash) || (accountId && b.accountId === accountId));

  function accountOf(socket) {
    if (!socket || socket.virtual || typeof services.accounts?.fromRequest !== 'function') return null;
    const headers = socket.handshake?.headers ?? {};
    try {
      return services.accounts.fromRequest({ get: (h) => headers[String(h).toLowerCase()] })?.id ?? null;
    } catch {
      return null;
    }
  }

  const notFound = () => new UserError('Room not found', 404);
  const refuse = (msg, status = 403) => Object.assign(new UserError(msg, status), { code: DENIED });

  function limitAttempt(ip) {
    if (isLocal(ip)) return;
    const r = joinLimiter.hit(`ip:${ip}`);
    if (!r.allowed) throw refuse(`Too many attempts to join a table. Try again in ${r.retryAfter} s.`, 429);
  }

  const invites = (code) => {
    stmt.prune.run(code, Date.now());
    return stmt.byRoom.all(code);
  };
  const inviteValid = (code, token) => typeof token === 'string' && TOKEN_RE.test(token) && !!stmt.valid.get(code, token, Date.now());
  const useInvite = (code, token) => typeof token === 'string' && TOKEN_RE.test(token) && stmt.use.run(code, token, Date.now()).changes === 1;

  function useTicket(code, ticket, name) {
    const m = tickets.get(code);
    const t = typeof ticket === 'string' ? m?.get(ticket) : null;
    if (!t) return false;
    m.delete(ticket);
    return t.until > Date.now() && t.name === name;
  }

  // ------------------------------------------------------------ the join guard
  rooms.addJoinGuard(({ phase, room, player, socket, ip, request }) => {
    if (phase === 'lookup') {
      if (room && bannedVisitor(state(room.code), { ipHash: isLocal(ip) ? null : hashIp(ip), accountId: null })) throw notFound();
      return;
    }
    if (socket?.virtual) return; // trusted server-side join
    if (!player) limitAttempt(ip);
    if (!room) return; // core answers 404
    const s = state(room.code);
    if (player) {
      if (player.role === 'gm') return;
      if (bannedSeat(s, player.id)) throw notFound();
      const until = kicked.get(room.code)?.get(player.id) ?? 0;
      if (until > Date.now()) throw refuse(`You were removed from this table. You can rejoin in ${Math.ceil((until - Date.now()) / 1000)} s.`);
      return;
    }
    const ipHash = isLocal(ip) ? null : hashIp(ip);
    if (bannedVisitor(s, { ipHash, accountId: accountOf(socket) })) throw notFound();
    if (s.policy === 'open') return;
    const name = validate.cleanName(request?.name, 'your name'); // fail before an invite use is spent
    if (useInvite(room.code, request?.invite)) return;
    if (s.policy === 'approval' && useTicket(room.code, request?.approval, name)) return;
    if (s.policy === 'locked') throw refuse('This table is locked: only players who already have a seat can join. Ask the GM for an invite link.');
    throw Object.assign(new UserError('The GM approves new players at this table.', 403), { code: 'approval_required' });
  });

  // Remember each seat's address (hashed) so a ban can include it.
  rooms.onSync(({ socket, room, player }) => {
    if (rooms.isSpectator(player) || player.role === 'gm') return;
    const ip = socket.data?.ip;
    if (!isLocal(ip)) sub(lastIp, room.code).set(player.id, hashIp(ip));
    else sub(lastIp, room.code).delete(player.id);
  });

  // ------------------------------------------------------------ GM view
  function gmState(code) {
    const room = rooms.getRoom(code);
    const s = state(code);
    const t = Date.now();
    return {
      policy: s.policy,
      ownerId: room ? ownerOf(room) : null,
      invites: invites(code).map((r) => ({ id: r.id, token: r.token, label: r.label, maxUses: r.max_uses, uses: r.uses, expiresAt: r.expires_at, createdAt: r.created_at })),
      bans: s.bans.map((b) => ({ id: b.id, playerId: b.playerId, name: b.name, at: b.at, by: b.by, ip: !!b.ipHash, account: !!b.accountId })),
      requests: [...(requests.get(code)?.values() ?? [])].map((r) => ({ id: r.id, name: r.name, at: r.at })),
      kicked: [...(kicked.get(code)?.entries() ?? [])].filter(([, until]) => until > t).map(([playerId, until]) => ({ playerId, until })),
    };
  }
  const announce = (code) => rooms.emitToGM(code, 'roomsecurity:state', gmState(code));
  const gmOnline = (room) => [...new Set(room.members.values())].some((id) => room.players.get(id)?.role === 'gm');

  rooms.onSync(({ socket, room, player }) => {
    if (player.role === 'gm') socket.emit('roomsecurity:state', gmState(room.code));
  });
  events.on('player:role', ({ roomCode }) => announce(roomCode));

  rooms.on('roomsecurity:get', { gm: true, rate: 4 }, ({ room }) => ({ state: gmState(room.code) }));

  rooms.on('roomsecurity:policy', { gm: true, rate: 4 }, ({ room, data }) => {
    if (!POLICIES.includes(data.policy)) throw new UserError('Unknown join policy');
    const s = state(room.code);
    s.policy = data.policy;
    save(room.code, s);
    if (s.policy !== 'approval') {
      // Nobody is approved any more: waiting newcomers hear it now.
      const m = requests.get(room.code);
      for (const r of m?.values() ?? []) io.to(r.socketId).emit('roomsecurity:decision', { approved: s.policy === 'open', open: s.policy === 'open' });
      requests.delete(room.code);
    }
    announce(room.code);
    return { policy: s.policy };
  });

  // ------------------------------------------------------------ invites
  rooms.on('roomsecurity:invite:create', { gm: true, rate: 2 }, ({ room, data }) => {
    if (invites(room.code).length >= MAX_INVITES) throw new UserError(`A table can have up to ${MAX_INVITES} invite links. Revoke one first.`);
    const label = data.label == null || data.label === '' ? '' : validate.cleanString(data.label, { max: 40, field: 'label' });
    const maxUses = validate.clampInt(data.maxUses ?? 0, 0, MAX_INVITE_USES, { field: 'uses' });
    const minutes = validate.clampInt(data.expiresMin ?? 0, 0, MAX_INVITE_MINUTES, { field: 'expiry' });
    const t = Date.now();
    const row = { id: randomId('i_'), token: randomToken(), label, maxUses, uses: 0, expiresAt: minutes ? t + minutes * 60_000 : 0, createdAt: t };
    stmt.insert.run(row.id, room.code, row.token, row.label, row.maxUses, row.expiresAt, row.createdAt);
    announce(room.code);
    return { invite: row };
  });

  rooms.on('roomsecurity:invite:revoke', { gm: true, rate: 4 }, ({ room, data }) => {
    const id = validate.cleanId(data.id);
    if (!stmt.remove.run(id, room.code).changes) throw new UserError('Invite link not found', 404);
    announce(room.code);
  });

  // ------------------------------------------------------------ waiting room
  function dropRequest(code, id) {
    const m = requests.get(code);
    if (!m?.delete(id)) return false;
    if (!m.size) requests.delete(code);
    announce(code);
    return true;
  }

  rooms.on('roomsecurity:knock', { room: false, rate: 1 }, ({ socket, data }) => {
    const ip = socket.data?.ip ?? null;
    limitAttempt(ip);
    const room = rooms.getRoom(validate.cleanRoomCode(data.code));
    const local = isLocal(ip);
    const ipHash = local ? null : hashIp(ip);
    if (!room) throw notFound();
    const s = state(room.code);
    if (bannedVisitor(s, { ipHash, accountId: accountOf(socket) })) throw notFound();
    const name = validate.cleanName(data.name, 'your name');
    if (s.policy === 'open') return { policy: 'open' };
    if (s.policy === 'locked') throw refuse('This table is locked: only players who already have a seat can join. Ask the GM for an invite link.');
    if (ipHash && (denied.get(`${room.code}:${ipHash}`) ?? 0) > Date.now()) throw refuse('The GM did not let you in. Try again in a few minutes.');

    const m = sub(requests, room.code);
    let req = [...m.values()].find((r) => r.socketId === socket.id);
    if (!req) {
      if (m.size >= MAX_PENDING) throw new UserError('Too many people are waiting to join this table. Try again later.', 429);
      req = { id: randomId('q_'), socketId: socket.id, name, ipHash, at: Date.now() };
      m.set(req.id, req);
      const code = room.code;
      const id = req.id;
      socket.once('disconnect', () => dropRequest(code, id));
    } else req.name = name;
    rooms.emitToGM(room.code, 'roomsecurity:request', { id: req.id, name: req.name });
    announce(room.code);
    return { policy: 'approval', requestId: req.id, gmOnline: gmOnline(room) };
  });

  rooms.on('roomsecurity:cancel', { room: false, rate: 2 }, ({ socket }) => {
    for (const [code, m] of requests) for (const r of m.values()) if (r.socketId === socket.id) dropRequest(code, r.id);
  });

  rooms.on('roomsecurity:decide', { gm: true, rate: 10 }, ({ room, player, data }) => {
    const id = validate.cleanId(data.id);
    const req = requests.get(room.code)?.get(id);
    if (!req) throw new UserError('That request is no longer waiting', 404);
    dropRequest(room.code, id);
    if (validate.bool(data.approve)) {
      const ticket = randomToken();
      const m = sub(tickets, room.code);
      for (const [k, t] of m) if (t.until <= Date.now()) m.delete(k);
      m.set(ticket, { name: req.name, until: Date.now() + TICKET_TTL_MS });
      io.to(req.socketId).emit('roomsecurity:decision', { approved: true, ticket });
    } else {
      if (req.ipHash) denied.set(`${room.code}:${req.ipHash}`, Date.now() + DENY_COOLDOWN_MS);
      io.to(req.socketId).emit('roomsecurity:decision', { approved: false });
    }
    log.info?.('[roomsecurity] join request answered', { room: room.code, approved: validate.bool(data.approve), by: player.id });
  });

  // ------------------------------------------------------------ kick / ban
  function target(room, data, { gmAllowed = false } = {}) {
    const id = validate.cleanId(data.playerId);
    const p = room.players.get(id);
    if (!p || rooms.isSpectator(p)) throw new UserError('Player not found', 404);
    if (p.role === 'gm' && !gmAllowed) throw new UserError('Make them a player first: GMs cannot be removed', 403);
    return p;
  }

  function removeSockets(room, playerId, kind) {
    rooms.emitToPlayer(room.code, playerId, 'roomsecurity:removed', { kind });
    io.in(`${room.code}:p:${playerId}`).disconnectSockets(true);
  }

  rooms.on('roomsecurity:kick', { gm: true, rate: 4 }, ({ room, player, data }) => {
    const p = target(room, data, { gmAllowed: true });
    if (p.id === player.id) throw new UserError('You cannot kick yourself');
    if (p.role === 'gm' && ownerOf(room) !== player.id) throw new UserError('Only the table owner can kick a GM', 403);
    if (!new Set(room.members.values()).has(p.id)) throw new UserError('That player is not connected');
    sub(kicked, room.code).set(p.id, Date.now() + KICK_COOLDOWN_MS);
    removeSockets(room, p.id, 'kick');
    announce(room.code);
    return { until: Date.now() + KICK_COOLDOWN_MS };
  });

  rooms.on('roomsecurity:ban', { gm: true, rate: 4 }, ({ room, player, data }) => {
    const p = target(room, data);
    const s = state(room.code);
    if (bannedSeat(s, p.id)) throw new UserError('That player is already banned');
    if (s.bans.length >= MAX_BANS) throw new UserError(`A table can keep up to ${MAX_BANS} bans. Lift an old one first.`);
    const ipHash = validate.bool(data.ip) ? lastIp.get(room.code)?.get(p.id) ?? null : null;
    const accountId = services.accounts?.ownerOfSeat?.(room.code, p.id) ?? null;
    const ban = { id: randomId('b_'), playerId: p.id, name: p.name, at: Date.now(), by: player.name, ...(ipHash ? { ipHash } : {}), ...(accountId ? { accountId } : {}) };
    s.bans.push(ban);
    save(room.code, s);
    rooms.resetPlayerKey(room.code, p.id); // nobody holds the new key: the seat is revoked
    services.accounts?.unlinkSeat?.(room.code, p.id);
    kicked.get(room.code)?.delete(p.id);
    removeSockets(room, p.id, 'ban');
    announce(room.code);
    log.info?.('[roomsecurity] player banned', { room: room.code, ip: !!ipHash, account: !!accountId });
    return { ban: { id: ban.id, ip: !!ipHash, account: !!accountId, ipRequested: validate.bool(data.ip) } };
  });

  rooms.on('roomsecurity:unban', { gm: true, rate: 4 }, ({ room, data }) => {
    const id = validate.cleanId(data.id);
    const s = state(room.code);
    const n = s.bans.length;
    s.bans = s.bans.filter((b) => b.id !== id);
    if (s.bans.length === n) throw new UserError('Ban not found', 404);
    save(room.code, s);
    announce(room.code);
  });

  // A fresh seat link: for a player who lost their key, or an unbanned seat.
  rooms.on('roomsecurity:seatlink', { gm: true, rate: 2 }, ({ room, data }) => {
    const p = target(room, data);
    if (bannedSeat(state(room.code), p.id)) throw new UserError('Lift the ban first');
    const key = rooms.resetPlayerKey(room.code, p.id);
    return { link: `/table.html?room=${room.code}#key=${key}` };
  });

  // ------------------------------------------------------------ co-GMs
  function changeRole(room, p, role) {
    rooms.setRole(room.code, p.id, role);
    rooms.emitToPlayer(room.code, p.id, 'roomsecurity:role', { role });
  }

  rooms.on('roomsecurity:promote', { gm: true, rate: 2 }, ({ room, data }) => {
    const p = target(room, data);
    if (bannedSeat(state(room.code), p.id)) throw new UserError('Lift the ban first');
    changeRole(room, p, 'gm');
  });

  rooms.on('roomsecurity:demote', { gm: true, rate: 2 }, ({ room, player, data }) => {
    const p = target(room, data, { gmAllowed: true });
    const owner = ownerOf(room);
    if (owner !== player.id) throw new UserError('Only the table owner can demote a GM', 403);
    if (p.id === owner) throw new UserError('Transfer ownership first');
    if (p.role !== 'gm') throw new UserError('That player is not a GM');
    changeRole(room, p, 'player');
  });

  rooms.on('roomsecurity:transfer', { gm: true, rate: 2 }, ({ room, player, data }) => {
    const p = target(room, data, { gmAllowed: true });
    if (ownerOf(room) !== player.id) throw new UserError('Only the table owner can transfer ownership', 403);
    if (p.id === player.id) throw new UserError('You already own this table');
    const s = state(room.code);
    if (bannedSeat(s, p.id)) throw new UserError('Lift the ban first');
    s.ownerId = p.id;
    save(room.code, s);
    if (p.role !== 'gm') changeRole(room, p, 'gm');
    announce(room.code);
  });

  // ------------------------------------------------------------ landing check
  const accessLimit = httpRateLimit({ name: 'roomsecurity-access', key: 'ip', ...ACCESS_LIMIT });
  app.post('/api/roomsecurity/access', accessLimit, (req, res) => {
    const body = validate.asObject(req.body);
    const room = rooms.getRoom(validate.cleanRoomCode(body.code));
    if (!room) throw notFound();
    const s = state(room.code);
    const ipHash = isLocal(req.ip) ? null : hashIp(req.ip);
    if (bannedVisitor(s, { ipHash, accountId: services.accounts?.fromRequest?.(req)?.id ?? null })) throw notFound();
    const player = typeof body.key === 'string' ? rooms.authenticate(room.code, body.key) : null;
    const seat = !!player && !bannedSeat(s, player.id);
    const invite = typeof body.invite === 'string' && body.invite ? (inviteValid(room.code, body.invite) ? 'valid' : 'invalid') : null;
    res.json({ ok: true, policy: s.policy, seat, invite });
  });

  // ------------------------------------------------------------ backup
  services.backup?.register?.(NS, {
    version: 1,
    order: 8, // players/seats exist before contributors run; nothing depends on this
    export({ code }) {
      const s = state(code);
      if (s.policy === 'open' && !s.bans.length) return null;
      // No invite tokens, IP hashes or account ids: secrets / server-specific data.
      return { policy: s.policy, bans: s.bans.map((b) => ({ playerId: b.playerId, name: b.name, at: b.at })) };
    },
    import({ code, ids, warn }, data) {
      const policy = POLICIES.includes(data?.policy) ? data.policy : 'open';
      const bans = [];
      for (const b of Array.isArray(data?.bans) ? data.bans.slice(0, MAX_BANS) : []) {
        const playerId = ids.player(typeof b?.playerId === 'string' ? b.playerId : '');
        const p = playerId ? rooms.getRoom(code)?.players.get(playerId) : null;
        if (!p || p.role === 'gm') {
          warn('A ban for a seat that was not restored was skipped');
          continue;
        }
        let name;
        try {
          name = validate.cleanName(b.name, 'name');
        } catch {
          name = p.name;
        }
        const at = Number.isFinite(b.at) ? Math.max(0, Math.min(Date.now(), Math.floor(b.at))) : Date.now();
        bans.push({ id: randomId('b_'), playerId, name, at, by: 'backup' });
      }
      rooms.setState(code, NS, { policy, ownerId: null, bans }, { immediate: true });
    },
  });
}
