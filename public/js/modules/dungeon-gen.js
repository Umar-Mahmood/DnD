// Procedural dungeon layouts (F-057), shared by the browser preview worker,
// the server (which always regenerates from the recipe, never trusting a
// client layout) and the tests.
//
// A recipe is { seed, size, theme, density } (+ optional cols/rows). The same
// recipe gives the same layout on every machine: only the seeded mulberry32
// RNG from generators-engine.js and exact integer / IEEE arithmetic are used
// here (no Math.hypot/sin/cos), so browsers and Node agree bit for bit.
//
// Built themes (crypt, sewer, keep, lab): rooms are placed at random with a
// 3-cell gap, joined by a minimum spanning tree over room centres plus a few
// extra loops, and corridors are routed with A* (turn penalty, reuse of
// existing corridors, never hugging a room). Every corridor enters a room
// through a "door cell" in the room's wall ring, so doors always sit in a
// 1-cell gap between two wall cells. Caves use cellular automata, tunnels
// between regions, and chambers picked from distance-transform peaks.
//
// Coordinates are in CELLS (one grid square = 1). The renderer and the
// server scale them by the cell size in pixels.
//
// Layout: {
//   v, seed, theme, size, density, cols, rows,
//   cells: Uint8Array (ROCK 0, ROOM 1, CORRIDOR 2, DOOR 3), room: Int16Array (room index or -1),
//   rooms: [{ n, x, y, w, h, cx, cy, area, role: 'entrance'|'exit'|'room', doors: [door idx] }],
//   doors: [{ x, y, axis: 'h'|'v', type: 'door'|'locked'|'secret'|'arch', rooms: [n], loop }],
//   stairs: [{ x, y, w, h, dir: 'N'|'E'|'S'|'W', kind: 'up'|'down', room: n }],
//   props: [{ k, x, y, w, h, r, v }],
//   boundary: [[x1, y1, x2, y2]]   floor/rock outline (closed loops), merged runs
//   extra: [[x1, y1, x2, y2]]      secret door edges (drawn as a seam, not a wall face)
//   walls: [{ x1, y1, x2, y2, t, s? }]  for the lighting module (walls + doors)
// }

import { createRng } from './generators-engine.js';

export const VERSION = 1;
export const ROCK = 0;
export const ROOM = 1;
export const CORRIDOR = 2;
export const DOOR = 3;

export const THEMES = Object.freeze({
  crypt: { label: 'Crypt', built: true, room: [3, 8], gen: 'crypt', env: 'crypt' },
  cave: { label: 'Cave', built: false, gen: 'cave', env: 'cave' },
  sewer: { label: 'Sewer', built: true, room: [4, 9], gen: 'sewer', env: 'sewer' },
  keep: { label: 'Ruined keep', built: true, room: [4, 10], gen: 'ruin', env: 'keep' },
  lab: { label: 'Arcane lab', built: true, room: [4, 8], gen: 'tower', env: 'lab' },
});
export const SIZES = Object.freeze({
  small: { label: 'Small (24 × 24)', cols: 24, rows: 24 },
  medium: { label: 'Medium (36 × 36)', cols: 36, rows: 36 },
  large: { label: 'Large (48 × 48)', cols: 48, rows: 48 },
  huge: { label: 'Huge (60 × 60)', cols: 60, rows: 60 },
});
export const DENSITIES = Object.freeze({
  sparse: { label: 'Sparse', perRoom: 150, loops: 0.12, props: 0.55, chamber: 9 },
  normal: { label: 'Normal', perRoom: 100, loops: 0.22, props: 1, chamber: 7 },
  dense: { label: 'Dense', perRoom: 70, loops: 0.34, props: 1.5, chamber: 6 },
});
export const MIN_DIM = 16;
export const MAX_DIM = 80;
export const MAX_ROOMS = 60;
const SEED_RE = /^[A-Za-z0-9_-]{1,24}$/;

const DOOR_WEIGHTS = {
  crypt: { door: 40, arch: 25, locked: 15, secret: 20 },
  sewer: { arch: 50, door: 25, locked: 10, secret: 15 },
  keep: { door: 45, arch: 35, locked: 10, secret: 10 },
  lab: { door: 55, arch: 15, locked: 20, secret: 10 },
};

/** Clean a recipe (throws Error with a user-safe message). */
export function normalizeRecipe(raw = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const seed = typeof r.seed === 'string' && SEED_RE.test(r.seed) ? r.seed : null;
  if (!seed) throw new Error('Seed must be 1–24 letters, digits, - or _');
  const theme = Object.hasOwn(THEMES, r.theme) ? r.theme : 'crypt';
  const density = Object.hasOwn(DENSITIES, r.density) ? r.density : 'normal';
  const size = Object.hasOwn(SIZES, r.size) ? r.size : 'medium';
  const dim = (v, d) => {
    const n = Math.trunc(Number(v));
    return Number.isFinite(n) && n >= MIN_DIM && n <= MAX_DIM ? n : d;
  };
  const cols = dim(r.cols, SIZES[size].cols);
  const rows = dim(r.rows, SIZES[size].rows);
  return { seed, theme, density, size, cols, rows };
}

/** Generate a layout from a recipe. */
export function generateDungeon(raw) {
  const recipe = normalizeRecipe(raw);
  const { seed, theme, density, cols, rows } = recipe;
  const rng = createRng(`dungeon|v${VERSION}|${seed}|${theme}|${density}|${cols}x${rows}`);
  const L = {
    v: VERSION, ...recipe,
    cells: new Uint8Array(cols * rows),
    room: new Int16Array(cols * rows).fill(-1),
    rooms: [], doors: [], stairs: [], props: [],
  };
  if (THEMES[theme].built) {
    // A crowded placement can leave too few rooms: retry (same RNG stream, so still deterministic).
    const want = Math.max(3, Math.round(roomTarget(L) * 0.5));
    for (let attempt = 0; attempt < 5; attempt++) {
      if (attempt) Object.assign(L, { cells: new Uint8Array(cols * rows), room: new Int16Array(cols * rows).fill(-1), rooms: [], doors: [] });
      buildRooms(L, rng);
      if (L.rooms.length >= want) break;
    }
  } else buildCave(L, rng);
  numberRooms(L, rng);
  placeStairs(L, rng);
  placeProps(L, rng);
  traceWalls(L);
  return L;
}

// ------------------------------------------------------------------ helpers

