import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import { loadSrd } from '../server/modules/compendium/index.js';
import { CR_XP as COMPENDIUM_CR_XP } from '../server/modules/compendium/schema.js';
import { ENVIRONMENTS } from '../server/modules/encounter/environments.js';
import {
  CR_XP, XP_THRESHOLDS, partyThresholds, multiplierFor, rateEncounter, difficultyOf, splitXp, targetWindow,
  generateEncounter, formation, snapCenter, groupsLabel,
} from '../public/js/modules/encounter-math.js';

const quiet = { log() {}, info() {}, warn() {}, error() {} };
const srd = loadSrd();
const xpOf = (id) => srd.byId.get(id).xp;

/** Deterministic RNG (mulberry32). */
function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------- the math

test('math: CR -> XP matches the compendium table', () => {
  assert.deepEqual({ ...CR_XP }, { ...COMPENDIUM_CR_XP });
});

test('math: XP thresholds per level and party sums', () => {
  assert.deepEqual(XP_THRESHOLDS[1], [25, 50, 75, 100]);
  assert.deepEqual(XP_THRESHOLDS[5], [250, 500, 750, 1100]);
  assert.deepEqual(XP_THRESHOLDS[20], [2800, 5700, 8500, 12700]);
  assert.deepEqual(partyThresholds([1, 1, 1, 1]), { easy: 100, medium: 200, hard: 300, deadly: 400 });
  assert.deepEqual(partyThresholds([3, 3, 3, 3]), { easy: 300, medium: 600, hard: 900, deadly: 1600 });
  // Mixed levels just add up; out-of-range levels are clamped.
  assert.deepEqual(partyThresholds([2, 5, 0, 99]), { easy: 50 + 250 + 25 + 2800, medium: 100 + 500 + 50 + 5700, hard: 150 + 750 + 75 + 8500, deadly: 200 + 1100 + 100 + 12700 });
  assert.deepEqual(partyThresholds([]), { easy: 0, medium: 0, hard: 0, deadly: 0 });
});

test('math: encounter multiplier by monster count and party size', () => {
  const four = [[1, 1], [2, 1.5], [3, 2], [6, 2], [7, 2.5], [10, 2.5], [11, 3], [14, 3], [15, 4], [40, 4]];
  for (const [n, m] of four) assert.equal(multiplierFor(n, 4), m, `${n} monsters vs 4`);
  // Fewer than 3 characters: one step up (x5 tops the ladder).
  assert.equal(multiplierFor(1, 2), 1.5);
  assert.equal(multiplierFor(2, 1), 2);
  assert.equal(multiplierFor(15, 2), 5);
  // 6 or more characters: one step down (x0.5 for a single monster).
  assert.equal(multiplierFor(1, 6), 0.5);
  assert.equal(multiplierFor(2, 7), 1);
  assert.equal(multiplierFor(15, 6), 3);
  // 3 to 5 characters: unchanged.
  assert.equal(multiplierFor(4, 3), 2);
  assert.equal(multiplierFor(4, 5), 2);
  assert.equal(multiplierFor(0, 4), 1);
});

