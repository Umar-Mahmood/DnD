// F-051 prefabs & content packs: capture a selection into a prefab, stamp it
// with rotation / grid snapping / grid scaling and fresh ids, export and import
// .rhpack packs (round trip, conflicts: rename / skip / replace), hostile packs
// (not a zip, bad manifest, tampered files, fake images, oversized data,
// absurd coordinates) and authorisation (GM only, owner-only library).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import { encodePng } from '../server/modules/maplibrary/starters.js';
import { writeZip, readZip } from '../server/modules/backup/zip.js';
import { rotate, transformPrefab, placement, snapToGrid, uniqueName } from '../public/js/modules/packs-logic.js';

const quiet = { log() {}, info() {}, warn() {}, error() {}, debug() {} };
let srv;
let dataDir;
const sockets = [];
const ENV = { ACCOUNTS_SCRYPT_N: '4096', MAPLIBRARY_STARTER_SCALE: '0.12', HOUSEKEEPING_EVERY_HOURS: '0' };

before(async () => {
  Object.assign(process.env, ENV);
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-packs-'));
  srv = await startServer({ port: 0, host: '127.0.0.1', dataDir, log: quiet });
});

after(async () => {
  for (const s of sockets) s.disconnect();
  await srv?.close();
  for (const k of Object.keys(ENV)) delete process.env[k];
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function noisePng(seed, size = 24) {
  const buf = Buffer.alloc(size * size * 3);
  for (let i = 0; i < buf.length; i += 64) crypto.createHash('sha512').update(`${seed}:${i}`).digest().copy(buf, i);
  return encodePng({ w: size, h: size, rgb: buf });
}

/** fetch with a cookie jar, CSRF token and optional device token. */
function browser({ device = crypto.randomBytes(24).toString('base64url') } = {}) {
  const jar = new Map();
  const b = {
    csrf: null,
    device,
    async req(method, url, { json, form, headers = {}, csrf = true } = {}) {
      const h = { ...headers };
      if (json !== undefined) h['Content-Type'] = 'application/json';
      if (jar.size) h.Cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
      if (csrf && b.csrf && method !== 'GET') h['X-CSRF-Token'] = b.csrf;
      if (b.device) h['X-Library-Device'] = b.device;
      const res = await fetch(`${srv.url}${url}`, { method, headers: h, body: form ?? (json === undefined ? undefined : JSON.stringify(json)) });
      for (const c of res.headers.getSetCookie()) {
        const [pair] = c.split(';');
        const i = pair.indexOf('=');
        jar.set(pair.slice(0, i), pair.slice(i + 1));
      }
      const type = res.headers.get('content-type') ?? '';
      const body = type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
      if (body?.csrf !== undefined) b.csrf = body.csrf;
      return { status: res.status, body, headers: res.headers };
    },
  };
  return b;
}

function client() {
  const socket = connect(srv.url, { transports: ['websocket'], forceNew: true, reconnection: false });
  sockets.push(socket);
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', reject);
  });
}
const request = async (socket, event, data = {}) => {
  const ack = await socket.timeout(4000).emitWithAck(event, data);
  assert.equal(ack.ok, true, `${event}: ${ack.error}`);
  return ack;
};

async function createRoom(name = 'Packs table') {
  const res = await fetch(`${srv.url}/api/rooms`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ roomName: name, playerName: 'GM' }) });
  const { room, key } = await res.json();
  const socket = await client();
  const ack = await request(socket, 'room:join', { code: room.code, key, name: 'GM' });
  await request(socket, 'room:sync');
  return { code: room.code, key, socket, gmId: ack.me.id, h: { 'X-Player-Key': key } };
}

async function uploadScene(room, name, seed) {
  const form = new FormData();
  form.append('name', name);
  form.append('activate', 'true');
  form.append('file', new Blob([noisePng(seed, 40)], { type: 'image/png' }), 'map.png');
  const res = await fetch(`${srv.url}/api/rooms/${room.code}/maps`, { method: 'POST', headers: room.h, body: form });
  const body = await res.json();
  assert.equal(res.status, 201, body.error);
  await request(room.socket, 'fog:enable', { mapId: body.map.id, enabled: false });
  return body.map;
}

const tokensOf = (code) => Object.values(srv.rooms.getState(code, 'tokens', null) ?? {});
const near = (a, b) => Math.abs(a - b) < 0.11;

