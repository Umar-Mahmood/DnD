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

# Sweep #2: integration sweep (2026-12-30)

Scope: the features that landed after sweep #1 and how they fit together: sheetlink v2, onboarding/demo, hardening/housekeeping, lighting/walls/vision, backup, accounts, room security, spectator/stream, map library, combat automation, combat log/replay, generators, gridcal, mobile, PWA, plus a look at the newer weather, cinematic, party inventory and dungeon modules.

## How it was tested

- **Real browser session** (headless Chrome, `playwright-core` in the scratchpad, service workers blocked). The run uses a GM at 1400×900 signed in to an account, Alice at 1400×900, Bob on a 390×844 touch phone, and a `/stream.html` spectator. It goes through these steps:
  1. Landing page, demo table, sign-up from the landing page, then a new table.
  2. Join approval (both players wait in the lobby, and the GM clicks "Let in"), then a spectator link.
  3. The *Dungeon Corridor* starter scene from the map library, with its 72 walls, and vision turned on.
  4. Compendium goblins with auto NPC sheets placed behind walls, and an encounter deploy of orcs.
  5. Initiative, then targeting with `X`, an attack, a Fireball template save (player save prompts, NPC rolls, apply all) and moves.
  6. The combat log is shared and the replay opened, then handouts, a journal entry and generators (`gen:npc`, `gen:post`).
  7. A key-collision pass (`X L H D M T J G F C I R N V B P`) and an overlap check of floating UI.
  8. Backup export, then import into a new room. The restored room is checked for vision, walls, combat log and replay. Alice claims her seat with the GM's seat link on a fresh device, and a new fight is recorded there.
  9. A server restart in the middle of the session, with a chat message queued while offline.
  
  Every socket event of every page is recorded through a wrapped `window.io`, and the recordings are scanned for secret markers.
- **Socket and HTTP sweeps.** Every HTTP route is enumerated from the Express router and called as an anonymous visitor, a player and a spectator, with a cross-site `Origin`. A vision leak sweep covers a creature behind a wall that attacks, is caught in an AoE, moves and dies, for both players and spectators. Hostile archives were also tested.
- **Server perf probe**: 200 tokens, 400 walls, vision on, 6 players, plus 46 combatants in a running combat log, measured with a CPU profile.

Result: `npm test` is green. The new tests are in `test/qa2-integration.test.js` (7 tests). The browser session shows no page errors, apart from the expected connection-refused errors while the server restarts.

## Fixed

| # | Severity | Issue | Fix |
|---|----------|-------|-----|
| Q1 | **Medium** (leak) | **Private NPC sheets sent a timing side channel.** Each HP, AC or name change on a private sheet sent `sheets:removed { id }` to **every** player. This hit every compendium or encounter auto-sheet hit by combat damage through sheetlink. Players learned the sheet id and when a hidden creature was hurt. | `sheets`: content edits and replaces announce with the current viewer set, so only viewers get the change and nobody gets a removal. |
| Q2 | **Medium** (UX/identity) | **Restored seats asked for a name.** A backup seat link (`#key=`) opened on a fresh device showed "Who approaches the table?", and the name typed there **renamed the seat**. A device with a saved name also silently renamed the restored seat. | Core `rooms.join`: a valid key may rejoin without a name and keeps its own. `app.js`: a seat link skips the name prompt and keeps the seat's name on reconnects. If the link's key is stale (the GM re-keyed the seat), the page falls back to the normal newcomer flow. |
| Q3 | Medium (data) | **Combat log import could resume an old fight.** It kept every encounter an archive marked as open, and accepted future timestamps. A later fight in the restored room then *resumed* a stale imported encounter, and future timestamps kept it resumable forever. | `combatlog` contributor: at most the newest open encounter stays open, and only when the restored initiative tracker is running. The others are closed, and all times are clamped to now. |
| Q4 | Low (UX) | **Grid prompt on starter maps.** Gridcal showed "No grid found on this map" (with a cyan preview grid) on map-library scenes, whose grid is already exact. | `maps` marks library scenes `active.lib` (GM state only), and gridcal skips its auto prompt for them. |
| Q5 | Low (robustness) | **A failed starter render could crash the server.** Map-library starter rendering chained the stores without a handler, so one failed store (for example disk full or data dir gone) was an *unhandled rejection*. Node's default turns that into a process crash. | A no-op handler on each link of the chain. The final result is still reported through the existing `.catch`. |
| Q6 | Low | `pwa-register.js` threw `reading 'waiting'` when `register()` resolved to undefined, which embedders and automation with workers blocked can do. | A null guard. |
| Q7 | Low (flaky test) | `spectator.test.js` "leaks: a spectator sees…" failed about 4% of runs. It checked that the substring `'987'` (a secret max HP) never reaches the spectator, but that digit run regularly appears inside timestamps (`"ts":17985…987…`) and ids. This was not a real leak or ordering problem. `sheetlink-v2.test.js` had the same latent flake with `'21'`. | Both now match the number as a whole JSON value (`/[:\[,]987[,}\]]/`). |

