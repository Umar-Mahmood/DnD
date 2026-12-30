---
name: project-partyinv
description: F-049 party inventory contracts — effect engine/undo, services.partyinv.execute, SRD item data provenance, drag MIME types, e2e gotchas
metadata:
  type: project
---
F-049 shipped 2026-12-30 as module `partyinv` (server order 175), not `partyloot` as the backlog first named it.

**Why:** the stash, the sheets and undo all have to stay consistent under concurrent players, so every change goes through one effect engine.

**How to apply:**
- Changes are effect lists (`item`, `edit`, `coins`, `sheetItem`, `sheetCoins`). `execute()` dry-runs them on copies (sheet ops are checked with sheets-rules `applyOp`), then commits through `services.sheets.update`. Undo runs the inverse effects through the same path. F-033 rests and shops should call `services.partyinv.execute` and not edit the state directly.
- SRD items: `server/modules/partyinv/srd-items.json` (570 items, server-only). Magic-item rules text is cut straight from the PDF, because the 5e-bits transcription has typos and edits ("Wondous item", markdown tables). Regenerate with `scripts/partyinv-srd-build.js`. On name collisions the gear entry wins over the magic item ("Potion of healing").
- Drop targets are any `[data-sheet-id]`. Sheet windows got that attribute in sheets.js for this feature.
- E2E gotcha: Playwright `dragTo` fired no HTML5 dragstart on the side-panel rows. Use `mouse.down`/`mouse.move` with steps, and a tall viewport so both rows are visible. Contexts need `serviceWorkers: 'block'` (F-053).
- `Element.append(null)` prints "null" again; filter with `[...].filter(Boolean)`.
See [[project-generators]], [[project-vtt-foundation]].
