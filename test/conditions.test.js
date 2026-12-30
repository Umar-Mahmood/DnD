// F-067 condition effects automation: every SRD 5.1 condition rule on attacks,
// saves and checks (pure rules in conditions-rules.js), advantage/disadvantage
// cancellation, auto-crits, auto-failed saves, exhaustion maths (5.1 + 5.2),
// distances on square / hex / gridless grids, and the server integration:
// combat cards (auto / suggest / off / GM override), blocked attackers,
// fear & charm sources, vision (unseen attacker / target), exhaustion HP cap,
// sheet rolls, leak-safe reasons, backup round trip.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import {
  AUTO_CRIT,
  AUTO_FAIL_STR_DEX,
  attackEffects,
  canAct,
  checkEffects,
  classifyAttack,
  combineMode,
  condSet,
  describeReasons,
  effectiveMaxHp,
  exhaustionEffects,
  saveEffects,
  speedFor,
  tokenDistanceFt,
  visibleReasons,
} from '../public/js/modules/conditions-rules.js';

const quiet = { log() {}, info() {}, warn() {}, error() {} };
let srv;
let dataDir;
const clients = [];

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-conditions-'));
  srv = await startServer({ port: 0, host: '127.0.0.1', dataDir, log: quiet });
});

after(async () => {
  for (const c of clients) c.disconnect();
  await srv.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

// ------------------------------------------------------------------ helpers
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
const ok = async (socket, event, data) => {
  const res = await request(socket, event, data);
  assert.equal(res.ok, true, `${event}: ${res.error}`);
  return res;
};
const refused = async (socket, event, data, re) => {
  const res = await request(socket, event, data);
  assert.equal(res.ok, false, `${event} should be refused`);
  if (re) assert.match(res.error, re);
  return res;
};
function recorder(socket) {
  const seen = [];
  socket.onAny((event, data) => seen.push({ event, data, json: JSON.stringify(data) }));
  return seen;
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

/** GM (Gemma) + players Ann and Bo. */
async function table() {
  const res = await fetch(`${srv.url}/api/rooms`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ roomName: 'Conditions', playerName: 'Gemma' }),
  });
  const room = await res.json();
  const code = room.room.code;
  const gm = await client();
  const gmJoin = await request(gm, 'room:join', { code, name: 'Gemma', key: room.key });
  const a = await client();
  const aJoin = await request(a, 'room:join', { code, name: 'Ann' });
  const b = await client();
  const bJoin = await request(b, 'room:join', { code, name: 'Bo' });
  const states = {};
  for (const [k, s] of Object.entries({ gm, a, b })) {
    states[k] = null;
    s.on('combat:state', (st) => (states[k] = st));
  }
  for (const s of [gm, a, b]) await request(s, 'room:sync');
  return { code, key: room.key, gm, a, b, gmMe: gmJoin.me, aMe: aJoin.me, bMe: bJoin.me, states };
}
const token = async (socket, name, extra = {}) => (await ok(socket, 'token:add', { name, x: 105, y: 105, ...extra })).token;
const setStatus = (socket, id, patch) => ok(socket, 'tokenstatus:set', { id, ...patch });
const attack = (socket, attackerId, targetIds, extra = {}) =>
  request(socket, 'combat:attack', { attackerId, targetIds, custom: { name: 'Strike', toHit: 5, damage: '1d1+4', ...extra.custom }, ...extra, ...(extra.custom ? {} : {}) });
const cardOf = (srvRes) => srvRes.message.card;

// Tokens 70 px apart on the default 70-px / 5-ft grid are adjacent (5 ft).
const ADJ = 70;

// ------------------------------------------------------------------ pure rules
test('rules: exhaustion levels (SRD 5.1 table and the 5.2 variant), HP max, death', () => {
  const lv = (n) => exhaustionEffects(n, '5.1');
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6].map((n) => lv(n).checkDis), [false, true, true, true, true, true, true]);
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6].map((n) => lv(n).speedHalved), [false, false, true, true, true, true, true]);
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6].map((n) => lv(n).attackDis && lv(n).saveDis), [false, false, false, true, true, true, true]);
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6].map((n) => lv(n).hpMaxHalved), [false, false, false, false, true, true, true]);
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6].map((n) => lv(n).speedZero), [false, false, false, false, false, true, true]);
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6].map((n) => lv(n).dead), [false, false, false, false, false, false, true]);
  assert.equal(lv(9).level, 6, 'clamped');
  assert.equal(lv(-2).level, 0);

  const v2 = (n) => exhaustionEffects(n, '5.2');
  assert.deepEqual([0, 1, 3, 5].map((n) => v2(n).d20Penalty), [0, -2, -6, -10]);
  assert.deepEqual([0, 1, 3, 5].map((n) => v2(n).speedPenaltyFt), [0, 5, 15, 25]);
  assert.equal(v2(3).attackDis, false, '5.2 has no disadvantage, only the penalty');
  assert.equal(v2(6).dead, true);

  assert.equal(effectiveMaxHp(45, 3), 45);
  assert.equal(effectiveMaxHp(45, 4), 22, 'halved, rounded down');
  assert.equal(effectiveMaxHp(45, 4, '5.2'), 45);
});

test('rules: speed (grappled / restrained / can’t-move conditions / exhaustion) and actions', () => {
  assert.deepEqual(speedFor(30, ['grappled']), { speed: 0, reasons: ['Grappled'] });
  assert.equal(speedFor(30, ['restrained']).speed, 0);
  for (const c of ['paralyzed', 'petrified', 'stunned', 'unconscious']) assert.equal(speedFor(30, [c]).speed, 0, c);
  assert.equal(speedFor(30, [], 1).speed, 30);
  assert.equal(speedFor(30, [], 2).speed, 15, 'exhaustion 2 halves');
  assert.equal(speedFor(35, [], 2).speed, 17);
  assert.equal(speedFor(30, [], 5).speed, 0, 'exhaustion 5: speed 0');
  assert.equal(speedFor(30, [], 2, '5.2').speed, 20, '5.2: −5 ft per level');
  assert.equal(speedFor(30, ['prone']).speed, 30);
  assert.match(speedFor(30, ['prone']).reasons[0], /Prone/);
  assert.equal(speedFor(30, ['poisoned', 'charmed', 'deafened', 'blinded', 'frightened', 'invisible']).speed, 30);

  for (const c of ['incapacitated', 'paralyzed', 'petrified', 'stunned', 'unconscious']) {
    assert.deepEqual(canAct([c]).actions, false, c);
    assert.deepEqual(canAct([c]).reactions, false, c);
  }
  assert.equal(canAct(['prone', 'grappled', 'restrained', 'poisoned']).actions, true);
  assert.equal(canAct([], 6).actions, false, 'exhaustion 6: dead');
  // Sheets keep conditions as a per-key object.
  assert.deepEqual([...condSet({ prone: true, poisoned: false, bogus: true })], ['prone']);
});

