// F-013 Simple accounts. Optional: guests keep playing with per-room player
// keys exactly as before. An account adds:
//  - username + password login (scrypt, per-user salt), HttpOnly session cookie
//  - CSRF protection for every cookie-authenticated write (X-CSRF-Token + Origin)
//  - login rate limits (core httpRateLimit, per IP) and per-username lockout backoff
//  - seats: (room, player) identities linked to the account, so the same seat
//    opens on any device ("My tables")
//  - settings: display name, password change, recovery codes, sign out everywhere,
//    account deletion (optionally with the tables you GM)
//
// Accounts never touch room data: room exports (backup) contain no account
// rows, and deleting a room drops its seat links (table has a room_code column).
import {
  SCRYPT,
  hashPassword,
  verifyPassword,
  needsRehash,
  sha256,
  randomToken,
  safeEqual,
  newRecoveryCode,
  hashRecoveryCode,
  loadSecret,
  sealKey,
  openKey,
  csrfFor,
} from './secrets.js';
import { randomBytes } from 'node:crypto';

export const order = 5; // after rooms (0), backup/housekeeping (1)

const DAY = 86_400_000;
export const COOKIE = 'rh_session';
export const LIMITS = {
  username: { min: 3, max: 24 },
  password: { min: 8, max: 256 },
  recoveryCodes: 8,
  seatsPerAccount: 500,
  claimBatch: 50,
  sessionsPerAccount: 50,
};
// Per-username lockout: after LOCKOUT.after consecutive failures, each further
// failure locks the name for base * 2^(n - after), capped. Applies to unknown
// usernames too, so the answer never tells whether an account exists.
export const LOCKOUT = { after: 5, baseMs: 30_000, maxMs: 15 * 60_000, forgetMs: DAY, maxNames: 50_000 };
// Per-IP limits (core httpRateLimit). Loopback is exempt (local dev, tests);
// behind a reverse proxy on loopback, req.ip is the real client.
export const LOGIN_LIMIT = { windowMs: 15 * 60_000, max: 30 };
export const SIGNUP_LIMIT = { windowMs: 60 * 60_000, max: 10 };

const USERNAME_RE = /^[A-Za-z0-9_.-]+$/;

function envInt(name, fallback, min, max) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= min && n <= max ? Math.round(n) : fallback;
}

