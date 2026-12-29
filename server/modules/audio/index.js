// Sound & ambience (F-018): GM soundboard, playlists, layered ambience,
// one-shot effects, all in sync across clients.
//
// Model (rooms ns "audio"):
//   {
//     tracks:    [{ id, name, category, file, ext, mime, bytes, duration, revealed, createdAt }],  uploads
//     playlists: [{ id, name, trackIds }],
//     deck:      { repeat: off|all|one, shuffle, volume, crossfade },        the music deck's settings
//     music:     null | { seq, trackId, playlistId, index, order, startedAt, pausedAt },
//     mixes:     { '*': [layer], [mapId]: [layer] },   ambience; '*' = table mix, others = scene mixes
//                layer = { id, trackId, volume, paused, startedAt, pausedAt }
//     tokens:    { member, gm }                         stream tokens for the file route
//   }
// Built-in procedural tracks (`synth:*`, see audio-logic.js) need no files.
//
// Sync: playback is described by server timestamps (`startedAt`, `pausedAt`),
// every state carries the server's `now`, and clients measure their clock
// offset with `audio:time`. Late joiners therefore start mid-track. The server
// advances playlists itself (timer at the end of the track, minus the
// crossfade), so the music keeps going without any client in charge.
//
// Hidden info: players never get the library. Each player's `audio:state`
// holds only what is playing for *them* (music + the mix of their scene). An
// uploaded file can be fetched with the room's member token only once it has
// been played ("revealed"); unplayed (prepped) tracks need the GM token.
// Files live in <dataDir>/audio/, not under the public /uploads route.
//
// Socket events (client -> server):
//   audio:time  {}                                   -> { now }       anyone (clock sync)
//   audio:get   {}                                   -> { state }     re-project after a scene change
//   GM only:
//   audio:track:update   { id, name?, category?, duration? }
//   audio:track:remove   { id }
//   audio:playlist:create { name, trackIds? }        -> { playlist }
//   audio:playlist:update { id, name?, trackIds? }
//   audio:playlist:remove { id }
//   audio:music:play     { trackId } | { playlistId, index? }
//   audio:music:control  { action: pause|resume|stop|next|prev|seek, position? }
//   audio:music:ended    { seq }        a client saw the track end (tracks of unknown length)
//   audio:deck           { repeat?, shuffle?, volume?, crossfade? }
//   audio:layer:add      { trackId, volume? }        on the mix the GM is hearing
//   audio:layer:update   { id, volume?, paused? }
//   audio:layer:remove   { id }
//   audio:mix:clear      {}
//   audio:mix:scene      { mapId, enabled, copy? }    give a scene its own ambience (or drop it)
//   audio:sfx            { trackId, volume? }        one-shot for everyone
// HTTP:
//   POST /api/rooms/:code/audio                (GM; multipart file + name?, category?, duration?)
//   GET  /api/rooms/:code/audio/:id/file?t=…  (stream token; Range supported)
// Server -> client:
//   audio:state   per player: { now, deck, music, mix: { scene, layers } }
//   audio:library GMs only:   { tracks, synth, playlists, mixes, usedBytes, limits, music }
//   audio:sfx     { track, volume, at }

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sniffAudio } from './sniff.js';
import {
  SYNTH_TRACKS, synthTrack, isSynthId, CATEGORIES, REPEAT_MODES, LIMITS,
  positionAt, musicLoops, musicHandoverAt, stepIndex, shuffleOrder,
} from '../../../public/js/modules/audio-logic.js';
import { createRateLimiter } from '../../core/ratelimit.js';

export const order = 125; // after maps (scenes) so services.maps exists; looked up lazily anyway

const NS = 'audio';
const TRACK_ID_RE = /^a_[A-Za-z0-9_-]{10,40}$/;
const FILE_RE = /^[A-Za-z0-9_-]{20,64}\.(mp3|ogg|wav|m4a)$/;
const UPLOADS_PER_MIN = 40; // per room
const FILE_GETS_PER_MIN = 1500; // per room + address (media elements issue many range requests)
const RESTART_AFTER_MS = 10 * 60 * 1000; // catching up further than this restarts instead

