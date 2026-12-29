// F-040 big-map performance: pure render-pipeline logic (culling, layer
// bands, cached-band reuse, mip levels / tiles, move coalescing) and the
// server-side checks that rapid token drags stay cheap.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  rectsIntersect,
  expandRect,
  intersectRect,
  circleInRect,
  boundsOfPoints,
  cullByRect,
  planBands,
  bandTouched,
  bandReuse,
  mipSizes,
  chooseLevel,
  tileGrid,
  createCoalescer,
  rollingStats,
} from '../public/js/core/perf-logic.js';

// ------------------------------------------------------------------ culling
test('culling: rectangles, circles, point bounds', () => {
  const view = { x: 0, y: 0, w: 100, h: 100 };
  assert.equal(rectsIntersect(view, { x: 50, y: 50, w: 10, h: 10 }), true);
  assert.equal(rectsIntersect(view, { x: 100, y: 100, w: 5, h: 5 }), true, 'touching corners count');
  assert.equal(rectsIntersect(view, { x: 101, y: 0, w: 5, h: 5 }), false);
  assert.equal(rectsIntersect(view, { x: -20, y: -20, w: 10, h: 10 }), false);
  assert.equal(rectsIntersect(view, { x: -50, y: -50, w: 300, h: 300 }), true, 'containing rect');

  assert.deepEqual(expandRect(view, 10), { x: -10, y: -10, w: 120, h: 120 });
  assert.deepEqual(expandRect({ x: 0, y: 0, w: 10, h: 4 }, -3), { x: 3, y: 2, w: 4, h: 0 }, 'shrinks down to the centre');

  assert.deepEqual(intersectRect(view, { x: 50, y: -10, w: 100, h: 30 }), { x: 50, y: 0, w: 50, h: 20 });
  assert.equal(intersectRect(view, { x: 200, y: 0, w: 5, h: 5 }), null);

  assert.equal(circleInRect(-5, 50, 10, view), true, 'a circle poking in from the left');
  assert.equal(circleInRect(-15, 50, 10, view), false);
  assert.equal(circleInRect(50, 115, 10, view), false);

  assert.deepEqual(boundsOfPoints([10, 20, 30, 5, 15, 40], 2), { x: 8, y: 3, w: 24, h: 39 });
  assert.deepEqual(boundsOfPoints([]), { x: 0, y: 0, w: 0, h: 0 });
});

test('culling: 300 tokens on an 8000 px map, zoomed in, keeps only the visible few', () => {
  let seed = 3;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const tokens = Array.from({ length: 300 }, (_, i) => ({ id: i, x: rnd() * 8000, y: rnd() * 8000, r: 50 }));
  const view = { x: 3000, y: 3000, w: 1600, h: 900 }; // 100 % zoom on a 1600x900 board
  const shown = cullByRect(tokens, view, (t) => ({ x: t.x - t.r, y: t.y - t.r, w: 2 * t.r, h: 2 * t.r }));
  const brute = tokens.filter((t) => t.x + t.r >= 3000 && t.x - t.r <= 4600 && t.y + t.r >= 3000 && t.y - t.r <= 3900);
  assert.deepEqual(shown.map((t) => t.id), brute.map((t) => t.id));
  assert.ok(shown.length < 20, `only a handful are drawn (${shown.length})`);
});

// ------------------------------------------------------------------- bands
test('bands: consecutive cached layers of one group share a band; groups and live layers split', () => {
  const L = (id, cache, deps) => ({ id, cache, deps });
  const bands = planBands([
    L('map', 'scene'),
    L('grid', 'scene'),
    L('fog', 'scene'),
    L('lighting', 'tokens', ['tokens']),
    L('tokens', 'tokens'),
    L('hp', 'tokens', ['tokens']),
    L('ruler'),
    L('ping'),
    L('legacy', true),
    L('legacy2', true),
  ]);
  assert.deepEqual(
    bands.map((b) => [b.cached, b.layers.map((l) => l.id)]),
    [
      [true, ['map', 'grid', 'fog']],
      [true, ['lighting', 'tokens', 'hp']],
      [false, ['ruler']],
      [false, ['ping']],
      [true, ['legacy', 'legacy2']],
    ]
  );
  const [scene, toks, ruler] = bands;
  assert.equal(bandTouched(scene, []), true, 'requestRender() with no ids touches everything');
  assert.equal(bandTouched(scene, ['tokens']), false, 'a token drag never re-bakes the map');
  assert.equal(bandTouched(toks, ['tokens']), true);
  assert.equal(bandTouched(toks, ['lighting']), true);
  assert.equal(bandTouched(ruler, ['tokens']), false);
  // deps: a layer that follows token positions is touched through them.
  assert.equal(bandTouched({ layers: [L('hp', 'x', ['tokens'])] }, ['tokens']), true);
  // A cached layer split by a live one in between gives two bands.
  assert.equal(planBands([L('a', 'scene'), L('b'), L('c', 'scene')]).length, 3);
});

