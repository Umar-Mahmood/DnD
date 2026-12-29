// Ruler & AoE templates (F-005).
//
// State (rooms ns "measure"):
//   {
//     settings:  { [mapId | '_']: { feetPerSquare, diagonal } }   scale per map ('_' = no map)
//     templates: { [id]: { id, mapId, ownerId, shape, x, y, angle, size, width?, height?, color, label } }
//   }
//   x, y     template origin in map pixels (cone/line apex, sphere/cylinder/cube centre)
//   angle    degrees, 0 = pointing right, clockwise (canvas y axis points down)
//   size     feet: cone/line length, sphere/cylinder radius, cube side
//   width    line width in feet; height: cylinder height in feet (display only)
//
// Client -> server
//   measure:ruler            { points: [[x,y],...], color?, end? }   live ruler, relayed to the others
//   measure:template:add     { shape, x, y, angle, size, width?, height?, color?, label? }
//   measure:template:update  { id, ...any of the above }   owner or GM; high rate while dragging
//   measure:template:remove  { id }                        owner or GM
//   measure:template:clear   { mine? }                     GM: all on the active map; player: own only
//   measure:settings         { feetPerSquare?, diagonal? } GM; applies to the active map
// Server -> client
//   measure:state  { settings, templates: [...] }  on sync and after bulk changes
//   measure:ruler  { by, name, color, points, end }
//   measure:template:added / :updated (template)   :removed { id }
//
// Rulers are never stored. Templates and settings persist in room state and
// are dropped together with their map.
//
// Fog (QA O6): a GM's template on a fogged map is only sent to players while
// its origin (cone/line apex, sphere/cube/cylinder centre) is revealed, like
// GM drawings; fog changes re-send measure:state.

import crypto from 'node:crypto';

const NS = 'measure';
export const SHAPES = ['cone', 'line', 'sphere', 'cube', 'cylinder'];
export const DIAGONAL_RULES = ['5', '5105', 'euclid'];
export const DEFAULT_SETTINGS = Object.freeze({ feetPerSquare: 5, diagonal: '5' });
export const LIMITS = Object.freeze({
  roomTemplates: 200,
  playerTemplates: 30,
  rulerPoints: 32,
  minFeet: 1,
  maxFeet: 1000,
});
const COORD_LIMIT = 100000;
const DEFAULT_COLOR = '#d4a937';

const INITIAL = () => ({ settings: {}, templates: {} });

