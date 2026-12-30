// F-035 Hex & gridless modes: shared geometry (public/js/modules/hex-geometry.js),
// the modules that use it (measure, combat, packs, encounter) and the server
// side (map:grid validation, backward compatibility, spawn layout, backup).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import { spawnPositions } from '../server/modules/compendium/index.js';
import {
  GRID_TYPES, gridType, isHex, isGridless, hexRound, pixelToHex, hexToPixel, hexCorners, hexDistance, hexesInRange,
  hexKey, nearestHexVertex, snapDelta, normalizeOffset, snapTokenCenter, tokenHexes, hexSpawnPositions,
  forEachHexInRect, traceHexGrid, hexGridFromBox, fitHexes, resizeAround, cellWord,
} from '../public/js/modules/hex-geometry.js';
import { measurePath, affectedCells, snapOrigin, snapToCellCenter, snapToCorner } from '../public/js/modules/measure-geometry.js';
import { tokenInTemplate } from '../public/js/modules/combat-rules.js';
import { placement, transformPrefab, snapToGrid } from '../public/js/modules/packs-logic.js';
import { formation } from '../public/js/modules/encounter-math.js';

const quiet = { log() {}, info() {}, warn() {}, error() {} };
const HEX_TYPES = ['hex-pointy', 'hex-flat'];
const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;
const samePoint = (p, q, eps = 1e-6) => near(p.x, q.x, eps) && near(p.y, q.y, eps);
const grids = () =>
  HEX_TYPES.flatMap((type) => [
    { type, size: 70, offsetX: 0, offsetY: 0 },
    { type, size: 53.37, offsetX: 12.5, offsetY: -31.25 },
  ]);

// ------------------------------------------------------------- hex maths
test('grid types: defaults and unknown values are square (backward compatible)', () => {
  assert.deepEqual([...GRID_TYPES], ['square', 'hex-pointy', 'hex-flat', 'none']);
  assert.equal(gridType({}), 'square');
  assert.equal(gridType(null), 'square');
  assert.equal(gridType({ type: 'octagon' }), 'square');
  assert.equal(isHex({ type: 'hex-flat' }), true);
  assert.equal(isGridless({ type: 'none' }), true);
  assert.equal(cellWord({ type: 'hex-pointy' }, 2), 'hexes');
  assert.equal(cellWord({}, 1), 'square');
});

test('hex: pixel <-> axial round-trips, also near the edges, for both orientations', () => {
  for (const g of grids()) {
    const R = g.size / Math.sqrt(3);
    for (let q = -6; q <= 6; q++) {
      for (let r = -6; r <= 6; r++) {
        const c = hexToPixel(g, q, r);
        assert.deepEqual(pixelToHex(g, c.x, c.y), { q, r });
        // Any point well inside the hex (inscribed circle) maps back to it.
        for (let k = 0; k < 6; k++) {
          const a = (k * Math.PI) / 3 + 0.2;
          assert.deepEqual(pixelToHex(g, c.x + Math.cos(a) * R * 0.8, c.y + Math.sin(a) * R * 0.8), { q, r }, `${g.type} ${q},${r}`);
        }
        // Corners are R from the centre, neighbours `size` apart.
        for (const p of hexCorners(g, q, r)) assert.ok(near(Math.hypot(p.x - c.x, p.y - c.y), R, 1e-9));
      }
    }
    const a = hexToPixel(g, 0, 0);
    for (const [q, r] of [[1, 0], [0, 1], [-1, 1]]) {
      const b = hexToPixel(g, q, r);
      assert.ok(near(Math.hypot(b.x - a.x, b.y - a.y), g.size, 1e-9));
    }
  }
  // Pointy: rows are horizontal (same y along q); flat: columns are vertical.
  const p = { type: 'hex-pointy', size: 60, offsetX: 0, offsetY: 0 };
  assert.equal(hexToPixel(p, 3, 0).y, hexToPixel(p, 0, 0).y);
  const f = { type: 'hex-flat', size: 60, offsetX: 0, offsetY: 0 };
  assert.equal(hexToPixel(f, 3, 0).x, hexToPixel(f, 0, 0).x);
  // Offset = top-left of hex (0,0)'s bounding box.
  const c = hexToPixel({ type: 'hex-pointy', size: 60, offsetX: 10, offsetY: 20 }, 0, 0);
  assert.ok(samePoint(c, { x: 40, y: 20 + 60 / Math.sqrt(3) }));
  assert.deepEqual(hexRound(-0.2, 0.1), { q: 0, r: 0 });
});

