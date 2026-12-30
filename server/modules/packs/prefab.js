// Prefabs (F-051): capture a selection of a scene, clean untrusted prefab
// data, and stamp a prefab onto a scene.
//
// Prefab data (version 1), every coordinate relative to the anchor (a grid
// intersection of the source scene, see packs-logic.js):
//   {
//     v: 1, cell: <source grid size px>,
//     tokens:    [{ k, name, color, image, x, y, size, layer, hidden,
//                   status?: { hp, max, temp, show, conditions, exhaustion },
//                   vision?: { enabled, range, darkvision, blindsight, truesight },
//                   sheet?: <key of sheets[]>, monster?: <SRD monster id> }],
//     sheets:    [{ k, data, private, auto }]   NPC sheets (copied; never player sheets)
//     walls:     [{ x1, y1, x2, y2, t, s? }]
//     drawings:  [{ kind, layer, color, width, fill?, pts, text?, size? }]
//     templates: [{ shape, x, y, angle, size, color, label, width?, height? }]
//     pins:      [{ x, y, entry: { title, body, folder, tags, vis: 'private'|'all' } }]
//   }
// `image` is whatever the storage layer uses (a library blob name, a pack file
// ref, or a room /uploads URL while capturing); cleanPrefab() maps it through
// a callback so the caller decides what is acceptable.
//
// Stamping never writes another module's state directly: everything goes
// through that module's own socket handler (rooms.invoke, with its validation
// and limits) or its trusted service (tokens.add, sheets.create,
// sheetlink.link), so every new object gets a fresh id from its module.

import {
  PREFAB_VERSION, PREFAB_LIMITS as L, snapToGrid, transformPrefab,
} from '../../../public/js/modules/packs-logic.js';

const REL = 50000; // max distance from the anchor (px)
const TOKEN_LAYERS = ['map', 'objects', 'tokens', 'gm'];
const SHOW = ['gm', 'owner', 'all'];
const CONDITIONS = ['blinded', 'charmed', 'deafened', 'frightened', 'grappled', 'incapacitated', 'invisible', 'paralyzed', 'petrified', 'poisoned', 'prone', 'restrained', 'stunned', 'unconscious'];
const WALL_TYPES = ['wall', 'door', 'secret', 'window', 'oneway', 'illusion'];
const DOOR_STATES = ['closed', 'open', 'locked'];
const DRAW_KINDS = ['free', 'line', 'rect', 'ellipse', 'text'];
const SHAPES = ['cone', 'line', 'sphere', 'cube', 'cylinder'];
const KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SRD_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
const fin = (v) => typeof v === 'number' && Number.isFinite(v);
const r1 = (n) => Math.round(n * 10) / 10;
const clamp = (v, lo, hi, fb) => (fin(v) ? Math.min(hi, Math.max(lo, v)) : fb);
const rel = (v) => {
  if (!fin(v) || Math.abs(v) > REL) throw new Error('coordinate out of range');
  return r1(v);
};

/**
 * Validate untrusted prefab data. Bad records are dropped with a warning.
 * opts: { validate, warn(msg), image(ref) -> ref | null }
 */