test('bands: a baked band is copied while panning within the margin, stretched while zooming, re-baked otherwise', () => {
  const size = { w: 1600, h: 900 };
  const bake = { x: 100, y: 50, scale: 0.5, w: 1600, h: 900, margin: 320 };
  assert.equal(bandReuse(null, { x: 0, y: 0, scale: 1 }, size), 'bake');
  assert.equal(bandReuse(bake, { x: 100, y: 50, scale: 0.5 }, size), 'blit');
  assert.equal(bandReuse(bake, { x: 400, y: -250, scale: 0.5 }, size), 'blit', 'pan by 300 px stays inside the 320 px margin');
  assert.equal(bandReuse(bake, { x: 100 + 321, y: 50, scale: 0.5 }, size), 'bake', 'panned past the margin');
  assert.equal(bandReuse(bake, { x: 100, y: 50, scale: 0.5 }, { w: 1601, h: 900 }), 'bake', 'resized');
  // Zoom in about the viewport centre: still covered -> stretch for now.
  const zin = (k) => ({ scale: 0.5 * k, x: 800 - (800 - 100) * k, y: 450 - (450 - 50) * k });
  assert.equal(bandReuse(bake, zin(1.3), size), 'scaled');
  assert.equal(bandReuse(bake, zin(2.5), size), 'bake', 'too much stretching');
  // Zooming out shows area outside the bake once the margin is used up.
  assert.equal(bandReuse(bake, zin(0.8), size), 'scaled');
  assert.equal(bandReuse(bake, zin(0.5), size), 'bake');
});

// ------------------------------------------------------------- image levels
test('image levels: mip chain, level choice and tiles', () => {
  const levels = mipSizes(8000, 8000, 512);
  assert.deepEqual(levels.map((l) => l.w), [8000, 4000, 2000, 1000, 500].slice(0, levels.length));
  assert.equal(levels.at(-1).w >= 500, true);
  assert.deepEqual(mipSizes(1000, 300, 256).map((l) => [l.w, l.h]), [[1000, 300], [500, 150]]);
  assert.deepEqual(mipSizes(400, 400, 512).length, 1, 'small images get no levels');

  const widths = levels.map((l) => l.w);
  assert.equal(chooseLevel(widths, 900), 3, 'fit view (~900 device px) samples the 1000 px level');
  assert.equal(chooseLevel(widths, 1500), 2);
  assert.equal(chooseLevel(widths, 8000), 0, 'at 100% zoom: full size');
  assert.equal(chooseLevel(widths, 20000), 0);
  assert.equal(chooseLevel([8000, null, 2000], 900), 2, 'a level still being built is skipped');
  assert.equal(chooseLevel([8000, null, null], 900), 0);

  const tiles = tileGrid(8000, 5000, 2048);
  assert.equal(tiles.length, 4 * 3);
  assert.equal(tiles.reduce((a, t) => a + t.w * t.h, 0), 8000 * 5000, 'tiles cover the image exactly');
  assert.deepEqual(tiles.at(-1), { x: 6144, y: 4096, w: 1856, h: 904 });
});

// ---------------------------------------------------------------- coalescer
function fakeClock() {
  let t = 0;
  const timers = new Map();
  let id = 0;
  return {
    now: () => t,
    setTimer: (fn, ms) => (timers.set(++id, { fn, at: t + ms }), id),
    clearTimer: (k) => timers.delete(k),
    advance(ms) {
      const end = t + ms;
      for (;;) {
        const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > end) break;
        t = next[1].at;
        timers.delete(next[0]);
        next[1].fn();
      }
      t = end;
    },
  };
}

test('coalescer: first move goes out at once, bursts collapse to the newest, the last is never lost', () => {
  const clock = fakeClock();
  const sent = [];
  const c = createCoalescer({ interval: 50, send: (k, p) => sent.push([clock.now(), k, p.x]), ...clock });
  c.push('a', { x: 1 });
  assert.deepEqual(sent, [[0, 'a', 1]], 'leading edge');
  for (let i = 2; i <= 10; i++) {
    clock.advance(5);
    c.push('a', { x: i });
  }
  assert.equal(sent.length, 1, 'nothing else within the interval');
  clock.advance(10); // t = 55 -> 50 ms tick already fired with the newest value
  assert.deepEqual(sent[1], [50, 'a', 10]);
  clock.advance(200);
  assert.equal(sent.length, 2, 'quiet: no repeats');
  assert.equal(c.size, 0, 'slot freed after a quiet interval');

  // 60 Hz pointer moves for one second -> about 20 packets, ending on the final position.
  sent.length = 0;
  for (let i = 0; i < 60; i++) {
    c.push('a', { x: 100 + i });
    clock.advance(1000 / 60);
  }
  clock.advance(100);
  assert.ok(sent.length >= 19 && sent.length <= 22, `about 20 packets/s (${sent.length})`);
  assert.equal(sent.at(-1)[2], 159, 'the last position arrives');
});

test('coalescer: per-key slots, flush and drop', () => {
  const clock = fakeClock();
  const sent = [];
  const c = createCoalescer({ interval: 50, send: (k, p) => sent.push(`${k}:${p}`), ...clock });
  c.push('a', 1);
  c.push('b', 1);
  c.push('a', 2);
  c.push('b', 2);
  assert.deepEqual(sent, ['a:1', 'b:1'], 'tokens are throttled independently');
  assert.equal(c.pending('a'), 2);
  c.flush('a');
  assert.deepEqual(sent, ['a:1', 'b:1', 'a:2']);
  c.drop('b'); // e.g. the drag ended and the final move is sent with an ack instead
  clock.advance(500);
  assert.deepEqual(sent, ['a:1', 'b:1', 'a:2'], 'dropped update never goes out');
  assert.equal(c.size, 0);
});

test('rolling stats for the perf HUD', () => {
  assert.deepEqual(rollingStats([]), { mean: 0, p95: 0, max: 0 });
  const s = rollingStats(Array.from({ length: 100 }, (_, i) => i + 1));
  assert.equal(s.mean, 50.5);
  assert.equal(s.p95, 96);
  assert.equal(s.max, 100);
});