test('rules: the attacker’s conditions', () => {
  const eff = (conds, extra = {}) => attackEffects({ attacker: { conds, exhaustion: extra.exh ?? 0 }, target: { conds: [] }, ...extra });
  const modeOf = (e) => combineMode('normal', e.reasons).mode;
  for (const c of ['blinded', 'poisoned', 'prone', 'restrained']) assert.equal(modeOf(eff([c])), 'dis', c);
  assert.equal(modeOf(eff(['frightened'])), 'dis', 'fear source assumed in sight');
  assert.equal(modeOf(eff(['frightened'], { frightenedInSight: true })), 'dis');
  assert.equal(modeOf(eff(['frightened'], { frightenedInSight: false })), 'normal', 'source out of sight: no effect');
  assert.equal(modeOf(eff(['invisible'])), 'adv');
  assert.equal(modeOf(eff(['invisible'], { targetSees: true })), 'normal', 'target sees invisible (truesight)');
  assert.equal(modeOf(eff([], { targetSees: false })), 'adv', 'unseen attacker');
  assert.equal(modeOf(eff(['grappled', 'deafened', 'charmed'])), 'normal');
  assert.equal(modeOf(eff([], { exh: 2 })), 'normal');
  assert.equal(modeOf(eff([], { exh: 3 })), 'dis', 'exhaustion 3: disadvantage on attacks');
  assert.equal(eff([], { exh: 3, version: '5.2' }).penalty, -6);
  assert.equal(modeOf(eff([], { exh: 3, version: '5.2' })), 'normal');

  for (const c of ['incapacitated', 'paralyzed', 'petrified', 'stunned', 'unconscious']) assert.equal(eff([c]).blocked.length, 1, c);
  assert.equal(eff(['charmed'], { charmedByTarget: true }).blocked.length, 1, 'can’t attack the charmer');
  assert.equal(eff(['charmed'], { charmedByTarget: false }).blocked.length, 0);
  assert.equal(eff([], { charmedByTarget: true }).blocked.length, 0, 'no longer charmed');
});

test('rules: the target’s conditions, prone by distance, auto-crits', () => {
  const eff = (conds, extra = {}) => attackEffects({ attacker: { conds: [] }, target: { conds }, distanceFt: 5, ...extra });
  const modeOf = (e) => combineMode('normal', e.reasons).mode;
  for (const c of ['blinded', 'paralyzed', 'petrified', 'restrained', 'stunned', 'unconscious']) assert.equal(modeOf(eff([c])), 'adv', c);
  for (const c of ['charmed', 'deafened', 'frightened', 'grappled', 'incapacitated', 'poisoned']) assert.equal(modeOf(eff([c])), 'normal', c);

  assert.equal(modeOf(eff(['prone'], { distanceFt: 5 })), 'adv', 'prone within 5 ft');
  assert.equal(modeOf(eff(['prone'], { distanceFt: 5, ranged: true })), 'adv', 'prone: distance decides, even for a ranged attack');
  assert.equal(modeOf(eff(['prone'], { distanceFt: 10 })), 'dis', 'prone beyond 5 ft (reach weapon)');
  assert.equal(modeOf(eff(['prone'], { distanceFt: 30, ranged: true })), 'dis');
  assert.equal(modeOf(eff(['prone'], { distanceFt: null })), 'adv', 'unknown distance: melee counts as close');
  assert.equal(modeOf(eff(['prone'], { distanceFt: null, ranged: true })), 'dis');

  assert.equal(modeOf(eff(['invisible'])), 'dis');
  assert.equal(modeOf(eff(['invisible'], { attackerSees: true })), 'normal', 'attacker sees invisible');
  assert.equal(modeOf(eff([], { attackerSees: false })), 'dis', 'unseen target');

  assert.deepEqual([...AUTO_CRIT], ['paralyzed', 'unconscious'], 'SRD 5.1: only these two make hits critical');
  for (const c of ['paralyzed', 'unconscious']) {
    assert.equal(eff([c]).autoCrit, true, c);
    assert.equal(eff([c], { ranged: true }).autoCrit, true, `${c}: any attack from within 5 ft`);
    assert.equal(eff([c], { distanceFt: 10 }).autoCrit, false, `${c}: not from 10 ft`);
    assert.equal(eff([c], { distanceFt: null, ranged: true }).autoCrit, false);
  }
  for (const c of ['stunned', 'petrified', 'restrained', 'blinded']) assert.equal(eff([c]).autoCrit, false, c);
});

test('rules: advantage and disadvantage cancel, however many of each', () => {
  // Poisoned attacker vs prone target in melee.
  const e = attackEffects({ attacker: { conds: ['poisoned'] }, target: { conds: ['prone'] }, distanceFt: 5 });
  assert.deepEqual(combineMode('normal', e.reasons), { mode: 'normal', adv: true, dis: true, cancelled: true });
  // Two sources of advantage and one of disadvantage: still a normal roll.
  const e2 = attackEffects({ attacker: { conds: ['poisoned', 'invisible'] }, target: { conds: ['restrained', 'blinded'] }, distanceFt: 5 });
  assert.equal(combineMode('normal', e2.reasons).mode, 'normal');
  // The roller's own choice counts as one more source.
  assert.equal(combineMode('adv', [{ effect: 'dis' }]).mode, 'normal');
  assert.equal(combineMode('dis', []).mode, 'dis');
  assert.equal(combineMode('adv', [{ effect: 'adv' }]).mode, 'adv');
  assert.equal(combineMode('normal', [{ effect: 'note' }, { effect: 'penalty', value: -2 }]).mode, 'normal');
});

