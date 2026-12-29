# Product Backlog — DnD Virtual Tabletop

Owner: Product Strategist. Ranked: top = most value soonest. Neighbouring items deliberately touch **different modules** so 3 builders can take items N, N+1, N+2 in parallel without conflicts.
Status values: `todo` / `in-progress` / `done`. Sizes: S (<½ day), M (~1 day), L (multi-day, split if possible).

**Content rule:** only 5e **SRD 5.1 / SRD 5.2 (CC-BY-4.0)** content. No non-SRD monsters, spells, subclasses, art, or trademarks (no "Beholder", "Mind Flayer", "D&D Beyond" branding, etc.). Attribution line required wherever SRD data ships.

Foundation (Architect, in progress): rooms + join codes, GM/player roles, map upload, tokens with grid/snap/pan/zoom, dice expressions, chat with `/roll`.

---

## Market research — what to steal and what to avoid

| Product | Loved | Hated |
|---|---|---|
| **Roll20** | Browser, free tier, easiest entry for casual players, stable | Dated/clunky UI, "does the bare minimum", dynamic lighting & features paywalled, tight storage limits, laggy on big maps |
| **Foundry VTT** | Deepest features, rules automation, walls/lighting, huge module ecosystem, one-time price | Needs install/self-hosting, steep learning curve (players struggle more than GMs), mods break on updates, setup time |
| **Owlbear Rodeo** | Zero friction, join in seconds, clean UI, fast, mobile-friendly | Too thin for long campaigns: no sheets, little persistence or automation |
| **D&D Beyond Maps** | Sheets wired to the map, click-to-roll | Locked into an ecosystem, limited map tools, content paywalls |
| **Alchemy RPG** | Immersion: cinematic scenes, music, atmosphere | Map/tactical tools secondary |
| **Fantasy Grounds** | Rules-deep automation | Desktop install, steep curve, dated UI |

**Our positioning:** *Owlbear-level speed + Foundry-level GM tools + Alchemy-level immersion, in a browser tab, free, no install.*
Design principles for every feature:
1. **Join in under 10 seconds.** No account required for players. No plugin required for core play.
2. **The GM is the bottleneck.** Every GM tool should save clicks during live play.
3. **Players should never need a tutorial.** Defaults on, power hidden behind right-click or the command palette.
4. **Fast on a potato laptop and a phone.** Canvas should hit 60fps with 100+ tokens on a 4k map.
5. **Immersion is a feature.** Sound, lighting, and dice feel matter as much as rules.

---

## Refresh 2 (2026-12-29) — what changed and why

Shipped so far: F-001..F-011, F-014, F-017, F-019. In progress: F-012 handouts, F-016 encounter builder, F-018 audio.
The table is deep on GM tools now; the weakest links are **first impressions** (bare landing, empty board, no tour), **launch safety** (no HTTP rate limits, uploads never cleaned up), **trust** (no backup/export, no accounts to reclaim a GM seat), **reach** (phones), and the **headline Foundry feature** (walls & vision). Builder-reported gaps get their own items: compendium 237/300 + SRD audit (F-043), sheet↔token AC/conditions sync (F-044), HTTP rate limits + orphaned uploads (F-042).
**Parallel lanes for the top 10:** each sits in a different module. Only F-042 (core) and F-040 (core render loop) both touch core — the Architect should not take both at once; F-015 mobile reports its few core touches. F-045 and F-060 share `lighting`, F-026 and F-056 share `gridcal`: give each pair to one builder.

---

## Index (ranked)

In-progress items first, then todo by rank, then shipped.

