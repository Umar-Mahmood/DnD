// Lighting server benchmark (QA P1): server CPU per player token move, GM wall
// edit, door toggle and NPC move on a vision scene with 200 tokens, 400 walls
// and 6 online players. See docs/PERF.md ("Lighting server").
//
//   node --disable-warning=ExperimentalWarning scripts/perf/lighting-bench.js \
//     [--layout scatter|dungeon] [--light bright|dark] [--party] [--n 200] [--profile]
//
// Layouts: scatter = 400 random 200-800 px walls on an 8000 px map (like
// scripts/perf/seed.mjs; long sight lines, big polygons, the QA probe's case);
// dungeon = 10 x 10 rooms of 420 px with doorways (small polygons).
//
// The server runs in this process (startServer on a temp data dir); every
// player and the GM is a real socket.io client, so the timings include the
// per-player filtering and the emits. Handlers run through rooms.invoke (no
// rate limits); the time of one call is its synchronous handler time, which is
// what blocks the event loop. --profile writes lighting-bench.cpuprofile.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import inspector from 'node:inspector/promises';
import { io as connect } from 'socket.io-client';
import { startServer } from '../../server/core/server.js';

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? def : (process.argv[i + 1] ?? true);
};
const LIGHT = arg('light', 'bright');
const N = Number(arg('n', 200));
const PROFILE = process.argv.includes('--profile');
const PARTY = process.argv.includes('--party'); // party vision: every player sees through all 12 heroes
const LAYOUT = arg('layout', 'scatter');
const SIZE = LAYOUT === 'dungeon' ? 4200 : 8000; // map px
const ROOM = 420; // dungeon room px (10 x 10 rooms)
const GRID = 70;
const PLAYERS = 6;
const TOKENS = 200;

let seed = 7;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const quiet = { log() {}, info() {}, warn() {}, error() {} };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const stats = (arr) => {
  const s = [...arr].sort((a, b) => a - b);
  const mean = s.reduce((a, b) => a + b, 0) / s.length;
  return { mean: +mean.toFixed(2), p50: +s[Math.floor(s.length * 0.5)].toFixed(2), p95: +s[Math.floor(s.length * 0.95)].toFixed(2), max: +s[s.length - 1].toFixed(2) };
};

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-lightbench-'));
const srv = await startServer({ port: 0, host: '127.0.0.1', dataDir, log: quiet });
const { rooms } = srv;
const sockets = [];
const client = () =>
  new Promise((resolve, reject) => {
    const s = connect(srv.url, { transports: ['websocket'], forceNew: true, reconnection: false });
    sockets.push(s);
    s.once('connect', () => resolve(s));
    s.once('connect_error', reject);
  });
const req = (s, ev, data = {}) => s.timeout(10000).emitWithAck(ev, data);

