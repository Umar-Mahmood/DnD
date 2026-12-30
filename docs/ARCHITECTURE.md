# Architecture

Rollhaven is a realtime virtual tabletop: an Express + Socket.io server with
SQLite persistence (`node:sqlite`) and a no-build frontend made of native ES
modules. Everything beyond the small core is a **feature module**, on both the
server and the client. To add a feature, you add a module. You should not need
to edit core.

```
server/
  index.js              entry point (reads PORT, HOST, DATA_DIR)
  core/
    server.js           startServer(): express, socket.io, static files, module loading
    rooms.js            RoomManager: rooms, players, presence, room state, socket handler registry
    db.js               opens data/dnd.db and creates core tables
    uploads.js          image uploads (magic-byte checks, random names, data/uploads/)
    modules.js          auto-loader for server/modules/*/index.js
    validate.js         input sanitising helpers
    errors.js           UserError (a message that is safe to show to the user)
    ratelimit.js        httpRateLimit middleware, createRateLimiter, platform-wide /api limits
    compression.js      Brotli/gzip for text responses (node:zlib)
    log.js              structured logger (JSON lines or text)
  modules/
    rooms/  maps/  tokens/  dice/  chat/  housekeeping/  ...
public/
  index.html            landing page (create / join)
  table.html            the table shell (top bar, board, side panel)
  css/theme.css         design tokens and base components
  css/table.css         table shell layout
  css/modules/*.css     per-module styles (loaded with ui.stylesheet)
  js/core/              app bootstrap, socket wrapper, bus, board (canvas), ui, api, store, dom
  js/modules/index.json ordered list of client modules to load
  js/modules/*.js       client feature modules
test/                   node:test suites (npm test)
data/                   runtime only, gitignored: dnd.db, uploads/
```

## Request lifecycle

1. **Landing page.** `POST /api/rooms` creates a room. The creator becomes its
   GM and gets back a secret **player key**, which is kept in localStorage.
2. **Table page.** `app.js` connects the socket and emits
   `room:join {code, name, key}`. A valid key resumes the same identity and
   role. Without one, the server creates a new player and returns a key.
3. `app.js` loads every client module from `index.json` and calls
   `init(ctx)`. The role is already known at this point, so modules can build
   GM-only UI.
4. The client emits `room:sync`. The server runs every module's `onSync` hook,
   and each hook pushes its snapshot to that socket (`map:state`,
   `tokens:state`, `chat:history`, ...).
5. After that, changes arrive as incremental events. When the socket
   reconnects (core/connection.js, see *PWA & reconnect*), steps 2 and 4 run
   again automatically, so a correct `onSync` is the whole resync contract.

## Server modules

Each module lives in `server/modules/<name>/index.js` and exports
`register(ctx)`. It may also export `order` (a number, default 100; lower
loads first). `rooms` uses `order = 0`. Modules with the same order load
alphabetically. If a module throws while loading, the error is logged and the
module is skipped. Its name then appears in `GET /api/health` under `failed`,
and the integration test asserts that this list is empty.

`ctx` contains:

| key        | what |
|------------|------|
| `app`      | Express app. Routes registered here come before static files. Throwing a `UserError` gives a JSON 4xx response. |
| `io`       | Socket.io server. You rarely need it; use `rooms`. |
| `db`       | `DatabaseSync`. Create your own tables with `CREATE TABLE IF NOT EXISTS` inside `register()`. |
| `rooms`    | `RoomManager` (see below). |
| `uploads`  | `single({ field, maxBytes })` multer middleware, `saveImage(file)` returning `{ url }`, `remove(url)`. |
| `services` | Shared object for APIs between modules, e.g. `services.chat.post(...)` and `services.dice.roll(expr)`. Look these up when you call them, not at register time. |
| `events`   | Server-side `EventEmitter` for domain events, e.g. `'map:removed'`. |
| `validate` | `cleanString`, `cleanName`, `clampNumber`, `clampInt`, `bool`, `cleanColor`, `cleanId`, `cleanRoomCode`, `cleanUploadUrl`, `asObject`. |
| `UserError`| `throw new UserError('Message for the user', status?)`. |
| `httpRateLimit` | `httpRateLimit({ name, windowMs, max, key, message, exemptLoopback })` Express middleware (see *Platform hardening*). |
| `health`   | `health.add(name, () => ({ ...details, ok? }))`: adds a check to `GET /api/health`. |
| `log`, `config`, `module` | structured logger (`info/warn/error/debug`; a leading `[tag]` becomes the `module` field, a plain object adds fields), `{ dataDir, root }`, your module name |

### RoomManager essentials

```js
rooms.on(event, { room = true, gm = false, rate = 10 }, handler)
//   handler({ socket, io, room, player, data }) -> object merged into ack | throws UserError
//   The core checks that data is a plain object, that the socket has joined a room,
//   the GM role (if gm: true) and a per-socket rate limit (events/sec, burst 2x).
//   The ack is always { ok: true, ...result } or { ok: false, error }.
rooms.onSync(({ socket, room, player }) => socket.emit('x:state', ...))
rooms.onLeave(({ room, player }) => ...)          // a player's last socket left

rooms.getState(code, ns, fallback)                // namespaced JSON room state (live object)
rooms.setState(code, ns, value, { immediate })    // persisted to SQLite (debounced ~1s)
rooms.mutate(code, ns, initial, (state) => {...}) // in-place update helper

rooms.emit(code, event, data)                     // everyone in the room
rooms.emitToGM(code, event, data)                 // GM sockets only (hidden info!)
rooms.emitToPlayer(code, playerId, event, data)
socket.to(room.code).emit(...)                    // everyone except the sender

rooms.httpAuth({ gm })                            // Express middleware for /api/rooms/:code/...;
                                                  // reads the X-Player-Key header, sets req.room / req.player
rooms.presence(code), rooms.isGM(player), room.players (Map id -> {id,name,role})

// Trusted server-side helpers (F-042). Use these, never rooms.handlers / rooms.cache / room_players.
await rooms.invoke(event, roomOrCode, player, data) // run a socket handler as `player` with the same
                                                  // payload/room/GM checks (no rate limit); returns its
                                                  // result object, throws its UserError. Virtual socket:
                                                  // socket.emit goes nowhere, socket.to(room) = everyone.
rooms.hasHandler(event)
rooms.deleteRoom(code, { force })                 // all room_code rows + state + players; disconnects sockets
                                                  // (they get 'room:deleted'); false if occupied and !force.
                                                  // Emits domain event 'room:deleted' { roomCode, files }.
rooms.addSeat(code, name, { role })               // a player identity nobody can log into yet (unique name)
rooms.resetPlayerKey(code, playerId)              // -> new secret key; the old one stops working
rooms.loadedRooms()                               // rooms held in memory (read-only use)
```

Use room state (`getState`/`mutate`) for small and medium per-room documents
such as the map list, grid and tokens. Give a module its own table when the
data grows without bound or needs queries. Chat history is an example.

## Client modules

Each client module is `public/js/modules/<name>.js` exporting `init(ctx)`
(sync or async). To load it, add its name to `public/js/modules/index.json`.
Where a tab shows up in the side panel (section, order, label) is decided by
`public/js/core/nav-logic.js`, not by load order: see *Side-panel navigation*.

`ctx` contains:

| key | what |
|-----|------|
| `socket` | `request(event, data, { timeout, queue })` returns a Promise of the ack and rejects with `Error(message)`. `send(event, data)` is fire-and-forget (dropped while offline). `on(event, fn)` returns an unsubscribe function. `ready`, `stats()`, `onChange(fn)`, `idle(ms)`: offline queue (F-053). |
| `connection` | Reconnect controller (F-053): `state`, `retryNow()`, `probe()`. Bus events `connection:state`, `connection:lost`, `connection:restored { downMs, restarted }`. |
| `bus` | Client event bus: `on`, `once`, `emit`. Core events: `room:joined`, `room:presence`, `room:updated`, `board:view`, `board:click`, `board:image`, `ui:tab`. Module events: `map:changed`, `token:selected`, `chat:message`, `chat:send` (post text through chat). |
| `ui` | `tab(id, {label, order, icon, group?, keywords?, roles?})`, `section(tabId, {id, order, grow, title})`, `action({...})` (top-bar button), `shortcut({id, keys, label, roles?, tab?})` / `shortcuts()` / `shortcutConflicts()` (key registry, see *Board keyboard shortcuts*), `badge(tabId, n \| true \| 0)` (unread count / dot on a tab and its section), `command({id, label, keywords, run, roles?, context?})` (extra Ctrl+K palette entry), `activate(tabId)`, `openGroup(id)`, `openPalette(query)`, `isShowing(tabId)` (tab open and panel not collapsed), `openInvite(pane?)` (set by the invite module), `toast(msg, {type})`, `field(label, control, hint)`, `stylesheet(href)`, `clear(node)`, `raise(node)` (bring a floating window to the front: one stacking order shared by all modules, z 40–800). `setRole(role)` is called by core before modules load. |
| `board` | Canvas: `addLayer({ id, z, draw(g, board), pointerDown(e) -> {move, end, cancel?, secondTap?} \| null, cache?, deps? })`, `requestRender(...layerIds)`, `toWorld`, `toScreen`, `fit`, `fitContent`, `centerOn`, `zoomAt`, `visibleRect()`, `image(url)`, `drawImage(g, img\|levels, x, y, w, h)`, `sprite(key, w, h, paint)`, `zooming`, `view`, `bounds`, `cancelGesture()`, `setPixelRatioCap(n)` (see *Touch & mobile* and *Board rendering & layer caching*). Layers draw in world coordinates (map pixels). Current z values: map 0, grid 10, tokens 20 (vision darkness 16, walls/door icons 27, table display footprint 86 (GM), grid calibration preview 87, wall tool 88, weather 70, cinematic 96). Grid `size`/`offsetX`/`offsetY` may be fractional (2 decimals, F-026). |
| `api` | `get/post/put/del(path, { json \| form })`. Sends the player key automatically. |
| `el` | `el(tag, attrs, ...children)` DOM builder. Children are added as text nodes. |
| `room`, `me`, `players`, `isGM()` | Session info (read-only). |
| `keys` | `isBoardShortcutAllowed(event)`, `isTyping()`, `attr` (`'data-no-board-keys'`). See *Board keyboard shortcuts* below. |
| `state` | Client state shared between modules, e.g. `state.map = { active, grid }`. |

## Example: a "ping" module

In this example, a player clicks the map with Shift held and everyone sees a
ripple at that spot.

**`server/modules/ping/index.js`**

```js
export function register({ rooms, validate }) {
  rooms.on('ping:send', { rate: 3 }, ({ socket, room, player, data }) => {
    const x = validate.clampNumber(data.x, -1e5, 1e5, { field: 'x' });
    const y = validate.clampNumber(data.y, -1e5, 1e5, { field: 'y' });
    rooms.emit(room.code, 'ping:show', { x, y, by: player.name });
  });
}
```

