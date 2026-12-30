// Built-in backup contributors for the board: scenes (maps), tokens, token
// status, layers, fog, measure templates, drawings, initiative, pointer and
// dice colours. Each export() reads the owning module's stored state; each
// import() re-validates every record with the same limits the module applies
// to user input, gives it a fresh id and remaps its references through `ids`.
//
// Constants below mirror the owning modules (kept local so a missing module
// cannot stop the backup module from loading). Keep them in step.

import { newId, obj, list, entries, each, timestamp, isId, rowsOf } from './util.js';

const COORD = 100000;
const GRID_TYPES = ['square', 'hex-pointy', 'hex-flat', 'none']; // maps (hex-geometry.js, F-035)
const DEFAULT_GRID = { type: 'square', enabled: true, size: 70, snap: true, color: '#000000', opacity: 0.35, offsetX: 0, offsetY: 0 }; // maps
const MAX_MAPS = 50; // maps
const MAX_MAP_BYTES = 20 * 1024 * 1024; // maps
const MAX_THUMB_BYTES = 512 * 1024; // scenes
const MAX_TOKENS = 500; // tokens
const MAX_TOKEN_IMAGE_BYTES = 5 * 1024 * 1024; // tokens
const TOKEN_LAYERS = ['map', 'objects', 'tokens', 'gm']; // tokens
const CONDITIONS = ['blinded', 'charmed', 'deafened', 'frightened', 'grappled', 'incapacitated', 'invisible', 'paralyzed', 'petrified', 'poisoned', 'prone', 'restrained', 'stunned', 'unconscious']; // tokenstatus
const HP_VIS = ['gm', 'owner', 'all']; // tokenstatus
const FOG = { maxOps: 800, maxPoints: 120000, polyPoints: 300, brushPoints: 1500, viewBytes: 30 * 1024 * 1024 }; // fog
const SHAPES = ['cone', 'line', 'sphere', 'cube', 'cylinder']; // measure
const DIAGONAL_RULES = ['5', '5105', 'euclid']; // measure
const MAX_TEMPLATES = 200; // measure
const DRAW = { kinds: ['free', 'line', 'rect', 'ellipse', 'text'], mapDrawings: 1500, freePoints: 2000, mapNumbers: 600000, textChars: 300, textLines: 8, minWidth: 1, maxWidth: 80, minFont: 8, maxFont: 400 }; // draw
const INIT = { entries: 100, min: -50, max: 100, modMin: -20, modMax: 30, round: 9999 }; // initiative
const THEME_RE = /^[a-z][a-z0-9-]{1,23}$/; // dice3d

const round1 = (n) => Math.round(n * 10) / 10;

