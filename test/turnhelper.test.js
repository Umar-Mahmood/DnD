// F-070 "My turn" helper: movement accounting from token drags (square with
// both diagonal rules, hex, gridless, difficult terrain, crawling), Dash,
// the Dodge effect on attacks and DEX saves (combat effect source), condition
// gating (can't act, speed 0 / halved), the action economy (attacks mark the
// Attack action, Extra Attack, Cunning Action), reactions (server-validated,
// regained at the start of the creature's turn), opportunity-attack prompts
// and their leak-safety, per-player views.
process.env.TURNHELPER_SETTLE_MS = '120';
process.env.TURNHELPER_PROMPT_MS = '4000';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import {
  SRD_ACTIONS,
  attacksPerAction,
  castingSlot,
  commitLeg,
  hasCunningAction,
  leavesReach,
  legMultiplier,
  movementBudget,
  movementUsed,
  newEconomy,
  newMove,
  nextEntry,
  reachOf,
  remindersFor,
  spendAttack,
  standUpCost,
} from '../public/js/modules/turnhelper-logic.js';
import { hexToPixel } from '../public/js/modules/hex-geometry.js';

const quiet = { log() {}, info() {}, warn() {}, error() {} };
let srv;
let dataDir;
const clients = [];

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-turnhelper-'));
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
const request = (socket, event, data = {}) => socket.timeout(4000).emitWithAck(event, data);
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
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
async function upload(code, key, name) {
  const form = new FormData();
  form.append('name', name);
  form.append('activate', 'true');
  form.append('file', new Blob([Buffer.concat([PNG, Buffer.from(name)])], { type: 'image/png' }), `${name}.png`);
  const res = await fetch(`${srv.url}/api/rooms/${code}/maps`, { method: 'POST', headers: { 'X-Player-Key': key }, body: form });
  assert.equal(res.status, 201);
  return (await res.json()).map;
}

/** GM (Gemma) + players Ann and Bo, all synced; latest turnhelper:state per socket in `th`. */
async function table({ map = false, grid = null } = {}) {
  const res = await fetch(`${srv.url}/api/rooms`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ roomName: 'Turns', playerName: 'Gemma' }) });
  const room = await res.json();
  const code = room.room.code;
  const gm = await client();
  const gmJoin = await request(gm, 'room:join', { code, name: 'Gemma', key: room.key });
  if (map) {
    const m = await upload(code, room.key, 'Arena');
    await ok(gm, 'fog:enable', { mapId: m.id, enabled: false });
    if (grid) await ok(gm, 'map:grid', grid);
  }
  const a = await client();
  const aJoin = await request(a, 'room:join', { code, name: 'Ann' });
  const b = await client();
  const bJoin = await request(b, 'room:join', { code, name: 'Bo' });
  const th = { gm: null, a: null, b: null };
  const oa = { gm: [], a: [], b: [] };
  for (const [k, s] of Object.entries({ gm, a, b })) {
    s.on('turnhelper:state', (st) => (th[k] = st));
    s.on('turnhelper:oa', (p) => oa[k].push(p));
  }
  for (const s of [gm, a, b]) await request(s, 'room:sync');
  return { code, key: room.key, gm, a, b, th, oa, gmMe: gmJoin.me, aMe: aJoin.me, bMe: bJoin.me };
}
const addToken = async (socket, name, extra = {}) => (await ok(socket, 'token:add', { name, x: 105, y: 105, ...extra })).token;
/** Start combat with `order` (tokens, first acts first) and begin the first turn. */
async function fight(gm, order) {
  await ok(gm, 'initiative:start', { tokenIds: order.map((t) => t.id) });
  const st = await new Promise((resolve) => {
    gm.once('initiative:state', resolve);
    request(gm, 'room:sync');
  });
  for (const [i, t] of order.entries()) {
    const entry = st.entries.find((e) => e.tokenId === t.id);
    await ok(gm, 'initiative:set', { id: entry.id, init: 30 - i });
  }
  await ok(gm, 'initiative:next');
}
/** Wait until `fn(state)` holds for a socket's latest turnhelper:state. */
async function until(th, who, fn, ms = 2000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (th[who] && fn(th[who])) return th[who];
    await sleep(20);
  }
  assert.fail(`${who}: condition not met; last state ${JSON.stringify(th[who])?.slice(0, 600)}`);
}
/** Drag: a few streamed moves, then wait for the token to settle. */
async function drag(socket, id, points, settle = 200) {
  for (const p of points) {
    socket.emit('token:move', { id, x: p.x, y: p.y });
    await sleep(15);
  }
  await sleep(settle);
}

