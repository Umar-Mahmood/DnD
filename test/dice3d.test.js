// F-014 3D dice: geometry, face orientation, landing on the server result,
// the visibility gate, and the small theme-sharing server module.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import {
  geometry,
  orientationFor,
  topValue,
  qRotate,
  splitPercentile,
  joinPercentile,
  faceLabel,
  simulateThrow,
  poseAt,
  planRoll,
  diceFromExpression,
  MAX_ANIMATED_DICE,
  vec,
} from '../public/js/modules/dice3d-logic.js';

const KINDS = { d4: 4, d6: 6, d8: 8, d10: 10, d100t: 10, d12: 12, d20: 20 };
const close = (a, b, eps = 1e-6) => Math.abs(a - b) < eps;

// ------------------------------------------------------------------ geometry

test('each die has the right faces, every value exactly once, and planar convex faces', () => {
  const faceCounts = { d4: 4, d6: 6, d8: 8, d10: 10, d100t: 10, d12: 12, d20: 20 };
  const corners = { d4: 3, d6: 4, d8: 3, d10: 4, d100t: 4, d12: 5, d20: 3 };
  for (const [kind, sides] of Object.entries(KINDS)) {
    const geo = geometry(kind);
    assert.equal(geo.faces.length, faceCounts[kind], kind);
    for (const f of geo.faces) {
      assert.equal(f.idx.length, corners[kind], `${kind} face corners`);
      const d = vec.dot(f.normal, geo.verts[f.idx[0]]);
      for (const m of f.idx) assert.ok(close(vec.dot(f.normal, geo.verts[m]), d), `${kind} face is planar`);
      for (const v of geo.verts) assert.ok(vec.dot(f.normal, v) <= d + 1e-9, `${kind} is convex (outward normal)`);
      assert.ok(close(vec.dot(f.up, f.normal), 0), `${kind} text-up lies in the face`);
      assert.ok(f.inradius > 0.2, `${kind} has room for a number`);
    }
    const values = (geo.vertexValues ?? geo.faces.map((f) => f.value)).toSorted((a, b) => a - b);
    assert.deepEqual(values, Array.from({ length: sides }, (_, i) => i + 1), `${kind} values`);
  }
});

test('opposite faces add up to sides + 1, like real dice', () => {
  for (const kind of ['d6', 'd8', 'd10', 'd12', 'd20']) {
    const geo = geometry(kind);
    for (const f of geo.faces) {
      const opp = geo.faces.find((g) => vec.dot(g.normal, f.normal) < -1 + 1e-6);
      assert.ok(opp, `${kind} has an opposite face`);
      assert.equal(f.value + opp.value, geo.sides + 1, kind);
    }
  }
});

test('face labels: d10 shows 0 for ten, the d100 tens die shows 00-90', () => {
  assert.equal(faceLabel('d10', 10), '0');
  assert.equal(faceLabel('d10', 7), '7');
  assert.equal(faceLabel('d100t', 10), '00');
  assert.equal(faceLabel('d100t', 4), '40');
  assert.equal(faceLabel('d20', 20), '20');
  const labels = geometry('d100t').faces.map((f) => f.label).toSorted();
  assert.deepEqual(labels, ['00', '10', '20', '30', '40', '50', '60', '70', '80', '90']);
});

// --------------------------------------------------------------- orientation

test('orientationFor puts the value face up (d4: the value corner up) and reads upright', () => {
  for (const kind of Object.keys(KINDS)) {
    const geo = geometry(kind);
    for (const value of geo.vertexValues ?? geo.faces.map((f) => f.value)) {
      for (const yaw of [0, 0.4, -0.45, 2]) {
        const q = orientationFor(geo, value, yaw);
        assert.equal(topValue(geo, q), value, `${kind} ${value} yaw ${yaw}`);
        if (geo.vertexValues) {
          const v = vec.norm(geo.verts[geo.vertexValues.indexOf(value)]);
          assert.ok(close(qRotate(q, v)[2], 1), 'd4 corner points straight up');
        } else {
          const f = geo.faces.find((x) => x.value === value);
          const n = qRotate(q, f.normal);
          assert.ok(close(n[2], 1), `${kind} ${value} face normal points straight up`);
          const up = qRotate(q, f.up);
          assert.ok(close(up[0], -Math.sin(yaw)) && close(up[1], Math.cos(yaw)), 'number reads upright, turned by yaw');
        }
      }
    }
  }
});

test('topValue rejects nothing it should not: unknown values throw', () => {
  assert.throws(() => orientationFor(geometry('d6'), 7), RangeError);
  assert.throws(() => orientationFor(geometry('d4'), 0), RangeError);
});

