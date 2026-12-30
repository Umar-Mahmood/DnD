---
name: project-lighting-perf
description: QA P1 lighting server perf + O11 services.visibility (2026-12-30) — cache invariants, differential test, bench recipe, gotchas
metadata:
  type: project
---
Fixed QA P1 (lighting server CPU) and O11 (vision leak for templates/drawings/pings/pins) on 2026-12-30.

**Why:** party vision made one player move ~130 ms and a wall edit ~175 ms of event-loop time; position-based GM content was filtered by fog only.

**How to apply:**
- Lighting caches rely on an invariant: a player's tokens "seen" set equals canSee before each change, so source moves / wall edits only re-check tokens whose polygon hit changed (`services.tokens.refresh(code, { playerIds, tokenIds })`). Anything new that changes vision inputs must call a refresh (full if unsure) or the diffs go stale.
- Polygon cache entries carry `rev`; only `carryPolys` (via `wallsChanged`) may advance it. Any new wall-mutating path must go through `wallsChanged` with `changed` = old + new wall versions (null = drop all).
- `wallAffects` needed a sound bound: sectors between rays hitting DIFFERENT walls (crossing walls) or range arcs are NOT exact polygon edges; a naive "grow by 2 px" test had false negatives.
- Guard rail: randomized differential test "incremental vision equals a from-scratch recompute" in test/lighting.test.js (mutation-tested: catches a weakened wallAffects or token diff).
- Bench: `node scripts/perf/lighting-bench.js --party [--layout dungeon] [--light dark] [--profile]` (in-process server, rooms.invoke timing). For before/after, copy server/public/scripts to the scratchpad, symlink node_modules, swap old files there — don't swap files in the shared tree.
- New position-based hidden content: use `services.visibility.pointVisibleTo` (+ `memory: true` for static annotations) and listen to `visibility:changed` with debounce + per-player sent sets. Fires on every drag step.
- Test gotcha: doorway sight cones reach far across the map; place "hidden" test items well outside the cone.