// ------------------------------------------------------------------ pure rules
test('logic: movement on square grids (both diagonal rules), large tokens, legs and multipliers', () => {
  const grid = { size: 70, offsetX: 0, offsetY: 0 };
  const at = (c, r) => ({ x: c * 70 + 35, y: r * 70 + 35 });
  const m = newMove({ ...at(0, 0), mapId: 'm' });
  assert.equal(movementUsed(m, at(3, 0), { grid }).ft, 15, 'straight: 3 squares');
  assert.equal(movementUsed(m, at(3, 3), { grid }).ft, 15, 'PHB: every diagonal 5 ft');
  assert.equal(movementUsed(m, at(3, 3), { grid, diagonal: '5105' }).ft, 20, '5/10/5: 3 diagonals = 20 ft');
  assert.equal(movementUsed(m, at(0, 0), { grid }).ft, 0);
  // A drag A -> B, then B -> A counts both legs.
  commitLeg(m, at(3, 0), 1, { grid });
  assert.equal(movementUsed(m, at(0, 0), { grid }).ft, 30);
  // 5/10/5 carries over legs: one diagonal per leg, the second costs 10.
  const d = newMove(at(0, 0));
  commitLeg(d, at(1, 1), 1, { grid });
  assert.equal(movementUsed(d, at(2, 2), { grid, diagonal: '5105' }).ft, 15);
  // Difficult terrain / crawling cost multipliers per leg.
  assert.equal(legMultiplier({}), 1);
  assert.equal(legMultiplier({ difficult: true }), 2);
  assert.equal(legMultiplier({ difficult: true, prone: true }), 3, 'SRD: crawling in difficult terrain costs 3 ft per foot');
  const t = newMove(at(0, 0));
  commitLeg(t, at(2, 0), 2, { grid }); // first leg normal (cur 1), next legs ×2
  assert.equal(movementUsed(t, at(4, 0), { grid }).ft, 10 + 20);
  // A Large (2x2) token sits on grid corners: moving it one square measures 5 ft, despite float noise.
  const big = newMove({ x: 140, y: 140 });
  assert.equal(movementUsed(big, { x: 210, y: 140 }, { grid }).ft, 5);
  assert.equal(movementUsed(big, { x: 209.99999999, y: 140.0000001 }, { grid }).ft, 5);
  // Feet per square and gridless scenes.
  assert.equal(movementUsed(newMove(at(0, 0)), at(2, 0), { grid, feetPerSquare: 10 }).ft, 20);
  assert.equal(movementUsed(newMove({ x: 0, y: 0 }), { x: 140, y: 0 }, { grid: { ...grid, type: 'none' } }).ft, 10);
  assert.equal(movementUsed(newMove({ x: 0, y: 0 }), { x: 30, y: 40 }, { grid: { ...grid, type: 'none' } }).ft, 3.57, 'rounded to 1/100 ft');
});

test('logic: movement on hex grids counts hex steps (pointy and flat)', () => {
  for (const type of ['hex-pointy', 'hex-flat']) {
    const grid = { type, size: 60, offsetX: 0, offsetY: 0 };
    const h = (q, r) => hexToPixel(grid, q, r);
    const m = newMove(h(0, 0));
    assert.equal(movementUsed(m, h(3, 0), { grid }).ft, 15, `${type}: 3 hexes`);
    assert.equal(movementUsed(m, h(2, 2), { grid }).ft, 20, `${type}: (2,2) is 4 steps`);
    assert.equal(movementUsed(m, h(2, 2), { grid, diagonal: '5105' }).ft, 20, 'no diagonal rule on hexes');
    commitLeg(m, h(1, 0), 1, { grid });
    assert.equal(movementUsed(m, h(0, 0), { grid }).ft, 10, 'there and back');
  }
});

