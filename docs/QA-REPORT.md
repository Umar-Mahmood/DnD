# QA Report: integration sweep (2026-12-29)

Scope: the bugs that show up between features, not inside one. Covered modules:
rooms, maps, scenes, tokens, layers, fog, tokenstatus, initiative, ping, measure,
draw, chat/whispers, dice, dice3d, sheets, sheetlink, compendium, journal, plus a
read-only review of handouts, encounter and audio.

## How it was tested

- **Real browser session** (headless Chrome via `playwright-core`, kept in the
  scratchpad and not added to the project). A GM and two players run a full session:
  create a room, upload a map, prepare a private second scene, fog plus a reveal,
  player tokens, compendium goblins on the GM layer, in fog and in the open, a
  player sheet linked to a token, a private NPC sheet linked to a hidden goblin,
  initiative (player roll, `/init`, Roll NPCs, Next), a sheet roll, a GM-only roll,
  whispers, a player drawing and a GM-layer drawing, a template, a ping, a GM-secret
  journal pin and a shared one. Mid-session a player page is reloaded, the server is
  restarted, all players are moved to the other scene and back, and the GM previews
  a scene. Each player page records every socket event so the run can be scanned
  for secret markers; console errors are collected; screenshots are taken, also at
  a 390×844 mobile viewport.
- **Socket-level leak sweep** (`test/qa-integration.test.js`): while the players
  stay on the main scene, the GM prepares a secret scene using every module. The
  test asserts that no secret marker (scene name or id, monster names and ids, NPC
  sheet, template label, GM drawing, the real map URL under fog) reaches a player:
  live, on reload, or after a server restart.
- **Performance**: 200 tokens on a 7000×7000 map with fog, six players, both
  in-process (server latency and fan-out) and in Chrome (long tasks, CPU profile,
  frame time).
- **Code review** for `innerHTML` and other HTML sinks, GM checks, rate limits, z-index
  and stacking across modules, and window-level key handlers.

Result: `npm test` passes with 210 tests (6 of them new, in `test/qa-integration.test.js`). The browser session shows no console errors, apart from the expected connection-refused errors while the server is restarted.

## Fixed

| # | Severity | Issue | Fix |
|---|----------|-------|-----|
| 1 | **High** | **Initiative "Roll NPCs" never rolled for compendium monsters** (or any token a GM placed through `services.tokens.add`). Such tokens are owned by the GM's player id, and the tracker counted only tokens with *no* owner as NPCs. The server answered "No unrolled GM combatants" and the button stayed disabled. | `initiative` server and client: a combatant is an NPC when its token has no owner **or is owned by a GM**. |
| 2 | **Medium** (security) | **Duplicate display names**: a newcomer could join as "Borin" next to the real Borin. They then received every `/w Borin` whisper (the parser sends to every player with that name) and looked identical in chat. | Core `rooms.join`: names are unique per room, case-insensitive. A clash becomes "Borin (2)". Rejoining with your key keeps your own name. |
| 3 | **Medium** (abuse) | Missing limits: `POST /api/rooms` was unlimited, `room:join` without a key created a new player each time (unbounded), and any member could upload token portraits without limit (5 MB each, disk fill). | Room creation is limited to 10 per minute per client IP (loopback is exempt; behind a proxy the real IP is used). Rooms hold at most 100 player identities. Token portraits are limited to 10 per minute per player. |
| 4 | **Medium** (UX) | **Floating windows had separate z-index systems.** Sheet windows used 41 and up, the journal window a fixed 60, and compendium stat blocks 6/7 inside the board. A stat block could never come in front of a sheet or the journal, and after about 20 sheet clicks the journal stayed behind sheets for good. | New `ctx.ui.raise(node)` (core `ui.js`): one shared stacking order for floating windows between 40 and 800, renumbered when it gets full. Sheets, journal and compendium windows use it on open and on pointerdown. |
| 5 | **Medium** (perf) | **The token side-panel list was rebuilt on every token event.** A fog reveal or a scene change sends hundreds of `token:added`/`removed` events, so 200 tokens meant about 250 ms of DOM work per reveal on every client, O(n²). | `tokens` client: list rebuilds are batched to one per animation frame. The DOM cost dropped from about 250 ms to under 10 ms in the profile. |
| 6 | Low (leak) | `measure:state` sent players the scale settings of **every** scene, keyed by map id, which exposed the ids of prepared scenes. | Players get only their own scene's settings. |

