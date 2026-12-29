// Maps: GM uploads battle maps, picks the active one, configures the grid.
//
// State (rooms ns "maps"):
//   { maps: [{ id, name, url, createdAt }], activeId, grid: { enabled, size, snap, color, opacity, offsetX, offsetY } }
//
// Players only ever receive the active map (`map:state`); the full library is
// sent to GMs only (`map:library`) so prepared maps are not spoiled.
// Emits server event 'map:removed' ({ roomCode, mapId }) for other modules.
// services.maps: `refresh(code)` re-sends map:state; `playerViews` is a list of
// (code, map) => map filters applied to the active map sent to non-GM players
// (the fog module swaps in a masked image so fogged pixels never reach players).

import crypto from 'node:crypto';

const NS = 'maps';
const MAX_MAPS = 50;
const MAX_MAP_BYTES = 20 * 1024 * 1024;

export const DEFAULT_GRID = Object.freeze({ enabled: true, size: 70, snap: true, color: '#000000', opacity: 0.35, offsetX: 0, offsetY: 0 });
const INITIAL = { maps: [], activeId: null, grid: { ...DEFAULT_GRID } };

export function register({ app, rooms, uploads, events, services, validate, UserError }) {
  const getState = (code) => rooms.getState(code, NS, null) ?? structuredClone(INITIAL);

  const playerViews = [];
  const publicState = (code, forGM = true) => {
    const s = getState(code);
    let active = s.maps.find((m) => m.id === s.activeId) ?? null;
    if (active && !forGM) for (const view of playerViews) active = view(code, active);
    return { active, grid: { ...DEFAULT_GRID, ...s.grid } };
  };

  // GMs get the real map; everyone else gets it through the playerViews filters.
  const emitState = (code) => {
    rooms.emitToGM(code, 'map:state', publicState(code, true));
    rooms.io.to(code).except(`${code}:gm`).emit('map:state', publicState(code, false));
  };

  const broadcast = (code) => {
    emitState(code);
    rooms.emitToGM(code, 'map:library', { maps: getState(code).maps, activeId: getState(code).activeId });
  };

  const findMap = (state, id) => {
    const map = state.maps.find((m) => m.id === validate.cleanId(id, 'map id'));
    if (!map) throw new UserError('Map not found', 404);
    return map;
  };

  // Upload a map image (GM only). multipart/form-data: file, name, activate
  app.post(
    '/api/rooms/:code/maps',
    rooms.httpAuth({ gm: true }),
    uploads.single({ field: 'file', maxBytes: MAX_MAP_BYTES }),
    async (req, res) => {
      const code = req.room.code;
      if (getState(code).maps.length >= MAX_MAPS) throw new UserError(`Map library is full (max ${MAX_MAPS})`);
      const fallbackName = (req.file?.originalname ?? 'Map').replace(/\.[^.]+$/, '');
      const name = validate.cleanString(req.body?.name || fallbackName, { max: 60, field: 'map name', allowEmpty: true }) || 'Map';
      const { url } = await uploads.saveImage(req.file);
      const map = { id: `m_${crypto.randomBytes(6).toString('base64url')}`, name, url, createdAt: Date.now() };
      rooms.mutate(code, NS, INITIAL, (s) => {
        s.maps.push(map);
        if (!s.activeId || validate.bool(req.body?.activate)) s.activeId = map.id;
      });
      rooms.flushRoom(req.room);
      broadcast(code);
      res.status(201).json({ ok: true, map });
    }
  );

  rooms.on('map:activate', { gm: true, rate: 4 }, ({ room, data }) => {
    rooms.mutate(room.code, NS, INITIAL, (s) => {
      s.activeId = data.id == null ? null : findMap(s, data.id).id;
    });
    broadcast(room.code);
  });

  rooms.on('map:rename', { gm: true, rate: 4 }, ({ room, data }) => {
    rooms.mutate(room.code, NS, INITIAL, (s) => {
      findMap(s, data.id).name = validate.cleanString(data.name, { max: 60, field: 'map name' });
    });
    broadcast(room.code);
  });

  rooms.on('map:remove', { gm: true, rate: 4 }, async ({ room, data }) => {
    let removed;
    rooms.mutate(room.code, NS, INITIAL, (s) => {
      removed = findMap(s, data.id);
      s.maps = s.maps.filter((m) => m !== removed);
      if (s.activeId === removed.id) s.activeId = s.maps.at(-1)?.id ?? null;
    });
    await uploads.remove(removed.url);
    events.emit('map:removed', { roomCode: room.code, mapId: removed.id });
    broadcast(room.code);
  });

  rooms.on('map:grid', { gm: true, rate: 15 }, ({ room, data }) => {
    rooms.mutate(room.code, NS, INITIAL, (s) => {
      const g = { ...DEFAULT_GRID, ...s.grid };
      if ('enabled' in data) g.enabled = validate.bool(data.enabled);
      if ('snap' in data) g.snap = validate.bool(data.snap);
      if ('size' in data) g.size = validate.clampInt(data.size, 10, 400, { field: 'grid size' });
      if ('color' in data) g.color = validate.cleanColor(data.color, g.color);
      if ('opacity' in data) g.opacity = validate.clampNumber(data.opacity, 0, 1, { field: 'grid opacity' });
      if ('offsetX' in data) g.offsetX = validate.clampInt(data.offsetX, -400, 400, { field: 'grid offset' });
      if ('offsetY' in data) g.offsetY = validate.clampInt(data.offsetY, -400, 400, { field: 'grid offset' });
      s.grid = g;
    });
    emitState(room.code);
  });

  rooms.onSync(({ socket, room, player }) => {
    socket.emit('map:state', publicState(room.code, player.role === 'gm'));
    if (player.role === 'gm') socket.emit('map:library', { maps: getState(room.code).maps, activeId: getState(room.code).activeId });
  });

  services.maps = { refresh: broadcast, playerViews };
}