export function registerBoardContributors(register) {
  // ------------------------------------------------------------------ maps
  const cleanGrid = (validate, g) => {
    const src = obj(g) ?? {};
    const out = { ...DEFAULT_GRID };
    if (GRID_TYPES.includes(src.type)) out.type = src.type; // missing/unknown (pre-F-035 archives): square
    if ('enabled' in src) out.enabled = validate.bool(src.enabled);
    if ('snap' in src) out.snap = validate.bool(src.snap);
    const r2 = (v) => Math.round(v * 100) / 100; // maps keeps 2 decimals (F-026 calibration)
    out.size = r2(validate.clampNumber(src.size ?? out.size, 10, 400, { fallback: out.size }));
    out.color = validate.cleanColor(src.color, out.color);
    out.opacity = validate.clampNumber(src.opacity ?? out.opacity, 0, 1, { fallback: out.opacity });
    out.offsetX = r2(validate.clampNumber(src.offsetX ?? 0, -400, 400, { fallback: 0 }));
    out.offsetY = r2(validate.clampNumber(src.offsetY ?? 0, -400, 400, { fallback: 0 }));
    return out;
  };

  register('maps', {
    version: 1,
    order: 10,
    async export({ code, rooms, uploadRef }) {
      const s = rooms.getState(code, 'maps', null);
      if (!s) return null;
      const maps = [];
      for (const m of s.maps ?? []) {
        maps.push({ id: m.id, name: m.name, image: await uploadRef(m.url), thumb: m.thumb ? await uploadRef(m.thumb) : null, createdAt: m.createdAt, grid: m.grid ?? null });
      }
      return { maps, activeId: s.activeId ?? null, grid: s.grid ?? null };
    },
    async import({ code, rooms, validate, upload, warn }, data, ids) {
      const d = obj(data) ?? {};
      const maps = [];
      await each(list(d.maps, MAX_MAPS, warn, 'scenes'), warn, 'scene', async (m) => {
        if (!obj(m) || !isId(m.id)) throw new Error('no id');
        const url = await upload(m.image, { maxBytes: MAX_MAP_BYTES, share: 'maps' });
        if (!url) return warn(`scene "${String(m.name ?? '').slice(0, 40)}" has no usable image and was skipped`);
        const map = {
          id: newId('m_'),
          name: validate.cleanString(m.name, { max: 60, allowEmpty: true }) || 'Map',
          url,
          createdAt: timestamp(m.createdAt),
          grid: cleanGrid(validate, m.grid),
        };
        const thumb = m.thumb ? await upload(m.thumb, { maxBytes: MAX_THUMB_BYTES, share: 'thumbs' }) : null;
        if (thumb) map.thumb = thumb;
        ids.set('map', m.id, map.id);
        maps.push(map);
      });
      rooms.setState(code, 'maps', { maps, activeId: ids.get('map', d.activeId) ?? null, views: {}, gmViews: {}, grid: cleanGrid(validate, d.grid) });
    },
  });

  // ---------------------------------------------------------------- tokens
  register('tokens', {
    version: 1,
    order: 20,
    async export({ code, rooms, uploadRef }) {
      const all = rooms.getState(code, 'tokens', null);
      if (!all) return null;
      const tokens = [];
      for (const t of Object.values(all)) tokens.push({ ...t, image: t.image ? await uploadRef(t.image) : null });
      return { tokens };
    },
    async import({ code, rooms, validate, upload, warn }, data, ids) {
      const out = {};
      await each(list(obj(data)?.tokens, MAX_TOKENS, warn, 'tokens'), warn, 'token', async (t) => {
        if (!obj(t) || !isId(t.id)) throw new Error('no id');
        let mapId = null;
        if (t.mapId !== null && t.mapId !== undefined) {
          mapId = ids.get('map', t.mapId);
          if (!mapId) return; // its scene was not restored
        }
        const token = {
          id: newId('t_'),
          name: validate.cleanString(t.name, { max: 32, allowEmpty: true }) || 'Token',
          color: validate.cleanColor(t.color, '#8b1e1e'),
          image: t.image ? await upload(t.image, { maxBytes: MAX_TOKEN_IMAGE_BYTES, share: 'tokens' }) : null,
          x: validate.clampNumber(t.x, -COORD, COORD, { fallback: 0 }),
          y: validate.clampNumber(t.y, -COORD, COORD, { fallback: 0 }),
          size: validate.clampNumber(t.size, 0.25, 10, { fallback: 1 }),
          ownerId: ids.player(t.ownerId),
          mapId,
          layer: TOKEN_LAYERS.includes(t.layer) ? t.layer : 'tokens',
          hidden: t.hidden === true,
        };
        ids.set('token', t.id, token.id);
        out[token.id] = token;
      });
      rooms.setState(code, 'tokens', out);
    },
  });

  // ----------------------------------------------------------- tokenstatus
  register('tokenstatus', {
    version: 1,
    order: 30,
    export: ({ code, rooms }) => rooms.getState(code, 'tokenstatus', null),
    async import({ code, rooms, validate, warn }, data, ids) {
      const out = {};
      await each(entries(data, MAX_TOKENS), warn, 'token status', ([oldId, s]) => {
        const tokenId = ids.get('token', oldId);
        if (!tokenId || !obj(s)) return;
        const max = validate.clampInt(s.max, 0, 99999, { fallback: 0 });
        out[tokenId] = {
          hp: validate.clampInt(s.hp, 0, 99999, { fallback: 0 }),
          max,
          temp: validate.clampInt(s.temp, 0, 99999, { fallback: 0 }),
          show: HP_VIS.includes(s.show) ? s.show : 'owner',
          conditions: CONDITIONS.filter((c) => Array.isArray(s.conditions) && s.conditions.includes(c)),
          exhaustion: validate.clampInt(s.exhaustion, 0, 6, { fallback: 0 }),
        };
      });
      rooms.setState(code, 'tokenstatus', out);
    },
  });

  // ---------------------------------------------------------------- layers
  register('layers', {
    version: 1,
    order: 30,
    export: ({ code, rooms }) => rooms.getState(code, 'layers', null),
    import({ code, rooms }, data) {
      const locked = obj(obj(data)?.locked) ?? {};
      rooms.setState(code, 'layers', { locked: Object.fromEntries(TOKEN_LAYERS.map((l) => [l, locked[l] === true])) });
    },
  });

  // ------------------------------------------------------------------- fog
  const fogOp = (validate, raw) => {
    const op = obj(raw);
    if (!op || (op.m !== 'r' && op.m !== 'h')) throw new Error('bad fog operation');
    const coord = (v) => round1(validate.clampNumber(v, -COORD, COORD, { field: 'point' }));
    const pts = (v, min, max) => {
      if (!Array.isArray(v) || v.length % 2 || v.length < min * 2 || v.length > max * 2) throw new Error('bad fog shape');
      return v.map(coord);
    };
    if (op.t === 'rect') {
      const w = round1(validate.clampNumber(op.w, 1, 2 * COORD, { field: 'width' }));
      const h = round1(validate.clampNumber(op.h, 1, 2 * COORD, { field: 'height' }));
      return { t: 'rect', m: op.m, x: coord(op.x), y: coord(op.y), w, h };
    }
    if (op.t === 'poly') return { t: 'poly', m: op.m, pts: pts(op.pts, 3, FOG.polyPoints) };
    if (op.t === 'brush') {
      return { t: 'brush', m: op.m, r: Math.round(validate.clampNumber(op.r, 2, 2000, { field: 'brush' })), pts: pts(op.pts, 1, FOG.brushPoints) };
    }
    throw new Error('unknown fog tool');
  };

  register('fog', {
    version: 1,
    order: 30,
    async export({ code, rooms, uploadRef }) {
      const s = rooms.getState(code, 'fog', null);
      if (!s) return null;
      const maps = {};
      for (const [mapId, rec] of Object.entries(s.maps ?? {})) {
        const view = rec.view?.valid && rec.view.url ? { image: await uploadRef(rec.view.url), rev: rec.view.rev } : null;
        maps[mapId] = { enabled: rec.enabled, ops: rec.ops, rev: rec.rev, w: rec.w, h: rec.h, view };
      }
      return { defaultEnabled: s.defaultEnabled !== false, maps };
    },
    async import({ code, rooms, validate, upload, warn }, data, ids) {
      const d = obj(data) ?? {};
      const out = { defaultEnabled: d.defaultEnabled !== false, maps: {} };
      await each(entries(d.maps, MAX_MAPS * 2), warn, 'fog record', async ([oldId, rec]) => {
        const mapId = ids.get('map', oldId);
        if (!mapId || !obj(rec)) return;
        const ops = [];
        let points = 0;
        for (const raw of list(rec.ops, FOG.maxOps, warn, 'fog operations')) {
          const op = fogOp(validate, raw);
          points += op.pts?.length ?? 4;
          if (points > FOG.maxPoints) {
            warn('a fog history was too long and was cut short');
            break;
          }
          ops.push(op);
        }
        const rev = validate.clampInt(rec.rev, 0, Number.MAX_SAFE_INTEGER, { fallback: ops.length });
        let view = null;
        const v = obj(rec.view);
        if (v?.image && validate.clampInt(v.rev, 0, Number.MAX_SAFE_INTEGER, { fallback: -1 }) === rev) {
          const url = await upload(v.image, { maxBytes: FOG.viewBytes });
          if (url) view = { url, rev, valid: true };
        }
        out.maps[mapId] = {
          enabled: rec.enabled !== false,
          ops,
          rev,
          w: validate.clampInt(rec.w, 0, 30000, { fallback: 0 }),
          h: validate.clampInt(rec.h, 0, 30000, { fallback: 0 }),
          view, // null: a GM client renders a fresh player view
        };
      });
      rooms.setState(code, 'fog', out);
    },
  });

  // --------------------------------------------------------------- measure
  register('measure', {
    version: 1,
    order: 30,
    export: ({ code, rooms }) => rooms.getState(code, 'measure', null),
    async import({ code, rooms, gm, validate, warn }, data, ids) {
      const d = obj(data) ?? {};
      const settings = {};
      for (const [key, s] of entries(d.settings, MAX_MAPS * 2)) {
        const mapKey = key === '_' ? '_' : ids.get('map', key);
        if (!mapKey || !obj(s)) continue;
        settings[mapKey] = {
          feetPerSquare: round1(validate.clampNumber(s.feetPerSquare, 0.5, 1000, { fallback: 5 })),
          diagonal: DIAGONAL_RULES.includes(s.diagonal) ? s.diagonal : '5',
        };
      }
      const templates = {};
      const feet = (v, fb) => round1(validate.clampNumber(v, 1, 1000, { fallback: fb }));
      await each(list(Object.values(obj(d.templates) ?? {}), MAX_TEMPLATES, warn, 'templates'), warn, 'template', (t) => {
        if (!obj(t) || !SHAPES.includes(t.shape)) throw new Error('unknown shape');
        let mapId = null;
        if (t.mapId !== null && t.mapId !== undefined) {
          mapId = ids.get('map', t.mapId);
          if (!mapId) return;
        }
        const a = validate.clampNumber(t.angle, -1e6, 1e6, { fallback: 0 }) % 360;
        const out = {
          id: newId('a_'),
          mapId,
          ownerId: ids.player(t.ownerId) ?? gm.id,
          shape: t.shape,
          x: validate.clampNumber(t.x, -COORD, COORD, { fallback: 0 }),
          y: validate.clampNumber(t.y, -COORD, COORD, { fallback: 0 }),
          angle: Math.round((a < 0 ? a + 360 : a) * 100) / 100,
          size: feet(t.size, 5),
          color: validate.cleanColor(t.color, '#d4a937'),
          label: validate.cleanString(t.label, { max: 40, allowEmpty: true }),
        };
        if (t.shape === 'line') out.width = feet(t.width, 5);
        if (t.shape === 'cylinder') out.height = feet(t.height, 20);
        ids.set('template', t.id, out.id);
        templates[out.id] = out;
      });
      rooms.setState(code, 'measure', { settings, templates });
    },
  });

  // ------------------------------------------------------------------ draw
  register('draw', {
    version: 1,
    order: 40,
    export({ code, db }) {
      const drawings = rowsOf(db, 'draw_shapes', code, 'json');
      return drawings.length ? { drawings } : null;
    },
    async import({ code, db, gm, validate, warn }, data, ids) {
      const insert = db.prepare('INSERT INTO draw_shapes (id, room_code, map_id, owner_id, json) VALUES (?, ?, ?, ?, ?)');
      const perMap = new Map(); // mapKey -> { n, numbers }
      const coord = (v) => round1(validate.clampNumber(v, -COORD, COORD, { field: 'coordinate' }));
      const all = list(obj(data)?.drawings, DRAW.mapDrawings * MAX_MAPS, warn, 'drawings');
      const rows = [];
      await each(all, warn, 'drawing', (raw) => {
        const s = obj(raw);
        if (!s || !DRAW.kinds.includes(s.kind) || !Array.isArray(s.pts)) throw new Error('unknown kind');
        let mapId = null;
        if (s.mapId !== null && s.mapId !== undefined && s.mapId !== '') {
          mapId = ids.get('map', s.mapId);
          if (!mapId) return;
        }
        const n = s.pts.length;
        const okPts =
          n % 2 === 0 &&
          (s.kind === 'free' ? n >= 2 && n <= DRAW.freePoints * 2 : s.kind === 'text' ? n === 2 : n === 4);
        if (!okPts) throw new Error('bad points');
        const key = mapId ?? '';
        const used = perMap.get(key) ?? { n: 0, numbers: 0 };
        if (used.n >= DRAW.mapDrawings || used.numbers + n > DRAW.mapNumbers) return warn('a scene had too many drawings; some were left out');
        const d = {
          id: newId('d_', 9),
          mapId,
          ownerId: ids.player(s.ownerId) ?? gm.id,
          layer: s.layer === 'gm' ? 'gm' : 'map',
          kind: s.kind,
          color: validate.cleanColor(s.color, '#e8c15a'),
          width: round1(validate.clampNumber(s.width, DRAW.minWidth, DRAW.maxWidth, { fallback: 4 })),
          pts: s.pts.map(coord),
          createdAt: timestamp(s.createdAt),
        };
        if (d.kind === 'rect' || d.kind === 'ellipse') d.fill = validate.bool(s.fill);
        if (d.kind === 'text') {
          d.text = validate.cleanString(s.text, { max: DRAW.textChars, multiline: true, field: 'text' }).split('\n').slice(0, DRAW.textLines).join('\n');
          d.size = Math.round(validate.clampNumber(s.size, DRAW.minFont, DRAW.maxFont, { fallback: 28 }));
        }
        rows.push([d.id, code, key, d.ownerId, JSON.stringify(d)]);
        perMap.set(key, { n: used.n + 1, numbers: used.numbers + n });
        if (isId(s.id)) ids.set('drawing', s.id, d.id);
      });
      // One synchronous transaction: nothing else can interleave with it.
      db.exec('BEGIN');
      try {
        for (const r of rows) insert.run(...r);
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
  });

  // ------------------------------------------------------------ initiative
  register('initiative', {
    version: 1,
    order: 70, // after tokens and sheets
    export: ({ code, rooms }) => rooms.getState(code, 'initiative', null),
    async import({ code, rooms, validate, warn }, data, ids) {
      const d = obj(data) ?? {};
      const out = [];
      await each(list(d.entries, INIT.entries, warn, 'combatants'), warn, 'combatant', (e) => {
        if (!obj(e)) throw new Error('invalid');
        const tokenId = ids.get('token', e.tokenId);
        if (!tokenId) return;
        const entry = {
          id: newId('i_'),
          tokenId,
          name: validate.cleanString(e.name, { max: 32, allowEmpty: true }) || 'Combatant',
          init: e.init === null || e.init === undefined ? null : validate.clampInt(e.init, INIT.min, INIT.max, { field: 'initiative' }),
          mod: validate.clampInt(e.mod, INIT.modMin, INIT.modMax, { fallback: 0 }),
          hidden: e.hidden === true,
        };
        if (e.modManual === true) entry.modManual = true;
        ids.set('initiative', e.id, entry.id);
        out.push(entry);
      });
      rooms.setState(code, 'initiative', {
        active: d.active === true && out.length > 0,
        round: validate.clampInt(d.round, 0, INIT.round, { fallback: 0 }),
        turnId: ids.get('initiative', d.turnId) ?? null,
        entries: out,
      });
    },
  });

  // --------------------------------------------------- per-player colours
  const perPlayer = (ns, key, clean) => ({
    version: 1,
    order: 90,
    export: ({ code, rooms }) => rooms.getState(code, ns, null),
    import({ code, rooms }, data, ids) {
      const out = {};
      for (const [oldId, v] of entries(obj(data)?.[key], 200)) {
        const pid = ids.player(oldId);
        const value = clean(v);
        if (pid && value) out[pid] = value;
      }
      rooms.setState(code, ns, { [key]: out });
    },
  });
  register('ping', perPlayer('ping', 'colors', (v) => (typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v) ? v.toLowerCase() : null)));
  register('dice3d', perPlayer('dice3d', 'themes', (v) => (typeof v === 'string' && THEME_RE.test(v) ? v : null)));

}