/** A packed scene: everything a prefab can hold, around (350, 350) on a 70 px grid. */
async function buildScene(room) {
  const map = await uploadScene(room, 'Camp', `camp-${room.code}`);
  const s = room.socket;
  const pform = new FormData();
  pform.append('file', new Blob([noisePng(`portrait-${room.code}`, 8)], { type: 'image/png' }), 'p.png');
  const portrait = await (await fetch(`${srv.url}/api/rooms/${room.code}/token-images`, { method: 'POST', headers: room.h, body: pform })).json();
  const chief = (await request(s, 'token:add', { name: 'Chief', image: portrait.url, x: 385, y: 315, size: 1, layer: 'gm' })).token;
  await request(s, 'tokenstatus:set', { id: chief.id, max: 30, hp: 21, show: 'all', conditions: ['poisoned'], exhaustion: 2 });
  await request(s, 'lighting:token', { id: chief.id, darkvision: 60 });
  const sheet = (await request(s, 'sheets:create', { name: 'Chief sheet', data: { name: 'Chief', hp: 21, hpMax: 30 } })).sheet;
  await request(s, 'sheetlink:link', { tokenId: chief.id, sheetId: sheet.id });
  const spawned = (await request(s, 'compendium:spawn', { id: 'goblin', x: 315, y: 385, sheet: true })).tokens[0];
  await request(s, 'token:add', { name: 'Far away', x: 2000, y: 2000 }); // outside the selection
  await request(s, 'lighting:walls:add', { mapId: map.id, walls: [{ x1: 280, y1: 280, x2: 420, y2: 280 }, { x1: 420, y1: 280, x2: 420, y2: 420, t: 'door', s: 'locked' }] });
  await request(s, 'draw:add', { drawings: [{ kind: 'rect', pts: [300, 300, 340, 330], color: '#ff0000', fill: true }, { kind: 'text', pts: [290, 400], text: 'Fire pit', size: 20 }] });
  await request(s, 'measure:template:add', { shape: 'cone', x: 350, y: 350, angle: 30, size: 15, label: 'Breath' });
  const entry = (await request(s, 'journal:create', { title: 'Camp notes', body: 'Two **guards**.', vis: 'private', tags: ['camp'] })).entry;
  await request(s, 'journal:pin:add', { entryId: entry.id, x: 360, y: 340 });
  return { map, chief, sheet, spawned, entry };
}

const RECT = { x: 270, y: 270, w: 160, h: 160 }; // centre (350, 350) -> anchor (350, 350) on a 70 px grid

test('pure placement maths: rotation, snapping, scaling', () => {
  assert.deepEqual(rotate(10, 0, 1), [-0, 10]);
  assert.deepEqual(rotate(10, 5, 2), [-10, -5]);
  assert.deepEqual(rotate(10, 5, -1), [5, -10]);
  assert.deepEqual(snapToGrid(101, 30, { size: 70, offsetX: 5, offsetY: 0 }), [75, 0]);
  const prefab = { cell: 70, tokens: [{ x: 35, y: -35, size: 1 }], walls: [{ x1: 0, y1: 0, x2: 70, y2: 0 }], drawings: [{ kind: 'text', pts: [10, 10], width: 2, size: 20 }], templates: [{ x: 0, y: 0, angle: 300 }], pins: [] };
  const place = placement(prefab, { x: 1003, y: 498, rot: 1, grid: { size: 100, offsetX: 0, offsetY: 0 } });
  assert.deepEqual([place.x, place.y, place.rot, place.scale], [1000, 500, 1, 100 / 70]);
  const t = transformPrefab(prefab, place);
  assert.ok(near(t.tokens[0].x, 1050) && near(t.tokens[0].y, 550), 'a cell-centred token stays cell-centred');
  assert.ok(near(t.walls[0].x2, 1000) && near(t.walls[0].y2, 600));
  assert.equal(t.templates[0].angle, 30);
  assert.equal(t.drawings[0].size, 29);
  assert.equal(uniqueName('Camp', new Set(['camp', 'camp (2)'])), 'Camp (3)');
});

