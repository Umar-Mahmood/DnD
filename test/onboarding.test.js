import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import { renderDemoRaster, encodePng, WIDTH, HEIGHT } from '../server/modules/onboarding/mapgen.js';
import { DEMO_TTL_MS } from '../server/modules/onboarding/index.js';
import { encodeQR, qrPath } from '../public/js/modules/onboarding-qr.js';

const quiet = { log() {}, info() {}, warn() {}, error() {} };
let srv;
let dataDir;
const clients = [];

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-onboarding-test-'));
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
const request = (socket, event, data = {}) => socket.timeout(5000).emitWithAck(event, data);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Join + sync, collecting every event received during the sync. */
async function joinAndSync(code, name, key) {
  const socket = await client();
  const got = {};
  socket.onAny((event, data) => {
    (got[event] ??= []).push(data);
  });
  const join = await request(socket, 'room:join', { code, name, key });
  assert.equal(join.ok, true, join.error);
  const sync = await request(socket, 'room:sync');
  assert.equal(sync.ok, true);
  await sleep(150);
  return { socket, join, got };
}

const postDemo = (body = {}) =>
  fetch(`${srv.url}/api/onboarding/demo`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

let demo; // the HTTP-created demo, shared by the tests below

test('POST /api/onboarding/demo creates a fully seeded demo table', { timeout: 60000 }, async () => {
  const res = await postDemo({ playerName: 'Dana' });
  assert.equal(res.status, 201);
  demo = await res.json();
  assert.equal(demo.ok, true);
  assert.match(demo.room.code, /^[A-Z0-9]{6}$/);
  assert.equal(demo.me.role, 'gm');
  assert.equal(demo.me.name, 'Dana');
  assert.ok(demo.key.length >= 16);
  assert.ok(Math.abs(demo.demo.expiresAt - (Date.now() + DEMO_TTL_MS)) < 60000);

  const code = demo.room.code;
  const st = (ns) => srv.rooms.getState(code, ns, null);

  // Map: our own procedurally drawn PNG, uploaded like any other map, active, with a grid.
  const maps = st('maps');
  assert.equal(maps.maps.length, 1);
  const map = maps.maps[0];
  assert.equal(maps.activeId, map.id);
  assert.equal(map.grid.size, 70);
  const file = path.join(dataDir, 'uploads', path.basename(map.url));
  const png = fs.readFileSync(file);
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  assert.equal(png.readUInt32BE(16), WIDTH);
  assert.equal(png.readUInt32BE(20), HEIGHT);

  // Fog: on, partly revealed.
  const fog = st('fog').maps[map.id];
  assert.equal(fog.enabled, true);
  assert.ok(fog.ops.length >= 2);
  assert.ok(fog.ops.every((op) => op.m === 'r'));
  assert.equal(srv.services.fog.isRevealed(code, map.id, 315, 735), true, 'party start is revealed');
  assert.equal(srv.services.fog.isRevealed(code, map.id, 1015, 455), false, 'the shrine is still fogged');

  // Tokens: 3 party members + 2 SRD goblins, all on the demo scene.
  const tokens = Object.values(st('tokens'));
  assert.equal(tokens.length, 5);
  assert.ok(tokens.every((t) => t.mapId === map.id));
  assert.deepEqual(tokens.map((t) => t.name).sort(), ['Brenna', 'Goblin 1', 'Goblin 2', 'Ilex', 'Pip']);
  const brenna = tokens.find((t) => t.name === 'Brenna');

  // One sample sheet, linked to Brenna, HP mirrored onto the token.
  const sheets = srv.services.sheets.list(code);
  assert.equal(sheets.length, 1);
  assert.equal(sheets[0].data.name, 'Brenna Ashford');
  assert.equal(sheets[0].data.cls, 'Fighter');
  assert.equal(srv.services.sheetlink.sheetOf(code, brenna.id), sheets[0].id);
  assert.equal(srv.services.tokenstatus.get(code, brenna.id).max, 28);
  const goblin = tokens.find((t) => t.name === 'Goblin 1');
  assert.equal(srv.services.tokenstatus.get(code, goblin.id).max, 7);

  // Initiative example: running, every token rolled, first turn set.
  const init = st('initiative');
  assert.equal(init.active, true);
  assert.equal(init.entries.length, 5);
  assert.ok(init.entries.every((e) => Number.isFinite(e.init)));
  assert.equal(init.turnId, init.entries[0].id);

  // Journal: a shared welcome entry with a pin, and a GM secret.
  const gm = srv.rooms.getRoom(code).players.get(demo.me.id);
  const entries = srv.services.journal.list(code, gm);
  assert.equal(entries.length, 2);
  assert.ok(st('journal').pins.length === 1);

  // Chat welcome message.
  const chat = srv.services.chat.history(code);
  assert.ok(chat.some((m) => m.kind === 'system' && /demo table/i.test(m.text)));

  assert.equal(srv.services.onboarding.isDemo(code), true);
});

test('the demo GM gets onboarding:info; players see only what fog and secrets allow', async () => {
  const code = demo.room.code;
  const gm = await joinAndSync(code, 'Dana', demo.key);
  assert.equal(gm.join.me.role, 'gm');
  assert.deepEqual(gm.got['onboarding:info']?.[0], { demo: true, expiresAt: srv.services.onboarding.expiresAt(code) });

  const player = await joinAndSync(code, 'Thalia');
  assert.equal(player.join.me.role, 'player');
  assert.equal(player.got['onboarding:info']?.[0]?.demo, true);
  // Fog on: the real map image is not sent to players.
  const realUrl = srv.rooms.getState(code, 'maps').maps[0].url;
  const mapState = player.got['map:state'].at(-1);
  assert.notEqual(mapState.active.url, realUrl);
  assert.equal(mapState.active.fogged, true);
  // The GM secret is never received by the player; the welcome entry is.
  const visible = srv.services.journal.list(code, srv.rooms.getRoom(code).players.get(player.join.me.id));
  assert.ok(visible.some((e) => /Start here/.test(e.title)));
  assert.ok(!visible.some((e) => /secret/i.test(e.title)));
  assert.ok(!JSON.stringify(player.got).includes('drowned guardian'));

  // The pending join colour is applied with ping:color.
  const ack = await request(player.socket, 'ping:color', { color: '#3fb8c9' });
  assert.equal(ack.ok, true);
  gm.socket.disconnect();
  player.socket.disconnect();
  await sleep(100);
});

test('ordinary rooms are not demos', async () => {
  const res = await fetch(`${srv.url}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomName: 'Real campaign', playerName: 'GM' }),
  });
  const { room, key } = await res.json();
  const gm = await joinAndSync(room.code, 'GM', key);
  assert.deepEqual(gm.got['onboarding:info']?.[0], { demo: false, expiresAt: null });
  assert.equal(srv.services.onboarding.isDemo(room.code), false);
  // The first demo stays (it expires later), so later tests can check its files survive.
  srv.db.prepare('UPDATE onboarding_demos SET expires_at = ? WHERE code = ?').run(Date.now() + 100 * DEMO_TTL_MS, demo.room.code);
  // A sweep far in the future never touches a normal room.
  await srv.services.onboarding.sweep(Date.now() + 10 * DEMO_TTL_MS);
  assert.equal((await fetch(`${srv.url}/api/rooms/${room.code}`)).status, 200);
  gm.socket.disconnect();
});

test('expired demos are deleted with their data and files; occupied ones wait', { timeout: 30000 }, async () => {
  const fresh = await srv.services.onboarding.createDemo('Sweeper');
  const code = fresh.room.code;
  const mapUrl = srv.rooms.getState(code, 'maps').maps[0].url;
  const mapFile = path.join(dataDir, 'uploads', path.basename(mapUrl));
  assert.ok(fs.existsSync(mapFile));

  // Someone is at the table: the sweep keeps it.
  const gm = await joinAndSync(code, 'Sweeper', fresh.key);
  const later = Date.now() + DEMO_TTL_MS + 1000;
  await srv.services.onboarding.sweep(later);
  assert.equal((await fetch(`${srv.url}/api/rooms/${code}`)).status, 200);

  gm.socket.disconnect();
  await sleep(150);
  const removed = await srv.services.onboarding.sweep(later);
  assert.ok(removed >= 1);
  assert.equal((await fetch(`${srv.url}/api/rooms/${code}`)).status, 404);
  assert.equal(srv.services.onboarding.isDemo(code), false);
  for (const table of ['room_state', 'room_players', 'sheets', 'journal_entries', 'chat_messages']) {
    assert.equal(srv.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE room_code = ?`).get(code).n, 0, table);
  }
  await sleep(100);
  assert.equal(fs.existsSync(mapFile), false, 'the map upload is removed');
  // Another demo's files are untouched.
  const other = srv.rooms.getState(demo.room.code, 'maps').maps[0].url;
  assert.ok(fs.existsSync(path.join(dataDir, 'uploads', path.basename(other))));
});