test('hex: distance and ranges', () => {
  assert.equal(hexDistance({ q: 0, r: 0 }, { q: 3, r: 0 }), 3);
  assert.equal(hexDistance({ q: 0, r: 0 }, { q: 2, r: -3 }), 3);
  assert.equal(hexDistance({ q: -2, r: 1 }, { q: 2, r: -1 }), 4);
  assert.deepEqual([0, 1, 2, 3].map((n) => hexesInRange({ q: 5, r: -2 }, n).length), [1, 7, 19, 37]);
  for (const h of hexesInRange({ q: 0, r: 0 }, 3)) assert.ok(hexDistance(h, { q: 0, r: 0 }) <= 3);
});

test('hex: offsets normalise to one lattice period without moving the lattice', () => {
  for (const g of grids()) {
    for (const [ox, oy] of [[0, 0], [399, -400], [-123.4, 77.7], [g.size * 3, g.size * 7]]) {
      const raw = { ...g, offsetX: ox, offsetY: oy };
      const n = { ...raw, ...normalizeOffset(raw) };
      const c = hexToPixel(raw, 2, -1);
      const back = hexToPixel(n, ...Object.values(pixelToHex(n, c.x, c.y)));
      assert.ok(samePoint(c, back, 0.02), `${g.type} ${ox},${oy}`); // offsets keep 2 decimals
      assert.ok(n.offsetX >= 0 && n.offsetX <= g.size && n.offsetY >= 0 && n.offsetY <= g.size);
    }
  }
  // Square: plain modulo, as gridcal always did.
  assert.deepEqual(normalizeOffset({ size: 50, offsetX: -10, offsetY: 120 }), { offsetX: 40, offsetY: 20 });
});

test('hex: snapDelta returns lattice vectors (centres stay centres), squares whole cells, gridless raw', () => {
  for (const g of grids()) {
    const c = hexToPixel(g, 1, 2);
    for (const [dx, dy] of [[0, 0], [40, 10], [-130, 75], [333, -280]]) {
      const d = snapDelta(dx, dy, g);
      const moved = { x: c.x + d.x, y: c.y + d.y };
      const h = pixelToHex(g, moved.x, moved.y);
      assert.ok(samePoint(moved, hexToPixel(g, h.q, h.r), 1e-6));
      assert.ok(Math.hypot(d.x - dx, d.y - dy) <= g.size / Math.sqrt(3) + 1e-9, 'nearest lattice vector');
    }
  }
  assert.deepEqual(snapDelta(80, -40, { size: 70 }), { x: 70, y: -70 });
  assert.deepEqual(snapDelta(13, 17, { type: 'none', size: 70 }), { x: 13, y: 17 });
});

