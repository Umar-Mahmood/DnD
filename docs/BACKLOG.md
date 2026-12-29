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

## Index (ranked)

| # | ID | Title | Size | Module(s) | Deps | Status |
|---|---|---|---|---|---|---|
| 1 | F-001 | Token HP bars & conditions | M | `tokenstatus` | foundation | done |
| 2 | F-002 | Initiative tracker | M | `initiative` | foundation | done |
| 3 | F-003 | Ping & laser pointer | S | `ping` | foundation | done |
| 4 | F-004 | Fog of war (manual reveal) | M | `fog` | foundation | done |
| 5 | F-005 | Ruler & AoE templates | M | `measure` | foundation | done |
| 6 | F-006 | Whispers & private/GM rolls | S | `chat`, `dice` | foundation | done |
| 7 | F-007 | GM layer & hidden tokens | M | `layers` | foundation | done |
| 8 | F-008 | 5e SRD character sheets | L | `sheets` | foundation | todo |
| 9 | F-009 | Scenes & campaign persistence | M | `scenes` | foundation | todo |
| 10 | F-010 | Drawing & annotation | M | `draw` | foundation | todo |
| 11 | F-011 | SRD monster compendium | M | `compendium` | foundation | todo |
| 12 | F-012 | Handouts | S | `handouts` | foundation | todo |
| 13 | F-013 | Simple accounts | M | `accounts` | foundation | todo |
| 14 | F-014 | Dice animation (3D-feel) | M | `dice3d` | foundation | todo |
| 15 | F-015 | Mobile & touch support | M | `mobile` | foundation | todo |
| 16 | F-016 | Encounter builder (SRD) | M | `encounter` | F-011, F-002 | todo |
| 17 | F-017 | Journal & notes | M | `journal` | F-009 | todo |
| 18 | F-018 | Sound & ambience | M | `audio` | foundation | todo |
| 19 | F-019 | Sheet ↔ token link & click-to-roll | M | `sheetlink` | F-008, F-001 | todo |
| 20 | F-020 | Map library | S | `maplibrary` | F-009 | todo |
| 21 | F-021 | Dynamic lighting & walls | L | `lighting` | F-004 | todo |
| 22 | F-022 | Macros & quick-roll bar | M | `macros` | foundation | todo |
| 23 | F-023 | Accessibility pass | M | `a11y` | F-001, F-002 | todo |
| 24 | F-024 | Token ownership & permissions | S | `permissions` | foundation | todo |
| 25 | F-025 | Token art tools (auto-crop/ring) | S | `tokenart` | foundation | todo |
| 26 | F-026 | Grid calibration for uploaded maps | S | `gridcal` | foundation | todo |
| 27 | F-027 | Presence, avatars & invite link | S | `presence` | foundation | todo |
| 28 | F-028 | SRD rules quick-reference | M | `rulesref` | foundation | todo |
| 29 | F-029 | Undo/redo for GM actions | M | `history` | foundation | todo |
| 30 | F-030 | Hotkeys & command palette | M | `hotkeys` | foundation | todo |
| 31 | F-031 | Combat automation (attack → damage) | L | `combat` | F-002, F-008, F-019 | todo |
| 32 | F-032 | Token auras & vision radius | S | `auras` | foundation | todo |
| 33 | F-033 | Rests & resource tracking | S | `resources` | F-008 | todo |
| 34 | F-034 | Session log export & recap | S | `logexport` | foundation | todo |
| 35 | F-035 | Hex & gridless modes | M | `gridmodes` | foundation | todo |
| 36 | F-036 | Campaign backup export/import | M | `backup` | F-009 | todo |
| 37 | F-037 | Random tables & generators | S | `tables` | foundation | todo |
| 38 | F-038 | Safety tools & moderation | S | `safety` | foundation | todo |
| 39 | F-039 | Focus/theater mode & themes | S | `theme` | foundation | todo |
| 40 | F-040 | Big-map performance (tiling, culling) | M | `perf` (+core) | foundation | todo |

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

