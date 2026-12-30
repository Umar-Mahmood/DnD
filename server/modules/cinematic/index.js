// Cinematic mode (F-055): the GM prepares cinematics (camera waypoints on a
// scene's map, title cards, typed narration, image reveals, fades) and plays
// one for all or chosen players. Clients render it from the script and a server
// timestamp, so everyone sees the same moment (like audio); late joiners start
// mid-way. Each viewer may skip; the GM sees who is still watching.
//
// State (rooms ns "cinematic"):
//   { list: [{ id, ...script, createdAt, updatedAt }],
//     live: null | { id, script, startedAt, audience: [playerId] | null, stream, skipped: [playerId], by } }
//   (script shape + validation: public/js/modules/cinematic-logic.js)
//
// Hidden info: players never receive the list. A script reaches a player only
// when it is played for them (cinematic:start), and only while it is live.
//
// Socket events (client -> server):
//   cinematic:time   {}                       -> { now }            anyone (clock sync; spectators too)
//   cinematic:get    {}                       -> { live }           the live cinematic if it is for me
//   cinematic:skip   {}                                             a viewer stops watching
//   GM only:
//   cinematic:list   {}                       -> { cinematics, status }
//   cinematic:save   { cinematic: { id?, ...script } } -> { cinematic }
//   cinematic:remove { id }
//   cinematic:play   { id, playerIds?, stream?, moveToScene?, music? } -> { live }
//                    playerIds: null/absent = every player (and late joiners); stream (default
//                    true) = the stream view watches too; moveToScene = move the audience to the
//                    cinematic's scene first; music (default true) = start its music cue (F-018).
//   cinematic:stop   {}
// HTTP: POST /api/rooms/:code/cinematic/image (GM, multipart `file`) -> { url }
// Server -> client:
//   cinematic:start   { id, script, startedAt, now }     audience
//   cinematic:end     { id }                             everyone
//   cinematic:library { cinematics }                     GMs
//   cinematic:status  { live: { id, name, startedAt, total, watchers } | null, now }   GMs

import crypto from 'node:crypto';
import { cleanScript, timeline, runtime, watchers, LIMITS, PRE_ROLL } from '../../../public/js/modules/cinematic-logic.js';

export const order = 129; // after maps/scenes (120), audio (125), weather (128)

const NS = 'cinematic';
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const newId = () => `cin_${crypto.randomBytes(8).toString('base64url')}`;

