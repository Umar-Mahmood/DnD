// Fog of war (manual reveal), per map.
//
// State (rooms ns "fog"):
//   { defaultEnabled, maps: { [mapId]: { enabled, ops: [...], rev, w, h, view: { url, rev, valid } | null } } }
//   ops   ordered reveal/hide operations (see geometry.js); later ones win
//   rev   bumped on every change to `ops`
//   w, h  map image size (reported by the GM client) so players can draw the fog before any image loads
//   view  the "player view": a copy of the map image with the fogged areas painted
//         solid, rendered by a GM client and uploaded here. Huge maps are sent
//         downscaled ({ w, h } = the real map size; players get them on map:state
//         `active.w/h` and stretch the image back).
//
// No leakage to players:
//   - While fog is on, players never receive the real map URL. The maps module
//     asks `services.maps.playerViews` (we register one) and players get the
//     player-view image instead, which only contains revealed pixels.
//   - A player view is only served while it is "safe": after a hide, undo of a
//     reveal or reset it may show areas that are now fogged, so it is withdrawn
//     (players see no image) until a GM client uploads a fresh one. Reveals keep
//     the old view (it shows less than allowed, never more).
//   - Tokens whose centre lies in fog are not sent to players at all (token
//     visibility filter in the tokens module). Party tokens (owned by a player)
//     are always visible; the GM sees everything.
//
// Events (client -> server):
//   fog:get                          (member)  -> { fog } for the active map
//   fog:op      { mapId, op }        (GM)      append a reveal/hide operation
//   fog:undo    { mapId }            (GM)      remove the last operation
//   fog:reset   { mapId }            (GM)      fog everything again
//   fog:revealAll { mapId }          (GM)
//   fog:enable  { mapId, enabled }   (GM)      per-map toggle
//   fog:settings { defaultEnabled }  (GM)      do maps without fog settings start fogged?
//   fog:dims    { mapId, w, h }      (GM)      map image size
// Server -> client: fog:state (full), fog:op (incremental), fog:meta (GM: player view status)
// HTTP: POST /api/rooms/:code/fog/view (GM, multipart file + mapId + rev [+ w, h])

import { isRevealed } from './geometry.js';

export const order = 110; // after maps and tokens: we hook into their services

const NS = 'fog';
const INITIAL = { defaultEnabled: true, maps: {} };
const COORD = 100000;
const MAX_OPS = 800;
const MAX_TOTAL_POINTS = 120000; // numbers across all ops of one map
const MAX_POLY_POINTS = 300;
const MAX_BRUSH_POINTS = 1500;
const MAX_VIEW_BYTES = 30 * 1024 * 1024;