test('demo creation is rate limited per IP', { timeout: 60000 }, async () => {
  let limited = null;
  for (let i = 0; i < 8 && !limited; i++) {
    const res = await postDemo({});
    if (res.status === 429) limited = res;
    else assert.equal(res.status, 201);
  }
  assert.ok(limited, 'expected a 429');
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  const body = await limited.json();
  assert.equal(body.ok, false);
});

// ------------------------------------------------------------------ units

test('mapgen encodes a valid PNG', () => {
  const raster = renderDemoRaster(0.05);
  assert.equal(raster.w, Math.round(WIDTH * 0.05));
  const png = encodePng(raster);
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  // Walk the chunks and inflate IDAT: one filter byte + 3 bytes per pixel per row.
  let off = 8;
  const idat = [];
  while (off < png.length) {
    const len = png.readUInt32BE(off);
    const type = png.toString('latin1', off + 4, off + 8);
    if (type === 'IDAT') idat.push(png.subarray(off + 8, off + 8 + len));
    off += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  assert.equal(raw.length, raster.h * (raster.w * 3 + 1));
  // Deterministic: the same art every time.
  assert.deepEqual(encodePng(renderDemoRaster(0.05)), png);
});

/** Read the 15 format bits next to the top-left finder and check them against BCH(15,5). */
function formatBits(qr) {
  let bits = 0;
  const at = [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]];
  at.forEach(([x, y], i) => {
    if (qr.get(x, y)) bits |= 1 << i;
  });
  return bits ^ 0x5412;
}

