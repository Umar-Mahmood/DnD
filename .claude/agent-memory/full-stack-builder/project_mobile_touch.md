---
name: project-mobile-touch
description: F-015 mobile/touch contracts (2026-12-29) — board session cancel(), synthetic contextmenu/dblclick, ctx.state.perf, touch e2e gotchas
metadata:
  type: project
---
I built F-015 (module `mobile`, loads last in index.json) on 2026-12-29.

**Why:** many players join from phones; the team wants touch to work without each module writing touch code.

**How to apply:**
- Board drag sessions may define `cancel()`: core board calls it when a second finger lands (pinch). Without it, `end()` runs and may commit a stray stroke/move. Touch sessions get `move()` only after 8 px slop.
- Long-press on a token dispatches a synthetic `contextmenu` on the canvas; handlers must `preventDefault()` when they open something, or the press falls through to ping. Double-tap = synthetic `dblclick`. Ping yields via bus `board:longpress`.
- Phone full-screen windows + back gesture key off `[data-floating-window]` (set by `ui.raise`) and close buttons labelled `aria-label="Close…"`.
- `ctx.state.perf` {tier, boardDpr, diceDpr, maskScale} + bus `perf:tier` for expensive renderers.
- E2E gotchas: CDP `Input.dispatchTouchEvent` works for touch/pinch; navigating a touch context to about:blank (goBack past the first entry) silently loses touch emulation even for new contexts in that run, so do history tests last. The gridcal `.gc-card` (GM) can cover the board in demo rooms: hide it in tests. Harness scripts: scratchpad `mob/audit.mjs`, `mob/interact.mjs` (may be cleared).