test('capture a selection, then stamp it rotated with fresh ids and remapped links', async () => {
  const b = browser();
  const room = await createRoom();
  const src = await buildScene(room);

  const pre = await b.req('POST', `/api/rooms/${room.code}/packs/prefabs/preview`, { json: { rect: RECT }, headers: room.h });
  assert.equal(pre.status, 200, pre.body?.error);
  assert.deepEqual(pre.body.counts, { tokens: 2, walls: 2, drawings: 2, templates: 1, pins: 1, sheets: 2 });
  assert.deepEqual(pre.body.anchor, { x: 350, y: 350 });

  const saved = await b.req('POST', `/api/rooms/${room.code}/packs/prefabs`, { json: { rect: RECT, name: 'Goblin camp', tags: 'Goblins, camp' }, headers: room.h });
  assert.equal(saved.status, 201, saved.body?.error);
  const item = saved.body.item;
  assert.deepEqual(item.tags, ['goblins', 'camp']);
  assert.equal(item.counts.tokens, 2);
  assert.ok(saved.body.usage.bytes > 0, 'the portrait is stored in the library');

  // Stamp on a second scene with a 100 px grid, a quarter turn clockwise, at a point off the grid.
  const scene2 = await uploadScene(room, 'Road', `road-${room.code}`);
  await request(room.socket, 'map:grid', { size: 100 });
  const before = new Set(tokensOf(room.code).map((t) => t.id));
  const st = await b.req('POST', `/api/rooms/${room.code}/packs/prefabs/${item.id}/stamp`, { json: { x: 1012, y: 1490, rot: 1 }, headers: room.h });
  assert.equal(st.status, 201, st.body?.error);
  assert.deepEqual(st.body.warnings, []);
  assert.deepEqual([st.body.place.x, st.body.place.y, st.body.place.rot], [1000, 1500, 1]);
  const { created } = st.body;
  assert.equal(created.tokens.length, 2);
  assert.ok(created.tokens.every((id) => !before.has(id) && id !== src.chief.id), 'fresh token ids');
  const k = 100 / 70;
  // Chief was at (+35, -35) from the anchor -> rotated (35, 35) -> scaled -> (1050, 1550).
  const chief = srv.services.tokens.get(room.code, created.tokens.find((id) => srv.services.tokens.get(room.code, id).name === 'Chief'));
  assert.equal(chief.mapId, scene2.id);
  assert.ok(near(chief.x, 1000 + 35 * k) && near(chief.y, 1500 + 35 * k), `chief at ${chief.x},${chief.y}`);
  assert.equal(chief.layer, 'gm');
  assert.ok(chief.image && chief.image !== src.chief.image, 'portrait published under a new name');
  const status = srv.services.tokenstatus.get(room.code, chief.id);
  assert.equal(status.show, 'all');
  assert.equal(status.exhaustion, 2);
  assert.ok(status.conditions.includes('poisoned'));
  assert.equal(srv.rooms.getState(room.code, 'lighting', null).tokens[chief.id].darkvision, 60);

  // NPC sheets: copies, linked to the new tokens; the old ones untouched.
  const newSheet = srv.services.sheetlink.sheetOf(room.code, chief.id);
  assert.ok(newSheet && newSheet !== src.sheet.id);
  assert.equal(srv.services.sheets.get(room.code, newSheet).data.name, 'Chief');
  assert.equal(srv.services.sheetlink.sheetOf(room.code, src.chief.id), src.sheet.id);
  const goblin = created.tokens.find((id) => id !== chief.id);
  const gSheet = srv.services.sheetlink.sheetOf(room.code, goblin);
  assert.ok(gSheet && gSheet !== srv.services.sheetlink.sheetOf(room.code, src.spawned.id));
  assert.equal(srv.rooms.getState(room.code, 'sheetlink', null).auto[gSheet], true, 'auto NPC sheet stays auto (GC with its token)');

  // Walls rotated: (280,280)-(420,280) -> rel (-70,-70)-(70,-70) -> rotated (70,-70)-(70,70).
  const walls = srv.services.lighting.walls(room.code, scene2.id);
  assert.equal(walls.length, 2);
  assert.ok(near(walls[0].x1, 1000 + 70 * k) && near(walls[0].y1, 1500 - 70 * k) && near(walls[0].x2, 1000 + 70 * k) && near(walls[0].y2, 1500 + 70 * k));
  assert.equal(walls[1].t, 'door');
  assert.equal(walls[1].s, 'locked');
  assert.ok(created.walls.every((id) => !srv.services.lighting.walls(room.code, src.map.id).some((w) => w.id === id)));
  // Template turned with the prefab.
  const tpl = srv.services.measure.templates(room.code, scene2.id);
  assert.equal(tpl.length, 1);
  assert.equal(tpl[0].angle, 120);
  // Drawings on the new scene.
  assert.equal(srv.services.draw.list(room.code, scene2.id).length, 2);
  // Pin + a NEW journal entry (GM secret), pin points at it.
  assert.equal(created.entries.length, 1);
  assert.notEqual(created.entries[0], src.entry.id);
  const e = srv.services.journal.get(room.code, created.entries[0]);
  assert.equal(e.title, 'Camp notes');
  assert.equal(e.vis, 'private');
  const pin = srv.rooms.getState(room.code, 'journal', null).pins.find((p) => p.id === created.pins[0]);
  assert.equal(pin.entryId, created.entries[0]);
  assert.equal(pin.mapId, scene2.id);

  // The original scene is untouched.
  assert.equal(srv.services.lighting.walls(room.code, src.map.id).length, 2);
  assert.equal(srv.services.measure.templates(room.code, src.map.id)[0].angle, 30);

  const list = await b.req('GET', '/api/packs/prefabs');
  assert.equal(list.body.items[0].uses, 1);
  assert.equal(list.body.owner.kind, 'device');
});

