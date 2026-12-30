// Physical table mode (F-058).
//
// For groups at one physical table: a TV / projector shows the map ("table
// display"), players use their phones (the normal mobile table), the GM runs
// the show from their own device.
//
// The table display is a SPECTATOR (F-046): it opens /tabledisplay.html#watch=TOKEN
// with an ordinary spectator link (label "Table display"), so it is read-only
// through the central refusal in core and sees exactly the shared spectator
// view: party vision, opaque fog, public rolls only, no GM layer, the players'
// main scene. This module only adds how the display LOOKS (camera, rotation,
// real-world scale, overlays), which the GM controls:
//
// Room state `tablemode` = settings (see DEFAULTS in tablemode-logic.js):
//   { camera, region, rotation, scaleMode, inchesPerCell, diagonal, minis,
//     edges, mirrorInit, turn, dice, init, diceSeconds }
// The region (a world rect on one scene) is only sent to the display while it
// is on that scene, so a GM's prep scene never leaks through it.
//
// Socket events
//   tablemode:get       (GM, spectator)  -> { settings, displays? }
//   tablemode:set       (GM)  partial settings; `region: 'view'` + { x, y, w, h } = the GM's
//                             view on the scene the GM is looking at; `region: null` clears it
//   tablemode:identify  (GM)  the displays show which side is which for a few seconds
//   tablemode:report    (spectator) { w, h, ppi, source, view, hotseat } the display's metrics,
//                             kept in memory and shown to the GM only (draws the TV
//                             footprint on the GM's map). Changes no room data.
// Server -> client
//   tablemode:state     (GM: full; spectator: its view) { settings }
//   tablemode:displays  (GM)  { displays: [{ id, w, h, ppi, source, view, mapId, hotseat, since }] }
//   tablemode:identify  (spectator)
//
// HTTP: /tabledisplay.html may be framed by the same origin (the GM's hot-seat
// view embeds it); every other page keeps frame-ancestors 'none'.

import crypto from 'node:crypto';
import {
  normalizeSettings, mergeSettings, settingsView, cleanRegion, cleanReport,
} from '../../../public/js/modules/tablemode-logic.js';

export const order = 215; // after spectator (210)

const NS = 'tablemode';
const MAX_DISPLAYS = 20; // remembered display reports per room