### F-008 5e SRD character sheets — L — `sheets` — todo
**Why:** The thing that keeps campaigns on a platform (Owlbear's biggest gap).
**AC:** Sheet with ability scores (auto mods), proficiency bonus by level, saves, the 18 skills with proficiency/expertise, AC, HP, speed, hit dice, death saves, attacks, spells by level with slots, inventory, features, notes; SRD-only dropdown data (classes, races/species, backgrounds in SRD); every number clickable to roll in chat; player edits own sheet, GM edits all; JSON import/export; live sync. Split: (a) core stats & rolls, (b) spells & inventory.
**Deps:** foundation dice/chat.

### F-009 Scenes & campaign persistence — M — `scenes` — todo
**Why:** Real campaigns need multiple maps and nothing lost on refresh or restart.
**AC:** A room = campaign with multiple scenes (map + tokens + fog + drawings); GM scene list, create/rename/duplicate/delete; "Move players here" pulls everyone; GM can preview a scene without moving players; all state survives server restart; reopening a room code restores last active scene.
**Deps:** foundation rooms.

### F-010 Drawing & annotation — M — `draw` — todo
**Why:** Fast sketching of improvised rooms and tactical plans.
**AC:** Freehand, line, rect, ellipse, text tools; colour/width; eraser and "clear mine"/"clear all (GM)"; drawings on Map or GM layer; select and delete; smoothing; synced live; persisted per scene.
**Deps:** foundation canvas.

### F-011 SRD monster compendium — M — `compendium` — todo
**Why:** GMs spend most prep time copying stat blocks.
**AC:** Bundled SRD monster JSON (≥300 SRD creatures, CC-BY attribution shown); search/filter by name, CR, type; stat block view with clickable attacks/saves that roll; drag a monster onto the map → token with HP (avg or rolled) and size-correct footprint; GM-only by default.
**Deps:** foundation tokens/dice.

### F-012 Handouts — S — `handouts` — todo
**Why:** Letters, maps and portraits are a classic immersion moment.
**AC:** GM uploads image or writes text handout; show to all or selected players as a modal popup; players keep a "received handouts" list; GM can revoke.
**Deps:** foundation uploads.

### F-013 Simple accounts — M — `accounts` — todo
**Why:** Return to your campaigns from any device; GM ownership of rooms.
**AC:** Optional sign-up with username + password (scrypt hash) or magic link later; guest play still works; "My campaigns" list; GM role bound to account (reclaim GM after closing browser); session cookie httpOnly; rate-limited login.
**Deps:** foundation rooms.

### F-014 Dice animation (3D-feel) — M — `dice3d` — todo
**Why:** Rolling dice is the emotional core of the game; flat text loses the drama.
**AC:** Animated dice tumble over the canvas for every roll (deterministic: animation lands on the server-decided result); visible to all; per-user dice colour; can be disabled per user; crits/fumbles highlighted; respects prefers-reduced-motion; no external CDN required.
**Deps:** foundation dice.

### F-015 Mobile & touch support — M — `mobile` — todo
**Why:** Many players join from phones/tablets; Owlbear wins here.
**AC:** Pinch-zoom, two-finger pan, tap-select, drag-move tokens; responsive layout: chat/dice as bottom sheet on <768px; usable on iOS Safari and Android Chrome; no hover-only features (long-press replaces right-click).
**Deps:** foundation canvas/UI. Minimal core touches — report them.

### F-016 Encounter builder (SRD) — M — `encounter` — todo
**Why:** Fast, balanced encounters are top GM-prep pain.
**AC:** Choose party size/level; add SRD monsters; shows XP budget & difficulty (SRD thresholds); save encounters; "Deploy" places tokens on the current scene (hidden or visible) and adds them to initiative.
**Deps:** F-011, F-002.

### F-017 Journal & notes — M — `journal` — todo
**Why:** Campaign memory: NPCs, locations, quests, in one place.
**AC:** Markdown-lite entries with folders; per-entry visibility (GM-only, all, specific players); players have private notes; link entries to tokens/map pins; search.
**Deps:** F-009.

### F-018 Sound & ambience — M — `audio` — todo
**Why:** Alchemy shows audio is a huge immersion multiplier.
**AC:** GM uploads/plays tracks; playlists with loop/shuffle; multiple layered ambience channels (e.g. rain + tavern) with volumes; synced start for all clients (late joiners join mid-track); per-player master volume and mute; crossfade on scene change optional.
**Deps:** foundation uploads.

### F-019 Sheet ↔ token link & click-to-roll — M — `sheetlink` — todo
**Why:** D&D Beyond Maps' best feature: token HP *is* the sheet HP.
**AC:** Link a token to a sheet; HP/AC/conditions sync both ways; double-click token opens sheet; token context menu lists attacks/saves to roll; initiative uses sheet's init bonus.
**Deps:** F-008, F-001.

### F-020 Map library — S — `maplibrary` — todo
**Why:** Reuse maps across scenes/campaigns; less re-uploading.
**AC:** Per-account/campaign gallery of uploaded maps with thumbnails; tags; "new scene from map"; delete removes file if unused; storage usage shown.
**Deps:** F-009.

### F-021 Dynamic lighting & walls — L — `lighting` — todo
**Why:** The headline Foundry feature, paywalled on Roll20. Huge differentiator if free and fast.
**AC:** GM draws walls/doors (open/close/lock) on a scene; tokens have vision (range, darkvision) and lights (bright/dim radius, colour); players see only what their tokens can see (raycast polygon), with explored areas remembered dim; GM sees all; 60fps with 50 walls & 10 lights on mid laptop. Split: (a) walls + line of sight, (b) lights + darkvision, (c) doors.
**Deps:** F-004.

### F-022 Macros & quick-roll bar — M — `macros` — todo
**Why:** Repeated rolls (attack + damage) should be one click.
**AC:** Users create named macros containing chat commands/dice expressions with variables (`@{str_mod}` from linked sheet when present); hotbar of 10 slots (keys 1–0); share macro with room; safe — no arbitrary JS.
**Deps:** foundation dice/chat (sheet vars optional after F-008).

### F-023 Accessibility pass — M — `a11y` — todo
**Why:** No major VTT is good at this; a real differentiator and the right thing to do.
**AC:** Keyboard token selection/move (Tab/arrow keys); ARIA live region announces rolls, turns, whispers; condition icons also shown as text labels on hover/focus; colour-blind-safe palette option; scalable UI font; WCAG AA contrast in all panels; lighthouse a11y ≥90.
**Deps:** F-001, F-002.

### F-024 Token ownership & permissions — S — `permissions` — todo
**Why:** Players moving the GM's monsters causes chaos.
**AC:** Token owners list; players can move only owned tokens; GM toggles "players can move all"; server enforces; ownership shown with coloured ring.
**Deps:** foundation tokens.

### F-025 Token art tools — S — `tokenart` — todo
**Why:** Good-looking tokens in one step without an external tool.
**AC:** Upload any image → circular crop with draggable focus and coloured border ring; size presets (Tiny–Gargantuan per SRD); default silhouette tokens shipped (original art only).
**Deps:** foundation uploads.

### F-026 Grid calibration for uploaded maps — S — `gridcal` — todo
**Why:** Misaligned grids are a top complaint after map upload.
**AC:** "Align grid" tool: drag a box over 3x3 squares or set cell px + offset; live preview overlay; saved per scene.
**Deps:** foundation grid.

### F-027 Presence, avatars & invite link — S — `presence` — todo
**Why:** Know who's here; join via one link, not a code + steps.
**AC:** Shareable URL auto-joins room; player list with online dot, colour and avatar; "is typing" in chat; GM can rename/kick.
**Deps:** foundation rooms.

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

### F-031 Combat automation (attack → damage) — L — `combat` — todo
**Why:** Foundry's power with Owlbear's simplicity: target, roll, apply.
**AC:** Select target token(s); attack roll compared to target AC (hit/miss shown, GM-only AC); damage button applies to target HP with resist/vuln/immune; saving-throw prompts to targets for AoE templates (from F-005); all automation optional per campaign.
**Deps:** F-002, F-008, F-019.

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

### F-036 Campaign backup export/import — M — `backup` — todo
**Why:** Trust: users never lose their campaign; no lock-in (a Roll20 complaint).
**AC:** GM downloads a zip/JSON of the campaign (scenes, tokens, sheets, journal, uploads); import creates a new campaign; versioned format.
**Deps:** F-009.

### F-037 Random tables & generators — S — `tables` — todo
**Why:** Improvisation helper for GMs.
**AC:** GM creates weighted tables; `/table loot` rolls and posts; ships a few original tables (names, tavern, weather).
**Deps:** foundation chat/dice.

### F-038 Safety tools & moderation — S — `safety` — todo
**Why:** Healthy tables; public-facing site needs it.
**AC:** Anonymous X-card button (notifies GM + all without identity); lines & veils list per campaign; GM kick/ban by session; report link.
**Deps:** foundation rooms.

### F-039 Focus/theater mode & themes — S — `theme` — todo
**Why:** Immersion: hide UI for dramatic reveals; comfort for long sessions.
**AC:** Toggle to hide all panels (map only); dark/light/parchment themes; preference saved.
**Deps:** foundation UI.

### F-040 Big-map performance — M — `perf` (+core) — todo
**Why:** Roll20 lag on large maps is a top complaint; speed is a core promise.
**AC:** 8k×8k map and 200 tokens stay ≥50fps pan/zoom on mid laptop; offscreen culling; image downscaling for zoomed-out view; socket move events throttled/batched; benchmark script in tests.
**Deps:** foundation; Architect owns core changes.

---

## Ideas pipeline (speculative / wow — later rounds)

1. **Auto-walls from map image** — detect walls/doors from an uploaded battlemap (edge detection + GM tidy-up) so dynamic lighting takes seconds.
2. **AI GM co-pilot** — generate NPCs, room descriptions and session recaps from the chat log; SRD-only data.
3. **Cinematic scene mode** — Alchemy-style full-screen art + music + narration text for theatre-of-the-mind moments.
4. **Weather & particle effects** — rain, snow, fog, embers overlays per scene, synced and lightweight.
5. **Animated maps** — WebM/MP4 map backgrounds with lighting still working.
6. **Built-in voice/video** — WebRTC mesh for ≤6 players, with token-proximity audio option.
7. **Physical table mode** — TV/monitor laid flat shows the map, phones act as player controllers and private sheets.
8. **Procedural dungeon generator** — one-click dungeon with walls, doors and fog pre-configured.
9. **Discord integration** — bot that posts invites, mirrors rolls, and pings players before session.
10. **Homebrew workshop & sharing** — create/share monsters, items, maps as packs (user-owned content only, licence checks).

---

## Sources
- [EN World: My experience with popular D&D VTT tools](https://www.enworld.org/goto/post?id=9728249)
- [EN World: What VTT(s) do you most dislike and why?](https://www.enworld.org/goto/post?id=9595381)
- [r/rpg: My experience with popular D&D VTT tools](https://libreddit.winscloud.net/r/rpg/comments/1mp17wx/my_experience_with_popular_dd_vtt_tools/n8ggbe0/?context=3)
- [Arcane Eye: The 8 Best D&D VTTs](https://arcaneeye.com/dm-tools-5e/best-dnd-vtts/)
- [Fantasy Grounds VTT comparison](https://fantasygrounds.com/vtt-comparison.php)