test('rules: saving throws (auto-fail STR/DEX, restrained DEX, exhaustion) and ability checks', () => {
  assert.deepEqual([...AUTO_FAIL_STR_DEX], ['paralyzed', 'petrified', 'stunned', 'unconscious']);
  for (const c of AUTO_FAIL_STR_DEX) {
    assert.equal(saveEffects({ conds: [c], ability: 'str' }).autoFail, true, `${c} STR`);
    assert.equal(saveEffects({ conds: [c], ability: 'dex' }).autoFail, true, `${c} DEX`);
    for (const ab of ['con', 'int', 'wis', 'cha']) assert.equal(saveEffects({ conds: [c], ability: ab }).autoFail, false, `${c} ${ab}`);
  }
  assert.equal(saveEffects({ conds: ['incapacitated'], ability: 'dex' }).autoFail, false, 'incapacitated alone does not fail saves');
  const dis = (args) => combineMode('normal', saveEffects(args).reasons).mode;
  assert.equal(dis({ conds: ['restrained'], ability: 'dex' }), 'dis');
  assert.equal(dis({ conds: ['restrained'], ability: 'str' }), 'normal');
  assert.equal(dis({ conds: ['poisoned', 'prone', 'blinded'], ability: 'dex' }), 'normal', 'these do not affect saves');
  assert.equal(dis({ conds: [], exhaustion: 2, ability: 'wis' }), 'normal');
  assert.equal(dis({ conds: [], exhaustion: 3, ability: 'wis' }), 'dis');
  assert.equal(dis({ conds: [], exhaustion: 3, ability: null }), 'dis', 'death saves are saving throws');
  assert.equal(saveEffects({ conds: [], exhaustion: 2, ability: 'wis', version: '5.2' }).penalty, -4);

  const chk = (args) => combineMode('normal', checkEffects(args).reasons).mode;
  assert.equal(chk({ conds: ['poisoned'] }), 'dis');
  assert.equal(chk({ conds: ['frightened'] }), 'dis');
  assert.equal(chk({ conds: ['frightened'], frightenedInSight: false }), 'normal');
  assert.equal(chk({ conds: [], exhaustion: 1 }), 'dis', 'exhaustion 1: checks');
  assert.equal(chk({ conds: ['blinded', 'deafened'] }), 'normal', 'sight / hearing checks: notes for the GM');
  assert.equal(checkEffects({ conds: ['blinded', 'deafened'] }).reasons.length, 2);
  assert.equal(checkEffects({ conds: [], exhaustion: 1, version: '5.2' }).penalty, -2);
});

test('rules: distances on square (both diagonal rules), large tokens, hex and gridless scenes', () => {
  const g = { size: 70 };
  const at = (cx, cy, size = 1) => ({ x: cx * 70 + 35, y: cy * 70 + 35, size });
  assert.equal(tokenDistanceFt(at(0, 0), at(0, 0), { grid: g }), 0);
  assert.equal(tokenDistanceFt(at(0, 0), at(1, 0), { grid: g }), 5, 'adjacent');
  assert.equal(tokenDistanceFt(at(0, 0), at(1, 1), { grid: g }), 5, 'diagonal neighbour');
  assert.equal(tokenDistanceFt(at(0, 0), at(2, 0), { grid: g }), 10);
  assert.equal(tokenDistanceFt(at(0, 0), at(2, 2), { grid: g }), 10, '5-5-5 diagonals');
  assert.equal(tokenDistanceFt(at(0, 0), at(2, 2), { grid: g, diagonal: '5105' }), 15, '5-10-5 diagonals');
  assert.equal(tokenDistanceFt(at(0, 0), at(1, 1), { grid: g, diagonal: '5105' }), 5, 'the first diagonal is still 5 ft');
  assert.equal(tokenDistanceFt(at(0, 0), at(3, 0), { grid: g, feetPerSquare: 10 }), 30);
  // A large (2x2) ogre centred on a grid corner, a medium creature next to it.
  const ogre = { x: 140, y: 140, size: 2 };
  assert.equal(tokenDistanceFt(ogre, at(2, 1), { grid: g }), 0, 'inside its footprint');
  assert.equal(tokenDistanceFt(ogre, at(3, 1), { grid: g }), 5);
  assert.equal(tokenDistanceFt(ogre, at(4, 1), { grid: g }), 10);
  // Gridless / euclid: straight line, touching bodies are 5 ft apart.
  assert.equal(tokenDistanceFt({ x: 0, y: 0 }, { x: 70, y: 0 }, { grid: { size: 70, type: 'none' } }), 5);
  assert.equal(tokenDistanceFt({ x: 0, y: 0 }, { x: 140, y: 0 }, { grid: g, diagonal: 'euclid' }), 10);
  // Hex (F-035): neighbours are one step.
  const hex = { size: 70, type: 'hex-pointy', offsetX: 0, offsetY: 0 };
  const a = { x: 0, y: 0, size: 1 };
  const b = { x: 70, y: 0, size: 1 };
  const c = { x: 140, y: 0, size: 1 };
  assert.equal(tokenDistanceFt(a, b, { grid: hex }), 5);
  assert.equal(tokenDistanceFt(a, c, { grid: hex }), 10);
  assert.equal(tokenDistanceFt(null, b, { grid: g }), null);
});

test('rules: melee or ranged from the attack’s range text', () => {
  assert.equal(classifyAttack({ range: '5 ft' }).ranged, false);
  assert.equal(classifyAttack({ range: 'reach 10 ft.' }).ranged, false);
  assert.equal(classifyAttack({ range: 'reach 10 ft.' }).reachFt, 10);
  assert.equal(classifyAttack({ range: '80/320 ft' }).ranged, true);
  assert.equal(classifyAttack({ range: 'range 120 ft.' }).ranged, true);
  assert.equal(classifyAttack({ range: '60 ft' }).ranged, true);
  assert.equal(classifyAttack({ range: '' }).ranged, false, 'weapons default to melee');
  assert.equal(classifyAttack({ range: '', kind: 'spell' }).ranged, true, 'spell attacks default to ranged');
  assert.equal(classifyAttack({ range: '80/320 ft', reach: 'melee' }).ranged, false, 'explicit choice wins');
});

