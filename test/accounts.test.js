// F-013 simple accounts: sign up / log in (scrypt), session cookie flags,
// CSRF + origin checks, login rate limit and lockout, recovery codes, claiming
// guest seats and opening them on another device, session expiry, settings,
// account deletion, and the backup contract (exports carry no credentials).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import { readZip } from '../server/modules/backup/zip.js';
import { hashPassword, verifyPassword, sealKey, openKey, loadSecret, sha256 } from '../server/modules/accounts/secrets.js';
import { LOCKOUT, LOGIN_LIMIT } from '../server/modules/accounts/index.js';

const quiet = { log() {}, info() {}, warn() {}, error() {}, debug() {} };
let srv;
let dataDir;
const sockets = [];
let ipSeq = 0;
const freshIp = () => `203.0.113.${(++ipSeq % 250) + 1}`;

before(async () => {
  process.env.ACCOUNTS_SCRYPT_N = '4096'; // fast hashes for tests (production: 2^15)
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-accounts-'));
  srv = await startServer({ port: 0, host: '127.0.0.1', dataDir, log: quiet });
});

after(async () => {
  for (const s of sockets) s.disconnect();
  await srv?.close();
  delete process.env.ACCOUNTS_SCRYPT_N;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/** A tiny cookie-jar browser: keeps the session cookie and the CSRF token. */
function browser() {
  const jar = new Map();
  const b = {
    csrf: null,
    cookies: jar,
    lastSetCookie: null,
    async req(method, url, json, { headers = {}, csrf = true } = {}) {
      const h = { ...headers };
      if (json !== undefined) h['Content-Type'] = 'application/json';
      if (jar.size) h.Cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
      if (csrf && b.csrf && method !== 'GET') h['X-CSRF-Token'] = b.csrf;
      const res = await fetch(`${srv.url}${url}`, { method, headers: h, body: json === undefined ? undefined : JSON.stringify(json) });
      const setCookies = res.headers.getSetCookie();
      for (const c of setCookies) {
        b.lastSetCookie = c;
        const [pair] = c.split(';');
        const i = pair.indexOf('=');
        const k = pair.slice(0, i);
        const v = pair.slice(i + 1);
        if (/Max-Age=0/i.test(c) || !v) jar.delete(k);
        else jar.set(k, v);
      }
      const data = await res.json().catch(() => null);
      if (data?.csrf !== undefined) b.csrf = data.csrf;
      return { status: res.status, body: data, headers: res.headers };
    },
    get: (url, o) => b.req('GET', url, undefined, o),
    post: (url, json = {}, o) => b.req('POST', url, json, o),
    patch: (url, json = {}, o) => b.req('PATCH', url, json, o),
  };
  return b;
}

let userSeq = 0;
async function signup(b, extra = {}) {
  const username = `user${++userSeq}_${process.pid % 1000}`;
  const password = 'correct horse battery';
  const res = await b.post('/api/accounts/signup', { username, password, ...extra });
  assert.equal(res.status, 201, res.body?.error);
  return { username, password, res };
}

function client() {
  const socket = connect(srv.url, { transports: ['websocket'], forceNew: true, reconnection: false });
  sockets.push(socket);
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', reject);
  });
}
const request = (socket, event, data = {}) => socket.timeout(4000).emitWithAck(event, data);

async function createRoom(roomName = 'Accounts table', playerName = 'GM') {
  const res = await fetch(`${srv.url}/api/rooms`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ roomName, playerName }) });
  return res.json();
}
async function joinAsGuest(code, name) {
  const socket = await client();
  const ack = await request(socket, 'room:join', { code, name });
  assert.equal(ack.ok, true, ack.error);
  return { socket, key: ack.key, me: ack.me };
}

// --------------------------------------------------------------- primitives

test('scrypt hashes are salted and verify in constant time; sealed keys are bound to their row', async () => {
  const p = { N: 4096, r: 8, p: 1, keylen: 32 };
  const a = await hashPassword('hunter22hunter', p);
  const b = await hashPassword('hunter22hunter', p);
  assert.notEqual(a, b, 'per-user salt');
  assert.match(a, /^scrypt\$4096\$8\$1\$/);
  assert.equal(await verifyPassword('hunter22hunter', a), true);
  assert.equal(await verifyPassword('hunter22hunteR', a), false);
  assert.equal(await verifyPassword('x', 'garbage'), false);
  assert.equal(await verifyPassword('x', 'scrypt$99999999$8$1$AAAA$AAAA'), false, 'absurd parameters are refused');

  const { encKey } = loadSecret(dataDir);
  const sealed = sealKey(encKey, 'seat-key-123456789', 'ROOM:p_1');
  assert.ok(!sealed.includes('seat-key'));
  assert.equal(openKey(encKey, sealed, 'ROOM:p_1'), 'seat-key-123456789');
  assert.equal(openKey(encKey, sealed, 'ROOM:p_2'), null, 'cannot be moved to another row');
  const secretFile = path.join(dataDir, 'accounts', 'secret.key');
  assert.ok(fs.existsSync(secretFile));
  assert.equal(fs.statSync(secretFile).mode & 0o077, 0, 'secret is private to the server user');
});