test('authorisation: GM only, owner-only library, CSRF for accounts', async () => {
  const b = browser();
  const room = await createRoom();
  await buildScene(room);
  const saved = await b.req('POST', `/api/rooms/${room.code}/packs/prefabs`, { json: { rect: RECT, name: 'Mine' }, headers: room.h });
  assert.equal(saved.status, 201, saved.body?.error);
  const id = saved.body.item.id;

  // A player of the room: refused everywhere.
  const ps = await client();
  const pj = await request(ps, 'room:join', { code: room.code, name: 'Pat' });
  const ph = { 'X-Player-Key': pj.key };
  for (const [method, url, json] of [
    ['POST', `/api/rooms/${room.code}/packs/prefabs/preview`, { rect: RECT }],
    ['POST', `/api/rooms/${room.code}/packs/prefabs`, { rect: RECT, name: 'x' }],
    ['POST', `/api/rooms/${room.code}/packs/prefabs/${id}/stamp`, { x: 0, y: 0 }],
    ['GET', `/api/rooms/${room.code}/packs/sources`],
    ['POST', `/api/rooms/${room.code}/packs/export`, { meta: { title: 'x' }, select: {} }],
  ]) {
    const r = await b.req(method, url, { json, headers: ph });
    assert.equal(r.status, 403, `${method} ${url}`);
  }
  // Another device: cannot see, stamp, rename or delete it (uniform 404).
  const other = browser();
  assert.deepEqual((await other.req('GET', '/api/packs/prefabs')).body.items, []);
  assert.equal((await other.req('POST', `/api/rooms/${room.code}/packs/prefabs/${id}/stamp`, { json: { x: 0, y: 0 }, headers: room.h })).status, 404);
  assert.equal((await other.req('PATCH', `/api/packs/prefabs/${id}`, { json: { name: 'Stolen' } })).status, 404);
  assert.equal((await other.req('DELETE', `/api/packs/prefabs/${id}`)).status, 404);
  // No owner at all: cannot save.
  const anon = browser({ device: null });
  assert.equal((await anon.req('POST', `/api/rooms/${room.code}/packs/prefabs`, { json: { rect: RECT, name: 'x' }, headers: room.h })).status, 401);
  // Account: CSRF required for writes; device prefabs move to the account.
  await b.req('POST', '/api/accounts/signup', { json: { username: `packer_${process.pid % 1000}`, password: 'correct horse battery' } });
  await b.req('GET', '/api/accounts/me');
  assert.equal((await b.req('POST', `/api/rooms/${room.code}/packs/prefabs`, { json: { rect: RECT, name: 'x' }, headers: room.h, csrf: false })).status, 403);
  const claim = await b.req('POST', '/api/packs/claim-device', { json: {} });
  assert.equal(claim.body.moved, 1);
  const ren = await b.req('PATCH', `/api/packs/prefabs/${id}`, { json: { name: 'Renamed', folder: 'Camps' } });
  assert.equal(ren.body.item.name, 'Renamed');
  assert.equal((await b.req('DELETE', `/api/packs/prefabs/${id}`)).status, 200);
});