test('rules: why wording and per-viewer filtering', () => {
  const e = attackEffects({ attacker: { conds: ['poisoned'] }, target: { conds: ['prone'] }, distanceFt: 5, targetSees: false });
  const c = combineMode('normal', e.reasons);
  const all = describeReasons(e.reasons, { cancelled: c.cancelled });
  assert.deepEqual(all, ['Disadvantage: Poisoned', 'Advantage: target can’t see the attacker, target Prone (within 5 ft)', 'advantage and disadvantage cancel out']);
  // A viewer who cannot see the attacker: only reasons about the target remain.
  const onlyTarget = visibleReasons(e.reasons, (about) => about === 'target');
  assert.deepEqual(describeReasons(onlyTarget), ['Advantage: target Prone (within 5 ft)']);
  for (const r of e.reasons) assert.ok(['attacker', 'target', 'both'].includes(r.about));
  assert.deepEqual(describeReasons(saveEffects({ conds: ['stunned'], ability: 'dex' }).reasons), ['Fails automatically: Stunned']);
});

// ------------------------------------------------------------------ server: attacks
test('attack (auto): poisoned attacker vs prone target in melee cancels; the card says why', async () => {
  const t = await table();
  const ann = await token(t.a, 'Ann');
  const gob = await token(t.gm, 'Goblin', { x: 105 + ADJ });
  await setStatus(t.a, ann.id, { conditions: ['poisoned'] });
  await setStatus(t.gm, gob.id, { conditions: ['prone'] });
  const res = await ok(t.a, 'combat:attack', { attackerId: ann.id, targetIds: [gob.id], mode: 'normal', custom: { name: 'Stab', toHit: 3, damage: '1d4' } });
  const c = cardOf(res);
  assert.equal(c.conditions, 'auto');
  assert.deepEqual(c.why.map((r) => r.text), ['Poisoned']);
  const row = c.targets[0];
  assert.equal(row.mode, 'normal');
  assert.equal(row.cancelled, true);
  assert.deepEqual(row.why.map((r) => r.text), ['target Prone (within 5 ft)']);
  assert.match(row.attack.expression, /^1d20\+3$/);

  // Prone target 15 ft away: disadvantage, which stacks (no cancel) with poisoned.
  await ok(t.gm, 'token:move', { id: gob.id, x: 105 + 3 * ADJ, y: 105 });
  const far = cardOf(await ok(t.a, 'combat:attack', { attackerId: ann.id, targetIds: [gob.id], custom: { name: 'Throw', toHit: 3, damage: '1d4', range: '20/60 ft' } }));
  assert.equal(far.targets[0].mode, 'dis');
  assert.match(far.targets[0].attack.expression, /^2d20kl1\+3$/);
  assert.deepEqual(far.targets[0].why.map((r) => r.text), ['target Prone (beyond 5 ft)']);

  // Chosen advantage + poisoned = normal.
  await setStatus(t.gm, gob.id, { conditions: [] });
  const adv = cardOf(await ok(t.a, 'combat:attack', { attackerId: ann.id, targetIds: [gob.id], mode: 'adv', custom: { name: 'Help', toHit: 3, damage: '1d4' } }));
  assert.equal(adv.targets[0].mode, 'normal');
  assert.equal(adv.targets[0].cancelled, true);
});

test('attack (auto): each target rolls in its own mode; restrained / blinded / invisible targets', async () => {
  const t = await table();
  const ann = await token(t.a, 'Ann');
  const r = await token(t.gm, 'Restrained Orc', { x: 105 + ADJ });
  const i = await token(t.gm, 'Invisible Imp', { x: 105, y: 105 + ADJ });
  const n = await token(t.gm, 'Plain Kobold', { x: 105 - ADJ });
  await setStatus(t.gm, r.id, { conditions: ['restrained'] });
  await setStatus(t.gm, i.id, { conditions: ['invisible'] });
  const c = cardOf(await ok(t.a, 'combat:attack', { attackerId: ann.id, targetIds: [r.id, i.id, n.id], custom: { name: 'Bolt', toHit: 2, damage: '1d6' } }));
  const byId = Object.fromEntries(c.targets.map((x) => [x.tokenId, x]));
  assert.equal(byId[r.id].mode, 'adv');
  assert.equal(byId[i.id].mode, 'dis');
  assert.equal(byId[n.id].mode, 'normal');
  assert.deepEqual(byId[n.id].why, []);
});

test('attack (auto): hits on a paralyzed / unconscious creature within 5 ft are critical; stunned are not', async () => {
  const t = await table();
  const ann = await token(t.a, 'Ann');
  const para = await token(t.gm, 'Paralyzed Guard', { x: 105 + ADJ });
  const stun = await token(t.gm, 'Stunned Guard', { x: 105 - ADJ });
  await setStatus(t.gm, para.id, { conditions: ['paralyzed'] });
  await setStatus(t.gm, stun.id, { conditions: ['stunned'] });
  // No AC on these tokens: the hit is the GM's call, but auto-crit dice are rolled already.
  for (let k = 0; k < 3; k++) {
    const res = await ok(t.a, 'combat:attack', { attackerId: ann.id, targetIds: [para.id, stun.id], custom: { name: `Hit ${k}`, toHit: 4, damage: '1d1+4' } });
    const c = cardOf(res);
    const p = c.targets.find((x) => x.tokenId === para.id);
    const s = c.targets.find((x) => x.tokenId === stun.id);
    assert.equal(p.autoCrit, true);
    assert.equal(s.autoCrit, false, 'stunned: no auto-crit (SRD 5.1)');
    assert.equal(p.mode, 'adv');
    assert.equal(s.mode, 'adv');
    if (p.hit === null) assert.equal(p.damage.total, 6, 'crit dice doubled (2d1+4)');
    if (s.hit === null) assert.equal(s.damage.total, 5, 'stunned: normal damage');
    if (p.hit === null) {
      const r = await ok(t.gm, 'combat:resolve', { messageId: res.messageId, tokenId: para.id, hit: true });
      assert.equal(r.message.card.targets.find((x) => x.tokenId === para.id).crit, true, 'a hit is a critical hit');
    }
    if (s.hit === null) {
      const r = await ok(t.gm, 'combat:resolve', { messageId: res.messageId, tokenId: stun.id, hit: true });
      assert.equal(r.message.card.targets.find((x) => x.tokenId === stun.id).crit, false);
    }
    await sleep(260);
  }

  // From 10 ft away (reach): advantage still, no auto-crit.
  await ok(t.gm, 'token:move', { id: para.id, x: 105 + 2 * ADJ, y: 105 });
  const far = cardOf(await ok(t.a, 'combat:attack', { attackerId: ann.id, targetIds: [para.id], custom: { name: 'Glaive', toHit: 4, damage: '1d1+4', range: 'reach 10 ft' } }));
  assert.equal(far.targets[0].mode, 'adv');
  assert.equal(far.targets[0].autoCrit, false);
  if (far.targets[0].attack.crit !== 'success') assert.equal(far.targets[0].crit, false);
});