// --------------------------------------------------------------- auth

test('guests keep working: /me is null and no cookie is needed to play', async () => {
  const b = browser();
  const me = await b.get('/api/accounts/me');
  assert.equal(me.status, 200);
  assert.equal(me.body.account, null);
  assert.equal(me.body.csrf, null);
  const room = await createRoom();
  assert.ok(room.key);
  const { me: player } = await joinAsGuest(room.room.code, 'Guest');
  assert.equal(player.role, 'player');
});

test('sign up sets an HttpOnly SameSite=Lax cookie (Secure over https) and returns 8 recovery codes', async () => {
  const b = browser();
  const { username, res } = await signup(b, { displayName: 'Mira the GM' });
  assert.equal(res.body.account.username, username);
  assert.equal(res.body.account.displayName, 'Mira the GM');
  assert.equal(res.body.recoveryCodes.length, 8);
  assert.equal(new Set(res.body.recoveryCodes).size, 8);
  for (const c of res.body.recoveryCodes) assert.match(c, /^[a-z2-9]{5}-[a-z2-9]{5}$/);
  assert.match(b.lastSetCookie, /HttpOnly/);
  assert.match(b.lastSetCookie, /SameSite=Lax/);
  assert.match(b.lastSetCookie, /Path=\//);
  assert.doesNotMatch(b.lastSetCookie, /Secure/, 'plain http: no Secure flag (the cookie would be dropped)');
  const me = await b.get('/api/accounts/me');
  assert.equal(me.body.account.username, username);
  assert.equal(me.body.account.recoveryCodesLeft, 8);
  assert.ok(me.body.csrf);

  // Nothing secret is stored in the clear.
  const row = srv.db.prepare('SELECT * FROM accounts WHERE username = ?').get(username);
  assert.match(row.pass_hash, /^scrypt\$/);
  assert.ok(!row.pass_hash.includes('correct horse'));
  const token = b.cookies.get('rh_session');
  assert.equal(srv.db.prepare('SELECT COUNT(*) AS n FROM account_sessions WHERE id = ?').get(token).n, 0, 'session token is stored hashed');
  for (const c of res.body.recoveryCodes) assert.equal(srv.db.prepare("SELECT COUNT(*) AS n FROM account_recovery WHERE code_hash = ?").get(c).n, 0);

  // Behind an https proxy on loopback the cookie is Secure.
  const s = browser();
  const r = await s.post('/api/accounts/login', { username, password: 'correct horse battery' }, { headers: { 'X-Forwarded-Proto': 'https' } });
  assert.equal(r.status, 200, r.body?.error);
  assert.match(s.lastSetCookie, /; Secure/);
});

test('sign up validates input and refuses duplicates (case-insensitive)', async () => {
  const b = browser();
  assert.equal((await b.post('/api/accounts/signup', { username: 'ab', password: 'longenough' })).status, 400);
  assert.equal((await b.post('/api/accounts/signup', { username: 'bad name!', password: 'longenough' })).status, 400);
  assert.equal((await b.post('/api/accounts/signup', { username: 'okname', password: 'short' })).status, 400);
  assert.equal((await b.post('/api/accounts/signup', { username: 'samesame', password: 'samesame' })).status, 400);
  assert.equal((await b.post('/api/accounts/signup', { username: 'Taken_Name', password: 'longenough1' })).status, 201);
  const dup = await browser().post('/api/accounts/signup', { username: 'taken_name', password: 'longenough1' });
  assert.equal(dup.status, 409);
});

test('log in, wrong password, log out, log out everywhere', async () => {
  const a = browser();
  const { username, password } = await signup(a);
  const b = browser();
  const ip = freshIp();
  const wrong = await b.post('/api/accounts/login', { username, password: 'nope nope nope' }, { headers: { 'X-Forwarded-For': ip } });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.body.error, 'Wrong username or password');
  const unknown = await b.post('/api/accounts/login', { username: 'nobody_here', password: 'nope nope nope' }, { headers: { 'X-Forwarded-For': ip } });
  assert.equal(unknown.body.error, wrong.body.error, 'no account enumeration');
  const ok = await b.post('/api/accounts/login', { username: username.toUpperCase(), password }, { headers: { 'X-Forwarded-For': ip } });
  assert.equal(ok.status, 200, ok.body?.error);
  assert.equal((await b.get('/api/accounts/me')).body.account.sessions, 2);

  // Logout of one device.
  assert.equal((await b.post('/api/accounts/logout')).status, 200);
  assert.equal((await b.get('/api/accounts/me')).body.account, null);
  assert.ok((await a.get('/api/accounts/me')).body.account, 'other device still signed in');

  // Log out everywhere.
  const c = browser();
  await c.post('/api/accounts/login', { username, password });
  assert.equal((await a.post('/api/accounts/logout-all')).status, 200);
  assert.equal((await a.get('/api/accounts/me')).body.account, null);
  assert.equal((await c.get('/api/accounts/me')).body.account, null);
});