export function register({ app, rooms, events, services, UserError, log }) {
  // ------------------------------------------------------------ HTTP
  // The hot-seat view (GM device) shows the display page in a same-origin iframe.
  app.get('/tabledisplay.html', (req, res, next) => {
    const csp = res.get('Content-Security-Policy');
    if (typeof csp === 'string') res.set('Content-Security-Policy', csp.replace(/frame-ancestors 'none'/, "frame-ancestors 'self'"));
    res.set('X-Frame-Options', 'SAMEORIGIN');
    next();
  });

  // ------------------------------------------------------------ state
  const settingsOf = (code) => normalizeSettings(rooms.getState(code, NS, null));
  const save = (code, s) => rooms.setState(code, NS, s);
  const viewerMap = (code, player) => services.maps?.viewOf?.(code, player) ?? null;

  // code -> Map(socketId -> report)
  const displays = new Map();
  const displayList = (code) => {
    const m = displays.get(code);
    const room = rooms.getRoom(code);
    if (!m || !room) return [];
    for (const sid of [...m.keys()]) if (!room.members.has(sid)) m.delete(sid);
    return [...m.values()].map((d) => ({ ...d }));
  };
  events.on('room:deleted', ({ roomCode }) => displays.delete(roomCode));

  const spectatorIds = (code) => {
    const room = rooms.getRoom(code);
    if (!room) return [];
    return [...new Set(room.members.values())].filter((id) => rooms.isSpectator(room.players.get(id)));
  };

  function push(code) {
    const s = settingsOf(code);
    rooms.emitToGM(code, 'tablemode:state', { settings: s });
    const room = rooms.getRoom(code);
    for (const id of spectatorIds(code)) {
      rooms.emitToPlayer(code, id, 'tablemode:state', { settings: settingsView(s, viewerMap(code, room.players.get(id))) });
    }
  }
  const pushDisplays = (code) => rooms.emitToGM(code, 'tablemode:displays', { displays: displayList(code) });

  // ------------------------------------------------------------ sockets
  rooms.on('tablemode:get', { spectator: true, rate: 5 }, ({ room, player }) => {
    const s = settingsOf(room.code);
    if (player.role === 'gm') return { settings: s, displays: displayList(room.code) };
    if (rooms.isSpectator(player)) return { settings: settingsView(s, viewerMap(room.code, player)) };
    throw new UserError('Only the GM and the table display use table mode settings', 403);
  });

  rooms.on('tablemode:set', { gm: true, rate: 10 }, ({ room, player, data }) => {
    const code = room.code;
    const next = mergeSettings(settingsOf(code), data);
    if (data.region === null) next.region = null;
    else if (data.region === 'view') {
      const mapId = viewerMap(code, player);
      if (!mapId) throw new UserError('Open a scene first');
      const region = cleanRegion(data, mapId);
      if (!region) throw new UserError('That area is too small');
      next.region = region;
      if (data.camera === undefined) next.camera = 'region';
    }
    if (next.camera === 'region' && !next.region) throw new UserError('Set the fixed area first');
    save(code, next);
    push(code);
    return { settings: next };
  });

  rooms.on('tablemode:identify', { gm: true, rate: 1 }, ({ room }) => {
    for (const id of spectatorIds(room.code)) rooms.emitToPlayer(room.code, id, 'tablemode:identify', {});
  });

  rooms.on('tablemode:report', { spectator: true, rate: 4 }, ({ socket, room, player, data }) => {
    if (!rooms.isSpectator(player)) throw new UserError('Only a table display reports', 403);
    let m = displays.get(room.code);
    if (!m) displays.set(room.code, (m = new Map()));
    const prev = m.get(socket.id);
    if (!prev && m.size >= MAX_DISPLAYS) return {};
    const r = cleanReport(data);
    m.set(socket.id, { id: prev?.id ?? crypto.randomBytes(4).toString('hex'), ...r, mapId: viewerMap(room.code, player), since: prev?.since ?? Date.now() });
    if (!prev && !socket.virtual) {
      socket.on('disconnect', () => {
        displays.get(room.code)?.delete(socket.id);
        pushDisplays(room.code);
      });
    }
    pushDisplays(room.code);
    return {};
  });

  rooms.onSync(({ socket, room, player }) => {
    if (player.role === 'gm') {
      socket.emit('tablemode:state', { settings: settingsOf(room.code) });
      socket.emit('tablemode:displays', { displays: displayList(room.code) });
    } else if (rooms.isSpectator(player)) {
      socket.emit('tablemode:state', { settings: settingsView(settingsOf(room.code), viewerMap(room.code, player)) });
    }
  });

  // A removed scene takes its fixed area with it.
  events.on('map:removed', ({ roomCode, mapId }) => {
    const s = rooms.getState(roomCode, NS, null);
    if (!s?.region || s.region.mapId !== mapId) return;
    const next = normalizeSettings(s);
    next.region = null;
    if (next.camera === 'region') next.camera = 'party';
    save(roomCode, next);
    push(roomCode);
  });

  // ------------------------------------------------------------ backup
  // Settings only; display reports are live session state.
  services.backup?.register?.(NS, {
    version: 1,
    order: 96,
    export({ code, rooms: r }) {
      const s = r.getState(code, NS, null);
      return s ? normalizeSettings(s) : null;
    },
    import({ code, rooms: r }, data, ids) {
      const s = normalizeSettings(data);
      const mapId = s.region ? ids.get('map', s.region.mapId) : null;
      s.region = mapId ? cleanRegion(s.region, mapId) : null;
      if (s.camera === 'region' && !s.region) s.camera = 'party';
      r.setState(code, NS, s);
    },
  });

  services.tablemode = {
    settings: settingsOf,
    displays: displayList,
  };
  log.debug?.('[tablemode] ready');
}
