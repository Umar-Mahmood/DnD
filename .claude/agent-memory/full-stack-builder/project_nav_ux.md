---
name: project-nav-ux
description: UX pass 2026-12-30 — side-panel nav model (nav-logic TAB_HOME/aliases/routes), shortcut registry, visibility presets, invite dialog; contracts other modules rely on
metadata:
  type: project
---

UX pass (2026-12-30) replaced the 18-tab strip with a section rail (Play/Map/World/Table) and made the UI shell the owner of navigation and keyboard shortcuts.

- Tab placement is decided centrally in `public/js/core/nav-logic.js` (TAB_HOME, TAB_ALIASES fog/vision → `visibility`, SECTION_ROUTES moving Players sections). New tabs pass `{group, keywords, roles}`.
- Keys: modules must declare bindings with `ui.shortcut({id, keys, ...})`; `test/ux.test.js` scans the client source for clashing declarations. H = Handouts, Shift+H = GM hot-seat (moved from H after a clash with tablemode).
- Scene visibility defaults are shared rules in `visibility-logic.js` (walls → vision + remembered fog, fog off). The packs builder (F-051) had not adopted them at the time.
- Combat `autoApply` setting (default off) is carried in backups; legacy archives without it import as off.

**Why:** QA sweep #2 found new GMs failing on nav overload, fog vs. vision, empty player screens, combat steps, and scattered links.
**How to apply:** when adding panels/keys/scene creators, register through these instead of ad-hoc tabs or keydown-only bindings. See [[project-qa-sweep]], [[project-vtt-foundation]].