// ------------------------------------------------------------ snapping
test('tokens: square snapping is unchanged; hex sizes snap to centres/corners; gridless is free', () => {
  // The exact pre-F-035 formula (tokens/sheetlink/compendium/encounter all used it).
  const legacy = (x, y, cells, g) => {
    const r = (cells * g.size) / 2;
    const step = cells < 1 ? g.size * cells : g.size;
    return { x: Math.round((x - r - g.offsetX) / step) * step + g.offsetX + r, y: Math.round((y - r - g.offsetY) / step) * step + g.offsetY + r };
  };
  const sq = { size: 64.5, offsetX: 7.25, offsetY: -3 };
  for (const cells of [0.5, 1, 2, 3, 4]) {
    for (const [x, y] of [[0, 0], [101, 333], [-77.7, 12.3]]) {
      assert.deepEqual(snapTokenCenter(x, y, cells, sq), legacy(x, y, cells, sq));
      assert.deepEqual(snapTokenCenter(x, y, cells, { ...sq, type: 'square' }), legacy(x, y, cells, sq));
    }
  }
  assert.deepEqual(snapTokenCenter(12.3, 45.6, 2, { type: 'none', size: 70 }), { x: 12.3, y: 45.6 });

  for (const g of grids()) {
    // Medium, huge (and tiny) land on hex centres.
    for (const cells of [0.5, 1, 3]) {
      const p = snapTokenCenter(123, 456, cells, g);
      const h = pixelToHex(g, p.x, p.y);
      assert.ok(samePoint(p, hexToPixel(g, h.q, h.r)), `${g.type} size ${cells}`);
    }
    // Large and gargantuan land on hex corners.
    for (const cells of [2, 4]) {
      const p = snapTokenCenter(123, 456, cells, g);
      const h = pixelToHex(g, p.x + 0.01, p.y + 0.01);
      const corners = [h, ...hexesInRange(h, 1)].flatMap((k) => hexCorners(g, k.q, k.r));
      assert.ok(corners.some((c) => samePoint(c, p)), `${g.type} size ${cells}`);
    }
    // Footprints: medium 1 hex, large = 3-hex cluster, huge 7, gargantuan 12.
    for (const [cells, n] of [[0.5, 1], [1, 1], [2, 3], [3, 7], [4, 12]]) {
      const p = snapTokenCenter(400, -250, cells, g);
      assert.equal(tokenHexes(g, p.x, p.y, cells).length, n, `${g.type} size ${cells}`);
    }
    // The 3 hexes of a large token touch each other.
    const p = snapTokenCenter(0, 0, 2, g);
    const [a, b, c] = tokenHexes(g, p.x, p.y, 2);
    assert.deepEqual([hexDistance(a, b), hexDistance(b, c), hexDistance(a, c)], [1, 1, 1]);
  }
});

test('spawn: hex packs never overlap, start at the anchor and move with lattice vectors', () => {
  for (const g of grids()) {
    for (const [cells, count] of [[1, 1], [1, 7], [1, 20], [2, 5], [3, 4], [4, 3], [0.5, 6]]) {
      const anchor = snapTokenCenter(300, 300, cells, g);
      const pos = hexSpawnPositions(anchor.x, anchor.y, count, cells, g);
      assert.equal(pos.length, count);
      assert.ok(samePoint(pos[0], anchor), 'first token at the anchor');
      const used = new Set();
      for (const p of pos) {
        assert.ok(samePoint(p, snapTokenCenter(p.x, p.y, cells, g), 1e-6), 'on the lattice');
        for (const k of tokenHexes(g, p.x, p.y, cells).map(hexKey)) {
          assert.ok(!used.has(k), `${g.type} ${cells}x${count}: footprints overlap`);
          used.add(k);
        }
      }
      // Compact: 7 medium tokens are exactly a hex flower.
      if (cells === 1 && count === 7) {
        const c = pixelToHex(g, anchor.x, anchor.y);
        assert.ok(pos.every((p) => hexDistance(pixelToHex(g, p.x, p.y), c) <= 1));
      }
      // Translation by a lattice vector moves every position by it.
      const d = snapDelta(g.size * 4.2, g.size * -2.7, g);
      const moved = hexSpawnPositions(anchor.x + d.x, anchor.y + d.y, count, cells, g);
      moved.forEach((p, i) => assert.ok(samePoint(p, { x: pos[i].x + d.x, y: pos[i].y + d.y }, 1e-6)));
    }
  }
  // The compendium uses it on hex scenes and keeps its square block elsewhere.
  const sq = spawnPositions(100, 100, 4, 1, 70);
  assert.deepEqual(sq, [{ x: 100, y: 100 }, { x: 170, y: 100 }, { x: 100, y: 170 }, { x: 170, y: 170 }]);
  assert.deepEqual(spawnPositions(100, 100, 4, 1, 70, { type: 'square' }), sq);
  const hx = spawnPositions(35, 70 / Math.sqrt(3), 4, 1, 70, { type: 'hex-pointy', offsetX: 0, offsetY: 0 });
  assert.equal(new Set(hx.map((p) => hexKey(pixelToHex({ type: 'hex-pointy', size: 70 }, p.x, p.y)))).size, 4);
});