const idx = (L, x, y) => y * L.cols + x;
const inside = (L, x, y) => x >= 0 && y >= 0 && x < L.cols && y < L.rows;
const isFloor = (L, x, y) => inside(L, x, y) && L.cells[idx(L, x, y)] !== ROCK;
const DIRS = [[1, 0], [0, 1], [-1, 0], [0, -1]]; // E S W N
const SIDES = { E: [1, 0], S: [0, 1], W: [-1, 0], N: [0, -1] };

/** Minimal binary heap of (priority, value) with number keys. */
function createHeap() {
  let pri = new Float64Array(1024);
  let val = new Int32Array(1024);
  let n = 0;
  return {
    get size() { return n; },
    push(p, v) {
      if (n === pri.length) {
        const p2 = new Float64Array(n * 2); p2.set(pri); pri = p2;
        const v2 = new Int32Array(n * 2); v2.set(val); val = v2;
      }
      let i = n++;
      while (i > 0) {
        const parent = (i - 1) >> 1;
        if (pri[parent] <= p) break;
        pri[i] = pri[parent]; val[i] = val[parent]; i = parent;
      }
      pri[i] = p; val[i] = v;
    },
    pop() {
      const top = val[0];
      const p = pri[--n];
      const v = val[n];
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= n) break;
        if (c + 1 < n && pri[c + 1] < pri[c]) c++;
        if (pri[c] >= p) break;
        pri[i] = pri[c]; val[i] = val[c]; i = c;
      }
      pri[i] = p; val[i] = v;
      return top;
    },
  };
}

function weighted(rng, weights) {
  return rng.pick(Object.entries(weights).map(([k, w]) => [w, k]));
}

// ------------------------------------------------------------------ built dungeons

const roomTarget = (L) => Math.max(4, Math.min(MAX_ROOMS, Math.round((L.cols * L.rows) / DENSITIES[L.density].perRoom)));

