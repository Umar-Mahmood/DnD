// Built-in backup contributor for token vision, walls & doors (F-045 lighting).
//
// Saves per-scene settings and walls, per-token vision settings, and each
// player's explored memory + known walls (table lighting_explored). On import
// walls get fresh ids (known-wall lists are remapped with them), explored
// tiles are re-validated (shape, size, count), and rows of players or scenes
// that were not restored are dropped. Constants mirror server/modules/lighting.

import { newId, obj, list, entries, each, isId } from './util.js';

const COORD = 100000;
const MAX_WALLS = 2000;
const MAX_FEET = 10000;
const MAX_TILES = 400;
const TILE_BYTES = 512; // (64 * 64) / 8
const LIGHTS = ['bright', 'dark'];
const WALL_TYPES = ['wall', 'door', 'secret', 'window', 'oneway', 'illusion'];
const DOOR_TYPES = new Set(['door', 'secret']);
const DOOR_STATES = ['closed', 'open', 'locked'];
const TILE_KEY_RE = /^-?\d{1,6},-?\d{1,6}$/;
const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

export function registerLightingContributor(register) {
  register('lighting', {
    version: 1,
    order: 85, // after maps, tokens and measure
    export({ code, rooms, db }) {
      const s = rooms.getState(code, 'lighting', null);
      let explored = [];
      try {
        explored = db
          .prepare('SELECT map_id, player_id, json FROM lighting_explored WHERE room_code = ?')
          .all(code)
          .map((r) => {
            try {
              return { mapId: r.map_id, playerId: r.player_id, data: JSON.parse(r.json) };
            } catch {
              return null;
            }
          })
          .filter(Boolean);
      } catch {
        /* lighting not installed */
      }
      if (!s && !explored.length) return null;
      return { maps: s?.maps ?? {}, tokens: s?.tokens ?? {}, explored };
    },
    async import({ code, rooms, db, validate, warn }, data, ids) {
      const d = obj(data) ?? {};
      const coord = (v) => Math.round(validate.clampNumber(v, -COORD, COORD, { field: 'coordinate' }) * 10) / 10;
      const feet = (v, fb = 0) => Math.round(validate.clampNumber(v, 0, MAX_FEET, { fallback: fb }));
      const wallIds = new Map(); // `${newMapId}\n${oldWallId}` -> new id

      const maps = {};
      await each(entries(d.maps, 200), warn, 'scene vision record', ([oldMap, rec]) => {
        const mapId = ids.get('map', oldMap);
        if (!mapId || !obj(rec)) return;
        const walls = [];
        for (const raw of list(rec.walls, MAX_WALLS, warn, 'walls')) {
          const w0 = obj(raw);
          if (!w0) continue;
          let w;
          try {
            w = { id: newId('w_'), x1: coord(w0.x1), y1: coord(w0.y1), x2: coord(w0.x2), y2: coord(w0.y2), t: WALL_TYPES.includes(w0.t) ? w0.t : 'wall' };
          } catch {
            continue;
          }
          if (w.x1 === w.x2 && w.y1 === w.y2) continue;
          if (DOOR_TYPES.has(w.t)) w.s = DOOR_STATES.includes(w0.s) ? w0.s : 'closed';
          if (isId(w0.id)) wallIds.set(`${mapId}\n${w0.id}`, w.id);
          walls.push(w);
        }
        maps[mapId] = {
          enabled: rec.enabled === true,
          light: LIGHTS.includes(rec.light) ? rec.light : 'bright',
          explore: rec.explore !== false,
          party: rec.party === true,
          walls,
          rev: 1,
          w: validate.clampInt(rec.w, 0, 30000, { fallback: 0 }),
          h: validate.clampInt(rec.h, 0, 30000, { fallback: 0 }),
        };
      });

      const tokens = {};
      for (const [oldToken, cfg] of entries(d.tokens, 1000)) {
        const tokenId = ids.get('token', oldToken);
        if (!tokenId || !obj(cfg)) continue;
        tokens[tokenId] = {
          enabled: cfg.enabled === null || cfg.enabled === undefined ? null : cfg.enabled === true,
          range: feet(cfg.range),
          darkvision: cfg.darkvision === null || cfg.darkvision === undefined ? null : feet(cfg.darkvision),
          blindsight: feet(cfg.blindsight),
          truesight: feet(cfg.truesight),
          share: cfg.share === true,
        };
      }
      rooms.setState(code, 'lighting', { maps, tokens });

      // Explored memory: one row per (scene, player).
      const rows = [];
      await each(list(d.explored, 200 * 100, warn, 'explored maps'), warn, 'explored map', (r) => {
        if (!obj(r) || !obj(r.data)) throw new Error('invalid');
        const mapId = ids.get('map', r.mapId);
        const playerId = ids.player(r.playerId);
        if (!mapId || !playerId) return;
        const tiles = {};
        let n = 0;
        for (const [k, v] of entries(r.data.tiles, MAX_TILES + 1)) {
          if (++n > MAX_TILES) break;
          if (!TILE_KEY_RE.test(k) || typeof v !== 'string' || v.length > 800 || !B64_RE.test(v)) continue;
          if (Buffer.from(v, 'base64').length !== TILE_BYTES) continue;
          tiles[k] = v;
        }
        const known = (Array.isArray(r.data.known) ? r.data.known.slice(0, MAX_WALLS) : [])
          .map((id) => wallIds.get(`${mapId}\n${id}`))
          .filter(Boolean);
        const cell = validate.clampInt(r.data.cell, 8, 64, { fallback: 24 });
        rows.push([code, mapId, playerId, JSON.stringify({ cell, tiles, known }), Date.now()]);
      });
      if (!rows.length) return;
      const insert = db.prepare(
        `INSERT INTO lighting_explored (room_code, map_id, player_id, json, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(room_code, map_id, player_id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`
      );
      db.exec('BEGIN');
      try {
        for (const row of rows) insert.run(...row);
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
  });
}