**`public/js/modules/ping.js`** (then add `"ping"` to `index.json`)

```js
export function init({ board, socket }) {
  const pings = [];
  socket.on('ping:show', (p) => { pings.push({ ...p, t: performance.now() }); board.requestRender(); });
  board.addLayer({
    id: 'ping', z: 50,
    pointerDown(e) {
      if (!e.event.shiftKey) return null;            // not ours: let others / panning handle it
      socket.send('ping:send', { x: e.x, y: e.y });
      return {};                                     // claim the click (no pan)
    },
    draw(g, b) {
      const now = performance.now();
      for (let i = pings.length - 1; i >= 0; i--) {
        const age = (now - pings[i].t) / 1500;
        if (age > 1) { pings.splice(i, 1); continue; }
        g.beginPath();
        g.arc(pings[i].x, pings[i].y, (10 + age * 60) / b.view.scale, 0, Math.PI * 2);
        g.strokeStyle = `rgba(243,215,122,${1 - age})`;
        g.lineWidth = 3 / b.view.scale;
        g.stroke();
      }
      if (pings.length) b.requestRender();
    },
  });
}
```

Add a test in `test/ping.test.js`. Copy the `startServer({ port: 0, dataDir })`
and `socket.io-client` setup from `test/integration.test.js`.

## Rules every module follows

- **Validate everything** that comes from a client with `validate.*`. Never
  store or broadcast a raw payload.
- **Never put user data into `innerHTML`.** Use `el()` or `textContent`. The
  CSP (`script-src 'self'`) is a second line of defence, not a reason to skip
  the first.
- **GM-only actions** use `{ gm: true }` on socket handlers or
  `rooms.httpAuth({ gm: true })` on routes. Send hidden information with
  `rooms.emitToGM`, never with a broadcast that the client filters.
- **Uploads** go through `uploads.single` and `uploads.saveImage`. The file
  type is checked by its magic bytes and the file gets a random name. Image
  URLs from clients must pass `validate.cleanUploadUrl`.
- **Rate limits.** Set `rate` on handlers that broadcast. Use a high rate only
  for interactive streams such as `token:move`. HTTP routes get the platform
  limits automatically; add `httpRateLimit(...)` to any route that writes files
  or does expensive work. Do not write your own limiter.
- **Room deletion.** Anything a module keeps per room in memory (caches, seen
  sets, timers) is dropped on the domain event `room:deleted`.
- **Files.** Files in a private folder are swept only if the module registers
  it with `services.housekeeping.registerRefs` (see *Platform hardening*).
- **Tests.** Each module adds node:test coverage, and `npm test` must stay
  green.
- **Backups.** A module that keeps per-room data registers a backup
  contributor (see *Campaign backup* below), so export/import keeps it.
- **Core changes** should be minimal. Mention them in your report and in
  `docs/CHANGELOG.md`.

## Platform hardening (F-042)

### HTTP rate limits

One limiter for all HTTP routes (`server/core/ratelimit.js`; sockets keep
their per-socket token bucket in `rooms.on`). Fixed windows per key. Over the
limit the answer is `429` with `Retry-After` (seconds) and
`{ ok: false, error }`. On the client, `api.*` errors carry `err.status` and
`err.retryAfter`, so callers can back off (the fog view upload retries this way).

Core applies these to `/api` before any module route (`DEFAULT_HTTP_LIMITS`,
which tests can override with `startServer({ httpLimits })`):

| limit | applies to | key | default |
|---|---|---|---|
| `write` | every POST/PUT/PATCH/DELETE | client IP | 120/min |
| `upload` | every multipart request | player (room + key hash, else IP) | 30/min |
| `read` | every GET (SRD data, handout images, backups, ...) | client IP | 600/min |

Routes add stricter limits with `ctx.httpRateLimit(...)`:

| route | key | limit |
|---|---|---|
| `POST /api/rooms` (rooms) | IP | 10/hour |
| `GET /api/rooms/:code` (rooms, slows down code guessing) | IP | 60/min |
| `POST /api/onboarding/demo` | IP, loopback included | 6 per 10 min |
| `POST .../token-images` (tokens) | player | 10/min |
| `POST .../fog/view` (fog) | room | 30/min |
| `POST .../scenes/:id/thumb` (scenes) | room | 30/min |
| handouts / audio / backup routes | room or player | as before, now on the shared `createRateLimiter` (handouts, audio) |

`key` is `'ip'`, `'player'`, `'room'` or `(req) => string | null`. Keys by IP
exempt loopback by default (local development and tests); behind a reverse
proxy, `req.ip` is the real client, so the limits still apply. Which hops are
trusted is `TRUST_PROXY` (default `loopback`; F-065, `core/clientip.js`).
Sockets use the same compiled rule through `clientAddress()`, walking
`X-Forwarded-For` right to left (never the client-controlled left-most entry),
so `socket.data.ip` and `req.ip` always agree. New code must read the client
address from `req.ip` / `socket.data.ip`, never from the header. A client's first 429 in a window is logged.

Fog view and scene thumbnails allow 30/min, not the 10/min the backlog
suggested. The GM client renders a fog view after 600 ms of no changes, and a
scene list opens with one thumbnail per scene, so 10/min would visibly stall
both.

### Housekeeping: orphaned files and storage usage

Module `housekeeping` (order 1) owns the reference registry:

```js
services.housekeeping.registerRefs(name, () => refs, { dir })
// refs: iterable (or a Promise of one) of '/uploads/x.png', a file name inside `dir`,
//       or { file, room }. `dir` must be a folder inside the data dir (not backups/);
//       registering it makes that folder part of the sweep.
```

Built in on top of the registry is a scan of every table and every loaded
room's state for anything that looks like a stored file name
(`FILE_TOKEN_RE` in `core/uploads.js`). A row's `room_code` decides which room
the file is counted for. A module that stores a URL in SQLite or in room state
is therefore covered without registering. A false match can only keep a file,
never delete one.

- **Sweep:** daily (`HOUSEKEEPING_EVERY_HOURS`, the first one 10 min after
  start) and from the GM's *Players → Storage → Clean up storage* (at most once
  per 10 min server-wide). It deletes files in `/uploads` and in registered
  folders that nothing references and that are older than the grace period
  (`HOUSEKEEPING_GRACE_MIN`, 60). If any reference source throws, nothing is
  deleted. `HOUSEKEEPING_DRY_RUN=1` only logs what would go. Rooms that nobody
  has joined for `HOUSEKEEPING_STALE_DAYS` (180) are listed in the report and
  never deleted.
- **Never swept:** the data dir itself, `backups/` (snapshot zips are managed by
  the backup module and removed on `room:deleted`), and any unregistered folder.
  Registered today: `uploads` (core), `handouts`, `audio`, `maplibrary` (F-020 blobs), `packs` (F-051 prefab portraits).
- **Room deleted:** the files the room's data mentioned (`room:deleted.files`)
  are deleted right away (no grace period) if no other room references them.
- **Usage:** `housekeeping:usage` (GM) returns `{ files, bytes, dirs: { uploads, handouts, audio } }`
  for the room, which the Storage section shows. `services.housekeeping.usage(code)`
  gives the same to other modules (e.g. F-020 quotas).
- The tokens module also keeps its own `token_images` ledger and GC (portraits
  unused for 1 h). The data scan sees the ledger rows as references, so those
  portraits are left to the tokens module.

### Compression, headers, payloads

- **Compression** (`core/compression.js`): Brotli (quality 5) or gzip for text
  types (HTML, CSS, JS, JSON, SVG) over 1 KB, negotiated with `Accept-Encoding`,
  with `Vary: Accept-Encoding`. Images, audio, zips, HEAD, 204/206/304 and
  `Cache-Control: no-transform` responses are left alone. ETags are kept as they
  are, so module `If-None-Match` checks still answer 304. Socket.io traffic does
  not pass through Express.
- **Headers:** CSP (`default-src 'self'`, `script-src 'self'`, `object-src 'none'`,
  `form-action 'self'`, `frame-ancestors 'none'`), `nosniff`, `X-Frame-Options: DENY`,
  `Referrer-Policy: same-origin`, COOP and CORP `same-origin`,
  `Origin-Agent-Cluster`, a `Permissions-Policy` that turns off camera,
  microphone, geolocation, payment and USB, and HSTS over HTTPS. `/api`
  answers are `Cache-Control: no-store` unless a route sets its own.
  `/uploads` files also get `default-src 'none'; sandbox`.
- **Sockets:** 256 KB maximum message (`maxSocketPayload`; a bigger frame closes
  the connection), 40 concurrent sockets per client IP (loopback exempt), 20 s
  connect timeout. HTTP: `headersTimeout` 30 s, `requestTimeout` 120 s, JSON
  bodies 100 KB.

### Health, shutdown, logging

- `GET /healthz` (liveness) and `GET /readyz` (DB answers; the Docker
  `HEALTHCHECK`) return `{ ok }`, 503 while shutting down (F-065).
- `GET /api/health` returns `{ ok, status: ok|degraded|shutting-down, version, uptime, modules, failed, checks }`.
  `checks` holds `db`, `rooms` (loaded rooms, sockets) and every
  `ctx.health.add` check (housekeeping: dry run, sources, folders, last sweep).
  The status code is 503 while shutting down or when the DB check fails.