function buildRooms(L, rng) {
  const { cols, rows } = L;
  const T = THEMES[L.theme];
  const D = DENSITIES[L.density];
  const target = roomTarget(L);
  const GAP = 3;
  const lo = T.room[0];
  const hi = Math.min(T.room[1], Math.max(lo + 1, Math.floor(Math.min(cols, rows) / 4)));
  const rects = [];
  for (let attempt = 0; attempt < target * 60 && rects.length < target; attempt++) {
    // Bias toward medium rooms; the keep gets the odd great hall.
    let w = rng.int(lo, hi);
    let h = rng.int(lo, hi);
    if (L.theme === 'keep' && cols >= 36 && rows >= 36 && rng.chance(0.08)) { w = Math.min(hi + 4, w + 4); h = Math.min(hi + 2, h + 2); }
    if (L.theme === 'crypt' && rng.chance(0.25)) { if (rng.chance(0.5)) w = Math.max(lo, w - 2); else h = Math.max(lo, h - 2); }
    if (w > cols - 6 || h > rows - 6) continue;
    const x = rng.int(3, cols - w - 3);
    const y = rng.int(3, rows - h - 3);
    let ok = true;
    for (const r of rects) {
      if (x < r.x + r.w + GAP && x + w + GAP > r.x && y < r.y + r.h + GAP && y + h + GAP > r.y) { ok = false; break; }
    }
    if (ok) rects.push({ x, y, w, h });
  }
  // Forbidden for corridors: rooms dilated by one cell (their wall ring).
  const near = new Uint8Array(cols * rows);
  rects.forEach((r, i) => {
    r.i = i;
    r.cx2 = 2 * r.x + r.w; // doubled centre: exact integers
    r.cy2 = 2 * r.y + r.h;
    r.doors = [];
    for (let y = r.y; y < r.y + r.h; y++) for (let x = r.x; x < r.x + r.w; x++) {
      L.cells[idx(L, x, y)] = ROOM;
      L.room[idx(L, x, y)] = i;
    }
    for (let y = r.y - 1; y <= r.y + r.h; y++) for (let x = r.x - 1; x <= r.x + r.w; x++) if (inside(L, x, y)) near[idx(L, x, y)] = 1;
  });

  // Connection graph: Prim's MST over room centres, then extra loops.
  const n = rects.length;
  const d2 = (a, b) => (a.cx2 - b.cx2) ** 2 + (a.cy2 - b.cy2) ** 2;
  const inTree = new Uint8Array(n);
  const best = new Float64Array(n).fill(Infinity);
  const from = new Int32Array(n).fill(-1);
  const edges = [];
  if (n) best[0] = 0;
  for (let k = 0; k < n; k++) {
    let u = -1;
    for (let i = 0; i < n; i++) if (!inTree[i] && (u < 0 || best[i] < best[u])) u = i;
    inTree[u] = 1;
    if (from[u] >= 0) edges.push({ a: from[u], b: u, loop: false });
    for (let v = 0; v < n; v++) {
      if (inTree[v]) continue;
      const dd = d2(rects[u], rects[v]);
      if (dd < best[v]) { best[v] = dd; from[v] = u; }
    }
  }
  const mean = edges.length ? edges.reduce((s, e) => s + d2(rects[e.a], rects[e.b]), 0) / edges.length : 0;
  const has = new Set(edges.map((e) => `${Math.min(e.a, e.b)}-${Math.max(e.a, e.b)}`));
  const extra = [];
  for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) {
    if (has.has(`${a}-${b}`)) continue;
    const dd = d2(rects[a], rects[b]);
    if (dd <= mean * 2.6) extra.push({ a, b, loop: true, dd });
  }
  extra.sort((p, q) => p.dd - q.dd || p.a - q.a || p.b - q.b);
  for (const e of extra) if (rng.chance(D.loops)) edges.push(e);

  const corridorCost = (i) => (L.cells[i] === CORRIDOR ? 0.35 : 1);
  const doorAt = new Map(); // cell index -> door index

  /** Candidate door cells on side `s` of room r, best first. */
  function doorCandidates(r, s, target) {
    const [nx, ny] = SIDES[s];
    const list = [];
    const along = nx === 0;
    const len = along ? r.w : r.h;
    for (let k = 0; k < len; k++) {
      const x = along ? r.x + k : nx > 0 ? r.x + r.w : r.x - 1;
      const y = along ? (ny > 0 ? r.y + r.h : r.y - 1) : r.y + k;
      const px = x + nx;
      const py = y + ny;
      if (px < 1 || py < 1 || px > cols - 2 || py > rows - 2) continue;
      if (near[idx(L, px, py)]) continue; // the porch would touch another room
      // No door right next to another door on the same side (keeps a wall cell between).
      const ax = along ? 1 : 0;
      const ay = along ? 0 : 1;
      const i = idx(L, x, y);
      if (!doorAt.has(i) && (doorAt.has(idx(L, x + ax, y + ay)) || doorAt.has(idx(L, x - ax, y - ay)))) continue;
      const tx = along ? target.cx2 - 2 * x - 1 : target.cy2 - 2 * y - 1;
      let score = Math.abs(tx) + rng.next() * 3;
      if (doorAt.has(i)) score -= 6; // reuse an existing door when it is close enough
      list.push({ x, y, px, py, score, side: s });
    }
    list.sort((p, q) => p.score - q.score);
    return list.slice(0, 3);
  }

  function sidesToward(r, t) {
    const dx = t.cx2 - r.cx2;
    const dy = t.cy2 - r.cy2;
    const h = dx >= 0 ? 'E' : 'W';
    const v = dy >= 0 ? 'S' : 'N';
    const first = Math.abs(dx) * r.h >= Math.abs(dy) * r.w ? [h, v] : [v, h];
    const rest = ['N', 'E', 'S', 'W'].filter((s) => !first.includes(s));
    return [...first, ...rest];
  }

  // A* over (cell, arrival direction) with a turn penalty.
  const N4 = cols * rows * 4;
  const gScore = new Float64Array(N4);
  const parent = new Int32Array(N4);
  const stamp = new Int32Array(N4);
  const closed = new Int32Array(N4);
  let run = 0;
  function route(sx, sy, tx, ty) {
    run++;
    const heap = createHeap();
    const h = (x, y) => (Math.abs(x - tx) + Math.abs(y - ty)) * 0.35;
    const s = idx(L, sx, sy);
    for (let d = 0; d < 4; d++) {
      const st = s * 4 + d;
      stamp[st] = run; gScore[st] = 0; parent[st] = -1;
      heap.push(h(sx, sy), st);
    }
    while (heap.size) {
      const st = heap.pop();
      if (closed[st] === run) continue;
      closed[st] = run;
      const c = st >> 2;
      const dir = st & 3;
      const x = c % cols;
      const y = (c / cols) | 0;
      if (x === tx && y === ty) {
        const path = [];
        for (let p = st; p >= 0; p = parent[p]) path.push(p >> 2);
        return path.reverse();
      }
      for (let d = 0; d < 4; d++) {
        if (d === ((dir + 2) & 3)) continue;
        const qx = x + DIRS[d][0];
        const qy = y + DIRS[d][1];
        if (qx < 1 || qy < 1 || qx > cols - 2 || qy > rows - 2) continue;
        const q = idx(L, qx, qy);
        if (near[q] && !(qx === tx && qy === ty)) continue;
        let cost = corridorCost(q) + (d !== dir && parent[st] >= 0 ? 0.6 : 0);
        // Discourage running alongside an existing corridor (2-wide smears).
        if (L.cells[q] !== CORRIDOR) {
          for (const [ex, ey] of DIRS) if (L.cells[idx(L, qx + ex, qy + ey)] === CORRIDOR && !(qx + ex === x && qy + ey === y)) { cost += 1.5; break; }
        }
        const ns = q * 4 + d;
        const g = gScore[st] + cost;
        if (stamp[ns] === run && g >= gScore[ns]) continue;
        stamp[ns] = run; gScore[ns] = g; parent[ns] = st;
        heap.push(g + h(qx, qy), ns);
      }
    }
    return null;
  }

  function addDoor(c, r, loop) {
    const i = idx(L, c.x, c.y);
    let di = doorAt.get(i);
    if (di === undefined) {
      di = L.doors.length;
      L.doors.push({ x: c.x, y: c.y, axis: c.side === 'N' || c.side === 'S' ? 'h' : 'v', type: 'door', rooms: [r.i], loop, side: c.side, room: r.i });
      doorAt.set(i, di);
      L.cells[i] = DOOR;
    } else if (!loop) L.doors[di].loop = false;
    if (!r.doors.includes(di)) r.doors.push(di);
  }

  function connect(a, b, loop) {
    const A = rects[a];
    const B = rects[b];
    const sa = sidesToward(A, B);
    const sb = sidesToward(B, A);
    for (let k = 0; k < 4; k++) {
      for (const ca of doorCandidates(A, sa[k], B)) {
        for (let m = 0; m < 4; m++) {
          for (const cb of doorCandidates(B, sb[m], A).slice(0, 2)) {
            const path = route(ca.px, ca.py, cb.px, cb.py);
            if (!path) continue;
            for (const c of path) L.cells[c] = CORRIDOR;
            addDoor(ca, A, loop);
            addDoor(cb, B, loop);
            return true;
          }
          if (m >= 1) break; // two side choices on the far room are plenty
        }
      }
    }
    return false;
  }

  const linked = new Set();
  for (const e of edges) if (connect(e.a, e.b, e.loop)) linked.add(e.a).add(e.b);

  // Connectivity: link any room the MST failed to reach, else drop it.
  const reach = () => {
    const seen = new Uint8Array(cols * rows);
    if (!n) return seen;
    const start = idx(L, rects[0].x, rects[0].y);
    const q = [start];
    seen[start] = 1;
    while (q.length) {
      const c = q.pop();
      const x = c % cols;
      const y = (c / cols) | 0;
      for (const [dx, dy] of DIRS) {
        const nx = x + dx;
        const ny = y + dy;
        if (!isFloor(L, nx, ny)) continue;
        const ni = idx(L, nx, ny);
        if (!seen[ni]) { seen[ni] = 1; q.push(ni); }
      }
    }
    return seen;
  };
  let seen = reach();
  for (let pass = 0; pass < 2; pass++) {
    for (const r of rects) {
      if (seen[idx(L, r.x, r.y)]) continue;
      const order = rects.filter((o) => o !== r && seen[idx(L, o.x, o.y)]).sort((p, q) => d2(p, r) - d2(q, r));
      for (const o of order.slice(0, 4)) if (connect(r.i, o.i, false)) break;
      seen = reach();
    }
  }
  const keep = [];
  for (const r of rects) {
    if (seen[idx(L, r.x, r.y)]) { keep.push(r); continue; }
    for (let y = r.y; y < r.y + r.h; y++) for (let x = r.x; x < r.x + r.w; x++) {
      L.cells[idx(L, x, y)] = ROCK;
      L.room[idx(L, x, y)] = -1;
    }
  }
  // Re-index rooms (dropped ones had no doors: a door is only added with its corridor).
  const remap = new Map(keep.map((r, i) => [r.i, i]));
  for (let i = 0; i < L.room.length; i++) if (L.room[i] >= 0) L.room[i] = remap.get(L.room[i]);
  for (const d of L.doors) { d.room = remap.get(d.room); d.rooms = [d.room]; }
  L.rooms = keep.map((r) => ({ x: r.x, y: r.y, w: r.w, h: r.h, cx: r.x + r.w / 2, cy: r.y + r.h / 2, area: r.w * r.h, doors: r.doors }));

  // Door types: secret and locked doors only where the room has another way in (or on loops).
  const W = DOOR_WEIGHTS[L.theme];
  for (const d of L.doors) {
    const room = L.rooms[d.room];
    const spare = d.loop || room.doors.length > 1;
    let t = weighted(rng, W);
    if ((t === 'secret' || t === 'locked') && !spare) t = rng.chance(0.5) ? 'door' : 'arch';
    d.type = t;
  }
}