| # | ID | Title | Size | Module(s) | Deps | Status |
|---|---|---|---|---|---|---|
| 1 | F-012 | Handouts | S | `handouts` | foundation | done |
| 2 | F-016 | Encounter builder (SRD) | M | `encounter` | F-011, F-002 | done |
| 3 | F-018 | Sound & ambience | M | `audio` | foundation | done |
| 4 | F-042 | Platform hardening: HTTP rate limits & upload GC | S | `core` + `housekeeping` | foundation | done |
| 5 | F-041 | Onboarding, first-run & polished landing page | M | `onboarding` (+landing) | foundation, F-009 | done |
| 6 | F-044 | Sheet ↔ token link v2: AC & conditions sync | S | `sheetlink` | F-019 | done |
| 7 | F-015 | Mobile & touch support | M | `mobile` | foundation | done |
| 8 | F-045 | Token vision, walls & doors (lighting phase a) | L | `lighting` | F-004, F-007 | done |
| 9 | F-036 | Campaign backup export/import | M | `backup` | F-009 | done |
| 10 | F-043 | Compendium completeness (≥300) & SRD accuracy audit | M | `compendium` | F-011 | done |
| 11 | F-026 | Grid calibration (manual) for uploaded maps | S | `gridcal` | foundation | done |
| 12 | F-040 | Big-map performance (tiling, culling) | M | `perf` (+core) | foundation | done |
| 13 | F-013 | Simple accounts | M | `accounts` | foundation | done |
| 14 | F-023 | Accessibility pass | M | `a11y` | F-001, F-002 | todo |
| 15 | F-056 | Map auto-grid detection | S | `gridcal` | F-026 | done |
| 16 | F-030 | Hotkeys & command palette | M | `hotkeys` | foundation | todo |
| 17 | F-024 | Token ownership & permissions | S | `permissions` | foundation | todo |
| 18 | F-048 | Improv toolkit: SRD-based generators | S | `generators` | F-017 | done |
| 19 | F-037 | Random tables & generators | S | `tables` | foundation | todo |
| 20 | F-029 | Undo/redo for GM actions | M | `history` | foundation | todo |
| 21 | F-031 | Combat automation (attack → damage) | L | `combat` | F-002, F-008, F-019, F-044 | done |
| 22 | F-053 | PWA & connection resilience | S | `pwa` | foundation | done |
| 23 | F-052 | Internationalisation (i18n) | M | `i18n` | foundation | todo |
| 24 | F-046 | Spectator & stream mode | M | `spectator` | F-009, F-002, F-006 | done |
| 25 | F-020 | Map library | S | `maplibrary` | F-009, F-042 | done |
| 26 | F-022 | Macros & quick-roll bar | M | `macros` | foundation | todo |
| 27 | F-028 | SRD rules quick-reference | M | `rulesref` | foundation | todo |
| 28 | F-027 | Presence polish: avatars, typing, kick | S | `presence` | foundation | todo |
| 29 | F-054 | Weather & particle effects | S | `weather` | F-009 | todo |
| 30 | F-049 | Shared party inventory & loot | S | `partyloot` | F-008 | todo |
| 31 | F-047 | Session scheduling & RSVP | M | `schedule` | foundation | todo |
| 32 | F-033 | Rests & resource tracking | S | `resources` | F-008 | todo |
| 33 | F-021 | Dynamic lighting phase b: lights & darkvision | L | `lighting` | F-045 | todo |
| 34 | F-060 | Party vision sharing & "view as" | S | `lighting` | F-045, F-001 | done |
| 35 | F-050 | Combat log & encounter replay | M | `combatlog` | F-002, F-001 | done |
| 36 | F-034 | Session log export & recap | S | `logexport` | foundation | todo |
| 37 | F-039 | Focus/theater mode & themes | S | `theme` | foundation | todo |
| 38 | F-051 | Prefabs & content packs | M | `prefabs` | F-036, F-009 | todo |
| 39 | F-038 | Safety tools & moderation | S | `safety` | foundation | todo |
| 40 | F-025 | Token art tools (auto-crop/ring) | S | `tokenart` | foundation | todo |
| 41 | F-032 | Token auras & vision radius | S | `auras` | foundation | todo |
| 42 | F-035 | Hex & gridless modes | M | `gridmodes` | foundation | todo |
| 43 | F-055 | Cinematic scene mode | M | `cinematic` | F-009, F-039 | todo |
| 44 | F-057 | Procedural dungeon generator | M | `dungeon` | F-009 (+F-045, F-016, F-048) | done |
| 45 | F-059 | Discord & webhook integration | S | `webhooks` | foundation | todo |
| 46 | F-058 | Physical table mode | M | `tablemode` | F-015, F-046 | todo |
| 47 | F-001 | Token HP bars & conditions | M | `tokenstatus` | foundation | done |
| 48 | F-002 | Initiative tracker | M | `initiative` | foundation | done |
| 49 | F-003 | Ping & laser pointer | S | `ping` | foundation | done |
| 50 | F-004 | Fog of war (manual reveal) | M | `fog` | foundation | done |
| 51 | F-005 | Ruler & AoE templates | M | `measure` | foundation | done |
| 52 | F-006 | Whispers & private/GM rolls | S | `chat`, `dice` | foundation | done |
| 53 | F-007 | GM layer & hidden tokens | M | `layers` | foundation | done |
| 54 | F-008 | 5e SRD character sheets | L | `sheets` | foundation | done |
| 55 | F-009 | Scenes & campaign persistence | M | `scenes` | foundation | done |
| 56 | F-010 | Drawing & annotation | M | `draw` | foundation | done |
| 57 | F-011 | SRD monster compendium | M | `compendium` | foundation | done |
| 58 | F-014 | Dice animation (3D-feel) | M | `dice3d` | foundation | done |
| 59 | F-017 | Journal & notes | M | `journal` | F-009 | done |
| 60 | F-019 | Sheet ↔ token link & click-to-roll | M | `sheetlink` | F-008, F-001 | done |

---

## Feature details

### F-001 Token HP bars & conditions — M — `tokenstatus` — done
**Why:** Most-used combat info; tracking HP on paper is the #1 friction during online fights.
**AC:** GM sets max/current/temp HP on any token (right-click or token panel); bar shows over token (GM-only, owner-only, or all, per token); quick "−7"/"+5" input; ≥14 SRD conditions as icons (blinded, charmed, deafened, frightened, grappled, incapacitated, invisible, paralyzed, petrified, poisoned, prone, restrained, stunned, unconscious) + exhaustion level; at 0 HP a token gets a skull/dimmed state; syncs live to all clients; persisted.
**Deps:** foundation tokens.

### F-002 Initiative tracker — M — `initiative` — done
**Why:** Combat is the core loop; Owlbear lacks one built in, Roll20's is clunky.
**AC:** GM "Start combat" adds selected tokens; players can roll their own (`/init` or button, uses dice module); auto-sort with tie-break by DEX mod/manual drag; Next/Prev turn, round counter; active token highlighted on map and camera optionally pans to it; hidden tokens' entries hidden from players; "End combat" clears; persists across reload.
**Deps:** foundation dice + tokens.

### F-003 Ping & laser pointer — S — `ping` — done
**Why:** "Over here!" is constant in remote play. Cheap, delightful.
**AC:** Alt+click (long-press on touch) creates an animated ripple at that point, coloured per user, visible to all; GM Shift+Alt+click pings and pans everyone's camera to it; hold-drag shows a fading laser trail; rate limited (≤5/sec/user).
**Deps:** foundation canvas.

### F-004 Fog of war (manual reveal) — M — `fog` — done
**Why:** Exploration and surprise are central; GMs expect this from day one.
**AC:** Per-scene toggle; map starts fully fogged for players, GM sees it at 50% opacity; GM reveals/hides with rectangle, polygon, and brush tools; "Reveal all" / "Reset"; player tokens and hidden areas fully opaque on player clients (no data leakage: GM-hidden regions are not sent to players or are masked server-side); persisted.
**Deps:** foundation canvas. Precedes F-021.

