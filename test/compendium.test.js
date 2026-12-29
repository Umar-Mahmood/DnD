import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import { loadSrd, searchMonsters, spawnPositions } from '../server/modules/compendium/index.js';
import {
  checkMonster, averageOf, parseFormula, deriveAttack, cleanHomebrew, CR_XP, SIZE_CELLS, TYPES, baseType, migrateMonster,
} from '../server/modules/compendium/schema.js';
import { segments, filterMonsters, critical, parseSkills, proficiencyForCr, pickRandom } from '../public/js/modules/compendium.js';
import * as validate from '../server/core/validate.js';
import { UserError } from '../server/core/errors.js';

const quiet = { log() {}, info() {}, warn() {}, error() {} };
let srv;
let dataDir;
const clients = [];
const srd = loadSrd();

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-compendium-'));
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

/** Record every event a socket receives (to prove secrets never arrive). */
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
    body: JSON.stringify({ roomName: 'Bestiary Test', playerName: 'DM' }),
  });
  const { room, key: gmKey } = await res.json();
  const gm = await client();
  await request(gm, 'room:join', { code: room.code, name: 'DM', key: gmKey });
  await request(gm, 'room:sync');
  const alice = await client();
  const aJoin = await request(alice, 'room:join', { code: room.code, name: 'Alice' });
  const aliceSeen = recordAll(alice);
  await request(alice, 'room:sync');
  return { room, gm, gmKey, alice, aliceSeen, aliceId: aJoin.me.id, aliceKey: aJoin.key };
}

// ------------------------------------------------------------------ the data

test('SRD data: broad coverage, unique ids, attribution and licence', () => {
  // F-043: every SRD 5.1 stat block (322, NPC appendix and beasts included).
  assert.ok(srd.monsters.length >= 300, `expected at least 300 SRD monsters, got ${srd.monsters.length}`);
  assert.equal(srd.schemaVersion, 2, 'audited data carries schema version 2');
  for (const name of ['Commoner', 'Archmage', 'Tyrannosaurus Rex', 'Swarm of Wasps', 'Werebear', 'Ancient Gold Dragon', 'Brass Dragon Wyrmling', 'Shield Guardian', 'Kraken', 'Solar']) {
    assert.ok(srd.monsters.some((m) => m.name === name), `missing ${name}`);
  }
  assert.equal(new Set(srd.monsters.map((m) => m.id)).size, srd.monsters.length, 'ids are unique');
  assert.equal(new Set(srd.monsters.map((m) => m.name)).size, srd.monsters.length, 'names are unique');
  assert.equal(srd.license, 'CC-BY-4.0');
  assert.match(srd.attribution, /System Reference Document 5\.1/);
  assert.match(srd.attribution, /Wizards of the Coast/);
  assert.match(srd.attribution, /Creative Commons Attribution 4\.0/);
  // Every creature type and a spread of CRs are represented.
  for (const t of TYPES) assert.ok(srd.monsters.some((m) => baseType(m.type) === t), `no ${t}`);
  for (const cr of ['0', '1/8', '1/4', '1/2', '1', '5', '10', '17', '21', '30']) assert.ok(srd.monsters.some((m) => m.cr === cr), `no CR ${cr}`);
  assert.ok(srd.monsters.filter((m) => m.legendary).length >= 15, 'legendary creatures included');
});

test('SRD data: every stat block is complete and arithmetically consistent', () => {
  const problems = srd.monsters.flatMap((m) => checkMonster(m, { strict: true }));
  assert.deepEqual(problems, []);
  for (const m of srd.monsters) {
    // A few SRD beasts (frog, sea horse) have no actions, but every block has something.
    assert.ok(m.actions.length + m.traits.length + m.reactions.length > 0, `${m.name} is empty`);
    for (const a of m.actions) {
      // Structured attack data always matches the text: every attack is rollable, nothing else is.
      assert.equal(!!a.attack, /^(Melee|Ranged)( or Ranged)? (Weapon|Spell) Attack:/.test(a.text), `${m.name} ${a.name} attack data`);
      if (a.attack) assert.ok(a.attack.damage.length > 0 || /Hit: (The|\d)/.test(a.text), `${m.name} ${a.name} damage`);
    }
  }
});