// ------------------------------------------------------------------ caves

function buildCave(L, rng) {
  const { cols, rows } = L;
  const D = DENSITIES[L.density];
  const N = cols * rows;
  let rock = new Uint8Array(N);
  for (let attempt = 0; attempt < 6; attempt++) {
    // Random fill, then the 4-5 rule (with "pillar seeding" in the first passes).
    for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
      const border = x === 0 || y === 0 || x === cols - 1 || y === rows - 1;
      rock[idx(L, x, y)] = border || rng.next() < 0.45 ? 1 : 0;
    }
    const at = (g, x, y) => (inside(L, x, y) ? g[idx(L, x, y)] : 1);
    for (let it = 0; it < 6; it++) {
      const next = new Uint8Array(N);
      for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
        if (x === 0 || y === 0 || x === cols - 1 || y === rows - 1) { next[idx(L, x, y)] = 1; continue; }
        let r1 = 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) r1 += at(rock, x + dx, y + dy);
        let wall = r1 >= 5;
        if (it < 3) {
          let r2 = 0;
          for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) r2 += at(rock, x + dx, y + dy);
          if (r2 <= 2) wall = true;
        }
        next[idx(L, x, y)] = wall ? 1 : 0;
      }
      rock = next;
    }
    for (let i = 0; i < N; i++) L.cells[i] = rock[i] ? ROCK : ROOM;
    fixSaddles(L);
    // Regions: drop the tiny ones, tunnel the rest together.
    let regions = labelRegions(L);
    for (const reg of regions) if (reg.length < 12) for (const c of reg) L.cells[c] = ROCK;
    regions = labelRegions(L);
    while (regions.length > 1) {
      tunnel(L, rng, regions[0]);
      fixSaddles(L);
      regions = labelRegions(L);
    }
    const floor = regions[0]?.length ?? 0;
    if (floor >= N * 0.28) break;
  }

  // Chambers: distance-transform peaks, spaced apart, each floor cell joins the nearest (geodesic).
  const dist = new Int32Array(N).fill(-1);
  const q = [];
  for (let i = 0; i < N; i++) if (L.cells[i] === ROCK) { dist[i] = 0; q.push(i); }
  for (let h = 0; h < q.length; h++) {
    const c = q[h];
    const x = c % cols;
    const y = (c / cols) | 0;
    for (const [dx, dy] of DIRS) {
      const nx = x + dx;
      const ny = y + dy;
      if (!inside(L, nx, ny)) continue;
      const ni = idx(L, nx, ny);
      if (dist[ni] < 0) { dist[ni] = dist[c] + 1; q.push(ni); }
    }
  }
  const cand = [];
  for (let i = 0; i < N; i++) if (dist[i] >= 2) cand.push(i);
  const tie = new Float64Array(N);
  for (const i of cand) tie[i] = rng.next();
  cand.sort((a, b) => dist[b] - dist[a] || tie[a] - tie[b]);
  const R2 = D.chamber * D.chamber;
  const centers = [];
  for (const c of cand) {
    const x = c % cols;
    const y = (c / cols) | 0;
    if (centers.some((o) => (o.x - x) ** 2 + (o.y - y) ** 2 < R2)) continue;
    centers.push({ x, y });
    if (centers.length >= 40) break;
  }
  if (!centers.length) {
    const first = L.cells.findIndex((v) => v !== ROCK);
    centers.push({ x: first % cols, y: (first / cols) | 0 });
  }
  assignChambers(L, centers);
  // Merge chambers smaller than 8 cells into their neighbours.
  const counts = new Int32Array(centers.length);
  for (let i = 0; i < N; i++) if (L.room[i] >= 0) counts[L.room[i]]++;
  const kept = centers.filter((_, i) => counts[i] >= 8);
  if (kept.length && kept.length < centers.length) assignChambers(L, kept);
  const list = kept.length ? kept : centers;
  L.rooms = list.map((c, i) => {
    let x0 = cols, y0 = rows, x1 = 0, y1 = 0, area = 0;
    for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
      if (L.room[idx(L, x, y)] !== i) continue;
      area++;
      if (x < x0) x0 = x;
      if (y < y0) y0 = y;
      if (x > x1) x1 = x;
      if (y > y1) y1 = y;
    }
    return { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1, cx: c.x + 0.5, cy: c.y + 0.5, area, doors: [] };
  });
}

/** Turn diagonal-only contacts into proper openings (keeps 4- and 8-connectivity equal). */
function fixSaddles(L) {
  const { cols, rows } = L;
  for (let pass = 0; pass < 3; pass++) {
    let changed = false;
    for (let y = 0; y < rows - 1; y++) for (let x = 0; x < cols - 1; x++) {
      const a = L.cells[idx(L, x, y)] !== ROCK;
      const b = L.cells[idx(L, x + 1, y)] !== ROCK;
      const c = L.cells[idx(L, x, y + 1)] !== ROCK;
      const d = L.cells[idx(L, x + 1, y + 1)] !== ROCK;
      if (a === d && b === c && a !== b) {
        // Open one of the two rock cells (never the border).
        const opts = a ? [[x + 1, y], [x, y + 1]] : [[x, y], [x + 1, y + 1]];
        const [ox, oy] = opts.find(([px, py]) => px > 0 && py > 0 && px < cols - 1 && py < rows - 1) ?? opts[0];
        if (ox > 0 && oy > 0 && ox < cols - 1 && oy < rows - 1) {
          L.cells[idx(L, ox, oy)] = ROOM;
          changed = true;
        }
      }
    }
    if (!changed) break;
  }
}

