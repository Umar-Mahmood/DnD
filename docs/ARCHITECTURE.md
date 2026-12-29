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
  modules/
    rooms/  maps/  tokens/  dice/  chat/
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
   reconnects, steps 2 and 4 run again automatically.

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
| `log`, `config`, `module` | logger, `{ dataDir, root }`, your module name |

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
```

Use room state (`getState`/`mutate`) for small and medium per-room documents
such as the map list, grid and tokens. Give a module its own table when the
data grows without bound or needs queries. Chat history is an example.

## Client modules

Each client module is `public/js/modules/<name>.js` exporting `init(ctx)`
(sync or async). To load it, add its name to `public/js/modules/index.json`.
Tabs are sorted by their `order` option, not by load order.

`ctx` contains:

| key | what |
|-----|------|
| `socket` | `request(event, data)` returns a Promise of the ack and rejects with `Error(message)`. `send(event, data)` is fire-and-forget. `on(event, fn)` returns an unsubscribe function. |
| `bus` | Client event bus: `on`, `once`, `emit`. Core events: `room:joined`, `room:presence`, `room:updated`, `board:view`, `board:click`, `board:image`, `ui:tab`. Module events: `map:changed`, `token:selected`, `chat:message`, `chat:send` (post text through chat). |
| `ui` | `tab(id, {label, order, icon})`, `section(tabId, {id, order, grow, title})`, `action({...})` (top-bar button), `toast(msg, {type})`, `field(label, control, hint)`, `stylesheet(href)`, `clear(node)`, `raise(node)` (bring a floating window to the front: one stacking order shared by all modules, z 40–800). |
| `board` | Canvas: `addLayer({ id, z, draw(g, board), pointerDown(e) -> {move, end} \| null })`, `requestRender()`, `toWorld`, `toScreen`, `fit`, `fitContent`, `centerOn`, `zoomAt`, `visibleRect()`, `image(url)`, `view`, `bounds`. Layers draw in world coordinates (map pixels). Current z values: map 0, grid 10, tokens 20 (vision darkness 16, walls/door icons 27, wall tool 88). |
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
  for interactive streams such as `token:move`.
- **Tests.** Each module adds node:test coverage, and `npm test` must stay
  green.
- **Backups.** A module that keeps per-room data registers a backup
  contributor (see *Campaign backup* below), so export/import keeps it.
- **Core changes** should be minimal. Mention them in your report and in
  `docs/CHANGELOG.md`.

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
- **Geometry** (ray casting over a uniform grid, point-in-polygon, movement
  blocking, explored rasters) is the pure module
  `public/js/modules/lighting-geometry.js`, shared by server, client and tests.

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
                       // initiative 70, encounter 75, journal 80, lighting 85, chat 95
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

## Board keyboard shortcuts

Board-wide shortcuts (Delete for a token, `M`/`T`/`[ ]` for measure, `D`/`1`–`7`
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
| `map:grid` | GM | any of `{ enabled, snap, size, color, opacity, offsetX, offsetY }` |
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

HTTP: `POST /api/rooms`, `GET /api/rooms/:code`, `POST /api/rooms/:code/maps`
(GM, multipart `file` + `name`), `POST /api/rooms/:code/token-images`
(member), `GET /api/health`.
