// Accessibility (F-023): per-scene map descriptions written by the GM, read
// by screen-reader players in the Board list (and shown to everyone there).
//
// State (rooms ns "a11y"): { scenes: { [mapId]: { text, updatedAt } } }
//
// A player only ever gets the description of the scene they are looking at
// (like weather), so the GM can prepare scenes without spoiling them.
//
// Socket events (client -> server):
//   a11y:get   {}                       -> { mapId, text }   member / spectator (own scene only)
//   a11y:set   { mapId?, text }         GM; mapId defaults to the GM's scene; '' clears
// Server -> client:
//   a11y:description { mapId, text }    to everyone viewing that scene (GMs: viewing it)
// services.a11y: { description(code, mapId) }

import { DESCRIPTION_MAX } from '../../../public/js/modules/a11y-logic.js';

export const order = 129; // after maps/scenes (120)

const NS = 'a11y';
const MAX_SCENES = 500;

export function register({ rooms, services, events, validate, UserError }) {
  const state = (code) => {
    const s = rooms.getState(code, NS, null);
    return s && typeof s.scenes === 'object' && s.scenes ? s : { scenes: {} };
  };
  const save = (code, s) => rooms.setState(code, NS, s);
  const viewOf = (code, player) => services.maps?.viewOf?.(code, player) ?? null;
  const textOf = (code, mapId) => (mapId ? state(code).scenes[mapId]?.text ?? '' : '');
  const payload = (code, mapId) => ({ mapId, text: textOf(code, mapId) });

  function cleanText(raw) {
    if (raw === null || raw === undefined) return '';
    if (typeof raw !== 'string') throw new UserError('Description must be text');
    // Keep line breaks (paragraphs), drop other control characters.
    const t = raw.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '').replace(/\n{3,}/g, '\n\n').trim();
    if (t.length > DESCRIPTION_MAX) throw new UserError(`Description is too long (at most ${DESCRIPTION_MAX} characters)`);
    return t;
  }

  rooms.on('a11y:get', { rate: 5, spectator: true }, ({ room, player }) => payload(room.code, viewOf(room.code, player)));

  rooms.on('a11y:set', { gm: true, rate: 4 }, ({ room, player, data }) => {
    const mapId = data.mapId == null ? viewOf(room.code, player) : validate.cleanId(data.mapId, 'scene');
    if (!mapId) throw new UserError('Open a scene first');
    const maps = services.maps?.state?.(room.code)?.maps ?? [];
    if (!maps.some((m) => m.id === mapId)) throw new UserError('Scene not found', 404);
    const text = cleanText(data.text);
    const s = state(room.code);
    if (!text) delete s.scenes[mapId];
    else {
      if (!s.scenes[mapId] && Object.keys(s.scenes).length >= MAX_SCENES) throw new UserError(`At most ${MAX_SCENES} scene descriptions`);
      s.scenes[mapId] = { text, updatedAt: Date.now() };
    }
    save(room.code, s);
    services.maps?.emitToMap?.(room.code, mapId, 'a11y:description', payload(room.code, mapId), { gms: 'viewing' });
    return payload(room.code, mapId);
  });

  rooms.onSync(({ socket, room, player }) => {
    socket.emit('a11y:description', payload(room.code, viewOf(room.code, player)));
  });

  // Deleted with its scene, copied with a duplicate.
  events.on('map:removed', ({ roomCode, mapId }) => {
    const s = rooms.getState(roomCode, NS, null);
    if (!s?.scenes?.[mapId]) return;
    delete s.scenes[mapId];
    save(roomCode, s);
  });
  events.on('map:duplicated', ({ roomCode, fromId, toId }) => {
    const s = rooms.getState(roomCode, NS, null);
    const src = s?.scenes?.[fromId];
    if (!src || s.scenes[toId]) return;
    s.scenes[toId] = { text: src.text, updatedAt: Date.now() };
    save(roomCode, s);
  });

  services.a11y = { description: (code, mapId) => textOf(code, mapId) };

  // Backup (F-036): descriptions follow their scenes.
  services.backup?.register?.(NS, {
    version: 1,
    order: 53,
    export({ code, rooms: r }) {
      const s = r.getState(code, NS, null);
      const scenes = Object.entries(s?.scenes ?? {}).map(([mapId, d]) => ({ mapId, text: d.text }));
      return scenes.length ? { scenes } : null;
    },
    import({ code, rooms: r, warn }, data, ids) {
      const scenes = {};
      for (const d of Array.isArray(data?.scenes) ? data.scenes.slice(0, MAX_SCENES) : []) {
        const mapId = ids.get('map', d?.mapId);
        if (!mapId) continue; // its scene was not restored
        try {
          const text = cleanText(d.text);
          if (text) scenes[mapId] = { text, updatedAt: Date.now() };
        } catch (err) {
          warn(`skipped a scene description (${err.message})`);
        }
      }
      r.setState(code, NS, { scenes });
    },
  });
}
