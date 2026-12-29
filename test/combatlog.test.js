// F-050 combat log & replay: recording from domain events (initiative, combat
// cards, HP, conditions, concentration, moves, rolls), summary math, per-event
// visibility snapshots (replay leak tests: hidden creatures, GM-only HP,
// secret cards, blind rolls, unshared encounters, spectators), the summary
// chat card, Markdown export to the journal, the per-room cap and backups.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { viewFor, summarize, toMarkdown, describe, frameIndexFor } from '../public/js/modules/combatlog-logic.js';

process.env.COMBATLOG_MAX_ENCOUNTERS = '3'; // read when the module registers
const { startServer } = await import('../server/core/server.js');

const quiet = { log() {}, info() {}, warn() {}, error() {} };
let srv;
let dataDir;
const clients = [];

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-combatlog-'));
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
const ok = async (socket, event, data) => {
  const res = await request(socket, event, data);
  assert.equal(res.ok, true, `${event}: ${res.error}`);
  return res;
};
function recorder(socket) {
  const seen = [];
  socket.onAny((event, data) => seen.push({ event, data, json: JSON.stringify(data) }));
  return seen;
}

async function table(name = 'Log') {
  const res = await fetch(`${srv.url}/api/rooms`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ roomName: name, playerName: 'Gemma' }),
  });
  const room = await res.json();
  const code = room.room.code;
  const gm = await client();
  const gmJoin = await request(gm, 'room:join', { code, name: 'Gemma', key: room.key });
  const a = await client();
  const aJoin = await request(a, 'room:join', { code, name: 'Ann' });
  const b = await client();
  const bJoin = await request(b, 'room:join', { code, name: 'Bo' });
  for (const s of [gm, a, b]) await request(s, 'room:sync');
  return { code, key: room.key, gm, a, b, gmMe: gmJoin.me, aMe: aJoin.me, bMe: bJoin.me };
}
const token = async (socket, name, extra = {}) => (await ok(socket, 'token:add', { name, x: 100, y: 100, ...extra })).token;

/** Attack with a fixed 1d1+4 that always lands (unknown AC -> the GM marks it a hit). */
async function hit(t, attacker, target, { by = t.gm, secret = false } = {}) {
  const res = await ok(by, 'combat:attack', { attackerId: attacker.id, targetIds: [target.id], custom: { name: 'Club', toHit: 2, damage: '1d1+4', damageType: 'bludgeoning' }, secret });
  const card = srv.services.chat.getCard(t.code, res.messageId).card;
  if (card.targets[0].hit !== true) await ok(t.gm, 'combat:resolve', { messageId: res.messageId, tokenId: target.id, hit: true });
  await ok(by === t.gm ? t.gm : by, 'combat:apply', { messageId: res.messageId, tokenId: target.id });
  return res.messageId;
}