async function exportPack(b, room, body) {
  const res = await b.req('POST', `/api/rooms/${room.code}/packs/export`, { json: body, headers: room.h });
  assert.equal(res.status, 200, res.body?.error);
  assert.match(res.headers.get('content-disposition'), /\.rhpack"/);
  return res.body;
}
async function packPost(b, room, kind, buf, fields = {}) {
  const form = new FormData();
  if (buf) form.append('file', new Blob([buf]), 'x.rhpack');
  for (const [k, v] of Object.entries(fields)) form.append(k, typeof v === 'string' ? v : JSON.stringify(v));
  return b.req('POST', `/api/rooms/${room.code}/packs/${kind}`, { form, headers: room.h });
}

test('pack round trip: export room + library content, import into another room with conflicts', async () => {
  const b = browser();
  const room = await createRoom();
  await buildScene(room);
  const s = room.socket;
  const prefab = (await b.req('POST', `/api/rooms/${room.code}/packs/prefabs`, { json: { rect: RECT, name: 'Goblin camp' }, headers: room.h })).body.item;
  const hb = (await request(s, 'compendium:homebrew:save', { monster: { name: 'Mire Toad', type: 'beast', cr: '1/4', hp: 9, actions: [{ name: 'Bite', text: 'Melee Weapon Attack: +3 to hit, reach 5 ft., one target. Hit: 4 (1d6 + 1) piercing damage.' }] } })).monster;
  const enc = (await request(s, 'encounter:save', { encounter: { name: 'Toads and goblins', groups: [{ monsterId: hb.id, count: 3 }, { monsterId: 'goblin', count: 2 }] } })).encounter;
  const entry = (await request(s, 'journal:create', { title: 'Swamp lore', body: 'Hags *live* here', vis: 'private' })).entry;
  const hand = (await request(s, 'handouts:create', { title: 'Old map', body: 'X marks the spot', style: 'letter' })).handout;
  const hform = new FormData();
  const handPng = noisePng('handout', 16);
  hform.append('file', new Blob([handPng], { type: 'image/png' }), 'h.png');
  assert.equal((await fetch(`${srv.url}/api/rooms/${room.code}/handouts/${hand.id}/image`, { method: 'POST', headers: room.h, body: hform })).status, 201);
  const fav = (await request(s, 'gen:fav:add', { recipe: { type: 'npc', seed: 'abc123' }, name: 'Swamp guide' })).favorite;

  const sources = await b.req('GET', `/api/rooms/${room.code}/packs/sources`, { headers: room.h });
  assert.equal(sources.status, 200);
  assert.ok(sources.body.kinds.maps.some((m) => m.id === 's_road'), 'starter maps can be packed');
  assert.ok(sources.body.kinds.journal.some((e) => e.id === entry.id));

  const pack = await exportPack(b, room, {
    meta: { title: 'Swamp Pack', version: '2.1.0', author: 'Tester', license: 'CC-BY-4.0', attribution: 'By Tester' },
    // The homebrew monster is not selected: the encounter brings it along.
    select: { encounters: [enc.id], journal: [entry.id], handouts: [hand.id], generators: [fav.id], prefabs: [prefab.id], maps: ['s_road'] },
  });
  const zip = readZip(pack);
  const manifest = JSON.parse(zip.read('manifest.json'));
  assert.equal(manifest.format, 'rollhaven-pack');
  assert.equal(manifest.license, 'CC-BY-4.0');
  assert.equal(manifest.srd, true, 'SRD goblins in the encounter mark the pack as SRD');
  assert.match(manifest.srdAttribution, /System Reference Document 5\.1/);
  assert.deepEqual(manifest.contents, { monsters: 1, encounters: 1, journal: 1, handouts: 1, generators: 1, maps: 1, prefabs: 1 });
  assert.ok(!pack.includes(Buffer.from(room.key)), 'no secrets in the pack');

  // Inspect in a fresh room, with a fresh library.
  const b2 = browser();
  const room2 = await createRoom('Second table');
  const insp = await packPost(b2, room2, 'inspect', pack);
  assert.equal(insp.status, 200, insp.body?.error);
  assert.equal(insp.body.manifest.title, 'Swamp Pack');
  assert.equal(insp.body.manifest.attribution, 'By Tester');
  assert.match(insp.body.manifest.licenseLabel, /CC BY 4\.0/);
  assert.equal(insp.body.kinds.prefabs.dest, 'library');
  assert.equal(insp.body.kinds.monsters.items[0].conflict, false);

  const imp = await packPost(b2, room2, 'import', pack, { plan: {} });
  assert.equal(imp.status, 200, imp.body?.error);
  for (const kind of ['monsters', 'encounters', 'journal', 'handouts', 'generators', 'maps', 'prefabs']) assert.equal(imp.body.report[kind].added, 1, kind);
  const hb2 = srv.services.compendium.homebrew(room2.code)[0];
  assert.equal(hb2.name, 'Mire Toad');
  assert.notEqual(hb2.id, hb.id);
  const encs = srv.db.prepare('SELECT data FROM encounters WHERE room_code = ?').all(room2.code).map((r) => JSON.parse(r.data));
  assert.deepEqual(encs[0].groups.map((g) => g.monsterId).sort(), [hb2.id, 'goblin'].sort(), 'pack monster reference remapped');
  const h2 = srv.services.handouts.list(room2.code, { role: 'gm' })[0];
  assert.equal(h2.title, 'Old map');
  const hs = srv.services.handouts.get(room2.code, h2.id);
  assert.ok(fs.readFileSync(srv.services.handouts.imagePath(hs.image.file)).equals(handPng));
  assert.equal(srv.rooms.getState(room2.code, 'generators', null).favorites[0].recipe.seed, 'abc123');
  const lib2 = await b2.req('GET', '/api/packs/prefabs');
  assert.equal(lib2.body.items[0].name, 'Goblin camp');
  assert.equal(lib2.body.items[0].source.title, 'Swamp Pack');
  assert.equal(lib2.body.items[0].counts.tokens, 2);
  const maps2 = await b2.req('GET', '/api/maplibrary');
  assert.equal(maps2.body.items.length, 1);

  // The imported prefab stamps (portrait from the pack).
  await uploadScene(room2, 'Here', 'here');
  const st = await b2.req('POST', `/api/rooms/${room2.code}/packs/prefabs/${lib2.body.items[0].id}/stamp`, { json: { x: 700, y: 700, rot: 2 }, headers: room2.h });
  assert.equal(st.status, 201, st.body?.error);
  assert.ok(tokensOf(room2.code).some((t) => t.name === 'Chief' && t.image));

  // Again: conflicts. Default rename; per-item skip and replace.
  const again = await packPost(b2, room2, 'inspect', pack);
  assert.ok(Object.values(again.body.kinds).every((k) => k.items.every((i) => i.conflict)));
  const imp2 = await packPost(b2, room2, 'import', pack, {
    plan: { resolve: { monsters: { [hb.id]: 'skip' }, journal: { [entry.id]: 'replace' }, prefabs: { [prefab.id]: 'replace' } }, defaultResolve: 'rename' },
  });
  assert.equal(imp2.status, 200, imp2.body?.error);
  assert.equal(imp2.body.report.monsters.skipped, 1);
  assert.equal(imp2.body.report.encounters.renamed, 1);
  assert.equal(imp2.body.report.journal.replaced, 1);
  assert.equal(imp2.body.report.prefabs.replaced, 1);
  assert.equal(srv.services.compendium.homebrew(room2.code).length, 1, 'skipped monster not duplicated');
  const encs2 = srv.db.prepare('SELECT data FROM encounters WHERE room_code = ?').all(room2.code).map((r) => JSON.parse(r.data));
  assert.deepEqual(encs2.map((e) => e.name).sort(), ['Toads and goblins', 'Toads and goblins (2)']);
  assert.ok(encs2.every((e) => e.groups.some((g) => g.monsterId === hb2.id)), 'skipped monster: the encounter uses the one already there');
  assert.equal(srv.services.journal.list(room2.code, { role: 'gm', id: room2.gmId }).filter((e) => e.title === 'Swamp lore').length, 1);
  assert.equal((await b2.req('GET', '/api/packs/prefabs')).body.items.length, 1);

  // Selection: only the journal entry.
  const imp3 = await packPost(b2, room2, 'import', pack, { plan: { select: { journal: [entry.id] } } });
  assert.equal(imp3.body.report.journal.renamed, 1);
  assert.equal(imp3.body.report.monsters.added + imp3.body.report.prefabs.added + imp3.body.report.prefabs.renamed, 0);
});

/** A minimal hand-made pack. */
function makePack({ manifest = {}, data = {}, files = [], extra = [] } = {}) {
  const m = { format: 'rollhaven-pack', formatVersion: 1, title: 'Evil', version: '1.0.0', license: 'CC0-1.0', ...manifest };
  return writeZip([
    { name: 'manifest.json', data: Buffer.from(JSON.stringify(m)) },
    ...Object.entries(data).map(([k, items]) => ({ name: `data/${k}.json`, data: Buffer.from(JSON.stringify({ items })) })),
    ...files,
    ...extra,
  ]);
}
const ref = (buf, ext = 'png') => `files/${crypto.createHash('sha256').update(buf).digest('hex').slice(0, 32)}.${ext}`;

test('hostile packs are refused or cleaned', async () => {
  const b = browser();
  const room = await createRoom();
  const inspect = (buf) => packPost(b, room, 'inspect', buf);

  assert.equal((await inspect(Buffer.from('not a zip at all, just text....'))).status, 400);
  assert.equal((await inspect(noisePng('png pretending'))).status, 400);
  assert.match((await inspect(writeZip([{ name: 'readme.txt', data: Buffer.from('hi') }]))).body.error, /no manifest/);
  assert.equal((await inspect(makePack({ manifest: { format: 'rollhaven-campaign' }, data: { journal: [{ name: 'x', body: 'y' }] } }))).status, 400);
  assert.match((await inspect(makePack({ manifest: { formatVersion: 99 }, data: { journal: [{ name: 'x' }] } }))).body.error, /newer version/);
  assert.match((await inspect(makePack({ manifest: { title: '' }, data: { journal: [{ name: 'x' }] } }))).body.error, /title/);
  assert.match((await inspect(makePack({ data: {} }))).body.error, /nothing/);
  // Zip-slip style names are refused by the container reader.
  const evil = writeZip([{ name: 'manifest.json', data: Buffer.from('{}') }]);
  const slip = Buffer.from(evil.toString('latin1').replaceAll('manifest.json', '../anifest.js'), 'latin1');
  assert.equal((await inspect(slip)).status, 400);
  // Zip bomb: an entry that inflates past its declared size stops at that size (zip.js) and is refused.
  const honest = makePack({ data: { journal: [{ name: 'x', body: 'a'.repeat(50000) }] } });
  const at = honest.indexOf(Buffer.from('data/journal.json')) - 30; // local header
  const cd = honest.lastIndexOf(Buffer.from('data/journal.json')) - 46; // central directory entry
  const bomb = Buffer.from(honest);
  bomb.writeUInt32LE(100, at + 22);
  bomb.writeUInt32LE(100, cd + 24);
  assert.match((await inspect(bomb)).body.error, /Corrupt|damaged|oversized/i);

  // Item-level hostility: bad records skipped with warnings, the rest kept.
  const fake = Buffer.from('<script>alert(1)</script> pretending to be a png');
  const good = noisePng('good', 8);
  const tampered = noisePng('tampered', 8);
  const p = makePack({
    manifest: { license: 'WTFPL', srd: false, srdAttribution: 'Lies', attribution: '<img src=x onerror=alert(1)>' },
    data: {
      monsters: [{ key: 'm', name: 'Huge', monster: { name: 'Huge', type: 'beast', cr: '1', hp: 5, traits: [{ name: 't', text: 'x'.repeat(70000) }] } }, { key: 'm2', name: 'No type', monster: { name: 'No type', cr: '1', hp: 3 } }],
      encounters: [{ key: 'e', name: 'Bad refs', groups: [{ monster: '../../etc', count: 5 }] }],
      generators: [{ key: 'g', name: 'Bad recipe', recipe: { type: 'rm -rf' } }],
      handouts: [{ key: 'h1', name: 'Fake image', body: 'hello', image: ref(fake) }, { key: 'h2', name: 'Tampered', image: ref(good) }],
      prefabs: [
        { key: 'p1', name: 'Far away', prefab: { cell: 70, tokens: [{ name: 'Moon', x: 1e9, y: 0 }], walls: [{ x1: NaN, y1: 0, x2: 1, y2: 1 }] } },
        { key: 'p2', name: 'Fine', prefab: { cell: 70, tokens: [{ name: 'Ok', x: 35, y: 35, image: 'files/../../../etc/passwd', layer: 'nope', status: { hp: -5, max: 1e9, conditions: ['dead', 'prone'] } }] } },
      ],
      journal: [{ key: 'j', name: 'Fine entry', body: 'x'.repeat(50000) }],
    },
    files: [{ name: ref(fake), data: fake }, { name: ref(good), data: tampered }],
  });
  const res = await inspect(p);
  assert.equal(res.status, 200, res.body?.error);
  assert.equal(res.body.manifest.license, 'personal', 'unknown licence downgraded');
  assert.equal(res.body.manifest.srd, false);
  assert.equal(res.body.manifest.srdAttribution, '');
  assert.equal(res.body.kinds.monsters, undefined, 'both bad monsters dropped');
  assert.equal(res.body.kinds.encounters, undefined);
  assert.equal(res.body.kinds.generators, undefined);
  assert.deepEqual(res.body.kinds.prefabs.items.map((i) => i.name), ['Fine']);
  assert.ok(res.body.warnings.length >= 5);

  const imp = await packPost(b, room, 'import', p, { plan: {} });
  assert.equal(imp.status, 200, imp.body?.error);
  assert.equal(imp.body.report.handouts.added, 2, 'text kept');
  for (const h of srv.services.handouts.list(room.code, { role: 'gm' })) assert.equal(srv.services.handouts.get(room.code, h.id).image, null, 'no fake or tampered image stored');
  assert.ok(imp.body.warnings.some((w) => /damaged or not an image/.test(w)));
  const lib = (await b.req('GET', '/api/packs/prefabs')).body.items;
  const fine = lib.find((i) => i.name === 'Fine');
  assert.equal(fine.sketch.tokens[0].layer, 'tokens');
  assert.equal(fine.bytes, 0, 'no image stored for a bogus ref');
  const j = srv.services.journal.list(room.code, { role: 'gm', id: room.gmId }).find((e) => e.title === 'Fine entry');
  assert.ok(srv.services.journal.get(room.code, j.id).body.length <= 20000);
  // Players cannot inspect or import.
  const ps = await client();
  const pj = await request(ps, 'room:join', { code: room.code, name: 'Pat' });
  const form = new FormData();
  form.append('file', new Blob([p]), 'x.rhpack');
  assert.equal((await fetch(`${srv.url}/api/rooms/${room.code}/packs/import`, { method: 'POST', headers: { 'X-Player-Key': pj.key }, body: form })).status, 403);
});

test('starter pack "Roadside Encounters" imports and stamps SRD monsters with sheets', async () => {
  const b = browser();
  const room = await createRoom();
  const list = await (await fetch(`${srv.url}/api/packs/starters`)).json();
  assert.equal(list.starters[0].title, 'Roadside Encounters');
  const dl = await fetch(`${srv.url}/api/packs/starters/roadside/download`);
  assert.equal(dl.status, 200);
  const insp = await packPost(b, room, 'inspect', null, { starter: 'roadside' });
  assert.equal(insp.status, 200, insp.body?.error);
  assert.equal(insp.body.manifest.srd, true);
  assert.match(insp.body.manifest.srdAttribution, /SRD 5\.1|System Reference Document/);
  assert.match(insp.body.manifest.attribution, /Rollhaven/);
  assert.equal(insp.body.kinds.prefabs.items.length, 4);
  assert.equal(insp.body.kinds.maps.items.length, 1);
  assert.deepEqual(insp.body.warnings, []);
  const imp = await packPost(b, room, 'import', null, { starter: 'roadside', plan: {} });
  assert.equal(imp.status, 200, imp.body?.error);
  assert.equal(imp.body.report.prefabs.added, 4);
  assert.equal(imp.body.report.encounters.added, 4);
  assert.equal(imp.body.report.maps.added, 1);
  const hound = srv.services.compendium.homebrew(room.code).find((m) => m.name === 'Bramble Hound');
  const encs = srv.db.prepare('SELECT data FROM encounters WHERE room_code = ?').all(room.code).map((r) => JSON.parse(r.data));
  assert.equal(encs.find((e) => e.name.startsWith('Bramble')).groups[0].monsterId, hound.id);

  await uploadScene(room, 'Road', 'starter-road');
  const camp = (await b.req('GET', '/api/packs/prefabs')).body.items.find((i) => i.name === 'Goblin ambush camp');
  const st = await b.req('POST', `/api/rooms/${room.code}/packs/prefabs/${camp.id}/stamp`, { json: { x: 700, y: 700, rot: 3 }, headers: room.h });
  assert.equal(st.status, 201, st.body?.error);
  assert.deepEqual(st.body.warnings, []);
  assert.equal(st.body.created.tokens.length, 5);
  assert.equal(st.body.created.sheets.length, 5);
  const goblin = srv.services.tokens.get(room.code, st.body.created.tokens[0]);
  assert.equal(goblin.layer, 'gm');
  assert.equal(srv.services.tokenstatus.get(room.code, goblin.id).max, 7);
  assert.ok(srv.services.sheetlink.sheetOf(room.code, goblin.id));
  assert.equal(st.body.created.walls.length, 1);
  assert.equal(st.body.created.pins.length, 1);
});
