---
name: project-gridmodes
description: F-035 hex & gridless contracts (2026-12-30) — grid.type, shared hex-geometry.js, size semantics, snapping/spawn/prefab rules, gotchas
metadata:
  type: project
---
F-035 shipped 2026-12-30 (no own module dir; shared pure `public/js/modules/hex-geometry.js` + targeted edits).

**Why:** F-073 travel/hexcrawl builds on it; every grid consumer had its own copy of square snapping maths.

**How to apply:**
- `grid.type` in maps state: 'square' (default/missing) | 'hex-pointy' | 'hex-flat' | 'none'. `size` = 5 ft in every mode (hex: centre-to-centre). Hex offset = top-left of hex (0,0) bbox. Flat-top = pointy with x/y swapped internally.
- Any new code that snaps, lays out several tokens, or moves on-grid groups must use `snapTokenCenter`, `hexSpawnPositions` (via compendium `spawnPositions(..., grid)`), `snapDelta` — never hand-rolled square maths.
- Hex templates use 1%-of-cell slack: server rounds template origins to 0.1 px, so exact-radius ring hexes dropped out (lopsided spheres) without it.
- Hex line traces have a one-hex margin: always clip to the rect (grid layer, gridcal preview).
- Prefab placements on hex: `step: 60`, rot 0–5, `place.grid` set when tokens must re-snap. Auto-detect is square-only by design.
- Backup maps contributor stays v1 (type is additive; bumping would make older servers skip all maps).
See [[project-gridcal]], [[project-packs]], [[project-vtt-foundation]].
