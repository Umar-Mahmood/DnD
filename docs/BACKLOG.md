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

## Refresh 3 (2026-12-30): from breadth to depth

**Shipped since refresh 2:** 45 features (every row marked done), including F-031 combat automation, F-045/F-060 vision, F-046 spectator, F-047 scheduling, F-050 combat log, F-051 packs, F-053 PWA, F-055 cinematic, F-057 dungeon generator, F-059 Discord and F-061 room security. **Corrections:** darkvision and scene light shipped with F-045, so F-021 now covers placed light sources only. Single-owner tokens have been enforced on the server since the foundation, so F-024 shrinks to multi-owner plus a "move all" toggle. GM kick and ban shipped in F-061, so F-027 now covers avatars and "is typing" only.
**In progress:** F-062 UX navigation overhaul (QA sweep #2 UX verdict), F-064 lighting perf + vision-aware filtering (QA P1, O11). F-058 table mode and F-063 Sheets v3 (with F-033 rests) are done.

**Thesis.** On breadth we now beat Roll20 and cover more than Owlbear. To be the best D&D site on the internet, the next round is about **depth and quality**:
1. **Reachable and stays up:** a copy-paste public deployment, then proof under load (F-065, F-066).
2. **Rules depth where play stalls:** conditions apply themselves, class features take one click, players know what to do on their turn (F-067, F-068, F-070).
3. **Everyone can play:** WCAG 2.2 AA with real screen-reader play, and tables that don't speak English (F-023, F-052).
4. **Power without plugins:** safe macros and triggers instead of Foundry's breakable JS modules (F-022, F-069).
5. **Campaign-scale play:** GM screen, calendar, hex grids, travel (F-071, F-072, F-035, F-073).
6. **Polish and delight:** token FX, dice stats, initiative variants (F-074, F-076, F-077).

**Quality bar for every new item:** a docs entry, keyboard and screen-reader path, strings through `ctx.t` once F-052 lands, a leak test for anything per-player, a backup contributor for persisted state, and perf HUD numbers for anything on the board.

**Parallel lanes for the top 10:** each is in a different module. Watch for these overlaps:
- F-023 (a11y) and F-052 (i18n) both touch every module's markup and strings. Start both after F-062 lands, and never put them on the same module on the same day. F-023 starts with the board and live region, and F-052 follows module by module.
- F-066 waits for F-064 so it measures the fixed lighting, and runs on the F-065 image.
- F-067 owns `combat-rules.js`. F-068 and F-070 go through `services.combat` and do not copy rules.
- F-028 and F-071 go to one builder, as do F-074 and F-025.
**Moved to ideas:** WebRTC voice/video (TURN hosting cost and privacy; most groups already use Discord).

---

## Index (ranked)

In-progress items first, then todo by rank, then shipped. Re-ranked in refresh 3 (2026-12-30).

| # | ID | Title | Size | Module(s) | Deps | Status |
|---|---|---|---|---|---|---|
| 1 | F-062 | UX navigation overhaul (grouped tabs, visibility switch, links hub) | M | `shell` (+tab registrations) | F-041, F-015 | in-progress |
| 2 | F-063 | Sheets v3: SRD spells, character builder, level-up | L | `sheets` + `spells` | F-008, F-031 | done |
| 3 | F-064 | Lighting perf & vision-aware filtering (QA P1, O11) | M | `lighting` + `visibility` | F-045, F-060 | in-progress |
| 4 | F-033 | Rests & resource tracking | S | `resources` | F-008 | done |
| 5 | F-058 | Physical table mode | M | `tablemode` | F-015, F-046 | done |
| 6 | F-065 | Self-hosting & public deployment kit | M | `deploy` | F-042, F-036 | done |
| 7 | F-067 | Condition effects automation | M | `combat` | F-031, F-044 | done |
| 8 | F-023 | Accessibility: WCAG 2.2 AA & screen-reader play | M | `a11y` | F-062 (+F-001, F-002) | done |
| 9 | F-066 | Load & soak testing: 100 concurrent rooms | M | `loadtest` | F-064, F-065 | todo |
| 10 | F-070 | "My turn" helper for players | M | `turnhelper` | F-002, F-031, F-063 | done |
| 11 | F-022 | Macros & quick-roll bar | M | `macros` | foundation | todo |
| 12 | F-052 | Internationalisation (i18n) | M | `i18n` | F-062 | todo |
| 13 | F-028 | SRD rules quick-reference | M | `rulesref` | foundation | done |
| 14 | F-071 | GM screen (SRD reference + party glance) | M | `gmscreen` (+`rulesref`) | F-028, F-008, F-002 | done |
| 15 | F-068 | SRD class features automation | L | `features` | F-063, F-033, F-031 | done |
| 16 | F-035 | Hex & gridless modes | M | `gridmodes` | foundation | done |
| 17 | F-029 | Undo/redo for GM actions | M | `history` | foundation | todo |
| 18 | F-030 | Hotkeys & command palette | M | `hotkeys` | foundation | todo |
| 19 | F-072 | In-world calendar, moons & campaign timeline | M | `calendar` | F-017 | done |
| 20 | F-074 | Token FX & procedural token art | M | `tokenfx` | F-040, F-001 | todo |
| 21 | F-025 | Token art tools (auto-crop/ring) | S | `tokenart` → folded into `tokenfx` (F-074) | foundation | todo |
| 22 | F-021 | Dynamic lighting phase b: light sources & magical darkness | L | `lighting` | F-045, F-064 | todo |
| 23 | F-069 | Triggers, traps & regions | M | `triggers` | F-022, F-031, F-045 | todo |
| 24 | F-038 | Safety tools & moderation | S | `safety` | foundation | todo |
| 25 | F-076 | Dice stats & "dice goblin" awards | S | `dicestats` | F-006 | todo |
| 26 | F-077 | Initiative variants & legendary actions | S | `initiative` | F-002, F-011 | todo |
| 27 | F-073 | Overland travel & hexcrawl | M | `travel` | F-035 (+F-072, F-037) | done |
| 28 | F-032 | Token auras & vision radius | S | `auras` | foundation | todo |
| 29 | F-034 | Session log export & recap | S | `logexport` | foundation | todo |
| 30 | F-075 | Community pack gallery | L | `gallery` | F-051, F-013, F-038 | todo |
| 31 | F-024 | Token ownership v2: multi-owner, "move all" | S | `permissions` | foundation | todo |
| 32 | F-027 | Presence polish: avatars, typing | S | `presence` | foundation | todo |
| 33 | F-037 | Random tables & generators | S | `tables` | foundation | todo |
| 34 | F-039 | Focus/theater mode & themes | S | `theme` | foundation | todo |
| 35 | F-012 | Handouts | S | `handouts` | foundation | done |
| 36 | F-016 | Encounter builder (SRD) | M | `encounter` | F-011, F-002 | done |
| 37 | F-018 | Sound & ambience | M | `audio` | foundation | done |
| 38 | F-042 | Platform hardening: HTTP rate limits & upload GC | S | `core` + `housekeeping` | foundation | done |
| 39 | F-041 | Onboarding, first-run & polished landing page | M | `onboarding` (+landing) | foundation, F-009 | done |
| 40 | F-044 | Sheet ↔ token link v2: AC & conditions sync | S | `sheetlink` | F-019 | done |
| 41 | F-015 | Mobile & touch support | M | `mobile` | foundation | done |
| 42 | F-045 | Token vision, walls & doors (lighting phase a) | L | `lighting` | F-004, F-007 | done |
| 43 | F-036 | Campaign backup export/import | M | `backup` | F-009 | done |
| 44 | F-043 | Compendium completeness (≥300) & SRD accuracy audit | M | `compendium` | F-011 | done |
| 45 | F-026 | Grid calibration (manual) for uploaded maps | S | `gridcal` | foundation | done |
| 46 | F-040 | Big-map performance (tiling, culling) | M | `perf` (+core) | foundation | done |
| 47 | F-013 | Simple accounts | M | `accounts` | foundation | done |
| 48 | F-056 | Map auto-grid detection | S | `gridcal` | F-026 | done |
| 49 | F-048 | Improv toolkit: SRD-based generators | S | `generators` | F-017 | done |
| 50 | F-031 | Combat automation (attack → damage) | L | `combat` | F-002, F-008, F-019, F-044 | done |
| 51 | F-053 | PWA & connection resilience | S | `pwa` | foundation | done |
| 52 | F-046 | Spectator & stream mode | M | `spectator` | F-009, F-002, F-006 | done |
| 53 | F-020 | Map library | S | `maplibrary` | F-009, F-042 | done |
| 54 | F-054 | Weather & particle effects | S | `weather` | F-009 | done |
| 55 | F-049 | Shared party inventory & loot | S | `partyinv` | F-008 | done |
| 56 | F-047 | Session scheduling & RSVP | M | `schedule` | foundation | done |
| 57 | F-060 | Party vision sharing & "view as" | S | `lighting` | F-045, F-001 | done |
| 58 | F-050 | Combat log & encounter replay | M | `combatlog` | F-002, F-001 | done |
| 59 | F-051 | Prefabs & content packs | M | `packs` | F-036, F-009 | done |
| 60 | F-055 | Cinematic scene mode | M | `cinematic` | F-009, F-039 | done |
| 61 | F-057 | Procedural dungeon generator | M | `dungeon` | F-009 (+F-045, F-016, F-048) | done |
| 62 | F-059 | Discord & webhook integration | S | `webhooks` | foundation | done |
| 63 | F-001 | Token HP bars & conditions | M | `tokenstatus` | foundation | done |
| 64 | F-002 | Initiative tracker | M | `initiative` | foundation | done |
| 65 | F-003 | Ping & laser pointer | S | `ping` | foundation | done |
| 66 | F-004 | Fog of war (manual reveal) | M | `fog` | foundation | done |
| 67 | F-005 | Ruler & AoE templates | M | `measure` | foundation | done |
| 68 | F-006 | Whispers & private/GM rolls | S | `chat`, `dice` | foundation | done |
| 69 | F-007 | GM layer & hidden tokens | M | `layers` | foundation | done |
| 70 | F-008 | 5e SRD character sheets | L | `sheets` | foundation | done |
| 71 | F-009 | Scenes & campaign persistence | M | `scenes` | foundation | done |
| 72 | F-010 | Drawing & annotation | M | `draw` | foundation | done |
| 73 | F-011 | SRD monster compendium | M | `compendium` | foundation | done |
| 74 | F-014 | Dice animation (3D-feel) | M | `dice3d` | foundation | done |
| 75 | F-017 | Journal & notes | M | `journal` | F-009 | done |
| 76 | F-019 | Sheet ↔ token link & click-to-roll | M | `sheetlink` | F-008, F-001 | done |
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

**Re-scoped (refresh 3):** darkvision and bright/dark scene light shipped in F-045. Remaining: placed light sources (bright/dim radius, colour, flicker), token-carried lights (torch/lantern/light-cantrip presets), dim-light rendering, magical darkness, ambient light per scene. Same builder as F-064 (same module), after it lands.
### F-022 Macros & quick-roll bar — M — `macros` — todo
**Why:** Repeated rolls (attack + damage) should be one click.
**AC:** Users create named macros containing chat commands/dice expressions with variables (`@{str_mod}` from linked sheet when present); hotbar of 10 slots (keys 1–0); share macro with room; safe — no arbitrary JS.
**Deps:** foundation dice/chat (sheet vars optional after F-008).

**Refresh 3:** "safe" means a small declarative macro language that the server interprets: a sequence of chat commands (`/roll`, `/attack <name> @target`, `/save DEX 15`, `/w gm`), `@{sheet.path}` variables, prompts `?{Bonus|0}`, and step and output budgets. No eval and no JS. F-069 triggers reuse the interpreter. The hotbar also shows in the F-058 phone controller.
### F-023 Accessibility pass — M — `a11y` — done
**Why:** No major VTT is good at this; a real differentiator and the right thing to do.
**AC:** Keyboard token selection/move (Tab/arrow keys); ARIA live region announces rolls, turns, whispers; condition icons also shown as text labels on hover/focus; colour-blind-safe palette option; scalable UI font; WCAG AA contrast in all panels; lighthouse a11y ≥90.
**Deps:** F-001, F-002.
**Note (refresh 2):** include the floating windows (sheets, journal, bestiary) and 3D-dice chat masking (already screen-reader friendly) in the audit.

**Re-scoped (refresh 3):** target **WCAG 2.2 AA**, including 2.4.11 (focus not obscured), 2.5.7 (every drag has a click or keyboard alternative) and 2.5.8 (target size). **Screen-reader play:** the board is a navigable list of the tokens you can see, with grid coordinates, distance from your token and HP state in words. Move by arrow keys or typed coordinates, with announcements. Turns, rolls, damage and whispers are announced through the live region. Done when a full combat has been played end to end with NVDA + Firefox and VoiceOver + Safari. axe-core in CI reports zero serious issues per panel. Includes reduced-motion and high-contrast themes. Starts after F-062 lands.

**Shipped (2026-12-30):** see docs/ACCESSIBILITY.md (conformance notes, known gaps). axe: 188 serious/critical before, 0 after on 90+ views. Open follow-up: the NVDA + Firefox / VoiceOver + Safari end-to-end combat run by a human tester.
### F-024 Token ownership & permissions — S — `permissions` — todo
**Why:** Players moving the GM's monsters causes chaos.
**AC:** Token owners list; players can move only owned tokens; GM toggles "players can move all"; server enforces; ownership shown with coloured ring.
**Deps:** foundation tokens.

**Re-scoped (refresh 3):** single owner (`ownerId`) with server-enforced moves shipped in the foundation. Remaining: multiple owners per token, the GM "players can move all" toggle, and an owner-coloured ring (with F-074).
### F-025 Token art tools — S — `tokenart` — todo
**Why:** Good-looking tokens in one step without an external tool.
**AC:** Upload any image → circular crop with draggable focus and coloured border ring; size presets (Tiny–Gargantuan per SRD); default silhouette tokens shipped (original art only).
**Deps:** foundation uploads.

**Refresh 3:** folded into F-074 (same builder, same token render path).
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

**Re-scoped (refresh 3):** kick and ban shipped in F-061. Remaining: avatars (upload, or generated by F-074) and "is typing".
### F-028 SRD rules quick-reference — M — `rulesref` — done
**Why:** Stops "wait, what does grappled do?" stalls.
**AC:** Search SRD spells, conditions, actions, equipment; `/spell fireball` posts a card to chat; hovering a condition icon shows its rules text; SRD attribution.
**Deps:** foundation chat.

**Refresh 3:** build together with F-071 (one builder). This item is the SRD rules data, search and chat cards (`/rule`, `/spell`, condition hover). F-071 is the GM panel on top of it.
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

### F-033 Rests & resource tracking — S — `resources` — done
**Why:** Spell slots, hit dice and limited uses are forgotten constantly.
**AC:** Custom counters on sheet (uses/max, recharge on short/long rest); Short/Long Rest buttons reset appropriately and post summary to chat.
**Deps:** F-008.

**Refresh 3:** shipped with F-063 Sheets v3 (in the `sheets` module, not a separate `resources` one): sheet `resources` trackers with SRD recharge, Short / Long rest dialogs, GM party rests, chat summaries. `resourcesFor()` in `sheets-build.js` is the SRD class-resource table F-068 builds on.
### F-034 Session log export & recap — S — `logexport` — todo
**Why:** Players love recaps; GMs need records.
**AC:** Export chat/roll log for a session as Markdown/HTML; filter by date; GM can pin "key moments" which appear in a recap.
**Deps:** foundation chat.

### F-035 Hex & gridless modes — M — `gridmodes` — done
**Why:** Overland/hex crawls and theatre-of-the-mind maps.
**AC:** Scene grid type: square, hex (flat/pointy), none; snapping and ruler work in each.
**Deps:** foundation grid (coordinate with Architect).

**Refresh 3:** promoted, because F-073 travel/hexcrawl needs it. Must cover ruler, hex AoE templates, fog brush, token sizes on hex and gridless distance. Walls and vision are unaffected. The dungeon generator stays square-only.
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

### F-047 Session scheduling & RSVP — M — `schedule` — done
**Why:** "When are we playing?" is the #1 reason groups fall apart; groups use Discord polls and calendar invites outside the VTT. Owning the next session date keeps the campaign on our platform between sessions.
**AC:** GM proposes one or more date/time options (time-zone aware, each player sees local time); players vote yes/maybe/no; GM locks a date → room header shows a countdown and "Next session" card on the landing page's recent tables; `.ics` download and Google/Outlook add-to-calendar links (no OAuth); recurring sessions (weekly/fortnightly); optional reminder via F-059 webhook. Works for guests (votes tied to player key).
**Deps:** foundation rooms; better with F-013.

### F-048 Improv toolkit: SRD-based generators — S — `generators` — done
**Why:** Players always ask the name of the innkeeper. AI-free, instant generators built on SRD tables (treasure, trinkets, encounters) plus original name lists turn the GM's biggest improvisation stalls into one click, and they cost nothing to run.
**AC:** Generators: NPC (name by culture list, appearance, trait, ideal, bond, flaw; all original or SRD), tavern/inn (name, owner, menu, rumour), shop inventory with SRD equipment prices, individual & hoard treasure by CR (SRD tables), trinket, weather, quick dungeon dressing. Each result card in a GM panel can be sent to chat, saved as a journal entry (F-017) or (NPC) turned into a token + NPC sheet. Seeded RNG so a result can be re-rolled per field ("lock" a field). `/gen npc`, `/gen loot cr5` chat commands. Data files carry SRD attribution.
**Deps:** F-017, F-008 (optional). Shares the weighted-table engine with F-037 (whichever ships first owns `services.tables`).

### F-049 Shared party inventory & loot distribution — S — `partyinv` — done
**Why:** "Who has the rope?" and splitting gold are constant bookkeeping. No mainstream VTT does a shared party stash well.
**AC:** Room-wide party stash (items with qty, weight, value, notes; coins); GM drops loot into a "Pending loot" pool (from F-048 treasure or by hand); players claim items or the GM assigns them; "Split coins evenly" across present players; moving an item to a player adds it to their linked sheet's inventory (via `services.sheets.update`) and logs it to chat; GM-hidden items (unidentified) show a placeholder name to players until identified. Permissions enforced server-side.
**Deps:** F-008.

### F-050 Combat log & encounter replay — M — `combatlog` — done
**Why:** Post-fight disputes ("did I take 12 or 21?") and recaps. A turn-by-turn record of what happened is a unique, shareable artifact for streams and journals.
**AC:** While combat runs, record a timeline per round/turn: token positions (sampled at turn end), HP changes with source, conditions applied/removed, rolls (respecting each roll's visibility). After combat: summary (damage dealt/taken per combatant, crits, KOs, MVP) postable to chat or journal; "Replay" scrubber re-plays token movement and HP on the board for the GM and (public events only) players. Stored per scene, max 50 encounters per room. Hidden/GM-only events never enter a player's replay (test).
**Deps:** F-002, F-001; enriches F-034.

### F-051 Prefabs & content packs (share scenes, encounters, monsters) — M — `packs` — done
**Why:** Reusable prep is how GMs save hours, and sharing it builds a community. This promotes the "Homebrew workshop" idea in a scoped, licence-safe form.
**AC:** Save as prefab: a token group (with HP, conditions, sheet link templates), a full scene (map, grid, walls, fog, tokens, notes), an encounter (F-016), a homebrew monster, a random table. Prefabs live in a personal library (F-013 account or browser-local for guests) and can be exported/imported as a versioned `.rollhaven-pack` (zip: JSON + images). Import validates against each module's schema and image magic bytes, and every pack carries an author + licence field (CC-BY/CC0/personal); packs containing SRD data keep the SRD attribution. No public marketplace in this item.
**Deps:** F-036 (same serialisation), F-009.

### F-052 Internationalisation (i18n) — M — `i18n` (+ all modules' strings) — todo
**Why:** Most VTTs are English-only or half-translated; German, French, Spanish, Portuguese and Polish D&D communities are large. SRD 5.2 has official translations in several languages, which lets us ship rules content too.
**AC:** `ctx.t(key, vars)` with ICU-style plurals; string catalogs per module (`public/js/modules/<m>.i18n.json`); language picker (browser default); RTL-safe layout check; English + 1 pilot language (Spanish or German) at 100% UI coverage; a lint test that fails on new hard-coded user-facing strings in migrated modules; dates/numbers via `Intl`. Rules data translation is out of scope here.
**Deps:** foundation. Do it before the module count grows further; migrate modules incrementally.

**Refresh 3:** wait for F-062, which moves most shell strings. Then migrate the shell and the five most-used player modules first (chat, dice, sheets, combat, initiative). Never run on the same module as F-023 at the same time. Pilot language: Spanish or German, whichever has a volunteer reviewer.
### F-053 PWA & connection resilience — S — `pwa` — done
**Why:** Flaky Wi-Fi at the table and phones sleeping mid-session cause most "I got kicked" moments. An installable app with cached assets also loads instantly.
**AC:** Web app manifest + service worker caching the app shell, module JS/CSS, SRD data and viewed map images (cache-busted by version); installable on Android/desktop, add-to-home-screen on iOS; reconnect banner with exponential backoff and full re-sync on reconnect (no duplicate rolls: idempotency keys for `dice:roll`/`chat:send`); offline read-only access to your own sheets and journal entries already loaded; Lighthouse PWA checks pass.
**Deps:** foundation; coordinate with Architect on socket reconnect.

### F-054 Weather & particle effects — S — `weather` — done
**Why:** Promoted from the ideas pipeline. Cheap immersion: rain, snow, fog, embers, leaves per scene, synced. Alchemy-style atmosphere without video.
**AC:** Per-scene effect (rain, snow, fog bank, embers, ash, leaves, sandstorm) with intensity, wind direction, tint; drawn on a single canvas overlay above the map and below the UI; ≤1 ms/frame at 1080p; pauses in hidden tabs; respects prefers-reduced-motion (static tint instead) and a per-user "effects off"; optional pairing with an F-018 ambience track.
**Deps:** F-009; pairs with F-018.

### F-055 Cinematic scene mode — M — `cinematic` — done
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

### F-058 Physical table mode — M — `tablemode` — done
**Why:** Promoted from the ideas pipeline. Many groups play in person with a TV laid flat; no VTT targets them well. A second, huge market.
**AC:** "Table display" URL: map only, rotated to fit, fixed scale so 1 inch = 1 grid square (calibrate with an on-screen ruler), large touch targets; players join on phones as controllers (their sheets, dice, token move via a minimap); GM controls from a laptop or tablet; minis-friendly: optional hide-tokens mode when physical miniatures are used.
**Deps:** F-015, F-046 (shares the UI-less view).

**Refresh 3:** done (2026-12-30). The display is a spectator link (`/tabledisplay.html#watch=…`); real-world scale from the GM's screen diagonal or a credit-card match on the TV; rotation 0/90/180/270; turn banner + dice per table side, mirrored initiative; GM camera (party / active turn / fixed area / whole map) with the TV's footprint on the GM map; minis mode hides party or all token discs; hot-seat view on the GM device. Phones use the normal mobile table (token move is direct drag there, not a minimap).
### F-059 Discord & webhook integration — S — `webhooks` — done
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

### F-062 UX navigation overhaul — M — `shell` (+ tab registrations) — in-progress
**Why:** In QA sweep #2, new GMs hit 18 tabs in a 379 px strip with only 4 visible, fog and vision as two confusing systems, a black board for players without a token, and seat, invite and spectator links scattered across three tabs.
**AC:** Tabs grouped (*Play* / *Scene* / *Prep* / *Table*) with a visible overflow cue, and the same groups in the phone bottom sheet. A scene-level "Visibility: none / fog / vision" switch. An empty player board shows a hint (place a token, or ask the GM). One **Links** hub (invite, seat, spectator, table display) that says who gets which link. A neutral "Round N" banner for hidden turns (O12). Join cards no longer cover the composer (O14).
**Deps:** F-041, F-015.

### F-063 Sheets v3: SRD spells, character builder, level-up — L — `sheets` + `spells` — done
**Why:** The sheet is the player's home, and making a character fills the first 20 minutes of every new player's night. Promotes ideas-pipeline #6.
**AC:** SRD spell list (with attribution), searchable. Prepared and known spells, slots by class level. Casting creates an F-031 combat card (attack or save, upcast). A guided level-1 builder (species, class, background, ability scores by standard array, point buy or roll, equipment, spells) that always produces a valid sheet. A level-up wizard (HP roll or average, new SRD features, ASI or SRD feat, new spells). F-033 rests and resources are included.
**Deps:** F-008, F-031.

**Done (2026-12-30):** 319 SRD 5.1 spells (audited against the PDF, 0 unresolved) with a browser (B / Ctrl+K), click-to-cast (slot or pact slot, upcast, ritual, combat attack/save cards, concentration on sheet + linked tokens), builder wizard for every SRD class × species at levels 1-20, level-up incl. multiclass, F-033 rests. Not automated yet (F-068): feature effects such as Disciple of Life bonus healing, Sneak Attack, Divine Smite, Wild Shape; per-class spellcasting ability on multiclass sheets (one sheet-wide ability).

### F-064 Lighting perf & vision-aware filtering — M — `lighting` + `visibility` — in-progress
**Why:** QA P1: with vision on (200 tokens, 400 walls, 6 players) one token move costs about 65 ms of server CPU and one wall about 140 ms, so a few players dragging can saturate a server. QA O11: templates, drawings, pings and pins are filtered by fog only, and their labels leak through devtools.
**AC:** In the QA worst case, a token move costs ≤10 ms and a wall add ≤25 ms of server CPU (bounding-box reject, incremental explored raster, per-player caches). measure, draw, ping and journal use `services.visibility`, with per-player diffs when vision changes, and each has a leak test. docs/PERF.md gets a before/after section.
**Deps:** F-045, F-060.

### F-065 Self-hosting & public deployment kit — M — `deploy` (Dockerfile, compose, `docs/DEPLOY.md`, health routes) — done
**Why:** Self-hosting pain is the top Foundry complaint, and without a public instance we are a repo, not a site. We need this ourselves to run the public instance.
**AC:** A multi-stage Dockerfile (non-root, slim, HEALTHCHECK). `docker-compose.yml` with Caddy (automatic HTTPS), plus an nginx alternative (WebSocket upgrade, `client_max_body_size` matching upload limits, trust-proxy settings). An env var reference covering every variable the server reads, with defaults (data dir, `WEBHOOKS_SECRET`, rate limits, …). A persistent volume layout. Backups: a nightly snapshot script for the data dir (consistent online copy of any database), rotation, and a restore drill documented step by step. Upgrade procedure and data migration notes. `/healthz` and `/readyz` routes. A security checklist (secrets, CSP, exposed ports, optional fail2ban). Done when someone following the doc word for word on a clean VM has HTTPS play running in ≤15 minutes.
**Deps:** F-042, F-036.

### F-066 Load & soak testing: 100 concurrent rooms — M — `loadtest` (tooling under `test/load/`) — todo
**Why:** The best site has to stay fast on a Saturday night. We have profiled one worst-case room, never 100.
**AC:** A headless socket client simulator. Each room has a scripted GM, 5 players and 1 spectator who move, roll, chat, use fog and take combat turns at realistic rates, with vision on in half the rooms. Run 100 rooms × 7 clients for 30 minutes on one 4 vCPU / 8 GB box. Report p50/p95/p99 event round-trip, server CPU, RSS growth (<5% after warm-up, so no leak) and event-loop lag. **SLO:** p95 move round-trip ≤100 ms, no dropped events. The top 3 bottlenecks are filed as backlog items. `npm run load`, plus a CI smoke run (10 rooms, 2 minutes) with a perf budget that fails on a regression above 20%. Results go in docs/PERF.md.
**Deps:** F-064 (measure the fixed lighting), F-065 (run on the deployed image).

### F-067 Condition effects automation — M — `combat` (`combat-rules`) — done
**Why:** Conditions are tracked (F-001, F-044) but have no effect. "Does prone give advantage?" is the most common rules stall. Foundry users install modules for this; ours should just work.
**AC:** SRD condition effects apply to every roll made through combat and sheets:
- **Advantage and disadvantage:** blinded, invisible, poisoned, frightened (GM can toggle "source in sight"), prone (melee within 5 ft has advantage, ranged has disadvantage), restrained.
- **Incapacitating conditions:** paralyzed, stunned, unconscious and petrified auto-fail STR and DEX saves, attacks against them have advantage, and melee hits within 5 ft are crits.
- **Movement:** grappled and restrained set speed to 0.
- **Exhaustion:** 5.1 levels or 5.2 −2 per level on d20 tests, chosen by the campaign rules-version setting.

Advantage and disadvantage cancel. Attack and save cards show "why" chips (e.g. "Advantage: target prone, within 5 ft"). The GM can override any roll. The feature is a per-campaign toggle. Unit tests cover every condition.
**Deps:** F-031, F-044.

### F-068 SRD class features automation — L (split: a = levels 1–5, b = 6–20) — `features` — done
**Why:** Players forget Sneak Attack, Rage and Divine Smite. Features that take one click and track their own uses are the deepest "it just works" moment.
**AC:** Data-driven definitions of SRD class features only. Each has a resource (uses, short or long rest recharge, level scaling) and an effect type:
- extra damage dice on a hit (Sneak Attack once per turn, Divine Smite spending a slot)
- buffs (Rage: resistance, damage bonus, advantage on STR checks)
- grant a die to another player (Bardic Inspiration)
- self heal (Second Wind)
- extra action (Action Surge)
- counted uses (Channel Divinity, Wild Shape, focus or ki points)

Buttons on the sheet and in F-070. Effects resolve through `services.combat` (no second copy of the rules), and once-per-turn guards reset on initiative. Phase (a) covers levels 1–5 for all 12 SRD classes. Tests for every feature.
**Deps:** F-063, F-033, F-031; better with F-067.
**Done (2026-12-31):** phases (a) and most of (b): 45 SRD features for all 12 classes and their SRD subclasses (levels 1–20 where they change numbers: Brutal Critical, Improved Divine Smite, Divine Strike, Empowered Evocation, Indomitable, Destroy Undead CR, Wild Shape CR, persistent rage...), per-class spellcasting ability on multiclass sheets, Metamagic in the cast dialog, Eldritch Invocations (full SRD list; Agonizing Blast automated). Not in SRD 5.1, so not built: Hex. Notes only: Uncanny Dodge, Evasion, Deflect Missiles' catch. See ARCHITECTURE "Class features (F-068)".

### F-069 Triggers, traps & regions — M — `triggers` — todo
**Why:** Foundry users install modules for traps and scene regions. Ours would be built in, safe and leak-free.
**AC:** The GM draws regions (polygon or rectangle) on a scene.
- **Triggers:** token enters or leaves, turn starts inside, door opens, HP reaches 0, round N.
- **Actions (no JS):** run an F-022 macro, post to chat or whisper, call a save through combat (DC, damage, half on success), reveal a fog area, open or close a door, play a sound (F-018), switch scene, start a cinematic (F-055), toggle a light (F-021).
- **Behaviour:** fires once, always or N times. Shown to players or GM-only. Hidden regions never reach players (leak test). Firings go to the combat log. Backup contributor. Loop guard (chain depth ≤5, rate limited).
**Deps:** F-022, F-031, F-045.

### F-070 "My turn" helper for players — M — `turnhelper` — done
**Why:** Players are the slow part of combat, and new players freeze. QA UX verdict #4: combat needs too many steps.
**AC:**
- **Turn start:** a soft chime and vibration (phones, opt-out), and a docked turn card.
- **Action economy:** an action / bonus action / reaction / movement tracker. Movement counts down in feet from token drags, and Dash doubles it.
- **One-click options:** your attacks and prepared spells, with targets pre-filled (last target, or nearest visible hostile). F-068 features when present.
- **Reminders:** concentration, and conditions ("Prone: standing up costs half your speed").
- **Turn flow:** an *End turn* button (when the GM allows players to pass) and a "you're up next" heads-up.
- **Reach:** works on phones and in the F-058 controller, and is announced to screen readers.
**Deps:** F-002, F-031, F-063; better with F-067, F-068.

### F-071 GM screen — M — `gmscreen` (built with F-028 `rulesref`) — done
**Why:** Every in-person GM uses a screen. A dockable digital one with live party data beats paper.
**AC:** A dockable or floating panel made of configurable cards:
- **SRD quick reference:** conditions, actions in combat, cover, DC table, light and vision, travel pace, exhaustion, improvised damage, object AC/HP, concentration.
- **Party glance:** each PC's AC, HP, passive Perception/Insight/Investigation, spell save DC, conditions and languages, from linked sheets.
- **Initiative glance.**
- **Quick NPC name** (F-048).
- **One-click secret group check** (e.g. party Perception).

Search over the F-028 rules data. Layouts are saved per GM. SRD attribution.
**Deps:** F-028 (build together), F-008, F-002.

### F-072 In-world calendar, moons & campaign timeline — M — `calendar` — done
**Why:** Long campaigns need "what day is it?", and deadlines and moon phases drive stories. No major VTT has this built in.
**AC:**
- **Calendar editor:** months and lengths, weekdays, leap rules, eras, seasons. Presets: a generic Gregorian-style calendar and 2 original fantasy calendars.
- **Moons:** 1–3, each with cycle and offset, showing the current phase.
- **Time:** current date and time. Advance by minutes, hours or days, by long rest (+8 h) and by travel days (F-073).
- **Events:** GM-only or player-visible, recurring (festivals), linked to journal entries.
- **Timeline:** real session dates against in-world dates, with recap links (F-034).
- **Elsewhere:** a date chip in the top bar, an optional "new day" webhook post, a backup contributor.
**Deps:** F-017; pairs with F-073, F-034.

### F-073 Overland travel & hexcrawl — M — `travel` — done
**Why:** Exploration is a third of D&D and the pillar VTTs support least. Promotes ideas-pipeline #7.
**AC:**
- **Map:** works on a hex map (F-035) or any map. A party marker and route drawing with distance.
- **Pace:** SRD travel pace (fast, normal or slow, per hour and per day, with their Perception and Stealth effects). Forced-march CON saves after 8 hours.
- **Terrain:** difficult terrain painted per hex. Unexplored hexes stay fogged for players.
- **Checks per watch:** random encounter rolls from GM tables (F-037) or the SRD-based generators (F-048), weather, and navigation and foraging prompts.
- **Records:** travel advances the F-072 calendar, and a journey log is written to the journal.
**Deps:** F-035; better with F-072, F-037.

### F-074 Token FX & procedural token art — M — `tokenfx` (absorbs F-025) — todo
**Why:** Players stare at tokens for four hours. Smooth motion and good-looking tokens, with no art skills needed, make the board feel premium.
**AC:**
- **Rings:** disposition colour (friendly / neutral / hostile), owner colour, an optional HP ring.
- **Motion:** remote moves are interpolated (≤150 ms ease, following waypoints).
- **Effects:** hit flash and shake, heal glow, death fade, selection pulse. All reduced-motion aware, ≤0.5 ms/frame with 100 tokens on the perf HUD.
- **Procedural token generator:** seeded original art (silhouette by creature type, palette, glyph or initials, frame), via *Generate token* on compendium monsters and NPCs.
- **F-025 tools:** upload crop with draggable focus and Tiny–Gargantuan size presets.
**Deps:** F-040, F-001.

### F-075 Community pack gallery — L — `gallery` — todo
**Why:** Content ecosystems made Foundry. A safe, browsable gallery of SRD and original packs (F-051) creates network effects. Promotes ideas-pipeline #4.
**AC:**
- **Publish (account required):** title, description, tags, previews, and a licence declaration (CC-BY-4.0, CC0 or own work). SRD attribution is added automatically.
- **Content checks:** size limits, images re-encoded, no scripts, a trademark and non-SRD name blocklist.
- **Browse:** search, sort by new or popular, install into a room in one click. Ratings, and versioned updates.
- **Moderation:** a report button, an admin moderation queue, takedown.
- **Self-hosters:** opt-in per instance; can disable it.
**Deps:** F-051, F-013, F-038.

### F-076 Dice stats & "dice goblin" awards — S — `dicestats` — todo
**Why:** Players love dice stats. It's cheap delight that gets shared, which brings in new tables.
**AC:**
- **Source:** public rolls only (never GM, blind or whispered rolls).
- **Stats:** per player, per session and per campaign. d20 histogram, nat 20 and nat 1 counts, average against expected, longest streaks.
- **Session-end awards:** e.g. "Cursed Dice", "Crit Machine".
- **Fairness note:** a chi-square check behind "your dice are fine".
- **Sharing:** a shareable image card. Shows up in the F-034 recap and on Discord (F-059).
- **Privacy:** per-player opt-out. GM stats are GM-only.
**Deps:** F-006; better with F-034, F-059.

### F-077 Initiative variants & legendary actions — S — `initiative` — todo
**Why:** Tables run initiative differently, and the tracker only supports classic per-creature order.
**AC:**
- **Modes, stored per encounter:** standard; group initiative for identical monsters (one roll, one expandable row); side initiative (party vs. enemies); popcorn (the current actor picks who goes next); re-roll every round.
- **Legendary and lair actions:** legendary action counters per round (reset at the creature's turn), and a lair action row at initiative 20 when the SRD stat block has lair actions.
- **Turn options:** a readied-action marker, and delay turn.
- **Overlay:** the spectator/stream overlay supports every mode.
**Deps:** F-002, F-011.

## Ideas pipeline (speculative / wow — later rounds)

Promoted in refresh 3: character builder → F-063, public pack gallery → F-075, hex-crawl → F-073. Voice/video stays here (TURN cost, privacy, Discord covers most groups).
Promoted in refresh 2: cinematic mode → F-055, weather → F-054, physical table → F-058, dungeon generator → F-057, Discord → F-059, homebrew workshop → F-051 (packs, no marketplace yet).

1. **Auto-walls from map image** — detect walls/doors from an uploaded battlemap (edge detection + GM tidy-up) so F-045 lighting takes seconds. Next after F-045 + F-056 (shares the image-analysis worker).
2. **Animated maps** — WebM/MP4 map backgrounds with fog/lighting still working (needs fog player-view rework: no single still image).
3. **Built-in voice/video** — WebRTC mesh for ≤6 players, optional token-proximity audio. Needs TURN hosting; cost risk.
4. **Public pack gallery** — browse/share F-051 packs with licence checks and moderation (needs F-013, F-038).
5. **Opt-in GM assistant** — NPC/recap drafting from the chat log. Keep optional and off by default; the AI-free generators (F-048) come first.
6. **Character builder wizard** — guided SRD level-1 creation (species → class → background → point buy) feeding F-008 sheets; strong onboarding for new players.
7. **Hex-crawl overland mode** — on top of F-035: travel pace, random encounter checks per hex, weather from F-048.
8. **Pack gallery federation** — self-hosted instances share F-075 galleries (after F-075, F-065).

---

## Sources
- [EN World: My experience with popular D&D VTT tools](https://www.enworld.org/goto/post?id=9728249)
- [EN World: What VTT(s) do you most dislike and why?](https://www.enworld.org/goto/post?id=9595381)
- [r/rpg: My experience with popular D&D VTT tools](https://libreddit.winscloud.net/r/rpg/comments/1mp17wx/my_experience_with_popular_dd_vtt_tools/n8ggbe0/?context=3)
- [Arcane Eye: The 8 Best D&D VTTs](https://arcaneeye.com/dm-tools-5e/best-dnd-vtts/)
- [Fantasy Grounds VTT comparison](https://fantasygrounds.com/vtt-comparison.php)