test('SRD data: audited against the SRD 5.1 text (scripts/srd-audit.js report)', () => {
  const report = JSON.parse(fs.readFileSync(new URL('../server/modules/compendium/data/srd-audit-report.json', import.meta.url), 'utf8'));
  assert.equal(report.unresolved, 0);
  assert.equal(report.referenceCount, srd.monsters.length, 'one bundled block per SRD stat block');
  assert.deepEqual(report.pdfUnverified, []);
  assert.match(report.sources.arbiter, /SRD 5\.1/);
  // Spot checks against the SRD PDF: values our old hand-written data had wrong, and values
  // where the structured transcriptions are wrong but the PDF (and our data) agree.
  const by = (n) => srd.monsters.find((m) => m.name === n);
  assert.equal(by('Basilisk').ac, 15);
  assert.equal(by('Cult Fanatic').hp, 33);
  assert.equal(by('Kraken').actions.find((a) => a.name === 'Bite').attack.bonus, 17);
  assert.match(by('Solar').actions.find((a) => a.name === 'Slaying Longbow').text, /100 hit points or fewer/);
  assert.match(by('Lich').traits.find((t) => t.name === 'Spellcasting').text, /2nd level \(3 slots\): acid arrow,/);
  assert.ok(by('Adult Silver Dragon').legendary.actions.find((a) => /Wing Attack/.test(a.name)).text.includes('DC 21'));
});

test('SRD data: only SRD 5.1 creatures (no product-identity monsters)', () => {
  const banned = /beholder|mind flayer|illithid|displacer|githyanki|githzerai|yuan-ti|kuo-toa|umber hulk|carrion crawler|slaad|strahd|tiamat|bahamut|death tyrant|neogi|aarakocra|banshee|flumph|goristro|drow elite|duergar despot/i;
  for (const m of srd.monsters) assert.doesNotMatch(`${m.name} ${m.subtype}`, banned, m.name);
  // No non-SRD text either: named spells and settings, Monster Manual sidebars (hag covens,
  // familiars, summon-demon variants), or references to other books.
  const bannedText = /\b(melf|mordenkainen|bigby|tenser|otiluke|evard|leomund|rary|drawmij|nystul|tasha|otto|goristro|lolth|baator|greyhawk|forgotten realms)\b|dungeon master's guide|monster manual|hag coven|coven only|^variant:/im;
  for (const m of srd.monsters) {
    for (const e of [...m.traits, ...m.actions, ...m.reactions, ...(m.legendary?.actions ?? [])]) {
      assert.doesNotMatch(`${e.name}\n${e.text}`, bannedText, `${m.name}: ${e.name}`);
    }
  }
});

// -------------------------------------------------------------- pure helpers

test('dice helpers: parse, average, derive attacks, criticals', () => {
  assert.deepEqual(parseFormula('7d10+21'), { count: 7, sides: 10, bonus: 21 });
  assert.deepEqual(parseFormula('2d6 - 1'), { count: 2, sides: 6, bonus: -1 });
  for (const bad of ['', 'd6', '0d6', '1d1', '200d6', '2d6+x', '2d6+1+1']) assert.equal(parseFormula(bad), null, bad);
  assert.equal(averageOf('2d6'), 7);
  assert.equal(averageOf('7d10+21'), 59);
  assert.equal(averageOf('2d4-2'), 3);
  assert.deepEqual(deriveAttack('Melee Weapon Attack: +4 to hit, reach 5 ft., one target. Hit: 5 (1d6 + 2) slashing damage plus 3 (1d6) fire damage.'), {
    kind: 'melee', spell: false, bonus: 4, damage: [{ dice: '1d6+2', type: 'slashing' }, { dice: '1d6', type: 'fire' }],
  });
  assert.equal(deriveAttack('Melee or Ranged Weapon Attack: +5 to hit').kind, 'melee or ranged');
  assert.equal(deriveAttack('The dragon exhales fire.'), null);
  assert.equal(critical('2d6+3'), '4d6+3');
  assert.equal(proficiencyForCr('1/4'), 2);
  assert.equal(proficiencyForCr('5'), 3);
  assert.equal(proficiencyForCr('17'), 6);
});