test('logic: budget, Dash, stand up, attacks per action, economy, casting slots, reach, reminders', () => {
  assert.deepEqual(movementBudget(30, 0), { speed: 30, budget: 30 });
  assert.deepEqual(movementBudget(30, 1), { speed: 30, budget: 60 }, 'Dash doubles');
  assert.deepEqual(movementBudget(15, 2), { speed: 15, budget: 45 });
  assert.deepEqual(movementBudget(0, 1), { speed: 0, budget: 0 }, 'Dash with speed 0 gives nothing');
  assert.equal(standUpCost(30), 15);
  assert.equal(standUpCost(25), 12);

  assert.equal(attacksPerAction({}, [{ name: 'Wizard', level: 9 }]), 1);
  assert.equal(attacksPerAction({}, [{ name: 'Fighter', level: 5 }]), 2);
  assert.equal(attacksPerAction({}, [{ name: 'Fighter', level: 11 }]), 3);
  assert.equal(attacksPerAction({}, [{ name: 'Paladin', level: 6 }]), 2);
  assert.equal(attacksPerAction({ featureList: [{ name: 'Extra Attack' }] }, []), 2);
  assert.equal(attacksPerAction({ features: 'Multiattack. The ogre makes two attacks: one with its club.' }, []), 2);
  assert.equal(hasCunningAction({}, [{ name: 'Rogue', level: 2 }]), true);
  assert.equal(hasCunningAction({}, [{ name: 'Rogue', level: 1 }]), false);

  const eco = newEconomy();
  assert.equal(spendAttack(eco, 2), 'action', 'first attack takes the Attack action');
  assert.equal(eco.attacksLeft, 1);
  assert.equal(spendAttack(eco, 2), 'attack', 'Extra Attack');
  assert.equal(spendAttack(eco, 2), 'over', 'no action left');
  assert.deepEqual(eco.over, ['Attack']);

  assert.equal(castingSlot('1 action'), 'action');
  assert.equal(castingSlot('1 bonus action'), 'bonus');
  assert.equal(castingSlot('1 reaction, which you take when you are hit'), 'reaction');
  assert.equal(castingSlot('1 minute'), null);

  assert.equal(reachOf([{ range: '5 ft' }]), 5);
  assert.equal(reachOf([{ range: 'reach 10 ft' }, { range: '80/320 ft' }]), 10, 'ranged attacks do not add reach');
  const grid = { size: 70, offsetX: 0, offsetY: 0 };
  const me = { x: 105, y: 105, size: 1 };
  assert.equal(leavesReach(me, { x: 175, y: 105, size: 1 }, { x: 245, y: 105, size: 1 }, 5, { grid }), true, 'adjacent -> 10 ft');
  assert.equal(leavesReach(me, { x: 175, y: 105, size: 1 }, { x: 175, y: 175, size: 1 }, 5, { grid }), false, 'moving around me stays in reach');
  assert.equal(leavesReach(me, { x: 245, y: 105, size: 1 }, { x: 315, y: 105, size: 1 }, 5, { grid }), false, 'was never in reach');

  const rem = remindersFor({ conds: new Set(['prone', 'stunned']), act: { actions: false, reasons: ['Stunned'] }, speed: { speed: 0, reasons: ['Stunned'] }, concentration: 'Bless', standUp: 15 });
  assert.equal(rem[0].kind, 'block');
  assert.match(rem[0].text, /Can’t act: Stunned/);
  assert.ok(rem.some((r) => /Concentrating on Bless/.test(r.text)));
  assert.ok(rem.some((r) => r.condition === 'prone' && /15 ft/.test(r.text)));
  assert.equal(SRD_ACTIONS.length, 8);
  assert.deepEqual(SRD_ACTIONS.map((a) => a.id), ['dash', 'disengage', 'dodge', 'help', 'hide', 'ready', 'search', 'object']);

  const order = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  assert.equal(nextEntry(order, 'a').id, 'b');
  assert.equal(nextEntry(order, 'c').id, 'a', 'wraps');
  assert.equal(nextEntry(order, null), null);
});