function labelRegions(L) {
  const { cols, rows } = L;
  const N = cols * rows;
  const lab = new Int32Array(N).fill(-1);
  const regions = [];
  for (let s = 0; s < N; s++) {
    if (L.cells[s] === ROCK || lab[s] >= 0) continue;
    const reg = [s];
    lab[s] = regions.length;
    for (let h = 0; h < reg.length; h++) {
      const c = reg[h];
      const x = c % cols;
      const y = (c / cols) | 0;
      for (const [dx, dy] of DIRS) {
        if (!isFloor(L, x + dx, y + dy)) continue;
        const ni = idx(L, x + dx, y + dy);
        if (lab[ni] < 0) { lab[ni] = regions.length; reg.push(ni); }
      }
    }
    regions.push(reg);
  }
  regions.sort((a, b) => b.length - a.length || a[0] - b[0]);
  return regions;
}

/** BFS from the main region through rock to the nearest other floor; carve the path (sometimes 2 wide). */
function tunnel(L, rng, main) {
  const { cols, rows } = L;
  const N = cols * rows;
  const prev = new Int32Array(N).fill(-2);
  const inMain = new Uint8Array(N);
  const q = [];
  for (const c of main) { inMain[c] = 1; prev[c] = -1; q.push(c); }
  for (let h = 0; h < q.length; h++) {
    const c = q[h];
    const x = c % cols;
    const y = (c / cols) | 0;
    for (const [dx, dy] of DIRS) {
      const nx = x + dx;
      const ny = y + dy;
      if (nx < 1 || ny < 1 || nx > cols - 2 || ny > rows - 2) continue;
      const ni = idx(L, nx, ny);
      if (prev[ni] !== -2) continue;
      prev[ni] = c;
      if (L.cells[ni] !== ROCK && !inMain[ni]) {
        for (let p = prev[ni]; p >= 0 && !inMain[p]; p = prev[p]) {
          L.cells[p] = ROOM;
          if (rng.chance(0.45)) {
            const px = p % cols;
            const py = (p / cols) | 0;
            const [ex, ey] = DIRS[rng.int(0, 3)];
            if (px + ex > 0 && py + ey > 0 && px + ex < cols - 1 && py + ey < rows - 1) L.cells[idx(L, px + ex, py + ey)] = ROOM;
          }
        }
        return;
      }
      q.push(ni);
    }
  }
}

function assignChambers(L, centers) {
  const { cols } = L;
  L.room.fill(-1);
  const q = [];
  centers.forEach((c, i) => {
    const s = idx(L, c.x, c.y);
    L.room[s] = i;
    q.push(s);
  });
  for (let h = 0; h < q.length; h++) {
    const c = q[h];
    const x = c % cols;
    const y = (c / cols) | 0;
    for (const [dx, dy] of DIRS) {
      if (!isFloor(L, x + dx, y + dy)) continue;
      const ni = idx(L, x + dx, y + dy);
      if (L.room[ni] < 0) { L.room[ni] = L.room[c]; q.push(ni); }
    }
  }
}

// ------------------------------------------------------------------ numbering

/** Entrance near a random map edge; rooms numbered by walking distance; the farthest is the exit. */
function numberRooms(L, rng) {
  const { cols, rows } = L;
  if (!L.rooms.length) return;
  const edge = rng.int(0, 3);
  const edgeDist = (r) => [r.y, cols - (r.x + r.w), rows - (r.y + r.h), r.x][edge] * 4 + Math.abs((edge % 2 ? r.cy - rows / 2 : r.cx - cols / 2));
  let entrance = 0;
  L.rooms.forEach((r, i) => { if (edgeDist(r) < edgeDist(L.rooms[entrance])) entrance = i; });
  // BFS over floor from the entrance: first time each room is reached = its distance.
  const N = cols * rows;
  const dist = new Int32Array(N).fill(-1);
  const startRoom = L.rooms[entrance];
  const s = cellOfRoom(L, entrance, startRoom);
  const q = [s];
  dist[s] = 0;
  const firstSeen = new Int32Array(L.rooms.length).fill(-1);
  for (let h = 0; h < q.length; h++) {
    const c = q[h];
    const r = L.room[c];
    if (r >= 0 && firstSeen[r] < 0) firstSeen[r] = dist[c];
    const x = c % cols;
    const y = (c / cols) | 0;
    for (const [dx, dy] of DIRS) {
      if (!isFloor(L, x + dx, y + dy)) continue;
      const ni = idx(L, x + dx, y + dy);
      if (dist[ni] < 0) { dist[ni] = dist[c] + 1; q.push(ni); }
    }
  }
  const order = L.rooms.map((_, i) => i).sort((a, b) => (a === entrance ? -1 : b === entrance ? 1 : firstSeen[a] - firstSeen[b] || a - b));
  const newIndex = new Int32Array(L.rooms.length);
  order.forEach((old, i) => { newIndex[old] = i; });
  L.rooms = order.map((old, i) => ({ n: i + 1, ...L.rooms[old], role: 'room', dist: firstSeen[old] }));
  for (let i = 0; i < N; i++) if (L.room[i] >= 0) L.room[i] = newIndex[L.room[i]];
  for (const d of L.doors) {
    d.room = newIndex[d.room];
    d.rooms = [L.rooms[d.room].n];
  }
  for (const r of L.rooms) r.doors = r.doors.slice().sort((a, b) => a - b);
  L.rooms[0].role = 'entrance';
  if (L.rooms.length > 1) {
    let far = 1;
    for (let i = 1; i < L.rooms.length; i++) if (L.rooms[i].dist > L.rooms[far].dist) far = i;
    L.rooms[far].role = 'exit';
  }
  // A door between a corridor and a room also records which rooms the corridor leads to (filled by the server text).
}

function cellOfRoom(L, i, r) {
  const c = idx(L, Math.floor(r.cx), Math.floor(r.cy));
  if (L.room[c] === i) return c;
  for (let k = 0; k < L.room.length; k++) if (L.room[k] === i) return k;
  return c;
}

// ------------------------------------------------------------------ stairs & props

/** Cells of room i adjacent to a door (must stay clear). */
function blockedNearDoors(L) {
  const { cols } = L;
  const blocked = new Uint8Array(L.cells.length);
  for (const d of L.doors) {
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const x = d.x + dx;
      const y = d.y + dy;
      if (inside(L, x, y)) blocked[y * cols + x] = 1;
    }
    // One more cell straight into the room.
    const [nx, ny] = SIDES[d.side ?? 'N'];
    for (let k = 1; k <= 2; k++) {
      const x = d.x - nx * k;
      const y = d.y - ny * k;
      if (inside(L, x, y)) blocked[y * cols + x] = 1;
    }
  }
  return blocked;
}