export function register({ app, rooms, uploads, services, events, validate, UserError, httpRateLimit, log }) {
  const fail = (m) => {
    throw new UserError(m);
  };
  const text = (v, max, multiline = false) => {
    if (v === undefined || v === null) return '';
    return validate.cleanString(v, { max, allowEmpty: true, multiline });
  };
  const url = (v) => {
    try {
      return validate.cleanUploadUrl(v, { allowEmpty: false });
    } catch {
      return null;
    }
  };
  const clean = (input) => cleanScript(input, { fail, text, url });

  const state = (code) => {
    const s = rooms.getState(code, NS, null);
    if (s && Array.isArray(s.list)) return s;
    return { list: [], live: null };
  };
  const save = (code, s) => rooms.setState(code, NS, s);
  const timers = new Map(); // room code -> auto-end timer

  function onlineIds(code) {
    const room = rooms.getRoom(code);
    return new Set(room ? room.members.values() : []);
  }

  function inAudience(live, player) {
    if (!live || !player || player.role === 'gm') return false;
    if (rooms.isSpectator?.(player) || player.role === 'spectator') return !!live.stream;
    if (live.skipped.includes(player.id)) return false;
    return live.audience == null || live.audience.includes(player.id);
  }

  const startPayload = (live) => ({ id: live.id, script: live.script, startedAt: live.startedAt, now: Date.now() });

  function status(code) {
    const live = state(code).live;
    if (!live) return { live: null, now: Date.now() };
    const room = rooms.getRoom(code);
    const online = onlineIds(code);
    const seats = [...(room?.players.values() ?? [])].filter((p) => p.role !== 'gm' && p.role !== 'spectator' && !rooms.isSpectator?.(p));
    const audience = live.audience == null ? seats : live.audience.map((id) => room?.players.get(id)).filter(Boolean);
    return {
      live: {
        id: live.id,
        name: live.script.name,
        startedAt: live.startedAt,
        total: timeline(live.script).total,
        stream: !!live.stream,
        watchers: watchers(live, audience.map((p) => ({ id: p.id, name: p.name, online: online.has(p.id) })), Date.now()),
      },
      now: Date.now(),
    };
  }
  const sendStatus = (code) => rooms.emitToGM(code, 'cinematic:status', status(code));
  const sendLibrary = (code) => rooms.emitToGM(code, 'cinematic:library', { cinematics: state(code).list });

  function end(code, id = null) {
    clearTimeout(timers.get(code));
    timers.delete(code);
    const s = state(code);
    if (!s.live || (id && s.live.id !== id)) return false;
    const was = s.live.id;
    s.live = null;
    save(code, s);
    rooms.emit(code, 'cinematic:end', { id: was });
    sendStatus(code);
    return true;
  }

  /** Arm the auto-end timer (or end at once when it is already over, e.g. after a restart). */
  function arm(code) {
    const live = state(code).live;
    if (!live) return;
    const endsAt = live.startedAt + (runtime(live.script) - PRE_ROLL) * 1000 + 500;
    clearTimeout(timers.get(code));
    if (endsAt <= Date.now()) {
      end(code);
      return;
    }
    timers.set(code, setTimeout(() => end(code, live.id), Math.min(2 ** 31 - 1, endsAt - Date.now())));
  }

  events.on('room:deleted', ({ roomCode }) => {
    clearTimeout(timers.get(roomCode));
    timers.delete(roomCode);
  });

  function requireMap(code, mapId) {
    if (mapId == null) return null;
    const maps = services.maps?.state?.(code)?.maps ?? [];
    if (!maps.some((m) => m.id === mapId)) throw new UserError('Scene not found', 404);
    return mapId;
  }
  function find(code, id) {
    const c = typeof id === 'string' ? state(code).list.find((x) => x.id === id) : null;
    if (!c) throw new UserError('Cinematic not found', 404);
    return c;
  }

  // ---------------------------------------------------------------- sockets

  rooms.on('cinematic:time', { rate: 8, spectator: true }, () => ({ now: Date.now() }));

  rooms.on('cinematic:get', { rate: 4, spectator: true }, ({ room, player }) => {
    const live = state(room.code).live;
    return { live: live && (inAudience(live, player) || player.role === 'gm') ? startPayload(live) : null, now: Date.now() };
  });

  rooms.on('cinematic:skip', { rate: 4 }, ({ room, player }) => {
    const s = state(room.code);
    if (!s.live || player.role === 'gm') return { skipped: false };
    if (!inAudience(s.live, player)) return { skipped: false };
    s.live.skipped.push(player.id);
    save(room.code, s);
    sendStatus(room.code);
    return { skipped: true };
  });

  rooms.on('cinematic:list', { gm: true, rate: 4 }, ({ room }) => ({ cinematics: state(room.code).list, status: status(room.code) }));

  rooms.on('cinematic:save', { gm: true, rate: 6 }, ({ room, data }) => {
    const input = validate.asObject(data.cinematic);
    const script = clean(input);
    requireMap(room.code, script.mapId);
    const s = state(room.code);
    let item;
    if (input.id != null) {
      const prev = find(room.code, input.id);
      item = { ...prev, ...script, id: prev.id, updatedAt: Date.now() };
      s.list[s.list.indexOf(prev)] = item;
    } else {
      if (s.list.length >= LIMITS.cinematics) throw new UserError(`At most ${LIMITS.cinematics} cinematics per room`);
      item = { id: newId(), ...script, createdAt: Date.now(), updatedAt: Date.now() };
      s.list.push(item);
    }
    save(room.code, s);
    sendLibrary(room.code);
    return { cinematic: item };
  });

  rooms.on('cinematic:remove', { gm: true, rate: 6 }, ({ room, data }) => {
    const item = find(room.code, data.id);
    const s = state(room.code);
    s.list.splice(s.list.indexOf(item), 1);
    save(room.code, s);
    sendLibrary(room.code);
    return { removed: item.id };
  });

  rooms.on('cinematic:play', { gm: true, rate: 2 }, async ({ room, player, data }) => {
    const item = find(room.code, data.id);
    const script = clean(item); // re-validated: the stored copy may predate a limit change
    let audience = null;
    if (data.playerIds != null) {
      if (!Array.isArray(data.playerIds) || !data.playerIds.length) throw new UserError('Choose at least one player');
      audience = [...new Set(data.playerIds.slice(0, 64))].map((id) => validate.cleanId(id, 'player'));
      for (const id of audience) {
        const p = room.players.get(id);
        if (!p || p.role === 'gm' || p.role === 'spectator') throw new UserError('Player not found', 404);
      }
    }
    const notes = [];
    if (validate.bool(data.moveToScene) && script.mapId && rooms.hasHandler('scene:move')) {
      try {
        await rooms.invoke('scene:move', room, player, audience ? { id: script.mapId, playerIds: audience } : { id: script.mapId });
      } catch (err) {
        notes.push(`Could not move players: ${err.message}`);
      }
    }
    if (script.musicTrackId && data.music !== false && rooms.hasHandler('audio:music:play')) {
      try {
        await rooms.invoke('audio:music:play', room, player, { trackId: script.musicTrackId });
      } catch (err) {
        notes.push(`Music cue skipped: ${err.message}`);
      }
    }
    const s = state(room.code);
    if (s.live) rooms.emit(room.code, 'cinematic:end', { id: s.live.id }); // replaces the one playing
    const live = {
      id: newId(),
      script: { ...script, sourceId: item.id },
      startedAt: Date.now() + PRE_ROLL * 1000, // everyone gets the pre-roll in sync
      audience,
      stream: data.stream !== false,
      skipped: [],
      by: player.id,
    };
    s.live = live;
    save(room.code, s);
    const room2 = rooms.getRoom(room.code);
    for (const id of onlineIds(room.code)) {
      const p = room2?.players.get(id);
      if (inAudience(live, p)) rooms.emitToPlayer(room.code, id, 'cinematic:start', startPayload(live));
    }
    arm(room.code);
    sendStatus(room.code);
    return { live: startPayload(live), notes };
  });

  rooms.on('cinematic:stop', { gm: true, rate: 4 }, ({ room }) => ({ stopped: end(room.code) }));

  rooms.onSync(({ socket, room, player }) => {
    const s = state(room.code);
    if (s.live) arm(room.code); // ends it at once if it ran out while the room slept
    const live = state(room.code).live;
    if (live && inAudience(live, player)) socket.emit('cinematic:start', startPayload(live));
    if (player.role === 'gm') {
      socket.emit('cinematic:library', { cinematics: s.list });
      socket.emit('cinematic:status', status(room.code));
    } else if (live) sendStatus(room.code); // a viewer (re)joined
  });
  rooms.onLeave(({ room }) => {
    if (state(room.code).live) sendStatus(room.code);
  });

  events.on('map:removed', ({ roomCode, mapId }) => {
    const s = rooms.getState(roomCode, NS, null);
    if (!s?.list?.some((c) => c.mapId === mapId)) return;
    for (const c of s.list) if (c.mapId === mapId) c.mapId = null; // plays over black from now on
    save(roomCode, s);
    sendLibrary(roomCode);
  });

  // ------------------------------------------------------------------- HTTP
  const imageLimit = httpRateLimit({ name: 'cinematic-image', key: 'room', windowMs: 60_000, max: 30 });
  app.post(
    '/api/rooms/:code/cinematic/image',
    rooms.httpAuth({ gm: true }),
    imageLimit,
    uploads.single({ field: 'file', maxBytes: MAX_IMAGE_BYTES }),
    async (req, res) => {
      if (!req.file?.buffer?.length) throw new UserError('No file uploaded');
      const { url: saved } = await uploads.saveImage(req.file);
      res.status(201).json({ ok: true, url: saved });
    }
  );

  services.cinematic = {
    live: (code) => state(code).live,
    stop: (code) => end(code),
  };

  // Backup (F-036): the prepared cinematics (never the live one).
  services.backup?.register?.(NS, {
    version: 1,
    order: 88,
    async export({ code, rooms: r, uploadRef }) {
      const s = r.getState(code, NS, null);
      if (!s?.list?.length) return null;
      const list = [];
      for (const c of s.list) {
        const shots = [];
        for (const sh of c.shots) shots.push({ ...sh, image: sh.image ? await uploadRef(sh.image) : null });
        list.push({ ...c, shots });
      }
      return { list };
    },
    async import(ctx, data, ids) {
      const list = [];
      for (const c of Array.isArray(data?.list) ? data.list.slice(0, LIMITS.cinematics) : []) {
        try {
          const shots = [];
          for (const sh of Array.isArray(c?.shots) ? c.shots.slice(0, LIMITS.shots) : []) {
            const image = sh?.image ? (await ctx.upload(sh.image, { maxBytes: MAX_IMAGE_BYTES, share: 'cinematic' })) ?? null : null;
            shots.push({ ...sh, image });
          }
          const mapId = c?.mapId ? ids.get('map', c.mapId) ?? null : null;
          const track = c?.musicTrackId;
          const musicTrackId = typeof track === 'string' && track.startsWith('synth:') ? track : (ids.get('track', track) ?? null);
          const script = clean({ ...c, shots, mapId, musicTrackId });
          list.push({ id: newId(), ...script, createdAt: Date.now(), updatedAt: Date.now() });
        } catch (err) {
          ctx.warn(`skipped a cinematic (${err.message})`);
        }
      }
      ctx.rooms.setState(ctx.code, NS, { list, live: null });
    },
  });

  log?.debug?.('[cinematic] ready');
}