// ------------------------------------------------------------------ server
test('turn: only the acting creature’s controller gets the HUD; movement counts drags; Dash doubles', async () => {
  const { gm, a, b, th } = await table();
  const ann = await addToken(a, 'Aria');
  const gob = await addToken(gm, 'Goblin', { x: 455 });
  await fight(gm, [ann, gob]);

  const s = await until(th, 'a', (x) => x.turn?.tokenId === ann.id);
  assert.equal(s.turn.speed, 30, 'no sheet: 30 ft');
  assert.equal(s.turn.used, 0);
  assert.equal(s.turn.eco.actionsUsed, 0);
  assert.equal(th.b?.turn ?? null, null, 'Bo does not get Ann’s turn');
  assert.equal(th.gm?.turn?.tokenId, ann.id, 'the GM may see it');

  // One drag with intermediate positions: start -> 3 squares right (15 ft).
  await drag(a, ann.id, [{ x: 140, y: 105 }, { x: 190, y: 120 }, { x: 315, y: 105 }]);
  await until(th, 'a', (x) => x.turn.used === 15);
  // A second drag back 2 squares: 25 ft in all.
  await drag(a, ann.id, [{ x: 250, y: 105 }, { x: 175, y: 105 }]);
  let st = await until(th, 'a', (x) => x.turn.used === 25);
  assert.equal(st.turn.left, 5);
  // A third drag over the limit is flagged (not blocked).
  await drag(a, ann.id, [{ x: 385, y: 105 }]);
  st = await until(th, 'a', (x) => x.turn.used === 40);
  assert.equal(st.turn.over, true);

  // Dash: an action; the budget doubles. Without an action left it is refused.
  st = (await ok(a, 'turnhelper:act', { tokenId: ann.id, action: 'dash' })).state;
  assert.equal(st.turn.budget, 60);
  assert.equal(st.turn.over, false);
  assert.equal(st.turn.eco.actionsUsed, 1);
  await refused(a, 'turnhelper:act', { tokenId: ann.id, action: 'dash' }, /no action left/);
  await refused(a, 'turnhelper:act', { tokenId: ann.id, action: 'disengage', bonus: true }, /Cunning Action/);
  // Bo may not act for Ann; nobody acts for a creature whose turn it is not.
  await refused(b, 'turnhelper:act', { tokenId: ann.id, action: 'dodge' }, /do not control/);
  await refused(gm, 'turnhelper:act', { tokenId: gob.id, action: 'dodge' }, /not Goblin’s turn/);

  // Difficult terrain: later legs cost double.
  await ok(a, 'turnhelper:terrain', { tokenId: ann.id, difficult: true });
  await drag(a, ann.id, [{ x: 455, y: 105 }]);
  st = await until(th, 'a', (x) => x.turn.used === 50);
  assert.equal(st.turn.difficult, true);
  // GM reset.
  await refused(a, 'turnhelper:resetMove', { tokenId: ann.id });
  st = (await ok(gm, 'turnhelper:resetMove', { tokenId: ann.id })).state;
  assert.equal(st.turn.used, 0);

  // The next turn starts fresh for the goblin, and Ann's HUD goes away.
  await ok(a, 'initiative:next');
  await until(th, 'gm', (x) => x.turn?.tokenId === gob.id && x.turn.used === 0 && x.turn.eco.actionsUsed === 0);
  await until(th, 'a', (x) => x.turn === null);
});

test('turn: hex scenes measure hex steps from drags', async () => {
  const grid = { type: 'hex-pointy', size: 70, offsetX: 0, offsetY: 0 };
  const { gm, a, th } = await table({ map: true, grid });
  const h = (q, r) => hexToPixel(grid, q, r);
  const ann = await addToken(a, 'Aria', h(2, 2));
  await fight(gm, [ann]);
  await until(th, 'a', (x) => x.turn?.tokenId === ann.id);
  await drag(a, ann.id, [h(3, 2), h(4, 2), h(5, 2)]);
  await until(th, 'a', (x) => x.turn.used === 15);
  await drag(a, ann.id, [h(5, 3), h(5, 4)]);
  await until(th, 'a', (x) => x.turn.used === 25);
});