export function register({ app, db, rooms, services, events, validate, UserError, httpRateLimit, config, log }) {
  const SESSION_TTL = envInt('ACCOUNTS_SESSION_DAYS', 30, 1, 365) * DAY; // absolute lifetime
  const IDLE_TTL = envInt('ACCOUNTS_IDLE_DAYS', 14, 1, 365) * DAY; // unused this long: expired
  // Tests may lower the scrypt cost (never below 2^12); production keeps 2^15.
  const scrypt = { ...SCRYPT, N: envInt('ACCOUNTS_SCRYPT_N', SCRYPT.N, 4096, 1 << 20) };
  const { encKey, csrfKey } = loadSecret(config.dataDir);

  db.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      username_lc TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      pass_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS account_sessions (
      id TEXT PRIMARY KEY,               -- sha256 of the cookie token (the token itself is never stored)
      account_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      last_seen INTEGER NOT NULL,
      agent TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS account_sessions_account ON account_sessions(account_id);
    CREATE TABLE IF NOT EXISTS account_recovery (
      account_id TEXT NOT NULL,
      code_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      used_at INTEGER,
      PRIMARY KEY (account_id, code_hash)
    );
    -- A seat (room + player identity) belongs to at most one account. The key is
    -- sealed with AES-GCM (server secret); core only has its SHA-256.
    CREATE TABLE IF NOT EXISTS account_seats (
      room_code TEXT NOT NULL,
      player_id TEXT NOT NULL,
      account_id TEXT NOT NULL,
      key_sealed TEXT NOT NULL,
      claimed_at INTEGER NOT NULL,
      last_opened INTEGER,
      PRIMARY KEY (room_code, player_id)
    );
    CREATE INDEX IF NOT EXISTS account_seats_account ON account_seats(account_id);
  `);

  const q = {
    insertAccount: db.prepare('INSERT INTO accounts (id, username, username_lc, display_name, pass_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    accountById: db.prepare('SELECT * FROM accounts WHERE id = ?'),
    accountByName: db.prepare('SELECT * FROM accounts WHERE username_lc = ?'),
    setPassword: db.prepare('UPDATE accounts SET pass_hash = ?, updated_at = ? WHERE id = ?'),
    setDisplayName: db.prepare('UPDATE accounts SET display_name = ?, updated_at = ? WHERE id = ?'),
    deleteAccount: db.prepare('DELETE FROM accounts WHERE id = ?'),

    insertSession: db.prepare('INSERT INTO account_sessions (id, account_id, created_at, expires_at, last_seen, agent) VALUES (?, ?, ?, ?, ?, ?)'),
    sessionById: db.prepare('SELECT * FROM account_sessions WHERE id = ?'),
    touchSession: db.prepare('UPDATE account_sessions SET last_seen = ? WHERE id = ?'),
    deleteSession: db.prepare('DELETE FROM account_sessions WHERE id = ?'),
    deleteSessions: db.prepare('DELETE FROM account_sessions WHERE account_id = ?'),
    deleteOtherSessions: db.prepare('DELETE FROM account_sessions WHERE account_id = ? AND id <> ?'),
    countSessions: db.prepare('SELECT COUNT(*) AS n FROM account_sessions WHERE account_id = ?'),
    oldestSessions: db.prepare('SELECT id FROM account_sessions WHERE account_id = ? ORDER BY last_seen DESC LIMIT -1 OFFSET ?'),
    pruneSessions: db.prepare('DELETE FROM account_sessions WHERE expires_at <= ? OR last_seen <= ?'),

    insertCode: db.prepare('INSERT INTO account_recovery (account_id, code_hash, created_at) VALUES (?, ?, ?)'),
    unusedCodes: db.prepare('SELECT code_hash FROM account_recovery WHERE account_id = ? AND used_at IS NULL'),
    useCode: db.prepare('UPDATE account_recovery SET used_at = ? WHERE account_id = ? AND code_hash = ? AND used_at IS NULL'),
    deleteCodes: db.prepare('DELETE FROM account_recovery WHERE account_id = ?'),

    seat: db.prepare('SELECT * FROM account_seats WHERE room_code = ? AND player_id = ?'),
    upsertSeat: db.prepare(
      `INSERT INTO account_seats (room_code, player_id, account_id, key_sealed, claimed_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(room_code, player_id) DO UPDATE SET key_sealed = excluded.key_sealed`
    ),
    seatsOf: db.prepare('SELECT * FROM account_seats WHERE account_id = ?'),
    countSeats: db.prepare('SELECT COUNT(*) AS n FROM account_seats WHERE account_id = ?'),
    seatsInRoom: db.prepare('SELECT * FROM account_seats WHERE account_id = ? AND room_code = ?'),
    openedSeat: db.prepare('UPDATE account_seats SET last_opened = ? WHERE room_code = ? AND player_id = ?'),
    deleteSeat: db.prepare('DELETE FROM account_seats WHERE room_code = ? AND player_id = ? AND account_id = ?'),
    deleteSeats: db.prepare('DELETE FROM account_seats WHERE account_id = ?'),
    // Read-only views of core tables (core owns writes): room names, seat names/roles, activity.
    tables: db.prepare(
      `SELECT s.room_code AS code, s.player_id AS playerId, s.claimed_at AS claimedAt, s.last_opened AS lastOpened,
              r.name AS roomName, p.name AS playerName, p.role AS role,
              (SELECT MAX(last_seen) FROM room_players WHERE room_code = s.room_code) AS lastSeen,
              (SELECT MAX(updated_at) FROM room_state WHERE room_code = s.room_code) AS lastChange,
              (SELECT COUNT(*) FROM room_players WHERE room_code = s.room_code) AS players
         FROM account_seats s
         JOIN rooms r ON r.code = s.room_code
         JOIN room_players p ON p.id = s.player_id AND p.room_code = s.room_code
        WHERE s.account_id = ?`
    ),
  };

  // ------------------------------------------------------------ helpers

  const now = () => Date.now();
  const newId = () => `a_${randomBytes(12).toString('base64url')}`;
  const seatAad = (code, playerId) => `${code}:${playerId}`;

  function cleanUsername(value) {
    if (typeof value !== 'string') throw new UserError('Username is required');
    const name = value.trim();
    if (name.length < LIMITS.username.min || name.length > LIMITS.username.max || !USERNAME_RE.test(name)) {
      throw new UserError(`Usernames are ${LIMITS.username.min}–${LIMITS.username.max} characters: letters, digits, "_", "." or "-"`);
    }
    return name;
  }

  function cleanPassword(value, field = 'Password') {
    if (typeof value !== 'string' || value.length < LIMITS.password.min) throw new UserError(`${field} must be at least ${LIMITS.password.min} characters`);
    if (value.length > LIMITS.password.max) throw new UserError(`${field} is too long (max ${LIMITS.password.max})`);
    return value;
  }

  // Lookup by an attacker-controlled name must not reveal (by timing) whether it exists.
  let dummyHash = null;
  const dummy = async () => (dummyHash ??= await hashPassword(randomToken(), scrypt));

  function publicAccount(a, sessionId) {
    return {
      id: a.id,
      username: a.username,
      displayName: a.display_name,
      createdAt: a.created_at,
      recoveryCodesLeft: q.unusedCodes.all(a.id).length,
      sessions: q.countSessions.get(a.id).n,
      current: sessionId ? true : undefined,
    };
  }

  // ------------------------------------------------------------ lockout

  const failures = new Map(); // username_lc -> { n, lockedUntil, last }

  function lockState(nameLc, t = now()) {
    const f = failures.get(nameLc);
    if (!f) return null;
    if (t - f.last > LOCKOUT.forgetMs) {
      failures.delete(nameLc);
      return null;
    }
    return f;
  }
  function assertNotLocked(nameLc) {
    const f = lockState(nameLc);
    if (f && f.lockedUntil > now()) {
      const retryAfter = Math.max(1, Math.ceil((f.lockedUntil - now()) / 1000));
      throw Object.assign(new UserError(`Too many failed attempts. Try again in ${retryAfter > 90 ? `${Math.ceil(retryAfter / 60)} minutes` : `${retryAfter} seconds`}.`, 429), { retryAfter });
    }
  }
  function recordFailure(nameLc) {
    const t = now();
    if (failures.size >= LOCKOUT.maxNames) for (const [k, v] of failures) if (t - v.last > LOCKOUT.forgetMs || v.lockedUntil < t) failures.delete(k);
    const f = lockState(nameLc, t) ?? { n: 0, lockedUntil: 0, last: t };
    f.n++;
    f.last = t;
    if (f.n >= LOCKOUT.after) f.lockedUntil = t + Math.min(LOCKOUT.maxMs, LOCKOUT.baseMs * 2 ** (f.n - LOCKOUT.after));
    failures.set(nameLc, f);
    if (f.n === LOCKOUT.after) log.warn?.('[accounts] login lockout', { failures: f.n });
  }

  // ------------------------------------------------------------ sessions

  function parseCookies(header) {
    const out = {};
    if (typeof header !== 'string' || header.length > 8192) return out;
    for (const part of header.split(';')) {
      const i = part.indexOf('=');
      if (i < 0) continue;
      const k = part.slice(0, i).trim();
      if (k && !(k in out)) out[k] = part.slice(i + 1).trim();
    }
    return out;
  }

  function setCookie(req, res, token, maxAgeMs) {
    const parts = [`${COOKIE}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${Math.max(0, Math.floor(maxAgeMs / 1000))}`];
    if (req.secure) parts.push('Secure');
    res.append('Set-Cookie', parts.join('; '));
  }
  const clearCookie = (req, res) => setCookie(req, res, '', 0);

  function startSession(req, res, accountId) {
    const token = randomToken(32);
    const id = sha256(token);
    const t = now();
    q.insertSession.run(id, accountId, t, t + SESSION_TTL, t, String(req.get('user-agent') ?? '').slice(0, 160));
    // Bound sessions per account (oldest go first).
    for (const old of q.oldestSessions.all(accountId, LIMITS.sessionsPerAccount)) q.deleteSession.run(old.id);
    setCookie(req, res, token, SESSION_TTL);
    return { id, csrf: csrfFor(csrfKey, id) };
  }

  /** The signed-in account for a request (cookie), or null. Expired sessions are removed. */
  function sessionOf(req) {
    if (req.accountSession !== undefined) return req.accountSession;
    let result = null;
    const token = parseCookies(req.get('cookie'))[COOKIE];
    if (token && /^[A-Za-z0-9_-]{32,64}$/.test(token)) {
      const id = sha256(token);
      const s = q.sessionById.get(id);
      const t = now();
      if (s && (s.expires_at <= t || s.last_seen + IDLE_TTL <= t)) {
        q.deleteSession.run(id);
        req.accountExpired = true;
      } else if (s) {
        const account = q.accountById.get(s.account_id);
        if (account) {
          if (t - s.last_seen > 5 * 60_000) q.touchSession.run(t, id);
          result = { id, account };
        } else q.deleteSession.run(id);
      }
    }
    req.accountSession = result;
    return result;
  }

  // ------------------------------------------------------------ CSRF / origin

  // Every write here must come from our own pages: a browser sends Origin on
  // cross-site POSTs, and Sec-Fetch-Site on all modern requests.
  function sameOrigin(req) {
    const site = req.get('sec-fetch-site');
    if (site && site !== 'same-origin' && site !== 'none') return false;
    const origin = req.get('origin');
    if (!origin) return true; // non-browser clients; the CSRF token still applies to cookie routes
    try {
      const host = new URL(origin).host;
      return host === req.get('host') || host === req.host;
    } catch {
      return false;
    }
  }

  const originCheck = (req, _res, next) => (sameOrigin(req) ? next() : next(new UserError('Cross-site request refused', 403)));

  /** Requires a signed-in session and, for writes, a valid X-CSRF-Token. */
  const requireSession = (req, res, next) => {
    const s = sessionOf(req);
    if (!s) {
      if (req.accountExpired) clearCookie(req, res);
      return next(new UserError(req.accountExpired ? 'Your session expired, please sign in again' : 'Please sign in', 401));
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (!sameOrigin(req) || !safeEqual(req.get('x-csrf-token'), csrfFor(csrfKey, s.id))) return next(new UserError('Security check failed, reload the page and try again', 403));
    }
    req.account = s.account;
    next();
  };

  const body = (req) => validate.asObject(req.body);

  // ------------------------------------------------------------ routes

  const loginLimit = httpRateLimit({ name: 'accounts-login', key: 'ip', ...LOGIN_LIMIT, message: 'Too many sign-in attempts from your network, try again later' });
  const signupLimit = httpRateLimit({ name: 'accounts-signup', key: 'ip', ...SIGNUP_LIMIT, message: 'Too many new accounts from your network, try again later' });
  const settingsLimit = httpRateLimit({ name: 'accounts-settings', key: (req) => (req.account ? `acct:${req.account.id}` : null), windowMs: 60_000, max: 20, exemptLoopback: false });

  // Who am I? Guests get { account: null }. The CSRF token is only readable by
  // our own pages (no CORS), and is required for every write below.
  app.get('/api/accounts/me', (req, res) => {
    const s = sessionOf(req);
    if (!s && req.accountExpired) clearCookie(req, res);
    res.json({ ok: true, account: s ? publicAccount(s.account) : null, csrf: s ? csrfFor(csrfKey, s.id) : null, expired: !s && !!req.accountExpired });
  });

  app.post('/api/accounts/signup', originCheck, signupLimit, async (req, res) => {
    const b = body(req);
    const username = cleanUsername(b.username);
    const password = cleanPassword(b.password);
    if (password.toLowerCase() === username.toLowerCase()) throw new UserError('Choose a password that is not your username');
    const displayName = b.displayName ? validate.cleanName(b.displayName, 'display name') : username;
    if (q.accountByName.get(username.toLowerCase())) throw new UserError('That username is taken', 409);
    const hash = await hashPassword(password, scrypt);
    const id = newId();
    const t = now();
    try {
      q.insertAccount.run(id, username, username.toLowerCase(), displayName, hash, t, t);
    } catch (err) {
      if (/UNIQUE/i.test(err.message)) throw new UserError('That username is taken', 409); // lost a race
      throw err;
    }
    const recoveryCodes = issueRecoveryCodes(id);
    const s = startSession(req, res, id);
    res.status(201).json({ ok: true, account: publicAccount(q.accountById.get(id)), csrf: s.csrf, recoveryCodes });
  });

  app.post('/api/accounts/login', originCheck, loginLimit, async (req, res) => {
    const b = body(req);
    const name = typeof b.username === 'string' ? b.username.trim().toLowerCase().slice(0, 64) : '';
    const password = typeof b.password === 'string' ? b.password.slice(0, LIMITS.password.max) : '';
    if (!name || !password) throw new UserError('Enter your username and password');
    assertNotLocked(name);
    const account = q.accountByName.get(name);
    const ok = await verifyPassword(password, account?.pass_hash ?? (await dummy()));
    if (!account || !ok) {
      recordFailure(name);
      throw new UserError('Wrong username or password', 401);
    }
    failures.delete(name);
    if (needsRehash(account.pass_hash, scrypt)) q.setPassword.run(await hashPassword(password, scrypt), now(), account.id);
    const s = startSession(req, res, account.id);
    res.json({ ok: true, account: publicAccount(account), csrf: s.csrf });
  });

  // Passwordless recovery (no email): a one-time code + a new password. Same
  // limits as login. Every other session is signed out.
  app.post('/api/accounts/recover', originCheck, loginLimit, async (req, res) => {
    const b = body(req);
    const name = typeof b.username === 'string' ? b.username.trim().toLowerCase().slice(0, 64) : '';
    const code = typeof b.code === 'string' ? b.code.slice(0, 40) : '';
    if (!name || !code) throw new UserError('Enter your username and a recovery code');
    const password = cleanPassword(b.newPassword, 'New password');
    assertNotLocked(name);
    const account = q.accountByName.get(name);
    let match = null;
    if (account) {
      const h = hashRecoveryCode(account.id, code);
      for (const row of q.unusedCodes.all(account.id)) if (safeEqual(row.code_hash, h)) match = row.code_hash;
    }
    if (!match) {
      recordFailure(name);
      throw new UserError('That recovery code is not valid', 401);
    }
    failures.delete(name);
    q.useCode.run(now(), account.id, match);
    q.setPassword.run(await hashPassword(password, scrypt), now(), account.id);
    q.deleteSessions.run(account.id);
    const s = startSession(req, res, account.id);
    res.json({ ok: true, account: publicAccount(q.accountById.get(account.id)), csrf: s.csrf });
  });

  app.post('/api/accounts/logout', (req, res) => {
    // Signing out needs no CSRF token if there is nothing to sign out of;
    // otherwise it is a cookie-authenticated write like any other.
    const s = sessionOf(req);
    if (!s) {
      clearCookie(req, res);
      return res.json({ ok: true });
    }
    requireSession(req, res, (err) => {
      if (err) return res.status(err.status ?? 403).json({ ok: false, error: err.message });
      q.deleteSession.run(s.id);
      clearCookie(req, res);
      res.json({ ok: true });
    });
  });

  app.post('/api/accounts/logout-all', requireSession, (req, res) => {
    q.deleteSessions.run(req.account.id);
    clearCookie(req, res);
    res.json({ ok: true });
  });

  app.patch('/api/accounts/me', requireSession, settingsLimit, (req, res) => {
    const displayName = validate.cleanName(body(req).displayName, 'display name');
    q.setDisplayName.run(displayName, now(), req.account.id);
    res.json({ ok: true, account: publicAccount(q.accountById.get(req.account.id)) });
  });

  async function checkPassword(req, field = 'password') {
    const pw = body(req)[field];
    if (typeof pw !== 'string' || !pw) throw new UserError('Enter your current password');
    const nameLc = req.account.username_lc;
    assertNotLocked(nameLc);
    if (!(await verifyPassword(pw.slice(0, LIMITS.password.max), req.account.pass_hash))) {
      recordFailure(nameLc);
      throw new UserError('Your current password is not correct', 403);
    }
  }

  app.post('/api/accounts/password', requireSession, settingsLimit, async (req, res) => {
    await checkPassword(req, 'currentPassword');
    const password = cleanPassword(body(req).newPassword, 'New password');
    if (password.toLowerCase() === req.account.username_lc) throw new UserError('Choose a password that is not your username');
    q.setPassword.run(await hashPassword(password, scrypt), now(), req.account.id);
    q.deleteOtherSessions.run(req.account.id, req.accountSession.id); // other devices sign in again
    res.json({ ok: true, account: publicAccount(q.accountById.get(req.account.id)) });
  });

  function issueRecoveryCodes(accountId) {
    q.deleteCodes.run(accountId);
    const codes = [];
    const t = now();
    while (codes.length < LIMITS.recoveryCodes) {
      const c = newRecoveryCode();
      if (codes.includes(c)) continue;
      codes.push(c);
      q.insertCode.run(accountId, hashRecoveryCode(accountId, c), t);
    }
    return codes;
  }

  app.post('/api/accounts/recovery-codes', requireSession, settingsLimit, async (req, res) => {
    await checkPassword(req);
    res.json({ ok: true, recoveryCodes: issueRecoveryCodes(req.account.id) });
  });

  // Delete the account: sessions, recovery codes and seat links go. Tables are
  // kept unless `deleteTables` (then every table where this account holds the
  // GM seat is deleted, with everyone's data in it). Keys already on devices
  // keep working for tables that are kept: they are table identities, not account ones.
  app.post('/api/accounts/me/delete', requireSession, settingsLimit, async (req, res) => {
    await checkPassword(req);
    const id = req.account.id;
    let deletedTables = 0;
    if (validate.bool(body(req).deleteTables)) {
      const gmRooms = new Set(q.tables.all(id).filter((t) => t.role === 'gm').map((t) => t.code));
      for (const code of gmRooms) if (rooms.deleteRoom(code, { force: true })) deletedTables++;
    }
    db.exec('BEGIN');
    try {
      q.deleteSeats.run(id);
      q.deleteCodes.run(id);
      q.deleteSessions.run(id);
      q.deleteAccount.run(id);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    failures.delete(req.account.username_lc);
    clearCookie(req, res);
    events.emit('account:deleted', { accountId: id }); // per-account data elsewhere (F-020 map library)
    log.info?.('[accounts] account deleted', { deletedTables });
    res.json({ ok: true, deletedTables });
  });

  // ------------------------------------------------------------ seats ("My tables")

  function tablesOf(accountId) {
    const loaded = new Map(rooms.loadedRooms().map((r) => [r.code, r]));
    return q
      .tables.all(accountId)
      .map((t) => {
        const live = loaded.get(t.code);
        return {
          code: t.code,
          name: live?.name ?? t.roomName,
          playerId: t.playerId,
          playerName: live?.players.get(t.playerId)?.name ?? t.playerName,
          role: t.role === 'gm' ? 'gm' : 'player',
          players: t.players,
          online: live ? new Set(live.members.values()).size : 0,
          lastActive: Math.max(t.lastSeen ?? 0, t.lastChange ?? 0, t.lastOpened ?? 0) || t.claimedAt,
          claimedAt: t.claimedAt,
        };
      })
      .sort((a, b) => b.lastActive - a.lastActive);
  }

  app.get('/api/accounts/tables', requireSession, (req, res) => {
    res.json({ ok: true, tables: tablesOf(req.account.id) });
  });

  // Link seats this device holds keys for: [{ code, key }]. A key proves the
  // seat; a seat already linked to another account stays with it.
  app.post('/api/accounts/tables/claim', requireSession, settingsLimit, (req, res) => {
    const list = Array.isArray(body(req).seats) ? body(req).seats.slice(0, LIMITS.claimBatch) : [];
    const claimed = [];
    const conflicts = [];
    const invalid = [];
    let count = q.countSeats.get(req.account.id).n;
    for (const raw of list) {
      const s = validate.asObject(raw);
      let code;
      try {
        code = validate.cleanRoomCode(s.code);
      } catch {
        continue;
      }
      const key = typeof s.key === 'string' ? s.key : '';
      const player = key ? rooms.authenticate(code, key) : null;
      if (!player) {
        invalid.push(code);
        continue;
      }
      const existing = q.seat.get(code, player.id);
      if (existing && existing.account_id !== req.account.id) {
        conflicts.push(code);
        continue;
      }
      if (!existing && count >= LIMITS.seatsPerAccount) throw new UserError(`An account can hold up to ${LIMITS.seatsPerAccount} seats`);
      q.upsertSeat.run(code, player.id, req.account.id, sealKey(encKey, key, seatAad(code, player.id)), now());
      if (!existing) count++;
      claimed.push({ code, playerId: player.id, role: player.role, new: !existing });
    }
    res.json({ ok: true, claimed, conflicts, invalid });
  });

  function seatFor(accountId, code, playerId) {
    const seats = q.seatsInRoom.all(accountId, code);
    if (!seats.length) throw new UserError('That table is not linked to your account', 404);
    if (playerId) {
      const s = seats.find((x) => x.player_id === playerId);
      if (!s) throw new UserError('That seat is not linked to your account', 404);
      return s;
    }
    // Several seats in one room (GM and a player): the GM seat first.
    const room = rooms.getRoom(code);
    return seats.find((x) => room?.players.get(x.player_id)?.role === 'gm') ?? seats[0];
  }

  // Hand this device the seat's key, so the table opens as that identity.
  app.post('/api/accounts/tables/:code/open', requireSession, settingsLimit, (req, res) => {
    const code = validate.cleanRoomCode(req.params.code);
    const playerId = body(req).playerId ? validate.cleanId(body(req).playerId) : null;
    const seat = seatFor(req.account.id, code, playerId);
    const key = openKey(encKey, seat.key_sealed, seatAad(code, seat.player_id));
    const player = key ? rooms.authenticate(code, key) : null;
    if (!player || player.id !== seat.player_id) {
      // The GM issued a new key for this seat (or the server secret changed):
      // the account must not override that. Opening the table with the new key
      // while signed in links it again.
      throw new UserError('This seat has a new key now. Ask the GM for a fresh invite link, then open it while signed in.', 409);
    }
    q.openedSeat.run(now(), code, seat.player_id);
    const room = rooms.getRoom(code);
    res.json({ ok: true, room: rooms.publicRoom(room), me: { ...player }, key });
  });

  app.post('/api/accounts/tables/:code/unlink', requireSession, settingsLimit, (req, res) => {
    const code = validate.cleanRoomCode(req.params.code);
    const playerId = body(req).playerId ? validate.cleanId(body(req).playerId) : null;
    const seat = seatFor(req.account.id, code, playerId);
    q.deleteSeat.run(code, seat.player_id, req.account.id);
    res.json({ ok: true });
  });

  // ------------------------------------------------------------ housekeeping

  const prune = () => {
    try {
      const t = now();
      q.pruneSessions.run(t, t - IDLE_TTL);
    } catch (err) {
      log.warn?.('[accounts] session prune failed', err);
    }
  };
  prune();
  const timer = setInterval(prune, 60 * 60_000);
  timer.unref();
  events.on('server:shutdown', () => clearInterval(timer));

  // For later modules (per-account map library F-020, prefabs F-051).
  services.accounts = {
    /** The signed-in account for an Express request: { id, username, displayName } or null. */
    fromRequest(req) {
      const s = sessionOf(req);
      return s ? { id: s.account.id, username: s.account.username, displayName: s.account.display_name } : null;
    },
    /** Express middleware: 401 unless signed in; writes also need X-CSRF-Token. Sets req.account. */
    requireSession,
    /** Account id that owns a seat, or null. */
    ownerOfSeat: (code, playerId) => q.seat.get(code, playerId)?.account_id ?? null,
    /** Remove a seat's account link, whoever holds it (F-061 ban). Returns true if one existed. */
    unlinkSeat: (code, playerId) => {
      const seat = q.seat.get(code, playerId);
      if (!seat) return false;
      q.deleteSeat.run(code, playerId, seat.account_id);
      return true;
    },
  };
}
