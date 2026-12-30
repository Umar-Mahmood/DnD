// Maps: GM uploads battle maps, each one a *scene* with its own grid. The maps
// module stores the scenes and decides which scene every player is looking at;
// the scenes module (F-009) adds the scene manager on top.
//
// State (rooms ns "maps"):
//   {
//     maps:    [{ id, name, url, createdAt, grid?, thumb? }],   // ordered scene list
//     activeId,                     // the players' scene ("main" scene; null = empty table)
//     views:   { [playerId]: mapId },// players moved individually to another scene
//     gmViews: { [playerId]: mapId },// a GM previewing a scene without moving players
//     grid,                         // room default grid (legacy maps without their own grid use it)
//   }
//
// Which scene a player sees (`viewOf`): a GM sees gmViews[id] if set, else the
// main scene; a player sees views[id] if set, else the main scene. Every
// player gets `map:state` for *their* scene only; the full library is sent to
// GMs only (`map:library`), so prepared scenes are never spoiled.
//
// When a player's scene changes, all of that player's sockets are re-synced
// (every module's onSync runs again), so every module re-projects its state for
// the new scene without having to know about scenes. Event 'map:views'
// ({ roomCode, playerIds }) is emitted afterwards.
//
// Emits server event 'map:removed' ({ roomCode, mapId }) for other modules.
// services.maps:
//   refresh(code)                    re-send map:state / map:library to everyone
//   playerViews                      list of (code, map) => map filters applied to
//                                    the scene sent to non-GM players (fog swaps in
//                                    a masked image so fogged pixels never reach them)
//   viewOf(code, player)             id of the scene `player` is looking at (or null)
//   emitToMap(code, mapId, event, data, { sender, gms })
//                                    emit to the players looking at `mapId`; `gms`:
//                                    'all' (default) | 'viewing' | 'none'; `sender`
//                                    (a socket) is skipped
//   state(code)                      the raw state (read-only, live)
//   update(code, fn)                 mutate the state; views are diffed and moved
//                                    players re-synced, then everything re-broadcast
//   urlInUse(code, url)              is an image URL still used by a scene?

import crypto from 'node:crypto';
import { GRID_TYPES } from '../../../public/js/modules/hex-geometry.js';

const NS = 'maps';
export const MAX_MAPS = 50;
const MAX_MAP_BYTES = 20 * 1024 * 1024;

// type (F-035): 'square' | 'hex-pointy' | 'hex-flat' | 'none'; scenes saved before F-035 have none = square.
export const DEFAULT_GRID = Object.freeze({ type: 'square', enabled: true, size: 70, snap: true, color: '#000000', opacity: 0.35, offsetX: 0, offsetY: 0 });
const round2 = (v) => Math.round(v * 100) / 100;
const INITIAL = { maps: [], activeId: null, views: {}, gmViews: {}, grid: { ...DEFAULT_GRID } };

