// Monster compendium (F-011): the bundled SRD 5.1 monsters plus per-room GM
// homebrew monsters, and "add to map" (spawn tokens with HP from the stat block).
//
// Data: data/srd-monsters.json (all 322 SRD 5.1 stat blocks, CC-BY-4.0; the
// attribution string is shipped with it and shown in the UI). It is checked
// field by field against the official SRD 5.1 text by scripts/srd-audit.js
// (F-043); data/srd-audit-report.json is the committed result. Homebrew monsters live in the
// `compendium_homebrew` table (they are GM secrets: only GMs receive them).
//
// HTTP:
//   GET /api/compendium/srd               { attribution, license, monsters } (static, cacheable)
// Socket (all GM, rate limited):
//   compendium:homebrew:save   { monster: {...,id?} }  -> { monster }   create / update
//   compendium:homebrew:delete { id }
//   compendium:spawn           { id, x, y, count?, hp?: 'average'|'roll', layer?, hidden?, sheet? } -> { tokens }
//     sheet: true gives each token its own private NPC sheet, linked (F-044, services.sheetlink)
// Server -> GM: compendium:homebrew:state { monsters }, compendium:homebrew:saved { monster },
//   compendium:homebrew:removed { id }
//
// services.compendium (for F-016 encounters, F-031 combat):
//   attribution, CR_XP, SIZE_CELLS, srd() list of summaries, get(code, id), search(code, query),
//   homebrew(code), spawn(code, player, opts) -> tokens[]

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isHex, hexSpawnPositions } from '../../../public/js/modules/hex-geometry.js';
import { CR_XP, CRS, SIZE_CELLS, TYPES, SIZES, MONSTER_SCHEMA_VERSION, baseType, cleanHomebrew, crValue, migrateMonster, summary } from './schema.js';

export const order = 130; // after tokens (100), layers (105), tokenstatus, scenes (120)

const DATA_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'data', 'srd-monsters.json');
const MAX_HOMEBREW = 200;
const MAX_SPAWN = 20;
const COORD_LIMIT = 100000;

// Token colours by creature type (the token rim/fill when there is no portrait).
const TYPE_COLORS = {
  aberration: '#5b3a8b', beast: '#2f6b46', celestial: '#b8860b', construct: '#5a5f66', dragon: '#8b1e1e',
  elemental: '#c0601a', fey: '#1a7f84', fiend: '#6b1e3a', giant: '#7a5230', humanoid: '#1e4f8b',
  monstrosity: '#6b4a2b', ooze: '#4f7a1e', plant: '#3d6b2f', undead: '#3b3b3b',
};

/** Load and index the bundled SRD data. Exported for the tests. */
export function loadSrd(file = DATA_FILE) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  if ((raw.schemaVersion ?? 1) > MONSTER_SCHEMA_VERSION) throw new Error(`SRD data schema ${raw.schemaVersion} is newer than this server (${MONSTER_SCHEMA_VERSION})`);
  const monsters = raw.monsters.map((m) => Object.freeze({ ...m, source: 'srd' }));
  return { schemaVersion: raw.schemaVersion ?? 1, attribution: raw.attribution, license: raw.license, source: raw.source, monsters, byId: new Map(monsters.map((m) => [m.id, m])) };
}

/** Filter/search a monster list. query: { q, type, size, crMin, crMax, limit } */
export function searchMonsters(list, query = {}) {
  const q = String(query.q ?? '').trim().toLowerCase();
  const type = TYPES.includes(query.type) ? query.type : null;
  const size = SIZES.includes(query.size) ? query.size : null;
  const lo = query.crMin !== undefined && String(query.crMin) in CR_XP ? crValue(query.crMin) : -1;
  const hi = query.crMax !== undefined && String(query.crMax) in CR_XP ? crValue(query.crMax) : 99;
  const limit = Math.max(1, Math.min(1000, Number(query.limit) || 1000));
  const out = [];
  for (const m of list) {
    if (type && baseType(m.type) !== type) continue;
    if (size && m.size !== size) continue;
    if (m.crValue < lo || m.crValue > hi) continue;
    if (q && !m.name.toLowerCase().includes(q) && !m.type.toLowerCase().includes(q) && !m.subtype.toLowerCase().includes(q)) continue;
    out.push(m);
  }
  // Name matches that start with the query first, then alphabetical.
  if (q) out.sort((a, b) => a.name.toLowerCase().startsWith(q) === b.name.toLowerCase().startsWith(q) ? a.name.localeCompare(b.name) : a.name.toLowerCase().startsWith(q) ? -1 : 1);
  return out.slice(0, limit);
}

