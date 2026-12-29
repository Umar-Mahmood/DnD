// F-040 bench, step 2: PORT=4790 node seed.mjs  boots a server (fresh data dir in the cwd) and seeds the
// worst-case room: 8k map, 300 tokens with HP + conditions, fog, 500 walls with vision, 200 drawings,
// 30 templates, 20 journal pins. Writes info-<port>.json and keeps running.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
const ROOTDIR = process.env.ROOTDIR || new URL('../..', import.meta.url).pathname.replace(/\/$/, '');
const { startServer } = await import(ROOTDIR + '/server/core/server.js');
const PORT = Number(process.env.PORT || 4790);
const dataDir = path.resolve('data-' + PORT);
fs.rmSync(dataDir, { recursive: true, force: true });
const srv = await startServer({ port: PORT, dataDir, log: { info() {}, warn: console.warn, error: console.error, debug() {}, log() {} } });
const { rooms, services } = srv;
const { createUploads } = await import(ROOTDIR + '/server/core/uploads.js');
const uploads = createUploads({ dir: path.join(dataDir, 'uploads') });
let seed = 11; const r = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const { room, player: gm, key: gmKey } = rooms.createRoom({ name: 'Perf bench', gmName: 'GM' });
const code = room.code;
const pl = rooms.addSeat(code, 'Pat');
const plKey = rooms.resetPlayerKey(code, pl.id);
const inv = (ev, who, data) => rooms.invoke(ev, room, who, data);
const S = 8000, GRID = 100;
const { url } = await uploads.saveImage({ buffer: fs.readFileSync('map.jpg') });
const portraits = [];
for (let i = 0; i < 3; i++) portraits.push((await uploads.saveImage({ buffer: fs.readFileSync(`p${i}.png`) })).url);
const map = { id: 'm_bench', name: 'Big', url, w: S, h: S, createdAt: Date.now(), grid: { enabled: true, size: GRID, snap: true, color: '#000000', opacity: 0.35, offsetX: 0, offsetY: 0 } };
services.maps.update(code, (s) => { s.maps.push(map); s.activeId = map.id; s.views = {}; s.grid = { ...map.grid }; });
await inv('fog:dims', gm, { mapId: map.id, w: S, h: S });
for (let i = 0; i < 40; i++) await inv('fog:op', gm, { mapId: map.id, op: { t: 'rect', m: 'r', x: Math.floor(r() * 7000), y: Math.floor(r() * 7000), w: 400 + Math.floor(r() * 1200), h: 400 + Math.floor(r() * 1200) } });
await inv('fog:op', gm, { mapId: map.id, op: { t: 'rect', m: 'r', x: 3000, y: 3000, w: 2000, h: 2000 } });
const CONDS = ['blinded', 'charmed', 'frightened', 'poisoned', 'prone', 'restrained', 'stunned'];
const ids = [];
for (let i = 0; i < 300; i++) {
  const mine = i < 8;
  const x = mine ? 3550 + (i % 4) * 300 : Math.floor(r() * 79) * GRID + 50;
  const y = mine ? 3550 + Math.floor(i / 4) * 300 : Math.floor(r() * 79) * GRID + 50;
  const t = services.tokens.add(code, gm, { name: mine ? `Hero ${i}` : `Goblin ${i}`, color: '#' + crypto.randomBytes(3).toString('hex'), size: i % 17 === 0 ? 2 : 1, x, y, layer: 'tokens', image: i % 3 === 0 ? portraits[i % 9 === 0 ? 0 : i % 2 ? 1 : 2] : null, ...(mine ? { ownerId: pl.id } : {}) });
  ids.push(t.id);
  await inv('tokenstatus:set', gm, { id: t.id, hp: 5 + Math.floor(r() * 30), max: 40, show: 'all' });
  for (let c = 0; c < i % 4; c++) await inv('tokenstatus:condition', gm, { id: t.id, condition: CONDS[(i + c) % CONDS.length], on: true });
  if (mine) await inv('lighting:token', gm, { id: t.id, enabled: true, range: 60 });
}
await inv('lighting:settings', gm, { mapId: map.id, enabled: true, light: 'dark' });
const walls = [];
for (let i = 0; i < 500; i++) { const x = Math.floor(r() * S), y = Math.floor(r() * S), h = r() < 0.5; walls.push({ x1: x, y1: y, x2: h ? Math.min(S, x + 200 + Math.floor(r() * 600)) : x, y2: h ? y : Math.min(S, y + 200 + Math.floor(r() * 600)), t: i % 25 === 0 ? 'door' : 'wall' }); }
await inv('lighting:walls:add', gm, { mapId: map.id, walls });
const KINDS = ['free', 'line', 'rect', 'ellipse', 'text'];
const drawings = [];
for (let i = 0; i < 200; i++) {
  const k = KINDS[i % 5], x = r() * 7600, y = r() * 7600;
  const d = { kind: k, color: '#d4a937', width: 4 };
  if (k === 'free') { d.pts = []; for (let j = 0; j < 60; j++) d.pts.push(Math.round(x + j * 6), Math.round(y + Math.sin(j / 4) * 60)); }
  else if (k === 'text') { d.pts = [Math.round(x), Math.round(y)]; d.text = `Note ${i}`; }
  else { d.pts = [Math.round(x), Math.round(y), Math.round(x + 200 + r() * 200), Math.round(y + 150 + r() * 200)]; if (k !== 'line') d.fill = i % 2 === 0; }
  drawings.push(d);
}
for (let i = 0; i < 200; i += 100) await inv('draw:add', gm, { drawings: drawings.slice(i, i + 100) });
const SH = ['cone', 'line', 'sphere', 'cube', 'cylinder'];
for (let i = 0; i < 30; i++) await inv('measure:template:add', gm, { shape: SH[i % 5], x: Math.floor(r() * 7600), y: Math.floor(r() * 7600), angle: Math.floor(r() * 360), size: 15 + (i % 4) * 5 });
for (let i = 0; i < 20; i++) {
  const { entry } = await inv('journal:create', gm, { title: `Location ${i}`, body: 'A room.' });
  await inv('journal:pin:add', gm, { entryId: entry.id, x: Math.floor(r() * 7600), y: Math.floor(r() * 7600) });
}
const info = { port: PORT, code, gm: { name: 'GM', key: gmKey }, player: { name: 'Pat', key: plKey }, tokenIds: ids };
fs.writeFileSync(`info-${PORT}.json`, JSON.stringify(info));
console.log('seeded', code);