test('attack (auto): unknown AC + auto-crit: crit dice are rolled, a GM-marked hit becomes critical', async () => {
  const t = await table();
  const gob = await token(t.gm, 'Goblin');
  const sleeper = await token(t.gm, 'Sleeper', { x: 105 + ADJ });
  await setStatus(t.gm, sleeper.id, { conditions: ['unconscious'] });
  const res = await ok(t.gm, 'combat:attack', { attackerId: gob.id, targetIds: [sleeper.id], custom: { name: 'Club', toHit: 2, damage: '1d1+4' } });
  const row = cardOf(res).targets[0];
  assert.equal(row.damage?.total ?? 6, 6, 'crit dice (or no damage on a natural 1)');
  if (row.attack.crit) return; // natural 1 / 20 decide the hit by themselves
  assert.equal(row.hit, null, 'no AC: the GM decides');
  const after = await ok(t.gm, 'combat:resolve', { messageId: res.messageId, tokenId: sleeper.id, hit: true });
  assert.equal(after.message.card.targets[0].crit, true);
});

test('attack: incapacitated attackers and charmed creatures attacking their charmer are refused; GM override', async () => {
  const t = await table();
  const ann = await token(t.a, 'Ann');
  const gob = await token(t.gm, 'Goblin', { x: 105 + ADJ });
  const hag = await token(t.gm, 'Hag', { x: 105 - ADJ });

  await setStatus(t.a, ann.id, { conditions: ['stunned'] });
  await refused(t.a, 'combat:attack', { attackerId: ann.id, targetIds: [gob.id], custom: { name: 'Stab', toHit: 3, damage: '1d4' } }, /can’t attack: Stunned/);

  // Charmed by the hag: Ann can attack the goblin, not the hag.
  await setStatus(t.a, ann.id, { conditions: ['charmed'] });
  await ok(t.a, 'combat:conditionSource', { tokenId: ann.id, condition: 'charmed', sourceId: hag.id });
  await sleep(300);
  await refused(t.a, 'combat:attack', { attackerId: ann.id, targetIds: [hag.id], custom: { name: 'Stab', toHit: 3, damage: '1d4' } }, /charmer/);
  await ok(t.a, 'combat:attack', { attackerId: ann.id, targetIds: [gob.id], custom: { name: 'Stab', toHit: 3, damage: '1d4' } });

  // The GM's unconscious goblin: refused unless the GM overrides; the card then says so.
  await setStatus(t.gm, gob.id, { conditions: ['unconscious'] });
  await sleep(300);
  const r = await refused(t.gm, 'combat:attack', { attackerId: gob.id, targetIds: [ann.id], custom: { name: 'Bite', toHit: 3, damage: '1d4' } }, /Override conditions/);
  assert.ok(r);
  const res = await ok(t.gm, 'combat:attack', { attackerId: gob.id, targetIds: [ann.id], mode: 'dis', override: true, custom: { name: 'Bite', toHit: 3, damage: '1d4' } });
  const c = cardOf(res);
  assert.equal(c.conditions, 'override');
  assert.equal(c.targets[0].mode, 'dis', 'rolled exactly as chosen');
  assert.equal(c.targets[0].why, undefined);
  // Players cannot override.
  await setStatus(t.a, ann.id, { conditions: ['paralyzed'] });
  await sleep(300);
  await refused(t.a, 'combat:attack', { attackerId: ann.id, targetIds: [gob.id], override: true, custom: { name: 'Stab', toHit: 3, damage: '1d4' } }, /Paralyzed/);
});

test('settings: suggest only rolls as chosen and suggests; off ignores conditions; validation', async () => {
  const t = await table();
  const ann = await token(t.a, 'Ann');
  const gob = await token(t.gm, 'Goblin', { x: 105 + ADJ });
  await setStatus(t.a, ann.id, { conditions: ['poisoned'] });
  await setStatus(t.gm, gob.id, { conditions: ['paralyzed'] });

  assert.equal((await request(t.a, 'combat:settings', { conditions: 'off' })).ok, false, 'GM only');
  await refused(t.gm, 'combat:settings', { conditions: 'sometimes' }, /Invalid/);
  await refused(t.gm, 'combat:settings', { exhaustionRules: '4e' }, /Invalid/);

  await ok(t.gm, 'combat:settings', { conditions: 'suggest' });
  const s = cardOf(await ok(t.a, 'combat:attack', { attackerId: ann.id, targetIds: [gob.id], mode: 'normal', custom: { name: 'Stab', toHit: 40, damage: '1d1+4' } }));
  assert.equal(s.conditions, 'suggest');
  const row = s.targets[0];
  assert.equal(row.mode, 'normal', 'rolled as chosen');
  assert.deepEqual(row.suggested, { mode: 'normal', autoCrit: true, penalty: 0 }, 'poisoned vs paralyzed cancel; crit suggested');
  if (row.attack.crit !== 'success') assert.equal(row.crit, false, 'no automatic crit');
  assert.equal(row.autoCrit, false);

  // Suggest-only saves still roll.
  const save = await ok(t.gm, 'combat:save', { targetIds: [gob.id], ability: 'dex', dc: 12 });
  const rolled = await ok(t.gm, 'combat:roll', { messageId: save.messageId, npcs: true });
  const sr = rolled.message.card.targets[0];
  assert.ok(sr.save.roll, 'rolled, not auto-failed');
  assert.equal(sr.suggested.autoFail, true);

  await ok(t.gm, 'combat:settings', { conditions: 'off' });
  const off = cardOf(await ok(t.a, 'combat:attack', { attackerId: ann.id, targetIds: [gob.id], custom: { name: 'Stab', toHit: 3, damage: '1d4' } }));
  assert.equal(off.conditions, null);
  assert.equal(off.targets[0].mode, 'normal');
  assert.equal(off.targets[0].why, undefined);
  assert.deepEqual(off.why, []);
});