test('conditions: can’t act when stunned, speed 0 when grappled, halved by exhaustion, stand up from prone', async () => {
  const { gm, a, th } = await table();
  const ann = await addToken(a, 'Aria');
  await fight(gm, [ann]);
  await until(th, 'a', (x) => x.turn?.tokenId === ann.id);

  await ok(gm, 'tokenstatus:set', { id: ann.id, conditions: ['stunned'] });
  let st = await until(th, 'a', (x) => x.turn.canAct.actions === false);
  assert.equal(st.turn.speed, 0);
  assert.match(st.turn.reminders[0].text, /Can’t act: Stunned/);
  await refused(a, 'turnhelper:act', { tokenId: ann.id, action: 'dodge' }, /can’t act: Stunned/);
  await refused(a, 'turnhelper:use', { tokenId: ann.id, slot: 'reaction', used: true }, /can’t act/);

  await ok(gm, 'tokenstatus:set', { id: ann.id, conditions: ['grappled'] });
  st = await until(th, 'a', (x) => x.turn.canAct.actions && x.turn.speed === 0);
  assert.equal(st.turn.budget, 0);
  st = (await ok(a, 'turnhelper:act', { tokenId: ann.id, action: 'dash' })).state;
  assert.equal(st.turn.budget, 0, 'Dash with speed 0 adds nothing');
  assert.ok(st.turn.reminders.some((r) => /Speed 0: Grappled/.test(r.text)));

  await ok(gm, 'tokenstatus:set', { id: ann.id, conditions: [], exhaustion: 2 });
  st = await until(th, 'a', (x) => x.turn.speed === 15);
  assert.equal(st.turn.budget, 30, 'halved speed, dashed');

  // Prone: stand up for half the (current) speed, and the condition goes.
  await ok(gm, 'tokenstatus:set', { id: ann.id, conditions: ['prone'], exhaustion: 0 });
  st = await until(th, 'a', (x) => x.turn.prone && x.turn.speed === 30);
  assert.ok(st.turn.reminders.some((r) => r.condition === 'prone' && /15 ft/.test(r.text)));
  st = (await ok(a, 'turnhelper:standup', { tokenId: ann.id })).state;
  assert.equal(st.turn.used, 15);
  st = await until(th, 'a', (x) => !x.turn.prone);
  await refused(a, 'turnhelper:standup', { tokenId: ann.id }, /not prone/);
});

test('dodge: attacks against a dodging creature have disadvantage, DEX saves advantage, until its next turn', async () => {
  const { gm, a, th } = await table();
  const ann = await addToken(a, 'Aria');
  const gob = await addToken(gm, 'Goblin', { x: 175 });
  await fight(gm, [ann, gob]);
  await until(th, 'a', (x) => x.turn?.tokenId === ann.id);
  const st = (await ok(a, 'turnhelper:act', { tokenId: ann.id, action: 'dodge' })).state;
  assert.equal(st.turn.dodging, true);
  assert.deepEqual(st.turn.eco.taken, ['Dodge']);
  await ok(a, 'initiative:next');
  await until(th, 'gm', (x) => x.turn?.tokenId === gob.id);

  // The goblin attacks: disadvantage, and the card says why (target reason, for those who see Ann).
  const res = await ok(gm, 'combat:attack', { attackerId: gob.id, targetIds: [ann.id], custom: { name: 'Scimitar', toHit: 4, damage: '1d6+2' } });
  const row = res.message.card.targets[0];
  assert.equal(row.mode, 'dis');
  assert.ok(row.why.some((r) => r.text === 'target Dodging'), JSON.stringify(row.why));
  // The goblin's attack used its action (tracked from the combat card).
  await until(th, 'gm', (x) => x.turn.eco.actionsUsed === 1 && x.turn.eco.taken.includes('Attack'));
  // A DEX save while dodging: advantage.
  const save = await ok(gm, 'combat:save', { sourceId: gob.id, targetIds: [ann.id], ability: 'dex', dc: 12 });
  assert.ok(save.message.card.targets[0].why.some((r) => r.effect === 'adv' && /Dodging/.test(r.text)));
  const con = await ok(gm, 'combat:save', { sourceId: gob.id, targetIds: [ann.id], ability: 'con', dc: 12 });
  assert.ok(!(con.message.card.targets[0].why ?? []).some((r) => /Dodging/.test(r.text)), 'only DEX saves');

  // Incapacitated: Dodge ends.
  await ok(gm, 'tokenstatus:set', { id: ann.id, conditions: ['stunned'] });
  await sleep(50);
  const stunned = await ok(gm, 'combat:attack', { attackerId: gob.id, targetIds: [ann.id], custom: { name: 'Scimitar', toHit: 4, damage: '1d6+2' } });
  assert.ok(!stunned.message.card.targets[0].why.some((r) => r.text === 'target Dodging'), 'dodge ended');
  assert.equal(stunned.message.card.targets[0].mode, 'adv', 'stunned target: advantage only');
  await ok(gm, 'tokenstatus:set', { id: ann.id, conditions: [] });

  // Dodge again on the next turn of Ann; it ends at the start of her following turn.
  await ok(gm, 'initiative:next'); // Ann, round 2
  await until(th, 'a', (x) => x.turn?.tokenId === ann.id && x.turn.round === 2);
  await ok(a, 'turnhelper:act', { tokenId: ann.id, action: 'dodge' });
  await ok(a, 'initiative:next');
  await ok(gm, 'initiative:next'); // Ann, round 3: no longer dodging
  const r3 = await until(th, 'a', (x) => x.turn?.round === 3);
  assert.equal(r3.turn.dodging, false);
  const plain = await ok(gm, 'combat:attack', { attackerId: gob.id, targetIds: [ann.id], custom: { name: 'Scimitar', toHit: 4, damage: '1d6+2' } });
  assert.equal(plain.message.card.targets[0].mode, 'normal');
});

