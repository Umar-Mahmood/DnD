// Drawing & annotation (F-010).
//
// Drawings belong to a map (keyed by mapId, so scenes that reuse a map get its
// drawings). They live in their own table because freehand strokes carry many
// points and the number of drawings grows without bound.
//
// Drawing:
//   { id, mapId, ownerId, layer: 'map'|'gm', kind: 'free'|'line'|'rect'|'ellipse'|'text',
//     color, width, fill?, pts: [x0,y0,x1,y1,...], text?, size?, createdAt }
//   pts    free: the stroke (1..2000 points); line/rect/ellipse: two corners / ends;
//          text: the top-left anchor
//   width  stroke width in map pixels; size: text font size in map pixels
//
// Visibility (decided on the server; hidden drawings are never sent):
//   - the GM sees everything;
//   - 'gm' layer drawings are GM-only;
//   - players only receive drawings of the map (scene) they are looking at;
//   - drawings by players (the party) are always visible to players;
//   - GM drawings are sent only when part of them is visible to that player
//     (services.visibility: revealed by fog and, on scenes with vision, in
//     their sight or explored memory, QA O11). 'visibility:changed' (fog
//     edits, vision changes) re-checks this in batches and sends
//     draw:added / draw:removed diffs to each player.
//
// Client -> server
//   draw:get                      -> { mapId, drawings } for the map you are looking at
//   draw:add     { drawings: [...], mapId? }   1..100 (undo restores in batches)
//   draw:remove  { ids: [...] }                owner or GM
//   draw:clear   { mine? }                     player: own drawings; GM: all (or own) on the map in view
//   draw:live    { phase: 'start'|'add'|'end', kind, color, width, fill, layer, pts }
//                in-progress preview, relayed and never stored
// Server -> client
//   draw:state   { mapId, drawings }   on sync
//   draw:added   { drawings }          draw:removed { ids }
//   draw:live    { by, name, ...preview }

import crypto from 'node:crypto';

export const order = 120; // after maps, tokens and fog (110): uses services.fog

export const KINDS = ['free', 'line', 'rect', 'ellipse', 'text'];
export const LAYERS = ['map', 'gm'];
export const LIMITS = Object.freeze({
  mapDrawings: 1500, // per map
  playerDrawings: 300, // per player per map (GMs are only bound by the map limit)
  freePoints: 2000, // per freehand stroke
  mapNumbers: 600000, // coordinates stored per map
  batch: 100, // drawings per draw:add / draw:remove
  batchNumbers: 40000, // coordinates per draw:add
  livePoints: 200, // per draw:live message
  textChars: 300,
  textLines: 8,
  minWidth: 1,
  maxWidth: 80,
  minFont: 8,
  maxFont: 400,
});
const COORD = 100000;
const DEFAULT_COLOR = '#e8c15a';
const ID_RE = /^d_[A-Za-z0-9_-]{8,24}$/;
const FOG_SAMPLES = 32;
const FOG_REFRESH_MS = 120;
const CACHE_MAX = 200;