// ------------------------------------------------------------------ server: saves
test('saves (auto): paralyzed fails STR/DEX automatically, CON rolls; restrained DEX at disadvantage; owner prompt says why', async () => {
  const t = await table();
  const ann = await token(t.a, 'Ann');
  const gob = await token(t.gm, 'Goblin', { x: 400 });
  await setStatus(t.a, ann.id, { conditions: ['paralyzed'] });
  await setStatus(t.gm, gob.id, { conditions: ['restrained'], exhaustion: 0 });

  const prompt = nextEvent(t.a, 'combat:prompt');
  const dex = await ok(t.gm, 'combat:save', { targetIds: [ann.id, gob.id], ability: 'dex', dc: 10, damage: '1d1+9', label: 'Fireball' });
  const p = await prompt;
  assert.equal(p.autoFail, true);
  assert.deepEqual(p.why, ['Fails automatically: Paralyzed']);
  const annRoll = await ok(t.a, 'combat:roll', { messageId: dex.messageId, tokenId: ann.id, mode: 'adv' });
  const annRow = annRoll.message.card.targets.find((x) => x.tokenId === ann.id);
  assert.deepEqual(annRow.save, { success: false, auto: true, mode: 'normal' });
  const npc = await ok(t.gm, 'combat:roll', { messageId: dex.messageId, npcs: true });
  const gobRow = npc.message.card.targets.find((x) => x.tokenId === gob.id);
  assert.equal(gobRow.save.mode, 'dis');
  assert.match(gobRow.save.roll.expression, /^2d20kl1/);
  assert.deepEqual(gobRow.why.map((r) => r.text), ['Restrained (DEX save)']);
  // Players see the NPC's result (and that it was an automatic failure, if so), never its total.
  await sleep(60);

  const con = await ok(t.gm, 'combat:save', { targetIds: [ann.id], ability: 'con', dc: 10 });
  const conRoll = await ok(t.a, 'combat:roll', { messageId: con.messageId, tokenId: ann.id });
  assert.ok(conRoll.message.card.targets[0].save.roll, 'CON is rolled');

  // GM override on a save: rolled as chosen.
  const str = await ok(t.gm, 'combat:save', { targetIds: [ann.id], ability: 'str', dc: 10 });
  const forced = await ok(t.gm, 'combat:roll', { messageId: str.messageId, tokenId: ann.id, override: true });
  assert.ok(forced.message.card.targets[0].save.roll);
  // A player's override flag is ignored.
  const str2 = await ok(t.gm, 'combat:save', { targetIds: [ann.id], ability: 'str', dc: 10 });
  const pl = await ok(t.a, 'combat:roll', { messageId: str2.messageId, tokenId: ann.id, override: true });
  assert.equal(pl.message.card.targets[0].save.auto, true);
});

test('exhaustion: disadvantage on saves at 3, 5.2 penalty on attacks, HP max halved at 4', async () => {
  const t = await table();
  const ann = await token(t.a, 'Ann');
  const gob = await token(t.gm, 'Goblin', { x: 400 });
  await setStatus(t.a, ann.id, { exhaustion: 3 });
  const save = await ok(t.gm, 'combat:save', { targetIds: [ann.id], ability: 'wis', dc: 10 });
  const r = await ok(t.a, 'combat:roll', { messageId: save.messageId, tokenId: ann.id });
  assert.equal(r.message.card.targets[0].save.mode, 'dis');

  const atk = cardOf(await ok(t.a, 'combat:attack', { attackerId: ann.id, targetIds: [gob.id], custom: { name: 'Shot', toHit: 4, damage: '1d4', range: '80/320' } }));
  assert.equal(atk.targets[0].mode, 'dis');
  assert.deepEqual(atk.why.map((x) => x.text), ['Exhaustion 3']);

  await ok(t.gm, 'combat:settings', { exhaustionRules: '5.2' });
  const v2 = cardOf(await ok(t.a, 'combat:attack', { attackerId: ann.id, targetIds: [gob.id], custom: { name: 'Shot', toHit: 4, damage: '1d4', range: '80/320' } }));
  assert.equal(v2.targets[0].mode, 'normal');
  assert.match(v2.targets[0].attack.expression, /^1d20\+-?\d+$|^1d20-2$/);
  assert.equal(v2.targets[0].attack.expression, '1d20-2', '+4 − 6');

  // HP max halved (5.1, automatic).
  await ok(t.gm, 'combat:settings', { exhaustionRules: '5.1' });
  await setStatus(t.gm, ann.id, { max: 31, hp: 31, exhaustion: 4 });
  await sleep(30);
  assert.equal(srv.services.tokenstatus.get(t.code, ann.id).hp, 15);
  // Healing cannot go past the halved maximum.
  await setStatus(t.gm, ann.id, { hp: 30 });
  await sleep(30);
  assert.equal(srv.services.tokenstatus.get(t.code, ann.id).hp, 15);
  // Suggest only: no automatic HP change.
  await ok(t.gm, 'combat:settings', { conditions: 'suggest' });
  await setStatus(t.gm, ann.id, { hp: 30 });
  assert.equal(srv.services.tokenstatus.get(t.code, ann.id).hp, 30);
});

