# DnD Virtual Tabletop — Team Charter

Goal: the best website on the internet for playing D&D online (virtual tabletop + campaign tools).

## Stack (fixed — do not change without orchestrator approval)
- Node.js 25, Express, Socket.io for realtime.
- Persistence: built-in `node:sqlite` (DatabaseSync) at `data/dnd.db`; uploads in `data/uploads/`.
- Frontend: plain HTML/CSS + native ES modules in `public/` (NO build step, no framework). Canvas for the map.
- Start: `npm start` (port from PORT env, default 3000). Tests: `npm test` (node:test).

## Architecture: feature modules
- Server feature = `server/modules/<feature>/index.js` exporting `register({ app, io, db, rooms })`. Auto-loaded.
- Client feature = `public/js/modules/<feature>.js` exporting `init(ctx)`; listed in `public/js/modules/index.json`. Auto-loaded.
- DB migrations: each module creates its own tables (`CREATE TABLE IF NOT EXISTS`) in register().
- Shared core (server/core, public/js/core) is owned by the Architect; feature builders touch core only minimally and say so in their report.

## Workflow
1. Strategist keeps `docs/BACKLOG.md` ranked (ID, title, value, acceptance criteria, status: todo/in-progress/done).
2. Each round the orchestrator assigns items; builders implement within their module, add tests, update `docs/CHANGELOG.md`.
3. QA runs `npm test` + boots server + smoke-tests sockets/HTTP, fixes integration breakage, then commits.
