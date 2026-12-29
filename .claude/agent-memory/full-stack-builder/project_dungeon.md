---
name: project-dungeon
description: F-057 dungeon generator contracts — shared pure gen/render, recipe-only server, scene pipeline via rooms.invoke, gridcal skip hook, perf numbers
metadata:
  type: project
---
F-057 shipped 2026-12-29 as module `dungeon` (server order 180). Layout `public/js/modules/dungeon-gen.js` + art `dungeon-render.js` are pure shared code (browser worker preview = server image); the server only accepts a recipe `{seed, theme, size, density}` and regenerates.

**Why:** reproducibility (same seed = same pixels) and no trust in client layouts; the lighting walls must match the picture exactly.

**How to apply:**
- dungeon-gen.js must stay deterministic across engines: seeded RNG + exact arithmetic only (no Math.hypot/sin/cos there; the renderer may use them).
- Walls are in cell units (`layout.walls`, ×cellPx for lighting); `layout.boundary` = closed floor outline the renderer's SDF uses (sign by scanline parity). Secret doors are `extra` seam segments, not outline.
- Scene build = map-library pattern (gmViews + rooms.invoke lighting/fog/journal handlers + services.compendium.spawn); no own state, so no backup contributor.
- gridcal auto-detect prompt is skipped via bus `gridcal:seen` (id); the dungeon client emits it on `map:library` for maps with `dungeon` field.
- Perf: 60×60 gen+render ~0.7 s at 46 px cells; PNG level 4 ~0.6 s / ~7 MB (level 9 is 3x slower).
- Visual checks: render to PNG with server/modules/dungeon/png.js from a scratch script and Read the image.
See [[project-vtt-foundation]], [[project-generators]].