test('encounter formation on hex: groups never overlap and the ghost equals the spawn', () => {
  for (const g of grids()) {
    const grid = { ...g, snap: true };
    const groups = [{ cells: 1, count: 6 }, { cells: 2, count: 2 }, { cells: 3, count: 1 }, { cells: 1, count: 3 }];
    const blocks = formation(groups, 800, 600, g.size, grid);
    assert.equal(blocks.length, 4);
    const used = new Set();
    blocks.forEach((b, i) => {
      assert.equal(b.positions.length, groups[i].count);
      // The server spawns from the anchor: same positions as the ghost.
      const spawned = spawnPositions(b.x, b.y, b.count, b.cells, g.size, g);
      spawned.forEach((p, k) => assert.ok(samePoint(p, b.positions[k], 1e-6), `${g.type} group ${i}`));
      for (const p of b.positions) {
        for (const k of tokenHexes(g, p.x, p.y, b.cells).map(hexKey)) {
          assert.ok(!used.has(k), `${g.type}: groups overlap`);
          used.add(k);
        }
      }
    });
  }
  // Square formation still carries per-token positions (used by the ghost).
  const sq = formation([{ cells: 1, count: 4 }], 0, 0, 70, { size: 70, snap: true, offsetX: 0, offsetY: 0 });
  assert.deepEqual(sq[0].positions, spawnPositions(sq[0].x, sq[0].y, 4, 1, 70));
});

// --------------------------------------------------- ruler & templates
test('ruler: hex steps on hex grids, unchanged squares, straight feet when gridless', () => {
  const sq = { size: 70, offsetX: 0, offsetY: 0 };
  // Square 5e rule: 3 right + 2 down = 3 squares = 15 ft (unchanged).
  assert.equal(measurePath([{ x: 35, y: 35 }, { x: 245, y: 175 }], { grid: sq, feetPerSquare: 5, diagonal: '5' }).total, 15);
  for (const g of grids()) {
    const a = hexToPixel(g, 0, 0);
    const b = hexToPixel(g, 3, -1);
    const c = hexToPixel(g, -2, 4);
    for (const diagonal of ['5', '5105']) {
      const m = measurePath([a, b, c], { grid: g, feetPerSquare: 5, diagonal });
      assert.deepEqual(m.segments, [15, 25]);
      assert.equal(m.total, 40);
    }
    // Straight-line rule still available on hex.
    const e = measurePath([a, b], { grid: g, feetPerSquare: 5, diagonal: 'euclid' });
    assert.ok(near(e.total, (Math.hypot(b.x - a.x, b.y - a.y) / g.size) * 5, 1e-9));
  }
  // Gridless: scale = px per 5 ft, never cell counting (even with a grid rule chosen).
  const none = { type: 'none', size: 50, offsetX: 0, offsetY: 0 };
  assert.equal(measurePath([{ x: 0, y: 0 }, { x: 300, y: 400 }], { grid: none, feetPerSquare: 5, diagonal: '5' }).total, 50);
  assert.deepEqual(snapToCellCenter(12, 34, none), { x: 12, y: 34 });
  assert.deepEqual(snapOrigin('sphere', 12, 34, none, 20, 5), { x: 12, y: 34 });
});

