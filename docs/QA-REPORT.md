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

## Open issues: fixed in the polish pass (2026-12-29)

All ten open issues are fixed. Regression tests are in `test/polish.test.js` (O5, O7 and O8 are client-only: layout, hit-testing and key handling).

| # | Severity | Area | Issue | Status / fix |
|---|----------|------|-------|--------------|
| O1 | Medium | sheets | GM-created NPC sheets were visible to all players by default. | **Fixed.** Owner-less sheets created by the GM (socket) and by `services.sheets.create` (compendium/encounter NPC sheets) default to private. An explicit `private: false` still makes a public NPC; player sheets stay public by default. |
| O2 | Medium | fog / maps (perf) | Huge fogged maps: every refresh made players decode a full-size image, and the GM encoded/uploaded one. | **Fixed.** The GM renders the player view at most 4096 px on the long side and sends the real size; players get `active.w/h` and stretch it back. The previous view stays on screen while the next loads (no blank flash) and superseded views are dropped from the image cache. |
| O3 | Low | tokens (perf) | One packet per token per player on fog/scene changes. | **Fixed.** A refresh that changes several tokens for a player sends one `tokens:diff { added, removed }`, fanned out client-side to the existing per-token listeners; tokenstatus follow-ups are coalesced into one `tokenstatus:many`. Single changes keep the old events. |
| O4 | Low | initiative / scenes | Players on another scene saw the round banner. | **Fixed.** Player views carry `elsewhere: true` when no combatant is on their scene (re-sent on `map:views`); the banner is hidden. |
| O5 | Low | dice3d / initiative | Dice result plate over the initiative banner. | **Fixed.** The plate's top limit is the banner's bottom edge when they overlap horizontally. |
| O6 | Low | measure / ping | GM templates and pings visible inside fog. | **Fixed.** GM templates whose origin is fogged are not sent to players (re-checked on `fog:changed`; moving one into fog removes it for players). GM pings in fog stay with GMs (focus pings still pan everyone on purpose); a GM laser batch touching fog only ends the players' trail. Players' own templates and pings are unaffected. |
| O7 | Low | journal / tokens | A pin on a token made the token hard to grab. | **Fixed.** Over a grabbable token only the pin's inner seal claims the click; the rest of the head passes through to the token (`ctx.state.tokenAt`). |
| O8 | Low | handouts | `H` ignored `isBoardShortcutAllowed`. | **Fixed.** Uses `ctx.keys.isBoardShortcutAllowed`. |
| O9 | Low | tokens | Token portraits were never deleted. | **Fixed.** Uploads are recorded per room; an unreferenced portrait is deleted on token removal, image change or map removal, and never-used uploads are swept after 1 h. Map images and imported files are never touched. Portraits uploaded before this change are not tracked. |
| O10 | Info | chat | Chat history never pruned. | **Fixed.** Kept to the newest `CHAT_HISTORY_KEEP` (env, default 2000, min 500) messages per room, checked every 25 posts. |

Follow-up notes: the onboarding demo creates its demo sheet as an owner-less GM sheet without `private`, so it is now private (onboarding builder: pass `private: false` if players should see it). Laser batches mixing fogged and revealed points are dropped whole for players, so a GM's laser leaving fog appears from the next batch.

## Checked and fine

- No `innerHTML`, `insertAdjacentHTML` or `outerHTML` with any data in the client. Journal and handout markdown are built with DOM APIs, and the CSP is `script-src 'self'`.
- Every GM action uses `{ gm: true }` or `httpAuth({ gm: true })`, including handouts, encounter and audio. Audio files are served by an unguessable token, and the same 404 hides prepared tracks.
- Hidden data (fog, GM layer, hidden tokens, other scenes, private sheets, GM-secret journal entries and pins, whispers, GM, blind and self rolls, homebrew monsters, encounters) did not reach players in any recorded event: live, on reload, or after a restart.
- Reloading a page and restarting the server mid-session restore the same state (token, chat and link counts are identical before and after) without duplicates.
- Keyboard shortcuts: measure (M/T/1–5/[ ]), draw (D/1–7/Ctrl+Z), fog (Esc/Enter/Ctrl+Z), journal and encounter (Esc while placing) are exclusive through `board:tool` and capture-phase consumption. No collisions found apart from O8.
- Mobile (390×844): docks, round banner and zoom controls do not overlap. The side panel becomes a bottom sheet.