// --------------------------------------------------------------- CSRF

test('cookie-authenticated writes need the CSRF token and a same-origin request', async () => {
  const b = browser();
  await signup(b);
  const noToken = await b.patch('/api/accounts/me', { displayName: 'Evil' }, { csrf: false });
  assert.equal(noToken.status, 403);
  const badToken = await b.patch('/api/accounts/me', { displayName: 'Evil' }, { csrf: false, headers: { 'X-CSRF-Token': 'x'.repeat(43) } });
  assert.equal(badToken.status, 403);
  const crossSite = await b.patch('/api/accounts/me', { displayName: 'Evil' }, { headers: { Origin: 'https://evil.example' } });
  assert.equal(crossSite.status, 403);
  const fetchSite = await b.patch('/api/accounts/me', { displayName: 'Evil' }, { headers: { 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(fetchSite.status, 403);
  assert.equal((await b.post('/api/accounts/logout-all', {}, { csrf: false })).status, 403, 'sign-out-everywhere is protected too');
  assert.equal((await b.post('/api/accounts/logout', {}, { csrf: false })).status, 403);
  assert.equal((await b.get('/api/accounts/me')).body.account.displayName !== 'Evil', true);

  const good = await b.patch('/api/accounts/me', { displayName: 'Brenna' }, { headers: { Origin: srv.url } });
  assert.equal(good.status, 200, good.body?.error);
  assert.equal(good.body.account.displayName, 'Brenna');

  // A token from another session does not work.
  const other = browser();
  await signup(other);
  const stolen = await b.patch('/api/accounts/me', { displayName: 'Mixed' }, { csrf: false, headers: { 'X-CSRF-Token': other.csrf } });
  assert.equal(stolen.status, 403);

  // Login CSRF: a cross-site form cannot sign the victim into an attacker account.
  const x = await browser().post('/api/accounts/login', { username: 'whoever', password: 'whatever1' }, { headers: { Origin: 'https://evil.example' } });
  assert.equal(x.status, 403);
});

// --------------------------------------------------------------- lockout & rate limit

test('per-username lockout with backoff after repeated failures (also for unknown names)', async () => {
  const b = browser();
  const { username, password } = await signup(b);
  const login = (pw, ip = freshIp()) => browser().post('/api/accounts/login', { username, password: pw }, { headers: { 'X-Forwarded-For': ip } });
  for (let i = 0; i < LOCKOUT.after; i++) assert.equal((await login('wrong password!')).status, 401);
  const locked = await login(password);
  assert.equal(locked.status, 429, 'locked even with the right password');
  assert.ok(Number(locked.headers.get('retry-after')) >= 1);
  assert.match(locked.body.error, /Too many failed attempts/);
  // Recovery codes share the lockout.
  const rec = await browser().post('/api/accounts/recover', { username, code: 'aaaaa-aaaaa', newPassword: 'new password 1' });
  assert.equal(rec.status, 429);

  // Unknown usernames lock the same way (no enumeration through lockout).
  for (let i = 0; i < LOCKOUT.after; i++) await browser().post('/api/accounts/login', { username: 'ghost_user', password: 'whatever1' });
  assert.equal((await browser().post('/api/accounts/login', { username: 'ghost_user', password: 'whatever1' })).status, 429);

  // Other accounts are unaffected; the lock expires (simulated by moving the clock).
  const other = browser();
  const o = await signup(other);
  assert.equal((await browser().post('/api/accounts/login', { username: o.username, password: o.password })).status, 200);
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + LOCKOUT.baseMs + 1000;
    assert.equal((await login(password)).status, 200, 'unlocked after the backoff');
  } finally {
    Date.now = realNow;
  }
});

test('login is rate limited per client address (core httpRateLimit)', async () => {
  const ip = freshIp();
  let last;
  for (let i = 0; i <= LOGIN_LIMIT.max; i++) {
    last = await browser().post('/api/accounts/login', { username: `spray${i}`, password: 'whatever1' }, { headers: { 'X-Forwarded-For': ip } });
  }
  assert.equal(last.status, 429);
  assert.ok(Number(last.headers.get('retry-after')) > 0);
  const elsewhere = await browser().post('/api/accounts/login', { username: 'spray0', password: 'whatever1' }, { headers: { 'X-Forwarded-For': freshIp() } });
  assert.equal(elsewhere.status, 401);
});

// --------------------------------------------------------------- recovery & password

test('recovery codes are one-time, reset the password and sign out other sessions', async () => {
  const a = browser();
  const { username, res } = await signup(a);
  const [code1, code2] = res.body.recoveryCodes;
  const b = browser();
  const r = await b.post('/api/accounts/recover', { username, code: code1.toUpperCase().replace('-', ' '), newPassword: 'brand new secret' });
  assert.equal(r.status, 200, r.body?.error);
  assert.equal(r.body.account.recoveryCodesLeft, 7);
  assert.equal((await a.get('/api/accounts/me')).body.account, null, 'old sessions are gone');
  assert.equal((await browser().post('/api/accounts/recover', { username, code: code1, newPassword: 'another secret 1' })).status, 401, 'one-time');
  assert.equal((await browser().post('/api/accounts/login', { username, password: 'correct horse battery' })).status, 401);
  assert.equal((await browser().post('/api/accounts/login', { username, password: 'brand new secret' })).status, 200);

  // Regenerating needs the password and invalidates the old set.
  assert.equal((await b.post('/api/accounts/recovery-codes', { password: 'wrong one!' })).status, 403);
  const regen = await b.post('/api/accounts/recovery-codes', { password: 'brand new secret' });
  assert.equal(regen.body.recoveryCodes.length, 8);
  assert.equal((await browser().post('/api/accounts/recover', { username, code: code2, newPassword: 'another secret 1' })).status, 401, 'old codes are void');
});

test('change password requires the current one and signs out other devices', async () => {
  const a = browser();
  const { username, password } = await signup(a);
  const other = browser();
  await other.post('/api/accounts/login', { username, password });
  assert.equal((await a.post('/api/accounts/password', { currentPassword: 'not it at all', newPassword: 'fresh password 9' })).status, 403);
  assert.equal((await a.post('/api/accounts/password', { currentPassword: password, newPassword: 'short' })).status, 400);
  const ok = await a.post('/api/accounts/password', { currentPassword: password, newPassword: 'fresh password 9' });
  assert.equal(ok.status, 200, ok.body?.error);
  assert.ok((await a.get('/api/accounts/me')).body.account, 'this device stays signed in');
  assert.equal((await other.get('/api/accounts/me')).body.account, null);
  assert.equal((await browser().post('/api/accounts/login', { username, password: 'fresh password 9' })).status, 200);
});

// --------------------------------------------------------------- sessions

test('sessions expire (absolute and idle) and the cookie is cleared', async () => {
  const b = browser();
  await signup(b);
  const id = sha256(b.cookies.get('rh_session'));
  srv.db.prepare('UPDATE account_sessions SET expires_at = ? WHERE id = ?').run(Date.now() - 1, id);
  const me = await b.get('/api/accounts/me');
  assert.equal(me.body.account, null);
  assert.equal(me.body.expired, true);
  assert.match(b.lastSetCookie, /Max-Age=0/);
  assert.equal(srv.db.prepare('SELECT COUNT(*) AS n FROM account_sessions WHERE id = ?').get(id).n, 0);
  const w = await b.patch('/api/accounts/me', { displayName: 'x' }, { csrf: false });
  assert.equal(w.status, 401);

  const c = browser();
  const { username, password } = await signup(c);
  const id2 = sha256(c.cookies.get('rh_session'));
  srv.db.prepare('UPDATE account_sessions SET last_seen = ? WHERE id = ?').run(Date.now() - 15 * 86_400_000, id2);
  assert.equal((await c.get('/api/accounts/me')).body.account, null, 'idle too long');
  await c.post('/api/accounts/login', { username, password });
  assert.ok((await c.get('/api/accounts/me')).body.account);

  // Garbage cookies are ignored.
  const g = browser();
  g.cookies.set('rh_session', 'not-a-valid-token');
  assert.equal((await g.get('/api/accounts/me')).body.account, null);
});

// --------------------------------------------------------------- seats

test('claim guest seats, list them as My tables, and open the GM seat on another device', async () => {
  const laptop = browser();
  const { username, password } = await signup(laptop, { displayName: 'Mira' });
  // Guest play first: a table as GM and a seat as a player elsewhere.
  const mine = await createRoom('Curse of Strahd', 'Mira');
  const theirs = await createRoom('Their game', 'Other GM');
  const seat = await joinAsGuest(theirs.room.code, 'Mira the bard');

  const claim = await laptop.post('/api/accounts/tables/claim', {
    seats: [
      { code: mine.room.code, key: mine.key },
      { code: theirs.room.code, key: seat.key },
      { code: theirs.room.code, key: 'x'.repeat(32) },
      { code: 'NOPE99', key: mine.key },
      { code: '<script>', key: mine.key },
    ],
  });
  assert.equal(claim.status, 200, claim.body?.error);
  assert.deepEqual(claim.body.claimed.map((c) => c.role).sort(), ['gm', 'player']);
  assert.deepEqual(claim.body.invalid.sort(), [theirs.room.code, 'NOPE99'].sort());

  // Keys are sealed at rest.
  for (const row of srv.db.prepare('SELECT key_sealed FROM account_seats').all()) {
    assert.ok(!row.key_sealed.includes(mine.key) && !row.key_sealed.includes(seat.key));
  }

  const list = await laptop.get('/api/accounts/tables');
  assert.equal(list.body.tables.length, 2);
  const gmTable = list.body.tables.find((t) => t.code === mine.room.code);
  assert.equal(gmTable.role, 'gm');
  assert.equal(gmTable.name, 'Curse of Strahd');
  assert.equal(gmTable.playerName, 'Mira');
  assert.ok(gmTable.lastActive > 0);
  assert.equal(list.body.tables.find((t) => t.code === theirs.room.code).role, 'player');

  // A phone with no local keys: sign in, open the table, join as GM.
  const phone = browser();
  await phone.post('/api/accounts/login', { username, password });
  const open = await phone.post(`/api/accounts/tables/${mine.room.code}/open`);
  assert.equal(open.status, 200, open.body?.error);
  assert.equal(open.body.me.role, 'gm');
  const s = await client();
  const ack = await request(s, 'room:join', { code: mine.room.code, name: 'Mira', key: open.body.key });
  assert.equal(ack.ok, true);
  assert.equal(ack.me.role, 'gm');
  assert.equal(ack.me.id, mine.me.id, 'the same GM identity, not a new player');
  // The laptop's key still works too (no key reset).
  const s2 = await client();
  assert.equal((await request(s2, 'room:join', { code: mine.room.code, name: 'Mira', key: mine.key })).me.role, 'gm');

  // Opening needs the session's CSRF token, and a stranger cannot open it.
  assert.equal((await phone.post(`/api/accounts/tables/${mine.room.code}/open`, {}, { csrf: false })).status, 403);
  const stranger = browser();
  await signup(stranger);
  assert.equal((await stranger.post(`/api/accounts/tables/${mine.room.code}/open`)).status, 404);
  // A seat belongs to one account: someone else holding the key cannot take it over.
  const conflict = await stranger.post('/api/accounts/tables/claim', { seats: [{ code: mine.room.code, key: mine.key }] });
  assert.deepEqual(conflict.body.conflicts, [mine.room.code]);

  // GM re-keys the player's seat: the account must not override that.
  const newKey = srv.rooms.resetPlayerKey(theirs.room.code, seat.me.id);
  const stale = await phone.post(`/api/accounts/tables/${theirs.room.code}/open`);
  assert.equal(stale.status, 409);
  // Re-claiming with the new key (opening the fresh invite while signed in) heals it.
  await phone.post('/api/accounts/tables/claim', { seats: [{ code: theirs.room.code, key: newKey }] });
  assert.equal((await phone.post(`/api/accounts/tables/${theirs.room.code}/open`)).body.key, newKey);

  // Unlink.
  assert.equal((await phone.post(`/api/accounts/tables/${theirs.room.code}/unlink`)).status, 200);
  assert.equal((await phone.get('/api/accounts/tables')).body.tables.length, 1);

  // A deleted room drops its seat links.
  assert.equal(srv.rooms.deleteRoom(mine.room.code, { force: true }), true);
  assert.equal((await phone.get('/api/accounts/tables')).body.tables.length, 0);
  assert.equal(srv.db.prepare('SELECT COUNT(*) AS n FROM account_seats WHERE room_code = ?').get(mine.room.code).n, 0);
});

test('room exports contain no account credentials (backup contract)', async () => {
  const b = browser();
  const { username, res } = await signup(b, { displayName: 'Archivist' });
  const room = await createRoom('Exported', 'Archivist');
  const gm = await client();
  await request(gm, 'room:join', { code: room.room.code, name: 'Archivist', key: room.key });
  await b.post('/api/accounts/tables/claim', { seats: [{ code: room.room.code, key: room.key }] });
  const exp = await fetch(`${srv.url}/api/rooms/${room.room.code}/backup?chat=1`, { headers: { 'X-Player-Key': room.key } });
  assert.equal(exp.status, 200);
  const zip = readZip(Buffer.from(await exp.arrayBuffer()));
  assert.ok(zip.has('manifest.json'));
  const text = zip.names.map((n) => `${n}\n${zip.read(n).toString('utf8')}`).join('\n');
  assert.ok(text.includes('Archivist'), 'the export itself has the room data');
  const acct = srv.db.prepare('SELECT * FROM accounts WHERE username = ?').get(username);
  const seatRow = srv.db.prepare('SELECT * FROM account_seats WHERE room_code = ?').get(room.room.code);
  for (const secret of [acct.pass_hash, acct.id, username, seatRow.key_sealed, room.key, b.cookies.get('rh_session'), b.csrf, ...res.body.recoveryCodes]) {
    assert.ok(!text.includes(secret), `export leaks ${secret.slice(0, 12)}…`);
  }
  assert.ok(!/scrypt\$/.test(text));
});

// --------------------------------------------------------------- deletion

test('delete account: needs the password; keeps tables by default, or deletes the tables you GM', async () => {
  const b = browser();
  const { username, password } = await signup(b);
  const kept = await createRoom('Kept table', 'Keeper');
  await b.post('/api/accounts/tables/claim', { seats: [{ code: kept.room.code, key: kept.key }] });
  const id = srv.db.prepare('SELECT id FROM accounts WHERE username = ?').get(username).id;

  assert.equal((await b.post('/api/accounts/me/delete', { password: 'wrong password' })).status, 403);
  assert.equal((await b.post('/api/accounts/me/delete', { password }, { csrf: false })).status, 403);
  const del = await b.post('/api/accounts/me/delete', { password });
  assert.equal(del.status, 200, del.body?.error);
  assert.equal(del.body.deletedTables, 0);
  for (const t of ['accounts', 'account_sessions', 'account_recovery', 'account_seats']) {
    const col = t === 'accounts' ? 'id' : 'account_id';
    assert.equal(srv.db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE ${col} = ?`).get(id).n, 0, `${t} wiped`);
  }
  assert.equal((await b.get('/api/accounts/me')).body.account, null);
  assert.equal((await browser().post('/api/accounts/login', { username, password })).status, 401);
  // The table and its guest key still work.
  const s = await client();
  assert.equal((await request(s, 'room:join', { code: kept.room.code, name: 'Keeper', key: kept.key })).me.role, 'gm');
  // The username is free again.
  assert.equal((await browser().post('/api/accounts/signup', { username, password: 'yet another pw' })).status, 201);

  // With deleteTables: GM tables go, player seats elsewhere stay.
  const c = browser();
  const u2 = await signup(c);
  const gmRoom = await createRoom('Doomed', 'Doomed GM');
  const otherRoom = await createRoom('Survivor', 'Other');
  const seat = await joinAsGuest(otherRoom.room.code, 'Visitor');
  await c.post('/api/accounts/tables/claim', { seats: [{ code: gmRoom.room.code, key: gmRoom.key }, { code: otherRoom.room.code, key: seat.key }] });
  const del2 = await c.post('/api/accounts/me/delete', { password: u2.password, deleteTables: true });
  assert.equal(del2.body.deletedTables, 1);
  assert.equal(srv.rooms.getRoom(gmRoom.room.code), null);
  assert.ok(srv.rooms.getRoom(otherRoom.room.code));
});
