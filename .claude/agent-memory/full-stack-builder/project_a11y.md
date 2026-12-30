---
name: project-a11y
description: F-023 accessibility (2026-12-30) — a11y module contracts (announce, palette hooks, boot prefs, matchMedia wrap), axe audit script recipe, gotchas
metadata:
  type: project
---
F-023 shipped 2026-12-30: client module `a11y` (loads FIRST in index.json), server `a11y` (order 129, per-scene descriptions + backup contributor), `/js/a11y-boot.js` + `/css/a11y.css` in every HTML head. Docs: docs/ACCESSIBILITY.md.

**Why:** WCAG 2.2 AA + screen-reader play was a top-10 differentiator; axe found 188 serious/critical, mostly `--text-faint` contrast.

**How to apply:**
- New UI: run `scripts/a11y-audit.mjs` (AXE_DIR=<dir with axe-core + playwright-core node_modules>); it exits 1 on serious/critical. test/a11y.test.js statically checks theme contrast, condition badge colours (white label >= 4.5:1), HTML labels/alt/lang, `role: 'radio'` needs `aria-checked` on the same el() line.
- Off-screen results: `ctx.ui.announce(text, { urgent })`. Chat log is NOT a live region; a11y reads new `li[data-id]` after `dice3d-pending` clears.
- Meaningful canvas colours go through `ctx.state.a11y` (hpColors/conditionColor/safeColor). Reduced motion: modules just use matchMedia — the boot script wraps that query for the in-app setting.
- Shortcut gotcha: plain `B` is Sheets v3 spell browser; Board list is Shift+B. Always check `ui.shortcut` registry (test/ux.test.js) before picking keys.
- axe gotchas: accessible name must contain visible text (label-content-name-mismatch); `role` on `<ol>` breaks its `li` (listitem rule); opacity-dimmed text fails contrast; floating-window `<header>` = extra banner (a11y sets role none).
- Open follow-up: real NVDA/VoiceOver end-to-end combat run. See [[project-nav-ux]], [[project-qa-sweep]].