function roomCells(L, i) {
  const out = [];
  const r = L.rooms[i];
  for (let y = r.y; y < r.y + r.h; y++) for (let x = r.x; x < r.x + r.w; x++) if (L.room[idx(L, x, y)] === i) out.push([x, y]);
  return out;
}

const rockAt = (L, x, y) => !isFloor(L, x, y);

function placeStairs(L, rng) {
  if (!L.rooms.length) return;
  const used = (L.used = blockedNearDoors(L));
  const want = [[0, 'up']];
  const exit = L.rooms.findIndex((r) => r.role === 'exit');
  if (exit > 0) want.push([exit, 'down']);
  for (const [i, kind] of want) {
    const spots = [];
    for (const [x, y] of roomCells(L, i)) {
      // A 1 x 2 flight whose far end touches a wall: dir = way down (into the wall).
      for (const [dir, [dx, dy]] of Object.entries(SIDES)) {
        const x2 = x - dx;
        const y2 = y - dy;
        if (!rockAt(L, x + dx, y + dy)) continue;
        if (L.room[idx(L, x2, y2)] !== i || !isFloor(L, x2, y2)) continue;
        if (used[idx(L, x, y)] || used[idx(L, x2, y2)]) continue;
        // Keep the landing cell (in front) on the floor.
        if (!isFloor(L, x2 - dx, y2 - dy)) continue;
        spots.push({ x: Math.min(x, x2), y: Math.min(y, y2), w: dx ? 2 : 1, h: dy ? 2 : 1, dir, kind, room: L.rooms[i].n, cells: [[x, y], [x2, y2]] });
      }
    }
    if (!spots.length) continue;
    const s = spots[rng.int(0, spots.length - 1)];
    for (const [x, y] of s.cells) used[idx(L, x, y)] = 1;
    delete s.cells;
    L.stairs.push(s);
  }
}

const PROPS = {
  crypt: { wall: ['sarcophagus', 'urn', 'bones', 'coffin', 'candles', 'urn'], center: ['sarcophagus', 'altar', 'statue'], scatter: ['bones', 'rubble', 'candles', 'skull'], pillars: 0.55 },
  cave: { wall: ['boulder', 'stalagmite', 'mushrooms', 'crystal'], center: ['pool', 'boulder', 'stalagmite'], scatter: ['rubble', 'mushrooms', 'bones', 'stalagmite', 'puddle'], pillars: 0 },
  sewer: { wall: ['barrel', 'crate', 'grate', 'rubble', 'sack'], center: ['pool', 'grate'], scatter: ['rubble', 'puddle', 'bones', 'sack'], pillars: 0.35 },
  keep: { wall: ['crate', 'barrel', 'bookshelf', 'rubble', 'rack'], center: ['table', 'beam', 'brazier'], scatter: ['rubble', 'rubble', 'beam', 'moss', 'skull'], pillars: 0.5 },
  lab: { wall: ['bookshelf', 'bookshelf', 'workbench', 'crystal', 'cage'], center: ['runes', 'table', 'brazier'], scatter: ['crystal', 'papers', 'flask'], pillars: 0.3 },
};
const SIZE = {
  sarcophagus: [0.8, 1.7], coffin: [0.62, 1.4], altar: [1.5, 0.8], table: [1.5, 0.85], workbench: [1.6, 0.7], bookshelf: [1.8, 0.42],
  rack: [1.4, 0.36], crate: [0.7, 0.7], grate: [0.8, 0.8], cage: [0.85, 0.85], beam: [0.22, 1.9],
};