test('math: rating classic examples', () => {
  // 4 level-3 PCs vs a bugbear (200) and 3 hobgoblins (100): 500 base x2 = 1000 adjusted -> hard.
  const r = rateEncounter([{ xp: xpOf('bugbear'), count: 1 }, { xp: xpOf('hobgoblin'), count: 3 }], [3, 3, 3, 3]);
  assert.equal(r.baseXp, 500);
  assert.equal(r.count, 4);
  assert.equal(r.multiplier, 2);
  assert.equal(r.adjustedXp, 1000);
  assert.equal(r.difficulty, 'hard');
  assert.equal(r.perCharacter, 125);

  // 5 level-1 PCs vs 6 goblins: 300 x2 = 600 >= deadly 500.
  assert.equal(rateEncounter([{ xp: 50, count: 6 }], [1, 1, 1, 1, 1]).difficulty, 'deadly');
  // 4 level-1 PCs vs 1 goblin: 50 < easy 100 -> trivial.
  assert.equal(rateEncounter([{ xp: 50, count: 1 }], [1, 1, 1, 1]).difficulty, 'trivial');
  // Exactly on a threshold counts as that difficulty.
  assert.equal(rateEncounter([{ xp: 100, count: 1 }], [1, 1, 1, 1]).difficulty, 'easy');
  assert.equal(rateEncounter([{ xp: 200, count: 1 }], [1, 1, 1, 1]).difficulty, 'medium');
  // Small party: 2 level-5 PCs vs an ogre (450): x1.5 = 675 -> easy (500) < 675 < medium (1000).
  const small = rateEncounter([{ xp: 450, count: 1 }], [5, 5]);
  assert.equal(small.multiplier, 1.5);
  assert.equal(small.adjustedXp, 675);
  assert.equal(small.difficulty, 'easy');
  // Big party: 6 level-1 PCs vs an ogre: x0.5 = 225 -> medium (300)? no: easy 150 <= 225 < 300.
  const big = rateEncounter([{ xp: 450, count: 1 }], [1, 1, 1, 1, 1, 1]);
  assert.equal(big.adjustedXp, 225);
  assert.equal(big.difficulty, 'easy');
  // No party: no difficulty, but XP still adds up (multiplier as for 4 PCs).
  const none = rateEncounter([{ xp: 100, count: 2 }], []);
  assert.equal(none.difficulty, null);
  assert.equal(none.adjustedXp, 300);
  assert.equal(difficultyOf(5000, null), null);
});

test('math: XP split and generator target windows', () => {
  assert.deepEqual(splitXp(1000, 3), { each: 333, remainder: 1 });
  assert.deepEqual(splitXp(1000, 4), { each: 250, remainder: 0 });
  assert.deepEqual(splitXp(50, 0), { each: 0, remainder: 50 });
  const t = partyThresholds([3, 3, 3, 3]);
  assert.deepEqual(targetWindow('medium', t), { lo: 600, hi: 899, mid: 750 });
  assert.deepEqual(targetWindow('deadly', t), { lo: 1600, hi: 2400, mid: 2000 });
  assert.equal(targetWindow('nope', t), null);
  assert.equal(groupsLabel([{ name: 'Goblin', count: 3 }, { name: 'Bugbear', count: 1 }]), '3× Goblin, Bugbear');
});

test('math: random encounters land inside the requested difficulty', () => {
  const candidates = srd.monsters.filter((m) => m.crValue <= 5).map((m) => ({ id: m.id, xp: m.xp }));
  for (const levels of [[1, 1, 1, 1], [3, 3, 3, 3, 3], [5, 5], [8, 8, 8, 8, 8, 8]]) {
    for (const difficulty of ['easy', 'medium', 'hard', 'deadly']) {
      const res = generateEncounter({ candidates, levels, difficulty, rng: seeded(levels.length * 31 + difficulty.length) });
      assert.ok(res, `nothing for ${difficulty} @ ${levels}`);
      const win = targetWindow(difficulty, partyThresholds(levels));
      assert.equal(res.rating.difficulty, difficulty, `${difficulty} @ ${levels}`);
      assert.ok(res.rating.adjustedXp >= win.lo && res.rating.adjustedXp <= win.hi);
      assert.ok(res.groups.every((g) => g.count >= 1 && srd.byId.has(g.id)));
      assert.ok(res.groups.reduce((n, g) => n + g.count, 0) <= 12);
    }
  }
  // Nothing fits: only CR 30 for a level-1 party.
  assert.equal(generateEncounter({ candidates: [{ id: 'tarrasque', xp: 155000 }], levels: [1, 1, 1, 1], difficulty: 'easy', rng: seeded(1) }), null);
  assert.equal(generateEncounter({ candidates, levels: [], difficulty: 'easy' }), null);
});

