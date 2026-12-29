// Token vision, walls & doors (F-045) and party vision sharing (F-060).
//
// State (rooms ns "lighting"):
//   {
//     maps:   { [mapId]: { enabled, light: 'bright'|'dark', explore, party, walls: [Wall], rev, w, h } },
//     tokens: { [tokenId]: { enabled: bool|null, range, darkvision: number|null, blindsight, truesight, share } }
//   }
//   Wall: see public/js/modules/lighting-geometry.js. `rev` bumps on every wall/door change.
//   Token vision distances are in feet; enabled null = auto (player-owned tokens see),
//   darkvision null = auto (from the linked sheet's species, else 0). range 0 = unlimited.
//   Explored memory lives in table lighting_explored (one row per map and player).
//
// Hidden information (the server is the authority):
//   - Walls are GM data. A player only receives walls their party's vision has
//     touched ("known" walls, persisted with the explored memory), which is
//     exactly what the client needs to draw the same polygons as the server.
//     Secret doors look like plain walls; locked doors look closed.
//   - On a scene with vision on, a token is sent to a player only when it is
//     inside the visibility polygon of one of that player's vision sources
//     (own tokens + tokens sharing vision + the party with "party vision"). This
//     is a plain token visibility filter, so the owner always sees their own
//     token and manual fog / GM layer / scenes filters still apply (all must allow).
//   - Invisible tokens (tokenstatus condition) are only seen by sources with
//     truesight/blindsight in range; blinded tokens have no sight (blindsight still works).
//   - Players cannot move tokens through movement-blocking walls or closed doors
//     (server move guard on the straight path), and may only open/close
//     unlocked, known doors next to one of their tokens.
//
// Events (client -> server):
//   lighting:get                                  (member) -> { gm } | { view }
//   lighting:walls:add    { mapId, walls[] }      (GM) -> { ids }
//   lighting:walls:update { mapId, walls[] }      (GM) each { id, x1?, y1?, x2?, y2?, t?, s? }
//   lighting:walls:remove { mapId, ids[] }        (GM)
//   lighting:walls:split  { mapId, id, x, y }     (GM) -> { ids }
//   lighting:walls:clear  { mapId }               (GM)
//   lighting:door         { mapId, id, state? }   (GM: any state; player: toggle open/closed)
//   lighting:settings     { mapId, enabled?, light?, explore?, party? } (GM)
//   lighting:token        { id, enabled?, range?, darkvision?, blindsight?, truesight?, share? }
//                                                 (GM; the owner may set `share` only)
//   lighting:explored:reset { mapId, playerId? }  (GM)
//   lighting:viewas       { playerId }            (GM) -> { view, tokenIds } exactly what that player gets
//   lighting:dims         { mapId, w, h }         (GM) map image size (explored memory is clipped to it)
// Server -> client:
//   lighting:gm      (GMs)     { mapId, settings, walls, tokens, bounds, grid }
//   lighting:view    (players) { mapId, enabled, light, explore, sources, walls, explored, mine, bounds }
//   lighting:sources (players) { mapId, sources, walls (newly known), explore }
//   lighting:walls   (players) { mapId, upsert, remove } known walls changed (doors, GM edits)
//
// services.lighting: canSee(code, token, player), viewFor(code, player),
//   walls(code, mapId), settings(code, mapId), refresh(code, mapId?)

import crypto from 'node:crypto';
import {
  WALL_TYPES, DOOR_STATES, isDoor, blocksSight, moveBlocked, distToSegment, projectOnSegment,
  buildWallIndex, computeVisibility, polyContains, wallsInside, newExplored, explorePolygon,
  encodeExplored, decodeExplored, feetToPx, darkvisionOfSpecies,
} from '../../../public/js/modules/lighting-geometry.js';

export const order = 150; // after tokens, layers, fog, scenes, tokenstatus, sheets, sheetlink, measure

const NS = 'lighting';
const COORD = 100000;
const MAX_WALLS = 2000;
const MAX_BATCH = 500;
const MAX_FEET = 10000;
const MAX_TILES = 400;
const SAVE_DELAY_MS = 1000;
const LIGHTS = ['bright', 'dark'];

