---
name: project-perf-f040
description: F-040 board render pipeline contracts (2026-12-29) — cached bands, requestRender(ids), sprites/LOD, secondTap, bench recipe and gotchas
metadata:
  type: project
---
I built F-040 (big-map perf) + touch follow-ups on 2026-12-29. Details and numbers: docs/PERF.md, ARCHITECTURE "Board rendering & layer caching".

**Why:** 8k maps with 300 tokens panned at ~14 fps; panning is now a canvas copy (60 fps).

**How to apply:**
- A cached layer (`cache: 'scene'|'tokens'`) that changes without calling requestRender() shows STALE content; that is the first thing to suspect in any "board didn't update" bug. `requestRender('id')` only re-bakes that layer's band (+ `deps`); no args = everything.
- New board layers between z 0–30 split bands unless they share a cache group (combatlog-replay z26 live splits the tokens band, which is fine).
- Per-size sprites (`board.sprite`) must be bypassed while `board.zooming`, or zoom frames create hundreds of canvases.
- shadowBlur/shadowOffset are device px, not world units (tokenstatus had 36 px blurs when zoomed out).
- Bench: scripts/perf/{genmap,seed,bench,mob}.mjs; run from a dir with playwright-core installed; use `serviceWorkers: 'block'` (F-053 PWA caches public/). gridcal auto-card only shows for maps < 15 min old (reseed). CDP `touchEnd` touchPoints = the points being RELEASED. A baseline needs a copied tree (scratch `perf/base`) since the server serves ROOT/public.
- PWA client throws "reading 'waiting'" when service workers are blocked (F-053 bug, reported, not mine).
See [[project-mobile-touch]], [[project-vtt-foundation]].
