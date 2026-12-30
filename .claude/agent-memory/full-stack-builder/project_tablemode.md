---
name: project-tablemode
description: F-058 physical table mode contracts (2026-12-30) — display = spectator link, rotation via canvas-only CSS turn, hot-seat iframe + per-page framing, nav registration
metadata:
  type: project
---
I built F-058 (`tablemode`, server order 215, client after `spectator`) on 2026-12-30.

**Why:** the brief said to reuse spectator infra and keep core untouched; app.js only knows `#watch=` → `spectator:join`, so the TV page uses an ordinary spectator invite labelled "Table display" (side effect: players see "1 spectator watching").

**How to apply:**
- Rotating the board: `getBoundingClientRect` includes ancestor transforms, so never rotate `#board` or its parents. Size `#board` as the turned frame and rotate only `#board > canvas`. Re-aim the camera from a ResizeObserver, because the board measures after rAF.
- Framing: core sends `frame-ancestors 'none'` + XFO DENY. A module route that runs before static can relax both for one page (tablemode does it for `/tabledisplay.html`). Parent/iframe handshake: wait for a "ready" postMessage, since the frame's load event fires before modules init. maps fits the view on `board:image`, so re-apply a passed-in view after it.
- Nav (F-062, the UX pass): `ui.tab(id, { group, roles, keywords })` places unlisted tabs (core/nav-logic.js TAB_HOME). `ui.command({ id, label, run, roles })` adds a Ctrl+K palette entry. ARCHITECTURE.md had no nav section yet when I finished.
- E2E harness: scratchpad `tm/e2e.mjs` (port 3958, PWA_SW=off; 1920x1080 TV context with `screen` set, so `screen.width` drives the diagonal ppi).
See [[project-vtt-foundation]], [[project-mobile-touch]].