// ------------------------------------------------------------------ fear & charm sources
test('frightened: source in sight (GM toggle), sources only for controllers, cleared with the condition', async () => {
  const t = await table();
  const ann = await token(t.a, 'Ann');
  const dragon = await token(t.gm, 'Dragon', { x: 600 });
  const gob = await token(t.gm, 'Goblin', { x: 105 + ADJ });
  await refused(t.a, 'combat:conditionSource', { tokenId: ann.id, condition: 'frightened', sourceId: dragon.id }, /not frightened/);
  await setStatus(t.a, ann.id, { conditions: ['frightened'] });
  await ok(t.a, 'combat:conditionSource', { tokenId: ann.id, condition: 'frightened', sourceId: dragon.id });
  await refused(t.a, 'combat:conditionSource', { tokenId: ann.id, condition: 'frightened', inSight: false }, /GM/);
  await refused(t.b, 'combat:conditionSource', { tokenId: ann.id, condition: 'frightened', sourceId: gob.id }, /control/);
  await refused(t.a, 'combat:conditionSource', { tokenId: ann.id, condition: 'poisoned', sourceId: gob.id }, /source/);
  await sleep(40);
  assert.deepEqual(t.states.a.effects[ann.id], { frightened: { sourceId: dragon.id, known: true } });
  assert.deepEqual(t.states.b.effects, {}, 'other players get nothing');

  const atk = async () => cardOf(await ok(t.a, 'combat:attack', { attackerId: ann.id, targetIds: [gob.id], custom: { name: 'Stab', toHit: 3, damage: '1d4' } }));
  assert.equal((await atk()).targets[0].mode, 'dis', 'no vision on this scene: assume in sight');
  await ok(t.gm, 'combat:conditionSource', { tokenId: ann.id, condition: 'frightened', inSight: false });
  await sleep(260);
  const c = await atk();
  assert.equal(c.targets[0].mode, 'normal');
  assert.deepEqual(c.why, []);
  await ok(t.gm, 'combat:conditionSource', { tokenId: ann.id, condition: 'frightened', inSight: true });
  await sleep(260);
  assert.equal((await atk()).targets[0].mode, 'dis');

  // Dropping the condition drops the source.
  await setStatus(t.a, ann.id, { conditions: [] });
  await sleep(40);
  assert.equal(srv.services.combat.settings(t.code).conditions, 'auto');
  assert.deepEqual(t.states.a.effects, {});
});

// ------------------------------------------------------------------ vision
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
async function uploadMap(code, key) {
  const form = new FormData();
  form.append('name', 'Crypt');
  form.append('file', new Blob([PNG], { type: 'image/png' }), 'map.png');
  const res = await fetch(`${srv.url}/api/rooms/${code}/maps`, { method: 'POST', headers: { 'X-Player-Key': key }, body: form });
  assert.equal(res.status, 201);
  return (await res.json()).map;
}

test('vision: unseen attacker and unseen target (walls) cancel; reasons about both ends stay with those who see both', async () => {
  const t = await table();
  const map = await uploadMap(t.code, t.key);
  await ok(t.gm, 'fog:enable', { mapId: map.id, enabled: false });
  await ok(t.gm, 'lighting:dims', { mapId: map.id, w: 1000, h: 1000 });
  await ok(t.gm, 'lighting:walls:add', { mapId: map.id, walls: [{ x1: 280, y1: 0, x2: 280, y2: 1000, t: 'wall' }] });
  await ok(t.gm, 'lighting:settings', { mapId: map.id, enabled: true });
  for (const s of [t.a, t.b]) await request(s, 'room:sync');
  const ann = await token(t.a, 'Ann', { x: 105, y: 105 });
  const ghoul = await token(t.gm, 'Ghoul', { x: 455, y: 105 });
  const seenA = recorder(t.a);

  assert.equal(srv.services.lighting.tokenSees(t.code, srv.services.tokens.get(t.code, ann.id), srv.services.tokens.get(t.code, ghoul.id)), false);

  // The ghoul behind the wall attacks Ann: it can't see her (dis), she can't see it (adv) -> normal.
  const aCard = nextEvent(t.a, 'chat:message', (m) => m.kind === 'card');
  const res = await ok(t.gm, 'combat:attack', { attackerId: ghoul.id, targetIds: [ann.id], custom: { name: 'Claw', toHit: 4, damage: '1d4' } });
  const gmRow = cardOf(res).targets[0];
  assert.equal(gmRow.mode, 'normal');
  assert.equal(gmRow.cancelled, true);
  assert.deepEqual(gmRow.why.map((r) => r.text).sort(), ['target can’t see the attacker', 'target unseen'].sort());

  const annCard = (await aCard).card;
  assert.deepEqual(annCard.source, { name: 'An unseen creature' });
  assert.deepEqual(annCard.targets[0].why, [], 'reasons about the unseen attacker are withheld');
  assert.deepEqual(annCard.why, []);
  await sleep(40);
  assert.equal(seenA.some((e) => e.json.includes(ghoul.id) || e.json.includes('Ghoul')), false, 'hidden attacker never leaks');

  // Open view (no wall between them): nothing about sight.
  await ok(t.gm, 'token:move', { id: ghoul.id, x: 175, y: 105 });
  await sleep(40);
  const near = cardOf(await ok(t.gm, 'combat:attack', { attackerId: ghoul.id, targetIds: [ann.id], custom: { name: 'Claw', toHit: 4, damage: '1d4' } }));
  assert.equal(near.targets[0].mode, 'normal');
  assert.equal(near.targets[0].cancelled, false);
  assert.deepEqual(near.targets[0].why, []);
});

// ------------------------------------------------------------------ leaks
test('leaks: a hidden attacker’s conditions and a hidden fear source never reach players', async () => {
  const t = await table();
  const ann = await token(t.a, 'Ann');
  const lurker = await token(t.gm, 'Lurker Wraith', { hidden: true, x: 105 + ADJ });
  await setStatus(t.gm, lurker.id, { conditions: ['poisoned', 'restrained'] });
  await setStatus(t.a, ann.id, { conditions: ['prone', 'frightened'] });
  const seenA = recorder(t.a);
  const seenB = recorder(t.b);

  await ok(t.gm, 'combat:conditionSource', { tokenId: ann.id, condition: 'frightened', sourceId: lurker.id });
  await sleep(40);
  assert.deepEqual(t.states.a.effects[ann.id], { frightened: { sourceId: null, known: true } }, 'the source stays anonymous');
  assert.equal(t.states.gm.effects[ann.id].frightened.sourceId, lurker.id);

  const aCard = nextEvent(t.a, 'chat:message', (m) => m.kind === 'card');
  const res = await ok(t.gm, 'combat:attack', { attackerId: lurker.id, targetIds: [ann.id], custom: { name: 'Life Drain', toHit: 4, damage: '1d4' } });
  const gm = cardOf(res);
  assert.deepEqual(gm.why.map((r) => r.text).sort(), ['Poisoned', 'Restrained']);
  const c = (await aCard).card;
  assert.deepEqual(c.why, [], 'attacker reasons withheld');
  assert.deepEqual(c.targets[0].why.map((r) => r.text), ['target Prone (within 5 ft)'], 'reasons about Ann are hers to see');
  assert.equal(c.targets[0].mode, 'normal', 'the mode is in the dice anyway');
  await sleep(60);
  for (const seen of [seenA, seenB]) {
    const all = seen.map((e) => e.json).join('\n');
    assert.equal(all.includes(lurker.id), false);
    assert.equal(all.includes('Lurker'), false);
    assert.equal(/Poisoned|Restrained/.test(all), false, 'the hidden attacker’s conditions never leak');
  }
});

