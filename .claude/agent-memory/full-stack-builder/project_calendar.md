---
name: project-calendar
description: F-072 in-world calendar contracts (2026-12-30) — time model, services.calendar hook for F-073 travel, daylight tint/lighting rules, moon precision gotcha
metadata:
  type: project
---
I shipped F-072 (`calendar`, server order 187) on 2026-12-30. It is separate from `schedule` (real sessions), by explicit coordinator instruction.

**Why:** F-073 travel and later campaign features build on it, so the hooks need to stay stable.

**How to apply:**
- Time = integer minutes since day 0 (year 1, month 0, day 1). All maths lives in `calendar-logic.js`; reuse it, never re-derive.
- Travel should advance through `services.calendar.advance(code, minutes, { label })` (trusted). Client side: `ctx.state.calendar`, bus `calendar:changed`.
- Rests go through `rooms.invoke('sheets:partyRest')` only when it exists and the GM opted in.
- Daylight tint is board layer `calendar-sky` z 69 (uncached). It must call full `requestRender()` when the sky changes: `requestRender('calendar-sky')` alone left the GM board stale in e2e. Lighting mode flips `lighting:settings.light` only on sunrise/sunset transitions.
- Gotcha: never round moon cycles to 3 decimals. Day indexes are around 7e5 in year 2000, so a rounded cycle drifts about 10 days (moon values use round6).
- Webhooks has kind `calendar` (default off) for the new-day post.
See [[project-weather-cinematic]], [[project-webhooks-schedule]], [[project-nav-ux]].
