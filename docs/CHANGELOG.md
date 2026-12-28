# Changelog

Builders: add entries under **Unreleased** for your module. Use the format
`- [module] what changed`.

## Unreleased

## 0.1.0 — 2026-12-29 — Foundation (Architect)

### Core
- Express + Socket.io server (`server/core/server.js`) with security headers (CSP, nosniff, frame-deny), JSON error handling and `/api/health`.
- `node:sqlite` database at `data/dnd.db` with core tables `rooms`, `room_players` and `room_state`.
- `RoomManager`: rooms with 6-character codes; player identities held as secret keys (stored as SHA-256 hashes), so a player who rejoins keeps their role; presence; namespaced room state kept in memory and flushed to SQLite in the background; a socket handler registry that checks payloads, membership and GM role, rate-limits each socket and replies with uniform acks; `onSync`/`onLeave` hooks; `httpAuth` middleware.
- Auto-loader for server modules (`server/modules/*/index.js`, optional `order`), plus shared `services` and `events` for modules to talk to each other.
- Upload helper: the file type is checked by its magic bytes (PNG, JPEG, WebP only), files get random names, size limits are enforced and uploads are served read-only from `/uploads`.
- Client core: socket wrapper with promise-based acks, event bus, canvas board (layers, pan, wheel and pinch zoom, drag sessions), UI shell (tabs, sections, actions, toasts, per-module stylesheets), REST helper, localStorage identity, and a module loader driven by `js/modules/index.json`.

### Features
- [rooms] Create a room (the creator is GM), join by code or invite link, rejoin with the saved key, live presence list, GM can rename the room.
- [maps] GM uploads maps (max 20 MB) and keeps a library (players only ever receive the active map), can show, hide, rename or delete maps, and configures a square grid (size, snap, color, opacity, offset). The view auto-fits to each new map.
- [tokens] Add, move, rename and remove tokens with a color or a portrait image (max 5 MB) and size categories. Token moves sync in realtime and are smoothed on other clients. Tokens snap to the grid (hold Alt to skip). Ownership: the GM controls every token, and players control the tokens they own. Tokens belong to a map and are deleted along with it.
- [dice] Server-side dice rolls using crypto RNG. Supported: `NdS`, `d%`, `kh`/`kl`/`k`, `dh`/`dl`, `!` (exploding dice), `+`/`-` chains. Size limits apply, a natural 20 or natural 1 on a d20 is flagged, and each roll comes with a full breakdown. The dice tray offers advantage and disadvantage and a modifier.
- [chat] Chat history is saved per room (the last 100 messages are sent on join). Commands: `/roll` (`/r`) with a `# label`, `/me`, and `/help` (shown only to the sender). GM can clear the chat. Rolls are shown as parchment cards.
- Landing page with create and join forms and a list of recent tables. Dark fantasy theme with responsive layout (on narrow screens the side panel becomes a bottom sheet).

### Tests
- `test/dice.test.js`: the parser and roller with a deterministic RNG, plus limits and errors.
- `test/integration.test.js`: boots the server on a random port and runs the whole flow (create, join, sync, roll, chat, map upload permissions, grid, tokens, persistence, map deletion).
