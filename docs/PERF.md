# Board performance (F-040)

How the tabletop canvas stays fast on huge maps, how to measure it, and the
before/after numbers for the worst-case room.

## Worst-case room

`scripts/perf/seed.mjs` builds it on a fresh server:

- 8000 × 8000 JPEG map (3 MB), grid 100 px
- 300 tokens (a third with portraits, a few Large), every one with an HP bar
  visible to all and 0–3 condition badges
- fog with 41 revealed rectangles
- 500 walls (every 25th a door), lighting on, "dark", 8 player tokens with 60 ft vision
- 200 drawings (freehand, lines, rects, ellipses, text), 30 AoE templates, 20 journal pins
- dice3d, journal, combat, sheetlink and every other client module loaded as normal

## How it is measured

```
cd <scratch dir> && npm i playwright-core
node <repo>/scripts/perf/genmap.mjs                 # map.jpg + portraits
PORT=4790 node <repo>/scripts/perf/seed.mjs &       # server + seeded room -> info-4790.json
node <repo>/scripts/perf/bench.mjs 4790 gm after    # -> result-after-gm.json
node <repo>/scripts/perf/bench.mjs 4790 player after
PROFILE=1 node <repo>/scripts/perf/bench.mjs ...    # adds per-layer times
node <repo>/scripts/perf/mob.mjs 4790               # phone e2e for the touch follow-ups
```

Headless Chrome (Linux, software raster), viewport 1600 × 900 at DPR 1,
service workers blocked. Each scenario records:

- **render ms**: script time spent in `requestAnimationFrame` callbacks per frame (mean / p95);
- **ms/frame**: wall time divided by frames drawn. The CDP-driven scenarios
  (mouse pan, token drag, wheel) send about one input every 30 ms, so ~30 ms
  is the driver's ceiling, not the board's. The "in-page" pans move the view
  from inside a rAF loop and are capped by vsync (16.6 ms = 60 fps);
- **CPU**: main-thread busy time / wall time (CDP `Performance.TaskDuration`);
- **memory**: JS heap and the RSS of all Chrome processes after the run.

The baseline is the pre-F-040 render core (`board.js`, the map layer with a
40 px shadow blur on the whole image, an un-coalesced token sender and the
full list rebuild on select) running on a copy of the current tree.
Headless software raster is much slower than a laptop GPU, so read the
numbers as relative.

## Results

### GM view (sees every token, fog tinted, walls shown)

| Scenario | render ms before (mean / p95) | after | ms/frame before | after | CPU before | after |
|---|---|---|---|---|---|---|
| Pan (mouse), zoomed out to the whole map | 41.0 / 45.9 | **0.6 / 0.2** | 79.3 | 31.1 (driver bound) | 100 % | 33 % |
| Pan (in-page, 3 s), whole map | 38.5 / 45.9 | **0.13 / 0.2** | 73.3 (13.7 fps) | **16.6 (60 fps)** | 101 % | 52 % |
| Pan (mouse), 100 % zoom | 24.4 / 27.3 | **0.11 / 0.2** | 29.1 | 32.3 (driver bound) | 100 % | 30 % |
| Pan (in-page, 3 s), 100 % zoom | 23.9 / 26.2 | **0.13 / 0.2** | 28.7 (35 fps) | **16.6 (60 fps)** | 100 % | 52 % |
| Drag a token, 40 % zoom | 26.3 / 30.3 | **2.9 / 4.2** | 54.7 | 33.4 | 63 % | 30 % |
| Drag a token, whole map (300 tokens on screen) | 38.7 / 43.3 | **8.4 / 11.7** | 97.6 | 53.3 | 79 % | 61 % |
| Wheel zoom in and out (60 ticks) | 27.5 / 32.1 | 21.1 / 68.4 | 44.2 | 50.2 | 76 % | 55 % |
| Idle 5 s | 0 renders | 0 renders | – | – | 0 % | 0.1 % |
| Memory (JS heap / Chrome RSS) | 6.3 MB / 1520 MB | 6.9 MB / 1673 MB | | | | |

### Player view (vision darkness on, fog opaque, sees own tokens)