const newId = (prefix) => `${prefix}${crypto.randomBytes(9).toString('base64url')}`;
const token = () => crypto.randomBytes(18).toString('base64url');

function initial() {
  return {
    tracks: [],
    playlists: [],
    deck: { repeat: 'all', shuffle: false, volume: 0.8, crossfade: 3 },
    music: null,
    mixes: { '*': [] },
    tokens: null,
  };
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

function createLimiter(perMinute) {
  const limiter = createRateLimiter({ windowMs: 60_000, max: perMinute }); // shared core limiter
  return (key) => limiter.hit(key).allowed;
}

export function register({ app, db, rooms, uploads, services, events, validate, UserError, config }) {
  const audioDir = path.join(config.dataDir, 'audio');
  fs.mkdirSync(audioDir, { recursive: true });
  // Housekeeping: track files listed in any room's audio state are in use
  // (live state for loaded rooms, the stored copy for the rest).
  services.housekeeping?.registerRefs(
    'audio',
    () => {
      const out = [];
      const add = (code, st) => {
        for (const t of st?.tracks ?? []) if (typeof t?.file === 'string') out.push({ file: t.file, room: code });
      };
      for (const room of rooms.loadedRooms()) add(room.code, room.state.get(NS));
      for (const row of db.prepare('SELECT room_code, json FROM room_state WHERE ns = ?').iterate(NS)) {
        try {
          add(row.room_code, JSON.parse(row.json));
        } catch {
          /* unreadable state: the generic data scan still sees its file names */
        }
      }
      return out;
    },
    { dir: audioDir }
  );

  const uploadLimit = createLimiter(UPLOADS_PER_MIN);
  const getLimit = createLimiter(FILE_GETS_PER_MIN);
  const timers = new Map(); // room code -> playlist hand-over timer
  events.on('room:deleted', ({ roomCode }) => {
    clearTimeout(timers.get(roomCode));
    timers.delete(roomCode);
  });

  // ------------------------------------------------------------------ state

  /** The live state, created/normalised on first use. */
  function state(code) {
    let s = rooms.getState(code, NS);
    if (!s || typeof s !== 'object') s = rooms.setState(code, NS, initial());
    let dirty = false;
    for (const [k, v] of Object.entries(initial())) {
      if (s[k] === undefined) {
        s[k] = v;
        dirty = true;
      }
    }
    if (!Array.isArray(s.mixes['*'])) s.mixes['*'] = [];
    if (!s.tokens) {
      s.tokens = { member: token(), gm: token() };
      dirty = true;
    }
    if (dirty) rooms.setState(code, NS, s);
    return s;
  }

  /** Mutate the state in place (the callback's return value is ignored). */
  function change(code, fn) {
    const s = state(code);
    fn(s);
    rooms.setState(code, NS, s);
    return s;
  }

  const findTrack = (s, id) => (isSynthId(id) ? synthTrack(id) : s.tracks.find((t) => t.id === id) ?? null);

  function requireTrack(s, id) {
    const t = typeof id === 'string' ? findTrack(s, id) : null;
    if (!t) throw new UserError('Track not found', 404);
    return t;
  }
  function requirePlaylist(s, id) {
    const p = typeof id === 'string' ? s.playlists.find((x) => x.id === id) : null;
    if (!p) throw new UserError('Playlist not found', 404);
    return p;
  }

  const fileUrl = (code, id, tok) => `/api/rooms/${code}/audio/${id}/file?t=${tok}`;

  /** What a client needs to play a track. */
  function pub(code, s, t, tok = s.tokens.member) {
    if (!t) return null;
    if (t.synth) return { id: t.id, name: t.name, kind: 'synth', synth: t.synth, category: t.category, duration: 0 };
    return { id: t.id, name: t.name, kind: 'file', category: t.category, duration: t.duration, url: fileUrl(code, t.id, tok) };
  }

  /** Players hear it from now on, so the member token may fetch it. */
  function reveal(s, trackId) {
    const t = s.tracks.find((x) => x.id === trackId);
    if (t) t.revealed = true;
  }

  const sceneOf = (code, player) => services.maps?.viewOf?.(code, player) ?? null;
  function mixKey(code, s, player) {
    const v = sceneOf(code, player);
    return v && Array.isArray(s.mixes[v]) ? v : '*';
  }

  function view(code, player) {
    const s = state(code);
    const m = s.music;
    const mt = m && findTrack(s, m.trackId);
    const key = mixKey(code, s, player);
    return {
      now: Date.now(),
      deck: { ...s.deck },
      music: m && mt
        ? { seq: m.seq, trackId: m.trackId, track: pub(code, s, mt), startedAt: m.startedAt, pausedAt: m.pausedAt, loop: musicLoops(m, s.deck) }
        : null,
      mix: {
        scene: key === '*' ? null : key,
        layers: s.mixes[key]
          .map((l) => ({ id: l.id, volume: l.volume, paused: l.paused, startedAt: l.startedAt, pausedAt: l.pausedAt, track: pub(code, s, findTrack(s, l.trackId)) }))
          .filter((l) => l.track),
      },
    };
  }

  function library(code) {
    const s = state(code);
    return {
      tracks: s.tracks.map((t) => ({
        id: t.id, name: t.name, kind: 'file', category: t.category, duration: t.duration, bytes: t.bytes,
        revealed: !!t.revealed, createdAt: t.createdAt, url: fileUrl(code, t.id, s.tokens.gm),
      })),
      synth: SYNTH_TRACKS.map((t) => ({ ...t, kind: 'synth', duration: 0 })),
      playlists: s.playlists.map((p) => ({ id: p.id, name: p.name, trackIds: [...p.trackIds] })),
      mixes: Object.fromEntries(Object.entries(s.mixes).filter(([k]) => k !== '*').map(([k, v]) => [k, v.length])),
      usedBytes: s.tracks.reduce((n, t) => n + (t.bytes || 0), 0),
      limits: { fileBytes: LIMITS.fileBytes, roomBytes: LIMITS.roomBytes, tracks: LIMITS.tracks, layers: LIMITS.layers },
      music: s.music ? { playlistId: s.music.playlistId, index: s.music.index, order: s.music.order } : null,
    };
  }

  function onlinePlayers(code) {
    const room = rooms.getRoom(code);
    if (!room) return [];
    return [...new Set(room.members.values())].map((id) => room.players.get(id)).filter(Boolean);
  }

  /** Every online player gets their own view; GMs also get the library when it changed. */
  function broadcast(code, { lib = false } = {}) {
    for (const p of onlinePlayers(code)) rooms.emitToPlayer(code, p.id, 'audio:state', view(code, p));
    if (lib) rooms.emitToGM(code, 'audio:library', library(code));
  }

  // ------------------------------------------------------------ music deck

  /** Re-derive `index`/`order` after the playlist or shuffle changed, keeping the current track. */
  function reindex(s) {
    const m = s.music;
    if (!m?.playlistId) return;
    const pl = s.playlists.find((p) => p.id === m.playlistId);
    if (!pl) {
      m.playlistId = null;
      m.index = 0;
      m.order = null;
      return;
    }
    const n = pl.trackIds.length;
    const at = pl.trackIds.indexOf(m.trackId);
    if (s.deck.shuffle) {
      m.order = shuffleOrder(n, Math.random, at >= 0 ? at : null);
      m.index = 0;
    } else {
      m.order = null;
      m.index = at >= 0 ? at : Math.min(m.index, Math.max(0, n - 1));
    }
  }

  function startMusic(s, { trackId, playlistId = null, index = 0, order = null, at = Date.now() }) {
    s.music = { seq: (s.music?.seq ?? 0) + 1, trackId, playlistId, index, order, startedAt: at, pausedAt: null };
    reveal(s, trackId);
  }

  /** Move through the playlist. `at` = when the hand-over happened (for seamless catch-up). */
  function advance(s, dir, { manual = false, at = null } = {}) {
    const m = s.music;
    if (!m) return;
    const now = Date.now();
    const startAt = at != null && now - at < RESTART_AFTER_MS ? at : now;
    const pl = m.playlistId ? s.playlists.find((p) => p.id === m.playlistId) : null;
    if (!pl || !pl.trackIds.length) {
      // A lone track: "previous" restarts it, everything else stops.
      if (manual && dir < 0) startMusic(s, { trackId: m.trackId, at: now });
      else s.music = null;
      return;
    }
    const n = pl.trackIds.length;
    let ord = m.order;
    if (s.deck.shuffle && (!Array.isArray(ord) || ord.length !== n)) ord = shuffleOrder(n);
    const i = stepIndex(m.index, n, dir, { repeat: s.deck.repeat, manual });
    if (i < 0) {
      s.music = null;
      return;
    }
    if (s.deck.shuffle && dir > 0 && i === 0 && m.index === n - 1 && n > 2) ord = shuffleOrder(n); // new lap, new order
    const pos = s.deck.shuffle ? ord[i] : i;
    startMusic(s, { trackId: pl.trackIds[pos], playlistId: pl.id, index: i, order: s.deck.shuffle ? ord : null, at: startAt });
  }

  /** Apply any hand-overs that are due (server restart, timers), then re-arm the timer. */
  function catchUp(code) {
    let changed = false;
    const s = state(code);
    for (let guard = 0; guard < 1000 && s.music; guard++) {
      const t = findTrack(s, s.music.trackId);
      const at = musicHandoverAt(s.music, s.deck, t?.duration || 0);
      if (at == null || at > Date.now()) break;
      advance(s, +1, { at });
      changed = true;
    }
    if (changed) rooms.setState(code, NS, s);
    arm(code);
    return changed;
  }

  function arm(code) {
    clearTimeout(timers.get(code));
    timers.delete(code);
    const s = rooms.getState(code, NS);
    const m = s?.music;
    if (!m) return;
    const at = musicHandoverAt(m, s.deck, findTrack(s, m.trackId)?.duration || 0);
    if (at == null) return;
    const seq = m.seq;
    const timer = setTimeout(() => {
      timers.delete(code);
      if (rooms.getState(code, NS)?.music?.seq !== seq) return;
      if (catchUp(code)) broadcast(code, { lib: true });
    }, Math.min(2 ** 31 - 1, Math.max(0, at - Date.now()) + 30));
    timer.unref?.();
    timers.set(code, timer);
  }

  /** Common tail of every music change. */
  function musicChanged(code) {
    arm(code);
    broadcast(code, { lib: true });
  }

  // ------------------------------------------------------------------ input

  function cleanTrackId(value) {
    if (typeof value === 'string' && (TRACK_ID_RE.test(value) || synthTrack(value))) return value;
    throw new UserError('Track not found', 404);
  }
  const cleanVolume = (v, fallback) => validate.clampNumber(v, 0, 1, { field: 'volume', fallback });
  const cleanTrackName = (v) => validate.cleanString(v, { max: 80, field: 'name' });

  function cleanTrackIds(s, value) {
    if (!Array.isArray(value)) throw new UserError('trackIds must be a list');
    if (value.length > LIMITS.playlistTracks) throw new UserError(`A playlist holds at most ${LIMITS.playlistTracks} tracks`);
    return value.map((id) => {
      cleanTrackId(id);
      return requireTrack(s, id).id;
    });
  }

  function requireMap(code, mapId) {
    const id = validate.cleanId(mapId, 'scene');
    const maps = services.maps?.state?.(code)?.maps ?? [];
    if (!maps.some((m) => m.id === id)) throw new UserError('Scene not found', 404);
    return id;
  }

  /** The mix the GM is editing: the one they are hearing (their scene's, or the table's). */
  function gmMix(code, s, player) {
    return s.mixes[mixKey(code, s, player)];
  }
  function requireLayer(mix, id) {
    const l = typeof id === 'string' ? mix.find((x) => x.id === id) : null;
    if (!l) throw new UserError('Layer not found', 404);
    return l;
  }

  // ----------------------------------------------------------------- sockets

  rooms.on('audio:time', { rate: 6 }, () => ({ now: Date.now() }));

  rooms.on('audio:get', { rate: 4 }, ({ room, player }) => {
    catchUp(room.code);
    return { state: view(room.code, player) };
  });

  rooms.on('audio:track:update', { gm: true, rate: 10 }, ({ room, data }) => {
    const code = room.code;
    let out;
    change(code, (s) => {
      const t = s.tracks.find((x) => x.id === cleanTrackId(data.id));
      if (!t) throw new UserError('Track not found', 404);
      if (data.name !== undefined) t.name = cleanTrackName(data.name);
      if (data.category !== undefined) {
        if (!CATEGORIES.includes(data.category)) throw new UserError('Unknown category');
        t.category = data.category;
      }
      if (data.duration !== undefined) t.duration = Math.round(validate.clampNumber(data.duration, 0, LIMITS.maxDuration, { field: 'duration' }) * 1000) / 1000;
      out = t.id;
    });
    musicChanged(code); // a new duration may (re)arm the hand-over timer
    return { id: out };
  });

  rooms.on('audio:track:remove', { gm: true, rate: 10 }, ({ room, data }) => {
    const code = room.code;
    const id = cleanTrackId(data.id);
    if (isSynthId(id)) throw new UserError('Built-in sounds cannot be deleted');
    let file = null;
    change(code, (s) => {
      const t = s.tracks.find((x) => x.id === id);
      if (!t) throw new UserError('Track not found', 404);
      file = t.file;
      s.tracks = s.tracks.filter((x) => x !== t);
      for (const p of s.playlists) p.trackIds = p.trackIds.filter((x) => x !== id);
      for (const k of Object.keys(s.mixes)) s.mixes[k] = s.mixes[k].filter((l) => l.trackId !== id);
      if (s.music?.trackId === id) s.music = null;
      else reindex(s);
    });
    deleteFile(file);
    musicChanged(code);
  });

  rooms.on('audio:playlist:create', { gm: true, rate: 5 }, ({ room, data }) => {
    let playlist;
    change(room.code, (s) => {
      if (s.playlists.length >= LIMITS.playlists) throw new UserError(`At most ${LIMITS.playlists} playlists`);
      playlist = {
        id: newId('pl_'),
        name: validate.cleanString(data.name, { max: 60, field: 'playlist name' }),
        trackIds: data.trackIds === undefined ? [] : cleanTrackIds(s, data.trackIds),
      };
      s.playlists.push(playlist);
    });
    broadcast(room.code, { lib: true });
    return { playlist };
  });

  rooms.on('audio:playlist:update', { gm: true, rate: 10 }, ({ room, data }) => {
    change(room.code, (s) => {
      const p = requirePlaylist(s, data.id);
      if (data.name !== undefined) p.name = validate.cleanString(data.name, { max: 60, field: 'playlist name' });
      if (data.trackIds !== undefined) p.trackIds = cleanTrackIds(s, data.trackIds);
      if (s.music?.playlistId === p.id) reindex(s);
    });
    musicChanged(room.code);
  });

  rooms.on('audio:playlist:remove', { gm: true, rate: 5 }, ({ room, data }) => {
    change(room.code, (s) => {
      const p = requirePlaylist(s, data.id);
      s.playlists = s.playlists.filter((x) => x !== p);
      if (s.music?.playlistId === p.id) reindex(s); // keeps playing as a lone track
    });
    musicChanged(room.code);
  });

  rooms.on('audio:music:play', { gm: true, rate: 6 }, ({ room, data }) => {
    change(room.code, (s) => {
      if (data.playlistId != null) {
        const p = requirePlaylist(s, data.playlistId);
        if (!p.trackIds.length) throw new UserError('That playlist is empty');
        const n = p.trackIds.length;
        const pick = data.index == null ? null : validate.clampInt(data.index, 0, n - 1, { field: 'index' });
        if (s.deck.shuffle) {
          const ord = shuffleOrder(n, Math.random, pick);
          startMusic(s, { trackId: p.trackIds[ord[0]], playlistId: p.id, index: 0, order: ord });
        } else {
          startMusic(s, { trackId: p.trackIds[pick ?? 0], playlistId: p.id, index: pick ?? 0 });
        }
      } else {
        const t = requireTrack(s, cleanTrackId(data.trackId));
        startMusic(s, { trackId: t.id });
      }
    });
    musicChanged(room.code);
  });

  rooms.on('audio:music:control', { gm: true, rate: 8 }, ({ room, data }) => {
    const action = data.action;
    change(room.code, (s) => {
      const m = s.music;
      if (!m) {
        if (action === 'stop') return;
        throw new UserError('Nothing is playing');
      }
      const now = Date.now();
      const duration = findTrack(s, m.trackId)?.duration || 0;
      const loop = musicLoops(m, s.deck);
      const pos = positionAt(m, now, { duration, loop });
      switch (action) {
        case 'pause':
          if (m.pausedAt == null) m.pausedAt = pos;
          break;
        case 'resume':
          if (m.pausedAt != null) {
            m.startedAt = now - m.pausedAt * 1000;
            m.pausedAt = null;
          }
          break;
        case 'seek': {
          const to = validate.clampNumber(data.position, 0, duration || LIMITS.maxDuration, { field: 'position' });
          if (m.pausedAt != null) m.pausedAt = to;
          else m.startedAt = now - to * 1000;
          break;
        }
        case 'stop':
          s.music = null;
          break;
        case 'next':
          advance(s, +1, { manual: true });
          break;
        case 'prev':
          if (pos > 4) startMusic(s, { ...m, at: now });
          else advance(s, -1, { manual: true });
          break;
        default:
          throw new UserError('Unknown action');
      }
    });
    musicChanged(room.code);
  });

  // Fallback for tracks whose length the server does not know: a GM client reports the end.
  rooms.on('audio:music:ended', { gm: true, rate: 2 }, ({ room, data }) => {
    const s = state(room.code);
    const seq = validate.clampInt(data.seq, 0, Number.MAX_SAFE_INTEGER, { field: 'seq' });
    if (!s.music || s.music.seq !== seq || s.music.pausedAt != null || musicLoops(s.music, s.deck)) return { ignored: true };
    if (Date.now() - s.music.startedAt < 1000) return { ignored: true };
    change(room.code, (st) => advance(st, +1));
    musicChanged(room.code);
  });

  rooms.on('audio:deck', { gm: true, rate: 12 }, ({ room, data }) => {
    change(room.code, (s) => {
      const d = s.deck;
      if (data.repeat !== undefined) {
        if (!REPEAT_MODES.includes(data.repeat)) throw new UserError('Unknown repeat mode');
        // Keep the position continuous when looping starts/stops.
        if (s.music && s.music.pausedAt == null) {
          const dur = findTrack(s, s.music.trackId)?.duration || 0;
          const pos = positionAt(s.music, Date.now(), { duration: dur, loop: musicLoops(s.music, d) });
          s.music.startedAt = Date.now() - pos * 1000;
        }
        d.repeat = data.repeat;
      }
      if (data.shuffle !== undefined) {
        const on = validate.bool(data.shuffle);
        if (on !== d.shuffle) {
          d.shuffle = on;
          reindex(s);
        }
      }
      if (data.volume !== undefined) d.volume = cleanVolume(data.volume);
      if (data.crossfade !== undefined) d.crossfade = validate.clampNumber(data.crossfade, 0, LIMITS.maxCrossfade, { field: 'crossfade' });
    });
    musicChanged(room.code);
  });

  // --------------------------------------------------------------- ambience

  rooms.on('audio:layer:add', { gm: true, rate: 8 }, ({ room, player, data }) => {
    let layer;
    change(room.code, (s) => {
      const t = requireTrack(s, cleanTrackId(data.trackId));
      const mix = gmMix(room.code, s, player);
      if (mix.length >= LIMITS.layers) throw new UserError(`At most ${LIMITS.layers} ambience layers at once`);
      layer = { id: newId('l_'), trackId: t.id, volume: cleanVolume(data.volume, 0.7), paused: false, startedAt: Date.now(), pausedAt: null };
      mix.push(layer);
      reveal(s, t.id);
    });
    broadcast(room.code, { lib: true });
    return { layer };
  });

  rooms.on('audio:layer:update', { gm: true, rate: 24 }, ({ room, player, data }) => {
    change(room.code, (s) => {
      const l = requireLayer(gmMix(room.code, s, player), data.id);
      if (data.volume !== undefined) l.volume = cleanVolume(data.volume);
      if (data.paused !== undefined) {
        const paused = validate.bool(data.paused);
        const now = Date.now();
        if (paused && !l.paused) l.pausedAt = positionAt(l, now);
        if (!paused && l.paused) {
          l.startedAt = now - (l.pausedAt ?? 0) * 1000;
          l.pausedAt = null;
        }
        l.paused = paused;
      }
    });
    broadcast(room.code);
  });

  rooms.on('audio:layer:remove', { gm: true, rate: 10 }, ({ room, player, data }) => {
    change(room.code, (s) => {
      const mix = gmMix(room.code, s, player);
      const l = requireLayer(mix, data.id);
      mix.splice(mix.indexOf(l), 1);
    });
    broadcast(room.code, { lib: true });
  });

  rooms.on('audio:mix:clear', { gm: true, rate: 4 }, ({ room, player }) => {
    change(room.code, (s) => {
      gmMix(room.code, s, player).length = 0;
    });
    broadcast(room.code, { lib: true });
  });

  rooms.on('audio:mix:scene', { gm: true, rate: 4 }, ({ room, data }) => {
    const mapId = requireMap(room.code, data.mapId);
    change(room.code, (s) => {
      if (validate.bool(data.enabled)) {
        if (s.mixes[mapId]) return;
        if (Object.keys(s.mixes).length > LIMITS.mixes) throw new UserError(`At most ${LIMITS.mixes} scene ambiences`);
        const now = Date.now();
        s.mixes[mapId] = data.copy === false ? [] : s.mixes['*'].map((l) => ({ ...l, id: newId('l_'), startedAt: now - positionAt(l, now) * 1000 }));
      } else {
        delete s.mixes[mapId];
      }
    });
    broadcast(room.code, { lib: true });
  });

  rooms.on('audio:sfx', { gm: true, rate: 5 }, ({ room, data }) => {
    const s = state(room.code);
    const t = requireTrack(s, cleanTrackId(data.trackId));
    const volume = cleanVolume(data.volume, 1);
    const fresh = !t.synth && !t.revealed;
    if (fresh) change(room.code, (st) => reveal(st, t.id));
    rooms.emit(room.code, 'audio:sfx', { track: pub(room.code, s, t), volume, at: Date.now() });
    if (fresh) rooms.emitToGM(room.code, 'audio:library', library(room.code));
  });

  rooms.onSync(({ socket, room, player }) => {
    catchUp(room.code);
    socket.emit('audio:state', view(room.code, player));
    if (player.role === 'gm') socket.emit('audio:library', library(room.code));
  });

  rooms.onLeave(({ room }) => {
    // Nobody left to listen: stop the timer; catchUp() on the next sync resumes the playlist.
    if (room.members.size === 0) {
      clearTimeout(timers.get(room.code));
      timers.delete(room.code);
    }
  });

  // Scene ambience follows the scenes.
  events.on('map:removed', ({ roomCode, mapId }) => {
    const s = rooms.getState(roomCode, NS);
    if (!s?.mixes?.[mapId]) return;
    change(roomCode, (st) => {
      delete st.mixes[mapId];
    });
    broadcast(roomCode, { lib: true });
  });
  events.on('map:duplicated', ({ roomCode, fromId, toId }) => {
    const s = rooms.getState(roomCode, NS);
    if (!s?.mixes?.[fromId] || s.mixes[toId]) return;
    change(roomCode, (st) => {
      st.mixes[toId] = st.mixes[fromId].map((l) => ({ ...l, id: newId('l_') }));
    });
    rooms.emitToGM(roomCode, 'audio:library', library(roomCode));
  });
  // A player's scene changed: their sockets are re-synced by maps, which re-runs onSync above.

  // ------------------------------------------------------------------- HTTP

  function deleteFile(file) {
    if (file && FILE_RE.test(file)) fs.promises.unlink(path.join(audioDir, file)).catch(() => {});
  }

  app.post('/api/rooms/:code/audio', rooms.httpAuth({ gm: true }), (req, _res, next) => {
    if (!uploadLimit(req.room.code)) return next(new UserError('Too many uploads, slow down', 429));
    next();
  }, uploads.single({ field: 'file', maxBytes: LIMITS.fileBytes }), async (req, res, next) => {
    let file = null;
    try {
      const code = req.room.code;
      const buf = req.file?.buffer;
      if (!buf?.length) throw new UserError('No file uploaded');
      const kind = sniffAudio(buf);
      if (!kind) throw new UserError('Only MP3, Ogg, WAV and M4A audio files are allowed', 415);
      const checkQuota = (s) => {
        if (s.tracks.length >= LIMITS.tracks) throw new UserError(`At most ${LIMITS.tracks} tracks per room`, 413);
        const used = s.tracks.reduce((n, t) => n + (t.bytes || 0), 0);
        if (used + buf.length > LIMITS.roomBytes) throw new UserError(`This room's sound library is full (${Math.round(LIMITS.roomBytes / 1048576)} MB)`, 413);
      };
      checkQuota(state(code));
      const fallbackName = String(req.file.originalname || '').replace(/\.[A-Za-z0-9]{1,5}$/, '').replace(/[_]+/g, ' ');
      const name = validate.cleanString(req.body?.name || fallbackName, { max: 80, allowEmpty: true }) || 'Untitled track';
      const category = CATEGORIES.includes(req.body?.category) ? req.body.category : 'music';
      const duration = Math.round(validate.clampNumber(req.body?.duration, 0, LIMITS.maxDuration, { fallback: 0 }) * 1000) / 1000;

      file = `${crypto.randomBytes(18).toString('base64url')}.${kind.ext}`;
      await fs.promises.writeFile(path.join(audioDir, file), buf, { flag: 'wx' });
      let track;
      change(code, (s) => {
        checkQuota(s); // another upload may have finished meanwhile
        track = { id: newId('a_'), name, category, file, ext: kind.ext, mime: kind.mime, bytes: buf.length, duration, revealed: false, createdAt: Date.now() };
        s.tracks.push(track);
      });
      file = null;
      rooms.emitToGM(code, 'audio:library', library(code));
      res.status(201).json({ ok: true, track: library(code).tracks.find((t) => t.id === track.id) });
    } catch (err) {
      if (file) deleteFile(file);
      next(err);
    }
  });

  app.get('/api/rooms/:code/audio/:id/file', (req, res, next) => {
    try {
      const room = rooms.requireRoom(req.params.code);
      if (!getLimit(`${room.code}:${req.ip}`)) throw new UserError('Too many requests', 429);
      const s = state(room.code);
      const t = TRACK_ID_RE.test(req.params.id) ? s.tracks.find((x) => x.id === req.params.id) : null;
      const tok = typeof req.query.t === 'string' ? req.query.t : '';
      const allowed = t && (safeEqual(tok, s.tokens.gm) || (t.revealed && safeEqual(tok, s.tokens.member)));
      // One answer for "no such track" and "not yet played": players learn nothing about prepped tracks.
      if (!allowed || !FILE_RE.test(t.file)) throw new UserError('Not found', 404);
      res.set({ 'Content-Type': t.mime, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
      res.sendFile(path.join(audioDir, t.file), { dotfiles: 'deny', acceptRanges: true }, (err) => {
        if (err && !res.headersSent) next(new UserError('Not found', 404));
      });
    } catch (err) {
      next(err);
    }
  });

  // ---------------------------------------------------------------- services
  services.audio = {
    state: (code, player) => view(code, player),
    library,
    refresh: (code) => broadcast(code, { lib: true }),
  };
}