test('d100 splits into tens + units dice and joins back for every value', () => {
  for (let v = 1; v <= 100; v++) {
    const { tens, units } = splitPercentile(v);
    assert.ok(tens >= 1 && tens <= 10 && units >= 1 && units <= 10);
    assert.equal(joinPercentile(tens, units), v);
  }
  assert.deepEqual(splitPercentile(100), { tens: 10, units: 10 }); // 00 + 0
  assert.deepEqual(splitPercentile(7), { tens: 10, units: 7 }); // 00 + 7
  assert.deepEqual(splitPercentile(70), { tens: 7, units: 10 }); // 70 + 0
  assert.throws(() => splitPercentile(0), RangeError);
  assert.throws(() => splitPercentile(101), RangeError);
});

// ------------------------------------------------------------------- physics

test('every simulated throw lands exactly on the server-decided values', () => {
  for (let seed = 1; seed <= 60; seed++) {
    const dice = [
      { kind: 'd20', value: 1 + (seed % 20) },
      { kind: 'd4', value: 1 + (seed % 4) },
      { kind: 'd6', value: 1 + (seed % 6) },
      { kind: 'd8', value: 1 + (seed % 8) },
      { kind: 'd12', value: 1 + (seed % 12) },
      { kind: 'd100t', value: 1 + (seed % 10) },
      { kind: 'd10', value: 1 + ((seed * 7) % 10) },
    ];
    const sim = simulateThrow({ dice, width: 900, height: 600, radius: 32, seed });
    assert.ok(sim.duration > 0.4 && sim.duration <= 4.5, `duration ${sim.duration}`);
    sim.dice.forEach((d, i) => {
      assert.equal(d.value, dice[i].value);
      const end = poseAt(sim, d, sim.duration);
      assert.equal(topValue(geometry(d.kind), end.q), dice[i].value, `seed ${seed} ${d.kind}`);
      // It stays on the table the whole time.
      for (let s = 0; s < sim.steps; s++) {
        const x = d.frames[s * 7];
        const y = d.frames[s * 7 + 1];
        assert.ok(x >= 31 && x <= 869 && y >= 31 && y <= 569, `seed ${seed} die ${i} off the table at step ${s}`);
      }
    });
  }
});

test('the same seed gives the same throw (every client sees the same tumble)', () => {
  const args = { dice: [{ kind: 'd20', value: 13 }, { kind: 'd6', value: 2 }], width: 800, height: 500, radius: 30, seed: 4242 };
  const a = simulateThrow(args);
  const b = simulateThrow(args);
  assert.equal(a.steps, b.steps);
  assert.deepEqual([...a.dice[0].frames], [...b.dice[0].frames]);
  const c = simulateThrow({ ...args, seed: 4243 });
  assert.notDeepEqual([...a.dice[0].frames.slice(0, 50)], [...c.dice[0].frames.slice(0, 50)]);
});

test('the tumble is real motion, not a fade: the die turns and travels before it lands', () => {
  const sim = simulateThrow({ dice: [{ kind: 'd20', value: 20 }], width: 900, height: 600, radius: 32, seed: 7 });
  const start = poseAt(sim, sim.dice[0], 0);
  const end = poseAt(sim, sim.dice[0], sim.duration);
  assert.ok(Math.hypot(end.p[0] - start.p[0], end.p[1] - start.p[1]) > 100, 'travels across the table');
  assert.ok(start.p[2] > end.p[2], 'starts in the air');
  const qd = Math.abs(start.q[0] * end.q[0] + start.q[1] * end.q[1] + start.q[2] * end.q[2] + start.q[3] * end.q[3]);
  assert.ok(qd < 0.999, 'orientation changes');
});

test('sealed dice (value null) still land flat on some face', () => {
  const sim = simulateThrow({ dice: [{ kind: 'd20', value: null }, { kind: 'd4', value: null }], width: 700, height: 500, radius: 28, seed: 9 });
  for (const d of sim.dice) assert.equal(topValue(geometry(d.kind), poseAt(sim, d, sim.duration).q), d.value);
});

// --------------------------------------------------------- visibility gate

const me = { id: 'p1', name: 'Thalia', role: 'player' };
const other = { id: 'p2', name: 'Borin', role: 'player' };
const gm = { id: 'g1', name: 'DM', role: 'gm' };
const rollMsg = (author, roll, extra = {}) => ({ id: 1, kind: 'roll', author, text: '', roll, ...extra });
const d20roll = (value, crit = null) => ({
  expression: '1d20+3',
  total: value + 3,
  crit,
  terms: [
    { kind: 'dice', sign: 1, sides: 20, rolls: [{ value, kept: true, exploded: false }] },
    { kind: 'const', sign: 1, value: 3 },
  ],
});

test('planRoll: a public roll animates in full for everyone, ignoring constants', () => {
  for (const viewer of [me, other, gm]) {
    const plan = planRoll(rollMsg(other, d20roll(14)), { meId: viewer.id });
    assert.equal(plan.mode, 'full');
    assert.deepEqual(plan.dice.map((d) => [d.kind, d.value]), [['d20', 14]]);
    assert.equal(plan.total, 17);
  }
});