// ------------------------------------------------------------------ pure logic
test('logic: summary math (dealt/taken/healing, crits, KOs, undo, MVP, rounds, duration)', () => {
  const enc = {
    id: 'e',
    title: 'T',
    startedAt: 1000,
    endedAt: 61000,
    tokens: { a: { name: 'Ann', npc: false }, g: { name: 'Goblin', npc: true }, o: { name: 'Orc', npc: true } },
    events: [
      { i: 0, r: 1, k: 'start', seen: ['p'] },
      { i: 1, r: 1, k: 'turn', tok: 'a', seen: ['p'] },
      { i: 2, r: 1, k: 'attack', src: 'a', tgt: 'g', hit: true, crit: true, seen: ['p'] },
      { i: 3, r: 1, k: 'hp', tgt: 'g', src: 'a', dmg: 12, heal: 0, seen: ['p'] },
      { i: 4, r: 1, k: 'down', tgt: 'g', by: 'a', seen: ['p'] },
      { i: 5, r: 2, k: 'attack', src: 'o', tgt: 'a', hit: false, seen: ['p'] },
      { i: 6, r: 2, k: 'attack', src: 'o', tgt: 'a', hit: true, seen: ['p'] },
      { i: 7, r: 2, k: 'hp', tgt: 'a', src: 'o', dmg: 15, heal: 0, seen: ['p'] },
      { i: 8, r: 2, k: 'hp', tgt: 'a', src: 'o', dmg: 9, undone: true, seen: ['p'] },
      { i: 9, r: 2, k: 'hp', tgt: 'a', heal: 9, undo: true, seen: ['p'] },
      { i: 10, r: 2, k: 'hp', tgt: 'a', heal: 4, seen: ['p'] },
      { i: 11, r: 3, k: 'hp', tgt: 'o', dmg: 3, seen: ['p'] }, // no source (GM edit)
    ],
    frames: [],
  };
  const s = summarize(viewFor(enc, null));
  const by = Object.fromEntries(s.creatures.map((c) => [c.id, c]));
  assert.equal(s.rounds, 3);
  assert.equal(s.turns, 1);
  assert.equal(s.durationMs, 60000);
  assert.deepEqual([by.a.dealt, by.a.taken, by.a.healed, by.a.crits, by.a.kos, by.a.hits], [12, 15, 4, 1, 1, 1]);
  assert.deepEqual([by.o.dealt, by.o.hits, by.o.misses, by.o.taken], [15, 1, 1, 3]);
  assert.deepEqual([by.g.taken, by.g.downs], [12, 1]);
  assert.equal(s.mvp, 'o', 'most damage dealt wins MVP');
  assert.equal(s.crits, 1);
  assert.equal(s.kos, 1);
  // Tie on damage: knock-outs decide.
  enc.events[7].dmg = 12;
  assert.equal(summarize(viewFor(enc, null)).mvp, 'a');
});

