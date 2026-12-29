// F-061 Room security: join policies, waiting room, invite links, kick / ban / unban,
// co-GMs and ownership, join rate limits, existence hiding, backups, spectators.
//
// Clients "come from" a non-loopback address through X-Forwarded-For (the server
// trusts it from a loopback peer), because every per-IP limit exempts loopback.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import { readZip } from '../server/modules/backup/zip.js';
import { JOIN_LIMIT, normalizeIp } from '../server/modules/roomsecurity/index.js';

const quiet = { log() {}, info() {}, warn() {}, error() {}, debug() {} };
let srv;
let dataDir;
const clients = [];
let ipSeq = 10;
const freshIp = () => `203.0.113.${ipSeq++}`;

before(async () => {
  process.env.ACCOUNTS_SCRYPT_N = '4096';
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-roomsecurity-'));
  srv = await startServer({ port: 0, host: '127.0.0.1', dataDir, log: quiet });
});
after(async () => {
  for (const c of clients) c.disconnect();
  await srv.close();
  delete process.env.ACCOUNTS_SCRYPT_N;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function client({ ip = freshIp(), cookie } = {}) {
  const extraHeaders = { 'X-Forwarded-For': ip };
  if (cookie) extraHeaders.Cookie = cookie;
  const socket = connect(srv.url, { transports: ['websocket'], forceNew: true, reconnection: false, extraHeaders });
  socket.ip = ip;
  socket.seen = [];
  socket.onAny((event, data) => socket.seen.push({ event, data }));
  clients.push(socket);
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', reject);
  });
}
const request = (socket, event, data = {}) => socket.timeout(3000).emitWithAck(event, data);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function ok(promise) {
  const res = await promise;
  assert.equal(res.ok, true, res.error);
  return res;
}
async function fails(promise, re) {
  const res = await promise;
  assert.equal(res.ok, false, 'expected the call to fail');
  if (re) assert.match(res.error, re);
  return res;
}
function nextEvent(socket, event, predicate = () => true, ms = 3000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`Timed out waiting for ${event}`));
    }, ms);
    function handler(data) {
      if (!predicate(data)) return;
      clearTimeout(timer);
      socket.off(event, handler);
      resolve(data);
    }
    socket.on(event, handler);
  });
}
const disconnected = (socket, ms = 3000) =>
  socket.connected
    ? new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('still connected')), ms);
        socket.once('disconnect', (reason) => {
          clearTimeout(t);
          resolve(reason);
        });
      })
    : Promise.resolve('already');