### F-005 Ruler & AoE templates — M — `measure` — done
**Why:** Movement and spell areas cause most rules disputes.
**AC:** Ruler drag shows distance in feet (5 ft/square default, scene-configurable; 5e diagonal rule option 5/5 or 5/10/5); ruler is broadcast to others while dragging; templates: cone, line, circle (sphere), square (cube) with size input; template highlights affected grid cells; templates can be placed persistently and deleted; colour per user.
**Deps:** foundation grid.

### F-006 Whispers & private/GM rolls — S — `chat`, `dice` — done
**Why:** Secret info (insight checks, notes to GM) is essential and missing in many lightweight VTTs.
**AC:** `/w <name> msg` and `/w gm msg`; `/gmroll` and `/broll` (blind: only GM sees result); whispers styled distinctly; recipients autocomplete; server never sends whispers to non-recipients (test this).
**Deps:** foundation chat. Touches chat only via its extension hook.

### F-007 GM layer & hidden tokens — M — `layers` — done
**Why:** GMs need to stage ambushes and notes without players seeing.
**AC:** Layers: Map, Objects, Tokens, GM (top to bottom); GM can move a token between layers; GM layer and hidden tokens never sent to player clients (server filters); GM sees hidden items as translucent; "reveal" animates the token in for players; lock layer to prevent accidental drags.
**Deps:** foundation tokens.