test('client segments: to-hit, damage, bare dice and DCs become roll chips', () => {
  const s = segments('Melee Weapon Attack: +4 to hit, reach 5 ft. Hit: 5 (1d6 + 2) slashing damage. DC 13 Wisdom saving throw, lasts 1d4 hours.');
  const kinds = s.filter((x) => x.t !== 'text');
  assert.deepEqual(kinds.map((x) => x.t), ['hit', 'dmg', 'dc', 'dice']);
  assert.equal(kinds[0].bonus, 4);
  assert.deepEqual([kinds[1].dice, kinds[1].type], ['1d6+2', 'slashing']);
  assert.deepEqual([kinds[2].dc, kinds[2].ability], [13, 'Wisdom']);
  assert.equal(kinds[3].dice, '1d4');
  // Lossless: the pieces join back into the original text.
  assert.equal(s.map((x) => x.text).join(''), 'Melee Weapon Attack: +4 to hit, reach 5 ft. Hit: 5 (1d6 + 2) slashing damage. DC 13 Wisdom saving throw, lasts 1d4 hours.');
  // Every SRD entry renders losslessly too.
  for (const m of srd.monsters) {
    for (const e of [...m.traits, ...m.actions, ...m.reactions, ...(m.legendary?.actions ?? [])]) {
      assert.equal(segments(e.text).map((x) => x.text).join(''), e.text, `${m.name}: ${e.name}`);
    }
  }
});

test('search: server and client filters agree (name, type incl. swarms, size, CR range)', () => {
  const list = srd.monsters;
  const cases = [
    { q: 'dragon' },
    { type: 'beast' },
    { type: 'undead', crMin: '1', crMax: '5' },
    { size: 'Huge' },
    { q: 'gob', size: 'Small' },
    { crMin: '20' },
  ];
  for (const c of cases) {
    const a = searchMonsters(list, c).map((m) => m.id).sort();
    const b = filterMonsters(list, c).map((m) => m.id).sort();
    assert.deepEqual(a, b, JSON.stringify(c));
    assert.ok(a.length > 0, JSON.stringify(c));
  }
  assert.ok(searchMonsters(list, { type: 'beast' }).some((m) => m.id === 'swarm-of-rats'), 'swarms count as beasts');
  assert.ok(searchMonsters(list, { crMin: '1/4', crMax: '1/4' }).every((m) => m.cr === '1/4'));
  assert.equal(searchMonsters(list, { q: 'gob' })[0].name, 'Goblin', 'prefix matches first');
  assert.equal(filterMonsters(list, { q: 'gob' })[0].name, 'Goblin');
});

test('pickRandom: random monster from the current results', () => {
  assert.equal(pickRandom([]), null);
  const list = filterMonsters(srd.monsters, { type: 'dragon' });
  assert.equal(pickRandom(list, () => 0), list[0]);
  assert.equal(pickRandom(list, () => 0.9999999), list[list.length - 1]);
  for (let i = 0; i < 20; i++) assert.equal(baseType(pickRandom(list).type), 'dragon');
});

test('migrateMonster fills fields missing from old homebrew rows', () => {
  const old = { id: 'hb_x', name: 'Old', size: 'Medium', type: 'beast', alignment: 'unaligned', ac: 12, hp: 5, speed: '30 ft.', abilities: { str: 10, dex: 10, con: 10, int: 10, wis: 10, cha: 10 }, cr: '1/4', passivePerception: 10, actions: [{ name: 'Bite', text: 'Ouch.' }] };
  const m = migrateMonster(old);
  assert.deepEqual([m.traits, m.reactions, m.legendary, m.saves, m.skills, m.languages, m.crValue, m.xp], [[], [], null, {}, {}, '—', 0.25, 50]);
  assert.deepEqual(checkMonster(m), []);
  assert.equal(old.traits, undefined, 'input is not modified');
  const cur = srd.monsters[0];
  assert.deepEqual(migrateMonster(cur), { ...cur }, 'current data is unchanged');
});

test('spawnPositions keeps grid alignment and spreads a group', () => {
  assert.deepEqual(spawnPositions(105, 105, 1, 1, 70), [{ x: 105, y: 105 }]);
  const four = spawnPositions(105, 105, 4, 1, 70);
  assert.equal(new Set(four.map((p) => `${p.x},${p.y}`)).size, 4);
  for (const p of four) {
    assert.equal((p.x - 105) % 70, 0);
    assert.equal((p.y - 105) % 70, 0);
  }
  const big = spawnPositions(140, 140, 2, 2, 70);
  assert.equal(Math.abs(big[1].x - big[0].x), 140, 'Large creatures are spaced by their footprint');
  assert.equal(SIZE_CELLS.Gargantuan, 4);
});