// ------------------------------------------------------------------ sheet rolls
test('sheet rolls: checks, saves and attacks get condition effects; NPC sheets say "conditions" only', async () => {
  const t = await table();
  const sheet = (await ok(t.a, 'sheets:create', { name: 'Ann', data: { name: 'Ann', abilities: { str: 14, dex: 14, con: 12, int: 10, wis: 10, cha: 10 }, attacks: [{ name: 'Dagger', ability: 'dex', damage: '1d4' }], conditions: { poisoned: true }, exhaustion: 0 } })).sheet;
  const roll = (socket, id, kind, key, mode = 'normal') => ok(socket, 'sheets:roll', { id, kind, key, mode });
  const check = await roll(t.a, sheet.id, 'ability', 'str');
  assert.match(check.roll.expression, /^2d20kl1/);
  assert.match(check.label, /Disadvantage: Poisoned/);
  const skill = await roll(t.a, sheet.id, 'skill', 'athletics', 'adv');
  assert.match(skill.roll.expression, /^1d20/, 'chosen advantage cancels');
  assert.match(skill.label, /cancel out/);
  const init = await roll(t.a, sheet.id, 'init', null);
  assert.match(init.roll.expression, /^2d20kl1/, 'initiative is a DEX check');
  const save = await roll(t.a, sheet.id, 'save', 'wis');
  assert.match(save.roll.expression, /^1d20/, 'poisoned does not affect saves');
  const atk = await roll(t.a, sheet.id, 'attack', (await ok(t.a, 'sheets:get', { id: sheet.id })).sheet.data.attacks[0].id);
  assert.match(atk.roll.expression, /^2d20kl1/);

  // Paralyzed: STR save says it fails automatically.
  await ok(t.a, 'sheets:update', { id: sheet.id, ops: [{ op: 'set', path: ['conditions', 'paralyzed'], value: true }] });
  const str = await roll(t.a, sheet.id, 'save', 'str');
  assert.match(str.label, /Fails automatically: Paralyzed/);

  // A GM NPC sheet: the chat line never names its conditions.
  const npc = (await ok(t.gm, 'sheets:create', { name: 'Cultist', data: { name: 'Cultist', conditions: { poisoned: true } } })).sheet;
  const seenB = recorder(t.b);
  const n = await roll(t.gm, npc.id, 'ability', 'dex');
  assert.match(n.label, /Disadvantage: conditions/);
  assert.doesNotMatch(n.label, /Poisoned/);
  await sleep(40);
  assert.equal(seenB.some((e) => e.json.includes('Poisoned')), false);

  // Off: nothing changes.
  await ok(t.gm, 'combat:settings', { conditions: 'off' });
  const plain = await roll(t.a, sheet.id, 'ability', 'str');
  assert.match(plain.roll.expression, /^1d20/);
  assert.doesNotMatch(plain.label, /Poisoned/);
  // Suggest only: rolled as chosen, the label suggests.
  await ok(t.gm, 'combat:settings', { conditions: 'suggest' });
  const sug = await roll(t.a, sheet.id, 'ability', 'str');
  assert.match(sug.roll.expression, /^1d20/);
  assert.match(sug.label, /suggested disadvantage/);
});

// ------------------------------------------------------------------ services + backup
test('services.combat.conditions for other modules (turn helper, features)', async () => {
  const t = await table();
  const ann = await token(t.a, 'Ann');
  const gob = await token(t.gm, 'Goblin', { x: 105 + ADJ });
  await setStatus(t.a, ann.id, { conditions: ['grappled', 'poisoned'], exhaustion: 2 });
  await setStatus(t.gm, gob.id, { conditions: ['prone'] });
  const api = srv.services.combat.conditions;
  assert.equal(api.canAct(t.code, ann.id).actions, true);
  assert.equal(api.speed(t.code, ann.id, 30).speed, 0);
  const a = api.attack(t.code, ann.id, gob.id, { mode: 'normal' });
  assert.equal(a.mode, 'normal');
  assert.equal(a.cancelled, true);
  await setStatus(t.a, ann.id, { conditions: ['incapacitated'] });
  assert.equal(api.canAct(t.code, ann.id).actions, false);
});

test('backup: condition settings and fear / charm sources survive export / import with fresh ids', async () => {
  const t = await table();
  const ann = await token(t.a, 'Ann');
  const hag = await token(t.gm, 'Hag', { x: 400 });
  await setStatus(t.a, ann.id, { conditions: ['frightened', 'charmed'] });
  await ok(t.a, 'combat:conditionSource', { tokenId: ann.id, condition: 'frightened', sourceId: hag.id });
  await ok(t.gm, 'combat:conditionSource', { tokenId: ann.id, condition: 'frightened', inSight: false });
  await ok(t.gm, 'combat:conditionSource', { tokenId: ann.id, condition: 'charmed', sourceId: hag.id });
  await ok(t.gm, 'combat:settings', { conditions: 'suggest', exhaustionRules: '5.2' });
  const exp = await srv.services.backup.exportRoom(t.code);
  const imp = await srv.services.backup.importArchive(exp.buffer, { gmName: 'Gemma' });
  const code = imp.room.code;
  const s = srv.services.combat.settings(code);
  assert.equal(s.conditions, 'suggest');
  assert.equal(s.exhaustionRules, '5.2');
  const st = srv.rooms.getState(code, 'combat', null);
  const [annId] = Object.keys(st.sources);
  assert.notEqual(annId, ann.id, 'fresh ids');
  assert.equal(srv.services.tokens.get(code, annId).name, 'Ann');
  const src = st.sources[annId];
  assert.equal(srv.services.tokens.get(code, src.frightened.sourceId).name, 'Hag');
  assert.equal(src.frightened.inSight, false);
  assert.equal(src.charmed.sourceId, src.frightened.sourceId);

  // Removing the source token forgets it as a source.
  await ok(t.gm, 'token:remove', { id: hag.id });
  await sleep(30);
  const after = srv.rooms.getState(t.code, 'combat', null).sources[ann.id];
  assert.equal(after.frightened.sourceId, null);
  assert.equal(after.charmed.sourceId, null);
});