function placeProps(L, rng) {
  const { cols } = L;
  const P = PROPS[L.theme];
  const D = DENSITIES[L.density];
  const used = L.used ?? blockedNearDoors(L);
  const put = (k, x, y, extra = {}) => L.props.push({ k, x: round3(x), y: round3(y), w: 1, h: 1, r: 0, v: rng.int(0, 1000), ...extra });
  const free = (x, y) => isFloor(L, x, y) && !used[idx(L, x, y)];
  for (let i = 0; i < L.rooms.length; i++) {
    const r = L.rooms[i];
    const cells = roomCells(L, i);
    // Pillars in big rectangular rooms: a colonnade along the long sides.
    if (THEMES[L.theme].built && r.w >= 6 && r.h >= 6 && rng.chance(P.pillars)) {
      const wide = r.w >= r.h;
      const len = wide ? r.w : r.h;
      const step = len >= 10 ? 3 : 2;
      const start = 1 + ((len - 3) % step >> 1);
      for (let k = start; k <= len - 2; k += step) {
        for (const side of [1, (wide ? r.h : r.w) - 2]) {
          const x = wide ? r.x + k : r.x + side;
          const y = wide ? r.y + side : r.y + k;
          if (!free(x, y)) continue;
          put(L.theme === 'keep' && rng.chance(0.35) ? 'pillarBroken' : 'pillar', x + 0.5, y + 0.5);
          used[idx(L, x, y)] = 1;
        }
      }
    }
    const budget = Math.round(Math.max(1, (r.area / 9) * D.props) + rng.next() * 2);
    // A centre piece in roomier rooms (needs the 3 x 3 block around the centre).
    if (r.area >= 16 && rng.chance(0.6)) {
      const cx = Math.floor(r.cx);
      const cy = Math.floor(r.cy);
      let fits = true;
      for (let y = cy - 1; y <= cy + 1; y++) for (let x = cx - 1; x <= cx + 1; x++) if (!free(x, y) || L.room[idx(L, x, y)] !== i) fits = false;
      if (fits) {
        const k = rng.pick(P.center);
        const [sw, sh] = SIZE[k] ?? [1, 1];
        const rot = rng.chance(0.5);
        const extra = { w: sw, h: sh, r: rot ? 1 : 0 };
        if (k === 'pool' || k === 'runes') Object.assign(extra, { w: 2.5, h: 2.5, r: 0 });
        else if (k === 'boulder' || k === 'stalagmite' || k === 'brazier' || k === 'statue') Object.assign(extra, { w: 1, h: 1, r: 0 });
        put(k, cx + 0.5, cy + 0.5, extra);
        for (let y = cy - 1; y <= cy + 1; y++) for (let x = cx - 1; x <= cx + 1; x++) used[idx(L, x, y)] = 1;
      }
    }
    // Wall pieces: cells touching a wall, oriented along it.
    const wallCells = cells.filter(([x, y]) => free(x, y) && DIRS.some(([dx, dy]) => rockAt(L, x + dx, y + dy)));
    for (let n = 0; n < budget && wallCells.length; n++) {
      const [x, y] = wallCells.splice(rng.int(0, wallCells.length - 1), 1)[0];
      if (!free(x, y)) continue;
      const k = rng.pick(P.wall);
      const side = DIRS.find(([dx, dy]) => rockAt(L, x + dx, y + dy));
      const along = side[0] === 0; // wall is N or S: piece runs horizontally
      const [sw, sh] = SIZE[k] ?? [1, 1];
      // Size is canonical (w along the prop's own u axis, h along v); r = 1 is a quarter turn.
      // Shelves, racks, crates... run along the wall (long axis u); sarcophagi and coffins
      // (long axis v) sit head to the wall and reach into the room.
      const headIn = k === 'sarcophagus' || k === 'coffin';
      const r = headIn ? (along ? 0 : 1) : along ? 0 : 1;
      const long = headIn ? sh : sw;
      const depth = sh; // extent across the wall (v axis either way)
      let px = x + 0.5;
      let py = y + 0.5;
      if (long > 1.05) {
        // Needs a second cell: along the wall, or straight into the room for head-in pieces.
        const nx = headIn ? x - side[0] : x + (along ? 1 : 0);
        const ny = headIn ? y - side[1] : y + (along ? 0 : 1);
        if (!free(nx, ny) || L.room[idx(L, nx, ny)] !== i) continue;
        if (!headIn && !rockAt(L, nx + side[0], ny + side[1])) continue;
        if (!headIn) { px += along ? 0.5 : 0; py += along ? 0 : 0.5; }
        used[idx(L, nx, ny)] = 1;
      }
      // Push it against the wall (negative slack = centre moves into the room).
      const slack = 0.5 - depth / 2 - 0.04;
      px += side[0] * slack;
      py += side[1] * slack;
      put(k, px, py, { w: sw, h: sh, r, side: 'ESWN'[DIRS.indexOf(side)] });
      used[idx(L, x, y)] = 1;
    }
    // Small scattered things (do not block a cell).
    const scatter = Math.round(budget * 0.8);
    for (let n = 0; n < scatter; n++) {
      const [x, y] = cells[rng.int(0, cells.length - 1)];
      if (!free(x, y)) continue;
      put(rng.pick(P.scatter), x + 0.2 + rng.next() * 0.6, y + 0.2 + rng.next() * 0.6, { r: round3(rng.next() * 6.283) });
    }
    // Light sources.
    const lights = L.theme === 'cave' ? 0 : Math.max(1, Math.round(r.area / 30));
    const lit = cells.filter(([x, y]) => free(x, y) && DIRS.some(([dx, dy]) => rockAt(L, x + dx, y + dy)));
    for (let n = 0; n < lights && lit.length; n++) {
      const [x, y] = lit.splice(rng.int(0, lit.length - 1), 1)[0];
      const side = DIRS.find(([dx, dy]) => rockAt(L, x + dx, y + dy));
      put(L.theme === 'lab' ? 'lamp' : 'torch', x + 0.5 + side[0] * 0.42, y + 0.5 + side[1] * 0.42, { side: 'ESWN'[DIRS.indexOf(side)] });
    }
  }
  // Corridor debris.
  const corr = [];
  for (let i = 0; i < L.cells.length; i++) if (L.cells[i] === CORRIDOR && !used[i]) corr.push(i);
  const debris = Math.round(corr.length * 0.05 * D.props);
  for (let n = 0; n < debris && corr.length; n++) {
    const c = corr[rng.int(0, corr.length - 1)];
    const k = rng.pick(L.theme === 'sewer' ? ['rubble', 'sack', 'bones'] : L.theme === 'lab' ? ['papers', 'flask'] : ['rubble', 'bones', 'puddle']);
    put(k, (c % cols) + 0.3 + rng.next() * 0.4, ((c / cols) | 0) + 0.3 + rng.next() * 0.4, { r: round3(rng.next() * 6.283) });
  }
  delete L.used;
}

const round3 = (v) => Math.round(v * 1000) / 1000;

// ------------------------------------------------------------------ walls

/** Floor/rock outline (merged runs), door segments and the lighting wall list. */
function traceWalls(L) {
  const unit = THEMES[L.theme].built ? cellEdges(L) : marchingSquares(L);
  L.boundary = THEMES[L.theme].built ? mergeRuns(unit) : simplifyLoops(unit, 0.3);
  L.extra = [];
  const walls = L.boundary.map(([x1, y1, x2, y2]) => ({ x1, y1, x2, y2, t: 'wall' }));
  for (const d of L.doors) {
    if (d.type === 'arch') continue;
    if (d.type === 'secret') {
      // On the corridor side of the door cell: the room keeps a shallow niche.
      const [nx, ny] = SIDES[d.side];
      const seg = d.axis === 'h'
        ? [d.x, d.y + (ny > 0 ? 1 : 0), d.x + 1, d.y + (ny > 0 ? 1 : 0)]
        : [d.x + (nx > 0 ? 1 : 0), d.y, d.x + (nx > 0 ? 1 : 0), d.y + 1];
      L.extra.push(seg);
      walls.push({ x1: seg[0], y1: seg[1], x2: seg[2], y2: seg[3], t: 'secret', s: 'closed' });
      d.seg = seg;
      continue;
    }
    const seg = d.axis === 'h' ? [d.x, d.y + 0.5, d.x + 1, d.y + 0.5] : [d.x + 0.5, d.y, d.x + 0.5, d.y + 1];
    walls.push({ x1: seg[0], y1: seg[1], x2: seg[2], y2: seg[3], t: 'door', s: d.type === 'locked' ? 'locked' : 'closed' });
    d.seg = seg;
  }
  L.walls = walls;
}

function cellEdges(L) {
  const { cols, rows } = L;
  const segs = [];
  for (let y = 0; y <= rows; y++) for (let x = 0; x < cols; x++) {
    if (isFloor(L, x, y - 1) !== isFloor(L, x, y)) segs.push([x, y, x + 1, y]);
  }
  for (let x = 0; x <= cols; x++) for (let y = 0; y < rows; y++) {
    if (isFloor(L, x - 1, y) !== isFloor(L, x, y)) segs.push([x, y, x, y + 1]);
  }
  return segs;
}