test('cleanHomebrew validates and normalises', () => {
  const ctx = { validate, UserError };
  const m = cleanHomebrew({
    name: '  Goblin   Boss ', size: 'Small', type: 'humanoid', subtype: 'goblinoid', cr: '1', ac: 17, hitDice: '6d6',
    abilities: { str: 10, dex: 14, con: 10, int: 10, wis: 8, cha: 10 }, skills: { Stealth: 6, Bogus: 3 }, saves: { dex: 4, nope: 1 },
    senses: 'darkvision 60 ft., passive Perception 99',
    actions: [{ name: 'Scimitar', text: 'Melee Weapon Attack: +4 to hit, reach 5 ft., one target. Hit: 5 (1d6 + 2) slashing damage.' }, { name: '', text: '' }],
    legendary: { actions: [] },
  }, ctx);
  assert.equal(m.name, 'Goblin Boss');
  assert.equal(m.hp, 21, 'HP defaults to the hit-dice average');
  assert.deepEqual(m.skills, { Stealth: 6 });
  assert.deepEqual(m.saves, { dex: 4 });
  assert.equal(m.senses, 'darkvision 60 ft., passive Perception 9');
  assert.equal(m.xp, 200);
  assert.equal(m.actions.length, 1, 'blank editor rows are dropped');
  assert.equal(m.actions[0].attack.bonus, 4);
  assert.equal(m.legendary, null);
  assert.deepEqual(checkMonster({ id: 'hb_x', ...m }), []);

  const bad = (patch, re) => assert.throws(() => cleanHomebrew({ name: 'X', type: 'beast', cr: '1', hp: 5, ...patch }, ctx), re);
  bad({ name: '' }, /name is required/);
  bad({ type: 'robot' }, /creature type/);
  bad({ cr: '31' }, /challenge rating/);
  bad({ hp: null, hitDice: '' }, /hit points or hit dice/);
  bad({ hitDice: 'lots' }, /Hit dice/);
  bad({ actions: 'nope' }, /Invalid actions/);
  bad({ actions: Array.from({ length: 21 }, () => ({ name: 'a', text: 'b' })) }, /Too many/);
  bad({ traits: [{ name: '', text: 'orphan text' }] }, /needs a name/);
  assert.equal(cleanHomebrew({ name: 'X', type: 'beast', cr: '1', hp: 5, ac: 99, abilities: { str: 50 } }, ctx).ac, 40);
  assert.equal(CR_XP['1/2'], 100);
});

test('client parseSkills', () => {
  assert.deepEqual(parseSkills('perception +4, Sleight of Hand -1'), { Perception: 4, 'Sleight of Hand': -1 });
  assert.deepEqual(parseSkills(''), {});
  assert.throws(() => parseSkills('Flying +3'), /Unknown skill/);
});

// ------------------------------------------------------------------- server

test('GET /api/compendium/srd serves the bundled data with caching', async () => {
  const res = await fetch(`${srv.url}/api/compendium/srd`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.monsters.length, srd.monsters.length);
  assert.match(body.attribution, /SRD 5\.1/);
  const etag = res.headers.get('etag');
  assert.ok(etag);
  const again = await fetch(`${srv.url}/api/compendium/srd`, { headers: { 'If-None-Match': etag } });
  assert.equal(again.status, 304);
});