test('reactions: server-validated, once per round, regained at the start of the creature’s turn', async () => {
  const { code, gm, a, b, th } = await table();
  const ann = await addToken(a, 'Aria');
  const bo = await addToken(b, 'Bram', { x: 245 });
  const gob = await addToken(gm, 'Goblin', { x: 455 });
  await fight(gm, [ann, gob, bo]);
  await until(th, 'a', (x) => x.turn?.tokenId === ann.id);
  await ok(a, 'initiative:next'); // goblin's turn

  let st = await until(th, 'a', (x) => x.turn === null && x.reactions?.[ann.id]?.used === false);
  assert.equal(st.turn, null);
  assert.deepEqual(Object.keys(st.reactions), [ann.id], 'only my own combatants');
  await ok(a, 'turnhelper:use', { tokenId: ann.id, slot: 'reaction', used: true });
  await refused(a, 'turnhelper:use', { tokenId: ann.id, slot: 'reaction', used: true }, /already used its reaction/);
  await refused(b, 'turnhelper:use', { tokenId: ann.id, slot: 'reaction', used: true }, /do not control/);
  await refused(a, 'turnhelper:use', { tokenId: ann.id, slot: 'reaction', used: false }, /Only the GM/);
  await until(th, 'a', (x) => x.reactions[ann.id].used === true);
  // The GM's view tracks NPC reactions only.
  st = await until(th, 'gm', (x) => x.reactions?.[gob.id]);
  assert.equal(st.reactions[ann.id], undefined);

  await ok(gm, 'initiative:next'); // Bram
  st = await until(th, 'a', (x) => x.reactions[ann.id].used === true);
  await ok(b, 'initiative:next'); // round 2: Ann regains her reaction
  st = await until(th, 'a', (x) => x.turn?.round === 2 && x.turn.reaction === true);
  assert.equal(st.reactions[ann.id].used, false);

  // A reaction spell (Shield) cast off-turn uses the reaction (the spells module's spell:cast event).
  await ok(a, 'initiative:next'); // goblin
  await until(th, 'a', (x) => x.turn === null);
  const sheet = (await ok(a, 'sheets:create', { name: 'Aria' })).sheet;
  await ok(a, 'sheetlink:link', { tokenId: ann.id, sheetId: sheet.id });
  const shield = srv.services.spells.all().find((s) => /^1 reaction/.test(s.castingTime));
  assert.ok(shield, 'the SRD has reaction spells');
  srv.events.emit('spell:cast', { roomCode: code, sheetId: sheet.id, spell: { id: shield.id, name: shield.name } });
  await until(th, 'a', (x) => x.reactions[ann.id].used === true);
});