test('math: deploy formation keeps groups apart and on the grid', () => {
  const grid = { size: 50, snap: true, offsetX: 0, offsetY: 0 };
  const groups = [{ cells: 1, count: 4 }, { cells: 2, count: 1 }, { cells: 1, count: 3 }, { cells: 0.5, count: 5 }];
  const out = formation(groups, 1000, 1000, 50, grid);
  assert.equal(out.length, 4);
  // Blocks never overlap.
  for (let i = 0; i < out.length; i++) {
    for (let j = i + 1; j < out.length; j++) {
      const a = out[i].rect;
      const b = out[j].rect;
      const overlap = a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
      assert.ok(!overlap, `blocks ${i} and ${j} overlap`);
    }
  }
  // Anchors are snapped like the tokens module (odd footprints on cell centres, Large on corners).
  assert.deepEqual(snapCenter(out[0].x, out[0].y, 1, grid), { x: out[0].x, y: out[0].y });
  assert.equal(out[0].x % 50, 25);
  assert.equal(out[1].x % 50, 0);
  // Centred around the point.
  const xs = out.flatMap((o) => [o.rect.x, o.rect.x + o.rect.w]);
  assert.ok(Math.min(...xs) < 1000 && Math.max(...xs) > 1000);
});

test('environments: every listed monster exists in the SRD', () => {
  for (const [env, { ids, label }] of Object.entries(ENVIRONMENTS)) {
    assert.ok(label && ids.length >= 8, `${env} is too thin`);
    for (const id of ids) assert.ok(srd.byId.has(id), `${env}: unknown monster ${id}`);
  }
});

// -------------------------------------------------------------- the server

