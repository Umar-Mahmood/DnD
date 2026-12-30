---
name: project-rulesref
description: F-028/F-071 rules reference + GM screen contracts — PDF-only rules build (raw vs reading-order gotchas), card type, data-condition hover hook, GM screen layout/watch model
metadata:
  type: project
---
F-028 (rules reference) and F-071 (GM screen) shipped on 2026-12-30. Server module `rulesref` (order 178) also owns the `gmscreen:*` handlers. The client modules are `rulesref` and `gmscreen`.

**Why:** the rules text has to be verifiable SRD text with CC-BY attribution, and later features (F-067 condition effects, F-070 turn helper, F-073 travel) can reuse the data and the hooks.

**How to apply:**
- The rules JSON is built only from the official PDF by `scripts/rulesref-srd-build.js`, with no third-party transcription. Gotchas: `pdftotext -raw` keeps the rules chapters in their logical order, while the default reading-order mode misplaces paragraphs (for example Objects and Jumping). So cut the text from raw and cross-check it against reading order. Words are separated by "\t\r ". Indented lines start with "\t". Headings are lines with no tab. The PDF sets some em dashes as U+0336. In raw order the condition appendix is alphabetical. Tables are hand-structured and must match the raw lines as one contiguous run, so a wrong cell fails the build.
- To add a rule entry, add a SECTIONS spec (at / to / after anchor) and rebuild. Never edit the JSON by hand.
- Any element with `data-condition="<key>"` gets the full SRD condition tooltip. Use this instead of writing new tooltip code.
- Chat card type `rulesref`. Its visibility comes purely from chat (public/gm/self). Players can never fetch or post monsters.
- GM screen: the layout is saved per GM in room state `gmscreen` and has a backup contributor. Party data is pushed only to GMs who sent `gmscreen:watch`. Party rows keep their skill tables on the server, where the secret group check uses them.
- No keyboard shortcuts were added. Tabs pass `{ group: 'world', roles, keywords }` and do not edit nav-logic.
See [[project-vtt-foundation]], [[project-generators]], [[project-partyinv]].
