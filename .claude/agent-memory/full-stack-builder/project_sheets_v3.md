---
name: project-sheets-v3
description: F-063 Sheets v3 + F-033 rests (2026-12-30): SRD spell/character data provenance, pure rules split, server-only randomness, casting via combat, gotchas
metadata:
  type: project
---

Sheets v3 shipped 2026-12-30 (F-063 + F-033): `spells` module (order 165), builder wizard, level-up, rests. Docs: ARCHITECTURE "Character sheets v3".

**Why:** user asked specifically about character sheets; making a character is the first 20 min of a new player's night.

**How to apply:**
- Data provenance: SRD 5.1 PDF is the arbiter; 5e-bits / Open5e are untrusted candidates. Regenerate via `scripts/spells-srd-build.js` (--pdf raw text, --pdf-text reading-order, --bits, --open5e) and `scripts/sheets-srd-build.js` (--pdf, --dir 5e-bits, --pdf52 for the SRD 5.2 class gold). Hand fixes go in the scripts' TEXT_FIXES/MECH_FIXES tables. SRD 5.1 has no starting-gold table, so class gold comes from SRD 5.2.1 (`gold52`).
- Pure rules: `sheets-build.js` (builder/level-up/resources/rests, data injected), `spells-rules.js` (`planCast`). `suggestChoices()` makes a valid build for any class x species x level; tests use it, wizard uses it as defaults (so wizard chips start pre-selected; e2e clicking a chip toggles it OFF).
- Randomness only on the server (`roll(expr)` callback); ability rolls kept in memory per player, one character per set.
- Level-ups/rests bypass the 60-op limit with `applyOps(..., { maxOps: 400 })`.
- F-067 (another builder) added `services.rollAdjusters` to `sheets:roll`; spell attacks off-combat use it too, and `canAct` from `conditions-rules.js` gates casting. Keep both when editing.
- Gotcha: native `Element.append([...])` prints "[object HTMLLIElement]" and `append(null)` prints "null"; Sheets v3 client files use a `put()` helper.
- Gotcha: a CSS class used inside a window (`wz-level` label) clashed with the window's own class; keep window classes unique.
- Not automated (F-068): feature effects (Disciple of Life, Sneak Attack, Smite...), per-class spell ability on multiclass sheets.

Related: [[project-vtt-foundation]], [[project-partyinv]]
