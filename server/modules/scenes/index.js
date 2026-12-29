// Scenes & campaign persistence (F-009).
//
// A room is a campaign; every map in the maps module is a *scene*: map image +
// grid + tokens + fog + measure templates, all already stored per map id by
// their own modules. This module adds the scene manager on top:
//
//   - the GM previews any scene privately (players stay where they are);
//   - "move players here" moves everyone or chosen players to a scene;
//   - duplicate (copies tokens with their status, fog incl. its player view,
//     templates and scale), reorder, thumbnails;
//   - players only ever receive the scene they are in: a strict token
//     visibility filter hides tokens of every other scene (owners included).
//
// Rename and delete are the maps module's `map:rename` / `map:remove`; scene
// creation is the maps upload (`POST /api/rooms/:code/maps`, activate=false to
// prep privately). Everything lives in room state, so it survives restarts and
// reopening a room code restores the last shown scene.
//
// Client -> server (all GM):
//   scene:view       { id | null }                 preview a scene (null = follow the players)
//   scene:move       { id | null, playerIds? }     move everyone (no playerIds) or those players
//   scene:duplicate  { id, name? }                 -> { scene }
//   scene:reorder    { ids: [...] }                full new order of scene ids
// HTTP: POST /api/rooms/:code/scenes/:id/thumb (GM, multipart `file`, small image)
// Server event: 'map:duplicated' ({ roomCode, fromId, toId, tokenIds: { old: new } })
// for modules with their own per-map data (drawings, lighting...).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const order = 120; // after maps, tokens, layers and fog: we use their services

const MAX_MAPS = 50;
const MAX_TOKENS = 500; // tokens module limit
const MAX_TEMPLATES = 200; // measure module limit
const MAX_THUMB_BYTES = 512 * 1024;
const THUMB_RATE = { perMinute: 30 }; // thumbnail uploads per room
const UPLOAD_URL = /^\/uploads\/([A-Za-z0-9_-]{8,64})\.(png|jpg|webp)$/;

const newId = (prefix) => `${prefix}_${crypto.randomBytes(6).toString('base64url')}`;