export function register({ db, rooms, events, services, validate, UserError }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS draw_shapes (
      id         TEXT PRIMARY KEY,
      room_code  TEXT NOT NULL REFERENCES rooms(code) ON DELETE CASCADE,
      map_id     TEXT NOT NULL,   -- '' while no map is shown
      owner_id   TEXT NOT NULL,
      json       TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_draw_shapes_map ON draw_shapes(room_code, map_id);
  `);
  const stmt = {
    byMap: db.prepare('SELECT json FROM draw_shapes WHERE room_code = ? AND map_id = ? ORDER BY rowid'),
    exists: db.prepare('SELECT 1 FROM draw_shapes WHERE id = ?'),
    insert: db.prepare('INSERT INTO draw_shapes (id, room_code, map_id, owner_id, json) VALUES (?, ?, ?, ?, ?)'),
    remove: db.prepare('DELETE FROM draw_shapes WHERE id = ? AND room_code = ?'),
    removeMap: db.prepare('DELETE FROM draw_shapes WHERE room_code = ? AND map_id = ?'),
  };
  const tx = (fn) => {
    db.exec('BEGIN');
    try {
      const out = fn();
      db.exec('COMMIT');
      return out;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  };

  // --------------------------------------------------------------- storage
  // Per-map cache: key -> { items: Map(id -> drawing), numbers }
  const cache = new Map();
  const mapKey = (mapId) => mapId ?? '';
  const cacheKey = (code, mapId) => `${code}\n${mapKey(mapId)}`;

  function load(code, mapId) {
    const key = cacheKey(code, mapId);
    let entry = cache.get(key);
    if (entry) {
      cache.delete(key); // LRU: move to the end
      cache.set(key, entry);
      return entry;
    }
    entry = { items: new Map(), numbers: 0 };
    for (const row of stmt.byMap.all(code, mapKey(mapId))) {
      try {
        const d = JSON.parse(row.json);
        entry.items.set(d.id, d);
        entry.numbers += d.pts.length;
      } catch {
        /* skip a corrupt row rather than lose the whole map */
      }
    }
    cache.set(key, entry);
    while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
    return entry;
  }

  // With scenes (F-009) each player may look at a different map: always ask maps.
  const mainMapId = (code) => rooms.getState(code, 'maps', null)?.activeId ?? null;
  const viewOf = (code, player) => (services.maps?.viewOf ? services.maps.viewOf(code, player) : mainMapId(code)) ?? null;

  // ------------------------------------------------------------ validation
  const coord = (v) => Math.round(validate.clampNumber(v, -COORD, COORD, { field: 'coordinate' }) * 10) / 10;

  function cleanPts(raw, kind) {
    if (!Array.isArray(raw)) throw new UserError('Invalid drawing points');
    const n = raw.length;
    if (n % 2) throw new UserError('Invalid drawing points');
    if (kind === 'free' && (n < 2 || n > LIMITS.freePoints * 2)) throw new UserError(`A stroke has 1 to ${LIMITS.freePoints} points`);
    if (kind === 'text' && n !== 2) throw new UserError('Text needs one anchor point');
    if (['line', 'rect', 'ellipse'].includes(kind) && n !== 4) throw new UserError('Shapes need two points');
    return raw.map(coord);
  }

  function cleanText(value) {
    const s = validate.cleanString(value, { max: LIMITS.textChars, multiline: true, field: 'text' });
    return s.split('\n').slice(0, LIMITS.textLines).join('\n');
  }

  /** Build a stored drawing from client data. Throws UserError on bad input. */
  function normalize(raw, { room, player, mapId }) {
    const data = validate.asObject(raw);
    const isGM = rooms.isGM(player);
    if (!KINDS.includes(data.kind)) throw new UserError(`Drawing kind must be one of: ${KINDS.join(', ')}`);
    let id;
    if (data.id !== undefined) {
      if (typeof data.id !== 'string' || !ID_RE.test(data.id)) throw new UserError('Invalid drawing id');
      id = data.id;
    } else {
      id = `d_${crypto.randomBytes(9).toString('base64url')}`;
    }
    let ownerId = player.id;
    if (isGM && data.ownerId !== undefined && data.ownerId !== null) {
      const wanted = validate.cleanId(data.ownerId, 'owner');
      if (room.players.has(wanted)) ownerId = wanted;
    }
    const d = {
      id,
      mapId,
      ownerId,
      layer: isGM && data.layer === 'gm' ? 'gm' : 'map',
      kind: data.kind,
      color: validate.cleanColor(data.color, DEFAULT_COLOR),
      width: Math.round(validate.clampNumber(data.width ?? 4, LIMITS.minWidth, LIMITS.maxWidth, { field: 'width' }) * 10) / 10,
      pts: cleanPts(data.pts, data.kind),
      createdAt: Date.now(),
    };
    if (d.kind === 'rect' || d.kind === 'ellipse') d.fill = validate.bool(data.fill);
    if (d.kind === 'text') {
      d.text = cleanText(data.text);
      d.size = Math.round(validate.clampNumber(data.size ?? 28, LIMITS.minFont, LIMITS.maxFont, { field: 'text size' }));
    }
    return d;
  }

  // ------------------------------------------------------------ visibility
  /** A handful of points on/in the drawing, for the fog check. */
  function samples(d) {
    const p = d.pts;
    if (d.kind === 'free') {
      const count = p.length / 2;
      const step = Math.max(1, Math.ceil(count / FOG_SAMPLES));
      const out = [];
      for (let i = 0; i < count; i += step) out.push([p[i * 2], p[i * 2 + 1]]);
      out.push([p[p.length - 2], p[p.length - 1]]);
      return out;
    }
    if (d.kind === 'text') {
      // Rough box of the text (the client measures exactly; this only decides "any part revealed").
      const lines = d.text.split('\n');
      const w = Math.max(...lines.map((l) => l.length)) * d.size * 0.55;
      const h = lines.length * d.size * 1.25;
      const [x, y] = p;
      return [[x, y], [x + w, y], [x, y + h], [x + w, y + h], [x + w / 2, y + h / 2]];
    }
    const [x1, y1, x2, y2] = p;
    const out = [];
    const N = 8;
    if (d.kind === 'line') {
      for (let i = 0; i <= N; i++) out.push([x1 + ((x2 - x1) * i) / N, y1 + ((y2 - y1) * i) / N]);
    } else if (d.kind === 'rect') {
      for (let i = 0; i <= N; i++) {
        const t = i / N;
        out.push([x1 + (x2 - x1) * t, y1], [x1 + (x2 - x1) * t, y2], [x1, y1 + (y2 - y1) * t], [x2, y1 + (y2 - y1) * t]);
      }
      out.push([(x1 + x2) / 2, (y1 + y2) / 2]);
    } else {
      const cx = (x1 + x2) / 2;
      const cy = (y1 + y2) / 2;
      const rx = Math.abs(x2 - x1) / 2;
      const ry = Math.abs(y2 - y1) / 2;
      out.push([cx, cy]);
      for (let i = 0; i < 16; i++) out.push([cx + rx * Math.cos((i * Math.PI) / 8), cy + ry * Math.sin((i * Math.PI) / 8)]);
    }
    return out;
  }

  /** May `player` see drawing `d`? THE single visibility rule for this module. */
  function canSee(code, d, player) {
    if (rooms.isGM(player)) return true;
    if (d.layer === 'gm') return false;
    if (d.mapId !== viewOf(code, player)) return false;
    if (d.ownerId === player.id) return true;
    const owner = rooms.getRoom(code)?.players.get(d.ownerId);
    if (owner && owner.role !== 'gm') return true; // the party's own sketches
    if (!d.mapId || !services.visibility) return true;
    return services.visibility.pointVisibleTo(code, d.mapId, player, samples(d), { memory: true });
  }

  /** Is fog or vision on for this map? (Live previews by the GM are kept from players while it is.) */
  function fogOn(code, mapId) {
    return !!services.visibility?.hides(code, mapId);
  }

  // What each player has been sent: code -> Map(playerId -> Set(drawing id)).
  const seen = new Map();
  const seenFor = (code, playerId) => {
    let m = seen.get(code);
    if (!m) seen.set(code, (m = new Map()));
    let s = m.get(playerId);
    if (!s) m.set(playerId, (s = new Set()));
    return s;
  };

  /** Online non-GM players of a room. */
  function onlinePlayers(code) {
    const room = rooms.getRoom(code);
    if (!room) return [];
    const ids = new Set(room.members.values());
    return [...ids].map((id) => room.players.get(id)).filter((p) => p && p.role !== 'gm');
  }

  function snapshotFor(code, player) {
    const mapId = viewOf(code, player);
    const drawings = [...load(code, mapId).items.values()].filter((d) => canSee(code, d, player));
    if (!rooms.isGM(player)) {
      const s = seenFor(code, player.id);
      s.clear();
      for (const d of drawings) s.add(d.id);
    }
    return { mapId, drawings };
  }

  function announceAdded(code, list) {
    if (!list.length) return;
    rooms.emitToGM(code, 'draw:added', { drawings: list });
    for (const p of onlinePlayers(code)) {
      const visible = list.filter((d) => canSee(code, d, p));
      if (!visible.length) continue;
      const s = seenFor(code, p.id);
      for (const d of visible) s.add(d.id);
      rooms.emitToPlayer(code, p.id, 'draw:added', { drawings: visible });
    }
  }

  function announceRemoved(code, mapId, ids) {
    if (!ids.length) return;
    // GMs and the players on that scene (ids carry no content, so no fog filtering is needed).
    if (services.maps?.emitToMap) services.maps.emitToMap(code, mapId, 'draw:removed', { ids });
    else rooms.emit(code, 'draw:removed', { ids });
    for (const s of seen.get(code)?.values() ?? []) for (const id of ids) s.delete(id);
  }

  /** Re-check visibility for the players (after fog / vision changes) and send the differences. */
  function refresh(code, playerIds = null) {
    for (const p of onlinePlayers(code)) {
      if (playerIds && !playerIds.has(p.id)) continue;
      const items = [...load(code, viewOf(code, p)).items.values()];
      const s = seenFor(code, p.id);
      const visible = items.filter((d) => canSee(code, d, p));
      const ids = new Set(visible.map((d) => d.id));
      const added = visible.filter((d) => !s.has(d.id));
      const gone = [...s].filter((id) => !ids.has(id));
      s.clear();
      for (const id of ids) s.add(id);
      if (added.length) rooms.emitToPlayer(code, p.id, 'draw:added', { drawings: added });
      if (gone.length) rooms.emitToPlayer(code, p.id, 'draw:removed', { ids: gone });
    }
  }

  // code -> { timer, players: Set | null (= all) }: fog ops arrive in bursts while
  // brushing, vision changes with every step of a token drag.
  const pending = new Map();
  events.on('room:deleted', ({ roomCode }) => {
    for (const k of cache.keys()) if (k.startsWith(`${roomCode}\n`)) cache.delete(k);
    seen.delete(roomCode);
    clearTimeout(pending.get(roomCode)?.timer);
    pending.delete(roomCode);
  });
  function scheduleRefresh(code, playerIds = null) {
    const job = pending.get(code);
    if (job) {
      if (job.players && playerIds) for (const id of playerIds) job.players.add(id);
      else job.players = null;
      return;
    }
    const next = { players: playerIds ? new Set(playerIds) : null };
    next.timer = setTimeout(() => {
      pending.delete(code);
      if (rooms.getRoom(code)) refresh(code, next.players);
    }, FOG_REFRESH_MS);
    next.timer.unref?.();
    pending.set(code, next);
  }
  /** Only GM drawings on that scene can change visibility (party drawings are always shown). */
  function hasGMDrawings(code, mapId) {
    if (!mapId) return true;
    const room = rooms.getRoom(code);
    for (const d of load(code, mapId).items.values()) {
      const owner = room?.players.get(d.ownerId);
      if (d.layer !== 'gm' && (!owner || owner.role === 'gm')) return true;
    }
    return false;
  }

  // ---------------------------------------------------------------- hooks
  rooms.onSync(({ socket, room, player }) => socket.emit('draw:state', snapshotFor(room.code, player)));

  rooms.onLeave(({ room, player }) => {
    rooms.emit(room.code, 'draw:live', { by: player.id, phase: 'end' });
    seen.get(room.code)?.delete(player.id);
  });

  events.on('visibility:changed', ({ roomCode, mapId, playerIds }) => {
    if (hasGMDrawings(roomCode, mapId)) scheduleRefresh(roomCode, playerIds);
  });

  events.on('map:removed', ({ roomCode, mapId }) => {
    stmt.removeMap.run(roomCode, mapKey(mapId));
    cache.delete(cacheKey(roomCode, mapId));
  });

  // Scenes: a duplicated scene gets copies of its drawings (new ids, same owners).
  // The copy is private to the GM at first; players get it when moved there (re-sync).
  events.on('map:duplicated', ({ roomCode, fromId, toId }) => {
    const src = [...load(roomCode, fromId).items.values()];
    if (!src.length) return;
    const entry = load(roomCode, toId);
    const copies = src.map((d) => ({ ...structuredClone(d), id: `d_${crypto.randomBytes(9).toString('base64url')}`, mapId: toId }));
    tx(() => {
      for (const d of copies) stmt.insert.run(d.id, roomCode, mapKey(toId), d.ownerId, JSON.stringify(d));
    });
    for (const d of copies) {
      entry.items.set(d.id, d);
      entry.numbers += d.pts.length;
    }
    rooms.emitToGM(roomCode, 'draw:added', { drawings: copies });
  });

  // --------------------------------------------------------------- events
  rooms.on('draw:get', { rate: 6 }, ({ room, player }) => snapshotFor(room.code, player));

  rooms.on('draw:add', { rate: 8 }, ({ room, player, data }) => {
    const mapId = viewOf(room.code, player);
    if ('mapId' in data && (data.mapId ?? null) !== mapId) throw new UserError('The map has changed — try again');
    const raw = data.drawings;
    if (!Array.isArray(raw) || raw.length < 1 || raw.length > LIMITS.batch) {
      throw new UserError(`Send 1 to ${LIMITS.batch} drawings at a time`);
    }
    const list = raw.map((d) => normalize(d, { room, player, mapId }));
    const numbers = list.reduce((n, d) => n + d.pts.length, 0);
    if (numbers > LIMITS.batchNumbers) throw new UserError('That is too much to draw at once');

    const entry = load(room.code, mapId);
    if (entry.items.size + list.length > LIMITS.mapDrawings) {
      throw new UserError(`This map is full of drawings (max ${LIMITS.mapDrawings}) — clear some first`);
    }
    if (entry.numbers + numbers > LIMITS.mapNumbers) throw new UserError('This map is full of drawings — clear some first');
    if (!rooms.isGM(player)) {
      let mine = 0;
      for (const d of entry.items.values()) if (d.ownerId === player.id) mine++;
      if (mine + list.length > LIMITS.playerDrawings) {
        throw new UserError(`You can have at most ${LIMITS.playerDrawings} drawings on a map — erase some first`);
      }
    }
    const ids = new Set();
    for (const d of list) {
      if (ids.has(d.id) || entry.items.has(d.id) || stmt.exists.get(d.id)) throw new UserError('That drawing already exists');
      ids.add(d.id);
    }

    tx(() => {
      for (const d of list) stmt.insert.run(d.id, room.code, mapKey(mapId), d.ownerId, JSON.stringify(d));
    });
    for (const d of list) {
      entry.items.set(d.id, d);
      entry.numbers += d.pts.length;
    }
    announceAdded(room.code, list);
    return { ids: list.map((d) => d.id) };
  });

  rooms.on('draw:remove', { rate: 10 }, ({ room, player, data }) => {
    const raw = data.ids;
    if (!Array.isArray(raw) || raw.length < 1 || raw.length > LIMITS.batch) {
      throw new UserError(`Send 1 to ${LIMITS.batch} drawings at a time`);
    }
    const wanted = new Set(raw.map((id) => validate.cleanId(id, 'drawing id')));
    // Drawings can only be removed on the map you are looking at.
    const entry = load(room.code, viewOf(room.code, player));
    const found = [...wanted].map((id) => entry.items.get(id)).filter(Boolean);
    const isGM = rooms.isGM(player);
    if (found.some((d) => !isGM && d.ownerId !== player.id)) {
      throw new UserError('You can only erase your own drawings', 403);
    }
    removeAll(room.code, entry, found);
    return { removed: found.length };
  });

  rooms.on('draw:clear', { rate: 2 }, ({ room, player, data }) => {
    const onlyMine = !rooms.isGM(player) || validate.bool(data.mine);
    const entry = load(room.code, viewOf(room.code, player));
    const found = [...entry.items.values()].filter((d) => !onlyMine || d.ownerId === player.id);
    removeAll(room.code, entry, found);
    return { removed: found.length };
  });

  function removeAll(code, entry, list) {
    if (!list.length) return;
    tx(() => {
      for (const d of list) stmt.remove.run(d.id, code);
    });
    for (const d of list) {
      entry.items.delete(d.id);
      entry.numbers -= d.pts.length;
    }
    announceRemoved(code, list[0].mapId ?? null, list.map((d) => d.id));
  }

  // Live previews while a stroke or shape is being drawn. Never stored.
  rooms.on('draw:live', { rate: 30 }, ({ socket, room, player, data }) => {
    const phase = ['start', 'add', 'end'].includes(data.phase) ? data.phase : null;
    if (!phase) throw new UserError('Invalid phase');
    const isGM = rooms.isGM(player);
    const layer = isGM && data.layer === 'gm' ? 'gm' : 'map';
    const mapId = viewOf(room.code, player);
    const out = { by: player.id, name: player.name, phase };
    if (phase !== 'end') {
      if (!KINDS.includes(data.kind) || data.kind === 'text') throw new UserError('Invalid drawing kind');
      const pts = data.pts;
      if (!Array.isArray(pts) || pts.length % 2 || pts.length > LIMITS.livePoints * 2) throw new UserError('Invalid points');
      Object.assign(out, {
        kind: data.kind,
        layer,
        color: validate.cleanColor(data.color, DEFAULT_COLOR),
        width: validate.clampNumber(data.width ?? 4, LIMITS.minWidth, LIMITS.maxWidth, { field: 'width' }),
        fill: validate.bool(data.fill),
        pts: pts.map(coord),
        mapId,
      });
    }
    // GM sketches on the GM layer or on a fogged map could reveal hidden things: GMs only.
    const gmOnly = layer === 'gm' || (isGM && fogOn(room.code, mapId));
    if (gmOnly) socket.to(`${room.code}:gm`).emit('draw:live', out);
    else if (services.maps?.emitToMap) services.maps.emitToMap(room.code, mapId, 'draw:live', out, { sender: socket });
    else socket.to(room.code).emit('draw:live', out);
    return {};
  });

  // For later modules (e.g. scenes, journal snapshots).
  services.draw = {
    /** Drawings on a map (default: the active map), GM view. */
    list: (code, mapId = mainMapId(code)) => [...load(code, mapId).items.values()].map((d) => structuredClone(d)),
    canSee,
    refresh: (code) => scheduleRefresh(code),
  };
}
