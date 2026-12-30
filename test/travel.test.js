// F-073 Overland travel & hexcrawl: SRD pace maths, cell geometry and fog
// outlines, and the server flow (terrain painting, exploration, moves with
// forced march / encounter / navigation prompts, foraging, camp with supplies
// and journal log, calendar advance, pace votes), leak tests for players and
// spectators, validation and the backup round trip.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import {
  PACES, TERRAINS, TYPICAL_DCS, forcedMarchDC, stepMinutes, milesPerHour, outline, fogOpsFor, fogRebuild, cellLine, cellNeighbors,
  adjacent, cellsInRange, watchesCrossed, watchAt, playerView, cleanSettings, cleanKey, parseKey, dailyNeeds, waterOutcome, foodlessLimit,
  seasonKey, weatherFor, encounterChance, cellCenter, cellAt,
} from '../public/js/modules/travel-logic.js';
import { PRESETS as WEATHER_PRESETS } from '../public/js/modules/weather-logic.js';
import { ENVIRONMENTS } from '../server/modules/encounter/environments.js';

const quiet = { log() {}, info() {}, warn() {}, error() {} };
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
let srv;
let dataDir;
const clients = [];

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-travel-'));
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
  socket.seen = [];
  socket.onAny((event, data) => socket.seen.push({ event, data }));
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', reject);
  });
}
const request = (socket, event, data = {}) => socket.timeout(4000).emitWithAck(event, data);
async function ok(socket, event, data) {
  const res = await request(socket, event, data);
  assert.equal(res.ok, true, `${event}: ${res.error}`);
  return res;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lastOf = (socket, event) => [...socket.seen].reverse().find((e) => e.event === event)?.data;

async function uploadScene(code, key, name) {
  const form = new FormData();
  form.append('name', name);
  form.append('activate', 'true');
  form.append('file', new Blob([PNG], { type: 'image/png' }), 'map.png');
  const res = await fetch(`${srv.url}/api/rooms/${code}/maps`, { method: 'POST', headers: { 'X-Player-Key': key }, body: form });
  assert.equal(res.status, 201);
  return (await res.json()).map;
}

async function table(name = 'Wilds', { type = 'hex-pointy' } = {}) {
  const res = await fetch(`${srv.url}/api/rooms`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ roomName: name, playerName: 'DM' }) });
  const { room, key: gmKey } = await res.json();
  const gm = await client();
  await ok(gm, 'room:join', { code: room.code, name: 'DM', key: gmKey });
  await ok(gm, 'room:sync');
  const p1 = await client();
  const j1 = await ok(p1, 'room:join', { code: room.code, name: 'Alice' });
  await ok(p1, 'room:sync');
  const p2 = await client();
  const j2 = await ok(p2, 'room:join', { code: room.code, name: 'Bob' });
  await ok(p2, 'room:sync');
  const map = await uploadScene(room.code, gmKey, 'Overland');
  await ok(gm, 'map:grid', { mapId: map.id, type, size: 60, offsetX: 0, offsetY: 0 });
  await sleep(20);
  return { code: room.code, gm, gmKey, p1, p1Id: j1.me.id, p2, p2Id: j2.me.id, map };
}

// ------------------------------------------------------------------- pure rules
test('travel pace matches the SRD Travel Pace table (rulesref data audited against the PDF)', () => {
  const srd = JSON.parse(fs.readFileSync(new URL('../public/js/modules/rulesref-srd.json', import.meta.url)));
  const sections = srd.sections ?? srd;
  const tbl = sections.find((s) => s.id === 'travel-pace').blocks.find((b) => b.t === 'table');
  for (const row of tbl.rows) {
    const p = PACES[row[0].toLowerCase()];
    assert.equal(`${p.perMinuteFt} feet`, row[1]);
    assert.equal(`${p.mph} miles`, row[2]);
    assert.equal(`${p.perDay} miles`, row[3]);
    assert.equal(p.effect, row[4]);
  }
  assert.equal(PACES.fast.perception, -5);
  assert.equal(PACES.slow.stealth, true);
  // Forced march: DC 10 + 1 per hour past 8.
  assert.equal(forcedMarchDC(9), 11);
  assert.equal(forcedMarchDC(12), 14);
  assert.equal(forcedMarchDC(8), 10);
  // Difficult terrain halves the speed.
  assert.equal(milesPerHour('normal', true), 1.5);
  assert.equal(stepMinutes(6, 'normal'), 120);
  assert.equal(stepMinutes(6, 'normal', true), 240);
  assert.equal(stepMinutes(6, 'fast'), 90);
  // Food and water (SRD): 1 lb + 1 gal per character (2 gal when hot), half water = DC 15 save.
  assert.deepEqual(dailyNeeds(4, true), { food: 4, water: 8 });
  assert.equal(waterOutcome(4, 4), 'ok');
  assert.equal(waterOutcome(2, 4), 'save');
  assert.equal(waterOutcome(1, 4), 'fail');
  assert.equal(foodlessLimit(-4), 1);
  assert.equal(foodlessLimit(2), 5);
});