test('attacks: mark the Attack action (Extra Attack), spells their casting time; class actions spend resources', async () => {
  const { gm, a, th } = await table();
  const ann = await addToken(a, 'Aria');
  const gob = await addToken(gm, 'Goblin', { x: 175 });
  const sheet = (await ok(a, 'sheets:create', { name: 'Aria' })).sheet;
  await ok(a, 'sheets:update', {
    id: sheet.id,
    ops: [
      { op: 'set', path: ['cls'], value: 'Fighter' },
      { op: 'set', path: ['level'], value: 5 },
      { op: 'set', path: ['speed'], value: 25 },
      { op: 'add', path: ['attacks'], item: { id: 'longsword', name: 'Longsword', ability: 'str', damage: '1d8', damageType: 'slashing', range: '5 ft' } },
      { op: 'add', path: ['resources'], item: { id: 'r_sw', name: 'Second Wind', key: 'second-wind', max: 1, used: 0, recharge: 'short' } },
      { op: 'add', path: ['resources'], item: { id: 'r_as', name: 'Action Surge', key: 'action-surge', max: 1, used: 0, recharge: 'short' } },
    ],
  });
  await ok(a, 'sheetlink:link', { tokenId: ann.id, sheetId: sheet.id });
  await fight(gm, [ann, gob]);
  let st = await until(th, 'a', (x) => x.turn?.tokenId === ann.id);
  assert.equal(st.turn.speed, 25, 'speed from the sheet');
  assert.equal(st.turn.attacksPerAction, 2, 'fighter 5: Extra Attack');
  assert.deepEqual(st.turn.features.map((f) => f.id), ['second-wind', 'action-surge']);

  // The one-click attack is the combat quick-attack flow; it marks the Attack action.
  await ok(a, 'combat:attack', { attackerId: ann.id, targetIds: [gob.id], attackId: 'longsword' });
  st = await until(th, 'a', (x) => x.turn.eco.actionsUsed === 1);
  assert.equal(st.turn.eco.attacksLeft, 1);
  await sleep(260);
  await ok(a, 'combat:attack', { attackerId: ann.id, targetIds: [gob.id], attackId: 'longsword' });
  st = await until(th, 'a', (x) => x.turn.eco.attacksLeft === 0 && x.turn.eco.attacksMade === 2);
  assert.equal(st.turn.eco.actionsUsed, 1, 'both attacks are one Attack action');

  // Second Wind: bonus action, spends the resource; again refused.
  st = (await ok(a, 'turnhelper:feature', { tokenId: ann.id, id: 'second-wind' })).state;
  assert.equal(st.turn.eco.bonus, true);
  assert.equal(st.turn.features.find((f) => f.id === 'second-wind').left, 0);
  await refused(a, 'turnhelper:feature', { tokenId: ann.id, id: 'second-wind' }, /no uses left|bonus action/);
  // Action Surge: one more action.
  st = (await ok(a, 'turnhelper:feature', { tokenId: ann.id, id: 'action-surge' })).state;
  assert.equal(st.turn.eco.actions, 2);
  st = (await ok(a, 'turnhelper:act', { tokenId: ann.id, action: 'dash' })).state;
  assert.equal(st.turn.budget, 50);
  await refused(a, 'turnhelper:feature', { tokenId: ann.id, id: 'rage' }, /not on Aria’s sheet/);

  // Another player's view never holds the turn.
  // (Bo joined in table(); his latest state has no turn.)
  assert.equal(th.b?.turn ?? null, null);
});

