---
name: project-vtt-foundation
description: DnD VTT team setup — I was Architect; foundation conventions other builders depend on (ctx extras, events, rate limits)
metadata:
  type: project
---
The DnD repo is built by a multi-agent team (orchestrator + Architect + feature builders + QA per docs/TEAM.md). I built the foundation as Architect on 2026-12-29 (product name "Rollhaven").

**Why:** builders add features in parallel as modules, so core APIs must stay stable; changes to server/core or public/js/core should be minimal and reported.

**How to apply:** when working here later, read docs/ARCHITECTURE.md first (the register ctx has extras beyond TEAM.md: uploads, services, events, validate, UserError). Browser e2e checks work with playwright-core installed in the scratchpad + executablePath /usr/bin/google-chrome (no playwright in the project). Seed identity via addInitScript with JSON-encoded values (`rollhaven:name`, `rollhaven:key:<CODE>`), since store.js JSON.parses them. The shell prints a noisy asdf NOTICE on every command; filter it out.

**Fog / hidden-info pattern (added 2026-12-29, F-004):** "no leakage" on this team means the server must not send hidden data at all. Fog does this by having a GM client render a masked "player view" image and upload it, and the maps module serves that to players through `services.maps.playerViews`. Tokens are filtered per player through `services.tokens.addVisibilityFilter`. Later hidden-info features (F-007 GM layer, F-021 lighting) should reuse those hooks instead of adding new per-module emit logic. Fog loads with `order = 110` so the maps/tokens services exist when it registers.

**Board input allocation (as of F-005, 2026-12-29):** Alt = ping; plain drag = tokens/pan; Ctrl/⌘+drag, M, T, 1–5, [ ], W/Space (during ruler) = measure; fog uses z 90 tools + Shift/Esc/Enter while its tool is active. Board layers: map 0, grid 10, measure templates 12, fog 15 / initiative halo 15, tokens 20, tokenstatus 25, measure ruler 85, fog tools 90, ping 90. Modules that consume keys use a window capture-phase listener + stopImmediatePropagation so tokens' Delete handler doesn't double-fire. Check this before assigning new shortcuts (F-030 hotkeys).