test('templates on hex: sphere/cone/line/cube highlight the right hexes; gridless highlights none', () => {
  for (const g of grids()) {
    const o = hexToPixel(g, 0, 0);
    const centre = { q: 0, r: 0 };
    // Sphere 10 ft from a hex centre = the hexes within 2 steps (19).
    const sphere = affectedCells({ shape: 'sphere', x: o.x, y: o.y, size: 10, angle: 0 }, g, 5);
    assert.equal(sphere.length, 19);
    assert.ok(sphere.every((h) => hexDistance(h, centre) <= 2));
    // Origins stored rounded to 0.1 px (server) still give the full, symmetric ring.
    assert.equal(affectedCells({ shape: 'sphere', x: Math.round(o.x * 10) / 10 + 0.04, y: Math.round(o.y * 10) / 10 - 0.04, size: 10, angle: 0 }, g, 5).length, 19);
    // 5 ft sphere: the hex and its 6 neighbours.
    assert.equal(affectedCells({ shape: 'sphere', x: o.x, y: o.y, size: 5, angle: 0 }, g, 5).length, 7);
    // Line 30 ft along a row (pointy, angle 0) / column (flat, angle 90): exactly 6 hexes, origin excluded.
    const angle = g.type === 'hex-flat' ? 90 : 0;
    const line = affectedCells({ shape: 'line', x: o.x, y: o.y, size: 30, width: 5, angle }, g, 5);
    assert.equal(line.length, 6);
    assert.ok(!line.some((h) => h.q === 0 && h.r === 0));
    assert.deepEqual(line.map((h) => hexDistance(h, centre)).sort(), [1, 2, 3, 4, 5, 6]);
    // Cone 15 ft along the hex axis: 1 + 1 + 3 hexes (its area is ~5.2 hexes), never the origin.
    const cone = affectedCells({ shape: 'cone', x: o.x, y: o.y, size: 15, angle }, g, 5);
    assert.ok(!cone.some((h) => h.q === 0 && h.r === 0));
    assert.deepEqual([1, 2, 3].map((d) => cone.filter((h) => hexDistance(h, centre) === d).length), [1, 1, 3]);
    // Cube 15 ft centred on a hex: a compact patch around it.
    const cube = affectedCells({ shape: 'cube', x: o.x, y: o.y, size: 15, angle: 0 }, g, 5);
    assert.ok(cube.length >= 7 && cube.every((h) => hexDistance(h, centre) <= 2));
    // Origins snap onto the hex lattice.
    const l0 = snapOrigin('line', o.x + 9, o.y - 7, g, 30, 5);
    assert.ok(samePoint(l0, o));
    const corner = snapToCorner(o.x + 1, o.y - g.size / Math.sqrt(3) + 2, g);
    assert.ok(hexCorners(g, 0, 0).some((c) => samePoint(c, corner)));
  }
  assert.deepEqual(affectedCells({ shape: 'sphere', x: 0, y: 0, size: 20, angle: 0 }, { type: 'none', size: 70 }, 5), []);
  // Square grids still return { col, row } cells (unchanged).
  const sq = affectedCells({ shape: 'sphere', x: 70, y: 70, size: 5, angle: 0 }, { size: 70, offsetX: 0, offsetY: 0 }, 5);
  assert.deepEqual(sq.map((c) => `${c.col},${c.row}`).sort(), ['0,0', '0,1', '1,0', '1,1']);
});

test('combat: a large token on hex is hit when any of its 3 hexes is in the template', () => {
  const g = { type: 'hex-pointy', size: 70, offsetX: 0, offsetY: 0 };
  const big = snapTokenCenter(500, 500, 2, g);
  const [h0, h1, h2] = tokenHexes(g, big.x, big.y, 2);
  // A tiny sphere on one of the three hexes (not the token centre) catches it...
  for (const h of [h0, h1, h2]) {
    const c = hexToPixel(g, h.q, h.r);
    assert.equal(tokenInTemplate({ shape: 'sphere', x: c.x, y: c.y, size: 1, angle: 0 }, { x: big.x, y: big.y, size: 2 }, g, 5), true);
  }
  // ...but not a medium token standing on the vertex point alone.
  const c = hexToPixel(g, h0.q, h0.r);
  assert.equal(tokenInTemplate({ shape: 'sphere', x: c.x, y: c.y, size: 1, angle: 0 }, { x: big.x, y: big.y, size: 1 }, g, 5), false);
});

// ------------------------------------------------------- walls & stamping
test('walls: hex corners are wall snap points and drags keep walls on them', () => {
  for (const g of grids()) {
    const v = nearestHexVertex(g, 100, 100);
    const h = pixelToHex(g, v.x + 0.01, v.y);
    assert.ok([h, ...hexesInRange(h, 1)].some((k) => hexCorners(g, k.q, k.r).some((c) => samePoint(c, v))));
    const d = snapDelta(222, -111, g);
    const w = nearestHexVertex(g, v.x + d.x, v.y + d.y);
    assert.ok(samePoint(w, { x: v.x + d.x, y: v.y + d.y }, 1e-6), 'a dragged corner is still a corner');
  }
});