test('terrain defaults: DCs from the SRD typical DC table, real encounter environments and weather presets', () => {
  for (const [id, t] of Object.entries(TERRAINS)) {
    assert.ok(t.navDC === 0 || TYPICAL_DCS.includes(t.navDC), `${id} nav DC`);
    assert.ok(t.forageDC === 0 || TYPICAL_DCS.includes(t.forageDC), `${id} forage DC`);
    assert.ok(Object.hasOwn(ENVIRONMENTS, t.env), `${id} environment ${t.env}`);
    assert.match(t.color, /^#[0-9a-f]{6}$/);
    for (const season of ['spring', 'summer', 'autumn', 'winter']) {
      for (let i = 0; i < 6; i++) assert.ok(Object.hasOwn(WEATHER_PRESETS, weatherFor(id, season, () => i / 6)), `${id}/${season}`);
    }
  }
  assert.equal(seasonKey('Late Autumn'), 'autumn');
  assert.equal(seasonKey('Fall'), 'autumn');
  assert.equal(seasonKey('Deepwinter'), 'winter');
  assert.equal(seasonKey(null), 'summer');
  assert.equal(encounterChance('forest', false), 15);
  assert.equal(encounterChance('forest', true), 23);
  assert.equal(encounterChance('forest', false, { terrains: { forest: { chance: 40 } } }), 40);
});

test('cells: keys, neighbours, straight paths on hex and square grids', () => {
  const hex = { type: 'hex-pointy', size: 60, offsetX: 0, offsetY: 0 };
  const flat = { type: 'hex-flat', size: 60, offsetX: 10, offsetY: 5 };
  const sq = { type: 'square', size: 50, offsetX: 0, offsetY: 0 };
  assert.equal(cleanKey('-0,3'), '0,3');
  assert.equal(cleanKey('1,2,3'), null);
  assert.equal(cleanKey('99999,0'), null);
  assert.equal(parseKey('a,b'), null);
  for (const g of [hex, flat, sq]) {
    for (const c of [{ q: 0, r: 0 }, { q: 3, r: -2 }, { q: -5, r: 4 }]) {
      const p = cellCenter(g, c);
      assert.deepEqual(cellAt(g, p.x, p.y), c);
      for (const n of cellNeighbors(g, c)) assert.ok(adjacent(g, c, n));
    }
    const line = cellLine(g, { q: 0, r: 0 }, { q: 7, r: -3 });
    let prev = { q: 0, r: 0 };
    for (const c of line) {
      assert.ok(adjacent(g, prev, c), `${g.type} step ${JSON.stringify(prev)} -> ${JSON.stringify(c)}`);
      prev = c;
    }
    assert.deepEqual(prev, { q: 7, r: -3 });
  }
  assert.equal(cellNeighbors(hex, { q: 0, r: 0 }).length, 6);
  assert.equal(cellNeighbors(sq, { q: 0, r: 0 }).length, 8);
  assert.equal(cellsInRange(hex, { q: 0, r: 0 }, 1).length, 7);
  assert.equal(cellsInRange(sq, { q: 0, r: 0 }, 1).length, 9);
});

test('fog outlines: one polygon per blob, per-cell polygons when the set has holes, rebuild handles islands', () => {
  const g = { type: 'hex-pointy', size: 60, offsetX: 0, offsetY: 0 };
  const one = outline(g, ['0,0']);
  assert.equal(one.length, 1);
  assert.equal(one[0].pts.length, 6);
  assert.equal(one[0].hole, false);
  const blob = ['0,0', '1,0', '0,1'];
  const ops = fogOpsFor(g, blob);
  assert.equal(ops.length, 1, 'three touching hexes = one polygon');
  assert.equal(ops[0].t, 'poly');
  assert.equal(ops[0].m, 'r');
  // A ring around an unexplored hex: the polygon would reveal the middle, so one op per hex.
  const ring = cellsInRange(g, { q: 0, r: 0 }, 1).map((c) => `${c.q},${c.r}`).filter((k) => k !== '0,0');
  const loops = outline(g, ring);
  assert.equal(loops.filter((l) => l.hole).length, 1);
  assert.equal(fogOpsFor(g, ring).length, 6);
  // Rebuild: ring of radius 2 plus the centre: outer revealed, the hole hidden, the island re-revealed.
  const ring2 = cellsInRange(g, { q: 0, r: 0 }, 2).filter((c) => Math.max(Math.abs(c.q), Math.abs(c.r), Math.abs(c.q + c.r)) === 2).map((c) => `${c.q},${c.r}`);
  const rb = fogRebuild(g, [...ring2, '0,0']);
  assert.deepEqual(rb.filter((o) => o.m === 'h').length, 1, 'the hole is fogged again');
  assert.equal(rb.at(-1).m, 'r', 'then the island is revealed');
  // Square cells outline too.
  const sq = { type: 'square', size: 50 };
  assert.equal(fogOpsFor(sq, ['0,0', '1,0', '1,1']).length, 1);
});

test('watches: boundaries crossed by an advance', () => {
  assert.equal(watchAt(0), 0);
  assert.equal(watchAt(8 * 60), 2);
  assert.equal(watchAt(23 * 60), 5);
  assert.deepEqual(watchesCrossed(8 * 60, 13 * 60).map((w) => w.index), [3]);
  assert.deepEqual(watchesCrossed(7 * 60, 25 * 60).map((w) => w.index), [2, 3, 4, 5, 0]);
  assert.deepEqual(watchesCrossed(60, 60), []);
});

test('player view: only explored cells, never notes, hidden features or hidden POIs', () => {
  const scene = {
    milesPerHex: 6,
    cells: {
      '0,0': { t: 'forest', notes: 'GM NOTE', features: [{ id: 'f1', text: 'SECRET CAVE', hidden: true }, { id: 'f2', text: 'Old road', hidden: false }], pois: [{ id: 'p1', name: 'HIDDEN TOWER', icon: '♜', hidden: true, entryId: null, notes: '' }, { id: 'p2', name: 'Village', icon: '⌂', hidden: false, entryId: 'j1', notes: 'POI NOTE' }] },
      '5,5': { t: 'mountains', pois: [{ id: 'p3', name: 'FAR KEEP', hidden: false, icon: '★' }] },
    },
    parties: [
      { id: 'a', name: 'A', members: null, explored: ['0,0'], visited: ['0,0'], trail: ['0,0'], votes: { x: 'fast' }, lost: true, day: null, log: [] },
      { id: 'b', name: 'SPLIT', members: ['bob'], explored: ['5,5'], visited: [], trail: [], votes: {}, lost: false, day: null, log: [] },
    ],
  };
  const v = playerView(scene, { id: 'alice', role: 'player' }, { canViewEntry: (id) => id === 'j1' });
  const json = JSON.stringify(v);
  for (const secret of ['GM NOTE', 'SECRET CAVE', 'HIDDEN TOWER', 'POI NOTE', 'FAR KEEP', 'SPLIT', 'mountains', '"lost"']) assert.equal(json.includes(secret), false, secret);
  assert.deepEqual(Object.keys(v.cells), ['0,0']);
  assert.equal(v.cells['0,0'].pois[0].entryId, 'j1');
  assert.equal(v.cells['0,0'].features[0].text, 'Old road');
  assert.deepEqual(v.parties[0].votes, { fast: 1, normal: 0, slow: 0 });
  const bob = playerView(scene, { id: 'bob', role: 'player' });
  assert.equal(bob.parties.length, 2);
  assert.equal(bob.cells['0,0'].pois[0].entryId, null, 'journal link only when the journal allows it');
});

test('settings validation', () => {
  const fail = (m) => {
    throw new Error(m);
  };
  assert.throws(() => cleanSettings({ encounters: 'always' }, undefined, { fail }));
  assert.throws(() => cleanSettings({ forageYield: 'rm -rf' }, undefined, { fail }));
  const s = cleanSettings({ nightFactor: 99, revealRadius: 9, terrains: { forest: { navDC: 99, chance: -4, difficult: false }, nope: { navDC: 5 } } }, undefined, { fail });
  assert.equal(s.nightFactor, 4);
  assert.equal(s.revealRadius, 3);
  assert.deepEqual(s.terrains, { forest: { navDC: 30, chance: 0, difficult: false } });
  assert.deepEqual(cleanSettings({ terrains: { forest: null } }, s, { fail }).terrains, {});
});

// ------------------------------------------------------------------- server flow
test('hexcrawl: paint, explore, fog sync, and nothing secret reaches players or spectators', async () => {
  const t = await table('Leaks');
  const mapId = t.map.id;
  assert.equal((await request(t.p1, 'travel:scene', { mapId, enabled: true })).ok, false, 'players cannot set up travel');
  const on = await ok(t.gm, 'travel:scene', { mapId, enabled: true, milesPerHex: 6 });
  assert.equal(on.travel.parties.length, 1, 'a default party is created');
  const party = on.travel.parties[0];
  assert.equal(srv.services.fog.state(t.code, mapId).enabled, true, 'fog sync turns fog on');

  // GM prep: terrain everywhere, notes, features, POIs (one linked to a shared entry, one to a GM secret).
  const area = cellsInRange({ type: 'hex-pointy' }, { q: 0, r: 0 }, 6).map((c) => `${c.q},${c.r}`);
  await ok(t.gm, 'travel:paint', { mapId, cells: area, terrain: 'grassland' });
  await ok(t.gm, 'travel:paint', { mapId, cells: ['1,0', '2,0', '3,0'], terrain: 'forest' });
  await ok(t.gm, 'travel:cell', { mapId, key: '0,0', notes: 'GMNOTE-ZEBRA' });
  await ok(t.gm, 'travel:cell', { mapId, key: '5,0', notes: 'GMNOTE-FAR' });
  await ok(t.gm, 'travel:feature:save', { mapId, key: '0,0', text: 'SECRET-FEATURE-OWL', hidden: true });
  const shown = (await ok(t.gm, 'travel:feature:save', { mapId, key: '0,0', text: 'Ancient milestone', hidden: false })).feature;
  const pub = (await ok(t.gm, 'journal:create', { title: 'Millford', body: 'x', vis: 'all' })).entry;
  const secret = (await ok(t.gm, 'journal:create', { title: 'Lich lair', body: 'x', vis: 'private' })).entry;
  await ok(t.gm, 'travel:poi:save', { mapId, key: '0,0', name: 'Millford', icon: '⌂', entryId: pub.id, hidden: false, notes: 'POI-GMNOTE-HERON' });
  await ok(t.gm, 'travel:poi:save', { mapId, key: '0,0', name: 'Watchtower', icon: '♜', entryId: secret.id, hidden: false });
  await ok(t.gm, 'travel:poi:save', { mapId, key: '1,0', name: 'HIDDEN-POI-CRYPT', icon: '☠', hidden: true });
  await ok(t.gm, 'travel:poi:save', { mapId, key: '5,0', name: 'FAR-POI-SPIRE', icon: '★', hidden: false });
  assert.equal((await request(t.p1, 'travel:paint', { mapId, cells: ['0,0'], terrain: 'forest' })).ok, false);
  assert.equal((await request(t.gm, 'travel:paint', { mapId, cells: ['0,0'], terrain: 'lava' })).ok, false);
  assert.equal((await request(t.gm, 'travel:paint', { mapId, cells: ['x'], terrain: 'forest' })).ok, false);
  assert.equal((await request(t.gm, 'travel:poi:save', { mapId, key: '0,0', name: 'x', entryId: 'nope' })).ok, false);

  // Nothing yet: players see no cells at all.
  let v = (await ok(t.p1, 'travel:get')).travel;
  assert.equal(v.enabled, true);
  assert.deepEqual(v.cells, {});

  // Place the party: the cell and its neighbours are explored, the fog reveals exactly those.
  await ok(t.gm, 'travel:party:save', { mapId, id: party.id, at: '0,0' });
  await sleep(30);
  v = (await ok(t.p1, 'travel:get')).travel;
  assert.equal(Object.keys(v.cells).length, 7);
  assert.equal(v.cells['0,0'].t, 'grassland');
  assert.equal(v.cells['1,0'].t, 'forest');
  assert.equal(v.cells['0,0'].v, 1);
  assert.deepEqual(v.cells['0,0'].features, [{ id: shown.id, text: 'Ancient milestone' }]);
  const mill = v.cells['0,0'].pois.find((x) => x.name === 'Millford');
  assert.equal(mill.entryId, pub.id);
  assert.equal(v.cells['0,0'].pois.find((x) => x.name === 'Watchtower').entryId, null, 'GM-secret journal link withheld');
  assert.equal(v.cells['1,0'].pois, undefined, 'hidden POI withheld');
  const grid = srv.services.maps.gridOf(t.code, mapId);
  const at = (k) => cellCenter(grid, parseKey(k));
  const c00 = at('0,0');
  const c10 = at('1,0');
  const c30 = at('3,0');
  assert.equal(srv.services.fog.isRevealed(t.code, mapId, c00.x, c00.y), true);
  assert.equal(srv.services.fog.isRevealed(t.code, mapId, c10.x, c10.y), true);
  assert.equal(srv.services.fog.isRevealed(t.code, mapId, c30.x, c30.y), false, 'unexplored stays fogged');

  // GM reveals the hidden POI: it appears for players; the far one stays unknown.
  const gmScene = (await ok(t.gm, 'travel:get')).travel;
  const crypt = gmScene.cells['1,0'].pois[0];
  assert.equal(gmScene.cells['0,0'].notes, 'GMNOTE-ZEBRA', 'the GM sees everything');
  await ok(t.gm, 'travel:poi:save', { mapId, key: '1,0', id: crypt.id, hidden: false });
  v = (await ok(t.p1, 'travel:get')).travel;
  assert.equal(v.cells['1,0'].pois[0].name, 'HIDDEN-POI-CRYPT');

  // Spectator: read-only, sees the same as players.
  const inv = (await ok(t.gm, 'spectator:invite:create', { label: 'OBS' })).invite;
  const spec = await client();
  assert.equal((await request(spec, 'spectator:join', { token: inv.token })).ok, true);
  await ok(spec, 'room:sync');
  await sleep(30);
  const sv = (await ok(spec, 'travel:get')).travel;
  assert.equal(Object.keys(sv.cells).length, 7);
  assert.equal(sv.parties[0].member, false);
  assert.equal((await request(spec, 'travel:vote', { mapId, partyId: party.id, pace: 'fast' })).ok, false);
  assert.equal((await request(spec, 'travel:move', { mapId, partyId: party.id, to: '1,0' })).ok, false);

  // A split party (Bob only): Alice never sees it nor what it explores.
  const split = (await ok(t.gm, 'travel:party:save', { mapId, name: 'SPLIT-PARTY-OTTER', members: [t.p2Id], color: '#3366ff' })).party;
  await ok(t.gm, 'travel:party:save', { mapId, id: split.id, at: '5,0' });
  await sleep(40);
  const bobView = (await ok(t.p2, 'travel:get')).travel;
  assert.ok(bobView.cells['5,0'], 'Bob sees what his party explored');
  assert.equal(bobView.cells['5,0'].pois[0].name, 'FAR-POI-SPIRE');

  // Leak sweep over every event Alice and the spectator ever received.
  for (const sock of [t.p1, spec]) {
    const all = JSON.stringify(sock.seen);
    for (const word of ['GMNOTE-ZEBRA', 'GMNOTE-FAR', 'SECRET-FEATURE-OWL', 'POI-GMNOTE-HERON', 'FAR-POI-SPIRE', 'SPLIT-PARTY-OTTER', 'Lich lair', '"lost"', 'travel:cells', '"prompts"']) {
      assert.equal(all.includes(word), false, `${word} leaked`);
    }
  }
});

test('travel: moves spend time at the SRD pace, forced march and encounter prompts, navigation, camp, journal', async () => {
  const t = await table('Journey');
  const mapId = t.map.id;
  const party = (await ok(t.gm, 'travel:scene', { mapId, enabled: true, milesPerHex: 6, fogSync: false })).travel.parties[0];
  await ok(t.gm, 'travel:paint', { mapId, cells: ['0,0', '1,0', '2,0', '3,0', '4,0'], terrain: 'forest' });
  await ok(t.gm, 'travel:paint', { mapId, cells: ['5,0'], terrain: 'water' });
  await ok(t.gm, 'travel:settings', { weather: false });
  // A character for Alice: CON 12 (save +1), Survival proficient.
  const sheet = (await ok(t.p1, 'sheets:create', { name: 'Brin', data: { name: 'Brin', level: 1, abilities: { str: 10, dex: 10, con: 12, int: 10, wis: 14, cha: 10 }, skills: { survival: 1 } } })).sheet;
  await ok(t.gm, 'travel:party:save', { mapId, id: party.id, at: '0,0', supplies: { food: 10, water: 10 } });

  // Pace votes by party members; the GM decides.
  await ok(t.p1, 'travel:vote', { mapId, partyId: party.id, pace: 'slow' });
  assert.equal((await request(t.p1, 'travel:vote', { mapId, partyId: party.id, pace: 'sprint' })).ok, false);
  let pv = (await ok(t.p1, 'travel:get')).travel.parties[0];
  assert.deepEqual(pv.votes, { fast: 0, normal: 0, slow: 1 });
  assert.equal(pv.myVote, 'slow');
  await ok(t.gm, 'travel:party:save', { mapId, id: party.id, pace: 'slow' });

  // Start the day: navigation check in the forest (DC 15).
  await ok(t.gm, 'travel:day:start', { mapId, partyId: party.id });
  let gv = (await ok(t.gm, 'travel:get')).travel;
  const nav = gv.prompts.find((p) => p.kind === 'nav');
  assert.equal(nav.dc, 15);
  await ok(t.gm, 'travel:prompt', { id: nav.id, action: 'result', total: 7 });
  gv = (await ok(t.gm, 'travel:get')).travel;
  assert.equal(gv.parties[0].lost, true, 'a failed navigation check gets the party lost');

  // Slow pace in forest (difficult): 1 mph, 6 h per 6-mile hex. Two hexes = 12 h: forced march for hours 9-12.
  const before = srv.rooms.getState(t.code, 'travel').clock;
  const mv = await ok(t.gm, 'travel:move', { mapId, partyId: party.id, to: '2,0' });
  assert.equal(mv.steps, 2);
  assert.equal(mv.minutes, 720);
  assert.equal(mv.miles, 12);
  assert.equal(srv.rooms.getState(t.code, 'travel').clock - before, 720, 'internal clock while the calendar is off');
  gv = (await ok(t.gm, 'travel:get')).travel;
  const forced = gv.prompts.filter((p) => p.kind === 'forced');
  assert.deepEqual(forced.map((p) => p.dc), [11, 12, 13, 14]);
  const enc = gv.prompts.filter((p) => p.kind === 'encounter');
  assert.ok(enc.length >= 2, 'an encounter check per watch crossed');
  assert.ok(enc.every((p) => p.terrain === 'forest' && p.chance > 0));
  assert.equal(gv.parties[0].at, '2,0');
  assert.equal(gv.parties[0].day.minutes, 720);
  // Moves must be along neighbours and never into water.
  assert.equal((await request(t.gm, 'travel:move', { mapId, partyId: party.id, path: ['4,0'] })).ok, false);
  assert.equal((await request(t.gm, 'travel:move', { mapId, partyId: party.id, to: '5,0' })).ok, false, 'water is impassable');

  // Forced march save: rolled for Alice's sheet; a failure adds exhaustion.
  const fm = await ok(t.gm, 'travel:prompt', { id: forced.at(-1).id, action: 'roll' });
  assert.equal(fm.rolled.length, 1);
  assert.equal(fm.rolled[0].name, 'Brin');
  const ex = srv.services.sheets.get(t.code, sheet.id).data.exhaustion;
  assert.equal(ex, fm.rolled[0].success ? 0 : 1);
  for (const p of enc) await ok(t.gm, 'travel:prompt', { id: p.id, action: 'skip' });
  assert.equal((await request(t.gm, 'travel:prompt', { id: enc[0].id, action: 'skip' })).ok, false, 'handled once');

  // Foraging: Survival vs the forest DC (10); a fixed result for the test.
  const fg = await ok(t.gm, 'travel:forage', { mapId, partyId: party.id, total: 18 });
  assert.equal(fg.success, true);
  assert.ok(fg.found >= 1);
  await ok(t.gm, 'travel:note', { mapId, partyId: party.id, text: 'Met a PUBLIC-PEDLAR on the road' });
  await ok(t.gm, 'travel:note', { mapId, partyId: party.id, text: 'GM-ONLY-OMEN', pub: false });

  // Camp: supplies consumed (1 character), journal entry with public events only, long rest.
  const food0 = (await ok(t.gm, 'travel:get')).travel.parties[0].supplies.food;
  const camp = await ok(t.gm, 'travel:camp', { mapId, partyId: party.id });
  assert.ok(camp.day.entryId);
  gv = (await ok(t.gm, 'travel:get')).travel;
  assert.equal(gv.parties[0].supplies.food, food0 - 1);
  assert.equal(gv.parties[0].day, null);
  assert.equal(gv.parties[0].log.length, 1);
  const entry = srv.services.journal.get(t.code, camp.day.entryId);
  assert.equal(entry.vis, 'all');
  assert.match(entry.body, /PUBLIC-PEDLAR/);
  assert.match(entry.body, /Forest → Forest/);
  assert.doesNotMatch(entry.body, /GM-ONLY-OMEN|Navigation|lost|encounter/i);
  pv = (await ok(t.p1, 'travel:get')).travel.parties[0];
  assert.equal(pv.log[0].entryId, camp.day.entryId);
  assert.ok(pv.log[0].events.some((e) => /PUBLIC-PEDLAR/.test(e.text)));
  const all = JSON.stringify(t.p1.seen);
  for (const word of ['GM-ONLY-OMEN', 'Navigation (', 'the party is lost', 'Random encounter check']) assert.equal(all.includes(word), false, `${word} leaked`);
});

test('travel advances the in-world calendar; rations come out of the party stash; water shortage prompts', async () => {
  const t = await table('Calendar');
  const mapId = t.map.id;
  await ok(t.gm, 'calendar:setup', { preset: 'gregorian', year: 1490 });
  const now0 = srv.services.calendar.now(t.code);
  const party = (await ok(t.gm, 'travel:scene', { mapId, enabled: true, fogSync: false })).travel.parties[0];
  await ok(t.gm, 'travel:paint', { mapId, cells: ['0,0', '1,0', '2,0'], terrain: 'grassland' });
  await ok(t.gm, 'travel:settings', { supplies: 'partyinv', encounters: 'off', navigation: false, weather: true });
  await ok(t.gm, 'travel:party:save', { mapId, id: party.id, at: '0,0', headcount: 3, supplies: { water: 1 } });
  await ok(t.gm, 'partyinv:add', { item: { name: 'Rations (1 day)', qty: 5, srd: 'rations-1-day', weight: 2 } });
  await ok(t.gm, 'travel:move', { mapId, partyId: party.id, to: '2,0' });
  assert.equal(srv.services.calendar.now(t.code) - now0, 240, 'two 6-mile hexes at normal pace = 4 hours');
  const gv = (await ok(t.gm, 'travel:get')).travel;
  assert.equal(gv.prompts.length, 0, 'encounters and navigation off');
  assert.ok(gv.parties[0].day.weather, 'weather picked for the day');
  const w = gv.parties[0].day.weather;
  assert.ok(w === 'clear' || srv.services.weather.get(t.code, mapId)?.preset === w, 'and applied to the scene');
  await ok(t.gm, 'travel:camp', { mapId, partyId: party.id, hot: false });
  const rations = srv.services.partyinv.state(t.code).items.find((i) => i.srd === 'rations-1-day');
  assert.equal(rations.qty, 2, '3 characters ate 3 rations');
  assert.equal(srv.services.calendar.now(t.code) - now0, 240 + 480, 'camp = long rest through the calendar');
  const after = (await ok(t.gm, 'travel:get')).travel;
  assert.equal(after.prompts.length, 0, '1 of 3 gallons is less than half: automatic exhaustion, no save');
  assert.ok(after.parties[0].log[0].events.some((e) => /Not enough water/.test(e.text)));
});

test('backup round trip keeps terrain, POIs (journal links remapped), parties and logs', async () => {
  const t = await table('Archive');
  const mapId = t.map.id;
  const party = (await ok(t.gm, 'travel:scene', { mapId, enabled: true, milesPerHex: 12, fogSync: false })).travel.parties[0];
  await ok(t.gm, 'travel:paint', { mapId, cells: ['0,0', '1,0'], terrain: 'hills' });
  const entry = (await ok(t.gm, 'journal:create', { title: 'Dwarfhold', body: 'x', vis: 'all' })).entry;
  await ok(t.gm, 'travel:poi:save', { mapId, key: '1,0', name: 'Dwarfhold', icon: '⛏', entryId: entry.id, hidden: true, notes: 'gm' });
  await ok(t.gm, 'travel:feature:save', { mapId, key: '0,0', text: 'Buried chest', hidden: true });
  await ok(t.gm, 'travel:party:save', { mapId, id: party.id, at: '0,0', members: [t.p1Id], name: 'Wanderers' });
  await ok(t.gm, 'travel:move', { mapId, partyId: party.id, to: '1,0' });
  await ok(t.gm, 'travel:camp', { mapId, partyId: party.id, rest: false });
  const before = srv.rooms.getState(t.code, 'travel').scenes[mapId];

  const exp = await fetch(`${srv.url}/api/rooms/${t.code}/backup`, { headers: { 'X-Player-Key': t.gmKey } });
  assert.equal(exp.status, 200);
  const form = new FormData();
  form.append('file', new Blob([Buffer.from(await exp.arrayBuffer())], { type: 'application/zip' }), 'b.zip');
  const imp = await fetch(`${srv.url}/api/rooms/${t.code}/backup/import`, { method: 'POST', headers: { 'X-Player-Key': t.gmKey }, body: form });
  const body = await imp.json();
  assert.equal(imp.status, 201, JSON.stringify(body));
  assert.ok(body.report.modules.travel?.ok, JSON.stringify(body.report.modules.travel));
  const st = srv.rooms.getState(body.room.code, 'travel');
  const [newMap, sc] = Object.entries(st.scenes)[0];
  assert.notEqual(newMap, mapId);
  assert.equal(sc.milesPerHex, 12);
  assert.equal(sc.cells['0,0'].t, 'hills');
  assert.equal(sc.cells['0,0'].features[0].text, 'Buried chest');
  const poi = sc.cells['1,0'].pois[0];
  assert.equal(poi.hidden, true);
  assert.notEqual(poi.entryId, entry.id);
  assert.equal(srv.services.journal.get(body.room.code, poi.entryId).title, 'Dwarfhold');
  const p = sc.parties[0];
  assert.equal(p.name, 'Wanderers');
  assert.equal(p.at, '1,0');
  assert.deepEqual([...p.explored].sort(), [...before.parties[0].explored].sort());
  assert.equal(p.members.length, 1);
  assert.notEqual(p.members[0], t.p1Id, 'members mapped to restored seats');
  assert.equal(p.log.length, 1);
  assert.equal(p.log[0].miles, 12);
});

test('square grids work; gridless scenes are refused; deleting a scene drops its travel data', async () => {
  const t = await table('Squares', { type: 'square' });
  const mapId = t.map.id;
  const party = (await ok(t.gm, 'travel:scene', { mapId, enabled: true, fogSync: false })).travel.parties[0];
  await ok(t.gm, 'travel:party:save', { mapId, id: party.id, at: '0,0' });
  const v = (await ok(t.p1, 'travel:get')).travel;
  assert.equal(Object.keys(v.cells).length, 9, 'square: 8 neighbours explored');
  const mv = await ok(t.gm, 'travel:move', { mapId, partyId: party.id, to: '3,3' });
  assert.equal(mv.steps, 3, 'diagonal steps count as one');
  await ok(t.gm, 'map:grid', { mapId, type: 'none' });
  assert.equal((await request(t.gm, 'travel:scene', { mapId, enabled: true })).ok, false);
  await ok(t.gm, 'map:remove', { id: mapId });
  await sleep(20);
  assert.equal(srv.rooms.getState(t.code, 'travel').scenes[mapId], undefined);
});

test('random encounter "Roll now" generates monsters from the terrain environment (GM only)', async () => {
  const t = await table('Ambush');
  const mapId = t.map.id;
  const party = (await ok(t.gm, 'travel:scene', { mapId, enabled: true, fogSync: false })).travel.parties[0];
  await ok(t.gm, 'travel:paint', { mapId, cells: ['0,0', '1,0', '2,0', '3,0'], terrain: 'forest' });
  await ok(t.gm, 'travel:settings', { navigation: false, weather: false, terrains: { forest: { chance: 100 } } });
  await ok(t.gm, 'encounter:party', { members: [{ name: 'A', level: 3 }, { name: 'B', level: 3 }] });
  await ok(t.gm, 'travel:party:save', { mapId, id: party.id, at: '0,0' });
  await ok(t.gm, 'travel:move', { mapId, partyId: party.id, to: '3,0' });
  const pr = (await ok(t.gm, 'travel:get')).travel.prompts.find((p) => p.kind === 'encounter');
  assert.equal(pr.chance, 100);
  const res = await ok(t.gm, 'travel:prompt', { id: pr.id, action: 'roll' });
  assert.equal(res.hit, true);
  assert.ok(res.groups.length >= 1 && res.groups.every((g) => g.count >= 1 && g.name));
  const names = res.groups.map((g) => g.name);
  await sleep(30);
  const seen = JSON.stringify(t.p1.seen);
  for (const n of names) assert.equal(seen.includes(`× ${n}`), false, 'encounter results stay with the GM');
});