test('logic: viewFor keeps only what a viewer saw; Markdown has no formatting injection', () => {
  const enc = {
    id: 'e',
    title: 'Ambush',
    startedAt: 0,
    endedAt: 1,
    tokens: { a: { name: 'Ann' }, l: { name: 'Lurker' }, g: { name: 'Gob*lin*' } },
    events: [
      { i: 0, r: 1, k: 'attack', src: 'l', tgt: 'a', hit: true, seen: ['p1'], srcSeen: [] },
      { i: 1, r: 1, k: 'hp', tgt: 'g', dmg: 4, hp: 3, max: 7, seen: ['p1', 'p2'], hpSeen: ['p2'] },
      { i: 2, r: 1, k: 'save', tgt: 'g', npc: true, total: 17, success: true, dc: 12, ability: 'dex', seen: ['p1'] },
      { i: 3, r: 1, k: 'concentration', tgt: 'a', on: true, spell: 'Bless', owner: 'p2', seen: ['p1', 'p2'] },
      { i: 4, r: 1, k: 'turn', tok: 'l', seen: [] },
    ],
    frames: [{ i: 4, r: 1, turn: 'l', turnSeen: [], toks: [{ id: 'l', x: 1, y: 1, seen: [] }, { id: 'g', x: 2, y: 2, hp: 3, max: 7, seen: ['p1'], hpSeen: [] }] }],
  };
  const v = viewFor(enc, 'p1');
  const json = JSON.stringify(v);
  assert.equal(json.includes('Lurker'), false);
  assert.equal(json.includes('"l"'), false, 'the hidden attacker id is not sent either');
  assert.equal(v.events[0].src, null);
  assert.equal(v.events[0].srcHidden, true);
  assert.equal(v.events[1].hp, undefined, 'HP numbers only with hpSeen');
  assert.equal(v.events[1].dmg, 4);
  assert.equal(v.events[2].total, undefined, 'NPC save totals are GM-only');
  assert.equal(v.events[3].spell, undefined, 'spell only for the concentrating creature’s owner');
  assert.equal(viewFor(enc, 'p2').events.find((e) => e.k === 'concentration').spell, 'Bless');
  assert.equal(v.frames[0].turn, null);
  assert.deepEqual(v.frames[0].toks.map((t) => t.id), ['g']);
  assert.equal(v.frames[0].toks[0].hp, undefined);
  assert.equal(v.events.some((e) => e.seen || e.hpSeen), false, 'visibility lists are never sent');
  // Several viewers: only what all of them saw.
  assert.deepEqual(viewFor(enc, ['p1', 'p2']).events.map((e) => e.i), [1, 3]);
  const md = toMarkdown(viewFor(enc, null));
  assert.match(md, /^# Ambush/);
  assert.equal(md.includes('Gob*lin*'), false);
  assert.match(md, /Goblin/);
  assert.match(describe(v, v.events[0]), /An unseen creature/);
  assert.equal(frameIndexFor([{ i: 0 }, { i: 5 }, { i: 9 }], 7), 1);
});

// ------------------------------------------------------------------ recording
test('recording: initiative, attacks, damage with source, 0 HP, conditions, concentration, moves, undo; summary card', async () => {
  const t = await table();
  const hero = await token(t.a, 'Ann-hero', { x: 100, y: 100 });
  await ok(t.gm, 'tokenstatus:set', { id: hero.id, max: 20, hp: 20, show: 'all' });
  const gob = await token(t.gm, 'Goblin', { x: 240, y: 100 });
  await ok(t.gm, 'tokenstatus:set', { id: gob.id, max: 7, hp: 7, show: 'gm' });
  const lurker = await token(t.gm, 'Lurker', { x: 400, y: 400, hidden: true });
  await ok(t.gm, 'tokenstatus:set', { id: lurker.id, max: 30, hp: 30 });

  const aSeen = recorder(t.a);
  const bSeen = recorder(t.b);
  await ok(t.gm, 'initiative:start', { tokenIds: [hero.id, gob.id, lurker.id] });
  await ok(t.gm, 'initiative:set', { id: srv.services.initiative.state(t.code).entries.find((e) => e.tokenId === lurker.id).id, hidden: true });
  const order = srv.services.initiative.state(t.code).entries;
  for (const [i, e] of order.entries()) await ok(t.gm, 'initiative:set', { id: e.id, init: 20 - i });
  const live = srv.services.combatlog.liveId(t.code);
  assert.ok(live, 'combat start opens an encounter');

  // Turn 1, then the hero moves 2 squares and the turn passes.
  await ok(t.gm, 'initiative:next');
  await ok(t.a, 'token:move', { id: hero.id, x: 240, y: 100 });
  await ok(t.a, 'combat:concentrate', { tokenId: hero.id, spell: 'Bless' });
  await ok(t.gm, 'initiative:next');

  // The hero clubs the goblin twice: the second drops it (5 + 5 >= 7).
  await hit(t, hero, gob, { by: t.a });
  await hit(t, hero, gob, { by: t.a });
  // The hidden lurker clubs the hero; then the GM undoes it.
  await hit(t, lurker, hero);
  await ok(t.gm, 'combat:undo');
  // A condition and a blind roll.
  await ok(t.gm, 'tokenstatus:condition', { id: hero.id, condition: 'prone', on: true });
  await ok(t.a, 'chat:send', { text: '/roll 1d20 # Athletics' });
  await ok(t.gm, 'chat:send', { text: '/broll 1d20 # Secret perception' });
  await ok(t.gm, 'tokenstatus:adjust', { id: lurker.id, delta: -6 }); // GM-only HP (show: owner, GM token)
  await ok(t.gm, 'initiative:next');

  const gmView = (await ok(t.gm, 'combatlog:get', { id: live })).encounter;
  const kinds = gmView.events.map((e) => e.k);
  for (const k of ['start', 'join', 'turn', 'move', 'concentration', 'attack', 'hp', 'down', 'cond', 'roll']) assert.ok(kinds.includes(k), `records ${k}`);
  const move = gmView.events.find((e) => e.k === 'move');
  assert.equal(move.tgt, hero.id);
  assert.equal(move.ft, 10, '140 px at 70 px squares = 2 squares = 10 ft');
  const gobHits = gmView.events.filter((e) => e.k === 'hp' && e.tgt === gob.id);
  assert.equal(gobHits.length, 2);
  assert.ok(gobHits.every((e) => e.src === hero.id && e.via === 'Club'), 'damage is credited to the attacker');
  assert.equal(gmView.events.find((e) => e.k === 'down' && e.tgt === gob.id).by, hero.id);
  const undone = gmView.events.filter((e) => e.k === 'hp' && e.tgt === hero.id);
  assert.ok(undone.some((e) => e.undone) && undone.some((e) => e.undo), 'undo marks both HP changes');
  assert.equal(gmView.frames.length >= 4, true, 'a frame per turn');
  const sum = gmView.summary;
  const heroRow = sum.creatures.find((c) => c.id === hero.id);
  const dealt = gobHits.reduce((n, e) => n + e.dmg, 0);
  assert.equal(heroRow.dealt, dealt);
  assert.equal(heroRow.taken, 0, 'undone damage does not count');
  assert.equal(heroRow.kos, 1);
  assert.equal(sum.mvp, hero.id);

  // ---- leak checks (live stream + views) for players
  const annView = (await ok(t.a, 'combatlog:get', { id: live })).encounter;
  const annJson = JSON.stringify(annView);
  assert.equal(annJson.includes('Lurker') || annJson.includes(lurker.id), false, 'hidden creature never in a player view');
  const lurkHit = annView.events.find((e) => e.k === 'attack' && e.tgt === hero.id);
  assert.ok(lurkHit, 'Ann sees she was attacked');
  assert.equal(lurkHit.src, null);
  assert.equal(annView.events.some((e) => e.k === 'roll' && e.label === 'Secret perception'), false, 'blind roll not in player log');
  const gobHp = annView.events.filter((e) => e.k === 'hp' && e.tgt === gob.id);
  assert.equal(gobHp.length, 2, 'the card made the damage amount public');
  assert.ok(gobHp.every((e) => e.hp === undefined && e.max === undefined), 'GM-only HP numbers stay hidden');
  assert.equal(annView.events.some((e) => e.k === 'hp' && e.dmg === 6 && e.tgt !== gob.id && e.tgt !== hero.id), false);
  const bView = (await ok(t.b, 'combatlog:get', { id: live })).encounter;
  assert.equal(bView.events.find((e) => e.k === 'concentration')?.spell, undefined, 'spell name only for its owner');
  assert.equal(annView.events.find((e) => e.k === 'concentration').spell, 'Bless');
  for (const f of annView.frames) {
    assert.equal(f.toks.some((x) => x.id === lurker.id), false);
    const g = f.toks.find((x) => x.id === gob.id);
    if (g) assert.equal(g.hp, undefined);
    if (f.turn) assert.notEqual(f.turn, lurker.id);
  }
  for (const rec of [aSeen, bSeen]) {
    assert.equal(rec.some((e) => e.event.startsWith('combatlog') && (e.json.includes('Lurker') || e.json.includes(lurker.id))), false, 'live stream leaks nothing');
    assert.equal(rec.some((e) => e.event === 'combatlog:event' && e.json.includes('Secret perception')), false);
  }

  // ---- end: summary card, per viewer
  const aCards = recorder(t.a);
  const gmCards = recorder(t.gm);
  await ok(t.gm, 'initiative:end');
  await sleep(50);
  assert.equal(srv.services.combatlog.liveId(t.code), null);
  const aCard = aCards.find((e) => e.event === 'chat:message' && e.data.card?.type === 'combatlog');
  const gCard = gmCards.find((e) => e.event === 'chat:message' && e.data.card?.type === 'combatlog');
  assert.ok(aCard && gCard, 'summary card posted');
  assert.equal(aCard.json.includes('Lurker'), false);
  assert.ok(gCard.data.card.summary.creatures.some((c) => c.id === lurker.id));
  assert.equal(gCard.data.card.summary.mvp, hero.id);
  assert.ok(gCard.data.card.summary.rounds >= 1);
  assert.ok(gCard.data.card.summary.durationMs >= 0);

  // ---- after the fight: players need the GM to share it
  const notShared = await request(t.a, 'combatlog:get', { id: live });
  assert.equal(notShared.ok, false);
  assert.equal((await ok(t.a, 'combatlog:list')).encounters.length, 0);
  await ok(t.gm, 'combatlog:share', { id: live, shared: true });
  const shared = (await ok(t.a, 'combatlog:get', { id: live })).encounter;
  assert.equal(JSON.stringify(shared).includes('Lurker'), false, 'shared replay is still filtered');
  assert.equal((await ok(t.a, 'combatlog:list')).encounters.length, 1);
  assert.equal((await request(t.a, 'combatlog:share', { id: live, shared: false })).ok, false, 'GM only');

  // ---- export to the journal
  const ex = await ok(t.gm, 'combatlog:export', { id: live, audience: 'gm' });
  const entry = srv.services.journal.get(t.code, ex.entryId);
  assert.equal(entry.vis, 'private');
  assert.match(entry.body, /## Summary/);
  assert.match(entry.body, /Lurker/);
  const exP = await ok(t.gm, 'combatlog:export', { id: live, audience: 'players' });
  const pub = srv.services.journal.get(t.code, exP.entryId);
  assert.equal(pub.vis, 'all');
  assert.equal(pub.body.includes('Lurker'), false, "players' export holds only what everyone saw");
  assert.equal(pub.body.includes('Secret perception'), false);
});

test('spectators: read-only access to shared encounters, filtered; writes refused', async () => {
  const t = await table('Spec');
  const gob = await token(t.gm, 'Goblin');
  const ghost = await token(t.gm, 'Ghost', { hidden: true });
  const { invite } = await ok(t.gm, 'spectator:invite:create', { label: 'Stream' });
  const sp = await client();
  await ok(sp, 'spectator:join', { token: invite.token });
  await ok(sp, 'room:sync');
  await ok(t.gm, 'initiative:start', { tokenIds: [gob.id, ghost.id] });
  await ok(t.gm, 'initiative:next');
  await ok(t.gm, 'tokenstatus:set', { id: gob.id, max: 5, hp: 5 });
  await ok(t.gm, 'tokenstatus:condition', { id: gob.id, condition: 'prone', on: true });
  await ok(t.gm, 'initiative:next');
  const id = srv.services.combatlog.liveId(t.code);
  const live = (await ok(sp, 'combatlog:get', { id })).encounter;
  assert.ok(live.events.some((e) => e.k === 'cond'));
  assert.equal(JSON.stringify(live).includes('Ghost'), false);
  await ok(t.gm, 'initiative:end');
  assert.equal((await request(sp, 'combatlog:get', { id })).ok, false, 'unshared after the fight');
  await ok(t.gm, 'combatlog:share', { id, shared: true });
  assert.equal((await ok(sp, 'combatlog:list')).encounters.length, 1);
  assert.equal((await request(sp, 'combatlog:share', { id, shared: false })).ok, false);
  assert.equal((await request(sp, 'combatlog:export', { id })).ok, false);
});

test('cap: at most COMBATLOG_MAX_ENCOUNTERS per room, oldest dropped; empty fights are not kept', async () => {
  const t = await table('Cap');
  const gob = await token(t.gm, 'Goblin');
  // Opened and closed with nothing happening: discarded.
  await ok(t.gm, 'initiative:start', { tokenIds: [gob.id] });
  await ok(t.gm, 'initiative:end');
  assert.equal(srv.services.combatlog.list(t.code).length, 0);
  const ids = [];
  for (let n = 0; n < 5; n++) {
    await ok(t.gm, 'initiative:start', { tokenIds: [gob.id] });
    ids.push(srv.services.combatlog.liveId(t.code));
    await ok(t.gm, 'initiative:next');
    await ok(t.gm, 'initiative:end');
    await sleep(600); // initiative:start allows 2/s
  }
  const kept = srv.services.combatlog.list(t.code).map((e) => e.id);
  assert.equal(srv.services.combatlog.MAX_ENCOUNTERS, 3);
  assert.deepEqual(new Set(kept), new Set(ids.slice(-3)));
});

test('backup: encounters round-trip into a new room with new ids; visibility follows the seats', async () => {
  const t = await table('Backup');
  const hero = await token(t.a, 'Hero');
  const ghost = await token(t.gm, 'Ghost', { hidden: true });
  await ok(t.gm, 'tokenstatus:set', { id: hero.id, max: 10, hp: 10, show: 'all' });
  await ok(t.gm, 'initiative:start', { tokenIds: [hero.id, ghost.id] });
  await ok(t.gm, 'initiative:next');
  await ok(t.gm, 'tokenstatus:adjust', { id: hero.id, delta: -3 });
  await ok(t.gm, 'initiative:next');
  await ok(t.gm, 'initiative:end');
  const id = srv.services.combatlog.list(t.code)[0].id;
  await ok(t.gm, 'combatlog:share', { id, shared: true });

  const exp = await fetch(`${srv.url}/api/rooms/${t.code}/backup`, { headers: { 'X-Player-Key': t.key } });
  assert.equal(exp.status, 200);
  const zip = Buffer.from(await exp.arrayBuffer());
  const form = new FormData();
  form.append('file', new Blob([zip], { type: 'application/zip' }), 'backup.zip');
  const imp = await fetch(`${srv.url}/api/rooms/${t.code}/backup/import`, { method: 'POST', headers: { 'X-Player-Key': t.key }, body: form });
  const res = await imp.json();
  assert.equal(imp.status, 201, JSON.stringify(res));
  assert.equal(res.report?.failed?.length ?? 0, 0, JSON.stringify(res.report));
  const code = res.room.code;
  const list = srv.services.combatlog.list(code);
  assert.equal(list.length, 1);
  assert.notEqual(list[0].id, id);
  const enc = srv.services.combatlog.get(code, list[0].id);
  assert.ok(enc.endedAt);
  assert.equal(enc.shared, true);
  const newTokens = srv.rooms.getState(code, 'tokens', {});
  const heroNew = Object.values(newTokens).find((x) => x.name === 'Hero');
  assert.ok(enc.tokens[heroNew.id], 'restored token ids are followed');
  assert.equal(enc.tokens[hero.id], undefined);
  const hp = enc.events.find((e) => e.k === 'hp');
  assert.equal(hp.dmg, 3);
  // Seats: the old player ids are gone, the restored seat ids replace them.
  const all = JSON.stringify(enc);
  assert.equal(all.includes(t.aMe.id), false);
  const annSeat = [...srv.rooms.getRoom(code).players.values()].find((p) => p.name === 'Ann');
  assert.ok(hp.seen.includes(annSeat.id));
  const v = srv.services.combatlog.viewFor(code, list[0].id, annSeat);
  assert.equal(JSON.stringify(v).includes('Ghost'), false, 'restored replay is still filtered');
});

test('leak: a combatant the GM hides after adding it never reaches players through the log or the summary card', async () => {
  const t = await table('Hide');
  const hero = await token(t.a, 'Hero');
  await ok(t.gm, 'tokenstatus:set', { id: hero.id, max: 10, hp: 10, show: 'all' });
  const boss = await token(t.gm, 'Secret Lich', { ownerId: null }); // visible token, hidden initiative entry
  await ok(t.gm, 'initiative:start', { tokenIds: [hero.id] });
  await ok(t.gm, 'initiative:add', { tokenIds: [boss.id] });
  const entry = srv.services.initiative.state(t.code).entries.find((e) => e.tokenId === boss.id);
  await ok(t.gm, 'initiative:set', { id: entry.id, hidden: true });
  const seen = recorder(t.a);
  for (let n = 0; n < 3; n++) await ok(t.gm, 'initiative:next');
  await ok(t.gm, 'tokenstatus:adjust', { id: hero.id, delta: -2 });
  const id = srv.services.combatlog.liveId(t.code);
  await ok(t.gm, 'initiative:end');
  await sleep(50);
  await ok(t.gm, 'combatlog:share', { id, shared: true });
  const view = (await ok(t.a, 'combatlog:get', { id })).encounter;
  assert.equal(view.events.some((e) => e.k === 'join' && e.tok === boss.id), false);
  assert.equal(view.events.some((e) => e.k === 'turn' && e.tok === boss.id), false);
  assert.equal(view.summary.creatures.some((c) => c.id === boss.id), false);
  const card = seen.find((e) => e.event === 'chat:message' && e.data.card?.type === 'combatlog');
  assert.ok(card, 'players get their summary');
  assert.equal(card.json.includes('Secret Lich') || card.json.includes(boss.id), false, 'summary card does not name the hidden combatant');
  assert.equal(seen.some((e) => e.event.startsWith('chat') && e.json.includes('Secret Lich')), false);
  // The GM's card does list it.
  const gmCard = srv.services.chat.history(t.code, 5, t.gmMe).find((m) => m.card?.type === 'combatlog');
  assert.ok(gmCard.card.summary.creatures.some((c) => c.id === boss.id));
});