export function register({ app, rooms, uploads, events, services, validate, UserError, log }) {
  const getState = (code) => rooms.getState(code, NS, null) ?? structuredClone(INITIAL);
  /** Mutate in place; returns fn's result (rooms.mutate would treat it as the new state). */
  const mutate = (code, fn) => {
    let result;
    rooms.mutate(code, NS, structuredClone(INITIAL), (s) => {
      s.views ??= {};
      s.gmViews ??= {};
      result = fn(s);
    });
    return result;
  };

  const hasMap = (s, id) => !!id && s.maps.some((m) => m.id === id);

  /** The scene `player` is looking at. */
  function viewOf(code, player) {
    const s = getState(code);
    const main = hasMap(s, s.activeId) ? s.activeId : null;
    if (!player) return main;
    const own = player.role === 'gm' ? s.gmViews?.[player.id] : s.views?.[player.id];
    return hasMap(s, own) ? own : main;
  }

  const gridOf = (s, map) => ({ ...DEFAULT_GRID, ...s.grid, ...map?.grid });

  const playerViews = [];
  function publicState(code, player) {
    const s = getState(code);
    const forGM = player?.role === 'gm';
    const id = viewOf(code, player);
    const map = s.maps.find((m) => m.id === id) ?? null;
    // Only the fields a viewer needs: thumbnails (unfogged!) and other scenes stay on the server.
    let active = map && { id: map.id, name: map.name, url: map.url, createdAt: map.createdAt };
    if (active && !forGM) for (const view of playerViews) active = view(code, active);
    if (active && forGM && map.libHash) active.lib = true; // from the map library (F-020): grid known
    const out = { active, grid: gridOf(s, map) };
    if (forGM) out.preview = !!map && map.id !== s.activeId;
    return out;
  }

  function libraryFor(code, player) {
    const s = getState(code);
    return {
      maps: s.maps,
      activeId: hasMap(s, s.activeId) ? s.activeId : null,
      views: Object.fromEntries(Object.entries(s.views ?? {}).filter(([, id]) => hasMap(s, id))),
      viewId: viewOf(code, player),
    };
  }

  const onlinePlayers = (code) => {
    const room = rooms.getRoom(code);
    if (!room) return [];
    return [...new Set(room.members.values())].map((id) => room.players.get(id)).filter(Boolean);
  };

  /** Every online player gets map:state for their own scene; GMs also get the library. */
  function broadcast(code) {
    for (const p of onlinePlayers(code)) {
      rooms.emitToPlayer(code, p.id, 'map:state', publicState(code, p));
      if (p.role === 'gm') rooms.emitToPlayer(code, p.id, 'map:library', libraryFor(code, p));
    }
  }

  /** Re-run every module's onSync for all sockets of these players. */
  function resync(code, playerIds) {
    const room = rooms.getRoom(code);
    if (!room || !playerIds.length) return;
    const wanted = new Set(playerIds);
    for (const [socketId, pid] of room.members) {
      if (!wanted.has(pid)) continue;
      const socket = rooms.io.sockets.sockets.get(socketId);
      if (socket) rooms.sync(socket).catch((err) => log.error?.('[maps] resync failed:', err));
    }
  }

  /**
   * Mutate the maps state. Players whose scene changed are re-synced (so tokens,
   * fog, templates... follow them); then map:state/map:library go to everyone.
   * `settle(result)` runs after the change but before anyone is re-synced, for
   * cleanup the re-sync must already reflect (e.g. 'map:removed').
   */
  function update(code, fn, settle = null) {
    const online = onlinePlayers(code);
    const before = new Map(online.map((p) => [p.id, viewOf(code, p)]));
    const result = mutate(code, fn);
    settle?.(result);
    const moved = online.filter((p) => p.role !== 'gm' && viewOf(code, p) !== before.get(p.id)).map((p) => p.id);
    broadcast(code);
    if (moved.length) {
      resync(code, moved);
      events.emit('map:views', { roomCode: code, playerIds: moved });
    }
    return result;
  }

  function emitToMap(code, mapId, event, data, { sender = null, gms = 'all' } = {}) {
    const targets = gms === 'all' ? [`${code}:gm`] : [];
    for (const p of onlinePlayers(code)) {
      if (p.role === 'gm' && gms !== 'viewing') continue;
      if (viewOf(code, p) === mapId) targets.push(`${code}:p:${p.id}`);
    }
    if (!targets.length) return;
    (sender ? sender.to(targets) : rooms.io.to(targets)).emit(event, data);
  }

  const urlInUse = (code, url) => !!url && getState(code).maps.some((m) => m.url === url || m.thumb === url);

  const findMap = (state, id) => {
    const map = state.maps.find((m) => m.id === validate.cleanId(id, 'map id'));
    if (!map) throw new UserError('Map not found', 404);
    return map;
  };

  // Upload a map image as a new scene (GM only). multipart/form-data: file, name, activate
  //   activate = true   show it to every player at once
  //   activate = false  keep it private: only the uploading GM switches to it (prep)
  //   (absent)          legacy: shown only if the table is empty
  app.post(
    '/api/rooms/:code/maps',
    rooms.httpAuth({ gm: true }),
    uploads.single({ field: 'file', maxBytes: MAX_MAP_BYTES }),
    async (req, res) => {
      const code = req.room.code;
      if (getState(code).maps.length >= MAX_MAPS) throw new UserError(`Scene list is full (max ${MAX_MAPS})`);
      const fallbackName = (req.file?.originalname ?? 'Map').replace(/\.[^.]+$/, '');
      const name = validate.cleanString(req.body?.name || fallbackName, { max: 60, field: 'map name', allowEmpty: true }) || 'Map';
      const { url } = await uploads.saveImage(req.file);
      const explicit = req.body?.activate !== undefined && req.body.activate !== '';
      const activate = explicit && validate.bool(req.body.activate);
      const s0 = getState(code);
      const map = {
        id: `m_${crypto.randomBytes(6).toString('base64url')}`,
        name,
        url,
        createdAt: Date.now(),
        grid: gridOf(s0, s0.maps.find((m) => m.id === viewOf(code, req.player))),
      };
      update(code, (s) => {
        if (s.maps.length >= MAX_MAPS) throw new UserError(`Scene list is full (max ${MAX_MAPS})`);
        s.maps.push(map);
        if (activate || (!explicit && !hasMap(s, s.activeId))) {
          s.activeId = map.id;
          s.views = {};
          delete s.gmViews[req.player.id];
        } else {
          s.gmViews[req.player.id] = map.id; // prep privately
        }
      });
      rooms.flushRoom(req.room);
      res.status(201).json({ ok: true, map });
    }
  );

  // Show a scene to everyone (id: null clears the table). Individual moves are reset.
  rooms.on('map:activate', { gm: true, rate: 4 }, ({ room, player, data }) => {
    update(room.code, (s) => {
      s.activeId = data.id == null ? null : findMap(s, data.id).id;
      s.views = {};
      delete s.gmViews[player.id];
    });
  });

  rooms.on('map:rename', { gm: true, rate: 4 }, ({ room, data }) => {
    update(room.code, (s) => {
      findMap(s, data.id).name = validate.cleanString(data.name, { max: 60, field: 'map name' });
    });
  });

  rooms.on('map:remove', { gm: true, rate: 4 }, async ({ room, data }) => {
    const removed = update(
      room.code,
      (s) => {
        const map = findMap(s, data.id);
        s.maps = s.maps.filter((m) => m !== map);
        // Never fall back to another (possibly secret) scene: the table goes empty.
        if (s.activeId === map.id) s.activeId = null;
        for (const views of [s.views, s.gmViews]) {
          for (const [pid, id] of Object.entries(views)) if (id === map.id) delete views[pid];
        }
        return map;
      },
      // The scene's tokens, fog, templates... go first, so moved players re-sync cleanly.
      (map) => events.emit('map:removed', { roomCode: room.code, mapId: map.id })
    );
    // Duplicated scenes share image files: delete only when nothing uses them any more.
    for (const url of new Set([removed.url, removed.thumb])) {
      if (url && !urlInUse(room.code, url)) await uploads.remove(url);
    }
  });

  // Grid of the scene the GM is looking at (or `mapId`).
  rooms.on('map:grid', { gm: true, rate: 15 }, ({ room, player, data }) => {
    const mapId = data.mapId != null ? validate.cleanId(data.mapId, 'map id') : viewOf(room.code, player);
    update(room.code, (s) => {
      const map = mapId ? findMap(s, mapId) : null;
      const g = gridOf(s, map);
      if ('type' in data) {
        if (!GRID_TYPES.includes(data.type)) throw new UserError('Invalid grid type');
        g.type = data.type;
      }
      if ('enabled' in data) g.enabled = validate.bool(data.enabled);
      if ('snap' in data) g.snap = validate.bool(data.snap);
      // Size and offsets keep 2 decimals: calibrated cells are rarely whole pixels (F-026).
      if ('size' in data) g.size = round2(validate.clampNumber(data.size, 10, 400, { field: 'grid size' }));
      if ('color' in data) g.color = validate.cleanColor(data.color, g.color);
      if ('opacity' in data) g.opacity = validate.clampNumber(data.opacity, 0, 1, { field: 'grid opacity' });
      if ('offsetX' in data) g.offsetX = round2(validate.clampNumber(data.offsetX, -400, 400, { field: 'grid offset' }));
      if ('offsetY' in data) g.offsetY = round2(validate.clampNumber(data.offsetY, -400, 400, { field: 'grid offset' }));
      if (map) map.grid = g;
      else s.grid = g;
    });
  });

  rooms.onSync(({ socket, room, player }) => {
    socket.emit('map:state', publicState(room.code, player));
    if (player.role === 'gm') socket.emit('map:library', libraryFor(room.code, player));
  });

  services.maps = {
    refresh: broadcast,
    playerViews,
    viewOf,
    emitToMap,
    state: getState,
    update,
    urlInUse,
    gridOf: (code, mapId) => {
      const s = getState(code);
      return gridOf(s, s.maps.find((m) => m.id === mapId));
    },
  };
}