Regression tests for 1, 2, 3 and 6, plus the cross-module leak sweep, are in `test/qa-integration.test.js`.

Core files touched (minimal): `server/core/rooms.js` (unique names, player cap), `public/js/core/ui.js` (`raise`).

## Open (not fixed, with recommendations)

| # | Severity | Area | Issue / recommendation |
|---|----------|------|------------------------|
| O1 | Medium | sheets | **GM-created NPC sheets are visible to all players by default.** Players get a read-only view unless the GM ticks Private, so a GM who makes "Lich (boss)" before the session spoils it. Recommendation: default to private when the GM creates an owner-less sheet. Not changed, because it is a product decision and existing encounter/sheetlink tests depend on it. |
| O2 | Medium | fog / maps (perf) | With very large maps (7000×7000 px), every fog change that refreshes the player view makes each player decode a new full-size image: about 600 ms of `drawImage` in headless Chrome. The GM also renders and uploads a full-size PNG each time. Recommendation: cap the player view at about 4096 px on its long side and upscale it on the client. |
| O3 | Low | tokens (perf) | Fog and scene changes send one socket packet per token per player (`token:added`/`removed`, plus `tokenstatus:updated`), about 40 packets per player per op in the 200-token test. That is acceptable, but a batched `tokens:diff` would help with many players. Server handlers stay well below 30 ms per fog op with 200 tokens. |
| O4 | Low | initiative / scenes | Combat is room-wide. Players moved to another scene still see the round banner ("Rolling initiative…") with no combatants visible. Consider hiding the banner when none of the player's visible entries are on their scene. |
| O5 | Low | dice3d / initiative | The dice result plate is drawn at the top-centre of the board, over the initiative banner (including its *End turn* button). This is visual only; clicks pass through. The plate could be offset below the banner. |
| O6 | Low | measure / ping | Templates and pings are not fog-filtered. A GM template or ping placed inside fog shows players the position. This is the GM's own action, so it is acceptable, but worth a note in the GM docs. |
| O7 | Low | journal / tokens | Journal pins (z 30) sit above tokens (z 20) and claim plain clicks, so a pin dropped exactly on a token makes that token hard to grab. |
| O8 | Low | handouts | The `H` hotkey (open Handouts tab) does not call `ctx.keys.isBoardShortcutAllowed`, so it fires while focus is on a non-text control inside a sheet or journal window. Recommendation: use the shared check. |
| O9 | Low | tokens | Uploaded token portraits are never deleted (not when the token is removed, nor for uploads never used). Disk use only grows; with fix 3 it is rate-limited. |
| O10 | Info | chat | Chat history is never pruned (only `chat:clear`). The table grows without limit per room. |

## Checked and fine

- No `innerHTML`, `insertAdjacentHTML` or `outerHTML` with any data in the client. Journal and handout markdown are built with DOM APIs, and the CSP is `script-src 'self'`.
- Every GM action uses `{ gm: true }` or `httpAuth({ gm: true })`, including handouts, encounter and audio. Audio files are served by an unguessable token, and the same 404 hides prepared tracks.
- Hidden data (fog, GM layer, hidden tokens, other scenes, private sheets, GM-secret journal entries and pins, whispers, GM, blind and self rolls, homebrew monsters, encounters) did not reach players in any recorded event: live, on reload, or after a restart.
- Reloading a page and restarting the server mid-session restore the same state (token, chat and link counts are identical before and after) without duplicates.
- Keyboard shortcuts: measure (M/T/1–5/[ ]), draw (D/1–7/Ctrl+Z), fog (Esc/Enter/Ctrl+Z), journal and encounter (Esc while placing) are exclusive through `board:tool` and capture-phase consumption. No collisions found apart from O8.
- Mobile (390×844): docks, round banner and zoom controls do not overlap. The side panel becomes a bottom sheet.
