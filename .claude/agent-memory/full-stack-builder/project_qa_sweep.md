---
name: project-qa-sweep
description: DnD VTT QA integration sweep (2026-12-29) — reusable e2e harness, invariants found, open issues list location
metadata:
  type: project
---
I ran the QA integration sweep on 2026-12-29; findings live in docs/QA-REPORT.md. O1–O10 were all fixed in the polish pass the same day (test/polish.test.js).

**Why:** features were built by parallel agents; integration bugs came from differing assumptions (e.g. GM-owned vs owner-less NPC tokens; per-module z-index schemes).

**How to apply:**
- "NPC" = token with no owner OR owned by a GM (services.tokens.add by a GM sets ownerId = GM id). Check any new "GM-controlled" logic against this.
- Floating windows must call `ctx.ui.raise(node)` (shared stacking order, z 40–800); onboarding tour is z 1300, toasts 1000.
- Player names are unique per room (core suffixes " (2)"); POST /api/rooms rate-limited per IP except loopback (tests use X-Forwarded-For to exercise it).
- Browser e2e: seed `rollhaven:onboarding:{gmTour,playerTips,ownTokenTip}` in localStorage or the tour overlay intercepts clicks/elementFromPoint. `window.__table` exposes ctx (socket.request, state) for driving sessions.
- test/qa-integration.test.js has a cross-module leak sweep (secret scene prep, reload, restart); extend it when adding hidden-info features (lighting, backup).
- Hands-off list at the time: onboarding, sheetlink, lighting, backup (builders active).
- Polish-pass contracts: owner-less GM/NPC sheets default PRIVATE (tests wanting a public NPC must pass private:false); bulk token visibility arrives as `tokens:diff` (client tokens.js fans out to per-token listeners, so other modules keep listening to token:added/removed); GM templates/pings in fog are withheld; new maps start fogged, so tests about non-fog features may need `fog:enable false`.
