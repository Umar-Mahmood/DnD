---
name: project-vtt-foundation
description: DnD VTT team setup — I was Architect; foundation conventions other builders depend on (ctx extras, events, rate limits)
metadata:
  type: project
---
The DnD repo is built by a multi-agent team (orchestrator + Architect + feature builders + QA per docs/TEAM.md). I built the foundation as Architect on 2026-12-29 (product name "Rollhaven").

**Why:** builders add features in parallel as modules, so core APIs must stay stable; changes to server/core or public/js/core should be minimal and reported.

**How to apply:** when working here later, read docs/ARCHITECTURE.md first (the register ctx has extras beyond TEAM.md: uploads, services, events, validate, UserError). Browser e2e checks work with playwright-core installed in the scratchpad + executablePath /usr/bin/google-chrome (no playwright in the project). Seed identity via addInitScript with JSON-encoded values (`rollhaven:name`, `rollhaven:key:<CODE>`), since store.js JSON.parses them. The shell prints a noisy asdf NOTICE on every command; filter it out.