test('QR encoder: structure, versions and format information', () => {
  const short = encodeQR('http://localhost:3000/?code=K7MQ2X');
  assert.equal(short.size, 17 + 4 * short.version);
  assert.ok(short.version <= 3);
  // Finder patterns: dark 7x7 outline with a dark 3x3 core, light ring in between.
  for (const [ox, oy] of [[0, 0], [short.size - 7, 0], [0, short.size - 7]]) {
    assert.equal(short.get(ox, oy), true);
    assert.equal(short.get(ox + 6, oy + 6), true);
    assert.equal(short.get(ox + 1, oy + 1), false);
    assert.equal(short.get(ox + 3, oy + 3), true);
  }
  // Timing pattern alternates.
  for (let i = 8; i < short.size - 8; i++) assert.equal(short.get(i, 6), i % 2 === 0);
  // Format: EC level M (00) and the chosen mask, with a valid BCH remainder.
  const fmt = formatBits(short);
  assert.equal(fmt >> 13, 0, 'level M');
  assert.equal((fmt >> 10) & 7, short.mask);
  let rem = fmt >> 10;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  assert.equal(rem & 0x3ff, fmt & 0x3ff);

  // Longer links pick bigger versions (7+ carry version blocks), up to 10.
  assert.equal(encodeQR('x'.repeat(120)).version, 7);
  assert.equal(encodeQR('x'.repeat(213)).version, 10);
  assert.throws(() => encodeQR('x'.repeat(214)), /too long/);
  // Deterministic, and the SVG path contains only numbers and path commands.
  assert.equal(qrPath(encodeQR('abc')), qrPath(encodeQR('abc')));
  assert.match(qrPath(short), /^[Mhvz0-9 -]+$/);
});