| Scenario | render ms before | after | ms/frame before | after | CPU before | after |
|---|---|---|---|---|---|---|
| Pan (in-page), whole map | 19.4 / 21.4 | **0.13 / 0.2** | 24.4 (41 fps) | **16.6 (60 fps)** | 100 % | 51 % |
| Pan (in-page), 100 % zoom | 21.8 / 24.1 | **0.12 / 0.2** | 28.3 (35 fps) | **16.6 (60 fps)** | 100 % | 51 % |
| Drag own token, 40 % zoom | 23.9 / 26.9 | **0.55 / 0.6** | 51.1 | 33.8 | 59 % | 25 % |
| Drag own token, whole map | 21.8 / 25.2 | **0.52 / 0.5** | 48.2 | 33.2 | 57 % | 22 % |
| Wheel zoom | 25.3 / 29.9 | 16.1 / 43.6 | 44.3 | 44.1 | 74 % | 51 % |
| Idle 5 s | 0 renders | 0 renders | – | – | 0 % | 0 % |
| Memory (JS heap / Chrome RSS) | 4.3 MB / 1235 MB | 4.9 MB / 1227 MB | | | | |

What the numbers say:

- **Panning** went from 24–41 ms of drawing per frame to about 0.1 ms: it is
  now a copy of two cached canvases, at 60 fps however much is on the map.
- **Dragging a token** costs 3–8 ms on the GM screen (the tokens band is
  redrawn, the map band is copied) and under 1 ms for players.
- **Idle** was already quiet and stays quiet: nothing redraws unless something
  changed, and no module keeps a rAF loop alive.
- **Zooming** is about 25 % cheaper on average, but its p95 is higher in this
  software-raster run. Mid-gesture the bands are stretched, and each time a
  stretch no longer covers the view they are re-baked. When the wheel stops,
  one full bake with the pan margin follows (about 60 ms here). On a GPU these
  bakes are a few ms. The settle delay is `ZOOM_SETTLE_MS` in `board.js`.
- **Memory**: +150 MB RSS for the GM, almost all of it the 8k map's mip
  levels (4000² + 2000² + ... ≈ 85 MB). Bands and sprites add about 45 MB.
  The JS heap is unchanged.

Per-layer bake cost with flushing (`PROFILE=1`, GM, whole map visible),
before → after: map 13 → 3 ms (mip level instead of the full 8k image,
shadow from a rect), fog 25 → 9 ms (mask mip levels), tokenstatus 58 → 8 ms
(sprites; the badge shadow was also 36 px wide because shadowBlur was given
in world units), tokens 16 → 12 ms (sprites).

## What changed

**Layer caching (core `board.js`).** A layer may declare
`cache: 'scene' | 'tokens' | true`. Consecutive layers with the same value
form a *band*, drawn into one offscreen canvas that covers the viewport plus
a margin (320 CSS px, 192 at DPR > 1.5):

- `scene` band: map, grid, measure templates, drawings, fog;
- `tokens` band: initiative halo, vision darkness, tokens, layer badges,
  combat targets, HP/conditions, sheet seals, walls/doors, journal pins;
- everything else (rulers, pings, tool overlays, dice) stays live, drawn every frame.

Panning inside the margin copies the bands. Zooming stretches them (up to
2×, 4× mid-gesture) and re-bakes them 140 ms after the last scale change.
Mid-gesture re-bakes skip the margin, so they cost no more than a live frame.
A band redraws only when `requestRender()` names one of its layers (or a
layer in its `deps`) or names nothing. A band invalidated three frames in a
row (an animation, a drag) is drawn live until it calms down, so caching
never adds a copy to a busy frame. Unknown ids, including
`requestRender` used as an event callback, invalidate everything. Hot paths
now name their layer: `tokens` (drag, glide, remote moves), `ping`,
`measure` (ruler), `measure-templates`, `fog-tools`, `lighting`,
`lighting-tool`, `layers`, `initiative`, `journal-pins`, `draw`.

**Viewport culling.** `board.visibleRect()` returns the band's area while
baking. Tokens, HP bars, the grid, map and fog draw only what is inside it,
and drawings already culled.

**Image levels and tiles.** When an image larger than 2048 px loads through
`board.image()`, the board builds halved copies off the main thread
(`createImageBitmap` with `resizeQuality: 'medium'`) down to 512 px. Any
level larger than 8192 px (a common GPU texture limit) is also split into
2048 px tiles. `board.drawImage(g, img, x, y, w, h)` picks the level that
matches the on-screen size and draws only the visible source rectangle, or
only the visible tiles. It also accepts an array of levels: fog builds
halved copies of its 4k mask. Levels are generated in the client, so there
is no server image library and no extra upload or storage. A server
pre-generation step would only save the first second after a map loads.