test('prefabs on hex: hex-centre anchor, 60° steps, tokens back on hex centres', () => {
  const g = { type: 'hex-pointy', size: 70, offsetX: 0, offsetY: 0 };
  const prefab = {
    cell: 70,
    tokens: [{ x: 70, y: 0, size: 1 }, { x: 35, y: 0, size: 2 }],
    walls: [{ x1: 0, y1: -40, x2: 70, y2: -40 }],
    templates: [{ x: 70, y: 0, angle: 10, shape: 'cone', size: 15 }],
    drawings: [],
    pins: [],
  };
  // Anchor = hex centre.
  const [ax, ay] = snapToGrid(103, 77, g);
  const h = pixelToHex(g, ax, ay);
  assert.ok(samePoint({ x: ax, y: ay }, hexToPixel(g, h.q, h.r)));
  for (let rot = 0; rot < 6; rot++) {
    const place = placement(prefab, { x: 103, y: 77, rot, grid: g, snap: true });
    assert.equal(place.step, 60);
    assert.equal(place.rot, rot);
    const out = transformPrefab(prefab, place);
    // A token one hex east of the anchor ends up on a neighbouring hex centre for every 60° turn.
    const t = out.tokens[0];
    const th = pixelToHex(g, t.x, t.y);
    assert.equal(hexDistance(th, h), 1);
    assert.ok(samePoint(t, hexToPixel(g, th.q, th.r), 0.051), 'rounded to 0.1 px');
    // The large token sits on a hex corner.
    const big = out.tokens[1];
    assert.ok(samePoint(big, snapTokenCenter(big.x, big.y, 2, g), 0.051));
    assert.equal(out.templates[0].angle, (10 + 60 * rot) % 360);
  }
  assert.equal(placement(prefab, { x: 0, y: 0, rot: 7, grid: g }).rot, 1);
  assert.equal(placement(prefab, { x: 0, y: 0, rot: -1, grid: g }).rot, 5);
  // Square scenes keep quarter turns and grid intersections.
  const sq = placement(prefab, { x: 103, y: 77, rot: 5, grid: { size: 70, offsetX: 0, offsetY: 0 }, snap: true });
  assert.deepEqual([sq.x, sq.y, sq.rot, sq.step], [70, 70, 1, undefined]);
  // Gridless: no snapping of the anchor.
  const free = placement(prefab, { x: 103, y: 77, rot: 0, grid: { type: 'none', size: 70 }, snap: true });
  assert.deepEqual([free.x, free.y], [103, 77]);
});

// ------------------------------------------------------- grid drawing & cal
test('grid layer: hex traces cover the rect, scale with area, and draw every edge once', () => {
  for (const g of grids()) {
    const rect = { x: 100, y: 50, w: 900, h: 700 };
    let hexes = 0;
    forEachHexInRect(g, rect, (q, r) => {
      hexes++;
      void q;
      void r;
    });
    // Roughly area / hex area, plus a margin ring; never wildly more.
    const hexArea = (Math.sqrt(3) / 2) * g.size * g.size;
    assert.ok(hexes >= (rect.w * rect.h) / hexArea && hexes < ((rect.w + 4 * g.size) * (rect.h + 4 * g.size)) / hexArea * 1.2, `${hexes}`);
    // Every hex whose centre is in the rect was visited.
    const visited = new Set();
    forEachHexInRect(g, rect, (q, r) => visited.add(`${q},${r}`));
    for (let x = rect.x; x <= rect.x + rect.w; x += g.size / 3) {
      for (let y = rect.y; y <= rect.y + rect.h; y += g.size / 3) assert.ok(visited.has(hexKey(pixelToHex(g, x, y))));
    }
    // No edge twice.
    const edges = new Map();
    let last = null;
    const key = (a, b) => [a, b].map((p) => `${Math.round(p.x * 100)},${Math.round(p.y * 100)}`).sort().join('|');
    traceHexGrid({ moveTo: (x, y) => (last = { x, y }), lineTo: (x, y) => { const k = key(last, { x, y }); edges.set(k, (edges.get(k) ?? 0) + 1); last = { x, y }; } }, g, rect);
    assert.ok([...edges.values()].every((n) => n === 1), 'duplicate edges');
  }
});