- **Graceful shutdown** (`SIGTERM`/`SIGINT`, or `instance.close()`): new HTTP
  requests get 503 and new sockets are refused. Core emits the domain event
  `server:shutdown` (synchronous listeners only) and calls
  `services.<name>.flush(code)` on every service that has one, for every loaded
  room (lighting's explored areas, which are otherwise saved about 1 s late).
  Clients get `server:shutdown { reconnect: true }`, sockets close, every
  room's state is flushed and the DB is closed. A hang past 10 s exits anyway.
  Backup exports and snapshots call `services.lighting.flush` first.
- **Logging** (`core/log.js`, used by `server/index.js`): one JSON object per
  line when `LOG_FORMAT=json` or `NODE_ENV=production`, otherwise text.
  `LOG_LEVEL` is `debug`, `info`, `warn` or `error`. Records look like
  `{ t, level, module, msg, ...fields, err: { message, stack } }`. The existing
  `log.warn?.('[mod] text', err)` calls work unchanged. Unhandled rejections and
  uncaught exceptions are logged; an uncaught exception also triggers a
  graceful shutdown.

## Scenes: which map is a player looking at?

Each map is a scene (F-009). The players' main scene is `maps.activeId`. The
GM can move individual players to another scene and can preview a scene
privately, so **different people may see different maps at the same time**.
Per-map data must therefore never be scoped with `maps.activeId`:

- Use `services.maps.viewOf(code, player)` to find the map a player is looking
  at (for example, to give new objects a `mapId`, or to filter an `onSync`
  snapshot).
- Send per-map events with `services.maps.emitToMap(code, mapId, event, data, { sender, gms })`.
  It reaches only the players on that map; `gms` is `'all'` (default), `'viewing'` or `'none'`.
- When a player's scene changes, the maps module re-runs every `onSync` hook
  for that player's sockets, so a correct `onSync` is all most modules need.
- Listen for `map:removed` and `map:duplicated` on `events` to delete or copy
  your per-map data.

## Token vision, walls & doors (F-045 / F-060)

The `lighting` module (server order 150) adds per-scene walls and token vision
on top of the token visibility pipeline:

- **Filtering.** It registers a *plain* `services.tokens.addVisibilityFilter`,
  so on a scene with vision on, a player receives a token only if it is inside
  the visibility polygon of one of their vision sources (own tokens, tokens
  sharing vision, the party with "party vision"). Owners always keep their own
  tokens, and fog, layers and scenes filters still apply, so whichever hides
  wins. `services.lighting.canSee(code, token, player)` is the same check on
  its own. Modules keep using `services.tokens.canSee` as the single check.
- **Walls are GM data.** A player only receives the walls their vision has hit
  ("known" walls, persisted with the explored memory). That is enough for the
  client to compute the same polygons as the server (the polygon from the
  visible walls equals the full one). Secret doors read as walls and locked
  doors as closed.
- **Movement.** A move guard refuses player moves whose straight path crosses
  a movement-blocking wall or closed door. Move guards now receive the target:
  `addMoveGuard((code, token, player, { x, y }) => reason | null)`. On refusal,
  the tokens module sends the sender `token:moved` with the server position.
- **Recompute triggers.** The tokens module emits the domain events
  `token:added` and `token:moved` (plus `token:updated`/`token:removed`), and
  lighting also follows `tokenstatus:changed` (blinded / invisible) and
  `sheet:updated` (darkvision from the linked sheet's species). Polygons are
  cached per token by position, radius and wall revision.
- **Incremental work (QA P1).** A wall edit or door toggle recomputes only the
  polygons the changed walls can affect (`wallAffects`: the wall was hit by a
  ray, or touches a conservative bound of the polygon); the others carry over
  to the new revision. Each polygon caches which tokens it sees and its
  explored-cell spans, and each player's memory remembers which polygon of
  every source it has absorbed, so an unchanged source costs a Map lookup. A
  moving source re-checks only the players who see through it and only the
  tokens its old and new polygons disagree on, via
  `services.tokens.refresh(code, { playerIds, tokenIds })` (both optional;
  default = everyone, every token). Wall edits likewise refresh only the tokens
  a replaced polygon disagrees on. `test/lighting.test.js` has a randomized
  test comparing this with a from-scratch recompute after every step; keep it
  green when touching the caches. Benchmark: `scripts/perf/lighting-bench.js`
  (numbers in docs/PERF.md).
- **Geometry** (ray casting over a uniform grid, point-in-polygon, movement
  blocking, explored rasters) is the pure module
  `public/js/modules/lighting-geometry.js`, shared by server, client and tests.
  Polygons from `computeVisibility` carry their origin and vertex angles, so
  `polyContains` is a binary search over the fan (O(log n), with an even-odd
  fallback within 1e-6 px of an edge). Explored memory is rasterized with
  `polygonSpans` (scanline, computed once per polygon) + `applySpans`.

### Position-based hidden content: `services.visibility` (QA O11)

Fog is the same for every player; vision is per player. Anything a GM places
on the map by position (measure templates, drawings, pings and lasers,
journal pins) is filtered with ONE helper from the `visibility` module
(order 151):

- `services.visibility.pointVisibleTo(code, mapId, player, where, { memory })`:
  `where` is `{ x, y }`, `[x, y]`, a list of points (visible if any is) or a
  rect `{ x, y, w, h }`. A point must be revealed by fog AND, on scenes with
  vision, inside one of the player's vision polygons
  (`services.lighting.pointInSight`). `memory: true` also accepts cells the
  player has explored: use it for static annotations (drawings, pins), not for
  live things (templates, pings). GMs always see.
- `services.visibility.hides(code, mapId)`: fog or vision on (e.g. draw keeps
  GM live previews from players then).
- Domain event `visibility:changed { roomCode, mapId, playerIds|null }` fires on
  `fog:changed` and `lighting:changed` (vision sources moved, walls/doors,
  settings). It can fire for every step of a drag, so listeners must batch
  (debounce) and send per-player differences, tracking what each player was
  sent, never full re-broadcasts. New position-based hidden content should do
  the same.

## Campaign backup: the contributor contract (F-036)

The `backup` module (order 1, so it loads before every feature module)
exports a room as one versioned ZIP (`manifest.json`, `data/<module>.json`,
`files/<sha256>.<ext>`) and restores it into a **new** room. Each module's data
comes from a **contributor**. Built-in contributors for every module that
existed when F-036 shipped live in `server/modules/backup/contributors/`. **A
module that stores per-room data must have a contributor**, or a restored
campaign silently loses that data. Register it in your own `register()`:

```js
services.backup?.register('mymodule', {
  version: 1,          // bump when the data shape changes; a newer archive version is skipped
  order: 100,          // import order: maps 10, tokens 20, status/fog/layers/measure 30,
                       // draw/sheets 40, sheetlink/handouts/audio 50, compendium 60,
                       // initiative 70, combat 72, encounter 75, combatlog 78, journal 80, lighting 85, generators 90, chat 95
  async export(ctx) {  // -> JSON-serialisable data, or null when there is nothing to save
    const s = ctx.rooms.getState(ctx.code, 'mymodule', null);
    return s && { items: await Promise.all(s.items.map(async (i) => ({ ...i, image: await ctx.uploadRef(i.image) }))) };
  },
  async import(ctx, data, ids) {  // data is UNTRUSTED: validate every field like user input
    const items = [];
    for (const i of Array.isArray(data?.items) ? data.items.slice(0, MAX) : []) {
      const mapId = ids.get('map', i.mapId);
      if (!mapId) continue;                               // its scene was not restored
      const item = { id: newId(), mapId, ownerId: ids.player(i.ownerId), image: await ctx.upload(i.image, { maxBytes }) };
      ids.set('mything', i.id, item.id);                  // so later contributors can follow references
      items.push(item);
    }
    ctx.rooms.setState(ctx.code, 'mymodule', { items });
  },
});
```

- **Export ctx:** `code`, `room`, `options` (`{ chat }`), `players`,
  `uploadRef(url)` (an `/uploads/...` image becomes an archive ref),
  `fileRef(absPath)` (a private file, e.g. `<dataDir>/handouts/x.png`),
  `bufferRef(buffer, ext)`, `warn(msg)`, `rooms`, `db`, `services`, `config`.
- **Import ctx:** `code` (the new room), `room`, `gm` (the importing GM),
  `version` (the archive's version of your module), `ids`, `warn(msg)` (shown to
  the GM in the import report), `invoke(event, data)` (runs another module's
  socket handler as the GM, with its validation), `upload(ref, { maxBytes, share })`
  (magic-byte check, saved to `/uploads`; refs with the same `share` key are saved
  once), `privateFile(ref, { dir, sniff, maxBytes })` (returns `{ file, ext, mime, bytes }`),
  `rooms`, `db`, `services`, `validate`, `UserError`, `config`, `log`.
- **`ids`** (`IdMap`): `set/get/has(kind, oldId)`, `player(oldId)` (the GM for
  archive GMs, a restored seat for players, null for unknown ids) and
  `links(text)` (rewrites journal-style `(entry|sheet|scene|handout|token:ID)`
  links). Kinds the built-ins fill: `player`, `map`, `token`, `sheet`, `entry`,
  `pin`, `handout`, `track`, `playlist`, `monster`, `encounter`, `deployment`,
  `drawing`, `template`, `initiative`.
- **Always:** new ids, never the archive's ids. Never trust a URL or file name
  from the archive; files come only through `upload` / `privateFile`. Apply your
  module's limits (counts, sizes, ranges). Skip a bad record with `ctx.warn`
  rather than failing the whole module. A contributor that throws is reported
  as failed, and the other modules are still restored. Do not export secrets
  (keys, stream tokens) or session state (playback, live rulers).
- A name that is already registered is replaced, so a module can take over
  its built-in contributor. Archive modules without a contributor are skipped
  with a warning. Player identities: GMs map to the importer, and other players
  become unclaimed seats that the GM hands out as one-time links
  (`/table.html?room=CODE#key=...`).

## Chat cards and combat automation (F-031)

Chat has a fourth message kind, `card`, for interactive results owned by a
module. The module registers the per-viewer view; the stored card may hold
GM-only data because nobody receives it unfiltered:

```js
services.chat.registerCard('mytype', (message, viewer) => viewOfMessage | null) // viewer null = public view
services.chat.post(code, { kind: 'card', author, text: 'public-safe fallback', card: { type: 'mytype', ... } })
services.chat.getCard(code, id)            // stored message (full card)
services.chat.updateCard(code, id, card)   // persist + 'chat:card' (each viewer's view; replaced in place)
```

A card type without a registered view is sent to nobody. The client renders
cards through `ctx.state.chatCards[type] = (message) => Node`. The `combat`
module (server order 160) uses type `combat` for attack, save and
concentration cards: hidden targets and attackers are redacted from a
snapshot of `services.tokens.canSee` taken when the card is made, AC only
reaches players who know it, NPC save totals are GM-only. Its pure rules
(DCs, multipliers, tokens in a template, defence parsing) are in
`public/js/modules/combat-rules.js`. Targets are drawn on board layer
`combat-targets` (z 24) and exist only in memory.

**Condition effects (F-067).** All condition rules live in the pure
`public/js/modules/conditions-rules.js` (`attackEffects`, `saveEffects`,
`checkEffects`, `combineMode`, `exhaustionEffects`, `speedFor`, `canAct`,
`tokenDistanceFt`); other modules use `services.combat.conditions`
(`canAct`, `speed`, `attack`) and never copy them. Each reason is
`{ effect, text, about }`, and `about` (`attacker` / `target` / `both`) decides
who may see it: card rows keep target reasons, and attacker and vision reasons
need the viewer to see the attacker. Combat settings `conditions`
(`auto` | `suggest` | `off`) and `exhaustionRules` (`5.1` | `5.2`); GM rolls may
pass `override`. Fear and charm sources are combat state (`sources`), cleared
with the condition or the source token. Vision comes from
`services.lighting.tokenSees(code, viewer, target)` (true / false / null when
vision is off). Sheet rolls go through the shared hook array
`services.rollAdjusters` (`(code, { sheet, kind, key, mode, player }) =>
{ mode, bonus, note, adv?, dis?, dice?, autoFail? } | null`), so other roll sources can
plug in the same way. Since F-068 **every** answer is combined
(`combineRollAdjustments` in `sheets-rules.js`): a returned `mode` different from the
chosen one counts as an advantage or disadvantage source, `adv` / `dis` flags add one,
bonuses add up, `dice` (e.g. `1d8`, validated) are appended, notes are joined.

## Turn helper (F-070)

Module `turnhelper` (server order 165, after combat) follows `initiative:changed`: a new `turnId|round` starts a turn, regains that creature's reaction and ends its Dodge. Room state `turnhelper` = `{ settings: { oaPrompts }, key, turn: { tokenId, eco, move, difficult, oaFired }, reactions, dodging }`; pure rules in `public/js/modules/turnhelper-logic.js` (movement legs, budget, Extra Attack / Multiattack, casting-time slots, reach, OA crossing, reminders). Speed and "can act" come only from `services.combat.conditions`.

- **Movement** = waypoints of the acting token: a `token:moved` after the token rested `TURNHELPER_SETTLE_MS` (600) commits a leg at the resting point, so one drag = one leg measured with `measurePath` (scene grid type, feet per square, diagonal rule carried across legs). Leg multiplier 1 + difficult terrain + crawling (prone). Points are nudged by a constant 1 % of a cell so corner-centred (even-size) tokens measure whole cells.
- **Economy is tracked from what happens, whatever the UI:** combat attack cards whose source is the acting token (`chat:posted`) spend the Attack action (Extra Attack leaves the rest), `spell:cast` spends the casting-time slot (an attack spell's combat card is converted, not double-counted; reaction spells use the reaction off-turn). `turnhelper:act` (SRD actions; Cunning Action bonus Dash/Disengage/Hide), `turnhelper:feature` (class actions from sheet resources: spends the resource through `services.sheets.update`; effects beyond the economy are F-068's), `turnhelper:use` (manual pips; giving a reaction back is GM-only).
- **Combat effect sources (edit to `combat`):** shared array `services.combatEffectSources` of `(code, { roll: 'attack'|'save', attacker?, target, attack?, ability? }) => reasons[]`; combat merges them into attack cards, save cards and its sheet-roll adjuster (attacks: reasons common to all current targets). Only `adv`/`dis`/`note` are taken. Dodge uses it: attacks against a dodger it can see have disadvantage, its DEX saves advantage; it ends on incapacitation / speed 0.
- **Opportunity attacks** (GM setting, off by default): when the acting token's live leg takes it from within a hostile combatant's reach (melee attacks on its sheet, min 5 ft) to beyond it, `turnhelper:oa` goes to that combatant's controller only if the recipient `canSee` both tokens and the reactor can see the mover (vision, blinded, invisible); not after Disengage, once per reactor per turn. Answering runs `combat:attack` as the player after spending the reaction (refunded if combat refuses).
- **Views:** `turnhelper:state` per player, sent only when it changed: `turn` only to the acting token's controllers, `reactions` of the viewer's own combatants (GMs: NPCs). Client: HUD on the board (bottom-right dock; bottom card ≤ 900 px), off-turn pill (reaction, "you're up next" from the viewer's own initiative view), OA prompt, token-popover reaction button, Combat → *Turn helper* settings/prefs, `Shift+E`, chime via `ctx.state.audio.playLocalSfx` (mute applies), announcements via `ctx.ui.announce`.

## Class features (F-068)

Module `features` (server order 168, after combat and the turn helper; client after `combat`). Pure rules in `public/js/modules/features-rules.js` (catalogue `FEATURES`: id, class, subclass, level, economy slot, sheet resource key + cost, use `self|target|hit|toggle|pick|passive`; SRD numbers by level; eligibility such as `sneakAttackCheck`, `wildShapeCheck`, `preserveLifeCheck`; ops builders `spendOps`, `recoveryOps`, `fontOps`, `slotSpendOps`; invocation and metamagic lists). Uses are the Sheets v3 `resources` trackers (by `key`), so rests recharge them; spends go through `services.sheets.update`.

- **Events:** `features:use { sheetId, feature, tokenId?, targetIds?, messageId?, targetId?, ... }` (owner or GM; the server checks class level, uses, eligibility and visibility), `features:config { sheetId, metamagic?, invocations?, pact? }`, `features:get`; `features:state { sheetId, state }` goes to the sheet's editors (and Bardic Inspiration recipients). Room state `features` = `{ sheets: { [sheetId]: { rage, reckless, dodge, sacred, inspiration, mark, wildShape, once, fontSlots, metamagic, invocations, pact } } }`.
- **Hit features** (Sneak Attack, Divine Smite, Stunning Strike, Colossus Slayer, Divine Strike, Dark One's Blessing) act on a combat attack card row: card mine (or GM), source token linked to the sheet, < 10 min old, target visible to me. Dice go through `services.combat.addDamage(code, player, messageId, tokenId, { expr, label, type })` (doubled on a crit; already-applied damage is topped up with the same multiplier and an undo entry). Once per turn = `${round}:${turnId}` from initiative, or a 6 s window outside combat. Sneak Attack's ally rule uses `services.combat.distanceFt`.
- **Combat hooks (edit to `combat`):** shared array `services.combatHooks` of `{ attack(code, { attacker, target, attack, player }), save(code, { target, ability }), defenses(code, token) }`. Unlike `combatEffectSources` (F-070, only with condition automation on) these apply whatever the condition setting: reasons (Reckless Attack, attacks against a reckless or dodging target), `toHit` (Sacred Weapon), damage parts (Rage on STR melee, Hunter's Mark, Improved Divine Smite; `critOnly` for Brutal Critical), `critRange` (Champion), extra resistances (Rage). Rows keep `bonus` labels and `extra` added dice; players see labels and totals only.
- **Sheet rolls:** one `rollAdjuster` (Rage STR checks / saves, Danger Sense, Feral Instinct, Patient Defense DEX saves, an armed Bardic Inspiration die, consumed by that roll). The turn helper's own Dodge is not counted twice.
- **Spells:** `services.features.castPlan(code, sheet, spell, plan, data)` is called by `spells:cast` after `canAct`: refuses casting while raging; Agonizing Blast, Disciple of Life (2 + slot level), Empowered Evocation, validated Metamagic (`data.metamagic`, known options only, one per spell + Empowered, points spent with the slot). Per-class ability: `derive().spellByClass`, `spellStatsFor(d, { source, classes }, x)` (row `source` class or subclass, else the class whose SRD list has the spell, else the sheet's `spellAbility`), used by sheets, spells and combat.
- **Action economy:** when `services.turnhelper` runs and it is the token's turn (reactions: any combatant), class actions it knows go through `turnhelper:feature` (it spends the use, we don't), Cunning Action through `turnhelper:act` (bonus), others mark the slot with `turnhelper:use`; refusals (no bonus action left) spend nothing. Bonus-action strikes (Flurry of Blows, Martial Arts) are posted with `card.economy = 'bonus'`. Without the turn helper everything works without economy tracking.
- **Ends:** Rage ends on rest, unconsciousness, its minute, or a turn without attacking or taking damage (`chat:posted`, `tokenstatus:changed`, `initiative:changed`); Wild Shape reverts at 0 temporary HP and on a long rest; Hunter's Mark follows concentration (`spell:cast` carries `tokenId` / `targetIds`). New domain event `sheet:rest { roomCode, id, kind }` (sheets).
- **Cards:** chat card type `feature`, view from an actor `seen` snapshot (owner, viewers of linked tokens, else sheet viewers); targets the viewer cannot see read "a creature". Backup contributor `features` (v1, order 45): metamagic, invocations, pact, Font of Magic slots, Wild Shape.
- **Client hooks:** `ctx.state.sheetPanels` (sheet main-tab boxes), `ctx.state.combatRowActions` (buttons on attack rows), `ctx.state.castOptions` (cast dialog extras), `ctx.state.combatTargets()` (read-only); token popover via bus `tokenstatus:popover`.

## Combat log & replay (F-050)

Module `combatlog` (server order 175) records one timeline per encounter (initiative start to end) by **listening only**. Domain events it consumes (the last four were added for it, emit-only): `tokenstatus:changed`, `token:moved`, `token:updated`, `initiative:changed { roomCode }` (initiative `broadcast()`; read `services.initiative.state`), `chat:posted { roomCode, message }` (full message: never forward it raw), `chat:cardUpdated { roomCode, message }` and `combat:concentration { roomCode, tokenId, spell|null }`. Damage is credited to the card's attacker by matching the card's `applied` change to the HP change just recorded; `combat:undo` marks both sides.

- **Visibility snapshot.** Every event and every replay frame token stores the ids of the non-GM viewers (all seats + the room's stable spectator id) who could see it then: `seen` (token: `services.tokens.canSee`; turns: not for hidden entries; rolls: chat `viewFor`; cards: the card's own `seen`), `hpSeen` (the tokenstatus HP rule), `srcSeen`/`bySeen` (attacker names). Hiding an initiative entry also clears its earlier `join` event. Views come only from `viewFor(enc, viewerId)` in `public/js/modules/combatlog-logic.js` (shared with the client and tests, with `summarize` and `toMarkdown`).
- **Storage:** table `combatlog_encounters` (one JSON row per encounter, `room_code` column), at most `COMBATLOG_MAX_ENCOUNTERS` (50) per room; the live one is in memory, written ~1 s after changes, `services.combatlog.flush(code)` on shutdown, resumed after a restart. Backup contributor `combatlog` (v1, order 78) remaps tokens, maps and seats.
- **Access:** GM everything; players and spectators the live encounter and those the GM shares, always their own filtered view. `combatlog:list` / `combatlog:get` are spectator read-only (`{ spectator: true }`). Chat card type `combatlog` (summary) carries a summary per viewer computed at the end; viewers without one get nothing.
- **Replay overlay:** client layer `combatlog-replay` (z 26, uncached) is added only while a replay is open.

## Accounts (F-013)

Accounts are optional. Table identity is still the per-room **player key**
(`X-Player-Key`, `room:join { key }`); an account only remembers which seats
belong to a person, so they can open them on any device. Module `accounts`
(order 5), routes under `/api/accounts`:

- **Auth:** `POST signup | login | recover`, `POST logout | logout-all`,
  `GET me` (`{ account | null, csrf }`), `PATCH me`, `POST password`,
  `POST recovery-codes`, `POST me/delete { password, deleteTables }`.
- **Seats:** `GET tables`, `POST tables/claim { seats: [{ code, key }] }`,
  `POST tables/:code/open { playerId? }` (returns the seat's key),
  `POST tables/:code/unlink`. A seat belongs to at most one account.
- **Cookie + CSRF contract:** the session cookie `rh_session` is HttpOnly,
  SameSite=Lax, Secure over https. A route that trusts the cookie for a write
  must use `services.accounts.requireSession` (checks `X-CSRF-Token` and the
  origin). The cookie never authenticates room routes or sockets.
- **At rest:** passwords are scrypt hashes, session tokens and recovery codes
  SHA-256, seat keys AES-256-GCM sealed with the server secret
  (`ACCOUNTS_SECRET`, else `<dataDir>/accounts/secret.key`). Losing the secret
  only breaks *Open* (devices keep their keys; re-linking heals it).
- **Rooms and backups:** `account_seats` has a `room_code` column, so
  `rooms.deleteRoom` drops links with the room. Account tables are never part
  of a room export: backup contributors must not read `accounts*` tables, and
  `test/accounts.test.js` asserts an export holds no credentials. A restored
  room has new seats; players link them again by opening their seat link while
  signed in.
- `services.accounts.fromRequest(req)` gives `{ id, username, displayName } | null`
  for per-account features (F-020 map library, F-051 prefabs).

## Spectators & stream view (F-046)

A spectator is a read-only viewer who joins with a secret link (`spectator:join { token }`,
module `spectator`, order 210) instead of a player key. All spectators of a room share **one
in-memory viewer** `{ id: 's_…', role: 'spectator' }` (`rooms.joinSpectator`): it is in
`room.players` while a spectator is connected (so every per-player filter treats it as a
player who owns nothing, on the players' main scene), but never in `room_players`,
`rooms.presence()` or a backup, and it leaves memory with its last socket.

- **Central refusal.** The core socket wrapper and `rooms.invoke` refuse every room event a
  spectator sends (`'Spectators can only watch'`) unless it is read-only:
  `rooms.on(event, { spectator: true }, ...)` for a new module, or
  `rooms.allowSpectator('mod:get', ...)` for existing ones (the spectator module lists them in
  `READ_ONLY_EVENTS`). Only mark handlers that change nothing and return a per-viewer view.
  `rooms.httpAuth` accepts a spectator token (via `rooms.addKeyResolver`) for GET/HEAD only.
- **What modules must do.** Nothing, if they already filter per player with
  `role !== 'gm'` / `services.tokens.canSee`. Don't treat "not GM" as "a seat to prompt or
  give things to": skip `role === 'spectator'` (`rooms.isSpectator(p)`) when choosing
  recipients of private data, share targets or prompts. Chat already refuses whispers to them
  and shows them public messages only; lighting gives them party vision.
- **Client.** `ctx.isSpectator()`; body class `is-spectator`. `/stream.html` loads the same
  table bootstrap with every module, hides all chrome (`css/stream.css`) and the spectator
  client module draws the overlays and drives the camera (URL options are documented at the
  top of `public/stream.html`).

## Physical table mode (F-058)

Module `tablemode` (server order 215, after spectator). The **table display** (`/tabledisplay.html#watch=TOKEN`) is an ordinary spectator link labelled "Table display", so it is read-only and gets the shared spectator view (party vision, opaque fog, public rolls only, no GM layer, the players' main scene). The module only controls how that view looks. Room state `tablemode` holds the GM's settings (camera `party|turn|region|map`, fixed `region` on one scene, `rotation`, `scaleMode`, `inchesPerCell`, screen `diagonal`, `minis`, table `edges`, overlay flags). A region is sent to a spectator only while it is on that scene (`settingsView`). Pure maths (px per inch from diagonal or credit card, `physicalScale`, rotation `boardBox`/`boardToScreen`, per-side `edgeRotation`, `cameraTarget`, dead zone) is in `public/js/modules/tablemode-logic.js`.

- **Rotation without touching the board:** the display sizes `#board` as the turned frame (H×W for 90/270, centred) and CSS-rotates only its canvases, so `getBoundingClientRect` gives the board the right size. The display has no pointer input, except in hot-seat.
- **Events:** `tablemode:get` (GM, spectator), `tablemode:set` / `tablemode:identify` (GM), `tablemode:report` (spectator: screen size, px per inch, visible world rect; memory only, sent to GMs as `tablemode:displays` for the footprint on the GM map). Server to client: `tablemode:state`, `tablemode:displays`, `tablemode:identify`.
- **Hot-seat:** the GM device shows the display page in a same-origin iframe (`?hotseat=1`). The module's route gives `/tabledisplay.html` alone `frame-ancestors 'self'` + `X-Frame-Options: SAMEORIGIN`; every other page keeps `'none'`/`DENY`. Parent and frame talk through `postMessage` with origin checks (`tablemode:hotseat:ready|exit`, `tablemode:view`).
- **Minis mode** wraps `ctx.state.tokenView.alpha` on the display only (token discs hidden; halos, HP bars and names stay).

## Map library (F-020)

Module `maplibrary` (order 170) keeps per-**owner** maps, not per-room data, so it has no backup contributor. Owner = `a:<accountId>` (`services.accounts.fromRequest`; cookie writes go through `requireSession`) or `d:<sha256(device token)>` from the `X-Library-Device` header. Files are content-addressed blobs in `<dataDir>/maplibrary/` (`maplibrary_blobs`); `maplibrary_items.files` lists the blobs an item uses, and the quota is the owner's distinct blob bytes. Originals are only served through the owner-checked `GET /api/maplibrary/items/:id/(image|thumb)`. "Use in this room" (`POST /api/rooms/:code/maplibrary/use`, GM) hard-links the blob into `/uploads` under a fresh random name, adds a map with `libHash` (same image in the same room = same URL) to `gmViews` of that GM, and then restores walls/vision/fog with `rooms.invoke` of the owning modules' handlers and tokens with `services.tokens.add`, so their validation and limits apply. Accounts emit the domain event `account:deleted { accountId }`; per-account features should listen to it.

## Room security: join policy, kick, ban, co-GMs (F-061)

Module `roomsecurity` (order 6). Who may take a **new** seat is decided in one place, a core
join guard; resuming a seat with a valid key is never blocked (except a kicked seat for 60 s),
and GMs are never blocked.

```js
rooms.addJoinGuard(({ phase, room, player, socket, ip, request }) => { /* throw UserError to refuse */ })
//   phase 'join'   every room:join, before a player is created. room is null for an unknown code
//                  (core then answers 404), player is the identity a valid key resumes (null = new),
//                  request is the raw join payload ({ code, name, key, invite, approval, ... }).
//   phase 'lookup' GET /api/rooms/:code (rooms module).
rooms.setRole(code, playerId, 'gm' | 'player')   // DB + GM socket channel + presence; event 'player:role'
socket.data.ip                                    // client address (X-Forwarded-For only from a loopback peer)
```

A `UserError` with a string `code` puts `code` in the socket ack (`err.code` on the client).
Codes used: `approval_required` (the table page opens the waiting room,
`public/js/modules/roomsecurity-lobby.js`, which knocks with `roomsecurity:knock` and re-joins
with `room:join { approval: ticket }`), `join_denied` (locked, kick cooldown, too many attempts:
shown as final).

- **Policies:** `open` (default), `approval`, `locked`. Player invite links
  (`/?code=CODE#invite=TOKEN`, table `roomsecurity_invites`) skip approval and the lock.
- **Existence hiding:** a banned visitor (account, or IP hash when the GM chose it) gets the same
  404 "Room not found" as an unknown code on join, knock, lookup and `POST /api/roomsecurity/access`.
- **Ban** = record + `rooms.resetPlayerKey` + `services.accounts.unlinkSeat`. The seat stays in
  `room_players` (its tokens and sheets are kept) and in presence as an offline player; the GM
  panel hides banned seats. Unban + *Seat link* (`roomsecurity:seatlink`) hands it out again.
- **Owner:** state `roomsecurity.ownerId`, default the first GM seat. Only the owner demotes or kicks
  GMs and transfers ownership. A role change tells the client to reload (modules build GM UI at init).
- **Modules:** nothing to do. If you keep per-player GM-only caches, listen to `player:role`.
  Don't treat "has a seat in room_players" as "may join": bans keep the seat.
- **Backup:** policy + bans mapped with `ids.player`; never invite tokens, IP hashes or account ids.

## Prefabs & content packs (F-051)

Module `packs` (order 190). Like the map library it is per-**owner** (`a:<accountId>` or `d:<sha256(X-Library-Device)>`, the same device token), so it has no room state and no backup contributor. A prefab is plain data relative to a grid-intersection anchor (format in `server/modules/packs/prefab.js`; placement maths — quarter-turn rotation, snapping, scaling by target/source cell size — in the shared pure `public/js/modules/packs-logic.js`, used for the client's ghost too). **Stamping never writes another module's state**: it calls that module's handler with `rooms.invoke` or its trusted service, so validation, limits, broadcasts and fresh ids all come from the owner. A module that adds new per-scene objects and wants them in prefabs extends `capture()` / `stamp()` / `cleanPrefab()` there. Packs (`.rhpack`, `pack.js`) reuse backup's `zip.js`; `readPack()` re-validates everything and file refs must match their content hash and sniff as images. Imports of room content go through `compendium:homebrew:save`, `encounter:save`, `journal:create`/`update`, `handouts:create`/`update` + `services.handouts.setImage`, `gen:fav:add`; maps through `services.maplibrary.importItem` (it owns the cleaning of its format).

## Procedural dungeons (F-057)

Module `dungeon` (order 180). Layout (`public/js/modules/dungeon-gen.js`) and art (`dungeon-render.js`, RGBA on typed arrays, doubles as a module Web Worker) are pure shared code, so the GM's preview is exactly what the server builds; the server only accepts a recipe `{ seed, theme, size, density }` and regenerates. Layout units are cells; `layout.walls` (`t: wall|door|secret`, `s`) are multiplied by the cell size for the lighting module, `layout.boundary` is the closed floor outline the renderer's SDF uses. Determinism rule for `dungeon-gen.js`: only the seeded RNG and exact arithmetic (no `Math.hypot/sin/cos`), so browsers and Node agree. Scene creation reuses the map-library pattern (scene in `gmViews`, then `rooms.invoke` of `lighting:*`, `fog:*`, `journal:*` and `services.compendium.spawn`), so it has no state or backup contributor of its own. Map records get `dungeon: recipe` (GM library only); the client tells grid calibration to skip such scenes via bus `gridcal:seen`.

## PWA & reconnect (F-053)

- **Reconnects** are driven by `public/js/core/connection.js` (socket.io's own reconnection
  is off; `raw.io.opts.reconnection = false` stops ours, as roomsecurity does on kick/ban).
  Backoff + jitter rules are pure in `core/reconnect-logic.js`. `io server disconnect`
  (kick, ban, room deleted) is not retried unless `server:shutdown` came first. Wake-ups
  (visibility, bfcache, `resume`, timer gaps), `online` and `navigator.connection` changes
  retry at once or send `pwa:ping` (5 s) to kill a socket that only looks open.
- **Offline requests** (core `socket.js`): until `room:join` succeeded again (`socket.ready`),
  `chat:send`, `dice:roll`, `sheets:update` wait and are sent after the rejoin; pass
  `{ queue: true }` to opt in another request **only if replaying it later is harmless**.
  Everything else fails at once with `Server did not respond (offline)` (`err.code = 'offline'`),
  and `send()` is dropped: never queue live intents (token moves, lasers, strokes).
- **Idempotency keys:** queued requests carry `_rid`. Core `rooms.js` strips it before the
  handler and answers a repeated (room, player, event, `_rid`) with the first ack for 10 min,
  so a resend after a lost ack never posts twice. Handlers need nothing.
- **Resync:** every rejoin re-runs `room:sync`; modules with client-requested data
  (e.g. `journal:pins:get`) may also listen to bus `connection:restored`.
- **Service worker** (`server/modules/pwa/sw.js`, served at `/sw.js`): precaches every file in
  `public/` (content-hash version) and never touches `/api/*`, socket.io traffic, requests
  with `X-Player-Key`/`Authorization`/`Range`, key/token query strings or audio/video.
  Private files therefore must keep going through authenticated `/api` routes (as handouts/audio do).
  Public `/uploads` images are cached (capped). A new version waits until the user clicks
  *Reload* in the banner. **E2E gotcha:** a controlled page bypasses Playwright `page.route`;
  use a fresh context, `serviceWorkers: 'block'`, `?nosw`, or `PWA_SW=off`. Edits to `public/`
  show up after a reload + the update banner (dev: the version is rechecked every 2 s).

## Weather & cinematics (F-054 / F-055)

- **Animated overlays** are uncached board layers (`weather` z 70, `cinematic` z 96) that draw in screen space (`g.setTransform(board.pixelRatio, …)`). Their rAF loops only call `requestRender('<layer id>')` and stop when nothing animates, so an idle board stays at zero frames. Copy this pattern for new animated effects.
- **Time-synced effects without traffic.** Lightning strikes are a pure function of the weather `seed` and server time (`strikesBetween` in `weather-logic.js`). Cinematics are a pure function of `t = (serverNow - startedAt)/1000` (`frameAt` in `cinematic-logic.js`). The server sends one timestamp, and clients measure their offset (`cinematic:time`, or `ctx.state.audio.serverNow`).
- **Audio hooks.** `ctx.state.audio.playLocalSfx(synth, volume)` plays a built-in one-shot on this client only. Weather presets pair ambience through `rooms.invoke('audio:mix:scene' | 'audio:layer:add' | 'audio:layer:remove')` as the GM, and only for the scene the GM is hearing.
- **Cinematic contract.** While one plays, `ctx.state.cinematic.playing` is true, the body has class `cine-on` (chrome hidden by `css/modules/cinematic.css`), and bus `cinematic:playing` fires on start and stop. Modules that move the camera on their own (the stream camera does) should stand down meanwhile.
- **Events.** Weather: `weather:get` (spectator-safe), `weather:set` / `weather:clear` (GM); server to client `weather:state { mapId, weather, now }` to the viewers of that scene. Cinematic: `cinematic:time` / `cinematic:get` (spectator-safe), `cinematic:skip` (viewer), `cinematic:list` / `save` / `remove` / `play` / `stop` (GM); server to client `cinematic:start` (audience), `cinematic:end`, and GM-only `cinematic:library` and `cinematic:status`.

## In-world calendar (F-072)

Module `calendar` (server order 187, room state `calendar`) tracks time **inside the game world**; real-world sessions stay in `schedule`. All maths is the pure `public/js/modules/calendar-logic.js` (server, client, tests): the moment is an integer `now` = minutes since day 0 (first day of year 1; negative allowed), and year / month / weekday / season / sunrise / moon phase / event occurrences are derived. **Never do calendar maths by hand**; use `dateOf`, `toMinutes`, `formatDate`, `occurrences`, `moonPhase`, `sunAt`, `isNight`.

- **Visibility.** Events and timeline entries are `vis: 'gm' | 'all'`; players and spectators get `viewFor(state, { gm: false })` (shared items only, no GM settings) and journal links only when `services.journal.canView` allows. `calendar:get` is spectator read-only. GM-only events reached by an advance go to GMs as `calendar:notice`.
- **Hooks.** `services.calendar.advance(code, minutes, { label })` (trusted; announcements, events, daylight) for travel (F-073); `now/date/format/view`. Client: `ctx.state.calendar`, bus `calendar:changed { view }`. Rests use `sheets:partyRest` through `rooms.invoke` only if it exists.
- **Daylight.** The tint is client layer `calendar-sky` (z 69, uncached, screen space, redraws only when the sky phase changes); it yields to a weather colour grade and to scenes in `settings.indoor`. Mode `lighting` switches `lighting:settings { light: 'dark' | 'bright' }` on outdoor scenes with vision at sunrise/sunset only (stored `lastNight`), so a GM's manual change survives until the next transition.
- **Events (socket, GM unless noted):** `calendar:get` (member, spectator), `calendar:setup { preset, year? }`, `calendar:define { calendar }`, `calendar:set`, `calendar:advance { by? | minutes, applyRest? }`, `calendar:event:save` / `remove`, `calendar:log:add { title, kind?, vis?, entryId?, recap? }` / `update` / `remove`, `calendar:settings`. Server to client: `calendar:state { calendar }` (per viewer), `calendar:notice`. Backup contributor `calendar` (v1, order 82). Optional Discord post per new in-game day: webhook kind `calendar`.

## Overland travel & hexcrawl (F-073)

Module `travel` (server order 190, room state `travel`), client `travel` (World → **Travel**, Shift+O), pure rules + cell geometry `public/js/modules/travel-logic.js` (server, client, tests). Works on hex scenes (axial keys `"q,r"` via `hex-geometry.js`) and square scenes (column,row; 8 neighbours); gridless scenes are refused.

- **Data per scene:** `cells[key] = { t, notes, features: [{ id, text, hidden }], pois: [{ id, name, icon, entryId, hidden, notes }] }` and `parties` (`members: null` = everyone incl. spectators, `at`, `pace`, `explored`, `visited`, `trail`, `votes`, `lost`, `supplies`, `day`, `log`). Prompts (forced march, encounter per watch, navigation, water) are room-level and GM-only.
- **Leak rule:** players/spectators get `playerView` only: cells explored by a party they travel with (terrain, revealed features/POIs, journal links only when `services.journal.canView`), their parties' marker/trail/votes/public log. GM notes, hidden features/POIs, prompts, encounter results, `lost` and other parties never leave the server. Unchanged player views are not re-sent; GM paint diffs go as `travel:cells` to GMs only.
- **Fog sync** (per scene, default on): explored cells are revealed in the scene's fog through `rooms.invoke('fog:op')` (one polygon per hole-free blob from `fogOpsFor`, else one per cell); near fog's op limit it rebuilds with `fogReset` (`fogRebuild`: outer loops, holes re-hidden, islands re-revealed). So the map picture under unexplored cells is protected by the fog player-view pipeline too.
- **Time:** moves cost `milesPerHex / mph` (SRD pace, halved in difficult terrain) and go through `services.calendar.advance` (or an internal `clock` when the calendar is off); watches = 6 equal parts of the day, `watchesCrossed` drives encounter checks (`encounter:random` with the terrain's environment, GM prompt or auto). Camp = supplies (tracked, or `rations-1-day` items through `services.partyinv.execute`), a long rest via `rooms.invoke('calendar:advance', { by: 'long', applyRest: true })` and a journal entry per day (`journal:create`, public events only). CON saves / Survival checks roll from party sheets (`services.sheets.derive`); exhaustion is set with `services.sheets.update`.
- **Events:** `travel:get` (member, spectator), `travel:vote` (party member); GM: `travel:scene`, `paint`, `explore`, `cell`, `feature:save/remove`, `poi:save/remove`, `party:save/remove`, `move`, `prompt`, `forage`, `camp`, `day:start`, `note`, `settings`. Server to client: `travel:state` (per viewer), `travel:cells`, `travel:notice` (GMs). Board: `travel-terrain` z 14 (`cache: 'scene'`), `travel-party` z 31 (`'tokens'`), `travel-tool` z 89 (GM tools, `board:tool` group). Backup contributor `travel` (v1, order 84). `services.travel = { scene, view, partyAt }`.

## Discord webhooks & session scheduling (F-059 / F-047)

**Outbound requests** exist only in module `webhooks` (order 185). Rules for anything that calls out:

- **URL allow-list, not deny-list** (`server/modules/webhooks/url.js`): only `https://discord.com|discordapp.com/api/webhooks/<id>/<token>` (no port, credentials, query, fragment), stored canonical. DNS answers are checked too (`safeLookup` refuses private, loopback, link-local, CGNAT and mapped addresses), no redirects, 8 s timeout, 16 KB response cap. Tests point it at a mock server with `WEBHOOKS_TEST_ORIGIN` (env only, loopback origins only); never call real Discord.
- **Secret at rest:** the URL is AES-256-GCM sealed (accounts' `sealKey/openKey`, AAD = room) with its own key (`WEBHOOKS_SECRET`, else `<dataDir>/webhooks/secret.key`). Clients only ever get `maskWebhook(id)`; the backup contributor (`webhooks`, v1, order 96) exports the event choices only.
- **What is posted** (GM picks; rolls off by default): public rolls (bus `chat:posted`, visibility `public` only), the combat summary (`chat:posted` card `combatlog` → `viewFor(enc, allPlayerIds)`, the intersection of every seat's view), handouts shared with everyone (new emit-only domain event `handouts:sharedAll { roomCode, id, title }`: title only), recap journal entries on the GM's click (`webhooks:post { kind: 'recap', entryId }`; `[x](entry:ID)` links are flattened), schedule announcements/reminders. Every payload has `allowed_mentions: { parse: [] }` and markdown-escaped user text.
- **Delivery:** per-room in-memory queue, batched into messages of up to 10 embeds (`WEBHOOKS_BATCH_MS`), `WEBHOOKS_MIN_GAP_MS` between posts, 429 `retry_after` (body, then header) obeyed without counting as a failure, `X-RateLimit-Remaining: 0` waits for the reset, 5xx/timeouts back off exponentially (item dropped after 4 tries), `WEBHOOKS_MAX_FAILURES` (5) in a row or any 401/403/404 disables the hook and sends GMs `webhooks:notice`. Other modules: `services.webhooks.post(code, kind, embed)` / `wants(code, kind)` / `embeds.*`.

**Scheduling** is module `schedule` (order 186), table `schedule_rooms` (one JSON row per room + `next_wake`). Times are UTC ms + the GM's IANA zone; recurrence (`weekly`/`fortnightly`) keeps the wall-clock time in that zone across DST, and clients format in their own zone. Pure helpers (zones, recurrence, reminders, countdown, `.ics`, Google/Outlook links) are `public/js/modules/schedule-logic.js`. One interval timer (`SCHEDULE_TICK_MS`, 30 s, plus a catch-up tick 1 s after start) wakes rows whose persisted `next_wake` passed, so 24 h / 1 h reminders survive restarts (missed ones: only the most imminent is sent, none after the start). `schedule:get` is spectator read-only (times only, no names). HTTP: `GET /api/rooms/:code/schedule.ics` (member) and `POST /api/schedule/next { seats: [{ code, key }], accountSeats: [{ code, playerId }] }` for the landing page (answers only for valid keys or seats owned by the signed-in account; reads `room_players` without loading rooms). Landing rows carry `data-room` (+ `data-player` in *My tables*); `public/js/modules/schedule-landing.js` decorates them.

## Grid modes: square, hex, gridless (F-035)

Each scene's grid has a `type` (`square` default and for anything missing, `hex-pointy`, `hex-flat`, `none`). **Never do grid maths by hand**: use the shared pure `public/js/modules/hex-geometry.js` (server and client), so a new grid type or a fix lands everywhere. `size` means "one cell = 5 ft" in every mode: square side, hex centre-to-centre distance, gridless px per square. Hex offset = top-left of the bounding box of hex (0, 0); coordinates are axial `{ q, r }`. Token centres snap with `snapTokenCenter(x, y, cells, grid)` (hex: odd sizes on centres, even on corners; `tokenHexes` gives the footprint); several tokens at once with `hexSpawnPositions` (compendium `spawnPositions(..., grid)` picks it on hex). Move groups of on-grid things by `snapDelta(dx, dy, grid)` (lattice vectors). `measure-geometry.js` is type-aware (`measurePath`, `affectedCells` returns `{ q, r }` on hex and `[]` gridless, `snapOrigin`, `snapToCellCenter/Corner/Half`). Draw hex lines with `traceHexGrid(ctx2d, grid, rect)` and clip to the rect. Prefab placements on hex carry `step: 60` (`rot` 0–5) and re-snap token centres. Grid calibration's preview (`ctx.state.gridPreview`) carries `type`. Fog, vision and the dungeon generator do not depend on the grid type.

## Board rendering & layer caching (F-040)

The board only draws when asked, and caches slow-changing layers (details and numbers in `docs/PERF.md`):

- **Bands.** `cache: 'scene' | 'tokens' | true` on a layer puts it in an offscreen *band* with its z-neighbours that have the same value. Bands are copied while panning, stretched while zooming and re-baked when invalidated. Core uses `'scene'` (map, grid, templates, drawings, fog) and `'tokens'` (initiative halo, vision darkness, tokens, layer badges, combat targets, HP/conditions, sheet seals, walls/doors, journal pins). Layers without `cache` draw every frame, as before.
- **Invalidation.** `requestRender()` with no ids redraws everything (always safe). `requestRender('my-layer')` only re-bakes the band holding that layer, plus bands whose layers list it in `deps` (token overlays use `deps: ['tokens']`). Use your layer id on hot paths (pointer moves, animations, live streams) that only change your own layer. A cached layer **must** call one of them whenever its picture changes, or it shows stale content until the next full redraw.
- **Cached layers draw in world space** (or relative to `g.getTransform()` / `g.canvas`) and cull with `board.visibleRect()`, which returns the band's area while baking. Never draw cached content with an identity transform at screen coordinates.
- **Helpers.** `board.drawImage(g, img, x, y, w, h)` draws only the visible part of an image, from mip levels and tiles that the board builds for big images loaded through `board.image()`; pass an array of halved copies for your own offscreen canvases (fog does). `board.sprite(key, w, h, paint)` is a shared LRU of small pre-rendered canvases: put everything that changes the picture, including the device size, into the key, and draw directly while `board.zooming`.
- **Token drags** are sent through `createCoalescer` from `public/js/core/perf-logic.js` (pure helpers, tested in `test/perf.test.js`).
- **Perf HUD:** `?perf=1` on the table URL (module `perf`, dev only). `board.stats`, `board.profile` and `board.caching` back it.

## Party inventory (F-049)

Module `partyinv` (server order 175), room state `partyinv` = `{ settings, items, pending, coins, pendingCoins, log }`. Pure rules (coin math at SRD rates, `splitCoins`, `fairSplitItems`, `encumbrance`, loot parsing, `itemView` redaction) are in `public/js/modules/partyinv-logic.js`. Every change is a list of **effects** (`item`, `edit`, `coins`, `sheetItem`, `sheetCoins`) run by `execute()`: stash effects on a copy, sheet effects turned into sheet ops and validated with `applyOp` on a copy of each sheet, then committed through `services.sheets.update`. Undo = the inverse effects through the same path. `services.partyinv.execute(code, player, effects, { gm, pub })` lets other modules (F-033 rests, shops) move items/coins with logging. Players get `itemView` (hidden items dropped, unidentified ones reduced to the placeholder); log entries and chat cards (type `partyinv`) carry a separate public text or none. SRD items live server-side in `server/modules/partyinv/srd-items.json` (served via `partyinv:srd:search/get`, not shipped to the client). Drag MIME types: `application/x-rollhaven-partyitem` (drop on any `[data-sheet-id]`: party cards, sheet cards, sheet windows) and `application/x-rollhaven-sheetitem` (drop on the stash).

## Rules reference & GM screen (F-028 / F-071)

Server module `rulesref` (order 178) owns `rulesref:*` and `gmscreen:*`; client modules `rulesref` (World → Rules) and `gmscreen` (World → GM screen, GM only). The SRD rules data is `public/js/modules/rulesref-srd.json` (shipped to the browser and precached, so the search works offline); regenerate it only with `scripts/rulesref-srd-build.js` from the official PDF text (see the script header), never by hand: it fails unless every prose block and table is confirmed against the PDF. Sections are `{ id, title, cat, aliases, page, blocks }`, blocks `p` (optional `lead` = bold run-in), `li`, `h`, `table { id, caption, columns, rows }`. Pure helpers (search, `cleanLayout`, `parseRuleArgs`) are in `rulesref-logic.js`.

- **Chat card** type `rulesref`: `{ kind: rule|spell|item|monster, id, title, sub, blocks (clipped), truncated, src }`, public SRD text, so the registered view returns the message and chat's visibility (`public`/`gm`/`self`) decides who gets it. `/rule`, `/condition`, `/spell` are in `services.chatCommands` (`/spell` only if no other module took it).
- **Other compendiums** are optional: spells via `services.spells.all/get`, monsters via `services.compendium.search/get` (GM only), SRD items via `rooms.invoke('partyinv:srd:search' | 'partyinv:srd:get')`.
- **Condition text on hover:** give any element `data-condition="<key>"` (tokenstatus keys) and the rulesref client shows the SRD text (it hides the native `title` meanwhile). `ctx.state.rulesref = { ready, open(idOrQuery), entry(id), conditionText(key) }`; bus `rulesref:open`.
- **GM screen:** room state `gmscreen = { layouts: { [gmPlayerId]: { panels, collapsed, columns } } }` (backup contributor `gmscreen`, players mapped with `ids.player`). Panel ids are the built-ins in `GM_PANELS` or `rule:<sectionId>`. `gmscreen:party` builds the party from `services.sheets.list` (owned by a non-GM) + `services.sheets.derive`, and the tracker from `services.initiative.state` + `services.tokenstatus.get`; pushes go only to GMs that sent `gmscreen:watch { on: true }` (screen visible), batched 250 ms on `sheet:*`, `initiative:changed`, `tokenstatus:changed`. `ctx.state.gmscreen = { pin(sectionId), isPinned(id), open() }`.

## Character sheets v3: spells, builder, level-up, rests (F-063 / F-033)

Rules are pure and shared (server validates, client previews, tests run them):
`sheets-rules.js` (schema + migration), `sheets-build.js` (builder, level-up,
class resources, rests, AC, multiclass), `spells-rules.js` (spell record check,
slot choices, `planCast`). Data is injected, never fetched by the rules:
`server/modules/sheets/data/srd-character.json` (served by `sheets:srd`) and
`server/modules/spells/data/srd-spells.json` (`spells:list` / `spells:get`,
`services.spells`). Both are generated and audited against the SRD 5.1 PDF by
`scripts/sheets-srd-build.js` and `scripts/spells-srd-build.js` (audit JSON next to
the data must say 0 unresolved; add hand fixes to the scripts' fix tables, never edit
the JSON).

- **Schema v3** (`v: 3`): `classes` (authoritative only with 2+ entries; read
  through `classesOf(d)`), `hitDiceSpent` per die (reconciled with the
  `hitDiceUsed` total by `hitDicePools`), `pact` (warlock slots), `concentration`,
  `resources` (`recharge: short | long | none`, `key` ties SRD resources to
  `resourcesFor`), `featureList` (SRD feature text cards), spell rows `srd` /
  `always` / `source`. `normalizeSheet` runs `migrateSheet` (idempotent), so stored
  sheets, imports and backups migrate on read.
- **Server-only randomness:** 4d6-drop-lowest ability rolls (`sheets:rollAbilities`,
  kept per player in memory, one character per set), rolled HP and hit dice go
  through `services.dice`; the builder rules take a `roll(expr)` callback.
- **Big edits:** level-ups and rests apply all their ops in one atomic
  `applyOps(..., { maxOps: 400 })`, not through `sheets:update` (60-op limit).
- **Casting** (`spells:cast`): `canAct` (F-067) first; the combat hand-off
  (`rooms.invoke('combat:attack' | 'combat:save')`) runs before the slot is spent, so a
  refused cast costs nothing. Off-combat spell attacks ask `services.rollAdjusters`
  like `sheets:roll`. Concentration lives on the sheet and on linked tokens
  (`combat:concentrate`); `combat:concentration` events with `spell: null` clear the
  sheet. Chat card type `spell` (public view).
- **Client:** `spells` module (browser, cast dialog, card renderer; key **B**,
  `ctx.state.spells`), `sheets-wizard.js` (builder, level-up, rest dialogs; via
  `ctx.state.sheets.build / levelUp / rest`), floating windows from `sheets-ui.js`
  (`floatWindow`: ui.raise, data-no-board-keys, `aria-label="Close"`, Esc).
  Gotcha: native `Element.append` prints arrays and `null`; these files use a `put()`
  helper that flattens and skips them.

## Side-panel navigation (UX pass)

The side panel is a **section rail** (`#tabs`: *Find*, *Play*, *Map*, *World*,
*Table*) and, above the panels, the **tool chips** of the open section.
Modules still call `ui.tab(id, …)` and `ui.section(tabId, …)`; the pure table
in `public/js/core/nav-logic.js` decides where things land:

- **`TAB_HOME`**: section (`group`), order, label, search keywords and `roles`
  of every known tab. Curated values win over the module's options; a tab
  that is not listed goes to `opts.group` if valid (else *World*), after the
  curated tabs, with the module's `keywords` / `roles`. `roles: ['gm']` hides
  a tab from players even if the module builds it for everyone. **To add a
  tab, pass `{ group, keywords, roles }` or add a `TAB_HOME` line.**
- **`TAB_ALIASES`**: tabs merged into another. `fog` and `vision` both open the
  `visibility` tab (*Fog & Vision*); their sections keep their ids and are
  offset (+100 / +200) so they stack below the host's own (the presets,
  order 5). `ui.activate('fog')` and `ui.tab('fog')` resolve to it; `ui:tab`
  is emitted with the real id (`'visibility'`), and the panel keeps the old
  `.tab-fog` / `.tab-vision` classes for CSS.
- **`SECTION_ROUTES`**: single sections moved to another tab
  (`players/access` → *Access*, `players/backup` + `players/storage` →
  *Backup*, `players/pointer`, `players/weather-prefs`, `players/webhooks` →
  *Settings*). The module keeps writing to `ui.section('players', { id })`.
- Counts in labels (`"Players (3)"`) are shown as a small count, not part of
  the label. Unread/attention uses `ui.badge(tabId, n)`; a section's badge is
  the sum of its tabs'.
- The open tab, the last tab per section and recent palette picks are saved
  in `localStorage` `rollhaven:nav:<room code>`. Modules that react to "my tab
  became visible" listen to bus `ui:tab` (id of the real tab) or check
  `ui.isShowing(id)`.
- **Ctrl+K / ⌘K** opens the palette (a modal `<dialog>`, so board shortcuts
  stand down): every visible tab, every titled section (it scrolls to and
  flashes the section) and every `ui.command` / top-bar action. Give sections
  a meaningful `title`; it is what people search for.
- On the bottom sheet (phones) the rail is a row of the same buttons; in peek
  only that row shows. Collapsing the panel (☰) on desktop keeps the rail.

Scene visibility: the `visibility` module owns the presets at the top of
*Fog & Vision* and the empty-screen help; the rules (presets, defaults,
`emptyReason`) are the pure `public/js/modules/visibility-logic.js`, also used
by `maplibrary` and `dungeon` so every new scene gets the same default:
**walls → vision + remembered fog, hand fog off; a plain image → the room's
"new maps start fogged" setting**. Modules that create scenes with walls
should use `libraryScenePlan` / `planFor` rather than switching fog and
vision themselves.

Invites: the `invite` module owns the one *Invite* dialog (top bar, code chip,
palette, `ui.openInvite('players' | 'seats' | 'spectators')`); seat links come
from `backup:seat:link` (restored seats) or `roomsecurity:seatlink`.

## Touch & mobile (F-015)

The `mobile` client module owns phone/tablet behaviour; feature modules rarely need touch code of their own:

- **Board sessions on touch.** A layer session only receives `move()` after the finger has moved 8 px. When a second finger lands, the board starts two-finger pan + pinch and **cancels** the first finger's session: it calls `session.cancel()` if present (undo the drag: tokens put the token back, draw/fog drop the stroke), else `end()`. Give new drag sessions a `cancel()` when ending them early would leave a stray result. A session with `secondTap(e)` (F-040) instead receives a quick tap of a second finger: the ruler drops a waypoint with it. Only when that finger moves does the gesture become a pinch, and moves from extra fingers never reach the session. `board.cancelGesture()` aborts the gesture in progress (used after a long-press opens a menu).
- **Right-click and double-click** come for free: a long-press on a token dispatches a synthetic `contextmenu` on the canvas (a handler that opens something must call `preventDefault()`, otherwise the long-press falls through to the ping), and a double-tap dispatches `dblclick`. Keyboard-only tool actions should map to Enter (finish), Ctrl+Z (undo) or Esc, which the touch tool bar sends; new board tools should join the `board:tool` exclusive group so its **Pan** button can turn them off.
- **Token menu actions.** The long-press menu is the tokenstatus popover: add buttons on bus `tokenstatus:popover` `{ node, tokenId }` (sheetlink adds Sheet/Rolls, combat adds **Target** and, at the top, the acting token's **quick attacks**: one tap targets that token and rolls). For a token the popover has nothing to show for, combat opens its own small menu (`.cb-target-menu`) with the same attacks and Target.
- **Board-covering cards** must stay out of the way on phones: the gridcal suggestion card is a compact strip at the top that folds to a pill when the board is touched, and its × closes it.
- **Floating windows** that call `ui.raise` become full-screen on phones and close on the back gesture through their close button: give it `aria-label="Close"` / `"Close …"` (or `data-mobile-close`).
- **Performance.** `ctx.state.perf = { tier: 'high'|'mid'|'low', boardDpr, diceDpr, maskScale }`, re-announced on bus `perf:tier`. Expensive renderers should read it (dice3d and lighting do); the board's pixel ratio is capped via `board.setPixelRatioCap(n)`.

## Accessibility (F-023)

Details, checks and known gaps: docs/ACCESSIBILITY.md. Contracts for modules:

- `/js/a11y-boot.js` (classic script in every page's `<head>`) applies the per-browser preferences before first paint: `<html data-contrast data-font data-motion data-palette>` + `--text-scale`, and wraps `matchMedia('(prefers-reduced-motion: reduce)')` so the in-app *Reduce motion* setting reaches every module. `window.rollhavenA11y = { get, set, on }`. Theme variants live in `css/a11y.css`; the UI is sized in rem so the root font size scales it.
- Client module `a11y` loads **first**: `ctx.ui.announce(text, { urgent })` (polite / assertive live regions; chat, rolls after the dice land, turns and token arrivals are announced by it, so the chat log itself is not a live region), `ctx.state.a11y` (`hpColors(frac)`, `tempColor()`, `conditionColor(c)`, `safeColor(c)`, `palette()`), focus in/out handling for every `ui.raise` window, skip links, the Play → **Board list** tab (Shift+B) and Settings → **Accessibility**.
- Server module `a11y` (order 129): per-scene descriptions, `a11y:get` (own scene only, spectators allowed), `a11y:set { mapId?, text }` (GM), `a11y:description` to the scene's viewers, backup contributor `a11y`, follows `map:removed` / `map:duplicated`.
- Pure helpers in `public/js/modules/a11y-logic.js` (coordinates "C5" on square and hex grids, distances, movement steps, HP words, turn announcements, Okabe-Ito palette).
- Tab panels are named by their chip (`tab-btn-<id>` / `tab-panel-<id>`) and start with a visually hidden `h2`, so section titles (`h3`) nest correctly.

## Board keyboard shortcuts

Global: **Ctrl+K / ⌘K** opens the command palette (core `ui.js`, works while typing).
**Declare every key you bind** with `ui.shortcut({ id, keys, label, roles?, tab?, scope? })`
(id named after the owning module, e.g. `handouts-open`): Help lists the registry for the
viewer's role, the palette shows the key next to the tab / command (`ui.command({ …, keys })`),
and a second id taking the same combo for overlapping roles logs `[ui] keyboard shortcut … is
bound more than once` (`ui.shortcutConflicts()`); `test/ux.test.js` scans the client and fails on
a clash. The registry is declarative: modules still handle their own `keydown`. Taken: `Ctrl+K`,
`M`, `T`, `X`, `Shift+X`, `A`, `D`, `L` (GM), `H` (Handouts), `Shift+H` (GM hot-seat; Esc or H exits), `B` (spell browser), `Shift+B` (Board list, F-023), `Shift+E` (end your turn, turn helper F-070), `Shift+O` (Travel, F-073; Esc ends a travel tool), `Delete`.
Board-wide shortcuts (Delete for a token, `M`/`T`/`[ ]` for measure, `X`/Shift+`X` for combat targets, `A` for a quick attack on the token under the cursor (then `1`–`9` in its menu), `H` for Handouts, `Shift+H` for the GM hot-seat view, `D`/`1`–`7`
for draw, `L`/`1`–`6`/`S`/Del/Esc/Enter for the GM wall tool, fog's
Esc/Enter/Backspace/Ctrl+Z, ...) listen on `window`, so they
would also fire while the user works in a sheet window or the side panel.
Every window-level key handler for a board shortcut must start with:

```js
window.addEventListener('keydown', (ev) => {
  if (!ctx.keys.isBoardShortcutAllowed(ev)) return; // typing, a modal dialog, or a no-board-keys container
  ...
}, { capture: true });
```

`isBoardShortcutAllowed(ev)` (in `public/js/core/dom.js`) is false while a text
field or contenteditable has focus, while a modal `<dialog>` is open, and when
the event target or the focused element is inside an element with the
`data-no-board-keys` attribute. The side panel (`#panel`), sheet windows, the
token status popover and the sheetlink quick-roll menu carry it. **Any new
floating window or popover should add `data-no-board-keys`** (and handle its own
Esc). Keys a container handles itself (e.g. Esc to close) are attached to that
container, not to `window`.

## Socket event reference (core features)

| event (client to server) | who | payload |
|---|---|---|
| `room:join` | anyone | `{ code, name, key? }` returns `{ room, me, players, key? }` |
| `room:sync` | member | (none). The server replies with snapshot events. |
| `room:rename` | GM | `{ name }` |
| `map:activate` / `map:rename` / `map:remove` | GM | `{ id, name? }` (`id: null` hides the map) |
| `scene:view` / `scene:move` / `scene:duplicate` / `scene:reorder` | GM | `{ id }` preview; `{ id, playerIds? }` move all or some players; `{ id, name? }`; `{ ids }` (see scenes module) |
| `map:grid` | GM | any of `{ type, enabled, snap, size, color, opacity, offsetX, offsetY }` (`type`: F-035) |
| `token:add` | member | `{ name, color, size, image?, x, y, ownerId? (GM only) }` |
| `token:move` | owner / GM | `{ id, x, y }` |
| `token:update` | owner / GM | `{ id, name?, color?, size?, image?, ownerId? (GM only) }` |
| `token:remove` | owner / GM | `{ id }` |
| `dice:roll` | member | `{ expression, label? }` |
| `chat:send` | member | `{ text }` (`/roll`, `/r`, `/me`, `/help`) |
| `chat:clear` | GM | (none) |

Server to client: `room:presence`, `room:updated`, `map:state`, `map:library`
(GM only), `tokens:state`, `token:added`, `token:moved`, `token:updated`,
`token:removed`, `chat:history`, `chat:message`, `chat:cleared`.

Core also sends `room:deleted { code }` (just before a deleted room disconnects
its sockets) and `server:shutdown { reconnect: true }`. Housekeeping (GM):
`housekeeping:usage`, `housekeeping:sweep`.

HTTP: `POST /api/rooms`, `GET /api/rooms/:code`, `POST /api/rooms/:code/maps`
(GM, multipart `file` + `name`), `POST /api/rooms/:code/token-images`
(member), `GET /api/health`.
