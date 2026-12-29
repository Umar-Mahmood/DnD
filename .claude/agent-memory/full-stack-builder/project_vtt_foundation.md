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

**Token visibility contract (F-007, 2026-12-29):** `services.tokens.canSee(code, token, player)` is the ONE check for any token-scoped data (HP, initiative, future sheets/auras). Filters: plain (owner exempt, fog), `{strict:true}` (owner too: scenes, layers), `{secret:true}` (layers: removal not announced to never-seen players). Modules with per-token data listen to the `token:visibility` domain event to send data when a token comes into view. Gotcha: the tokens "seen" set is per player, not per socket, and scenes re-syncs sockets, so don't rely on it for correctness beyond the secret-removal case. Module orders: tokens 100, layers 105, fog 110, scenes 120.

**Board input allocation (as of F-005, 2026-12-29):** Alt = ping; plain drag = tokens/pan; Ctrl/⌘+drag, M, T, 1–5, [ ], W/Space (during ruler) = measure; fog uses z 90 tools + Shift/Esc/Enter while its tool is active. Board layers: map 0, grid 10, measure templates 12, fog 15 / initiative halo 15, tokens 20, tokenstatus 25, measure ruler 85, fog tools 90, ping 90. Modules that consume keys use a window capture-phase listener + stopImmediatePropagation so tokens' Delete handler doesn't double-fire. Check this before assigning new shortcuts (F-030 hotkeys).

**Scenes (F-009, 2026-12-29):** maps = scenes; players can be on different maps at once (per-player `views`, per-GM `gmViews` in the `maps` state). Never scope per-map data by `maps.activeId`; use `services.maps.viewOf(code, player)` and `services.maps.emitToMap(...)`. A player's scene change re-runs all onSync hooks for their sockets, so a correct onSync is the main contract. Gotcha: `rooms.mutate` replaces state with the callback's return value if it is not undefined, so arrow callbacks must not return values. Scenes adds a strict token filter at order 120.

**F-010 draw additions (2026-12-29):** D toggles the Draw tool, and 1–7 pick sub-tools while it is on. Ctrl/⌘+Z undoes only while it is on (fog does the same while a fog tool is active). Layers: drawings at z 13, draw tool overlay at z 80. Board tools are exclusive: draw clicks the other modules' pressed buttons off and emits bus `board:tool`. Fog emits the domain event `fog:changed` so per-player hidden-info modules can re-diff. With scenes (F-009), per-map data uses `services.maps.viewOf(code, player)`, never `maps.activeId`, and must handle the `map:duplicated` event.

**Board keys (fixed 2026-12-29, with F-019):** window-level board shortcut handlers must call `ctx.keys.isBoardShortcutAllowed(ev)` first; floating windows/popovers opt out with the `data-no-board-keys` attribute (side panel `#panel` has it too). New pop-out UI must add the attribute and handle its own Esc.

**Sheet links (F-019, 2026-12-29):** HP is mirrored token <-> sheet by server module `sheetlink` (order 130) via `tokenstatus:changed` + `sheet:updated`; equality checks against the sheet-derived token value stop ping-pong. Initiative takes bonuses from `services.initiativeBonusSources` (shared array, order-independent like `services.chatCommands`). Compendium/combat should call `services.sheetlink.link` rather than duplicate HP sync. Test room creation body is `{ roomName, playerName }`.
