---
name: project-pwa-reconnect
description: F-053 contracts (2026-12-29) — service worker caching rules, offline request queue + _rid idempotency in core, reconnect controller, e2e gotchas with the SW
metadata:
  type: project
---
I built F-053 (server module `pwa` order 50, client module `pwa` last in index.json, core `connection.js` + `reconnect-logic.js`) on 2026-12-29.

**Why:** flaky Wi-Fi and sleeping phones caused most "I got kicked" moments; the team wanted installable app + no duplicate rolls on resend.

**How to apply:**
- Core `socket.js` now gates on `socket.ready` (set by app.js after room:join). While not ready, only `chat:send`/`dice:roll`/`sheets:update` (or `{queue:true}`) wait; other requests reject with "Server did not respond (offline)" and `send()` is dropped. New pre-join socket events (like a lobby/knock) must be added to `PRE_JOIN_EVENTS` in `core/reconnect-logic.js`, or they are rejected before join.
- `_rid` in a payload is an idempotency key handled by core rooms.js (stripped before handlers). Don't use `_rid` as a real field.
- The SW serves the table shell from cache: during e2e a controlled page bypasses Playwright `page.route`, and edits to `public/` need reload + update banner. Use fresh contexts, `serviceWorkers: 'block'`, `?nosw`, or `PWA_SW=off`.
- Never put private files outside `/api` routes: the SW caches public `/uploads` images.
- E2E harness: scratchpad `pwa/e2e.mjs` (kill/restart server, setOffline, SW update via a temp file in public/js). Chrome installability via CDP `Page.getInstallabilityErrors` needs `launchPersistentContext` (else "in-incognito").
- Lighthouse 12 has no PWA category anymore; installability is checked through CDP instead.