try {
  // ------------------------------------------------------------ room + players
  const res = await fetch(`${srv.url}/api/rooms`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ roomName: 'Lighting bench', playerName: 'DM' }) });
  const { room, key: gmKey } = await res.json();
  const code = room.code;
  const gmSock = await client();
  await req(gmSock, 'room:join', { code, name: 'DM', key: gmKey });
  await req(gmSock, 'room:sync');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
  const form = new FormData();
  form.append('name', 'Bench dungeon');
  form.append('file', new Blob([png], { type: 'image/png' }), 'map.png');
  const up = await fetch(`${srv.url}/api/rooms/${code}/maps`, { method: 'POST', headers: { 'X-Player-Key': gmKey }, body: form });
  const mapId = (await up.json()).map.id;
  const live = rooms.getRoom(code);
  const gm = [...live.players.values()].find((p) => p.role === 'gm');
  const inv = (ev, player, data) => rooms.invoke(ev, code, player, data);
  await inv('fog:enable', gm, { mapId, enabled: false });
  await inv('lighting:dims', gm, { mapId, w: SIZE, h: SIZE });

  // dungeon: 10 x 10 rooms; every room edge is two walls with a 70 px doorway between them -> 400 walls.
  const walls = [];
  const n = SIZE / ROOM;
  for (let k = 0; LAYOUT !== 'dungeon' && k < 400; k++) {
    const x = Math.floor(rnd() * SIZE);
    const y = Math.floor(rnd() * SIZE);
    const h = rnd() < 0.5;
    const len = 200 + Math.floor(rnd() * 600);
    walls.push({ x1: x, y1: y, x2: h ? Math.min(SIZE, x + len) : x, y2: h ? y : Math.min(SIZE, y + len), t: k % 25 === 0 ? 'door' : 'wall' });
  }
  for (let i = 0; LAYOUT === 'dungeon' && i < n; i++) {
    for (let j = 0; j < n; j++) {
      const x = i * ROOM;
      const y = j * ROOM;
      const gap = ROOM / 2;
      // top edge
      walls.push({ x1: x, y1: y, x2: x + gap - 35, y2: y }, { x1: x + gap + 35, y1: y, x2: x + ROOM, y2: y });
      // left edge
      walls.push({ x1: x, y1: y, x2: x, y2: y + gap - 35 }, { x1: x, y1: y + gap + 35, x2: x, y2: y + ROOM });
    }
  }
  await inv('lighting:walls:add', gm, { mapId, walls: walls.slice(0, 400) });
  await inv('lighting:settings', gm, { mapId, enabled: true, light: LIGHT, party: PARTY });

  const players = [];
  for (let k = 0; k < PLAYERS; k++) {
    const s = await client();
    const j = await req(s, 'room:join', { code, name: `P${k}` });
    await req(s, 'room:sync');
    players.push({ socket: s, player: live.players.get(j.me.id) });
  }
  // 2 tokens per player (12 vision sources, unlimited range in bright light; 60 ft darkvision when dark).
  const mine = [];
  for (const { player } of players) {
    for (let t = 0; t < 2; t++) {
      // Dungeon: the middle of a room. Scatter: anywhere (the moves below stay within 120 px; a wall may stop some).
      const cx = LAYOUT === 'dungeon' ? Math.floor(rnd() * n) * ROOM + ROOM / 2 : 200 + rnd() * (SIZE - 400);
      const cy = LAYOUT === 'dungeon' ? Math.floor(rnd() * n) * ROOM + ROOM / 2 : 200 + rnd() * (SIZE - 400);
      const { token } = await inv('token:add', player, { name: `Hero ${player.name}`, x: cx, y: cy, size: 1 });
      if (LIGHT === 'dark') await inv('lighting:token', gm, { id: token.id, darkvision: 60 });
      mine.push({ player, token, cx, cy });
    }
  }
  const npcs = [];
  while (mine.length + npcs.length < TOKENS) {
    const { token } = await inv('token:add', gm, { name: 'Goblin', x: 20 + rnd() * (SIZE - 40), y: 20 + rnd() * (SIZE - 40), size: 1 });
    npcs.push(token);
  }
  await wait(300);

  // ---------------------------------------------------------------- scenarios
  let refused = 0; // moves stopped by a wall (cheap; reported, kept in the stats)
  const time = async (fn) => {
    const t0 = performance.now();
    try {
      await fn();
    } catch (err) {
      if (err?.status !== 423) throw err;
      refused++;
    }
    return performance.now() - t0;
  };
  const results = {};
  const session = PROFILE ? new inspector.Session() : null;
  if (session) {
    session.connect();
    await session.post('Profiler.enable');
    await session.post('Profiler.start');
  }

  // Player move: a drag inside the token's room (one step ~ 1/4 cell, like the 40/s drag stream).
  const moves = [];
  for (let k = 0; k < N; k++) {
    const m = mine[k % mine.length];
    const a = (k / 7) * Math.PI;
    const x = m.cx + Math.cos(a) * 120;
    const y = m.cy + Math.sin(a) * 120;
    moves.push(await time(() => inv('token:move', m.player, { id: m.token.id, x, y })));
    if (k % 20 === 19) await wait(5); // let the sockets drain
  }
  results.playerMove = stats(moves);

  // Player drag burst: 40 consecutive moves of ONE token (one drag at the rate limit).
  const drag = [];
  const d = mine[0];
  for (let k = 0; k < 40; k++) {
    drag.push(await time(() => inv('token:move', d.player, { id: d.token.id, x: d.cx - 120 + k * 6, y: d.cy + 40 })));
  }
  results.playerDrag = stats(drag);
  await wait(50);

  const npcMoves = [];
  for (let k = 0; k < N; k++) {
    const t = npcs[k % npcs.length];
    npcMoves.push(await time(() => inv('token:move', gm, { id: t.id, x: 20 + rnd() * (SIZE - 40), y: 20 + rnd() * (SIZE - 40) })));
    if (k % 20 === 19) await wait(5);
  }
  results.npcMove = stats(npcMoves);

  const wallAdds = [];
  const added = [];
  for (let k = 0; k < Math.min(N, 40); k++) {
    const x = 30 + rnd() * (SIZE - 200);
    const y = 30 + rnd() * (SIZE - 200);
    wallAdds.push(await time(async () => {
      const r = await inv('lighting:walls:add', gm, { mapId, walls: [{ x1: x, y1: y, x2: x + 100, y2: y + 30 }] });
      added.push(r.ids[0]);
    }));
    await wait(5);
  }
  results.wallAdd = stats(wallAdds);
  const wallRemoves = [];
  for (const id of added) {
    wallRemoves.push(await time(() => inv('lighting:walls:remove', gm, { mapId, ids: [id] })));
    await wait(5);
  }
  results.wallRemove = stats(wallRemoves);

  // Door: turn one of the doorway gaps of the first hero's room into a door and toggle it.
  const { ids: [doorId] } = await inv('lighting:walls:add', gm, { mapId, walls: [{ x1: mine[0].cx - 35, y1: mine[0].cy - ROOM / 2, x2: mine[0].cx + 35, y2: mine[0].cy - ROOM / 2, t: 'door' }] });
  const doors = [];
  for (let k = 0; k < Math.min(N, 40); k++) {
    doors.push(await time(() => inv('lighting:door', gm, { mapId, id: doorId, state: k % 2 ? 'closed' : 'open' })));
    await wait(5);
  }
  results.doorToggle = stats(doors);

  if (session) {
    const { profile } = await session.post('Profiler.stop');
    fs.writeFileSync('lighting-bench.cpuprofile', JSON.stringify(profile));
    session.disconnect();
  }
  const out = { layout: LAYOUT, light: LIGHT, party: PARTY, tokens: mine.length + npcs.length, walls: 400, players: PLAYERS, sources: mine.length, n: N, refusedMoves: refused, ms: results };
  console.log(JSON.stringify(out, null, 2));
} finally {
  for (const s of sockets) s.disconnect();
  await srv.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
}