/** Contour through the cell-centre lattice (45° chamfers at corners). */
function marchingSquares(L) {
  const { cols, rows } = L;
  const segs = [];
  const f = (x, y) => (isFloor(L, x, y) ? 1 : 0);
  for (let j = -1; j < rows; j++) for (let i = -1; i < cols; i++) {
    const tl = f(i, j);
    const tr = f(i + 1, j);
    const br = f(i + 1, j + 1);
    const bl = f(i, j + 1);
    const c = tl * 8 + tr * 4 + br * 2 + bl;
    if (c === 0 || c === 15) continue;
    const T = [i + 1, j + 0.5];
    const R = [i + 1.5, j + 1];
    const B = [i + 1, j + 1.5];
    const Lf = [i + 0.5, j + 1];
    const add = (p, q) => segs.push([p[0], p[1], q[0], q[1]]);
    switch (c) {
      case 1: case 14: add(Lf, B); break;
      case 2: case 13: add(B, R); break;
      case 3: case 12: add(Lf, R); break;
      case 4: case 11: add(T, R); break;
      case 6: case 9: add(T, B); break;
      case 7: case 8: add(Lf, T); break;
      case 5: add(Lf, T); add(B, R); break; // saddles (normally removed)
      case 10: add(T, R); add(Lf, B); break;
      default: break;
    }
  }
  return segs;
}

/** Merge touching collinear unit segments (horizontal / vertical / diagonal). */
function mergeRuns(segs) {
  const groups = new Map();
  for (const s of segs) {
    let [x1, y1, x2, y2] = s;
    if (x2 < x1 || (x2 === x1 && y2 < y1)) [x1, y1, x2, y2] = [x2, y2, x1, y1];
    const dx = Math.sign(x2 - x1);
    const dy = Math.sign(y2 - y1);
    const key = dy === 0 ? `h${y1}` : dx === 0 ? `v${x1}` : dy > 0 ? `d${y1 - x1}` : `a${y1 + x1}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push([x1, y1, x2, y2]);
  }
  const out = [];
  for (const list of groups.values()) {
    list.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let cur = list[0].slice();
    for (let k = 1; k < list.length; k++) {
      const s = list[k];
      if (s[0] === cur[2] && s[1] === cur[3]) { cur[2] = s[2]; cur[3] = s[3]; } else { out.push(cur); cur = s.slice(); }
    }
    out.push(cur);
  }
  out.sort((a, b) => a[1] - b[1] || a[0] - b[0] || a[3] - b[3] || a[2] - b[2]);
  return out;
}

/** Chain unit segments into closed loops and Douglas–Peucker them (caves). */
function simplifyLoops(segs, tol) {
  const key = (x, y) => `${x * 2},${y * 2}`;
  const adj = new Map();
  segs.forEach((s, i) => {
    for (const k of [key(s[0], s[1]), key(s[2], s[3])]) {
      if (!adj.has(k)) adj.set(k, []);
      adj.get(k).push(i);
    }
  });
  const used = new Uint8Array(segs.length);
  const out = [];
  for (let s0 = 0; s0 < segs.length; s0++) {
    if (used[s0]) continue;
    // Walk a chain (closed loop when every vertex has degree 2).
    const pts = [[segs[s0][0], segs[s0][1]]];
    let cur = s0;
    let px = segs[s0][2];
    let py = segs[s0][3];
    used[s0] = 1;
    pts.push([px, py]);
    for (;;) {
      const next = (adj.get(key(px, py)) ?? []).find((i) => !used[i]);
      if (next === undefined) break;
      used[next] = 1;
      const s = segs[next];
      if (s[0] === px && s[1] === py) { px = s[2]; py = s[3]; } else { px = s[0]; py = s[1]; }
      pts.push([px, py]);
      cur = next;
    }
    void cur;
    const closed = pts.length > 3 && pts[0][0] === pts[pts.length - 1][0] && pts[0][1] === pts[pts.length - 1][1];
    let simple;
    if (closed) {
      // Split the loop at its farthest point from the start so DP keeps the shape.
      pts.pop();
      let far = 0;
      let fd = -1;
      for (let i = 0; i < pts.length; i++) {
        const d = (pts[i][0] - pts[0][0]) ** 2 + (pts[i][1] - pts[0][1]) ** 2;
        if (d > fd) { fd = d; far = i; }
      }
      const a = douglasPeucker(pts.slice(0, far + 1), tol);
      const b = douglasPeucker([...pts.slice(far), pts[0]], tol);
      simple = [...a, ...b.slice(1)];
    } else simple = douglasPeucker(pts, tol);
    for (let i = 0; i + 1 < simple.length; i++) out.push([round3(simple[i][0]), round3(simple[i][1]), round3(simple[i + 1][0]), round3(simple[i + 1][1])]);
  }
  return out;
}

function douglasPeucker(pts, tol) {
  if (pts.length < 3) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  const tol2 = tol * tol;
  while (stack.length) {
    const [a, b] = stack.pop();
    const [ax, ay] = pts[a];
    const [bx, by] = pts[b];
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let best = -1;
    let bd = tol2;
    for (let i = a + 1; i < b; i++) {
      const [px, py] = pts[i];
      let d;
      if (len2 === 0) d = (px - ax) ** 2 + (py - ay) ** 2;
      else {
        const cr = dx * (py - ay) - dy * (px - ax);
        d = (cr * cr) / len2;
      }
      if (d > bd) { bd = d; best = i; }
    }
    if (best >= 0) {
      keep[best] = 1;
      stack.push([a, best], [best, b]);
    }
  }
  return pts.filter((_, i) => keep[i]);
}

// ------------------------------------------------------------------ queries

/** Is every room reachable from the entrance over floor cells (4-connected)? Returns unreachable room numbers. */
export function unreachableRooms(L) {
  const { cols, rows } = L;
  if (!L.rooms.length) return [];
  const seen = new Uint8Array(cols * rows);
  const s = cellOfRoom(L, 0, L.rooms[0]);
  const q = [s];
  seen[s] = 1;
  for (let h = 0; h < q.length; h++) {
    const c = q[h];
    const x = c % cols;
    const y = (c / cols) | 0;
    for (const [dx, dy] of DIRS) {
      if (!isFloor(L, x + dx, y + dy)) continue;
      const ni = idx(L, x + dx, y + dy);
      if (!seen[ni]) { seen[ni] = 1; q.push(ni); }
    }
  }
  const out = [];
  L.rooms.forEach((r, i) => { if (!seen[cellOfRoom(L, i, r)]) out.push(r.n); });
  return out;
}

/** Small JSON-safe summary for the client (no typed arrays). */
export function summarize(L) {
  return {
    v: L.v, seed: L.seed, theme: L.theme, size: L.size, density: L.density, cols: L.cols, rows: L.rows,
    rooms: L.rooms.map((r) => ({ n: r.n, x: r.x, y: r.y, w: r.w, h: r.h, cx: r.cx, cy: r.cy, area: r.area, role: r.role })),
    doors: L.doors.length, walls: L.walls.length, props: L.props.length, stairs: L.stairs.length,
  };
}