Core files touched (minimal): `server/core/rooms.js` (a name-less rejoin keeps the seat name) and `public/js/core/app.js` (seat-link join).

## Checked and fine

- **HTTP auth:** every `/api/rooms/:code/*` write answers 401 (anonymous) or 403 (player or spectator). Private files (handout images, audio) give a uniform 404. Account writes need the session cookie plus `X-CSRF-Token`, and sign-up and login refuse a cross-site `Origin`. Room routes authenticate with the `X-Player-Key` header, which a cross-site form cannot send.
- **Vision leaks:** a creature behind a wall that attacks a player is shown as "an unseen creature". When it is caught in a template save it is left off the players' card. Its moves, HP, death, initiative entry, combat-log events, replay frames and summary card never reach players or the spectator. This holds live, in a shared replay, and after a backup restore.
- **Ban and kick:** a banned seat's key is reset and its account link removed. `POST /api/accounts/tables/:code/open` then refuses, so the account cannot re-open the seat (regression test in `qa2-integration`). New seats from the banned account or IP get the same 404 as an unknown room. A kicked seat is refused until its cooldown ends.
- **Hostile archive** into a room with lighting and combat-log data: wall coordinates are clamped, walls are capped at 2000 and wall types checked. Explored tiles are validated, there is no prototype pollution, and unknown event kinds and fields are dropped. Token images only come from re-sniffed uploads, and the title is stored as plain text.
- **Restore:** a backup of the starter scene restores 72 of 72 walls, vision on, and the shared encounter with its 5 replay frames. Alice's restored view has 8 known walls. A new fight in the restored room is recorded as "Encounter 2".
- **Restart mid-session:** the pill shows "Server restarting…". All pages, the stream view included, come back with the same token count. A chat message queued while offline is delivered exactly once, and the combat log survives.
- **Shortcuts:** `X` (target, GM tool), `L` (walls, GM only), `H` (handouts tab), `D`, `M` and `T` do not collide. (Later: table mode also took `H`; hot-seat moved to `Shift+H` and a shortcut registry now reports clashes.) The other letters tested do nothing. Both the approval cards and the GM's "Let in" flow work.
- The spectator read-only allow-list is complete for the newer modules (weather, cinematic and partyinv register `spectator: true` themselves). Every module with per-room state has a backup contributor. Dungeon has no state of its own.

## Open (reported, not fixed)

| # | Severity | Area | Issue |
|---|----------|------|-------|
| P1 | ~~**High** (perf)~~ **Fixed** | lighting | ~~One player token move costs about 65 ms of server CPU with vision on (200 tokens, 400 walls, 6 players), and adding one GM wall costs about 140 ms.~~ **Fixed 2026-12-30:** O(log n) fan point test, per-polygon token-hit and explored-span caches, selective polygon invalidation on wall edits (`wallAffects`), and re-checks limited to the affected players and tokens. Measured with `scripts/perf/lighting-bench.js` (party vision, 12 sources): player move 129 → 2.2 ms, wall add 176 → 7 ms, door 176 → 6 ms (docs/PERF.md). A randomized test in `test/lighting.test.js` compares the incremental state with a from-scratch recompute. |
| P2 | Low (perf) | combatlog | Recording costs about 5 ms extra per move during combat (+8%). The live encounter is rewritten as a full JSON row, debounced to 1 s. That row is about 19 kB after a short fight, and the cap is 5000 events. Acceptable for now. |
| O11 | ~~Medium (leak)~~ **Fixed** | measure / draw / ping / journal with vision | ~~GM templates, drawings, pings and pins are filtered by fog only, not by vision.~~ **Fixed 2026-12-30:** shared `services.visibility.pointVisibleTo` (fog AND vision; drawings and pins also count explored cells) used by all four modules; `visibility:changed` (fog edits, moving sources, walls, doors, settings) triggers batched per-player diffs. Leak tests in `test/lighting.test.js` (templates, drawings, pings, lasers, pins behind a wall; door open/close; a source walking through a doorway; reconnect). |
| ~~O12~~ | Low (UX) | initiative / stream | **Fixed (UX pass):** players and the stream show "Enemy turn" (`hiddenTurn`). When the current turn belongs to a combatant a viewer cannot see, players get `turnId: null` and their banner reads "Rolling initiative…" in the middle of combat. The stream overlay keeps showing the previous visible turn ("Brom's turn"). A neutral "Round N" banner would be clearer. |
| ~~O13~~ | Low | onboarding | **Fixed (UX pass):** cross-site `Origin` / `Sec-Fetch-Site` gets 403. `POST /api/onboarding/demo` accepts a cross-site `Origin`, so a third-party page can create demo rooms. It is rate limited and the rooms expire in 24 h. |
| ~~O14~~ | Low (UX) | roomsecurity | **Fixed (UX pass):** compact pills stacked at the board's top-right. On a laptop, the "X wants to join" cards cover the chat composer until the GM decides. |