export function register({ db, rooms, events, services, validate, UserError, log }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS lighting_explored (
      room_code  TEXT NOT NULL REFERENCES rooms(code) ON DELETE CASCADE,
      map_id     TEXT NOT NULL,
      player_id  TEXT NOT NULL,
      json       TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (room_code, map_id, player_id)
    );
  `);
  const stmt = {
    get: db.prepare('SELECT json FROM lighting_explored WHERE room_code = ? AND map_id = ? AND player_id = ?'),
    put: db.prepare(
      `INSERT INTO lighting_explored (room_code, map_id, player_id, json, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(room_code, map_id, player_id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`
    ),
    removeMap: db.prepare('DELETE FROM lighting_explored WHERE room_code = ? AND map_id = ?'),
    removeOne: db.prepare('DELETE FROM lighting_explored WHERE room_code = ? AND map_id = ? AND player_id = ?'),
  };

  // ------------------------------------------------------------------ state
  const state = (code) => rooms.getState(code, NS, null) ?? { maps: {}, tokens: {} };
  const mapRec = (code, mapId) => (mapId ? (state(code).maps?.[mapId] ?? null) : null);
  const blankMap = () => ({ enabled: false, light: 'bright', explore: true, party: false, walls: [], rev: 0, w: 0, h: 0 });
  const settingsOf = (rec) => ({
    enabled: !!rec?.enabled,
    light: LIGHTS.includes(rec?.light) ? rec.light : 'bright',
    explore: rec?.explore !== false,
    party: !!rec?.party,
  });
  const blankToken = () => ({ enabled: null, range: 0, darkvision: null, blindsight: 0, truesight: 0, share: false });
  const tokenCfg = (code, id) => ({ ...blankToken(), ...(state(code).tokens?.[id] ?? {}) });

  function mutate(code, fn) {
    let out;
    rooms.mutate(code, NS, { maps: {}, tokens: {} }, (s) => {
      s.maps ??= {};
      s.tokens ??= {};
      out = fn(s);
    });
    return out;
  }
  function mutateMap(code, mapId, fn) {
    return mutate(code, (s) => {
      s.maps[mapId] ??= blankMap();
      return fn(s.maps[mapId]);
    });
  }

  const mapExists = (code, mapId) => !!services.maps?.state(code)?.maps?.some((m) => m.id === mapId);
  const requireMap = (code, id) => {
    const mapId = validate.cleanId(id, 'map id');
    if (!mapExists(code, mapId)) throw new UserError('Map not found', 404);
    return mapId;
  };
  const viewOf = (code, player) => services.maps?.viewOf?.(code, player) ?? rooms.getState(code, 'maps', null)?.activeId ?? null;
  const gridSize = (code, mapId) => services.maps?.gridOf?.(code, mapId)?.size || 70;
  const feetPerSquare = (code, mapId) => rooms.getState(code, 'measure', null)?.settings?.[mapId]?.feetPerSquare || 5;
  const px = (code, mapId, feet) => feetToPx(feet, gridSize(code, mapId), feetPerSquare(code, mapId));
  function boundsOf(code, mapId) {
    const rec = mapRec(code, mapId);
    if (rec?.w && rec?.h) return { x: 0, y: 0, w: rec.w, h: rec.h };
    const fog = rooms.getState(code, 'fog', null)?.maps?.[mapId];
    if (fog?.w && fog?.h) return { x: 0, y: 0, w: fog.w, h: fog.h };
    return null;
  }
  const allTokens = (code) => rooms.getState(code, 'tokens', null) ?? {};
  const onlinePlayers = (code) => {
    const room = rooms.getRoom(code);
    if (!room) return [];
    return [...new Set(room.members.values())].map((id) => room.players.get(id)).filter(Boolean);
  };

  // ---------------------------------------------------------------- caches
  // Per room: wall index per map, polygon per token, sources per player, known walls & explored per player.
  const caches = new Map();
  const cache = (code) => {
    let c = caches.get(code);
    if (!c) {
      c = { srcRev: 0, index: new Map(), polys: new Map(), sources: new Map(), memory: new Map(), lastSig: new Map(), conds: new Map() };
      caches.set(code, c);
    }
    return c;
  };
  const bumpSources = (code) => {
    cache(code).srcRev++;
  };

  function wallIndex(code, mapId) {
    const rec = mapRec(code, mapId);
    const c = cache(code);
    const hit = c.index.get(mapId);
    if (hit && hit.rev === rec?.rev && hit.walls === rec?.walls) return hit.index;
    const index = buildWallIndex(rec?.walls ?? []);
    c.index.set(mapId, { rev: rec?.rev, walls: rec?.walls, index });
    return index;
  }

  // -------------------------------------------------------- vision sources
  const conditionsOf = (code, tokenId) => rooms.getState(code, 'tokenstatus', null)?.[tokenId]?.conditions ?? [];
  const isPartyToken = (code, token) => {
    const owner = token.ownerId ? rooms.getRoom(code)?.players.get(token.ownerId) : null;
    return !!owner && owner.role !== 'gm';
  };
  const concealed = (token) => services.layers?.isConcealed?.(token) ?? (token.hidden === true || token.layer === 'gm');

  function darkvisionFt(code, token, cfg) {
    if (cfg.darkvision !== null && cfg.darkvision !== undefined) return cfg.darkvision;
    const sheetId = services.sheetlink?.sheetOf?.(code, token.id);
    if (!sheetId) return 0;
    try {
      return darkvisionOfSpecies(services.sheets?.summary?.(code, sheetId)?.species);
    } catch {
      return 0;
    }
  }

  /** Vision of a token on its map: { r: sight radius px (Infinity = unlimited), sense: truesight/blindsight px }. */
  function visionOf(code, token, rec) {
    const cfg = tokenCfg(code, token.id);
    const enabled = cfg.enabled ?? isPartyToken(code, token);
    if (!enabled) return null;
    const conds = conditionsOf(code, token.id);
    const blind = conds.includes('blinded');
    const toPx = (ft) => (ft > 0 ? px(code, token.mapId, ft) : 0);
    let sight;
    if (blind) sight = 0;
    else if (settingsOf(rec).light === 'dark') sight = toPx(darkvisionFt(code, token, cfg));
    else sight = cfg.range > 0 ? toPx(cfg.range) : Infinity;
    const truesight = blind ? 0 : toPx(cfg.truesight);
    const blindsight = toPx(cfg.blindsight);
    const r = Math.max(sight, truesight, blindsight);
    return { r, sense: Math.max(truesight, blindsight), share: !!cfg.share };
  }

  /** The tokens whose vision `player` shares on `mapId`: [{ token, r, sense }]. Cached per membership revision. */
  function sourcesFor(code, mapId, player) {
    const c = cache(code);
    const key = `${mapId}|${player.id}`;
    const hit = c.sources.get(key);
    if (hit && hit.rev === c.srcRev && hit.tokens === allTokens(code)) return hit.list;
    const rec = mapRec(code, mapId);
    const list = [];
    if (rec?.enabled) {
      // Spectators (F-046) always watch through the whole party's eyes.
      const party = settingsOf(rec).party || player.role === 'spectator';
      for (const t of Object.values(allTokens(code))) {
        if (t.mapId !== mapId || concealed(t)) continue;
        const v = visionOf(code, t, rec);
        if (!v || !(v.r > 0)) continue;
        if (t.ownerId === player.id || v.share || (party && isPartyToken(code, t))) list.push({ token: t, r: v.r, sense: v.sense });
      }
    }
    c.sources.set(key, { rev: c.srcRev, tokens: allTokens(code), list });
    return list;
  }

  /** Visibility polygon of a source (cached by position, radius and wall revision). */
  function polyOf(code, src) {
    const t = src.token;
    const rec = mapRec(code, t.mapId);
    const bounds = boundsOf(code, t.mapId);
    const key = `${t.mapId}|${t.x}|${t.y}|${src.r}|${rec?.rev}|${bounds ? `${bounds.w}x${bounds.h}` : '-'}`;
    const c = cache(code);
    const hit = c.polys.get(t.id);
    if (hit && hit.key === key) return hit.poly;
    const poly = computeVisibility(t.x, t.y, src.r, wallIndex(code, t.mapId), { bounds });
    c.polys.set(t.id, { key, poly });
    return poly;
  }

  /** May `player` see `token` through their party's vision? (scenes with vision only) */
  function visionAllows(code, token, player) {
    if (player.role === 'gm') return true;
    const rec = mapRec(code, token.mapId);
    if (!rec?.enabled) return true;
    return seenBy(code, token, sourcesFor(code, token.mapId, player));
  }

  /** Is `token` inside the vision of any of `srcs`? */
  function seenBy(code, token, srcs) {
    if (!srcs.length) return false;
    const rad = ((token.size || 1) * gridSize(code, token.mapId)) / 2;
    const h = rad * 0.5;
    const samples = [[token.x, token.y], [token.x - h, token.y - h], [token.x + h, token.y - h], [token.x - h, token.y + h], [token.x + h, token.y + h]];
    const invisible = conditionsOf(code, token.id).includes('invisible');
    for (const s of srcs) {
      if (s.token.id === token.id) return true;
      if (invisible && Math.hypot(s.token.x - token.x, s.token.y - token.y) > s.sense + rad) continue;
      const poly = polyOf(code, s);
      for (const [x, y] of samples) if (polyContains(poly, x, y)) return true;
    }
    return false;
  }

  // ------------------------------------------------------- player memory
  const memKey = (mapId, pid) => `${mapId}|${pid}`;
  function memory(code, mapId, pid) {
    const c = cache(code);
    const key = memKey(mapId, pid);
    let m = c.memory.get(key);
    if (m) return m;
    let data = null;
    try {
      const row = stmt.get.get(code, mapId, pid);
      if (row) data = JSON.parse(row.json);
    } catch (err) {
      log.warn?.('[lighting] could not read explored memory', err);
    }
    const cell = Math.min(64, Math.max(8, Math.round(gridSize(code, mapId) / 4)));
    m = {
      explored: data ? decodeExplored(data) : newExplored(cell),
      known: new Set(Array.isArray(data?.known) ? data.known.filter((id) => typeof id === 'string') : []),
      dirty: false,
    };
    c.memory.set(key, m);
    return m;
  }

  const saveQueue = new Map(); // code -> timer
  function markDirty(code, m) {
    m.dirty = true;
    if (saveQueue.has(code)) return;
    const timer = setTimeout(() => {
      saveQueue.delete(code);
      saveMemory(code);
    }, SAVE_DELAY_MS);
    timer.unref?.();
    saveQueue.set(code, timer);
  }
  function saveMemory(code) {
    const c = caches.get(code);
    if (!c) return;
    const now = Date.now();
    for (const [key, m] of c.memory) {
      if (!m.dirty) continue;
      const [mapId, pid] = key.split('|');
      if (!mapExists(code, mapId)) continue;
      try {
        stmt.put.run(code, mapId, pid, JSON.stringify({ ...encodeExplored(m.explored), known: [...m.known] }), now);
        m.dirty = false;
      } catch (err) {
        log.warn?.('[lighting] could not save explored memory', err);
      }
    }
  }

  // -------------------------------------------------- player projections
  /** What a player may know about a wall. Secret doors read as walls; locks are not revealed. */
  function playerWall(w) {
    const out = { id: w.id, x1: w.x1, y1: w.y1, x2: w.x2, y2: w.y2, t: w.t };
    if (w.t === 'secret') {
      if (w.s === 'open') Object.assign(out, { t: 'door', s: 'open', secret: true });
      else out.t = 'wall';
    } else if (isDoor(w)) out.s = w.s === 'open' ? 'open' : 'closed';
    return out;
  }

  /**
   * Update a player's known walls and explored memory from their current
   * sources. Returns { sources, newWalls } (sources in client form).
   */
  function observe(code, mapId, player) {
    const rec = mapRec(code, mapId);
    const srcs = sourcesFor(code, mapId, player);
    const m = memory(code, mapId, player.id);
    const byId = new Map((rec?.walls ?? []).map((w) => [w.id, w]));
    const passive = (rec?.walls ?? []).filter((w) => !blocksSight(w, 0, 0) || w.t === 'oneway');
    const newWalls = [];
    const learn = (w) => {
      if (m.known.has(w.id)) return;
      m.known.add(w.id);
      newWalls.push(playerWall(w));
    };
    const bounds = boundsOf(code, mapId);
    const settings = settingsOf(rec);
    let changed = false;
    for (const s of srcs) {
      const poly = polyOf(code, s);
      for (const id of poly.seen) if (byId.has(id)) learn(byId.get(id));
      for (const w of wallsInside(poly, passive)) learn(w); // open doors, windows, one-way walls seen from behind
      if (settings.explore) {
        const cell = m.explored.cell;
        const clip = bounds ?? { x: s.token.x - 60 * cell, y: s.token.y - 60 * cell, w: 120 * cell, h: 120 * cell };
        if (explorePolygon(m.explored, poly.pts, clip, MAX_TILES).size) changed = true;
      }
    }
    if (changed || newWalls.length) markDirty(code, m);
    const sources = srcs.map((s) => ({
      id: s.token.id,
      x: s.token.x,
      y: s.token.y,
      r: Number.isFinite(s.r) ? Math.round(s.r * 100) / 100 : -1,
      sense: Math.round(s.sense * 100) / 100,
    }));
    return { sources, newWalls };
  }

  function viewFor(code, player, mapId = viewOf(code, player)) {
    const rec = mapRec(code, mapId);
    if (!mapId || !rec?.enabled) return { mapId: mapId ?? null, enabled: false };
    const { sources } = observe(code, mapId, player);
    const m = memory(code, mapId, player.id);
    const byId = new Map(rec.walls.map((w) => [w.id, w]));
    const walls = [...m.known].filter((id) => byId.has(id)).map((id) => playerWall(byId.get(id)));
    const mine = {};
    for (const t of Object.values(allTokens(code))) {
      if (t.mapId === mapId && t.ownerId === player.id) mine[t.id] = { share: tokenCfg(code, t.id).share };
    }
    const settings = settingsOf(rec);
    cache(code).lastSig.set(player.id, sigOf(mapId, sources));
    return {
      mapId,
      enabled: true,
      light: settings.light,
      explore: settings.explore,
      party: settings.party,
      sources,
      walls,
      explored: settings.explore ? encodeExplored(m.explored) : null,
      mine,
      bounds: boundsOf(code, mapId),
    };
  }

  const sigOf = (mapId, sources) => `${mapId}:${sources.map((s) => `${s.id},${s.x},${s.y},${s.r},${s.sense}`).join(';')}`;

  /** Push changed sources (and newly seen walls) to the players on `mapId`. */
  function pushSources(code, mapId) {
    const rec = mapRec(code, mapId);
    if (!rec?.enabled) return;
    const c = cache(code);
    for (const p of onlinePlayers(code)) {
      if (p.role === 'gm' || viewOf(code, p) !== mapId) continue;
      const { sources, newWalls } = observe(code, mapId, p);
      const sig = sigOf(mapId, sources);
      if (sig === c.lastSig.get(p.id) && !newWalls.length) continue;
      c.lastSig.set(p.id, sig);
      rooms.emitToPlayer(code, p.id, 'lighting:sources', { mapId, sources, walls: newWalls, explore: settingsOf(rec).explore });
    }
  }

  /** After anything that changes what players can see on `mapId`. */
  function visionChanged(code, mapId) {
    if (!mapRec(code, mapId)?.enabled) return;
    services.tokens?.refresh?.(code);
    pushSources(code, mapId);
  }

  /** Send known-wall changes to the players who know them. */
  function pushWallChanges(code, mapId, { upsert = [], remove = [] }) {
    if (!upsert.length && !remove.length) return;
    for (const p of onlinePlayers(code)) {
      if (p.role === 'gm') continue;
      const m = cache(code).memory.get(memKey(mapId, p.id));
      if (!m) continue;
      const up = upsert.filter((w) => m.known.has(w.id)).map(playerWall);
      const rm = remove.filter((id) => m.known.has(id));
      if (rm.length) {
        for (const id of rm) m.known.delete(id);
        markDirty(code, m);
      }
      if (viewOf(code, p) !== mapId || (!up.length && !rm.length)) continue;
      rooms.emitToPlayer(code, p.id, 'lighting:walls', { mapId, upsert: up, remove: rm });
    }
  }

  // ------------------------------------------------------ GM projections
  function gmPayload(code, mapId) {
    const rec = mapRec(code, mapId);
    const tokens = {};
    for (const t of Object.values(allTokens(code))) if (t.mapId === mapId) tokens[t.id] = tokenCfg(code, t.id);
    return {
      mapId: mapId ?? null,
      settings: settingsOf(rec),
      walls: rec?.walls ?? [],
      tokens,
      bounds: mapId ? boundsOf(code, mapId) : null,
      fps: mapId ? feetPerSquare(code, mapId) : 5,
    };
  }
  function pushGM(code, mapId) {
    for (const p of onlinePlayers(code)) {
      if (p.role !== 'gm' || viewOf(code, p) !== mapId) continue;
      rooms.emitToPlayer(code, p.id, 'lighting:gm', gmPayload(code, mapId));
    }
  }

  /** Re-send full views to the players on a map (settings changes, wall removals...). */
  function pushViews(code, mapId) {
    for (const p of onlinePlayers(code)) {
      if (p.role === 'gm' || viewOf(code, p) !== mapId) continue;
      rooms.emitToPlayer(code, p.id, 'lighting:view', viewFor(code, p, mapId));
    }
  }

  // ------------------------------------------------------------- hooks
  if (!services.tokens?.addVisibilityFilter) {
    log.warn?.('[lighting] tokens service missing: vision cannot filter tokens');
  } else {
    // Plain filter: owners always see their own tokens; fog/layers/scenes filters still apply.
    services.tokens.addVisibilityFilter((code, token, player) => visionAllows(code, token, player));
    services.tokens.addMoveGuard?.((code, token, player, to) => {
      if (player.role === 'gm' || !to) return null;
      const rec = mapRec(code, token.mapId);
      if (!rec?.walls?.length) return null;
      const w = moveBlocked(token.x, token.y, to.x, to.y, rec.walls);
      if (!w) return null;
      if (w.t === 'door') return 'That door is closed';
      return 'A wall blocks the way';
    });
  }

  events.on('token:moved', ({ roomCode, token }) => {
    const rec = mapRec(roomCode, token?.mapId);
    if (!rec?.enabled) return;
    // Only a vision source moving changes what anyone sees (the moved token itself was published already).
    if (!visionOf(roomCode, token, rec)) return;
    visionChanged(roomCode, token.mapId);
  });
  events.on('token:added', ({ roomCode, token }) => {
    bumpSources(roomCode);
    if (token?.mapId) visionChanged(roomCode, token.mapId);
  });
  events.on('token:updated', ({ roomCode, token }) => {
    bumpSources(roomCode);
    if (token?.mapId) {
      visionChanged(roomCode, token.mapId);
      pushGM(roomCode, token.mapId);
    }
  });
  events.on('token:removed', ({ roomCode, tokenId }) => {
    bumpSources(roomCode);
    const c = cache(roomCode);
    c.polys.delete(tokenId);
    c.conds.delete(tokenId);
    if (state(roomCode).tokens?.[tokenId]) {
      mutate(roomCode, (s) => {
        delete s.tokens[tokenId];
      });
    }
    for (const mapId of Object.keys(state(roomCode).maps ?? {})) pushSources(roomCode, mapId);
  });
  events.on('tokenstatus:changed', ({ roomCode, tokenId, status }) => {
    const c = cache(roomCode);
    const sig = (status?.conditions ?? []).filter((x) => x === 'blinded' || x === 'invisible').join(',');
    if ((c.conds.get(tokenId) ?? '') === sig) return; // HP changes do not affect vision
    c.conds.set(tokenId, sig);
    bumpSources(roomCode);
    const token = services.tokens?.get?.(roomCode, tokenId);
    if (token?.mapId) visionChanged(roomCode, token.mapId);
  });
  const sheetChanged = ({ roomCode, id }) => {
    const tokens = services.sheetlink?.tokensOf?.(roomCode, id) ?? [];
    if (!tokens.length) return;
    bumpSources(roomCode);
    const maps = new Set(tokens.map((tid) => services.tokens?.get?.(roomCode, tid)?.mapId).filter(Boolean));
    for (const mapId of maps) visionChanged(roomCode, mapId);
  };
  events.on('sheet:updated', sheetChanged);

  events.on('room:deleted', ({ roomCode }) => {
    clearTimeout(saveQueue.get(roomCode));
    saveQueue.delete(roomCode);
    caches.delete(roomCode);
  });

  events.on('map:removed', ({ roomCode, mapId }) => {
    if (mapRec(roomCode, mapId)) {
      mutate(roomCode, (s) => {
        delete s.maps[mapId];
      });
    }
    const c = cache(roomCode);
    c.index.delete(mapId);
    for (const key of [...c.memory.keys()]) if (key.startsWith(`${mapId}|`)) c.memory.delete(key);
    stmt.removeMap.run(roomCode, mapId);
    bumpSources(roomCode);
  });

  events.on('map:duplicated', ({ roomCode, fromId, toId, tokenIds = {} }) => {
    const rec = mapRec(roomCode, fromId);
    const cfgs = state(roomCode).tokens ?? {};
    const copies = Object.entries(tokenIds).filter(([from]) => cfgs[from]);
    if (!rec && !copies.length) return;
    mutate(roomCode, (s) => {
      if (rec) s.maps[toId] = { ...structuredClone(rec), rev: 0 };
      for (const [from, to] of copies) s.tokens[to] = structuredClone(cfgs[from]);
    });
    bumpSources(roomCode);
    pushGM(roomCode, toId);
    visionChanged(roomCode, toId);
  });

  // ------------------------------------------------------------ cleaning
  const coord = (v, field) => Math.round(validate.clampNumber(v, -COORD, COORD, { field }) * 10) / 10;
  const feet = (v, field) => Math.round(validate.clampNumber(v, 0, MAX_FEET, { field }));
  const newId = () => `w_${crypto.randomBytes(6).toString('base64url')}`;
  const cleanType = (v) => {
    if (!WALL_TYPES.includes(v)) throw new UserError('Unknown wall type');
    return v;
  };
  const cleanDoorState = (v) => {
    if (!DOOR_STATES.includes(v)) throw new UserError('Unknown door state');
    return v;
  };

  function cleanWall(raw) {
    const d = validate.asObject(raw);
    const w = { id: newId(), x1: coord(d.x1, 'x1'), y1: coord(d.y1, 'y1'), x2: coord(d.x2, 'x2'), y2: coord(d.y2, 'y2'), t: cleanType(d.t ?? 'wall') };
    if (w.x1 === w.x2 && w.y1 === w.y2) throw new UserError('A wall needs two different points');
    if (isDoor(w)) w.s = d.s === undefined ? 'closed' : cleanDoorState(d.s);
    return w;
  }

  function cleanBatch(list, label = 'walls') {
    if (!Array.isArray(list) || !list.length) throw new UserError(`No ${label} given`);
    if (list.length > MAX_BATCH) throw new UserError(`Too many ${label} at once (max ${MAX_BATCH})`);
    return list;
  }

  /** Apply a wall change: bump the revision, update the GM, players' known walls and vision. */
  function wallsChanged(code, mapId, { upsert = [], remove = [] } = {}) {
    bumpSources(code);
    pushGM(code, mapId);
    pushWallChanges(code, mapId, { upsert, remove });
    visionChanged(code, mapId);
  }

  // ------------------------------------------------------------ handlers
  rooms.on('lighting:get', { rate: 6 }, ({ room, player }) => {
    const mapId = viewOf(room.code, player);
    if (player.role === 'gm') return { gm: gmPayload(room.code, mapId) };
    return { view: viewFor(room.code, player, mapId) };
  });

  rooms.on('lighting:walls:add', { gm: true, rate: 15 }, ({ room, data }) => {
    const mapId = requireMap(room.code, data.mapId);
    const walls = cleanBatch(data.walls).map(cleanWall);
    if ((mapRec(room.code, mapId)?.walls.length ?? 0) + walls.length > MAX_WALLS) throw new UserError(`Too many walls on this map (max ${MAX_WALLS})`);
    mutateMap(room.code, mapId, (r) => {
      r.walls = [...r.walls, ...walls];
      r.rev += 1;
    });
    wallsChanged(room.code, mapId);
    return { ids: walls.map((w) => w.id) };
  });

  rooms.on('lighting:walls:update', { gm: true, rate: 15 }, ({ room, data }) => {
    const mapId = requireMap(room.code, data.mapId);
    const rec = mapRec(room.code, mapId);
    const byId = new Map((rec?.walls ?? []).map((w) => [w.id, w]));
    const next = cleanBatch(data.walls).map((raw) => {
      const d = validate.asObject(raw);
      const cur = byId.get(validate.cleanId(d.id, 'wall id'));
      if (!cur) throw new UserError('Wall not found', 404);
      const w = { ...cur };
      for (const k of ['x1', 'y1', 'x2', 'y2']) if (k in d) w[k] = coord(d[k], k);
      if ('t' in d) w.t = cleanType(d.t);
      if (isDoor(w)) w.s = 's' in d ? cleanDoorState(d.s) : (w.s ?? 'closed');
      else delete w.s;
      if (w.x1 === w.x2 && w.y1 === w.y2) throw new UserError('A wall needs two different points');
      return w;
    });
    const changed = new Map(next.map((w) => [w.id, w]));
    mutateMap(room.code, mapId, (r) => {
      r.walls = r.walls.map((w) => changed.get(w.id) ?? w);
      r.rev += 1;
    });
    wallsChanged(room.code, mapId, { upsert: next });
    return { count: next.length };
  });

  rooms.on('lighting:walls:remove', { gm: true, rate: 15 }, ({ room, data }) => {
    const mapId = requireMap(room.code, data.mapId);
    const ids = new Set(cleanBatch(data.ids, 'walls').map((id) => validate.cleanId(id, 'wall id')));
    const rec = mapRec(room.code, mapId);
    const gone = (rec?.walls ?? []).filter((w) => ids.has(w.id)).map((w) => w.id);
    if (!gone.length) throw new UserError('Wall not found', 404);
    mutateMap(room.code, mapId, (r) => {
      r.walls = r.walls.filter((w) => !ids.has(w.id));
      r.rev += 1;
    });
    wallsChanged(room.code, mapId, { remove: gone });
    return { count: gone.length };
  });

  rooms.on('lighting:walls:split', { gm: true, rate: 10 }, ({ room, data }) => {
    const mapId = requireMap(room.code, data.mapId);
    const id = validate.cleanId(data.id, 'wall id');
    const x = coord(data.x, 'x');
    const y = coord(data.y, 'y');
    const cur = mapRec(room.code, mapId)?.walls.find((w) => w.id === id);
    if (!cur) throw new UserError('Wall not found', 404);
    if ((mapRec(room.code, mapId)?.walls.length ?? 0) + 1 > MAX_WALLS) throw new UserError(`Too many walls on this map (max ${MAX_WALLS})`);
    const p = projectOnSegment(x, y, cur.x1, cur.y1, cur.x2, cur.y2);
    if (p.t < 0.02 || p.t > 0.98) throw new UserError('Split the wall away from its ends');
    const mx = Math.round(p.x * 10) / 10;
    const my = Math.round(p.y * 10) / 10;
    const a = { ...cur, x2: mx, y2: my };
    const b = { ...cur, id: newId(), x1: mx, y1: my };
    mutateMap(room.code, mapId, (r) => {
      const i = r.walls.findIndex((w) => w.id === id);
      r.walls.splice(i, 1, a, b);
      r.rev += 1;
    });
    // The old id now names the first half; players re-learn the second half when they see it.
    wallsChanged(room.code, mapId, { upsert: [a] });
    return { ids: [a.id, b.id] };
  });

  rooms.on('lighting:walls:clear', { gm: true, rate: 4 }, ({ room, data }) => {
    const mapId = requireMap(room.code, data.mapId);
    const gone = (mapRec(room.code, mapId)?.walls ?? []).map((w) => w.id);
    mutateMap(room.code, mapId, (r) => {
      r.walls = [];
      r.rev += 1;
    });
    wallsChanged(room.code, mapId, { remove: gone });
    return { count: gone.length };
  });

  rooms.on('lighting:door', { rate: 4 }, ({ room, player, data }) => {
    const code = room.code;
    const mapId = requireMap(code, data.mapId);
    const id = validate.cleanId(data.id, 'door id');
    const rec = mapRec(code, mapId);
    const door = rec?.walls.find((w) => w.id === id);
    const gm = player.role === 'gm';
    if (!gm) {
      // A door the player has not seen does not exist for them; secret doors are walls.
      const m = memory(code, mapId, player.id);
      if (!door || !m.known.has(id) || door.t !== 'door' || viewOf(code, player) !== mapId) throw new UserError('Door not found', 404);
      if (door.s === 'locked') throw new UserError('The door is locked');
      const grid = gridSize(code, mapId);
      const near = Object.values(allTokens(code)).some((t) => {
        if (t.mapId !== mapId || t.ownerId !== player.id) return false;
        const reach = ((t.size || 1) * grid) / 2 + grid * 0.75;
        return distToSegment(t.x, t.y, door.x1, door.y1, door.x2, door.y2) <= reach;
      });
      if (!near) throw new UserError('Move one of your tokens next to the door first');
    } else if (!door || !isDoor(door)) throw new UserError('Door not found', 404);
    let next;
    if (gm && data.state !== undefined) next = cleanDoorState(data.state);
    else next = door.s === 'open' ? 'closed' : 'open';
    if (next === door.s) return { state: next };
    let updated;
    mutateMap(code, mapId, (r) => {
      const w = r.walls.find((x) => x.id === id);
      w.s = next;
      updated = { ...w };
      r.rev += 1;
    });
    wallsChanged(code, mapId, { upsert: [updated] });
    return { state: gm ? next : next === 'open' ? 'open' : 'closed' };
  });

  rooms.on('lighting:settings', { gm: true, rate: 6 }, ({ room, data }) => {
    const mapId = requireMap(room.code, data.mapId);
    const patch = {};
    if ('enabled' in data) patch.enabled = validate.bool(data.enabled);
    if ('explore' in data) patch.explore = validate.bool(data.explore);
    if ('party' in data) patch.party = validate.bool(data.party);
    if ('light' in data) {
      if (!LIGHTS.includes(data.light)) throw new UserError('Unknown light level');
      patch.light = data.light;
    }
    const before = settingsOf(mapRec(room.code, mapId));
    mutateMap(room.code, mapId, (r) => {
      Object.assign(r, patch);
    });
    bumpSources(room.code);
    services.tokens?.refresh?.(room.code); // vision on/off changes the filter outcome
    pushGM(room.code, mapId);
    if (before.enabled || patch.enabled) pushViews(room.code, mapId);
    return { settings: settingsOf(mapRec(room.code, mapId)) };
  });

  rooms.on('lighting:token', { rate: 8 }, ({ room, player, data }) => {
    const code = room.code;
    const token = services.tokens?.get?.(code, validate.cleanId(data.id, 'token id'));
    if (!token || !services.tokens.canSee(code, token, player)) throw new UserError('Token not found', 404);
    const gm = player.role === 'gm';
    if (!gm && token.ownerId !== player.id) throw new UserError('You do not control that token', 403);
    const patch = {};
    if ('share' in data) patch.share = validate.bool(data.share);
    for (const k of ['enabled', 'range', 'darkvision', 'blindsight', 'truesight']) {
      if (!(k in data)) continue;
      if (!gm) throw new UserError('Only the GM can change token vision', 403);
      if (k === 'enabled') patch.enabled = data.enabled === null ? null : validate.bool(data.enabled);
      else if (k === 'darkvision' && data.darkvision === null) patch.darkvision = null;
      else patch[k] = feet(data[k], k);
    }
    mutate(code, (s) => {
      s.tokens[token.id] = { ...blankToken(), ...s.tokens[token.id], ...patch };
    });
    bumpSources(code);
    if (token.mapId) {
      pushGM(code, token.mapId);
      visionChanged(code, token.mapId);
      // Owners see their own share toggle.
      if (token.ownerId && 'share' in patch) {
        const owner = room.players.get(token.ownerId);
        if (owner && owner.role !== 'gm' && viewOf(code, owner) === token.mapId) {
          rooms.emitToPlayer(code, owner.id, 'lighting:view', viewFor(code, owner, token.mapId));
        }
      }
    }
    return { vision: tokenCfg(code, token.id) };
  });

  rooms.on('lighting:explored:reset', { gm: true, rate: 4 }, ({ room, data }) => {
    const code = room.code;
    const mapId = requireMap(code, data.mapId);
    const only = data.playerId ? validate.cleanId(data.playerId, 'player id') : null;
    const c = cache(code);
    for (const key of [...c.memory.keys()]) {
      if (key.startsWith(`${mapId}|`) && (!only || key === memKey(mapId, only))) c.memory.delete(key);
    }
    if (only) stmt.removeOne.run(code, mapId, only);
    else stmt.removeMap.run(code, mapId);
    pushViews(code, mapId);
  });

  rooms.on('lighting:viewas', { gm: true, rate: 10 }, ({ room, player, data }) => {
    if (data.tokenId !== undefined) return viewAsToken(room.code, player, validate.cleanId(data.tokenId, 'token id'));
    const target = room.players.get(validate.cleanId(data.playerId, 'player id'));
    if (!target || target.role === 'gm') throw new UserError('Unknown player');
    const mapId = viewOf(room.code, target);
    const tokenIds = Object.values(allTokens(room.code))
      .filter((t) => t.mapId === mapId && services.tokens.canSee(room.code, t, target))
      .map((t) => t.id);
    return { view: viewFor(room.code, target, mapId), tokenIds, mapId };
  });

  /** GM preview of one token's vision (ignores ownership; same rules as players get). */
  function viewAsToken(code, gm, tokenId) {
    const token = services.tokens?.get?.(code, tokenId);
    if (!token) throw new UserError('Token not found', 404);
    const mapId = token.mapId;
    const rec = mapRec(code, mapId);
    if (!rec?.enabled) throw new UserError('Turn vision on for this scene first');
    const v = visionOf(code, token, rec) ?? { r: 0, sense: 0 };
    const srcs = v.r > 0 && !concealed(token) ? [{ token, r: v.r, sense: v.sense }] : [];
    const tokenIds = Object.values(allTokens(code))
      .filter((t) => t.mapId === mapId && (t.id === token.id || seenBy(code, t, srcs)))
      .map((t) => t.id);
    const settings = settingsOf(rec);
    const view = {
      mapId,
      enabled: true,
      light: settings.light,
      explore: false,
      sources: srcs.map((s) => ({ id: token.id, x: token.x, y: token.y, r: Number.isFinite(s.r) ? s.r : -1, sense: s.sense })),
      walls: rec.walls.map(playerWall),
      explored: null,
      mine: {},
      bounds: boundsOf(code, mapId),
    };
    return { view, tokenIds, mapId };
  }

  rooms.on('lighting:dims', { gm: true, rate: 4 }, ({ room, data }) => {
    const mapId = requireMap(room.code, data.mapId);
    const w = validate.clampInt(data.w, 1, 30000, { field: 'width' });
    const h = validate.clampInt(data.h, 1, 30000, { field: 'height' });
    const rec = mapRec(room.code, mapId);
    if (rec?.w === w && rec?.h === h) return;
    mutateMap(room.code, mapId, (r) => {
      r.w = w;
      r.h = h;
    });
    pushGM(room.code, mapId);
    if (rec?.enabled) pushViews(room.code, mapId);
  });

  rooms.onSync(({ socket, room, player }) => {
    const mapId = viewOf(room.code, player);
    if (player.role === 'gm') socket.emit('lighting:gm', gmPayload(room.code, mapId));
    else socket.emit('lighting:view', viewFor(room.code, player, mapId));
  });

  rooms.onLeave(({ room, player }) => {
    saveMemory(room.code);
    cache(room.code).lastSig.delete(player.id);
  });

  services.lighting = {
    canSee: (code, token, player) => visionAllows(code, token, player),
    viewFor: (code, player) => viewFor(code, player),
    walls: (code, mapId) => structuredClone(mapRec(code, mapId)?.walls ?? []),
    settings: (code, mapId) => settingsOf(mapRec(code, mapId)),
    refresh: (code, mapId) => {
      bumpSources(code);
      if (mapId) visionChanged(code, mapId);
      else services.tokens?.refresh?.(code);
    },
    flush: (code) => saveMemory(code),
  };
}
