---
name: project-conditions
description: F-067 condition effects (2026-12-30) — rules location, reason redaction contract, rollAdjusters hook, SRD-vs-brief decisions, test gotchas
metadata:
  type: project
---
F-067 built 2026-12-30: condition effects in `public/js/modules/conditions-rules.js`; combat applies them.

**Why:** F-068 (features) and F-070 (turn helper) must reuse these rules, not copy them (backlog rule).

**How to apply:**
- Other modules call `services.combat.conditions.{canAct,speed,attack}`; sheet-like roll sources plug into `services.rollAdjusters` (sheets:roll already asks it).
- Reasons carry `about` (attacker/target/both); per-viewer redaction drops attacker/both reasons when the viewer can't see the attacker. Keep that for any new card.
- Followed SRD over the brief: stunned/petrified give no auto-crit. I told the orchestrator.
- `services.lighting.tokenSees` is uncached on purpose: don't put non-source tokens in the lighting polygon cache (see [[project-lighting-perf]]).
- Test gotchas: custom GM tokens have no AC, so the hit is null (GM resolves). Natural 1/20 decide hits, so random tests must allow for them. Attack rate is 4/s, so loops need ~260 ms sleeps.