## UX verdict: top 5 problems a new GM will hit

1. **The tab strip does not fit.** A GM has 18 tabs in a 379 px strip. Only 4 are visible, and the other 14 (Layers, Sheets, Map, Fog, Measure, Draw, Vision, Journal, Handouts, Sound, Bestiary, Encounters, Generate, Players) need a horizontal scroll with no visual cue. On a phone the bottom sheet shows 4 tabs. Group them (*Play*: Chat/Combat/Tokens/Sheets; *Scene*: Scenes/Map/Fog/Vision/Layers/Draw/Measure; *Prep*: Journal/Handouts/Bestiary/Encounters/Generate/Sound; *Table*: Players) or add a tab overflow menu.
2. **Vision and fog are two separate systems.** A starter scene arrives with walls but vision off. Uploaded maps start fogged, and a GM who turns vision on still has the fog on top. "Why can't my players see anything?" will be the first support question. A scene-level "Visibility: none / fog / vision" choice would help.
3. **It is unclear why the player view is empty.** Players see only what their tokens see, so a player who has not placed a token sees a black board, with no hint to place a token or ask the GM.
4. **Combat needs too many steps.** Target, attack, resolve hit (when AC is unknown, "Mark the attack as a hit or a miss first"), then apply. Hidden turns show "Rolling initiative…" (O12). A first-time GM needs the docs for this.
5. **Seat and invite links are hard to tell apart.** A restore produces per-seat links, while room security has invite links and spectator links. They all sit in different tabs, Backup → seats, Players → access, and Stream, so a GM must guess which link to send to whom.

### UX pass (2026-12-30): status of the top 5

All five are addressed; see CHANGELOG "[ui/ux]" and ARCHITECTURE "Side-panel navigation". Verified in headless Chrome (desktop 1400×900, phone 390×844, `PWA_SW=off`, 0 page errors); before shots in `/tmp/claude-1000/s/376522461961/scratchpad/ux/before/`, after shots in `/tmp/claude-1000/s/376522461961/scratchpad/ux/after/`.

1. **Fixed.** Section rail *Play / Map / World / Table* with wrapping tool chips (GM 4 + 9 + 5 + 4 tools, player 4 + 4 + 2 + 2), Ctrl+K palette, unread badges, remembered tab, same rail in the phone bottom sheet. Fog and Vision are one *Fog & Vision* tab; Access / Backup / Settings left *Players*.
2. **Fixed.** Per-scene presets at the top of *Fog & Vision* (Open map / Manual fog / Walls & vision / Vision + remembered fog) with a warning when both are on. Starter maps, vision library maps and dungeons now arrive as "Vision + remembered fog" with hand fog off; plain uploads follow "New maps start fogged".
3. **Fixed.** Players get a card explaining an empty board (no scene / no token / blind token / still fogged) with "Ask the GM for a token" and "Place my own token"; the GM sees "Alice has no token on this scene…" with *Give tokens* / *Turn vision off*.
4. **Fixed.** Right-click / long-press a token (or `A` while pointing at it) lists the acting token's attacks first; one click targets and rolls (`1`–`9` keys). New GM setting "Apply damage automatically once a hit is known" (off by default). Hidden turns read "Enemy turn" (O12).
5. **Fixed.** One *Invite* dialog (top bar and code chip) with *Player invite*, *Seat links* and *Spectators & stream* tabs.

Not changed: content packs (F-051) still create scenes with their own fog / vision values (owned by the packs builder; `libraryScenePlan` is available for it).