test('grid calibration: dragging over 3 hexes recovers size and offset', () => {
  for (const g of grids()) {
    const R = g.size / Math.sqrt(3);
    const c = hexToPixel(g, 4, 2);
    let box;
    let cols;
    let rows;
    if (g.type === 'hex-pointy') {
      // 3 hexes of one row: left flat side of the first to the right flat side of the third, point to point.
      box = { x0: c.x - g.size / 2, y0: c.y - R, x1: c.x + 2.5 * g.size, y1: c.y + R };
      [cols, rows] = [3, 1];
    } else {
      box = { x0: c.x - R, y0: c.y - g.size / 2, x1: c.x + R, y1: c.y + 2.5 * g.size };
      [cols, rows] = [1, 3];
    }
    const r = hexGridFromBox(box, cols, rows, g.type);
    assert.ok(near(r.size, g.size, 1e-9));
    assert.ok(r.mismatch < 1e-9);
    const fitted = { type: g.type, size: r.size, offsetX: r.offsetX, offsetY: r.offsetY };
    // The fitted lattice has a hex centre exactly where the map's hex is.
    const h = pixelToHex(fitted, c.x, c.y);
    assert.ok(samePoint(hexToPixel(fitted, h.q, h.r), c, 0.02));
    // Resizing keeps the hex under the view centre in place.
    const grown = { ...fitted, ...resizeAround(fitted, r.size + 5, c.x + 3, c.y - 2) };
    const gh = pixelToHex(grown, c.x, c.y);
    assert.ok(samePoint(hexToPixel(grown, gh.q, gh.r), c, 0.02));
    // A sloppy box reports a mismatch.
    assert.ok(hexGridFromBox({ ...box, y1: box.y1 + g.size, x1: box.x1 + (g.type === 'hex-flat' ? g.size : 0) }, cols, rows, g.type).mismatch > 0.1);
  }
  assert.equal(fitHexes(1050, 20, 'hex-pointy').size, Math.round((1050 / 20.5) * 100) / 100);
  assert.ok(fitHexes(1050, 20, 'hex-flat').size > 0);
});

// ------------------------------------------------------------- server
let srv;
let dataDir;
const clients = [];
before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-gridmodes-'));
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
const request = (socket, event, data = {}) => socket.timeout(4000).emitWithAck(event, data);
async function ok(socket, event, data) {
  const res = await request(socket, event, data);
  assert.equal(res.ok, true, `${event}: ${res.error}`);
  return res;
}
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
async function post(url, key, bytes, filename, type, fields = {}) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  form.append('file', new Blob([bytes], { type }), filename);
  const res = await fetch(`${srv.url}${url}`, { method: 'POST', headers: { 'X-Player-Key': key }, body: form });
  return { status: res.status, body: await res.json().catch(() => null) };
}
async function room() {
  const res = await fetch(`${srv.url}/api/rooms`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ roomName: 'Hexcrawl', playerName: 'DM' }) });
  const body = await res.json();
  const gm = await client();
  await ok(gm, 'room:join', { code: body.room.code, name: 'DM', key: body.key });
  return { code: body.room.code, key: body.key, gm };
}
const nextMapState = (socket) => new Promise((resolve) => socket.once('map:state', resolve));

test('server: map:grid stores a validated type per scene; old scenes stay square', async () => {
  const { code, key, gm } = await room();
  const up = await post(`/api/rooms/${code}/maps`, key, PNG, 'a.png', 'image/png', { name: 'Old', activate: 'true' });
  assert.equal(up.status, 201);
  let state = nextMapState(gm);
  await ok(gm, 'room:sync');
  assert.equal((await state).grid.type, 'square', 'default');

  assert.equal((await request(gm, 'map:grid', { type: 'octagon' })).ok, false);
  state = nextMapState(gm);
  await ok(gm, 'map:grid', { type: 'hex-flat', size: 60.5 });
  const s = await state;
  assert.equal(s.grid.type, 'hex-flat');
  assert.equal(s.grid.size, 60.5);
  // Other grid edits keep the type.
  state = nextMapState(gm);
  await ok(gm, 'map:grid', { opacity: 0.5 });
  assert.equal((await state).grid.type, 'hex-flat');

  // A player cannot change it.
  const p = await client();
  await ok(p, 'room:join', { code, name: 'Pia' });
  assert.equal((await request(p, 'map:grid', { type: 'none' })).ok, false);

  // A scene saved before F-035 (no type) reads as square.
  const second = await post(`/api/rooms/${code}/maps`, key, Buffer.concat([PNG, Buffer.from('b')]), 'b.png', 'image/png', { name: 'Legacy', activate: 'true' });
  const { rooms } = srv;
  if (rooms?.mutate) {
    rooms.mutate(code, 'maps', null, (st) => {
      const m = st.maps.find((x) => x.id === second.body.map.id);
      delete m.grid.type;
    });
    state = nextMapState(gm);
    await ok(gm, 'room:sync');
    assert.equal((await state).grid.type, 'square');
  }
});