/** A room with a GM and named players (open policy while they join). */
async function room(names = []) {
  const res = await fetch(`${srv.url}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomName: 'Gatehouse', playerName: 'DM' }),
  });
  const { room: r, key: gmKey } = await res.json();
  const gm = await client();
  const gmJoin = await ok(request(gm, 'room:join', { code: r.code, name: 'DM', key: gmKey }));
  await ok(request(gm, 'room:sync'));
  const players = {};
  for (const name of names) {
    const s = await client();
    const j = await ok(request(s, 'room:join', { code: r.code, name }));
    await ok(request(s, 'room:sync'));
    players[name] = { socket: s, key: j.key, id: j.me.id };
  }
  return { code: r.code, gm, gmKey, gmId: gmJoin.me.id, players };
}
const setPolicy = (r, policy) => ok(request(r.gm, 'roomsecurity:policy', { policy }));
const presence = (code) => srv.rooms.presence(code);

test('ip normalisation: IPv4-mapped and IPv6 /64', () => {
  assert.equal(normalizeIp('::ffff:198.51.100.7'), '198.51.100.7');
  assert.equal(normalizeIp('2001:db8:1:2:aaaa::1'), '2001:db8:1:2::/64');
  assert.equal(normalizeIp('2001:0db8:0001:0002:ffff:0:0:9'), '2001:db8:1:2::/64');
  assert.equal(normalizeIp(''), null);
});

test('open is the default: anyone with the code joins (backward compatible)', async () => {
  const r = await room();
  const state = await ok(request(r.gm, 'roomsecurity:get'));
  assert.equal(state.state.policy, 'open');
  assert.equal(state.state.ownerId, r.gmId);
  const s = await client();
  const j = await ok(request(s, 'room:join', { code: r.code, name: 'Walk-in' }));
  assert.ok(j.key);
  // Players cannot change the policy or read the GM view.
  await fails(request(s, 'roomsecurity:policy', { policy: 'locked' }), /GM/);
  await fails(request(s, 'roomsecurity:get'), /GM/);
  await fails(request(r.gm, 'roomsecurity:policy', { policy: 'secret' }), /Unknown/);
});

test('approval: newcomers wait, GMs approve or deny, seats rejoin freely', async () => {
  const r = await room(['Ayla']);
  await setPolicy(r, 'approval');

  // An existing seat rejoins without approval.
  const back = await client();
  await ok(request(back, 'room:join', { code: r.code, name: 'Ayla', key: r.players.Ayla.key }));

  // A newcomer is told to wait; nothing was created.
  const before = presence(r.code).length;
  const nc = await client();
  const denied = await fails(request(nc, 'room:join', { code: r.code, name: 'Newbie' }));
  assert.equal(denied.code, 'approval_required');
  assert.equal(presence(r.code).length, before);

  // Knock: the GM gets a request event and it is in the GM state.
  const gotReq = nextEvent(r.gm, 'roomsecurity:request');
  const knock = await ok(request(nc, 'roomsecurity:knock', { code: r.code, name: 'Newbie' }));
  assert.equal(knock.policy, 'approval');
  assert.equal(knock.gmOnline, true);
  const req = await gotReq;
  assert.equal(req.name, 'Newbie');
  assert.equal((await ok(request(r.gm, 'roomsecurity:get'))).state.requests.length, 1);
  // Players never see requests.
  assert.ok(!r.players.Ayla.socket.seen.some((e) => e.event.startsWith('roomsecurity:request')));
  await fails(request(r.players.Ayla.socket, 'roomsecurity:decide', { id: req.id, approve: true }), /GM/);

  // Approve -> ticket -> join.
  const decision = nextEvent(nc, 'roomsecurity:decision');
  await ok(request(r.gm, 'roomsecurity:decide', { id: req.id, approve: true }));
  const d = await decision;
  assert.equal(d.approved, true);
  // A ticket is bound to the approved name and single use.
  await fails(request(nc, 'room:join', { code: r.code, name: 'Someone else', approval: d.ticket }));
  const nc2 = await client();
  await ok(request(nc2, 'roomsecurity:knock', { code: r.code, name: 'Newbie' }));
  const req2 = (await ok(request(r.gm, 'roomsecurity:get'))).state.requests.find((x) => x.name === 'Newbie');
  const d2p = nextEvent(nc2, 'roomsecurity:decision');
  await ok(request(r.gm, 'roomsecurity:decide', { id: req2.id, approve: true }));
  const d2 = await d2p;
  const joined = await ok(request(nc2, 'room:join', { code: r.code, name: 'Newbie', approval: d2.ticket }));
  assert.ok(joined.key);
  assert.ok(presence(r.code).some((p) => p.name === 'Newbie'));
  const nc3 = await client();
  await fails(request(nc3, 'room:join', { code: r.code, name: 'Newbie', approval: d2.ticket }));

  // Deny.
  const nd = await client();
  await ok(request(nd, 'roomsecurity:knock', { code: r.code, name: 'Rando' }));
  const rq = (await ok(request(r.gm, 'roomsecurity:get'))).state.requests.find((x) => x.name === 'Rando');
  const no = nextEvent(nd, 'roomsecurity:decision');
  await ok(request(r.gm, 'roomsecurity:decide', { id: rq.id, approve: false }));
  assert.equal((await no).approved, false);
  // A denied address waits before knocking again.
  await fails(request(nd, 'roomsecurity:knock', { code: r.code, name: 'Rando' }), /did not let you in/);

  // Cancel and disconnect both withdraw a request.
  const c1 = await client();
  await ok(request(c1, 'roomsecurity:knock', { code: r.code, name: 'Canceller' }));
  await ok(request(c1, 'roomsecurity:cancel'));
  const c2 = await client();
  await ok(request(c2, 'roomsecurity:knock', { code: r.code, name: 'Leaver' }));
  c2.disconnect();
  await wait(100);
  const left = (await ok(request(r.gm, 'roomsecurity:get'))).state.requests.map((x) => x.name);
  assert.ok(!left.includes('Canceller') && !left.includes('Leaver'), left.join());

  // Opening the table tells waiting newcomers to just join.
  const c3 = await client();
  await ok(request(c3, 'roomsecurity:knock', { code: r.code, name: 'Patient' }));
  const opened = nextEvent(c3, 'roomsecurity:decision');
  await setPolicy(r, 'open');
  assert.equal((await opened).open, true);
  await ok(request(c3, 'room:join', { code: r.code, name: 'Patient' }));
});

test('locked: no new seats, existing seats and GMs rejoin', async () => {
  const r = await room(['Bram']);
  await setPolicy(r, 'locked');
  const s = await client();
  const res = await fails(request(s, 'room:join', { code: r.code, name: 'Crasher' }), /locked/);
  assert.equal(res.code, 'join_denied');
  await fails(request(s, 'roomsecurity:knock', { code: r.code, name: 'Crasher' }), /locked/);
  const b = await client();
  await ok(request(b, 'room:join', { code: r.code, name: 'Bram', key: r.players.Bram.key }));
  const g = await client();
  await ok(request(g, 'room:join', { code: r.code, name: 'DM', key: r.gmKey }));
});

test('invite links bypass approval and the lock; uses, expiry and revoke are enforced', async () => {
  const r = await room();
  await setPolicy(r, 'approval');
  const { invite } = await ok(request(r.gm, 'roomsecurity:invite:create', { label: 'Discord', maxUses: 1 }));
  assert.match(invite.token, /^[A-Za-z0-9_-]{32}$/);

  // HTTP access check (landing page).
  const access = async (body, ip = freshIp()) => {
    const res = await fetch(`${srv.url}/api/roomsecurity/access`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  assert.deepEqual((await access({ code: r.code, invite: invite.token })).body, { ok: true, policy: 'approval', seat: false, invite: 'valid' });
  assert.equal((await access({ code: r.code, invite: 'x'.repeat(32) })).body.invite, 'invalid');
  assert.equal((await access({ code: r.code, key: r.gmKey })).body.seat, true);
  assert.equal((await access({ code: 'ZZZZZZ' })).status, 404);

  const a = await client();
  await ok(request(a, 'room:join', { code: r.code, name: 'Invited', invite: invite.token }));
  const b = await client();
  const used = await fails(request(b, 'room:join', { code: r.code, name: 'Second', invite: invite.token }));
  assert.equal(used.code, 'approval_required'); // used up: back to the normal rule
  let st = (await ok(request(r.gm, 'roomsecurity:get'))).state;
  assert.equal(st.invites.length, 0, 'used-up invites are pruned');

  // Unlimited invite, valid while locked; then revoked.
  await setPolicy(r, 'locked');
  const { invite: multi } = await ok(request(r.gm, 'roomsecurity:invite:create', { maxUses: 0, expiresMin: 60 }));
  for (const n of ['One', 'Two']) {
    const s = await client();
    await ok(request(s, 'room:join', { code: r.code, name: n, invite: multi.token }));
  }
  await ok(request(r.gm, 'roomsecurity:invite:revoke', { id: multi.id }));
  const c = await client();
  await fails(request(c, 'room:join', { code: r.code, name: 'Three', invite: multi.token }), /locked/);

  // Expired.
  const { invite: old } = await ok(request(r.gm, 'roomsecurity:invite:create', { expiresMin: 5 }));
  srv.db.prepare('UPDATE roomsecurity_invites SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, old.id);
  const d = await client();
  await fails(request(d, 'room:join', { code: r.code, name: 'Late', invite: old.token }), /locked/);

  // The GM view never goes to players, and the invite token is never in a player's traffic.
  st = (await ok(request(r.gm, 'roomsecurity:get'))).state;
  assert.ok(st.invites.every((i) => i.id !== old.id));
  await fails(request(a, 'roomsecurity:invite:create', {}), /GM/);
  assert.ok(!JSON.stringify(a.seen).includes(multi.token));
});

test('kick disconnects, keeps the seat and holds a short cooldown', async () => {
  const r = await room(['Cael', 'Dara']);
  const cael = r.players.Cael;
  await fails(request(cael.socket, 'roomsecurity:kick', { playerId: r.players.Dara.id }), /GM/);
  await fails(request(r.gm, 'roomsecurity:kick', { playerId: r.gmId }), /yourself/);

  const removed = nextEvent(cael.socket, 'roomsecurity:removed');
  const gone = disconnected(cael.socket);
  await ok(request(r.gm, 'roomsecurity:kick', { playerId: cael.id }));
  assert.equal((await removed).kind, 'kick');
  assert.equal(await gone, 'io server disconnect');
  assert.ok(presence(r.code).some((p) => p.id === cael.id && !p.online), 'seat kept');

  const again = await client();
  const res = await fails(request(again, 'room:join', { code: r.code, name: 'Cael', key: cael.key }), /removed/);
  assert.equal(res.code, 'join_denied');
  await fails(request(r.gm, 'roomsecurity:kick', { playerId: cael.id }), /not connected/);
});

test('ban: key reset, account link removed, seat + IP + account blocked, unban', async () => {
  const r = await room(['Eryn', 'Fenn']);
  const eryn = r.players.Eryn;
  // Fenn has an account linked to the seat (signed-in socket).
  const signup = await fetch(`${srv.url}/api/accounts/signup`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: `fenn${process.pid % 1000}`, password: 'correct horse battery' }) });
  assert.equal(signup.status, 201);
  const cookie = signup.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const me = await (await fetch(`${srv.url}/api/accounts/me`, { headers: { Cookie: cookie } })).json();
  const claim = await fetch(`${srv.url}/api/accounts/tables/claim`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': me.csrf, Origin: srv.url },
    body: JSON.stringify({ seats: [{ code: r.code, key: r.players.Fenn.key }] }),
  });
  assert.equal(claim.status, 200);
  assert.ok(srv.services.accounts.ownerOfSeat(r.code, r.players.Fenn.id));

  await fails(request(r.gm, 'roomsecurity:ban', { playerId: r.gmId }), /GM/);
  await fails(request(eryn.socket, 'roomsecurity:ban', { playerId: r.players.Fenn.id }), /GM/);

  // Ban Eryn with her address.
  const removed = nextEvent(eryn.socket, 'roomsecurity:removed');
  const res = await ok(request(r.gm, 'roomsecurity:ban', { playerId: eryn.id, ip: true }));
  assert.equal(res.ban.ip, true);
  assert.equal((await removed).kind, 'ban');
  await disconnected(eryn.socket);
  assert.equal(srv.rooms.authenticate(r.code, eryn.key), null, 'old key no longer works');
  const keyFetch = await fetch(`${srv.url}/api/rooms/${r.code}/backup`, { headers: { 'X-Player-Key': eryn.key } }); // 401 (not a member), not 403 (player)
  assert.equal(keyFetch.status, 401);

  // Same address: every answer looks like an unknown room.
  const sameIp = await client({ ip: eryn.socket.ip });
  const unknown = await fails(request(sameIp, 'room:join', { code: 'QQQQQQ', name: 'x' }));
  const blocked = await fails(request(sameIp, 'room:join', { code: r.code, name: 'Totally new', key: eryn.key }));
  assert.equal(blocked.error, unknown.error);
  assert.equal(blocked.error, 'Room not found');
  await fails(request(sameIp, 'roomsecurity:knock', { code: r.code, name: 'x' }), /not found/);
  const lookup = await fetch(`${srv.url}/api/rooms/${r.code}`, { headers: { 'X-Forwarded-For': eryn.socket.ip } });
  assert.equal(lookup.status, 404);
  const accessRes = await fetch(`${srv.url}/api/roomsecurity/access`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': eryn.socket.ip }, body: JSON.stringify({ code: r.code }) });
  assert.equal(accessRes.status, 404);
  // Another address may still join (open table).
  const other = await client();
  await ok(request(other, 'room:join', { code: r.code, name: 'Neighbour' }));

  // Ban Fenn (seat only): the account link goes and the account cannot take a new seat.
  const fenn = await ok(request(r.gm, 'roomsecurity:ban', { playerId: r.players.Fenn.id }));
  assert.equal(fenn.ban.account, true);
  assert.equal(fenn.ban.ip, false);
  assert.equal(srv.services.accounts.ownerOfSeat(r.code, r.players.Fenn.id), null);
  const signedIn = await client({ cookie });
  await fails(request(signedIn, 'room:join', { code: r.code, name: 'Fenn again' }), /not found/);
  const anonymous = await client({ ip: signedIn.ip });
  await ok(request(anonymous, 'room:join', { code: r.code, name: 'Fenn incognito' })); // seat-only ban: address not blocked

  // GM view, seat link refused while banned, double ban refused.
  const st = (await ok(request(r.gm, 'roomsecurity:get'))).state;
  assert.equal(st.bans.length, 2);
  assert.ok(st.bans.every((b) => !('ipHash' in b) && !('accountId' in b)), 'hashes stay on the server');
  await fails(request(r.gm, 'roomsecurity:ban', { playerId: eryn.id }), /already/);
  await fails(request(r.gm, 'roomsecurity:seatlink', { playerId: eryn.id }), /Lift the ban/);

  // Unban: the address may join again, and the GM can re-issue the seat.
  const banId = st.bans.find((b) => b.playerId === eryn.id).id;
  await ok(request(r.gm, 'roomsecurity:unban', { id: banId }));
  const back = await client({ ip: eryn.socket.ip });
  await ok(request(back, 'room:join', { code: r.code, name: 'Eryn new' }));
  const { link } = await ok(request(r.gm, 'roomsecurity:seatlink', { playerId: eryn.id }));
  const newKey = link.split('#key=')[1];
  assert.equal(srv.rooms.authenticate(r.code, newKey)?.id, eryn.id);
  await fails(request(r.gm, 'roomsecurity:unban', { id: banId }), /not found/);
});

test('co-GM: promote, owner-only demote / transfer, co-GMs cannot take over', async () => {
  const r = await room(['Gwen', 'Hal']);
  const gwen = r.players.Gwen;
  const roleEvt = nextEvent(gwen.socket, 'roomsecurity:role');
  await ok(request(r.gm, 'roomsecurity:promote', { playerId: gwen.id }));
  assert.equal((await roleEvt).role, 'gm');
  assert.equal(presence(r.code).find((p) => p.id === gwen.id).role, 'gm');
  // Her live socket is in the GM channel now (receives GM-only state), and GM handlers accept her.
  const stEvt = nextEvent(gwen.socket, 'roomsecurity:state');
  await setPolicy(r, 'approval');
  assert.equal((await stEvt).policy, 'approval');
  await ok(request(gwen.socket, 'roomsecurity:get'));
  // The role survives a reload (stored in room_players).
  const reloaded = await client();
  const j = await ok(request(reloaded, 'room:join', { code: r.code, name: 'Gwen', key: gwen.key }));
  assert.equal(j.me.role, 'gm');

  // A co-GM cannot demote, kick or ban the owner, nor transfer ownership.
  await fails(request(gwen.socket, 'roomsecurity:demote', { playerId: r.gmId }), /owner/);
  await fails(request(gwen.socket, 'roomsecurity:kick', { playerId: r.gmId }), /owner/);
  await fails(request(gwen.socket, 'roomsecurity:ban', { playerId: r.gmId }), /GM/);
  await fails(request(gwen.socket, 'roomsecurity:transfer', { playerId: gwen.id }), /owner/);
  // A co-GM may promote players and kick them.
  await ok(request(gwen.socket, 'roomsecurity:promote', { playerId: r.players.Hal.id }));

  // Owner demotes Hal; Hal leaves the GM channel.
  await ok(request(r.gm, 'roomsecurity:demote', { playerId: r.players.Hal.id }));
  assert.equal(presence(r.code).find((p) => p.id === r.players.Hal.id).role, 'player');
  r.players.Hal.socket.seen.length = 0;
  await setPolicy(r, 'open');
  await wait(50);
  assert.ok(!r.players.Hal.socket.seen.some((e) => e.event === 'roomsecurity:state'), 'demoted player gets no GM state');
  await fails(request(r.players.Hal.socket, 'roomsecurity:get'), /GM/);

  // Transfer: Gwen owns the table, the old owner is a co-GM she can demote.
  await ok(request(r.gm, 'roomsecurity:transfer', { playerId: gwen.id }));
  assert.equal((await ok(request(r.gm, 'roomsecurity:get'))).state.ownerId, gwen.id);
  await fails(request(r.gm, 'roomsecurity:demote', { playerId: gwen.id }), /owner/);
  await ok(request(gwen.socket, 'roomsecurity:demote', { playerId: r.gmId }));
  assert.equal(presence(r.code).find((p) => p.id === r.gmId).role, 'player');
  await fails(request(gwen.socket, 'roomsecurity:demote', { playerId: gwen.id }), /Transfer ownership first/);
});

test('join attempts are rate limited per address (guesses included), others unaffected', async () => {
  const ip = freshIp();
  const results = [];
  for (let i = 0; i < Math.ceil((JOIN_LIMIT.max + 4) / 4); i++) {
    const s = await client({ ip });
    for (let k = 0; k < 4; k++) results.push(await request(s, 'room:join', { code: `GUES${String.fromCharCode(65 + i)}${String.fromCharCode(65 + k)}`, name: 'Guesser' }));
  }
  const limited = results.filter((r) => /Too many attempts/.test(r.error ?? ''));
  assert.ok(limited.length >= 1, JSON.stringify(results.slice(-3)));
  assert.equal(results.filter((r) => r.error === 'Room not found').length, JOIN_LIMIT.max);
  assert.equal(limited[0].code, 'join_denied');
  // Another address is fine, and so is resuming an existing seat from the limited one.
  const r = await room(['Ivo']);
  const fine = await client();
  await ok(request(fine, 'room:join', { code: r.code, name: 'Fresh' }));
  const seat = await client({ ip });
  await ok(request(seat, 'room:join', { code: r.code, name: 'Ivo', key: r.players.Ivo.key }));
});

test('spectators are unaffected by approval, lock and bans', async () => {
  const r = await room(['Jory']);
  await setPolicy(r, 'locked');
  const { invite } = await ok(request(r.gm, 'spectator:invite:create', { label: 'OBS' }));
  const spec = await client();
  const j = await ok(request(spec, 'spectator:join', { token: invite.token }));
  assert.equal(j.me.role, 'spectator');
  await ok(request(spec, 'room:sync'));
  // GM-only room security events are refused, and spectators cannot be kicked/banned as players.
  await fails(request(spec, 'roomsecurity:get'));
  await fails(request(spec, 'roomsecurity:policy', { policy: 'open' }));
  await fails(request(r.gm, 'roomsecurity:ban', { playerId: j.me.id }), /not found/);
  await fails(request(r.gm, 'roomsecurity:promote', { playerId: j.me.id }), /not found/);
  assert.ok(!spec.seen.some((e) => e.event === 'roomsecurity:state'));
});

test('backup keeps the policy and bans (mapped to seats), never invite secrets or hashes', async () => {
  const r = await room(['Kesh', 'Lio']);
  await setPolicy(r, 'approval');
  const { invite } = await ok(request(r.gm, 'roomsecurity:invite:create', { label: 'Secret' }));
  await ok(request(r.gm, 'roomsecurity:ban', { playerId: r.players.Kesh.id, ip: true }));
  const { buffer } = await srv.services.backup.exportRoom(r.code);
  const zip = readZip(buffer);
  const raw = zip.read('data/roomsecurity.json').toString();
  assert.ok(!raw.includes(invite.token));
  assert.ok(!/ipHash|accountId/.test(raw));
  const all = zip.names.map((n) => zip.read(n).toString('latin1')).join('\n');
  assert.ok(!all.includes(invite.token), 'invite token nowhere in the archive');

  const restored = await srv.services.backup.importArchive(buffer, { gmName: 'DM' });
  const code = restored.room.code;
  const s = srv.rooms.getState(code, 'roomsecurity');
  assert.equal(s.policy, 'approval');
  assert.equal(s.bans.length, 1);
  const seat = srv.rooms.getRoom(code).players.get(s.bans[0].playerId);
  assert.equal(seat?.name, 'Kesh');
  assert.ok(!s.bans[0].ipHash);
  // No invite links in the restored room.
  assert.equal(srv.db.prepare('SELECT COUNT(*) AS n FROM roomsecurity_invites WHERE room_code = ?').get(code).n, 0);
});

test('room deletion drops invites', async () => {
  const r = await room();
  await ok(request(r.gm, 'roomsecurity:invite:create', {}));
  r.gm.disconnect();
  await wait(50);
  assert.equal(srv.rooms.deleteRoom(r.code, { force: true }), true);
  assert.equal(srv.db.prepare('SELECT COUNT(*) AS n FROM roomsecurity_invites WHERE room_code = ?').get(r.code).n, 0);
});