export function cleanPrefab(raw, { validate, warn = () => {}, image = () => null }) {
  const d = obj(raw);
  if (!d) throw new Error('not a prefab');
  if (fin(d.v) && d.v > PREFAB_VERSION) throw new Error('made by a newer version of Rollhaven');
  const out = { v: PREFAB_VERSION, cell: r1(clamp(d.cell, 10, 400, 70)), tokens: [], sheets: [], walls: [], drawings: [], templates: [], pins: [] };
  const str = (v, max, { multiline = false, fb = '' } = {}) => {
    try {
      return validate.cleanString(typeof v === 'string' ? v : '', { max, allowEmpty: true, multiline }) || fb;
    } catch {
      return fb;
    }
  };
  const take = (list, max, what) => {
    if (!Array.isArray(list)) return [];
    if (list.length > max) warn(`only the first ${max} ${what} were kept`);
    return list.slice(0, max);
  };
  let bad = 0;
  const each = (list, fn) => {
    for (const item of list) {
      try {
        fn(item);
      } catch {
        bad++;
      }
    }
  };

  // Sheets first, so tokens can check their sheet key.
  const sheetKeys = new Set();
  each(take(d.sheets, L.sheets, 'NPC sheets'), (s) => {
    if (!obj(s) || !KEY_RE.test(s.k ?? '') || sheetKeys.has(s.k) || !obj(s.data)) throw new Error('bad sheet');
    const json = JSON.stringify(s.data);
    if (json.length > L.sheetBytes) throw new Error('sheet too large');
    sheetKeys.add(s.k);
    out.sheets.push({ k: s.k, data: JSON.parse(json), private: s.private !== false, auto: s.auto === true });
  });

  const tokenKeys = new Set();
  each(take(d.tokens, L.tokens, 'tokens'), (t) => {
    if (!obj(t)) throw new Error('bad token');
    const k = KEY_RE.test(t.k ?? '') && !tokenKeys.has(t.k) ? t.k : `t${tokenKeys.size + 1}`;
    tokenKeys.add(k);
    const token = {
      k,
      name: str(t.name, 32, { fb: 'Token' }),
      color: validate.cleanColor(t.color, '#8b1e1e'),
      image: t.image ? image(t.image) ?? null : null,
      x: rel(t.x),
      y: rel(t.y),
      size: clamp(t.size, 0.25, 10, 1),
      layer: TOKEN_LAYERS.includes(t.layer) ? t.layer : 'tokens',
      hidden: t.hidden === true,
    };
    const s = obj(t.status);
    if (s) {
      const hp = (v) => Math.round(clamp(v, 0, 99999, 0));
      token.status = {
        hp: hp(s.hp), max: hp(s.max), temp: hp(s.temp),
        show: SHOW.includes(s.show) ? s.show : 'owner',
        conditions: CONDITIONS.filter((c) => Array.isArray(s.conditions) && s.conditions.includes(c)),
        exhaustion: Math.round(clamp(s.exhaustion, 0, 6, 0)),
      };
    }
    const v = obj(t.vision);
    if (v) {
      const feet = (x) => Math.round(clamp(x, 0, 10000, 0));
      token.vision = {
        enabled: v.enabled === null || v.enabled === undefined ? null : v.enabled === true,
        range: feet(v.range),
        darkvision: v.darkvision === null || v.darkvision === undefined ? null : feet(v.darkvision),
        blindsight: feet(v.blindsight),
        truesight: feet(v.truesight),
      };
    }
    if (typeof t.sheet === 'string' && sheetKeys.has(t.sheet)) token.sheet = t.sheet;
    else if (typeof t.monster === 'string' && SRD_ID_RE.test(t.monster)) token.monster = t.monster;
    out.tokens.push(token);
  });
  // Sheets no token uses are dropped.
  const used = new Set(out.tokens.map((t) => t.sheet).filter(Boolean));
  out.sheets = out.sheets.filter((s) => used.has(s.k));

  each(take(d.walls, L.walls, 'walls'), (w) => {
    if (!obj(w) || !WALL_TYPES.includes(w.t ?? 'wall')) throw new Error('bad wall');
    const wall = { x1: rel(w.x1), y1: rel(w.y1), x2: rel(w.x2), y2: rel(w.y2), t: w.t ?? 'wall' };
    if (wall.x1 === wall.x2 && wall.y1 === wall.y2) throw new Error('zero wall');
    if (wall.t === 'door' || wall.t === 'secret') wall.s = DOOR_STATES.includes(w.s) ? w.s : 'closed';
    out.walls.push(wall);
  });

  let numbers = 0;
  each(take(d.drawings, L.drawings, 'drawings'), (raw2) => {
    const s = obj(raw2);
    if (!s || !DRAW_KINDS.includes(s.kind) || !Array.isArray(s.pts)) throw new Error('bad drawing');
    const n = s.pts.length;
    const ok = n % 2 === 0 && (s.kind === 'free' ? n >= 2 && n <= 4000 : s.kind === 'text' ? n === 2 : n === 4);
    if (!ok) throw new Error('bad points');
    if (numbers + n > L.drawingNumbers) {
      warn('some drawings were too detailed and were left out');
      return;
    }
    numbers += n;
    const dr = {
      kind: s.kind,
      layer: s.layer === 'gm' ? 'gm' : 'map',
      color: validate.cleanColor(s.color, '#e8c15a'),
      width: r1(clamp(s.width, 1, 80, 4)),
      pts: s.pts.map(rel),
    };
    if (s.kind === 'rect' || s.kind === 'ellipse') dr.fill = s.fill === true;
    if (s.kind === 'text') {
      dr.text = str(s.text, 300, { multiline: true }).split('\n').slice(0, 8).join('\n');
      if (!dr.text) throw new Error('empty text');
      dr.size = Math.round(clamp(s.size, 8, 400, 28));
    }
    out.drawings.push(dr);
  });

  each(take(d.templates, L.templates, 'templates'), (t) => {
    if (!obj(t) || !SHAPES.includes(t.shape)) throw new Error('bad template');
    const feet = (v, fb) => r1(clamp(v, 1, 1000, fb));
    const a = clamp(t.angle, -1e6, 1e6, 0) % 360;
    const tpl = {
      shape: t.shape, x: rel(t.x), y: rel(t.y), angle: Math.round((a < 0 ? a + 360 : a) * 100) / 100,
      size: feet(t.size, 5), color: validate.cleanColor(t.color, '#d4a937'), label: str(t.label, 40),
    };
    if (t.shape === 'line') tpl.width = feet(t.width, 5);
    if (t.shape === 'cylinder') tpl.height = feet(t.height, 20);
    out.templates.push(tpl);
  });

  each(take(d.pins, L.pins, 'pins'), (p) => {
    const e = obj(p?.entry);
    if (!e) throw new Error('bad pin');
    const title = str(e.title, 120);
    if (!title) throw new Error('pin without a title');
    const tags = Array.isArray(e.tags) ? e.tags.filter((x) => typeof x === 'string').map((x) => str(x, 32)).filter(Boolean).slice(0, 12) : [];
    out.pins.push({
      x: rel(p.x),
      y: rel(p.y),
      entry: { title, body: str(e.body, L.bodyChars, { multiline: true }), folder: str(e.folder, 80), tags, vis: e.vis === 'all' ? 'all' : 'private' },
    });
  });

  if (bad) warn(`${bad} damaged record${bad === 1 ? ' was' : 's were'} skipped`);
  if (JSON.stringify(out).length > L.dataBytes) throw new Error('prefab is too large');
  return out;
}