### F-008 5e SRD character sheets — L — `sheets` — done
**Why:** The thing that keeps campaigns on a platform (Owlbear's biggest gap).
**AC:** Sheet with ability scores (auto mods), proficiency bonus by level, saves, the 18 skills with proficiency/expertise, AC, HP, speed, hit dice, death saves, attacks, spells by level with slots, inventory, features, notes; SRD-only dropdown data (classes, races/species, backgrounds in SRD); every number clickable to roll in chat; player edits own sheet, GM edits all; JSON import/export; live sync. Split: (a) core stats & rolls, (b) spells & inventory.
**Deps:** foundation dice/chat.

### F-009 Scenes & campaign persistence — M — `scenes` — done
**Why:** Real campaigns need multiple maps and nothing lost on refresh or restart.
**AC:** A room = campaign with multiple scenes (map + tokens + fog + drawings); GM scene list, create/rename/duplicate/delete; "Move players here" pulls everyone; GM can preview a scene without moving players; all state survives server restart; reopening a room code restores last active scene.
**Deps:** foundation rooms.

### F-010 Drawing & annotation — M — `draw` — done
**Why:** Fast sketching of improvised rooms and tactical plans.
**AC:** Freehand, line, rect, ellipse, text tools; colour/width; eraser and "clear mine"/"clear all (GM)"; drawings on Map or GM layer; select and delete; smoothing; synced live; persisted per scene.
**Deps:** foundation canvas.

### F-011 SRD monster compendium — M — `compendium` — done
**Why:** GMs spend most prep time copying stat blocks.
**AC:** Bundled SRD monster JSON (≥300 SRD creatures, CC-BY attribution shown); search/filter by name, CR, type; stat block view with clickable attacks/saves that roll; drag a monster onto the map → token with HP (avg or rolled) and size-correct footprint; GM-only by default.
**Deps:** foundation tokens/dice.
**Follow-up (refresh 2):** shipped 237 creatures (<300 target) and blocks need a line-by-line SRD audit → **F-043**.

### F-012 Handouts — S — `handouts` — done
**Why:** Letters, maps and portraits are a classic immersion moment.
**AC:** GM uploads image or writes text handout; show to all or selected players as a modal popup; players keep a "received handouts" list; GM can revoke.
**Deps:** foundation uploads.

### F-013 Simple accounts — M — `accounts` — done
**Why:** Return to your campaigns from any device; GM ownership of rooms.
**AC:** Optional sign-up with username + password (scrypt hash) or magic link later; guest play still works; "My campaigns" list; GM role bound to account (reclaim GM after closing browser); session cookie httpOnly; rate-limited login.
**Deps:** foundation rooms.
**Note (refresh 2):** promoted to top 10 — GM reclaim across devices is now the top support pain with persistent campaigns; also unlocks per-account map library (F-020) and prefab library (F-051). Login rate limits reuse F-042 middleware.

### F-014 Dice animation (3D-feel) — M — `dice3d` — done
**Why:** Rolling dice is the emotional core of the game; flat text loses the drama.
**AC:** Animated dice tumble over the canvas for every roll (deterministic: animation lands on the server-decided result); visible to all; per-user dice colour; can be disabled per user; crits/fumbles highlighted; respects prefers-reduced-motion; no external CDN required.
**Deps:** foundation dice.

### F-015 Mobile & touch support — M — `mobile` — done
**Why:** Many players join from phones/tablets; Owlbear wins here.
**AC:** Pinch-zoom, two-finger pan, tap-select, drag-move tokens; responsive layout: chat/dice as bottom sheet on <768px; usable on iOS Safari and Android Chrome; no hover-only features (long-press replaces right-click).
**Deps:** foundation canvas/UI. Minimal core touches — report them.
**Note (refresh 2):** promoted — many modules now add floating windows (sheets, journal, stat blocks); audit each for touch and the bottom-sheet layout. Touch-test 3D dice and fog brush.

### F-016 Encounter builder (SRD) — M — `encounter` — done
**Why:** Fast, balanced encounters are top GM-prep pain.
**AC:** Choose party size/level; add SRD monsters; shows XP budget & difficulty (SRD thresholds); save encounters; "Deploy" places tokens on the current scene (hidden or visible) and adds them to initiative.
**Deps:** F-011, F-002.

### F-017 Journal & notes — M — `journal` — done
**Why:** Campaign memory: NPCs, locations, quests, in one place.
**AC:** Markdown-lite entries with folders; per-entry visibility (GM-only, all, specific players); players have private notes; link entries to tokens/map pins; search.
**Deps:** F-009.

### F-018 Sound & ambience — M — `audio` — done
**Why:** Alchemy shows audio is a huge immersion multiplier.
**AC:** GM uploads/plays tracks; playlists with loop/shuffle; multiple layered ambience channels (e.g. rain + tavern) with volumes; synced start for all clients (late joiners join mid-track); per-player master volume and mute; crossfade on scene change optional.
**Deps:** foundation uploads.

### F-019 Sheet ↔ token link & click-to-roll — M — `sheetlink` — done
**Why:** D&D Beyond Maps' best feature: token HP *is* the sheet HP.
**AC:** Link a token to a sheet; HP/AC/conditions sync both ways; double-click token opens sheet; token context menu lists attacks/saves to roll; initiative uses sheet's init bonus.
**Deps:** F-008, F-001.
**Follow-up (refresh 2):** HP sync shipped; AC and conditions sync did not → **F-044**.

### F-020 Map library — S — `maplibrary` — done
**Why:** Reuse maps across scenes/campaigns; less re-uploading.
**AC:** Per-account/campaign gallery of uploaded maps with thumbnails; tags; "new scene from map"; delete removes file if unused; storage usage shown.
**Deps:** F-009.

### F-021 Dynamic lighting phase b: lights & darkvision — L — `lighting` — todo
**Why:** The headline Foundry feature, paywalled on Roll20. Huge differentiator if free and fast.
**AC:** GM draws walls/doors (open/close/lock) on a scene; tokens have vision (range, darkvision) and lights (bright/dim radius, colour); players see only what their tokens can see (raycast polygon), with explored areas remembered dim; GM sees all; 60fps with 50 walls & 10 lights on mid laptop. Split: (a) walls + line of sight, (b) lights + darkvision, (c) doors.
**Deps:** F-004.
**Re-scoped (refresh 2):** walls, doors and token vision/line of sight moved to **F-045** (ranked high). This item now covers phase b only: light sources (bright/dim radius, colour, animation), darkvision rendering, magical darkness, global scene light level. Deps: F-045.

### F-022 Macros & quick-roll bar — M — `macros` — todo
**Why:** Repeated rolls (attack + damage) should be one click.
**AC:** Users create named macros containing chat commands/dice expressions with variables (`@{str_mod}` from linked sheet when present); hotbar of 10 slots (keys 1–0); share macro with room; safe — no arbitrary JS.
**Deps:** foundation dice/chat (sheet vars optional after F-008).

### F-023 Accessibility pass — M — `a11y` — todo
**Why:** No major VTT is good at this; a real differentiator and the right thing to do.
**AC:** Keyboard token selection/move (Tab/arrow keys); ARIA live region announces rolls, turns, whispers; condition icons also shown as text labels on hover/focus; colour-blind-safe palette option; scalable UI font; WCAG AA contrast in all panels; lighthouse a11y ≥90.
**Deps:** F-001, F-002.
**Note (refresh 2):** include the floating windows (sheets, journal, bestiary) and 3D-dice chat masking (already screen-reader friendly) in the audit.

### F-024 Token ownership & permissions — S — `permissions` — todo
**Why:** Players moving the GM's monsters causes chaos.
**AC:** Token owners list; players can move only owned tokens; GM toggles "players can move all"; server enforces; ownership shown with coloured ring.
**Deps:** foundation tokens.

### F-025 Token art tools — S — `tokenart` — todo
**Why:** Good-looking tokens in one step without an external tool.
**AC:** Upload any image → circular crop with draggable focus and coloured border ring; size presets (Tiny–Gargantuan per SRD); default silhouette tokens shipped (original art only).
**Deps:** foundation uploads.

### F-026 Grid calibration for uploaded maps — S — `gridcal` — done
**Why:** Misaligned grids are a top complaint after map upload.
**AC:** "Align grid" tool: drag a box over 3x3 squares or set cell px + offset; live preview overlay; saved per scene.
**Deps:** foundation grid.
**Note (refresh 2):** automatic detection is **F-056** (same module); this item is the manual fallback tool and should ship first.

### F-027 Presence, avatars & invite link — S — `presence` — todo
**Why:** Know who's here; join via one link, not a code + steps.
**AC:** Shareable URL auto-joins room; player list with online dot, colour and avatar; "is typing" in chat; GM can rename/kick.
**Deps:** foundation rooms.
**Re-scoped (refresh 2):** invite link auto-join and the live presence list shipped in the foundation. Remaining: avatars, "is typing", GM rename/kick (kick may move to F-038).

### F-028 SRD rules quick-reference — M — `rulesref` — todo
**Why:** Stops "wait, what does grappled do?" stalls.
**AC:** Search SRD spells, conditions, actions, equipment; `/spell fireball` posts a card to chat; hovering a condition icon shows its rules text; SRD attribution.
**Deps:** foundation chat.

### F-029 Undo/redo for GM actions — M — `history` — todo
**Why:** One mis-drag shouldn't ruin a prepared scene.
**AC:** Ctrl+Z/Ctrl+Y for token move/create/delete, fog edits, drawings (last 50 per scene, per user); server-validated.
**Deps:** foundation; modules expose reversible ops via a shared event.

### F-030 Hotkeys & command palette — M — `hotkeys` — todo
**Why:** Speed for power GMs without cluttering UI for new players.
**AC:** Ctrl+K palette searching all actions (new scene, toggle fog, add to initiative...); modules register commands; `?` shows shortcut cheat sheet; rebindable.
**Deps:** foundation.

### F-031 Combat automation (attack → damage) — L — `combat` — done
**Why:** Foundry's power with Owlbear's simplicity: target, roll, apply.
**AC:** Select target token(s); attack roll compared to target AC (hit/miss shown, GM-only AC); damage button applies to target HP with resist/vuln/immune; saving-throw prompts to targets for AoE templates (from F-005); all automation optional per campaign.
**Deps:** F-002, F-008, F-019.
**Note (refresh 2):** needs target AC on tokens → depends on **F-044**; reads monsters via `services.compendium` and templates via `services.measure`.

### F-032 Token auras & vision radius — S — `auras` — todo
**Why:** Paladin auras, light radius, reach at a glance.
**AC:** Up to 2 aura rings per token (radius in ft, colour, visible to all/owner/GM); moves with token.
**Deps:** foundation tokens.

### F-033 Rests & resource tracking — S — `resources` — todo
**Why:** Spell slots, hit dice and limited uses are forgotten constantly.
**AC:** Custom counters on sheet (uses/max, recharge on short/long rest); Short/Long Rest buttons reset appropriately and post summary to chat.
**Deps:** F-008.

### F-034 Session log export & recap — S — `logexport` — todo
**Why:** Players love recaps; GMs need records.
**AC:** Export chat/roll log for a session as Markdown/HTML; filter by date; GM can pin "key moments" which appear in a recap.
**Deps:** foundation chat.

### F-035 Hex & gridless modes — M — `gridmodes` — todo
**Why:** Overland/hex crawls and theatre-of-the-mind maps.
**AC:** Scene grid type: square, hex (flat/pointy), none; snapping and ruler work in each.
**Deps:** foundation grid (coordinate with Architect).

### F-036 Campaign backup export/import — M — `backup` — done
**Why:** Trust: users never lose their campaign; no lock-in (a Roll20 complaint).
**AC:** GM downloads a zip/JSON of the campaign (scenes, tokens, sheets, journal, uploads); import creates a new campaign; versioned format.
**Deps:** F-009.
**Note (refresh 2):** promoted to top 10 — trust/no-lock-in, and F-042 room expiry and F-051 packs reuse its serialiser. Must include journal entries (`services.journal`), sheets, homebrew monsters, sheetlinks, drawings, fog, and upload files; round-trip test.

### F-037 Random tables & generators — S — `tables` — todo
**Why:** Improvisation helper for GMs.
**AC:** GM creates weighted tables; `/table loot` rolls and posts; ships a few original tables (names, tavern, weather).
**Deps:** foundation chat/dice.
**Note (refresh 2):** the weighted-table engine is shared with **F-048** generators; whichever ships first owns `services.tables`.

### F-038 Safety tools & moderation — S — `safety` — todo
**Why:** Healthy tables; public-facing site needs it.
**AC:** Anonymous X-card button (notifies GM + all without identity); lines & veils list per campaign; GM kick/ban by session; report link.
**Deps:** foundation rooms.

### F-039 Focus/theater mode & themes — S — `theme` — todo
**Why:** Immersion: hide UI for dramatic reveals; comfort for long sessions.
**AC:** Toggle to hide all panels (map only); dark/light/parchment themes; preference saved.
**Deps:** foundation UI.

### F-040 Big-map performance — M — `perf` (+core) — done
**Why:** Roll20 lag on large maps is a top complaint; speed is a core promise.
**AC:** 8k×8k map and 200 tokens stay ≥50fps pan/zoom on mid laptop; offscreen culling; image downscaling for zoomed-out view; socket move events throttled/batched; benchmark script in tests.
**Deps:** foundation; Architect owns core changes.
**Note (refresh 2):** more board overlays now exist (draw, measure, fog, dice3d, journal pins); include them in the benchmark. Coordinate with F-045 raycast budget.
**Shipped:** cached layer bands (copy on pan, stretch on zoom, re-bake only what changed), viewport culling, client-side mip levels + tiles for huge maps, token/HP sprites, coalesced token moves, a `?perf=1` HUD and a bench (`scripts/perf/`). Panning an 8k map with 300 tokens: 38–41 ms → 0.13 ms render per frame (60 fps), idle 0 renders. Numbers in `docs/PERF.md`. Touch follow-ups: Target in the token menu, second-finger tap = ruler waypoint, compact gridcal card on phones.

### F-041 Onboarding, first-run & polished landing page — M — `onboarding` (+ `public/index.html`, `landing.js`) — done
**Why:** The core is now deep (sheets, fog, layers, compendium, 3D dice), but a new GM gets an empty board and 10 tabs. Our first promise is "join in under 10 seconds" and our third is "players never need a tutorial". Today the landing page is a bare create/join form. First impressions decide whether a group stays.
**AC:** Landing page: hero with a short looping board preview (static capture, no video CDN), 3 value bullets, "Start a free table" as the main button, join-by-code as the second; works without JS for reading; Lighthouse performance ≥90 and a11y ≥90. **Demo table:** "Try a demo" creates a throwaway room preloaded with an original sample scene (map art we own, fog partly revealed, 3 tokens, one linked sample sheet, one SRD monster, a journal entry) that expires after 24 h. **GM first-run:** a 5-step skippable coach-mark tour (upload map → place token → invite players → roll → fog), shown once per browser and replayable from Help; an empty-state card on the board ("Drop a map image here" with drag-and-drop). **Player first-run:** a join screen that asks only for a name and colour, then a 3-tip toast (move your token, roll dice, Alt-click to ping). Invite panel with copy link and QR code. Nothing here needs an account.
**Deps:** foundation, F-009. Touches the landing files (owned this round) and adds `onboarding` client module; no server core changes except the demo-room seed endpoint.

### F-042 Platform hardening: HTTP rate limits & upload GC — S — `core` (Architect) + `housekeeping` — done
**Why:** Builders report two gaps that block any public launch: HTTP routes (room create, uploads, fog view, scene thumbs, `/api/compendium`) have no rate limits (sockets do), and uploaded files are never removed when nothing references them (deleted tokens, replaced fog views, abandoned rooms), so disks fill. Cheap now, very expensive after an abuse incident.
**AC:** A shared `httpRateLimit({ windowMs, max, key })` middleware in core (IP + room key), applied to every POST route: room create ≤10/h/IP, uploads ≤30/min/player, fog view ≤10/min, thumbs ≤10/min; 429 with `Retry-After` and a JSON error; tests. A `housekeeping` server module: modules register reference finders (`services.uploads.addRefSource((code) => urls[])`); a daily sweep (and a GM "Clean up storage" button) deletes files in `/uploads` older than 1 h that no room references; dry-run mode logs what it would delete; rooms untouched for N days (configurable, default 180) are flagged, never auto-deleted without a backup export (F-036). Per-room storage usage is reported (feeds F-020). Tests cover: file referenced by a token, map, fog view, handout, sheet portrait is never deleted.
**Deps:** foundation. Every module that stores URLs registers a ref source (one line each; list them in the changelog).

### F-043 Compendium completeness & SRD accuracy audit — M — `compendium` — done
**Why:** F-011 shipped 237 creatures against an AC of ≥300, and builders flagged that stat blocks need a line-by-line SRD accuracy review. GMs trust a bestiary only if it is complete and correct, and F-016 encounters and F-031 combat both read it.
**AC:** ≥300 SRD 5.1 creatures (fill the missing metallic dragon ages, remaining beasts, NPCs, undead, monstrosities, lycanthrope forms, swarms); a scripted audit diffs every block against the SRD 5.1 text (name, size, type, alignment, AC, HP/hit dice, speeds, abilities, saves, skills, resist/immune/vuln, senses, languages, CR, every action's to-hit and damage) and the report is committed with zero unresolved mismatches; variant forms (shapechangers) handled; the existing arithmetic tests still pass; an `srd-monsters.json` schema version bump with a migration for homebrew copies. No non-SRD names (test).
**Deps:** F-011. Coordinate with F-016 builder (read-only use of `services.compendium`).
**Shipped:** all 322 SRD 5.1 stat blocks. `scripts/srd-audit.js` checks every field against the official SRD 5.1 PDF (CC-BY-4.0), with the Open5e and 5e-database transcriptions as candidates: 0 unresolved, and the report is committed at `compendium/data/srd-audit-report.json`. Fixed 102 field mismatches in the old data, removed the non-SRD Banshee and the Monster Manual sidebars, added `schemaVersion` 2 with a homebrew read migration, and a Random monster button. See CHANGELOG.

### F-044 Sheet ↔ token link v2: AC & conditions sync — S — `sheetlink` — done
**Why:** F-019's AC promised "HP/AC/conditions sync both ways" but only HP shipped ("token conditions never touch the sheet", no AC on the token). F-031 combat needs target AC on the token, and players expect a condition set on the map to show on their sheet.
**AC:** Linked tokens expose the sheet's derived AC through `services.sheetlink.acOf(code, tokenId)` and on the token popover (visibility follows the HP-bar setting; GM always). Sheets get a Conditions & exhaustion block; conditions and exhaustion are mirrored both ways between sheet and every linked token, with the same loop-free mirroring as HP. Unlinked tokens keep token-only conditions. Leak tests: a player who cannot see the token or sheet receives neither AC nor conditions.
**Deps:** F-019, F-008, F-001. Small edits to `sheets-rules.js` schema (conditions field) — list them.
**Shipped:** AC via `services.sheetlink.acOf` + `sheetlink:state.ac` (popover chip); sheet `conditions`/`exhaustion` fields mirrored both ways; plus optional auto-created private NPC sheets for compendium/encounter spawns (rollable attacks). See CHANGELOG.

### F-045 Token vision & line of sight (dynamic lighting, phase a) — L — `lighting` — done
**Why:** This is the first slice of F-021, pulled forward. Walls and per-token vision are the main reason GMs pay for Foundry or Roll20 Pro. Fog, layers and `services.tokens.canSee` now exist, so the hard filtering plumbing is done and walls can plug into the same visibility check.
**AC:** GM wall tool (segments, polylines, snapping to grid corners; walls are GM-only data); doors as wall segments with open/closed/locked (players can open unlocked doors next to their tokens); each token has vision (on/off, range ft, darkvision ft); players see the union of their owned tokens' visibility polygons (raycast, computed client-side for drawing, **server-side for filtering**: tokens outside every owned token's vision are not sent, via a strict `addVisibilityFilter`); explored areas stay dimmed (memory per player per scene, persisted); GM sees everything and can "view as token"; works together with manual fog (both must allow); ≥55 fps with 100 wall segments and 20 vision sources on a mid laptop. Phase b (F-021 remainder) adds lights, colours and darkness.
**Deps:** F-004, F-007. Supersedes F-021 part (a)+(c); F-021 keeps lights.

### F-046 Spectator & stream mode — M — `spectator` — done
**Why:** Actual-play streams are how VTTs get discovered. No VTT has a good clean "camera" view: streamers crop Roll20 by hand. A read-only spectator link also lets friends and new players watch before joining.
**AC:** GM creates a spectator link (revocable, optional delay 0/30/60 s); spectators join with no name, cannot chat, roll, ping or see whispers, GM-only or private data (they get exactly the public player view of the players' scene); "Stream view" URL renders map only (no UI, transparent-friendly background option, 1080p/4k-safe), with optional overlays: initiative strip, last-roll card, active-turn banner; camera follows the active turn or a GM "director" camera that the GM drives; spectators don't count in the player list. Leak tests as for players, plus "spectator never receives anything a player-without-tokens wouldn't".
**Deps:** F-009, F-002, F-006.

### F-047 Session scheduling & RSVP — M — `schedule` — todo
**Why:** "When are we playing?" is the #1 reason groups fall apart; groups use Discord polls and calendar invites outside the VTT. Owning the next session date keeps the campaign on our platform between sessions.
**AC:** GM proposes one or more date/time options (time-zone aware, each player sees local time); players vote yes/maybe/no; GM locks a date → room header shows a countdown and "Next session" card on the landing page's recent tables; `.ics` download and Google/Outlook add-to-calendar links (no OAuth); recurring sessions (weekly/fortnightly); optional reminder via F-059 webhook. Works for guests (votes tied to player key).
**Deps:** foundation rooms; better with F-013.

### F-048 Improv toolkit: SRD-based generators — S — `generators` — done
**Why:** Players always ask the name of the innkeeper. AI-free, instant generators built on SRD tables (treasure, trinkets, encounters) plus original name lists turn the GM's biggest improvisation stalls into one click, and they cost nothing to run.
**AC:** Generators: NPC (name by culture list, appearance, trait, ideal, bond, flaw; all original or SRD), tavern/inn (name, owner, menu, rumour), shop inventory with SRD equipment prices, individual & hoard treasure by CR (SRD tables), trinket, weather, quick dungeon dressing. Each result card in a GM panel can be sent to chat, saved as a journal entry (F-017) or (NPC) turned into a token + NPC sheet. Seeded RNG so a result can be re-rolled per field ("lock" a field). `/gen npc`, `/gen loot cr5` chat commands. Data files carry SRD attribution.
**Deps:** F-017, F-008 (optional). Shares the weighted-table engine with F-037 (whichever ships first owns `services.tables`).

### F-049 Shared party inventory & loot distribution — S — `partyloot` — todo
**Why:** "Who has the rope?" and splitting gold are constant bookkeeping. No mainstream VTT does a shared party stash well.
**AC:** Room-wide party stash (items with qty, weight, value, notes; coins); GM drops loot into a "Pending loot" pool (from F-048 treasure or by hand); players claim items or the GM assigns them; "Split coins evenly" across present players; moving an item to a player adds it to their linked sheet's inventory (via `services.sheets.update`) and logs it to chat; GM-hidden items (unidentified) show a placeholder name to players until identified. Permissions enforced server-side.
**Deps:** F-008.

### F-050 Combat log & encounter replay — M — `combatlog` — done
**Why:** Post-fight disputes ("did I take 12 or 21?") and recaps. A turn-by-turn record of what happened is a unique, shareable artifact for streams and journals.
**AC:** While combat runs, record a timeline per round/turn: token positions (sampled at turn end), HP changes with source, conditions applied/removed, rolls (respecting each roll's visibility). After combat: summary (damage dealt/taken per combatant, crits, KOs, MVP) postable to chat or journal; "Replay" scrubber re-plays token movement and HP on the board for the GM and (public events only) players. Stored per scene, max 50 encounters per room. Hidden/GM-only events never enter a player's replay (test).
**Deps:** F-002, F-001; enriches F-034.

### F-051 Prefabs & content packs (share scenes, encounters, monsters) — M — `prefabs` — todo
**Why:** Reusable prep is how GMs save hours, and sharing it builds a community. This promotes the "Homebrew workshop" idea in a scoped, licence-safe form.
**AC:** Save as prefab: a token group (with HP, conditions, sheet link templates), a full scene (map, grid, walls, fog, tokens, notes), an encounter (F-016), a homebrew monster, a random table. Prefabs live in a personal library (F-013 account or browser-local for guests) and can be exported/imported as a versioned `.rollhaven-pack` (zip: JSON + images). Import validates against each module's schema and image magic bytes, and every pack carries an author + licence field (CC-BY/CC0/personal); packs containing SRD data keep the SRD attribution. No public marketplace in this item.
**Deps:** F-036 (same serialisation), F-009.

### F-052 Internationalisation (i18n) — M — `i18n` (+ all modules' strings) — todo
**Why:** Most VTTs are English-only or half-translated; German, French, Spanish, Portuguese and Polish D&D communities are large. SRD 5.2 has official translations in several languages, which lets us ship rules content too.
**AC:** `ctx.t(key, vars)` with ICU-style plurals; string catalogs per module (`public/js/modules/<m>.i18n.json`); language picker (browser default); RTL-safe layout check; English + 1 pilot language (Spanish or German) at 100% UI coverage; a lint test that fails on new hard-coded user-facing strings in migrated modules; dates/numbers via `Intl`. Rules data translation is out of scope here.
**Deps:** foundation. Do it before the module count grows further; migrate modules incrementally.

### F-053 PWA & connection resilience — S — `pwa` — done
**Why:** Flaky Wi-Fi at the table and phones sleeping mid-session cause most "I got kicked" moments. An installable app with cached assets also loads instantly.
**AC:** Web app manifest + service worker caching the app shell, module JS/CSS, SRD data and viewed map images (cache-busted by version); installable on Android/desktop, add-to-home-screen on iOS; reconnect banner with exponential backoff and full re-sync on reconnect (no duplicate rolls: idempotency keys for `dice:roll`/`chat:send`); offline read-only access to your own sheets and journal entries already loaded; Lighthouse PWA checks pass.
**Deps:** foundation; coordinate with Architect on socket reconnect.

### F-054 Weather & particle effects — S — `weather` — todo
**Why:** Promoted from the ideas pipeline. Cheap immersion: rain, snow, fog, embers, leaves per scene, synced. Alchemy-style atmosphere without video.
**AC:** Per-scene effect (rain, snow, fog bank, embers, ash, leaves, sandstorm) with intensity, wind direction, tint; drawn on a single canvas overlay above the map and below the UI; ≤1 ms/frame at 1080p; pauses in hidden tabs; respects prefers-reduced-motion (static tint instead) and a per-user "effects off"; optional pairing with an F-018 ambience track.
**Deps:** F-009; pairs with F-018.

### F-055 Cinematic scene mode — M — `cinematic` — todo
**Why:** Promoted from the ideas pipeline. Theatre-of-the-mind moments (arrival in a city, a villain reveal) deserve full-screen art, a title and music, not a battle map.
**AC:** GM creates "cinematic" scenes: full-bleed art with slow pan/zoom (Ken Burns), title/subtitle, narration text that types in, optional music cue (F-018) and weather (F-054); GM pushes it to all or chosen players and dismisses it; players can still chat and roll underneath; reduced-motion respected.
**Deps:** F-009, F-039; better with F-018.

### F-056 Map auto-grid detection — S — `gridcal` — done
**Why:** Upload a map, and the grid is aligned before you've noticed. Misaligned grids are the top complaint after upload; F-026's manual tool is the fallback.
**AC:** On upload, the client analyses the image (downscaled, edge/line autocorrelation in a Web Worker) and proposes cell size + offset with a confidence score; ≥85% correct on a test set of 20 varied gridded maps (original/test-licensed images); shows the proposed overlay with Accept / Adjust (opens F-026 tool); gridless maps detected as "no grid" and suggested a size from map dimensions (e.g. 5 ft per 70 px default). No server CPU.
**Deps:** F-026 (same module; ship together or right after).

### F-057 Procedural dungeon generator — M — `dungeon` — done
**Why:** Promoted from the ideas pipeline. A one-click dungeon with fog and walls ready makes us the fastest way to run a session with zero prep.
**AC:** Parameters: size, room count, corridor style, theme (crypt, cave, ruin), seed; generates a scene with a rendered map image (client canvas, original tiles), grid matched, fog fully on, walls and doors (when F-045 exists), numbered room keys as GM journal entries, and optional F-048 dressing/treasure and SRD encounter suggestions by party level (F-016). Same seed → same dungeon. Export PNG.
**Deps:** F-009; uses F-045, F-016, F-048 when present.

### F-058 Physical table mode — M — `tablemode` — todo
**Why:** Promoted from the ideas pipeline. Many groups play in person with a TV laid flat; no VTT targets them well. A second, huge market.
**AC:** "Table display" URL: map only, rotated to fit, fixed scale so 1 inch = 1 grid square (calibrate with an on-screen ruler), large touch targets; players join on phones as controllers (their sheets, dice, token move via a minimap); GM controls from a laptop or tablet; minis-friendly: optional hide-tokens mode when physical miniatures are used.
**Deps:** F-015, F-046 (shares the UI-less view).

### F-059 Discord & webhook integration — S — `webhooks` — todo
**Why:** Promoted from the ideas pipeline in its cheapest form. Most groups live in Discord; posting invites, session reminders and public rolls there pulls players back in.
**AC:** GM pastes a Discord (or generic) webhook URL (validated, stored server-side, never sent to players); choose events: session reminders (F-047), public rolls, session start/end, recap posts; rate limited and batched; SSRF-safe (https only, Discord host allow-list for the Discord preset, no private IPs). No bot hosting.
**Deps:** foundation; better with F-047, F-034.

### F-060 Token vision sharing & "view as" (party vision UX) — S — `lighting` — done
**Why:** Once F-045 exists, the table needs the small things that make vision playable: share vision with the party, GM "view as player", and blindness/darkness conditions that affect vision.
**AC:** Per token "share vision with party"; GM "view as <player>" toggle that shows exactly what that player receives; the blinded condition (F-001) removes a token's vision; invisible tokens are excluded from others' vision unless they have truesight/blindsight ranges set; all server-filtered with leak tests.
**Deps:** F-045, F-001.

### F-061 Room security: lock, join approval, kick & ban — M — `roomsecurity` — done
**Why:** Anyone with the room code can join as a player (and a spectator can read the code in devtools); the GM has no way to remove a disruptive player.
**AC:** Join policy per room: open (default, backward compatible), approval required (new joiners wait in a lobby; GM approves/denies from a toast and a list; existing seats rejoin freely), locked (existing seats only). Invite links with a secret token bypass approval (revocable, optional expiry and use count). GM kick (disconnect, seat kept) and ban (key reset, account link removed, rejoin blocked by seat and optionally by a salted IP hash), unban list; add co-GM / transfer ownership. Join attempts rate limited; blocked users get the same answer as for a room that does not exist. Players tab section for GMs; lobby screen with cancel; landing join flow knows about approval. Backup exports policy + bans (never invite secrets). Spectators unaffected.
**Deps:** foundation; uses F-013, F-036, F-046.

## Ideas pipeline (speculative / wow — later rounds)

Promoted in refresh 2: cinematic mode → F-055, weather → F-054, physical table → F-058, dungeon generator → F-057, Discord → F-059, homebrew workshop → F-051 (packs, no marketplace yet).

1. **Auto-walls from map image** — detect walls/doors from an uploaded battlemap (edge detection + GM tidy-up) so F-045 lighting takes seconds. Next after F-045 + F-056 (shares the image-analysis worker).
2. **Animated maps** — WebM/MP4 map backgrounds with fog/lighting still working (needs fog player-view rework: no single still image).
3. **Built-in voice/video** — WebRTC mesh for ≤6 players, optional token-proximity audio. Needs TURN hosting; cost risk.
4. **Public pack gallery** — browse/share F-051 packs with licence checks and moderation (needs F-013, F-038).
5. **Opt-in GM assistant** — NPC/recap drafting from the chat log. Keep optional and off by default; the AI-free generators (F-048) come first.
6. **Character builder wizard** — guided SRD level-1 creation (species → class → background → point buy) feeding F-008 sheets; strong onboarding for new players.
7. **Hex-crawl overland mode** — on top of F-035: travel pace, random encounter checks per hex, weather from F-048.

---

## Sources
- [EN World: My experience with popular D&D VTT tools](https://www.enworld.org/goto/post?id=9728249)
- [EN World: What VTT(s) do you most dislike and why?](https://www.enworld.org/goto/post?id=9595381)
- [r/rpg: My experience with popular D&D VTT tools](https://libreddit.winscloud.net/r/rpg/comments/1mp17wx/my_experience_with_popular_dd_vtt_tools/n8ggbe0/?context=3)
- [Arcane Eye: The 8 Best D&D VTTs](https://arcaneeye.com/dm-tools-5e/best-dnd-vtts/)
- [Fantasy Grounds VTT comparison](https://fantasygrounds.com/vtt-comparison.php)
