---
name: project-travel
description: F-073 overland travel/hexcrawl contracts (2026-12-31) — playerView leak rule, fog sync via fog:op, ack-key gotcha, SRD gaps for foraging/navigation
metadata:
  type: project
---
I shipped F-073 (`travel`, server order 190) on 2026-12-31. The pure rules and geometry are in `travel-logic.js`.

**Why:** later campaign features (dungeon hexes, logexport) may build on it, and its hidden-info rules must hold.

**How to apply:**
- Players get only `playerView`: the cells explored by their parties. The picture under those cells is protected by fog sync (`fogOpsFor`/`fogRebuild` through `rooms.invoke('fog:op')`). Fog allows at most 800 ops, so the module rebuilds after about 700.
- Gotcha: a handler's returned object is merged into the socket ack, so a result key named `ok` overwrites the ack's `ok`. Use `success`.
- The SRD 5.1 has no foraging or getting-lost DC tables. The defaults are typical DCs and the GM can configure them. Tell the coordinator about this gap rather than claiming the values come from the SRD.
- Client: native `append` prints null, so travel.js uses `put()`. Use `ctx.ui.announce` (F-023) for screen-reader events.
- The weather `clear` preset can leave `services.weather.get` null, so tests must allow for it.
See [[project-calendar]], [[project-gridmodes]], [[project-vtt-foundation]].