test('planRoll: not a roll, or someone else’s roll with "show others" off, animates nothing', () => {
  assert.equal(planRoll({ kind: 'text', text: 'hi' }, { meId: me.id }).mode, 'none');
  assert.equal(planRoll(null).mode, 'none');
  assert.equal(planRoll(rollMsg(other, d20roll(5)), { meId: me.id, showOthers: false }).mode, 'none');
  assert.equal(planRoll(rollMsg(me, d20roll(5)), { meId: me.id, showOthers: false }).mode, 'full', 'own rolls always animate');
});

test('planRoll: a blind roll is sealed for its author (no values, no total, no crit) and nothing for others', () => {
  const redacted = { id: 9, kind: 'roll', author: me, text: 'Stealth', visibility: 'blind', hidden: true, roll: { expression: '2d20kh1+5' } };
  const plan = planRoll(redacted, { meId: me.id });
  assert.equal(plan.mode, 'sealed');
  assert.equal(plan.dice.length, 2);
  assert.ok(plan.dice.every((d) => d.kind === 'd20' && d.value === null));
  assert.equal(plan.total, null);
  assert.equal(plan.crit, null);
  // Any other viewer of a hidden message gets nothing at all (fail closed).
  assert.equal(planRoll(redacted, { meId: other.id }).mode, 'none');
  assert.equal(planRoll({ ...redacted, hidden: false, roll: { expression: '1d20' } }, { meId: me.id }).mode, 'none');
});

test('planRoll: crits mark the kept d20; dropped dice stay but are flagged', () => {
  const adv = {
    expression: '2d20kh1',
    total: 20,
    crit: 'success',
    terms: [{ kind: 'dice', sign: 1, sides: 20, rolls: [{ value: 4, kept: false }, { value: 20, kept: true }] }],
  };
  const plan = planRoll(rollMsg(me, adv), { meId: me.id });
  assert.equal(plan.crit, 'success');
  assert.deepEqual(plan.dice.map((d) => [d.value, d.kept, d.crit ?? null]), [[4, false, null], [20, true, 'success']]);
  const fumble = planRoll(rollMsg(me, d20roll(1, 'fail')), { meId: me.id });
  assert.equal(fumble.dice[0].crit, 'fail');
});

test('planRoll: d100 becomes a tens and a units die; odd dice and malformed values are skipped', () => {
  const roll = {
    expression: '1d100+1d3+1d6',
    total: 0,
    terms: [
      { kind: 'dice', sign: 1, sides: 100, rolls: [{ value: 100, kept: true }] },
      { kind: 'dice', sign: 1, sides: 3, rolls: [{ value: 2, kept: true }] },
      { kind: 'dice', sign: 1, sides: 6, rolls: [{ value: 9, kept: true }, { value: 'x', kept: true }, { value: 4, kept: true }] },
    ],
  };
  const plan = planRoll(rollMsg(me, roll), { meId: me.id });
  assert.deepEqual(plan.dice.map((d) => [d.kind, d.value]), [['d100t', 10], ['d10', 10], ['d6', 4]]);
  assert.equal(planRoll(rollMsg(me, { expression: '1d3', total: 2, terms: [{ kind: 'dice', sides: 3, rolls: [{ value: 2, kept: true }] }] }), { meId: me.id }).mode, 'none');
});

test('planRoll: too many dice skips the animation (chat shows the result at once)', () => {
  const many = { expression: '30d6', total: 90, terms: [{ kind: 'dice', sign: 1, sides: 6, rolls: Array.from({ length: 30 }, () => ({ value: 3, kept: true })) }] };
  assert.equal(planRoll(rollMsg(me, many), { meId: me.id }).reason, 'too-many');
  assert.equal(planRoll({ kind: 'roll', author: me, hidden: true, roll: { expression: '50d20' } }, { meId: me.id }).reason, 'too-many');
  const ok = { ...many, terms: [{ ...many.terms[0], rolls: many.terms[0].rolls.slice(0, MAX_ANIMATED_DICE) }] };
  assert.equal(planRoll(rollMsg(me, ok), { meId: me.id }).mode, 'full');
});

test('diceFromExpression reads dice groups for sealed rolls', () => {
  assert.deepEqual(diceFromExpression('2d20kh1+5'), [20, 20]);
  assert.deepEqual(diceFromExpression('d%+1d4-1d6'), [100, 4, 6]);
  assert.deepEqual(diceFromExpression(''), []);
  assert.equal(diceFromExpression('100d6').length, MAX_ANIMATED_DICE + 1);
});

// ------------------------------------------------------------ server + gate