**Sprites.** `board.sprite(key, w, h, paint)` is a shared LRU cache of small
canvases (32 MB budget). Tokens cache their disk (shadow, portrait, rim) and
name label; tokenstatus caches each distinct HP bar and badge set. The key
holds the on-screen size, so zooming builds new sprites; mid-zoom
(`board.zooming`) they are skipped and drawn directly.

**Batched socket updates.** Token drags go through `createCoalescer`
(`perf-logic.js`). The first move is sent at once, later moves are merged
per token (newest wins) and sent at most every 50 ms, and the final
position is never lost: the old throttle dropped the last move before the
drop. On the receiving side, moves only set a target, and the glide
redraws just the tokens band once per frame.

**rAF discipline.** The board renders only on request, and pans no longer
invalidate anything. The perf HUD samples on a timer and never requests a
render. Idle CPU stays at about 0 %.

**Side lists.** Selecting a token used to rebuild the whole Tokens list (300
rows, each with an owner picker). It now moves the `active` class.

**Fixed along the way:** the map grid ignored its offset when drawing (lines
started at the map edge instead of at `offset + k·size`), and condition
badges used a world-unit shadow blur (very wide and slow when zoomed out).

## Perf HUD (dev only)

Add `?perf` (or `perf=1`) to the table URL, e.g.
`/table.html?room=ABC123&perf=1`. A small overlay (bottom left) shows:

- renders/s, and render time (mean / p95 / max of the last 120 renders);
- per-second band use: baked / copied / stretched / live;
- band and sprite memory, JS heap, token and DOM node counts;
- socket packets in/out per second (token moves separately), zoom and DPR.

"time layers" switches on `board.profile`: each layer's draw is timed,
including rasterising, because the canvas is flushed after every layer (this
slows rendering, use it only for diagnosis). "layer caching" turns bands off
for A/B comparisons. Without the parameter the module returns at once and
costs nothing.

## Tests

`test/perf.test.js` covers the pure logic in `public/js/core/perf-logic.js`:
rect/circle culling (including 300 tokens on an 8k map), band planning and
invalidation, the blit / stretch / re-bake decision, mip sizes and level
choice, tiles, the move coalescer (leading edge, bursts, trailing flush,
per-key slots, drop) and the HUD's rolling stats.

## Lighting server (QA P1)

Server CPU for vision scenes: the cost of one token move or wall edit, which
blocks the event loop for everyone in every room on the process.

### Scene and method

`scripts/perf/lighting-bench.js` starts a server in-process (temp data dir),
connects a GM and 6 players over real socket.io clients, and builds:

- 200 tokens: 12 heroes (2 per player, vision sources) + 188 GM NPCs, size 1, grid 70 px;
- 400 walls, either `scatter` (random 200–800 px walls on an 8000 px map, like
  `seed.mjs`: long sight lines, polygons of ~2500 vertices) or `dungeon`
  (10 × 10 rooms of 420 px with doorways);