test('server: compendium spawn packs a hex scene; backup keeps grid types', async () => {
  const { code, key, gm } = await room();
  await post(`/api/rooms/${code}/maps`, key, PNG, 'h.png', 'image/png', { name: 'Hexes', activate: 'true' });
  await ok(gm, 'map:grid', { type: 'hex-pointy', size: 70, offsetX: 0, offsetY: 0 });
  const g = { type: 'hex-pointy', size: 70, offsetX: 0, offsetY: 0 };
  const anchor = snapTokenCenter(500, 500, 1, g);
  const added = new Map();
  gm.on('token:added', (t) => added.set(t.id, t));
  const res = await ok(gm, 'compendium:spawn', { id: 'goblin', x: anchor.x, y: anchor.y, count: 7, layer: 'tokens' });
  for (let i = 0; i < 50 && res.tokens.some((t) => !added.has(t.id)); i++) await new Promise((r) => setTimeout(r, 20));
  const placed = res.tokens.map((t) => added.get(t.id));
  assert.ok(samePoint(placed[0], anchor), 'first goblin on the clicked hex');
  const hexes = placed.map((t) => pixelToHex(g, t.x, t.y));
  assert.equal(new Set(hexes.map(hexKey)).size, 7, 'no two goblins share a hex');
  for (const t of placed) assert.ok(samePoint(t, snapTokenCenter(t.x, t.y, 1, g), 1e-6));
  assert.ok(hexes.every((h) => hexDistance(h, hexes[0]) <= 1));

  // Second scene gridless, then export + import.
  await post(`/api/rooms/${code}/maps`, key, Buffer.concat([PNG, Buffer.from('n')]), 'n.png', 'image/png', { name: 'Theatre', activate: 'true' });
  await ok(gm, 'map:grid', { type: 'none', size: 55 });
  const exp = await fetch(`${srv.url}/api/rooms/${code}/backup`, { headers: { 'X-Player-Key': key } });
  assert.equal(exp.status, 200);
  const buf = Buffer.from(await exp.arrayBuffer());
  const imp = await post(`/api/rooms/${code}/backup/import`, key, buf, 'backup.zip', 'application/zip');
  assert.equal(imp.status, 201, JSON.stringify(imp.body));
  const gm2 = await client();
  await ok(gm2, 'room:join', { code: imp.body.room.code, name: 'DM', key: imp.body.key });
  const lib = new Promise((resolve) => gm2.once('map:library', resolve));
  await ok(gm2, 'room:sync');
  const maps = (await lib).maps;
  assert.deepEqual(maps.map((m) => [m.name, m.grid.type, m.grid.size]), [['Hexes', 'hex-pointy', 70], ['Theatre', 'none', 55]]);
});

test('backup import: missing or unknown grid types become square', async () => {
  const { registerBoardContributors } = await import('../server/modules/backup/contributors/board.js');
  const reg = {};
  registerBoardContributors((name, c) => (reg[name] = c));
  const state = {};
  const validate = await import('../server/core/validate.js');
  const ids = { set() {}, get: () => null };
  const ctx = { code: 'X', rooms: { setState: (_c, ns, v) => (state[ns] = v) }, validate, upload: async () => '/uploads/a.png', warn() {} };
  await reg.maps.import(ctx, { maps: [
    { id: 'm_a', name: 'Legacy', image: 'r', grid: { size: 70 } },
    { id: 'm_b', name: 'Weird', image: 'r', grid: { type: 'tri', size: 70 } },
    { id: 'm_c', name: 'Hex', image: 'r', grid: { type: 'hex-flat', size: 70 } },
  ] }, ids);
  assert.deepEqual(state.maps.maps.map((m) => m.grid.type), ['square', 'square', 'hex-flat']);
  assert.equal(state.maps.grid.type, 'square');
});