/**
 * Token positions for `count` creatures of `cells` footprint around (x, y): a
 * compact square block, offset by whole footprints so a grid-snapped (x, y)
 * keeps every token on the grid. The first token is at (x, y) when count = 1.
 */
export function spawnPositions(x, y, count, cells, cellPx, grid = null) {
  // Hex scenes (F-035): pack the footprints around (x, y) on the hex lattice instead.
  if (isHex(grid)) return hexSpawnPositions(x, y, count, cells, { ...grid, size: cellPx });
  const step = Math.max(1, cells) * cellPx;
  const cols = Math.ceil(Math.sqrt(count));
  const rows = Math.ceil(count / cols);
  const out = [];
  for (let i = 0; i < count; i++) {
    const c = i % cols;
    const r = Math.floor(i / cols);
    out.push({ x: x + (c - Math.floor((cols - 1) / 2)) * step, y: y + (r - Math.floor((rows - 1) / 2)) * step });
  }
  return out;
}

export function register({ app, db, rooms, services, validate, UserError, log }) {
  const srd = loadSrd();
  const srdJson = JSON.stringify({ source: srd.source, license: srd.license, attribution: srd.attribution, monsters: srd.monsters });
  const srdEtag = `"srd-${crypto.createHash('sha1').update(srdJson).digest('hex').slice(0, 16)}"`;
  log.info?.(`[compendium] ${srd.monsters.length} SRD monsters loaded`);

  db.exec(`CREATE TABLE IF NOT EXISTS compendium_homebrew (
    room_code TEXT NOT NULL,
    id TEXT NOT NULL,
    data TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (room_code, id)
  )`);
  const q = {
    list: db.prepare('SELECT data FROM compendium_homebrew WHERE room_code = ? ORDER BY updated_at DESC'),
    get: db.prepare('SELECT data FROM compendium_homebrew WHERE room_code = ? AND id = ?'),
    count: db.prepare('SELECT COUNT(*) AS n FROM compendium_homebrew WHERE room_code = ?'),
    upsert: db.prepare(`INSERT INTO compendium_homebrew (room_code, id, data, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (room_code, id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`),
    remove: db.prepare('DELETE FROM compendium_homebrew WHERE room_code = ? AND id = ?'),
  };

  // Rows saved by older versions are migrated to the current schema on read.
  const homebrew = (code) => q.list.all(code).map((r) => migrateMonster(JSON.parse(r.data)));
  const getHomebrew = (code, id) => {
    const row = q.get.get(code, id);
    return row ? migrateMonster(JSON.parse(row.data)) : null;
  };

  /** Any monster by id: SRD ids are slugs, homebrew ids start with "hb_". */
  function get(code, id) {
    if (typeof id !== 'string') return null;
    if (id.startsWith('hb_')) return code ? getHomebrew(code, id) : null;
    return srd.byId.get(id) ?? null;
  }

  // ------------------------------------------------------------------ HTTP
  // Public SRD content (no room secrets): served to anyone, cached by the browser.
  app.get('/api/compendium/srd', (req, res) => {
    res.set('Cache-Control', 'public, max-age=3600');
    res.set('ETag', srdEtag);
    if (req.get('if-none-match') === srdEtag) return res.status(304).end();
    res.type('application/json').send(srdJson);
  });

  // -------------------------------------------------------------- homebrew
  rooms.on('compendium:homebrew:save', { gm: true, rate: 4 }, ({ room, data }) => {
    const raw = validate.asObject(data.monster);
    const clean = cleanHomebrew(raw, { validate, UserError });
    let id = raw.id;
    if (id !== undefined && id !== null && id !== '') {
      id = validate.cleanId(id, 'monster id');
      if (!id.startsWith('hb_') || !getHomebrew(room.code, id)) throw new UserError('Monster not found', 404);
    } else {
      if (q.count.get(room.code).n >= MAX_HOMEBREW) throw new UserError(`Too many homebrew monsters (max ${MAX_HOMEBREW})`);
      id = `hb_${crypto.randomBytes(6).toString('base64url')}`;
    }
    const monster = { id, ...clean, homebrew: true, source: 'homebrew' };
    q.upsert.run(room.code, id, JSON.stringify(monster), Date.now());
    rooms.emitToGM(room.code, 'compendium:homebrew:saved', { monster });
    return { monster };
  });

  rooms.on('compendium:homebrew:delete', { gm: true, rate: 4 }, ({ room, data }) => {
    const id = validate.cleanId(data.id, 'monster id');
    if (!getHomebrew(room.code, id)) throw new UserError('Monster not found', 404);
    q.remove.run(room.code, id);
    rooms.emitToGM(room.code, 'compendium:homebrew:removed', { id });
  });

  rooms.onSync(({ socket, room, player }) => {
    if (rooms.isGM(player)) socket.emit('compendium:homebrew:state', { monsters: homebrew(room.code) });
  });

  // ----------------------------------------------------------------- spawn
  /**
   * Put `count` tokens of a monster on the map `player` is viewing.
   * opts: { id, x, y, count = 1, hp = 'average' | 'roll', layer, hidden, cell, sheet = false }
   * GM layer by default when the layers module is loaded (staged, never sent to players).
   */
  function spawn(code, player, opts = {}) {
    if (!rooms.isGM(player)) throw new UserError('Only the GM can add monsters', 403);
    if (!services.tokens?.add) throw new UserError('Tokens are not available', 503);
    const o = validate.asObject(opts);
    const monster = get(code, validate.cleanId(o.id, 'monster id'));
    if (!monster) throw new UserError('Monster not found', 404);
    const count = validate.clampInt(o.count ?? 1, 1, MAX_SPAWN, { field: 'count' });
    const x = validate.clampNumber(o.x ?? 0, -COORD_LIMIT, COORD_LIMIT, { field: 'x' });
    const y = validate.clampNumber(o.y ?? 0, -COORD_LIMIT, COORD_LIMIT, { field: 'y' });
    const rollHp = o.hp === 'roll';
    const layers = services.layers?.LAYERS ?? services.tokens.LAYERS ?? [];
    let layer = o.layer === undefined || o.layer === null ? 'gm' : o.layer;
    if (!layers.includes(layer)) throw new UserError('Invalid layer');
    if (!services.layers) layer = 'tokens'; // without the layers module nothing would conceal the GM layer
    const hidden = o.hidden === undefined ? false : validate.bool(o.hidden);
    const withSheet = o.sheet === undefined ? false : validate.bool(o.sheet);

    const viewing = services.maps?.viewOf?.(code, player) ?? null;
    const grid = services.maps?.gridOf?.(code, viewing) ?? { size: 70 };
    const cellPx = validate.clampNumber(o.cell ?? grid.size ?? 70, 10, 400, { field: 'cell' });
    const cells = SIZE_CELLS[monster.size] ?? 1;
    const positions = spawnPositions(x, y, count, cells, cellPx, grid);
    const tokens = [];
    for (let i = 0; i < count; i++) {
      const name = count > 1 ? `${monster.name.slice(0, 28)} ${i + 1}` : monster.name.slice(0, 32);
      const token = services.tokens.add(code, player, {
        name,
        color: TYPE_COLORS[baseType(monster.type)] ?? '#8b1e1e',
        size: cells,
        x: positions[i].x,
        y: positions[i].y,
        layer,
        hidden,
      });
      let hp = monster.hp;
      if (rollHp && monster.hitDice && services.dice?.roll) {
        try {
          hp = Math.max(1, services.dice.roll(monster.hitDice).total);
        } catch {
          hp = monster.hp;
        }
      }
      // Owner = the GM (token:add default), so the default "owner" HP visibility keeps it GM-only.
      services.tokenstatus?.set?.(code, token.id, { max: hp, hp });
      // Optional linked NPC sheet (attacks rollable from the token). A full sheet
      // table must not stop the spawn: the token simply stays unlinked.
      let sheetId = null;
      if (withSheet && services.sheetlink?.linkMonster) {
        try {
          sheetId = services.sheetlink.linkMonster(code, token.id, monster, { hp });
        } catch (err) {
          log.warn?.(`[compendium] no NPC sheet for ${token.id}: ${err.message}`);
        }
      }
      tokens.push({ id: token.id, name: token.name, hp, monsterId: monster.id, sheetId });
    }
    return tokens;
  }

  rooms.on('compendium:spawn', { gm: true, rate: 4 }, ({ room, player, data }) => ({ tokens: spawn(room.code, player, data) }));

  services.compendium = {
    attribution: srd.attribution,
    license: srd.license,
    CR_XP,
    CRS,
    SIZE_CELLS,
    xpForCr: (cr) => CR_XP[String(cr)] ?? 0,
    srd: () => srd.monsters.map(summary),
    get: (code, id) => {
      const m = get(code, id);
      return m ? structuredClone(m) : null;
    },
    homebrew: (code) => homebrew(code),
    search: (code, query) => searchMonsters([...srd.monsters, ...(code ? homebrew(code) : [])], query).map(summary),
    spawn,
  };
}