export function register({ rooms, events, services, validate, UserError }) {
  const state = (code) => {
    const s = rooms.getState(code, NS, null) ?? INITIAL();
    s.settings ??= {};
    s.templates ??= {};
    return s;
  };
  // The scene a player is looking at (F-009 scenes); without a player: the players' main scene.
  const activeMapId = (code, player) => services.maps?.viewOf?.(code, player) ?? rooms.getState(code, 'maps', null)?.activeId ?? null;
  const mapKey = (mapId) => mapId ?? '_';
  const settingsFor = (code, mapId) => ({ ...DEFAULT_SETTINGS, ...state(code).settings[mapKey(mapId)] });
  const canControl = (player, t) => rooms.isGM(player) || t.ownerId === player.id;

  /** Is this a GM template whose origin lies in fog (kept from players)? */
  function fogHides(code, t) {
    if (!t.mapId || !services.fog?.isRevealed) return false;
    const owner = rooms.getRoom(code)?.players.get(t.ownerId);
    if (!owner || !rooms.isGM(owner)) return false;
    return !services.fog.isRevealed(code, t.mapId, t.x, t.y);
  }
  const toGMs = (code, sender) => (sender ? sender.to(`${code}:gm`) : rooms.io.to(`${code}:gm`));
  /**
   * Send a template change, respecting fog: players get it only while it is
   * visible to them, and a removal when it just went into fog.
   * `wasHidden` = fogHides() before the change (null for a new template).
   */
  function sendTemplate(code, t, event, payload, { sender = null, wasHidden = null } = {}) {
    const hidden = event === 'measure:template:removed' ? wasHidden : fogHides(code, t);
    if (!hidden) return emitToMap(code, t.mapId, event, payload, { sender });
    toGMs(code, sender).emit(event, payload);
    if (event === 'measure:template:updated' && wasHidden === false) {
      emitToMap(code, t.mapId, 'measure:template:removed', { id: t.id }, { gms: 'none' });
    }
  }

  // Players only get the templates of the scene they are in; the GM gets all.
  const snapshot = (code, player = null) => {
    const s = state(code);
    let templates = Object.values(s.templates);
    let settings = s.settings;
    if (player && !rooms.isGM(player)) {
      const mapId = activeMapId(code, player);
      templates = templates.filter((t) => t.mapId === mapId && !fogHides(code, t));
      // Only the player's own scene: other keys would list the ids of prepared scenes.
      const own = s.settings?.[mapKey(mapId)];
      settings = own ? { [mapKey(mapId)]: own } : {};
    }
    return { settings, templates };
  };
  const broadcastState = (code) => {
    const room = rooms.getRoom(code);
    for (const pid of new Set(room?.members.values() ?? [])) {
      const p = room.players.get(pid);
      if (p) rooms.emitToPlayer(code, pid, 'measure:state', snapshot(code, p));
    }
  };
  /** Emit to whoever looks at `mapId` (GMs: always, or only when `gms` is 'viewing'). */
  const emitToMap = (code, mapId, event, data, { sender = null, gms = 'all' } = {}) => {
    if (services.maps?.emitToMap) return services.maps.emitToMap(code, mapId, event, data, { sender, gms });
    (sender ? sender.to(code) : rooms.io.to(code)).emit(event, data);
  };

  const coord = (v, field) => validate.clampNumber(v, -COORD_LIMIT, COORD_LIMIT, { field });
  const feet = (v, field) => Math.round(validate.clampNumber(v, LIMITS.minFeet, LIMITS.maxFeet, { field }) * 10) / 10;
  const angle = (v) => {
    const a = validate.clampNumber(v, -1e6, 1e6, { field: 'angle' }) % 360;
    return Math.round((a < 0 ? a + 360 : a) * 100) / 100;
  };
  const shapeOf = (v) => {
    if (!SHAPES.includes(v)) throw new UserError(`Shape must be one of: ${SHAPES.join(', ')}`);
    return v;
  };

  const findTemplate = (code, id) => {
    const t = state(code).templates[validate.cleanId(id, 'template id')];
    if (!t) throw new UserError('Template not found', 404);
    return t;
  };

  /** Apply the editable fields present in `data` to template `t` (validated). */
  function applyFields(t, data) {
    if ('x' in data) t.x = coord(data.x, 'x');
    if ('y' in data) t.y = coord(data.y, 'y');
    if ('angle' in data) t.angle = angle(data.angle);
    if ('size' in data) t.size = feet(data.size, 'size');
    if ('color' in data) t.color = validate.cleanColor(data.color, t.color ?? DEFAULT_COLOR);
    if ('label' in data) t.label = validate.cleanString(data.label, { max: 40, allowEmpty: true, field: 'label' });
    if (t.shape === 'line') t.width = 'width' in data ? feet(data.width, 'width') : (t.width ?? 5);
    else delete t.width;
    if (t.shape === 'cylinder') t.height = 'height' in data ? feet(data.height, 'height') : (t.height ?? 20);
    else delete t.height;
    return t;
  }

  rooms.onSync(({ socket, room, player }) => socket.emit('measure:state', snapshot(room.code, player)));

  // A player who leaves mid-measure must not leave a frozen ruler behind.
  rooms.onLeave(({ room, player }) => {
    rooms.emit(room.code, 'measure:ruler', { by: player.id, name: player.name, color: DEFAULT_COLOR, points: [], end: true });
  });

  events.on('map:removed', ({ roomCode, mapId }) => {
    const s = rooms.getState(roomCode, NS, null);
    if (!s) return;
    let changed = false;
    rooms.mutate(roomCode, NS, INITIAL(), (st) => {
      for (const [id, t] of Object.entries(st.templates ?? {})) {
        if (t.mapId === mapId) {
          delete st.templates[id];
          changed = true;
        }
      }
      if (st.settings?.[mapKey(mapId)]) {
        delete st.settings[mapKey(mapId)];
        changed = true;
      }
    });
    if (changed) broadcastState(roomCode);
  });

  // Fog moved: GM templates may have come into / gone out of view. Debounced
  // (fog ops arrive in bursts while brushing); only when such a template exists.
  const fogTimers = new Map();
  events.on('room:deleted', ({ roomCode }) => {
    clearTimeout(fogTimers.get(roomCode));
    fogTimers.delete(roomCode);
  });
  events.on('fog:changed', ({ roomCode, mapId }) => {
    const gmTemplate = Object.values(state(roomCode).templates).some((t) => t.mapId === mapId && rooms.isGM(rooms.getRoom(roomCode)?.players.get(t.ownerId) ?? {}));
    if (!gmTemplate || fogTimers.has(roomCode)) return;
    fogTimers.set(
      roomCode,
      setTimeout(() => {
        fogTimers.delete(roomCode);
        if (rooms.getRoom(roomCode)) broadcastState(roomCode);
      }, 50)
    );
  });

  // ------------------------------------------------------------------ ruler
  // Interactive stream: clients send at most ~16 updates/sec while dragging.
  rooms.on('measure:ruler', { rate: 25 }, ({ socket, room, player, data }) => {
    const raw = data.points ?? [];
    if (!Array.isArray(raw)) throw new UserError('points must be a list');
    if (raw.length > LIMITS.rulerPoints) throw new UserError(`A ruler has at most ${LIMITS.rulerPoints} points`);
    const points = raw.map((p) => {
      if (!Array.isArray(p) || p.length !== 2) throw new UserError('Invalid ruler point');
      return [coord(p[0], 'x'), coord(p[1], 'y')];
    });
    const end = validate.bool(data.end);
    if (!end && points.length < 2) throw new UserError('A ruler needs two points');
    const color = validate.cleanColor(data.color, DEFAULT_COLOR);
    emitToMap(room.code, activeMapId(room.code, player), 'measure:ruler', { by: player.id, name: player.name, color, points, end }, { sender: socket, gms: 'viewing' });
    return {};
  });

  // -------------------------------------------------------------- templates
  rooms.on('measure:template:add', { rate: 5 }, ({ room, player, data }) => {
    const s = state(room.code);
    const all = Object.values(s.templates);
    if (all.length >= LIMITS.roomTemplates) throw new UserError(`Too many templates (max ${LIMITS.roomTemplates})`);
    if (!rooms.isGM(player) && all.filter((t) => t.ownerId === player.id).length >= LIMITS.playerTemplates) {
      throw new UserError(`You can place at most ${LIMITS.playerTemplates} templates — delete some first`);
    }
    const shape = shapeOf(data.shape);
    const template = applyFields(
      {
        id: `a_${crypto.randomBytes(6).toString('base64url')}`,
        mapId: activeMapId(room.code, player),
        ownerId: player.id,
        shape,
        x: 0,
        y: 0,
        angle: 0,
        size: 5,
        color: DEFAULT_COLOR,
        label: '',
      },
      { x: 0, y: 0, angle: 0, ...data, size: data.size ?? 5 }
    );
    rooms.mutate(room.code, NS, INITIAL(), (st) => {
      st.templates ??= {};
      st.templates[template.id] = template;
    });
    sendTemplate(room.code, template, 'measure:template:added', template);
    return { template };
  });

  // Sent while dragging/rotating, so it echoes to everyone except the sender.
  rooms.on('measure:template:update', { rate: 30 }, ({ socket, room, player, data }) => {
    const t = findTemplate(room.code, data.id);
    if (!canControl(player, t)) throw new UserError('That template belongs to someone else', 403);
    const wasHidden = fogHides(room.code, t);
    const next = applyFields({ ...t }, data);
    Object.assign(t, next);
    if (!('width' in next)) delete t.width;
    if (!('height' in next)) delete t.height;
    rooms.setState(room.code, NS, state(room.code));
    sendTemplate(room.code, t, 'measure:template:updated', t, { sender: socket, wasHidden });
    return { template: t };
  });

  rooms.on('measure:template:remove', { rate: 10 }, ({ room, player, data }) => {
    const t = findTemplate(room.code, data.id);
    if (!canControl(player, t)) throw new UserError('That template belongs to someone else', 403);
    const wasHidden = fogHides(room.code, t);
    rooms.mutate(room.code, NS, INITIAL(), (st) => {
      delete st.templates[t.id];
    });
    sendTemplate(room.code, t, 'measure:template:removed', { id: t.id }, { wasHidden });
    return {};
  });

  rooms.on('measure:template:clear', { rate: 2 }, ({ room, player, data }) => {
    const onlyMine = !rooms.isGM(player) || validate.bool(data.mine);
    const mapId = activeMapId(room.code, player);
    let removed = 0;
    rooms.mutate(room.code, NS, INITIAL(), (st) => {
      for (const [id, t] of Object.entries(st.templates ?? {})) {
        if (t.mapId !== mapId) continue;
        if (onlyMine && t.ownerId !== player.id) continue;
        delete st.templates[id];
        removed++;
      }
    });
    if (removed) broadcastState(room.code);
    return { removed };
  });

  // --------------------------------------------------------------- settings
  rooms.on('measure:settings', { gm: true, rate: 5 }, ({ room, player, data }) => {
    const mapId = activeMapId(room.code, player);
    const next = settingsFor(room.code, mapId);
    if ('feetPerSquare' in data) {
      next.feetPerSquare = Math.round(validate.clampNumber(data.feetPerSquare, 0.5, 1000, { field: 'feet per square' }) * 10) / 10;
    }
    if ('diagonal' in data) {
      if (!DIAGONAL_RULES.includes(data.diagonal)) throw new UserError('Unknown diagonal rule');
      next.diagonal = data.diagonal;
    }
    rooms.mutate(room.code, NS, INITIAL(), (st) => {
      st.settings ??= {};
      st.settings[mapKey(mapId)] = next;
    });
    broadcastState(room.code);
    return { settings: next };
  });

  // For later modules (e.g. F-031 saving-throw prompts for AoE templates).
  services.measure = {
    /** Templates on a map (default: the active map). */
    templates(code, mapId = activeMapId(code)) {
      return Object.values(state(code).templates)
        .filter((t) => t.mapId === mapId)
        .map((t) => ({ ...t }));
    },
    settings: (code, mapId = activeMapId(code)) => settingsFor(code, mapId),
  };
}