export function register({ app, rooms, uploads, events, services, validate, UserError, log }) {
  const maps = () => {
    if (!services.maps?.update) throw new UserError('Scenes are unavailable', 503);
    return services.maps;
  };

  const findScene = (code, id) => {
    const scene = maps().state(code).maps.find((m) => m.id === validate.cleanId(id, 'scene id'));
    if (!scene) throw new UserError('Scene not found', 404);
    return scene;
  };

  // ---------------------------------------------------- no scene leakage
  // Players receive tokens of their own scene only, owned tokens included.
  if (services.tokens?.addVisibilityFilter) {
    services.tokens.addVisibilityFilter((code, token, player) => (token.mapId ?? null) === maps().viewOf(code, player), { strict: true });
  } else {
    log.warn?.('[scenes] tokens module missing: tokens of other scenes cannot be hidden');
  }

  // ------------------------------------------------------------ preview
  rooms.on('scene:view', { gm: true, rate: 8 }, ({ room, player, data }) => {
    const id = data.id == null ? null : findScene(room.code, data.id).id;
    maps().update(room.code, (s) => {
      if (id === null || id === s.activeId) delete s.gmViews[player.id];
      else s.gmViews[player.id] = id;
    });
    return { viewId: maps().viewOf(room.code, player) };
  });

  // --------------------------------------------------------------- move
  rooms.on('scene:move', { gm: true, rate: 4 }, ({ room, player, data }) => {
    const id = data.id == null ? null : findScene(room.code, data.id).id;
    if (data.playerIds == null) {
      maps().update(room.code, (s) => {
        s.activeId = id;
        s.views = {};
        // A GM moving the players to the scene they are previewing joins them there.
        if (s.gmViews[player.id] === id) delete s.gmViews[player.id];
      });
      return { moved: 'all' };
    }
    if (id === null) throw new UserError('Choose a scene to move those players to');
    if (!Array.isArray(data.playerIds) || !data.playerIds.length) throw new UserError('Choose at least one player');
    if (data.playerIds.length > 100) throw new UserError('Too many players');
    const ids = [...new Set(data.playerIds.map((pid) => validate.cleanId(pid, 'player id')))];
    for (const pid of ids) {
      const p = room.players.get(pid);
      if (!p) throw new UserError('Unknown player');
      if (p.role === 'gm') throw new UserError('The GM picks a scene with Preview, not Move');
    }
    maps().update(room.code, (s) => {
      for (const pid of ids) {
        if (id === s.activeId) delete s.views[pid];
        else s.views[pid] = id;
      }
    });
    return { moved: ids.length };
  });

  // ------------------------------------------------------------ reorder
  rooms.on('scene:reorder', { gm: true, rate: 6 }, ({ room, data }) => {
    if (!Array.isArray(data.ids)) throw new UserError('ids must be a list');
    const current = maps().state(room.code).maps;
    if (data.ids.length !== current.length) throw new UserError('The scene list changed, try again', 409);
    const ids = data.ids.map((id) => validate.cleanId(id, 'scene id'));
    if (new Set(ids).size !== ids.length || !ids.every((id) => current.some((m) => m.id === id))) {
      throw new UserError('The scene list changed, try again', 409);
    }
    maps().update(room.code, (s) => {
      const byId = new Map(s.maps.map((m) => [m.id, m]));
      s.maps = ids.map((id) => byId.get(id));
    });
  });

  // ---------------------------------------------------------- duplicate
  /** Copy an upload to a new random name (so both owners may delete theirs). */
  async function copyUpload(url) {
    const m = typeof url === 'string' && UPLOAD_URL.exec(url);
    if (!m || !uploads.dir) return null;
    const name = `${crypto.randomBytes(12).toString('base64url')}.${m[2]}`;
    try {
      await fs.promises.copyFile(path.join(uploads.dir, `${m[1]}.${m[2]}`), path.join(uploads.dir, name), fs.constants.COPYFILE_EXCL);
      return `/uploads/${name}`;
    } catch {
      return null;
    }
  }

  rooms.on('scene:duplicate', { gm: true, rate: 2 }, async ({ room, data }) => {
    const code = room.code;
    const src = findScene(code, data.id);
    const name =
      data.name != null && data.name !== ''
        ? validate.cleanString(data.name, { max: 60, field: 'scene name' })
        : `${src.name.slice(0, 53)} (copy)`;
    if (maps().state(code).maps.length >= MAX_MAPS) throw new UserError(`Scene list is full (max ${MAX_MAPS})`);

    // The fog's player view is a file owned by the fog module: give the copy its own.
    const fogRec = rooms.getState(code, 'fog', null)?.maps?.[src.id];
    const viewUrl = fogRec?.view?.valid ? await copyUpload(fogRec.view.url) : null;

    const scene = {
      id: newId('m'),
      name,
      url: src.url, // shared image; the maps module only deletes it when unused
      createdAt: Date.now(),
      grid: structuredClone(maps().gridOf(code, src.id)),
    };
    if (src.thumb) scene.thumb = src.thumb;

    let full = false;
    rooms.mutate(code, 'maps', null, (s) => {
      if (s.maps.length >= MAX_MAPS) return void (full = true);
      const at = s.maps.findIndex((m) => m.id === src.id);
      s.maps.splice(at < 0 ? s.maps.length : at + 1, 0, scene);
    });
    if (full) {
      if (viewUrl) await uploads.remove(viewUrl);
      throw new UserError(`Scene list is full (max ${MAX_MAPS})`);
    }

    // Tokens (and their HP/conditions), up to the tokens module's room limit.
    const tokenIds = {};
    let skipped = 0;
    rooms.mutate(code, 'tokens', {}, (tokens) => {
      let count = Object.keys(tokens).length;
      for (const t of Object.values(tokens)) {
        if (t.mapId !== src.id) continue;
        if (count >= MAX_TOKENS) {
          skipped++;
          continue;
        }
        const id = newId('t');
        tokens[id] = { ...structuredClone(t), id, mapId: scene.id };
        tokenIds[t.id] = id;
        count++;
      }
    });
    const statuses = rooms.getState(code, 'tokenstatus', null);
    if (statuses && Object.keys(tokenIds).some((id) => statuses[id])) {
      rooms.mutate(code, 'tokenstatus', {}, (st) => {
        for (const [from, to] of Object.entries(tokenIds)) if (st[from]) st[to] = structuredClone(st[from]);
      });
    }

    // Fog: same reveal history; the copied player view stays valid for players.
    if (fogRec) {
      rooms.mutate(code, 'fog', { maps: {} }, (f) => {
        f.maps ??= {};
        f.maps[scene.id] = { ...structuredClone(fogRec), view: viewUrl ? { ...fogRec.view, url: viewUrl } : null };
      });
    }

    // Measure templates and the scene's scale.
    const measure = rooms.getState(code, 'measure', null);
    if (measure) {
      rooms.mutate(code, 'measure', {}, (m) => {
        m.templates ??= {};
        m.settings ??= {};
        let count = Object.keys(m.templates).length;
        for (const t of Object.values({ ...m.templates })) {
          if (t.mapId !== src.id || count >= MAX_TEMPLATES) continue;
          const id = newId('a');
          m.templates[id] = { ...structuredClone(t), id, mapId: scene.id };
          count++;
        }
        if (m.settings[src.id]) m.settings[scene.id] = structuredClone(m.settings[src.id]);
      });
    }

    rooms.flushRoom(room);
    events.emit('map:duplicated', { roomCode: code, fromId: src.id, toId: scene.id, tokenIds });

    // Nobody but the GM can see the new scene: re-sync GM sockets so every
    // module (tokens, status, templates...) picks the copies up.
    maps().refresh(code);
    for (const [socketId, pid] of room.members) {
      if (room.players.get(pid)?.role !== 'gm') continue;
      const socket = rooms.io.sockets.sockets.get(socketId);
      if (socket) rooms.sync(socket).catch((err) => log.error?.('[scenes] resync failed:', err));
    }
    return { scene, skippedTokens: skipped };
  });

  // --------------------------------------------------------- thumbnails
  const thumbBuckets = new Map(); // room code -> { tokens, at }
  const allowThumb = (code) => {
    const now = Date.now();
    const rate = THUMB_RATE.perMinute / 60000;
    const b = thumbBuckets.get(code) ?? { tokens: THUMB_RATE.perMinute, at: now };
    b.tokens = Math.min(THUMB_RATE.perMinute, b.tokens + (now - b.at) * rate);
    b.at = now;
    thumbBuckets.set(code, b);
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  };

  app.post(
    '/api/rooms/:code/scenes/:id/thumb',
    rooms.httpAuth({ gm: true }),
    (req, _res, next) => next(allowThumb(req.room.code) ? undefined : new UserError('You are doing that too fast', 429)),
    uploads.single({ field: 'file', maxBytes: MAX_THUMB_BYTES }),
    async (req, res) => {
      const code = req.room.code;
      const id = findScene(code, req.params.id).id;
      const { url } = await uploads.saveImage(req.file);
      let old = null;
      let gone = false;
      maps().update(code, (s) => {
        const scene = s.maps.find((m) => m.id === id);
        if (!scene) return void (gone = true);
        old = scene.thumb ?? null;
        scene.thumb = url;
      });
      if (gone) {
        await uploads.remove(url);
        throw new UserError('Scene not found', 404);
      }
      if (old && old !== url && !maps().urlInUse(code, old)) await uploads.remove(old);
      res.status(201).json({ ok: true, thumb: url });
    }
  );
}
