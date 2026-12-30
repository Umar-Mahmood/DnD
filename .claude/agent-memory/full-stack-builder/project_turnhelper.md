---
name: project-turnhelper
description: F-070 turn helper contracts (2026-12-31) — combatEffectSources hook in combat, economy tracked from chat:posted/spell:cast, movement legs via settle time, OA leak rules, a11y announce rule, e2e gotchas
metadata:
  type: project
---
F-070 shipped 2026-12-30/31: server module `turnhelper` (order 165), pure `turnhelper-logic.js`.

**Why:** F-068 (class features) must plug into this HUD and the same hooks, not add a second economy tracker.

**How to apply:**
- Target-side roll effects (Dodge, future features) go through `services.combatEffectSources` (added to combat): reasons merged into attack/save cards and the sheet-roll adjuster. Do not push a second `rollAdjusters` entry (first answer wins).
- Economy is inferred from `chat:posted` combat attack cards and `spell:cast`, so any UI's attacks count. Class actions only spend economy + resource; real effects are F-068's job.
- Movement: a move after the token rested `TURNHELPER_SETTLE_MS` commits a leg (no timers). Tests set it to 120 ms.
- Coordinator rule: screen-reader text goes through `ctx.ui.announce` (a11y module), never a module's own live region; HUD headings are h2 (name) / h3 (groups), matching panel h2/h3.
- E2E gotcha: the asdf `node` shim survives `timeout`; run the real binary (`~/.asdf/installs/nodejs/25.6.1/bin/node`) with `timeout -s KILL`, and disconnect socket.io clients or the script never exits.
See [[project-conditions]], [[project-vtt-foundation]].