export const isEmptyPrefab = (p) => !(p.tokens.length || p.walls.length || p.drawings.length || p.templates.length || p.pins.length);

/**
 * Collect what lies inside `rect` ({ x, y, w, h }, scene px) on the scene `gm` is viewing.
 * include: { tokens, walls, drawings, templates, pins } (booleans, default all).
 * Returns { prefab, mapId } with token images as room /uploads URLs (prefab not cleaned yet).
 */
export function capture({ rooms, services }, code, gm, rect, include = {}) {
  const mapId = services.maps?.viewOf?.(code, gm) ?? null;
  if (!mapId) throw Object.assign(new Error('Open a scene first'), { user: true });
  const grid = services.maps.gridOf(code, mapId) ?? { size: 70, offsetX: 0, offsetY: 0 };
  const inside = (x, y) => x >= rect.x && x <= rect.x + rect.w && y >= rect.y && y <= rect.y + rect.h;
  const [ax, ay] = snapToGrid(rect.x + rect.w / 2, rect.y + rect.h / 2, grid);
  const R = (x, y) => [r1(x - ax), r1(y - ay)];
  const want = (k) => include[k] !== false;
  const prefab = { v: PREFAB_VERSION, cell: grid.size || 70, tokens: [], sheets: [], walls: [], drawings: [], templates: [], pins: [] };

  if (want('tokens')) {
    const tokens = Object.values(rooms.getState(code, 'tokens', null) ?? {}).filter((t) => t.mapId === mapId && inside(t.x, t.y));
    const lightTokens = rooms.getState(code, 'lighting', null)?.tokens ?? {};
    const autoSheets = rooms.getState(code, 'sheetlink', null)?.auto ?? {};
    const sheetKeys = new Map(); // sheetId -> key
    for (const t of tokens.slice(0, L.tokens)) {
      const [x, y] = R(t.x, t.y);
      const token = { k: `t${prefab.tokens.length + 1}`, name: t.name, color: t.color, image: t.image ?? null, x, y, size: t.size, layer: t.layer ?? 'tokens', hidden: !!t.hidden };
      const st = services.tokenstatus?.get?.(code, t.id);
      if (st) token.status = { hp: st.hp, max: st.max, temp: st.temp, show: st.show, conditions: st.conditions ?? [], exhaustion: st.exhaustion ?? 0 };
      const v = lightTokens[t.id];
      if (v) token.vision = { enabled: v.enabled ?? null, range: v.range ?? 0, darkvision: v.darkvision ?? null, blindsight: v.blindsight ?? 0, truesight: v.truesight ?? 0 };
      const sheetId = services.sheetlink?.sheetOf?.(code, t.id);
      const sheet = sheetId ? services.sheets?.get?.(code, sheetId) : null;
      const npc = sheet && (sheet.ownerId === null || rooms.isGM(rooms.getRoom(code)?.players.get(sheet.ownerId) ?? {}));
      if (npc) {
        const auto = autoSheets[sheetId] === true;
        // An auto NPC sheet belongs to one token; a hand-made one may be shared by several.
        const key = auto ? null : sheetKeys.get(sheetId);
        if (key) token.sheet = key;
        else if (prefab.sheets.length < L.sheets) {
          const k = `s${prefab.sheets.length + 1}`;
          prefab.sheets.push({ k, data: sheet.data, private: sheet.private !== false, auto });
          if (!auto) sheetKeys.set(sheetId, k);
          token.sheet = k;
        }
      }
      prefab.tokens.push(token);
    }
  }
  if (want('walls') && services.lighting?.walls) {
    for (const w of services.lighting.walls(code, mapId)) {
      if (!inside(w.x1, w.y1) || !inside(w.x2, w.y2)) continue;
      const [x1, y1] = R(w.x1, w.y1);
      const [x2, y2] = R(w.x2, w.y2);
      const wall = { x1, y1, x2, y2, t: w.t };
      if (w.s) wall.s = w.s;
      prefab.walls.push(wall);
    }
  }
  if (want('drawings') && services.draw?.list) {
    for (const d of services.draw.list(code, mapId)) {
      let all = true;
      for (let i = 0; i + 1 < d.pts.length && all; i += 2) all = inside(d.pts[i], d.pts[i + 1]);
      if (!all) continue;
      const pts = [];
      for (let i = 0; i + 1 < d.pts.length; i += 2) pts.push(...R(d.pts[i], d.pts[i + 1]));
      const dr = { kind: d.kind, layer: d.layer, color: d.color, width: d.width, pts };
      if ('fill' in d) dr.fill = d.fill;
      if (d.kind === 'text') {
        dr.text = d.text;
        dr.size = d.size;
      }
      prefab.drawings.push(dr);
    }
  }
  if (want('templates') && services.measure?.templates) {
    for (const t of services.measure.templates(code, mapId)) {
      if (!inside(t.x, t.y)) continue;
      const [x, y] = R(t.x, t.y);
      const tpl = { shape: t.shape, x, y, angle: t.angle, size: t.size, color: t.color, label: t.label ?? '' };
      if (t.width !== undefined) tpl.width = t.width;
      if (t.height !== undefined) tpl.height = t.height;
      prefab.templates.push(tpl);
    }
  }
  if (want('pins') && services.journal) {
    for (const p of rooms.getState(code, 'journal', null)?.pins ?? []) {
      if (p.mapId !== mapId || !inside(p.x, p.y)) continue;
      // Players' private notes stay theirs, even when pinned in the selection.
      if (!services.journal.canView(code, p.entryId, gm)) continue;
      const e = services.journal.get(code, p.entryId);
      if (!e) continue;
      const [x, y] = R(p.x, p.y);
      prefab.pins.push({ x, y, entry: { title: e.title, body: e.body, folder: e.folder ?? '', tags: e.tags ?? [], vis: e.vis === 'all' ? 'all' : 'private' } });
    }
  }
  return { prefab, mapId, anchor: { x: ax, y: ay } };
}

