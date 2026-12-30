---
name: project-features
description: F-068 class features module: hook contracts (combatHooks vs combatEffectSources, rollAdjusters now combined), turnhelper economy delegation, SRD JSON table errors
metadata:
  type: project
---

F-068 `features` (server order 168) automates SRD class features; done 2026-12-31.

- **rollAdjusters semantics changed** to "all answers combined" (sheets-rules `combineRollAdjustments`). Combat's condition adjuster returns a final `mode`; features return `adv`/`dis` flags and `dice`.
  **Why:** F-070's note said "first answer wins", which silently dropped feature effects when a condition also applied.
  **How to apply:** new roll sources return flags, not a final mode; don't reintroduce first-wins.
- **`services.combatHooks`** (features) applies whatever the condition-automation setting is. **`services.combatEffectSources`** (F-070) only applies when automation is on. Class features use combatHooks so they don't turn off with conditions; Dodge from the turn helper is deduped via `services.turnhelper.dodging`.
- **Turn helper economy:** on the token's own turn, features delegate to `turnhelper:feature`, which spends the resource itself, or to `turnhelper:act` for Cunning Action, otherwise to `turnhelper:use`. Never spend twice.
  **Open item for F-070:** the turnhelper `chat:posted` listener should skip cards with `card.economy === 'bonus'` (Flurry/Martial Arts strikes), or they eat the Attack action.
- **Bundled `srd-character.json` class tables are wrong vs the SRD 5.1 PDF:** warlock invocations_known shifted early (L4/6/9/12/15/18), druid wild shape CR 1 at L7 (PDF: 8), sorcerer metamagic_known 4 at L16 (PDF: 17). Treat the PDF (scratchpad srdpdf/) as the arbiter. See [[project-sheets-v3]].
- `sheets:build` posts a public "X created <name>" system line even for GM NPC sheets: a minor name leak, not fixed (sheets owner).
- Hex is not in SRD 5.1, so it's deliberately not built.