test('GM adds a monster: GM-layer tokens with stat-block HP; players learn nothing', async () => {
  const { room, gm, alice, aliceSeen } = await setup();
  const gmStatus = [];
  gm.on('tokenstatus:updated', (s) => gmStatus.push(s));

  const res = await request(gm, 'compendium:spawn', { id: 'goblin', x: 105, y: 105, count: 3 });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.tokens.length, 3);
  assert.deepEqual(res.tokens.map((t) => t.name), ['Goblin 1', 'Goblin 2', 'Goblin 3']);
  assert.ok(res.tokens.every((t) => t.hp === 7));
  await wait(150);
  for (const t of res.tokens) {
    const token = srv.services.tokens.get(room.code, t.id);
    assert.equal(token.layer, 'gm');
    assert.equal(token.size, 1);
    const st = gmStatus.find((s) => s.id === t.id);
    assert.ok(st, 'GM got the status');
    assert.deepEqual([st.hp, st.max], [7, 7]);
  }
  // Nothing about staged monsters reaches the player: no tokens, no HP.
  await wait(100);
  const leaked = aliceSeen.filter((e) => JSON.stringify(e.data ?? '').includes('Goblin'));
  assert.deepEqual(leaked, []);

  // Large creature, visible placement: the player sees the token but not the HP numbers.
  const ogre = await request(gm, 'compendium:spawn', { id: 'ogre', x: 140, y: 140, layer: 'tokens' });
  assert.equal(ogre.ok, true, ogre.error);
  const added = aliceSeen.find((e) => e.event === 'token:added' && e.data.id === ogre.tokens[0].id) ??
    (await nextEvent(alice, 'token:added', (t) => t.id === ogre.tokens[0].id).then((data) => ({ data })));
  assert.equal(added.data.size, 2);
  await wait(100);
  const st = aliceSeen.filter((e) => e.event === 'tokenstatus:updated' && e.data.id === ogre.tokens[0].id);
  assert.ok(st.every((e) => e.data.hasHp === false && e.data.hp === undefined), 'player never receives monster HP');
});

test('rolled HP stays within the hit-dice range; hidden flag; limits', async () => {
  const { room, gm } = await setup();
  const res = await request(gm, 'compendium:spawn', { id: 'ogre', x: 0, y: 0, count: 5, hp: 'roll', layer: 'tokens', hidden: true });
  assert.equal(res.ok, true, res.error);
  for (const t of res.tokens) {
    assert.ok(t.hp >= 7 + 21 && t.hp <= 70 + 21, `rolled ${t.hp}`);
    const token = srv.services.tokens.get(room.code, t.id);
    assert.equal(token.hidden, true);
    assert.equal(token.layer, 'tokens');
    assert.equal(srv.services.tokenstatus.get(room.code, t.id).max, t.hp);
  }
  assert.match((await request(gm, 'compendium:spawn', { id: 'no-such-thing', x: 0, y: 0 })).error, /not found/i);
  assert.match((await request(gm, 'compendium:spawn', { id: 'goblin', x: 0, y: 0, layer: 'attic' })).error, /layer/i);
  const many = await request(gm, 'compendium:spawn', { id: 'rat', x: 0, y: 0, count: 500 });
  assert.equal(many.tokens.length, 20, 'count is clamped');
});

test('players cannot spawn monsters or touch homebrew, and never receive homebrew', async () => {
  const { gm, alice, aliceSeen } = await setup();
  assert.match((await request(alice, 'compendium:spawn', { id: 'goblin', x: 0, y: 0 })).error, /GM/i);
  assert.match((await request(alice, 'compendium:homebrew:save', { monster: { name: 'X', type: 'beast', cr: '1', hp: 3 } })).error, /GM/i);
  const saved = await request(gm, 'compendium:homebrew:save', { monster: { name: 'Secret Horror', type: 'aberration', cr: '5', hp: 80, actions: [{ name: 'Bite', text: 'Melee Weapon Attack: +7 to hit, reach 5 ft., one target. Hit: 14 (2d10 + 3) piercing damage.' }] } });
  assert.equal(saved.ok, true, saved.error);
  await request(alice, 'room:sync');
  await wait(150);
  assert.ok(!aliceSeen.some((e) => e.event.startsWith('compendium:')), 'no compendium events for players');
  assert.ok(!JSON.stringify(aliceSeen).includes('Secret Horror'));
  assert.match((await request(alice, 'compendium:homebrew:delete', { id: saved.monster.id })).error, /GM/i);
});

