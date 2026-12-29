---
name: project-gridcal
description: Grid calibration/detection (F-026/F-056) contracts: fractional grid sizes, gridPreview hook, reusable image-analysis worker
metadata:
  type: project
---
F-026 + F-056 shipped 2026-12-29 in client module `gridcal` (no server module). Grid `size`/offsets are now fractional (2 decimals) in maps + backup contributor; every consumer does plain arithmetic, so that's safe.

**Why:** calibrated cells are rarely whole pixels; rounding drifts by many px over a 40-cell map.

**How to apply:** `ctx.state.gridPreview` set = maps grid layer stops drawing (gridcal draws the proposal at z 87). `gridcal-detect.js` is pure + doubles as a module Web Worker (self-detects WorkerGlobalScope), and the backlog's "auto-walls from map image" idea plans to reuse it. Synthetic test maps: `test/gridcal-synth.js`. Value noise on an axis-aligned integer lattice reads as a faint grid, so the generator rotates it. Thin-line "ridge" projections (with 4 px binning along the line direction) beat plain gradients on noisy or furnished maps. Auto-prompt "seen" ids live in localStorage `rollhaven:gridcal:seen:<room>`. See [[project-vtt-foundation]].
