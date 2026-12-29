// Weather & atmosphere (F-054): per-scene particle effects, colour grade and
// lightning, drawn by every client on an overlay above the map.
//
// State (rooms ns "weather"):
//   { scenes: { [mapId]: { ...weather, seed, updatedAt, ambience: [layerId] } } }
//   (weather shape and validation: public/js/modules/weather-logic.js)
//   `ambience` = ids of the audio layers this module added to the scene's mix
//   (preset pairing), so a later preset can replace exactly those.
//
// Nothing here is secret: a player only ever gets the weather of the scene
// they are looking at (prepped scenes stay unspoiled).
//
// Socket events (client -> server):
//   weather:get   {}                                -> { mapId, weather }  member/spectator
//   weather:set   { mapId?, preset?, effects?, wind?, windSpeed?, tint?, tintStrength?,
//                   lightning?, thunder?, ambience? }   GM; mapId defaults to the GM's scene.
//                 Fields not given keep their value (a preset resets them first).
//                 ambience: true also sets the scene's ambience to the preset's loops (F-018),
//                 only for the scene the GM is hearing.
//   weather:clear { mapId?, ambience? }              GM
// Server -> client:
//   weather:state { mapId, weather | null, now }     to everyone viewing that scene
// services.weather: { get(code, mapId), set(code, mapId, input) }

import crypto from 'node:crypto';
import { cleanWeather, isActive, LIMITS, PRESETS } from '../../../public/js/modules/weather-logic.js';

export const order = 128; // after maps/scenes (120) and audio (125)

const NS = 'weather';
const PUBLIC_KEYS = ['effects', 'wind', 'windSpeed', 'tint', 'tintStrength', 'lightning', 'thunder', 'seed', 'preset'];

const newSeed = () => crypto.randomBytes(4).readInt32LE(0);