test('homebrew lifecycle: create, list on sync, edit, spawn, delete; per room', async () => {
  const { room, gm, gmKey } = await setup();
  const gm2 = await client();
  await request(gm2, 'room:join', { code: room.code, name: 'DM', key: gmKey });
  const savedEvent = nextEvent(gm2, 'compendium:homebrew:saved');

  const created = await request(gm, 'compendium:homebrew:save', {
    monster: { name: 'Bog Troll', size: 'Large', type: 'giant', cr: '6', hitDice: '10d10+40', ac: 15, abilities: { str: 20, dex: 12, con: 18, int: 6, wis: 9, cha: 6 },
      actions: [{ name: 'Claw', text: 'Melee Weapon Attack: +8 to hit, reach 10 ft., one target. Hit: 12 (2d6 + 5) slashing damage.' }] },
  });
  assert.equal(created.ok, true, created.error);
  const id = created.monster.id;
  assert.match(id, /^hb_/);
  assert.equal(created.monster.hp, 95);
  assert.equal((await savedEvent).monster.id, id, 'other GM sockets are told');

  // Sync delivers the room's homebrew list to GMs.
  const state = nextEvent(gm, 'compendium:homebrew:state');
  await request(gm, 'room:sync');
  assert.deepEqual((await state).monsters.map((m) => m.id), [id]);

  // Edit keeps the id; unknown ids are rejected.
  const edited = await request(gm, 'compendium:homebrew:save', { monster: { ...created.monster, name: 'Bog Troll Chief', hp: 120 } });
  assert.equal(edited.monster.id, id);
  assert.equal(edited.monster.name, 'Bog Troll Chief');
  assert.match((await request(gm, 'compendium:homebrew:save', { monster: { ...created.monster, id: 'hb_nope' } })).error, /not found/i);
  assert.match((await request(gm, 'compendium:homebrew:save', { monster: { ...created.monster, id: 'goblin' } })).error, /not found/i, 'cannot overwrite SRD');

  // Spawn from homebrew; services see it too (for the encounter builder).
  const spawned = await request(gm, 'compendium:spawn', { id, x: 0, y: 0 });
  assert.equal(spawned.ok, true, spawned.error);
  assert.equal(spawned.tokens[0].hp, 120);
  assert.equal(srv.services.tokens.get(room.code, spawned.tokens[0].id).size, 2);
  assert.equal(srv.services.compendium.get(room.code, id).name, 'Bog Troll Chief');
  assert.ok(srv.services.compendium.search(room.code, { q: 'bog' }).some((m) => m.id === id && m.homebrew));
  assert.equal(srv.services.compendium.get(null, id), null, 'homebrew needs its room');

  // Another room cannot see or use it.
  const other = await setup();
  assert.match((await request(other.gm, 'compendium:spawn', { id, x: 0, y: 0 })).error, /not found/i);

  // Delete.
  const removedEvent = nextEvent(gm2, 'compendium:homebrew:removed');
  assert.equal((await request(gm, 'compendium:homebrew:delete', { id })).ok, true);
  assert.equal((await removedEvent).id, id);
  assert.equal(srv.services.compendium.get(room.code, id), null);
  assert.match((await request(gm, 'compendium:homebrew:delete', { id })).error, /not found/i);
});

test('homebrew save is validated and rate limited', async () => {
  const { gm } = await setup();
  assert.match((await request(gm, 'compendium:homebrew:save', { monster: { name: 'X', type: 'beast', cr: 'lots', hp: 1 } })).error, /challenge rating/);
  assert.match((await request(gm, 'compendium:homebrew:save', { monster: 'nope' })).error, /Invalid payload/);
  // Burst beyond the per-socket limit (4/s, burst 8) gets refused.
  const results = await Promise.all(Array.from({ length: 14 }, (_, i) =>
    request(gm, 'compendium:homebrew:save', { monster: { name: `Spam ${i}`, type: 'beast', cr: '0', hp: 1 } })));
  assert.ok(results.some((r) => !r.ok && /too (many|fast)|slow down|rate/i.test(r.error)), 'rate limit kicks in');
});

test('services.compendium exposes SRD data for other modules', () => {
  const c = srv.services.compendium;
  assert.ok(c.attribution.includes('SRD 5.1'));
  assert.equal(c.srd().length, srd.monsters.length);
  assert.equal(c.get(null, 'adult-red-dragon').cr, '17');
  assert.equal(c.xpForCr('1/4'), 50);
  assert.ok(c.search(null, { type: 'dragon', crMin: '10' }).every((m) => m.type === 'dragon' && m.crValue >= 10));
  // get() returns a copy: callers cannot corrupt the bundled data.
  const g = c.get(null, 'goblin');
  g.hp = 999;
  assert.equal(c.get(null, 'goblin').hp, 7);
});
