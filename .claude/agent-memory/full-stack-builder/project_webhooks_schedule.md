---
name: project-webhooks-schedule
description: F-059 Discord webhooks + F-047 scheduling contracts (2026-12-30) — outbound-request rules, mock-Discord test recipe, schedule timer, new UI nav (rail groups) e2e gotcha
metadata:
  type: project
---
I shipped F-059 (`webhooks`, order 185) and F-047 (`schedule`, order 186) on 2026-12-30.

**Why:** they were the first features that make outbound HTTP requests, so the team wanted a strict SSRF/secret pattern that later integrations reuse.

**How to apply:**
- Outbound calls: allow-list the URL (`server/modules/webhooks/url.js` parseWebhookUrl), use `safeLookup` (refuses private IPs) + `transport.js` postJson (timeout, size cap, no redirects). Secrets at rest: accounts' `sealKey/openKey` with a module-own key file; clients only get masked forms; backup contributors never export them.
- Tests never call Discord: set `WEBHOOKS_TEST_ORIGIN=http://127.0.0.1:<mock port>` (env only, loopback only) before importing the server, plus `WEBHOOKS_BATCH_MS/MIN_GAP_MS/BACKOFF_MS/TIMEOUT_MS` for speed; `services.webhooks.settled(code)` waits for the queue.
- Other modules post through `services.webhooks.post(code, kind, embed)` / `wants()`; handouts emits `handouts:sharedAll` for it.
- Schedule reminders: persisted `next_wake` in `schedule_rooms` + interval `SCHEDULE_TICK_MS`; restart test = close server, `startServer` again on the same dataDir with a short tick.
- E2E gotcha: a concurrent UX pass added a nav rail (Play/Map/World/Table groups, `public/js/core/nav-logic.js`); sections may be routed to other tabs (`players/webhooks` → Settings). Drive tabs with `window.__table.ui.activate(id)` after the socket shows Connected; clicking labels is brittle.
See [[project-vtt-foundation]].