export function register({ rooms, services, events, validate, UserError }) {
  const fail = (m) => {
    throw new UserError(m);
  };
  const state = (code) => {
    const s = rooms.getState(code, NS, null);
    return s && typeof s.scenes === 'object' && s.scenes ? s : { scenes: {} };
  };
  const save = (code, s) => rooms.setState(code, NS, s);

  const pub = (w) => (w && isActive(w) ? Object.fromEntries(PUBLIC_KEYS.map((k) => [k, w[k]])) : null);
  const viewOf = (code, player) => services.maps?.viewOf?.(code, player) ?? null;

  function requireMap(code, mapId, player) {
    const id = mapId == null ? viewOf(code, player) : validate.cleanId(mapId, 'scene');
    if (!id) throw new UserError('Open a scene first');
    const maps = services.maps?.state?.(code)?.maps ?? [];
    if (!maps.some((m) => m.id === id)) throw new UserError('Scene not found', 404);
    return id;
  }

  function payload(code, mapId) {
    return { mapId, weather: pub(state(code).scenes[mapId]), now: Date.now() };
  }
  function announce(code, mapId) {
    services.maps?.emitToMap?.(code, mapId, 'weather:state', payload(code, mapId), { gms: 'viewing' });
  }

  /** Replace the audio layers we added before with the preset's loops (scene the GM hears only). */
  async function pairAmbience(room, gm, mapId, entry, preset) {
    if (!services.audio || !rooms.hasHandler('audio:layer:add')) return 'unavailable';
    if (viewOf(room.code, gm) !== mapId) return 'other-scene';
    for (const id of entry.ambience ?? []) {
      await rooms.invoke('audio:layer:remove', room, gm, { id }).catch(() => {}); // GM may have removed it already
    }
    entry.ambience = [];
    const loops = PRESETS[preset]?.ambience ?? [];
    if (!loops.length) return 'cleared';
    await rooms.invoke('audio:mix:scene', room, gm, { mapId, enabled: true, copy: false });
    for (const l of loops) {
      try {
        const res = await rooms.invoke('audio:layer:add', room, gm, { trackId: l.trackId, volume: l.volume });
        if (res?.layer?.id) entry.ambience.push(res.layer.id);
      } catch {
        break; // mix full: keep what we have
      }
    }
    return 'set';
  }

  rooms.on('weather:get', { rate: 5, spectator: true }, ({ room, player }) => {
    const mapId = viewOf(room.code, player);
    return mapId ? payload(room.code, mapId) : { mapId: null, weather: null, now: Date.now() };
  });

  rooms.on('weather:set', { gm: true, rate: 8 }, async ({ room, player, data }) => {
    const mapId = requireMap(room.code, data.mapId, player);
    const s = state(room.code);
    const prev = s.scenes[mapId] ?? null;
    if (!prev && Object.keys(s.scenes).length >= LIMITS.scenes) throw new UserError(`At most ${LIMITS.scenes} scenes with weather`);
    const clean = cleanWeather(data, { base: prev, fail });
    const entry = {
      ...clean,
      seed: prev && !data.preset ? prev.seed : newSeed(),
      updatedAt: Date.now(),
      ambience: prev?.ambience ?? [],
    };
    let ambience = null;
    if (validate.bool(data.ambience) && clean.preset) ambience = await pairAmbience(room, player, mapId, entry, clean.preset);
    const fresh = state(room.code); // the awaits above may have let another change in
    fresh.scenes[mapId] = entry;
    save(room.code, fresh);
    announce(room.code, mapId);
    return { mapId, weather: pub(entry), ambience };
  });

  rooms.on('weather:clear', { gm: true, rate: 8 }, async ({ room, player, data }) => {
    const mapId = requireMap(room.code, data.mapId, player);
    const entry = state(room.code).scenes[mapId];
    if (!entry) return { mapId, weather: null };
    let ambience = null;
    if (validate.bool(data.ambience)) ambience = await pairAmbience(room, player, mapId, entry, 'clear');
    const fresh = state(room.code);
    delete fresh.scenes[mapId];
    save(room.code, fresh);
    announce(room.code, mapId);
    return { mapId, weather: null, ambience };
  });

  rooms.onSync(({ socket, room, player }) => {
    const mapId = viewOf(room.code, player);
    socket.emit('weather:state', mapId ? payload(room.code, mapId) : { mapId: null, weather: null, now: Date.now() });
  });

  // Scenes: weather is deleted with its scene and copied with a duplicate.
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
    // The copy has its own lightning seed and no audio layers of ours (audio copies its own mix).
    s.scenes[toId] = { ...structuredClone(src), seed: newSeed(), ambience: [], updatedAt: Date.now() };
    save(roomCode, s);
    announce(roomCode, toId);
  });

  services.weather = {
    get: (code, mapId) => pub(state(code).scenes[mapId]),
    /** Trusted helper (e.g. cinematic scenes): validate and set a scene's weather. */
    set(code, mapId, input) {
      const s = state(code);
      const prev = s.scenes[mapId] ?? null;
      s.scenes[mapId] = { ...cleanWeather(input, { base: prev, fail }), seed: prev?.seed ?? newSeed(), updatedAt: Date.now(), ambience: prev?.ambience ?? [] };
      save(code, s);
      announce(code, mapId);
      return pub(s.scenes[mapId]);
    },
  };

  // Backup (F-036): per-scene weather; audio layer ids are session bookkeeping and stay out.
  services.backup?.register?.(NS, {
    version: 1,
    order: 52,
    export({ code, rooms: r }) {
      const s = r.getState(code, NS, null);
      const scenes = Object.entries(s?.scenes ?? {}).map(([mapId, w]) => ({ mapId, ...pub(w) })).filter((w) => w.effects);
      return scenes.length ? { scenes } : null;
    },
    import({ code, rooms: r, warn }, data, ids) {
      const scenes = {};
      for (const w of Array.isArray(data?.scenes) ? data.scenes.slice(0, LIMITS.scenes) : []) {
        const mapId = ids.get('map', w?.mapId);
        if (!mapId) continue; // its scene was not restored
        try {
          scenes[mapId] = { ...cleanWeather({ ...w, preset: undefined }, { fail }), preset: Object.hasOwn(PRESETS, w.preset) ? w.preset : null, seed: Number.isInteger(w.seed) ? w.seed | 0 : newSeed(), updatedAt: Date.now(), ambience: [] };
        } catch (err) {
          warn(`skipped the weather of a scene (${err.message})`);
        }
      }
      r.setState(code, NS, { scenes });
    },
  });
}
