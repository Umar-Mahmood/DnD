---
name: project-weather-cinematic
description: F-054 weather + F-055 cinematic contracts (2026-12-30) — uncached animated board layers, time-as-pure-function sync, audio hooks, headless perf caveat
metadata:
  type: project
---
I built F-054 (`weather`, server order 128) and F-055 (`cinematic`, order 129) on 2026-12-29/30. Both share the GM tab "Atmosphere".

**Why:** the coordinator (after F-040) required animated overlays to be UNCACHED board layers driven by `requestRender('<id>')`, with the rAF loop fully stopped when idle (board at 0 frames, verify with ?perf=1). My first separate-overlay-canvas design was rejected for that reason.

**How to apply:**
- Animated effects: layer draws in screen space via `g.setTransform(board.pixelRatio,…)`; loop only requests renders. Weather z 70, cinematic z 96.
- Sync without traffic: lightning = pure fn(seed, server time); cinematic = pure fn(serverNow - startedAt), server starts it 1.2 s ahead (pre-roll). Clock offset via `cinematic:time` or `ctx.state.audio.serverNow`.
- Audio hook I added: `ctx.state.audio.playLocalSfx(synth, vol)`. Weather presets pair ambience through `rooms.invoke('audio:mix:scene'/'audio:layer:add'/'audio:layer:remove')` only when the GM views that scene.
- `ctx.state.cinematic.playing` + bus `cinematic:playing`: camera-driving modules (spectator stream camera) must stand down.
- Test gotcha: uploading a map with activate=false moves the uploading GM's view to it, so weather:set without mapId targets the prep scene.
- Perf gotcha: headless Chrome here rasterises in software even with an RTX A6000 (any GPU flags). A full-screen upscaled blit costs ~7 ms under `board.profile` (it flushes with getImageData), so ≤1 ms targets can't be verified headless; JS-side cost is the meaningful number there. Fog/caustics/haze render at 1/3 res to limit fill.
- E2E harness: scratchpad `wx/e2e.mjs` (may be cleared).
See [[project-vtt-foundation]], [[project-pwa-reconnect]].