- light `bright` (unlimited sight) or `dark` (60 ft darkvision); `--party`
  turns on party vision, so every player sees through all 12 heroes (the QA
  probe's case: 6 players × 12 sources).

Each scenario calls the socket handler through `rooms.invoke` and times the
synchronous handler (what blocks the loop), including the per-player
filtering and emits: player moves (a hero stepping around its spot; moves
refused by a wall are kept in the stats), a 40-step drag of one hero, GM NPC
moves, adding/removing one wall, toggling a door in a hero's room.

```
node --disable-warning=ExperimentalWarning scripts/perf/lighting-bench.js --n 200 --party
node ... --n 200                        # no party vision
node ... --n 200 --party --light dark
node ... --n 200 --layout dungeon --party
node ... --profile                      # + lighting-bench.cpuprofile (open in Chrome DevTools)
```

"Before" is the pre-fix lighting module and geometry run on a copy of the
same tree. Same machine, Node 25, n = 200 (40 for wall/door scenarios).

### Results (ms per call, mean / p95)

| Scenario | scatter, bright, party | scatter, bright | scatter, dark, party | dungeon, bright, party |
|---|---|---|---|---|
| Player move, before | 128.6 / 155.3 | 27.1 / 32.3 | 15.9 / 20.5 | 129.4 / 156.8 |
| Player move, **after** | **2.2 / 3.8** | **1.8 / 2.8** | **0.7 / 1.2** | **2.0 / 3.3** |
| Player drag (40 steps), before | 148.0 / 159.2 | 28.4 / 30.6 | 17.3 / 19.4 | 137.5 / 156.8 |
| Player drag, **after** | **2.3 / 4.3** | **1.8 / 2.4** | **0.6 / 1.2** | **1.5 / 2.0** |
| GM wall add, before | 175.8 / 205.3 | 56.7 / 77.7 | 23.1 / 24.9 | 154.3 / 172.1 |
| GM wall add, **after** | **7.0 / 25.0** | **6.5 / 21.2** | **2.5 / 4.5** | **5.4 / 9.4** |
| GM wall remove, before | 176.7 / 203.7 | 55.3 / 68.1 | 22.3 / 23.7 | 149.6 / 171.2 |
| GM wall remove, **after** | **5.9 / 12.2** | **6.3 / 11.5** | **2.3 / 3.1** | **5.4 / 9.7** |
| Door toggle, before | 175.9 / 199.4 | 53.7 / 74.4 | 24.2 / 37.7 | 147.0 / 160.2 |
| Door toggle, **after** | **5.8 / 7.3** | **6.0 / 9.3** | **3.1 / 4.1** | **7.4 / 13.7** |
| GM NPC move (before → after) | 0.30 → 0.10 | 0.13 → 0.11 | 0.11 → 0.08 | 0.53 → 0.09 |

Targets were < 5 ms per player move and < 20 ms per wall edit: a player move
is now 0.7–2.2 ms on average (55–65× faster in the QA case) and a wall edit
2.5–7.4 ms (25×). The wall-add p95 of 21–25 ms on the scatter map is a new
wall that every one of the 12 unlimited polygons can see, so all 12 are
recomputed (~1.2 ms each).

### What changed

Before, every source move re-ran the token filter for every player × token ×
source with an O(n) point-in-polygon on ~2500-vertex polygons (the bbox
reject never fires for unlimited sight), and re-rasterized every source's
polygon into every player's explored memory, row by row over all edges. A
wall edit dropped every polygon in the room.

- **O(log n) point test.** Visibility polygons are star-shaped around the
  viewer and their vertices are sorted by angle, so `polyContains` binary
  searches the fan triangle holding the point (70× faster than even-odd on
  2500 vertices; an even-odd fallback within 1e-6 px of an edge keeps answers
  identical).
- **Per-polygon caches.** Each polygon remembers which tokens it sees (keyed
  by token position and size) and its explored-cell spans; player memories
  remember which polygon of each source they absorbed. An unchanged source
  costs a Map lookup; explored rasterization runs once per new polygon
  (scanline with per-row edge buckets, byte-wide bit fills: 0.15 ms instead of
  1.3 ms for a full-map polygon), then a cheap span apply per player.
- **Only affected viewers and tokens.** A moving source re-checks only the
  players who see through it, and only the tokens its old and new polygons
  disagree on (plus invisible ones), through
  `services.tokens.refresh(code, { playerIds, tokenIds })`.
- **Wall edits invalidate selectively.** `wallAffects(poly, wall)` is a
  conservative test (wall hit by a ray, or touching the polygon grown to a
  sound bound: exact edges where both rays hit the same wall, the vision range
  or world rect elsewhere). Unaffected polygons carry over to the new wall
  revision (76 % of polygons in a randomized test); only tokens a replaced
  polygon disagrees on are re-checked.
- **Cheaper ray casting.** Unique wall endpoints are precomputed per wall
  index, angles sort as a Float64Array, and the slab clip allocates nothing
  (computeVisibility 2.5 → 1.2 ms for 400 walls, unlimited range).

Correctness: `test/lighting.test.js` compares the incremental server state
with a from-scratch recompute after each of 160 random moves, wall
adds/removes/edits, door toggles and party-vision flips (3 players); it fails
if either the wall test or the token diff is weakened. All earlier lighting
leak tests are unchanged and green. Not needed so far: a worker thread or
move coalescing (one move now costs about 2 % of a 40/s drag budget).
