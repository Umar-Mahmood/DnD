---
name: project-packs
description: F-051 prefabs & content packs contracts (2026-12-30) — per-owner library, stamp via owning modules, .rhpack reader rules, starter pack, extension points
metadata:
  type: project
---
F-051 shipped 2026-12-30 (server module `packs` order 190, client `packs` + pure `packs-logic.js`).

**Why:** GMs reuse prep across tables and share it; packs come from strangers, so nothing in them is trusted.

**How to apply:**
- Library is per OWNER like the map library (account or `X-Library-Device`, same localStorage key `rollhaven:maplibrary:device`); no room state, no backup contributor.
- Stamping only creates objects through owning modules (`rooms.invoke` handlers / trusted services). A new per-scene object type that should be prefab-able needs additions in `server/modules/packs/prefab.js` (`capture`, `cleanPrefab`, `stamp`).
- Added services other modules may use: `services.maplibrary.{identify, items, starters, exportItem, importItem, removeItem}`, `services.handouts.{setImage, imagePath}`, `services.sheetlink.link(..., { auto })`.
- Client UI gotcha: when a floating window starts a board tool, close it and `board.canvas.focus()`, else the window's focused button (inside `data-no-board-keys`) blocks R/Esc board keys.
- Board z: packs-select 86, packs-stamp 94 (cinematic uses 96, encounter deploy 95).
- Packs rate limit is per player (not loopback-exempt): 20 import/export/inspect per minute; tests stay under it.
See [[project-vtt-foundation]].