let srv;
let dataDir;
const clients = [];

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-encounter-'));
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
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function recordAll(socket) {
  const seen = [];
  socket.onAny((event, data) => seen.push({ event, data }));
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

async function setup() {
  const res = await fetch(`${srv.url}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomName: 'Encounter Test', playerName: 'DM' }),
  });
  const { room, key: gmKey } = await res.json();
  const gm = await client();
  await request(gm, 'room:join', { code: room.code, name: 'DM', key: gmKey });
  const gmState = nextEvent(gm, 'encounter:state');
  await request(gm, 'room:sync');
  const first = await gmState;
  const alice = await client();
  const aJoin = await request(alice, 'room:join', { code: room.code, name: 'Alice' });
  const aliceSeen = recordAll(alice);
  await request(alice, 'room:sync');
  return { room, gm, alice, aliceSeen, aliceId: aJoin.me.id, first };
}

const secretEvents = (seen) => seen.filter((e) => e.event.startsWith('encounter:'));

test('server: GM-only state, auto party from player sheets, custom party', async () => {
  const { gm, alice, aliceSeen, first } = await setup();
  assert.deepEqual(first.encounters, []);
  assert.deepEqual(first.party.members, []);
  assert.ok(first.environments.some((e) => e.id === 'forest'));

  // Alice's sheet (level 3) joins the party; the GM's own sheet does not.
  const pushed = nextEvent(gm, 'encounter:state', (s) => s.party.members.length === 1);
  const sheet = await request(alice, 'sheets:create', { name: 'Aria', data: { name: 'Aria', level: 3 } });
  assert.equal(sheet.ok, true, sheet.error);
  await request(gm, 'sheets:create', { name: 'NPC', data: { name: 'NPC', level: 9 } });
  let st = await pushed;
  assert.deepEqual(st.party.members, [{ name: 'Aria', level: 3 }]);
  assert.equal(st.party.auto[0].ownerName, 'Alice');

  // Level-up re-pushes the party.
  const lvl = nextEvent(gm, 'encounter:state', (s) => s.party.members[0]?.level === 4);
  await request(alice, 'sheets:update', { id: sheet.sheet.id, ops: [{ op: 'set', path: ['level'], value: 4 }] });
  await lvl;

  // Custom party overrides, null goes back to auto.
  const custom = await request(gm, 'encounter:party', { members: [{ name: 'A', level: 5 }, { name: '', level: 25 }] });
  assert.equal(custom.ok, true, custom.error);
  assert.deepEqual(custom.party.members, [{ name: 'A', level: 5 }, { name: 'Hero 2', level: 20 }]);
  assert.deepEqual(custom.party.levels, [5, 20]);
  st = await request(gm, 'encounter:party', { members: null });
  assert.deepEqual(st.party.members, [{ name: 'Aria', level: 4 }]);
  assert.equal((await request(gm, 'encounter:party', { members: Array.from({ length: 13 }, () => ({ level: 1 })) })).ok, false);

  // Players can do none of it and never receive encounter data.
  for (const [ev, data] of [['encounter:party', { members: null }], ['encounter:save', { encounter: { name: 'x', groups: [{ monsterId: 'goblin' }] } }], ['encounter:random', { difficulty: 'easy' }], ['encounter:deploy', { groups: [{ monsterId: 'goblin' }] }]]) {
    const r = await request(alice, ev, data);
    assert.equal(r.ok, false, ev);
  }
  await wait(50);
  assert.deepEqual(secretEvents(aliceSeen), []);
});

test('server: save, validate, update and delete encounters', async () => {
  const { gm, aliceSeen } = await setup();
  const bad = [
    { name: 'x', groups: [] },
    { name: 'x', groups: [{ monsterId: 'not-a-monster' }] },
    { name: '', groups: [{ monsterId: 'goblin' }] },
    { name: 'x', environment: 'moon', groups: [{ monsterId: 'goblin' }] },
    { name: 'x', groups: Array.from({ length: 13 }, () => ({ monsterId: 'goblin' })) },
    { name: 'x', groups: [{ monsterId: 'goblin', count: 20 }, { monsterId: 'orc', count: 20 }, { monsterId: 'wolf', count: 20 }, { monsterId: 'bat', count: 1 }] },
  ];
  for (const encounter of bad) assert.equal((await request(gm, 'encounter:save', { encounter })).ok, false, JSON.stringify(encounter).slice(0, 80));

  const saved = await request(gm, 'encounter:save', {
    encounter: { name: '  Goblin <b>ambush</b> ', notes: 'On the road', environment: 'forest', groups: [{ monsterId: 'goblin', count: 4 }, { monsterId: 'goblin', count: 2 }, { monsterId: 'bugbear', count: 99 }] },
  });
  assert.equal(saved.ok, true, saved.error);
  assert.equal(saved.encounter.name, 'Goblin <b>ambush</b>'); // stored as text; the client never uses innerHTML
  assert.deepEqual(saved.encounter.groups, [{ monsterId: 'goblin', count: 6 }, { monsterId: 'bugbear', count: 20 }]);

  const pushed = nextEvent(gm, 'encounter:state', (x) => x.encounters[0]?.name === 'Ambush');
  const upd = await request(gm, 'encounter:save', { encounter: { ...saved.encounter, name: 'Ambush' } });
  assert.equal(upd.encounter.id, saved.encounter.id);
  const listed = await pushed;
  assert.equal(listed.encounters.length, 1);
  assert.equal(listed.encounters[0].name, 'Ambush');
  assert.equal((await request(gm, 'encounter:save', { encounter: { id: 'e_nope', name: 'x', groups: [{ monsterId: 'goblin' }] } })).ok, false);

  assert.equal((await request(gm, 'encounter:delete', { id: saved.encounter.id })).ok, true);
  assert.equal((await request(gm, 'encounter:delete', { id: saved.encounter.id })).ok, false);
  assert.deepEqual(secretEvents(aliceSeen), []);
});

test('server: random encounter generator', async () => {
  const { gm } = await setup();
  assert.equal((await request(gm, 'encounter:random', { difficulty: 'hard' })).ok, false, 'needs a party');
  assert.equal((await request(gm, 'encounter:random', { difficulty: 'brutal', levels: [3] })).ok, false);
  assert.equal((await request(gm, 'encounter:random', { difficulty: 'easy', levels: [3], environment: 'moon' })).ok, false);
  assert.equal((await request(gm, 'encounter:random', { difficulty: 'easy', levels: [3], crMin: '5', crMax: '1' })).ok, false);

  const res = await request(gm, 'encounter:random', { difficulty: 'medium', levels: [3, 3, 3, 3], environment: 'forest', crMax: '2' });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.rating.difficulty, 'medium');
  const forest = new Set(ENVIRONMENTS.forest.ids);
  for (const g of res.groups) {
    assert.ok(forest.has(g.monsterId), `${g.monsterId} is not a forest monster`);
    assert.ok(srd.byId.get(g.monsterId).crValue <= 2);
  }
  // Impossible band.
  assert.equal((await request(gm, 'encounter:random', { difficulty: 'easy', levels: [1], crMin: '20' })).ok, false);
});

test('server: deploy hidden, initiative, reveal, XP award', async () => {
  const { room, gm, alice, aliceSeen, aliceId } = await setup();
  void aliceId;
  await request(gm, 'encounter:party', { members: [{ name: 'Aria', level: 1 }, { name: 'Bran', level: 1 }, { name: 'Cora', level: 1 }] });
  const saved = await request(gm, 'encounter:save', { encounter: { name: 'Den', groups: [{ monsterId: 'goblin', count: 3 }, { monsterId: 'bugbear', count: 1 }] } });

  const initGm = nextEvent(gm, 'initiative:state', (s) => s.entries.length === 4);
  const dep = await request(gm, 'encounter:deploy', { id: saved.encounter.id, x: 500, y: 500, initiative: 'roll' });
  assert.equal(dep.ok, true, dep.error);
  assert.equal(dep.deployment.tokens.length, 4);
  assert.equal(dep.deployment.revealed, false);
  assert.equal(dep.deployment.name, 'Den');
  assert.equal(dep.initiative.started, true);
  assert.equal(dep.initiative.added.length, 4);
  assert.equal(dep.initiative.rolls.length, 4);
  const init = await initGm;
  assert.ok(init.active);
  assert.ok(init.entries.every((e) => Number.isInteger(e.init) && e.hidden === true));
  const goblinEntry = init.entries.find((e) => e.name.startsWith('Goblin'));
  assert.equal(goblinEntry.mod, 2, 'goblin initiative = DEX +2');

  // Nothing about the staged monsters reaches the player.
  await wait(80);
  const ids = new Set(dep.deployment.tokens.map((t) => t.tokenId));
  const leaked = aliceSeen.filter((e) => e.event.startsWith('encounter:') || (e.event.startsWith('token:') && ids.has(e.data?.id)) || JSON.stringify(e.data ?? '').includes('Bugbear'));
  assert.deepEqual(leaked, []);
  const aliceInit = aliceSeen.filter((e) => e.event === 'initiative:state').at(-1)?.data;
  assert.ok(!aliceInit || aliceInit.entries.length === 0);

  // Positions: four tokens on distinct squares near the chosen point.
  const tokens = await new Promise((resolve) => {
    gm.once('tokens:state', resolve);
    request(gm, 'room:sync');
  });
  const mine = Object.values(tokens.tokens ?? tokens).filter((t) => ids.has(t.id));
  assert.equal(mine.length, 4);
  assert.ok(mine.every((t) => t.layer === 'gm'));
  assert.equal(new Set(mine.map((t) => `${t.x},${t.y}`)).size, 4);
  assert.ok(mine.every((t) => Math.abs(t.x - 500) < 400 && Math.abs(t.y - 500) < 400));

  // One-click reveal: the player now receives them.
  const added = new Promise((resolve) => {
    const got = new Set();
    alice.on('token:added', (t) => {
      if (ids.has(t.id)) got.add(t.id);
      if (got.size === 4) resolve(got);
    });
  });
  const rev = await request(gm, 'encounter:reveal', { id: dep.deployment.id });
  assert.equal(rev.ok, true, rev.error);
  assert.equal(rev.revealed, 4);
  await added;

  // Award: nothing defeated yet.
  assert.equal((await request(gm, 'encounter:award', { id: dep.deployment.id })).ok, false);
  // Kill a goblin (0 HP) and remove the bugbear's token.
  const goblin = dep.deployment.tokens.find((t) => t.monsterId === 'goblin');
  const bugbear = dep.deployment.tokens.find((t) => t.monsterId === 'bugbear');
  assert.equal((await request(gm, 'tokenstatus:set', { id: goblin.tokenId, hp: 0 })).ok, true);
  assert.equal((await request(gm, 'token:remove', { id: bugbear.tokenId })).ok, true);

  const chat = nextEvent(alice, 'chat:message', (m) => m.kind === 'system' && m.text.includes('Victory'));
  const aw = await request(gm, 'encounter:award', { id: dep.deployment.id });
  assert.equal(aw.ok, true, aw.error);
  assert.equal(aw.award.total, 250);
  assert.equal(aw.award.each, 83);
  assert.equal(aw.award.remainder, 1);
  assert.deepEqual(aw.award.members, ['Aria', 'Bran', 'Cora']);
  const msg = await chat;
  assert.match(msg.text, /Goblin, Bugbear|Bugbear, Goblin/);
  assert.match(msg.text, /250 XP total: 83 XP each for Aria, Bran, Cora/);

  // Award everything, GM-only: the player gets nothing.
  const before = aliceSeen.length;
  const all = await request(gm, 'encounter:award', { id: dep.deployment.id, include: 'all', post: 'gm', members: ['Aria', 'Bran'] });
  assert.equal(all.award.total, 350);
  assert.equal(all.award.each, 175);
  await wait(60);
  assert.ok(!aliceSeen.slice(before).some((e) => e.event === 'chat:message' && /Victory/.test(e.data?.text ?? '')));

  // Dismiss forgets the deployment (tokens stay).
  assert.equal((await request(gm, 'encounter:dismiss', { id: dep.deployment.id })).ok, true);
  assert.equal((await request(gm, 'encounter:reveal', { id: dep.deployment.id })).ok, false);
  void room;
});

test('server: deploy an unsaved draft visible, without initiative; validation', async () => {
  const { gm, alice } = await setup();
  for (const bad of [
    { groups: [{ monsterId: 'goblin' }], placement: 'roof' },
    { groups: [{ monsterId: 'goblin' }], initiative: 'maybe' },
    { groups: [{ monsterId: 'goblin' }], x: 'abc' },
    { id: 'e_missing' },
    { groups: 'goblin' },
  ]) assert.equal((await request(gm, 'encounter:deploy', bad)).ok, false, JSON.stringify(bad));
  // Deploy is rate limited (2/s, burst 4): the five rejected calls above used it up.
  const limited = await request(gm, 'encounter:deploy', { groups: [{ monsterId: 'wolf' }] });
  assert.equal(limited.ok, false);
  assert.match(limited.error, /too fast/);
  await wait(2100);

  const seen = new Set();
  alice.on('token:added', (t) => seen.add(t.name));
  const dep = await request(gm, 'encounter:deploy', { groups: [{ monsterId: 'wolf', count: 2 }], x: 100, y: 100, placement: 'tokens', initiative: 'none' });
  assert.equal(dep.ok, true, dep.error);
  assert.equal(dep.deployment.revealed, true);
  assert.equal(dep.deployment.name, '2× Wolf');
  assert.equal(dep.initiative, null);
  await wait(80);
  assert.ok(seen.has('Wolf 1') && seen.has('Wolf 2'));
});