export function register({ app, rooms, uploads, events, services, validate, UserError, log, httpRateLimit }) {
  // ------------------------------------------------------------------ state
  const room = (code) => rooms.getState(code, NS, null) ?? INITIAL;
  // The scene a player is looking at (F-009 scenes); without a player: the players' main scene.
  const activeMapId = (code, player) => services.maps?.viewOf?.(code, player) ?? rooms.getState(code, 'maps', null)?.activeId ?? null;
  const mapExists = (code, mapId) => !!rooms.getState(code, 'maps', null)?.maps?.some((m) => m.id === mapId);

  const newRecord = (code) => ({ enabled: room(code).defaultEnabled !== false, ops: [], rev: 0, w: 0, h: 0, view: null });
  /** Read-only view of a map's fog (a default record when none exists yet). */
  const record = (code, mapId) => room(code).maps?.[mapId] ?? newRecord(code);
  /** Mutate (and create) a map's fog record. */
  function update(code, mapId, fn) {
    let result;
    rooms.mutate(code, NS, INITIAL, (s) => {
      s.maps ??= {};
      s.maps[mapId] ??= newRecord(code);
      result = fn(s.maps[mapId]);
    });
    return result;
  }

  const requireMap = (code, id) => {
    const mapId = validate.cleanId(id, 'map id');
    if (!mapExists(code, mapId)) throw new UserError('Map not found', 404);
    return mapId;
  };

  // --------------------------------------------------------------- payloads
  const totalPoints = (ops) => ops.reduce((n, op) => n + (op.pts?.length ?? 4), 0);
  const coord = (v, field) => Math.round(validate.clampNumber(v, -COORD, COORD, { field }) * 10) / 10;

  function cleanPoints(raw, min, max) {
    if (!Array.isArray(raw) || raw.length % 2 || raw.length < min * 2) throw new UserError('Invalid shape');
    if (raw.length > max * 2) throw new UserError('Shape has too many points');
    return raw.map((v) => coord(v, 'point'));
  }

  function cleanOp(raw) {
    const op = validate.asObject(raw);
    if (op.m !== 'r' && op.m !== 'h') throw new UserError('Invalid fog mode');
    switch (op.t) {
      case 'rect': {
        let x = coord(op.x, 'x');
        let y = coord(op.y, 'y');
        let w = validate.clampNumber(op.w, -2 * COORD, 2 * COORD, { field: 'width' });
        let h = validate.clampNumber(op.h, -2 * COORD, 2 * COORD, { field: 'height' });
        if (w < 0) [x, w] = [x + w, -w];
        if (h < 0) [y, h] = [y + h, -h];
        if (w < 1 || h < 1) throw new UserError('Rectangle is too small');
        return { t: 'rect', m: op.m, x, y, w: Math.round(w * 10) / 10, h: Math.round(h * 10) / 10 };
      }
      case 'poly':
        return { t: 'poly', m: op.m, pts: cleanPoints(op.pts, 3, MAX_POLY_POINTS) };
      case 'brush':
        return {
          t: 'brush',
          m: op.m,
          r: Math.round(validate.clampNumber(op.r, 2, 2000, { field: 'brush size' })),
          pts: cleanPoints(op.pts, 1, MAX_BRUSH_POINTS),
        };
      default:
        throw new UserError('Unknown fog tool');
    }
  }

  // ------------------------------------------------------------ projections
  function stateFor(code, mapId, isGM) {
    if (!mapId) return { mapId: null, enabled: false, ops: [], rev: 0, w: 0, h: 0 };
    const rec = record(code, mapId);
    const out = { mapId, enabled: !!rec.enabled, ops: rec.enabled || isGM ? rec.ops : [], rev: rec.rev, w: rec.w, h: rec.h };
    if (isGM) Object.assign(out, meta(code, mapId), { defaultEnabled: room(code).defaultEnabled !== false });
    return out;
  }

  function meta(code, mapId) {
    const rec = record(code, mapId);
    return { mapId, rev: rec.rev, viewRev: rec.view?.rev ?? -1, viewValid: !!rec.view?.valid };
  }

  /** Send to the GM always, and to players only when the map is the active one. */
  function send(code, mapId, event, forGM, forPlayers) {
    rooms.emitToGM(code, event, forGM);
    if (forPlayers === undefined) return;
    if (services.maps?.emitToMap) services.maps.emitToMap(code, mapId, event, forPlayers, { gms: 'none' });
    else if (mapId === activeMapId(code)) rooms.io.to(code).except(`${code}:gm`).emit(event, forPlayers);
  }

  function broadcastState(code, mapId) {
    send(code, mapId, 'fog:state', stateFor(code, mapId, true), stateFor(code, mapId, false));
  }

  /** After a fog change: refresh token visibility and (if needed) the players' map image. */
  function changed(code, mapId, { mapRefresh = false } = {}) {
    services.tokens?.refresh?.(code);
    if (mapRefresh) services.maps?.refresh?.(code); // players may be on any scene
    events.emit('fog:changed', { roomCode: code, mapId }); // e.g. the draw module re-checks what players may see
  }

  /** Withdraw the player view (it may now show areas that are fogged). */
  const invalidate = (rec) => {
    if (!rec.view?.valid) return false;
    rec.view.valid = false;
    return true;
  };

  // ------------------------------------------------------------------ hooks
  // Players get the player-view image instead of the real map while fog is on.
  services.maps?.playerViews?.push((code, map) => {
    const rec = record(code, map.id);
    if (!rec.enabled) return map;
    const view = rec.view?.valid ? rec.view : null;
    const out = { ...map, url: view ? view.url : null, fogged: true };
    // A downscaled view (huge maps) is stretched back to the map's real size.
    if (view?.w && view?.h) Object.assign(out, { w: view.w, h: view.h });
    return out;
  });

  // Hide tokens standing in fog from players (the GM and owners always see them).
  services.tokens?.addVisibilityFilter?.((code, token) => {
    if (!token.mapId) return true;
    const rec = room(code).maps?.[token.mapId];
    const enabled = rec ? rec.enabled : room(code).defaultEnabled !== false;
    if (!enabled) return true;
    const owner = token.ownerId ? rooms.getRoom(code)?.players.get(token.ownerId) : null;
    if (owner && owner.role !== 'gm') return true; // party members are always known
    return isRevealed(rec?.ops ?? [], token.x, token.y);
  });

  if (!services.maps?.playerViews || !services.tokens?.addVisibilityFilter) {
    log.warn?.('[fog] maps/tokens hooks missing: fog cannot hide map pixels or tokens from players');
  }

  // ----------------------------------------------------------------- events
  rooms.on('fog:get', { rate: 6 }, ({ room: r, player }) => ({ fog: stateFor(r.code, activeMapId(r.code, player), player.role === 'gm') }));

  rooms.on('fog:op', { gm: true, rate: 25 }, ({ room: r, data }) => {
    const mapId = requireMap(r.code, data.mapId);
    const op = cleanOp(data.op);
    const rec = record(r.code, mapId);
    if (rec.ops.length >= MAX_OPS || totalPoints(rec.ops) + (op.pts?.length ?? 4) > MAX_TOTAL_POINTS) {
      throw new UserError('The fog is too detailed. Use Reveal all or Reset, then continue.');
    }
    let withdrawn = false;
    const rev = update(r.code, mapId, (f) => {
      f.ops.push(op);
      f.rev += 1;
      if (op.m === 'h') withdrawn = invalidate(f);
      return f.rev;
    });
    const msg = { mapId, op, rev };
    send(r.code, mapId, 'fog:op', msg, record(r.code, mapId).enabled ? msg : undefined);
    rooms.emitToGM(r.code, 'fog:meta', meta(r.code, mapId));
    changed(r.code, mapId, { mapRefresh: withdrawn });
    return { rev };
  });

  rooms.on('fog:undo', { gm: true, rate: 10 }, ({ room: r, data }) => {
    const mapId = requireMap(r.code, data.mapId);
    if (!record(r.code, mapId).ops.length) throw new UserError('Nothing to undo');
    let withdrawn = false;
    update(r.code, mapId, (f) => {
      const op = f.ops.pop();
      f.rev += 1;
      if (op.m === 'r') withdrawn = invalidate(f);
    });
    broadcastState(r.code, mapId);
    changed(r.code, mapId, { mapRefresh: withdrawn });
  });

  rooms.on('fog:reset', { gm: true, rate: 4 }, ({ room: r, data }) => {
    const mapId = requireMap(r.code, data.mapId);
    let withdrawn = false;
    update(r.code, mapId, (f) => {
      f.ops = [];
      f.rev += 1;
      withdrawn = invalidate(f);
    });
    broadcastState(r.code, mapId);
    changed(r.code, mapId, { mapRefresh: withdrawn });
  });

  rooms.on('fog:revealAll', { gm: true, rate: 4 }, ({ room: r, data }) => {
    const mapId = requireMap(r.code, data.mapId);
    update(r.code, mapId, (f) => {
      f.ops = [{ t: 'all', m: 'r' }];
      f.rev += 1;
    });
    broadcastState(r.code, mapId);
    changed(r.code, mapId);
  });

  rooms.on('fog:enable', { gm: true, rate: 4 }, ({ room: r, data }) => {
    const mapId = requireMap(r.code, data.mapId);
    const enabled = validate.bool(data.enabled);
    // `rev` tracks the operations only, and the player view's validity is kept
    // up to date by every operation, so toggling needs no other bookkeeping.
    update(r.code, mapId, (f) => {
      f.enabled = enabled;
    });
    broadcastState(r.code, mapId);
    changed(r.code, mapId, { mapRefresh: true });
    return { enabled };
  });

  rooms.on('fog:settings', { gm: true, rate: 4 }, ({ room: r, data }) => {
    const defaultEnabled = validate.bool(data.defaultEnabled);
    rooms.mutate(r.code, NS, INITIAL, (s) => {
      s.defaultEnabled = defaultEnabled;
    });
    // Scenes without a fog record yet follow the default (any scene may be in use).
    const scenes = rooms.getState(r.code, 'maps', null)?.maps ?? [];
    const affected = scenes.filter((m) => !room(r.code).maps?.[m.id]).map((m) => m.id);
    for (const mapId of affected) broadcastState(r.code, mapId);
    if (affected.length) changed(r.code, affected[0], { mapRefresh: true });
    return { defaultEnabled };
  });

  rooms.on('fog:dims', { gm: true, rate: 4 }, ({ room: r, data }) => {
    const mapId = requireMap(r.code, data.mapId);
    const w = validate.clampInt(data.w, 1, 30000, { field: 'width' });
    const h = validate.clampInt(data.h, 1, 30000, { field: 'height' });
    const rec = record(r.code, mapId);
    if (rec.w === w && rec.h === h) return;
    update(r.code, mapId, (f) => {
      f.w = w;
      f.h = h;
    });
    broadcastState(r.code, mapId);
  });

  // ------------------------------------------------------ player view image
  // Per room. The GM client debounces renders (600 ms) and retries after a 429.
  const viewLimit = httpRateLimit({ name: 'fog-view', key: 'room', windowMs: 60_000, max: 30, message: 'Fog view updates are too frequent, retrying shortly' });
  app.post(
    '/api/rooms/:code/fog/view',
    rooms.httpAuth({ gm: true }),
    viewLimit,
    uploads.single({ field: 'file', maxBytes: MAX_VIEW_BYTES }),
    async (req, res) => {
      const code = req.room.code;
      const mapId = requireMap(code, req.body?.mapId);
      const rev = validate.clampInt(req.body?.rev, 0, Number.MAX_SAFE_INTEGER, { field: 'revision' });
      // Optional real map size: the GM uploads a downscaled view for huge maps.
      const dim = (v) => (v === undefined || v === '' ? 0 : validate.clampInt(v, 1, 30000, { field: 'size' }));
      const vw = dim(req.body?.w);
      const vh = dim(req.body?.h);
      const isCurrent = () => {
        const rec = record(code, mapId);
        return rec.enabled && rec.rev === rev && !(rec.view?.valid && rec.view.rev === rev);
      };
      // Another GM tab may already have uploaded this revision, or the fog moved on.
      if (!isCurrent()) return res.json({ ok: true, stale: true });
      const { url } = await uploads.saveImage(req.file);
      if (!isCurrent()) {
        await uploads.remove(url);
        return res.json({ ok: true, stale: true });
      }
      const old = record(code, mapId).view?.url;
      update(code, mapId, (f) => {
        f.view = vw && vh ? { url, rev, valid: true, w: vw, h: vh } : { url, rev, valid: true };
      });
      rooms.flushRoom(req.room);
      if (old && old !== url) await uploads.remove(old);
      rooms.emitToGM(code, 'fog:meta', meta(code, mapId));
      changed(code, mapId, { mapRefresh: true });
      res.status(201).json({ ok: true, rev });
    }
  );

  // ------------------------------------------------------------- lifecycle
  events.on('map:removed', ({ roomCode, mapId }) => {
    const rec = room(roomCode).maps?.[mapId];
    if (!rec) return;
    rooms.mutate(roomCode, NS, INITIAL, (s) => {
      delete s.maps[mapId];
    });
    if (rec.view?.url) uploads.remove(rec.view.url).catch(() => {});
  });

  rooms.onSync(({ socket, room: r, player }) => {
    socket.emit('fog:state', stateFor(r.code, activeMapId(r.code, player), player.role === 'gm'));
  });

  services.fog = {
    /** Is the point (x, y) of map `mapId` visible to players? */
    isRevealed: (code, mapId, x, y) => {
      const rec = record(code, mapId);
      return !rec.enabled || isRevealed(rec.ops, x, y);
    },
    state: (code, mapId) => structuredClone(record(code, mapId)),
  };
}