test('opportunity attacks: prompt the reactor’s controller when a visible enemy leaves reach; leak-safe; Disengage', async () => {
  const { gm, a, b, th, oa } = await table();
  const ann = await addToken(a, 'Aria', { x: 105, y: 105 });
  const bo = await addToken(b, 'Bram', { x: 105, y: 455 });
  const gob = await addToken(gm, 'Goblin', { x: 175, y: 105 });
  await fight(gm, [gob, ann, bo]);
  await until(th, 'gm', (x) => x.turn?.tokenId === gob.id);

  // Off by default: no prompt.
  await drag(gm, gob.id, [{ x: 245, y: 105 }, { x: 315, y: 105 }]);
  assert.equal(oa.a.length, 0);
  await ok(gm, 'turnhelper:resetMove', { tokenId: gob.id });
  await drag(gm, gob.id, [{ x: 175, y: 105 }]);

  await refused(a, 'turnhelper:settings', { oaPrompts: true });
  await ok(gm, 'turnhelper:settings', { oaPrompts: true });
  await sleep(150);
  await drag(gm, gob.id, [{ x: 245, y: 105 }, { x: 315, y: 105 }]);
  for (let i = 0; i < 50 && !oa.a.length; i++) await sleep(20);
  assert.equal(oa.a.length, 1, 'Ann is asked');
  assert.equal(oa.a[0].reactorId, ann.id);
  assert.equal(oa.a[0].targetName, 'Goblin');
  assert.equal(oa.b.length, 0, 'Bram was never in reach');
  assert.equal(oa.gm.length, 0, 'PC reactions go to their players');

  // Only Ann may answer; it uses her reaction and rolls through combat.
  await refused(b, 'turnhelper:oa', { id: oa.a[0].id }, /passed/);
  const res = await ok(a, 'turnhelper:oa', { id: oa.a[0].id });
  assert.equal(res.reactionUsed, true);
  assert.equal(res.message.card.source.tokenId, ann.id);
  await refused(a, 'turnhelper:oa', { id: oa.a[0].id }, /passed/);
  await until(th, 'a', (x) => x.reactions[ann.id]?.used === true);
  // The goblin's own action economy is untouched by Ann's attack.
  assert.equal(th.gm.turn.eco.actionsUsed, 0);
  // One prompt per reactor per turn; a used reaction is never asked again.
  await drag(gm, gob.id, [{ x: 175, y: 105 }]);
  await drag(gm, gob.id, [{ x: 315, y: 105 }]);
  assert.equal(oa.a.length, 1);

  // Next round: a goblin on the GM layer (hidden from players) leaving reach never reaches Ann.
  await ok(gm, 'initiative:next');
  await ok(a, 'initiative:next');
  await ok(b, 'initiative:next'); // goblin, round 2 (Ann regains her reaction at her turn; set it free by hand)
  await until(th, 'gm', (x) => x.turn?.tokenId === gob.id && x.turn.round === 2);
  await ok(gm, 'turnhelper:use', { tokenId: ann.id, slot: 'reaction', used: false });
  await drag(gm, gob.id, [{ x: 175, y: 105 }]);
  await ok(gm, 'layers:set', { ids: [gob.id], layer: 'gm' });
  await sleep(150);
  const seen = [];
  a.onAny((event, data) => seen.push(JSON.stringify([event, data])));
  await drag(gm, gob.id, [{ x: 245, y: 105 }, { x: 385, y: 105 }]);
  await sleep(150);
  assert.equal(oa.a.length, 1, 'no prompt about a creature Ann cannot see');
  assert.ok(!seen.some((s) => s.includes(gob.id) || s.includes('Goblin')), `nothing about the hidden goblin reached Ann: ${seen.join('\n').slice(0, 400)}`);
  await ok(gm, 'layers:set', { ids: [gob.id], layer: 'tokens' });

  // Disengage: no prompts at all.
  await drag(gm, gob.id, [{ x: 175, y: 105 }]);
  await ok(gm, 'turnhelper:resetMove', { tokenId: gob.id });
  await ok(gm, 'turnhelper:act', { tokenId: gob.id, action: 'disengage' });
  await drag(gm, gob.id, [{ x: 315, y: 105 }]);
  assert.equal(oa.a.length, 1, 'Disengage: no opportunity attack');
});

test('NPC reactors: prompts go to the GM; a blinded reactor is never asked', async () => {
  const { gm, a, th, oa } = await table();
  const ann = await addToken(a, 'Aria', { x: 105, y: 105 });
  const gob = await addToken(gm, 'Goblin', { x: 175, y: 105 });
  const orc = await addToken(gm, 'Orc', { x: 105, y: 175 });
  await ok(gm, 'turnhelper:settings', { oaPrompts: true });
  await ok(gm, 'tokenstatus:set', { id: orc.id, conditions: ['blinded'] });
  await fight(gm, [ann, gob, orc]);
  await until(th, 'a', (x) => x.turn?.tokenId === ann.id);
  await drag(a, ann.id, [{ x: 35, y: 455 }]);
  for (let i = 0; i < 50 && !oa.gm.length; i++) await sleep(20);
  assert.deepEqual(oa.gm.map((p) => p.reactorId), [gob.id], 'the goblin (not the blinded orc)');
  assert.equal(oa.a.length, 0);
  const res = await ok(gm, 'turnhelper:oa', { id: oa.gm[0].id, decline: true });
  assert.equal(res.declined, true);
  await until(th, 'gm', (x) => x.reactions[gob.id]?.used === false);
});