const quiet = { log() {}, info() {}, warn() {}, error() {} };
let srv;
let dataDir;
const clients = [];

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-dice3d-test-'));
  srv = await startServer({ port: 0, host: '127.0.0.1', dataDir, log: quiet });
});

after(async () => {
  for (const c of clients) c.disconnect();
  await srv.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function client() {
  const socket = connect(srv.url, { transports: ['websocket'], forceNew: true, reconnection: false });
  clients.push(socket);
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', reject);
  });
}
const request = (socket, event, data = {}) => socket.timeout(3000).emitWithAck(event, data);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function record(socket) {
  const got = [];
  socket.onAny((event, data) => got.push({ event, data }));
  return got;
}

async function table() {
  const res = await fetch(`${srv.url}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomName: 'Dice Hall', playerName: 'DM' }),
  });
  const { room, key: gmKey } = await res.json();
  const g = await client();
  const gJoin = await request(g, 'room:join', { code: room.code, name: 'DM', key: gmKey });
  const a = await client();
  const aJoin = await request(a, 'room:join', { code: room.code, name: 'Thalia' });
  const b = await client();
  const bJoin = await request(b, 'room:join', { code: room.code, name: 'Borin' });
  for (const s of [g, a, b]) await request(s, 'room:sync');
  return { room, gm: g, gmMe: gJoin.me, a, aMe: aJoin.me, b, bMe: bJoin.me };
}

const rollsIn = (events) => events.filter((e) => (e.event === 'chat:message' || e.event === 'chat:revealed') && e.data?.kind === 'roll').map((e) => e.data);

test('end to end: what each viewer may animate for public, GM-only and blind rolls', async () => {
  const t = await table();
  const logs = { gm: record(t.gm), a: record(t.a), b: record(t.b) };
  await request(t.a, 'dice:roll', { expression: '1d20+2', visibility: 'public' });
  await request(t.a, 'dice:roll', { expression: '1d8', visibility: 'gm' });
  await request(t.a, 'dice:roll', { expression: '2d20kh1', visibility: 'blind' });
  await sleep(150);

  const plan = (viewer, msg) => planRoll(msg, { meId: viewer.id });
  const [gmRolls, aRolls, bRolls] = [rollsIn(logs.gm), rollsIn(logs.a), rollsIn(logs.b)];

  // GM: all three in full, landing on the real values.
  assert.equal(gmRolls.length, 3);
  for (const m of gmRolls) {
    const p = plan(t.gmMe, m);
    assert.equal(p.mode, 'full');
    const real = m.roll.terms.flatMap((x) => (x.kind === 'dice' ? x.rolls.map((r) => r.value) : []));
    assert.deepEqual(p.dice.map((d) => d.value), real);
  }
  // Roller: public + GM-only in full, the blind one sealed without any value.
  assert.equal(aRolls.length, 3);
  assert.deepEqual(aRolls.map((m) => plan(t.aMe, m).mode), ['full', 'full', 'sealed']);
  const sealed = plan(t.aMe, aRolls[2]);
  assert.ok(sealed.dice.every((d) => d.value === null) && sealed.total === null);
  // Bystander: only the public roll.
  assert.equal(bRolls.length, 1);
  assert.equal(plan(t.bMe, bRolls[0]).mode, 'full');
  assert.equal(bRolls[0].roll.expression, '1d20+2');

  // The GM reveals the blind roll: now the roller and the bystander animate it in full.
  const blindId = gmRolls[2].id;
  await request(t.gm, 'chat:reveal', { id: blindId });
  await sleep(150);
  const revealedB = rollsIn(logs.b).find((m) => m.id === blindId);
  assert.ok(revealedB);
  assert.equal(plan(t.bMe, revealedB).mode, 'full');
  assert.deepEqual(plan(t.bMe, revealedB).dice.map((d) => d.value), plan(t.gmMe, gmRolls[2]).dice.map((d) => d.value));
});

test('dice themes: validated, stored per player, broadcast and sent on sync', async () => {
  const t = await table();
  const changed = new Promise((resolve) => t.b.once('dice3d:theme', resolve));
  assert.deepEqual(await request(t.a, 'dice3d:theme', { theme: 'crimson' }), { ok: true, theme: 'crimson' });
  assert.deepEqual(await changed, { playerId: t.aMe.id, theme: 'crimson' });

  for (const bad of ['', 'X', '<script>', 'a'.repeat(40), 42, null]) {
    const res = await request(t.a, 'dice3d:theme', { theme: bad });
    assert.equal(res.ok, false, `rejects ${JSON.stringify(bad)}`);
  }
  await sleep(600); // rate limit: 2/s
  const themes = new Promise((resolve) => t.b.once('dice3d:themes', resolve));
  await request(t.b, 'room:sync');
  assert.deepEqual(await themes, { [t.aMe.id]: 'crimson' });
});