/**
 * Stamp a CLEAN prefab onto the scene `gm` is viewing.
 * opts: { place, imageUrl: async (ref) -> '/uploads/..' | null, compendium monster lookup via services }
 * Returns { mapId, created: { tokens, walls, drawings, templates, pins, entries, sheets }, warnings }.
 */
export async function stamp({ rooms, services, log }, code, gm, prefab, place, { imageUrl = async () => null } = {}) {
  const mapId = services.maps?.viewOf?.(code, gm) ?? null;
  if (!mapId) throw Object.assign(new Error('Open a scene first'), { user: true });
  const t = transformPrefab(prefab, place);
  const created = { tokens: [], walls: [], drawings: [], templates: [], pins: [], entries: [], sheets: [] };
  const warnings = [];
  const attempt = async (what, fn) => {
    try {
      return await fn();
    } catch (err) {
      if (warnings.length < 30) warnings.push(`${what}: ${err.message}`);
      return null;
    }
  };
  const invoke = (event, data) => rooms.invoke(event, code, gm, data);

  // Capacity checks first, so a stamp is not left half-done by a full scene.
  const tokenCount = Object.keys(rooms.getState(code, 'tokens', null) ?? {}).length;
  if (tokenCount + t.tokens.length > 500) throw Object.assign(new Error(`Not enough room for ${t.tokens.length} more tokens (max 500 per table)`), { user: true });
  if (t.walls.length && services.lighting?.walls && services.lighting.walls(code, mapId).length + t.walls.length > 2000) {
    throw Object.assign(new Error('This scene has too many walls for this prefab (max 2000)'), { user: true });
  }

  // Walls (500 per call).
  if (t.walls.length && rooms.hasHandler('lighting:walls:add')) {
    for (let i = 0; i < t.walls.length; i += 500) {
      const res = await attempt('walls', () => invoke('lighting:walls:add', { mapId, walls: t.walls.slice(i, i + 500) }));
      if (res?.ids) created.walls.push(...res.ids);
    }
  }
  // Drawings (100 per call, at most 40000 numbers).
  if (t.drawings.length && rooms.hasHandler('draw:add')) {
    let batch = [];
    let n = 0;
    const flush = async () => {
      if (!batch.length) return;
      const res = await attempt('drawings', () => invoke('draw:add', { drawings: batch }));
      if (res?.ids) created.drawings.push(...res.ids);
      batch = [];
      n = 0;
    };
    for (const d of t.drawings) {
      if (batch.length >= 100 || n + d.pts.length > 40000) await flush();
      batch.push(d);
      n += d.pts.length;
    }
    await flush();
  }
  // Templates.
  if (rooms.hasHandler('measure:template:add')) {
    for (const tpl of t.templates) {
      const res = await attempt('templates', () => invoke('measure:template:add', tpl));
      if (res?.template) created.templates.push(res.template.id);
    }
  }
  // Tokens (+ status, vision, NPC sheets).
  const images = new Map();
  const sharedSheets = new Map(); // key -> sheetId (non-auto sheets: one per stamp)
  const sheetByKey = new Map(prefab.sheets.map((s) => [s.k, s]));
  for (const tk of t.tokens) {
    let image = null;
    if (tk.image) {
      if (!images.has(tk.image)) images.set(tk.image, await attempt('token art', () => imageUrl(tk.image)));
      image = images.get(tk.image);
    }
    const token = await attempt(`token "${tk.name}"`, async () => {
      const tok = services.tokens.add(code, gm, { name: tk.name, color: tk.color, image, x: tk.x, y: tk.y, size: tk.size, layer: tk.layer, hidden: tk.hidden });
      if (tok.mapId !== mapId) services.tokens.patch(code, tok.id, (x) => void (x.mapId = mapId));
      return tok;
    });
    if (!token) continue;
    created.tokens.push(token.id);
    let monster = null;
    if (tk.monster) {
      monster = services.compendium?.get?.(code, tk.monster) ?? null;
      if (!monster || monster.homebrew) {
        monster = null;
        warnings.length < 30 && warnings.push(`token "${tk.name}": unknown SRD monster "${tk.monster}"`);
      }
    }
    if (tk.status || monster) {
      const s = tk.status ?? { hp: monster.hp, max: monster.hp, temp: 0, show: 'owner', conditions: [], exhaustion: 0 };
      await attempt(`status of "${tk.name}"`, () => invoke('tokenstatus:set', { id: token.id, ...s }));
    }
    if (tk.vision && rooms.hasHandler('lighting:token')) {
      await attempt(`vision of "${tk.name}"`, () => invoke('lighting:token', { id: token.id, ...tk.vision }));
    }
    const sheetDef = tk.sheet ? sheetByKey.get(tk.sheet) : null;
    if (sheetDef && services.sheets?.create && services.sheetlink?.link) {
      await attempt(`sheet of "${tk.name}"`, () => {
        let sheetId = sheetDef.auto ? null : sharedSheets.get(sheetDef.k);
        if (!sheetId) {
          sheetId = services.sheets.create(code, { data: sheetDef.data, ownerId: null, private: sheetDef.private }).id;
          created.sheets.push(sheetId);
          if (!sheetDef.auto) sharedSheets.set(sheetDef.k, sheetId);
        }
        services.sheetlink.link(code, token.id, sheetId, { auto: sheetDef.auto });
      });
    } else if (monster && services.sheetlink?.linkMonster) {
      await attempt(`sheet of "${tk.name}"`, () => created.sheets.push(services.sheetlink.linkMonster(code, token.id, monster, { hp: monster.hp })));
    }
  }
  // Journal pins (each with a new entry).
  if (t.pins.length && rooms.hasHandler('journal:create')) {
    for (const p of t.pins) {
      const res = await attempt('journal', () => invoke('journal:create', p.entry));
      const entryId = res?.entry?.id;
      if (!entryId) continue;
      created.entries.push(entryId);
      const pin = await attempt('pins', () => invoke('journal:pin:add', { entryId, x: p.x, y: p.y }));
      if (pin?.pin) created.pins.push(pin.pin.id);
    }
  }
  if (warnings.length) log?.info?.(`[packs] stamp in ${code} finished with ${warnings.length} warning(s)`);
  return { mapId, created, warnings };
}
