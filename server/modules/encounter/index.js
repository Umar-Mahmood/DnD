// Encounter builder (F-016): build, rate, save, deploy, reveal and award SRD
// (and homebrew) monster encounters. GM only: nothing here is ever sent to a
// player socket; the only player-visible effects are the tokens once revealed
// (through the layers module), the initiative tracker's own filtered views and
// the optional XP award message in chat.
//
// Storage:
//   table `encounters`         saved encounters, one JSON document per row
//                              { id, name, notes, environment, groups: [{ monsterId, count }], updatedAt }
//   room state ns "encounter"  { party: { custom: null | [{ name, level }] },
//                                deployments: [{ id, encounterId, name, createdAt, mapId,
//                                                tokens: [{ tokenId, monsterId, name, xp, dex }],
//                                                revealed, awarded }] }
//
// The party is auto-detected from character sheets owned by non-GM players
// (their `level`); the GM may override it with a custom list.
// Difficulty math lives in public/js/modules/encounter-math.js (shared with the client).
//
// Socket (all GM, rate limited):
//   encounter:save     { encounter: { id?, name, notes?, environment?, groups } } -> { encounter }
//   encounter:delete   { id }
//   encounter:party    { members: null | [{ name, level }] }   null = back to auto
//   encounter:random   { difficulty, environment?, crMin?, crMax?, levels? } -> { groups, rating }
//   encounter:deploy   { id? | groups, name?, x, y, placement?, hp?, initiative?: 'none'|'add'|'roll', cell?, sheets? }
//                      -> { deployment, initiative }
//   encounter:reveal   { id }                (deployment id)
//   encounter:award    { id, include?: 'defeated'|'all', post?: 'chat'|'gm', members? } -> { award }
//   encounter:dismiss  { id }
// Server -> GM: encounter:state { encounters, party, deployments, environments }
//
// services.encounter: rate(code, groups, levels?), party(code), deploymentOf(code, tokenId)

import crypto from 'node:crypto';
import {
  DIFFICULTIES, clampLevel, crValue, formation, generateEncounter, groupsLabel, rateEncounter, splitXp,
} from '../../../public/js/modules/encounter-math.js';
import { ENVIRONMENTS, environmentList } from './environments.js';

export const order = 140; // after compendium (130), initiative, layers, sheets

const NS = 'encounter';
const MAX_ENCOUNTERS = 100;
const MAX_GROUPS = 12;
const MAX_PER_GROUP = 20; // compendium spawn limit
const MAX_MONSTERS = 60;
const MAX_PARTY = 12;
const MAX_DEPLOYMENTS = 20;
const COORD_LIMIT = 100000;
const PLACEMENTS = { gm: { layer: 'gm', hidden: false }, hidden: { layer: 'tokens', hidden: true }, tokens: { layer: 'tokens', hidden: false } };
const INITIATIVE = new Set(['none', 'add', 'roll']);

const initial = () => ({ party: { custom: null }, deployments: [] });
const newId = (prefix) => `${prefix}${crypto.randomBytes(6).toString('base64url')}`;
const abilityMod = (score) => Math.floor(((Number(score) || 10) - 10) / 2);

export function register({ db, rooms, services, events, validate, UserError }) {
  db.exec(`CREATE TABLE IF NOT EXISTS encounters (
    room_code TEXT NOT NULL,
    id TEXT NOT NULL,
    data TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (room_code, id)
  )`);
  const q = {
    list: db.prepare('SELECT data FROM encounters WHERE room_code = ? ORDER BY updated_at DESC'),
    get: db.prepare('SELECT data FROM encounters WHERE room_code = ? AND id = ?'),
    count: db.prepare('SELECT COUNT(*) AS n FROM encounters WHERE room_code = ?'),
    upsert: db.prepare(`INSERT INTO encounters (room_code, id, data, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (room_code, id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`),
    remove: db.prepare('DELETE FROM encounters WHERE room_code = ? AND id = ?'),
  };
  const listEncounters = (code) => q.list.all(code).map((r) => JSON.parse(r.data));
  const getEncounter = (code, id) => {
    const row = q.get.get(code, id);
    return row ? JSON.parse(row.data) : null;
  };

  const read = (code) => ({ ...initial(), ...(rooms.getState(code, NS, null) ?? {}) });
  const compendium = () => {
    if (!services.compendium) throw new UserError('The bestiary is not available', 503);
    return services.compendium;
  };

  // ----------------------------------------------------------------- party
  /** Characters from sheets owned by (non-GM) players: [{ sheetId, name, level, ownerName }]. */
  function autoParty(code) {
    const room = rooms.getRoom(code);
    if (!room || !services.sheets?.list) return [];
    const out = [];
    for (const sheet of services.sheets.list(code)) {
      const owner = sheet.ownerId ? room.players.get(sheet.ownerId) : null;
      if (!owner || rooms.isGM(owner)) continue;
      out.push({ sheetId: sheet.id, name: String(sheet.data?.name || 'Character').slice(0, 40), level: clampLevel(sheet.data?.level), ownerName: owner.name });
    }
    return out.slice(0, MAX_PARTY);
  }

  function party(code) {
    const auto = autoParty(code);
    const custom = read(code).party?.custom ?? null;
    const members = custom ?? auto.map(({ name, level }) => ({ name, level }));
    return { auto, custom, members, levels: members.map((m) => m.level) };
  }

  // -------------------------------------------------------------- validate
  const cleanMonsterId = (code, id) => {
    const monsterId = validate.cleanId(id, 'monster id');
    if (!compendium().get(code, monsterId)) throw new UserError('Monster not found', 404);
    return monsterId;
  };

  function cleanGroups(code, value) {
    if (!Array.isArray(value)) throw new UserError('Add at least one monster');
    if (value.length > MAX_GROUPS) throw new UserError(`Too many monster groups (max ${MAX_GROUPS})`);
    const merged = new Map();
    for (const raw of value) {
      const g = validate.asObject(raw);
      const monsterId = cleanMonsterId(code, g.monsterId ?? g.id);
      const count = validate.clampInt(g.count ?? 1, 1, MAX_PER_GROUP, { field: 'count' });
      merged.set(monsterId, Math.min(MAX_PER_GROUP, (merged.get(monsterId) ?? 0) + count));
    }
    const groups = [...merged].map(([monsterId, count]) => ({ monsterId, count }));
    if (!groups.length) throw new UserError('Add at least one monster');
    if (groups.reduce((n, g) => n + g.count, 0) > MAX_MONSTERS) throw new UserError(`Too many monsters (max ${MAX_MONSTERS})`);
    return groups;
  }

  function cleanEnvironment(v) {
    if (v === undefined || v === null || v === '') return '';
    if (typeof v !== 'string' || !Object.hasOwn(ENVIRONMENTS, v)) throw new UserError('Unknown environment');
    return v;
  }

  function cleanLevels(value) {
    if (!Array.isArray(value)) throw new UserError('Party levels must be a list');
    if (value.length > MAX_PARTY) throw new UserError(`Party too large (max ${MAX_PARTY})`);
    return value.map((l) => validate.clampInt(l, 1, 20, { field: 'level' }));
  }

  /** Groups with monster details (name, cr, xp) for rating / labels. Unknown monsters are skipped. */
  function expand(code, groups) {
    const out = [];
    for (const g of groups) {
      const m = compendium().get(code, g.monsterId);
      if (m) out.push({ monsterId: g.monsterId, count: g.count, name: m.name, cr: m.cr, xp: m.xp, size: m.size, dex: m.abilities?.dex ?? 10 });
    }
    return out;
  }

  // ----------------------------------------------------------------- state
  function stateFor(code) {
    return {
      encounters: listEncounters(code),
      party: party(code),
      deployments: read(code).deployments,
      environments: environmentList(),
    };
  }
  const push = (code) => rooms.emitToGM(code, 'encounter:state', stateFor(code));

  // Coalesce pushes caused by sheet edits (levels), several can arrive per tick.
  const pending = new Set();
  function schedulePush(code) {
    if (pending.has(code)) return;
    pending.add(code);
    queueMicrotask(() => {
      pending.delete(code);
      push(code);
    });
  }
  for (const ev of ['sheet:created', 'sheet:removed', 'sheet:meta']) events.on(ev, ({ roomCode }) => roomCode && schedulePush(roomCode));
  const PARTY_FIELDS = new Set(['name', 'level']);
  const opField = (op) => (Array.isArray(op?.path) ? op.path[0] : String(op?.path ?? '').split('.')[0]);
  events.on('sheet:updated', ({ roomCode, ops }) => {
    // Only name / level edits change the party (ops is null for a whole-sheet import).
    if (roomCode && (!Array.isArray(ops) || ops.some((op) => PARTY_FIELDS.has(opField(op))))) schedulePush(roomCode);
  });

  rooms.onSync(({ socket, room, player }) => {
    if (rooms.isGM(player)) socket.emit('encounter:state', stateFor(room.code));
  });

  // ------------------------------------------------------------- encounters
  rooms.on('encounter:save', { gm: true, rate: 4 }, ({ room, data }) => {
    const raw = validate.asObject(data.encounter);
    const encounter = {
      id: null,
      name: validate.cleanString(raw.name, { max: 60, field: 'encounter name' }),
      notes: validate.cleanString(raw.notes ?? '', { max: 1000, allowEmpty: true, multiline: true, field: 'notes' }),
      environment: cleanEnvironment(raw.environment),
      groups: cleanGroups(room.code, raw.groups),
      updatedAt: Date.now(),
    };
    if (raw.id !== undefined && raw.id !== null && raw.id !== '') {
      encounter.id = validate.cleanId(raw.id, 'encounter id');
      if (!getEncounter(room.code, encounter.id)) throw new UserError('Encounter not found', 404);
    } else {
      if (q.count.get(room.code).n >= MAX_ENCOUNTERS) throw new UserError(`Too many saved encounters (max ${MAX_ENCOUNTERS})`);
      encounter.id = newId('e_');
    }
    q.upsert.run(room.code, encounter.id, JSON.stringify(encounter), encounter.updatedAt);
    push(room.code);
    return { encounter };
  });

  rooms.on('encounter:delete', { gm: true, rate: 4 }, ({ room, data }) => {
    const id = validate.cleanId(data.id, 'encounter id');
    if (!getEncounter(room.code, id)) throw new UserError('Encounter not found', 404);
    q.remove.run(room.code, id);
    push(room.code);
  });

  rooms.on('encounter:party', { gm: true, rate: 4 }, ({ room, data }) => {
    let custom = null;
    if (data.members !== null && data.members !== undefined) {
      if (!Array.isArray(data.members)) throw new UserError('Party must be a list');
      if (data.members.length > MAX_PARTY) throw new UserError(`Party too large (max ${MAX_PARTY})`);
      custom = data.members.map((raw, i) => {
        const m = validate.asObject(raw);
        return {
          name: validate.cleanString(m.name ?? '', { max: 40, allowEmpty: true, field: 'name' }) || `Hero ${i + 1}`,
          level: validate.clampInt(m.level, 1, 20, { field: 'level' }),
        };
      });
    }
    rooms.mutate(room.code, NS, initial(), (s) => {
      s.party = { custom };
    });
    push(room.code);
    return { party: party(room.code) };
  });

  // ----------------------------------------------------------------- random
  rooms.on('encounter:random', { gm: true, rate: 4 }, ({ room, data }) => {
    if (!DIFFICULTIES.includes(data.difficulty)) throw new UserError('Pick a difficulty');
    const environment = cleanEnvironment(data.environment);
    const levels = data.levels === undefined || data.levels === null ? party(room.code).levels : cleanLevels(data.levels);
    if (!levels.length) throw new UserError('Add the party first (players’ character sheets or a custom party)');
    const crs = compendium().CRS ?? [];
    const lo = data.crMin === undefined || data.crMin === null || data.crMin === '' ? -1 : crs.includes(String(data.crMin)) ? crValue(data.crMin) : null;
    const hi = data.crMax === undefined || data.crMax === null || data.crMax === '' ? 99 : crs.includes(String(data.crMax)) ? crValue(data.crMax) : null;
    if (lo === null || hi === null) throw new UserError('Invalid challenge rating');
    if (lo > hi) throw new UserError('The minimum CR is above the maximum CR');
    const allowed = environment ? new Set(ENVIRONMENTS[environment].ids) : null;
    const all = environment ? compendium().srd() : [...compendium().srd(), ...compendium().homebrew(room.code)];
    const candidates = all
      .filter((m) => (!allowed || allowed.has(m.id)) && crValue(m.cr) >= lo && crValue(m.cr) <= hi)
      .map((m) => ({ id: m.id, xp: m.xp }));
    const result = generateEncounter({ candidates, levels, difficulty: data.difficulty, rng: () => crypto.randomInt(0, 1e9) / 1e9 });
    if (!result) throw new UserError('No monsters fit that budget. Widen the CR band or change the environment.');
    return { groups: result.groups.map((g) => ({ monsterId: g.id, count: g.count })), rating: result.rating };
  });

  // ----------------------------------------------------------------- deploy
  // Monster initiative = DEX modifier, for tokens placed by an encounter.
  const tokenIndex = new Map(); // code -> Map(tokenId -> { dex })
  events.on('room:deleted', ({ roomCode }) => tokenIndex.delete(roomCode));
  function indexOf(code) {
    let idx = tokenIndex.get(code);
    if (!idx) {
      idx = new Map();
      for (const d of read(code).deployments) for (const t of d.tokens) idx.set(t.tokenId, t);
      tokenIndex.set(code, idx);
    }
    return idx;
  }
  (services.initiativeBonusSources ??= []).push((code, tokenId) => {
    const t = indexOf(code).get(tokenId);
    return t ? abilityMod(t.dex) : null;
  });

  function deploy(code, player, raw) {
    const o = validate.asObject(raw);
    if (!services.tokens?.add) throw new UserError('Tokens are not available', 503);
    let saved = null;
    let groups;
    if (o.id !== undefined && o.id !== null && o.id !== '') {
      saved = getEncounter(code, validate.cleanId(o.id, 'encounter id'));
      if (!saved) throw new UserError('Encounter not found', 404);
      groups = cleanGroups(code, saved.groups);
    } else {
      groups = cleanGroups(code, o.groups);
    }
    const detailed = expand(code, groups);
    const name = o.name ? validate.cleanString(o.name, { max: 60, field: 'name' }) : saved?.name ?? (groupsLabel(detailed).slice(0, 60) || 'Encounter');
    const x = validate.clampNumber(o.x ?? 0, -COORD_LIMIT, COORD_LIMIT, { field: 'x' });
    const y = validate.clampNumber(o.y ?? 0, -COORD_LIMIT, COORD_LIMIT, { field: 'y' });
    const placement = PLACEMENTS[o.placement ?? 'gm'];
    if (!placement) throw new UserError('Invalid placement');
    const hp = o.hp === 'roll' ? 'roll' : 'average';
    const sheet = o.sheets === undefined ? false : validate.bool(o.sheets); // F-044: linked NPC sheets
    const initiative = o.initiative ?? 'add';
    if (!INITIATIVE.has(initiative)) throw new UserError('Invalid initiative option');

    const mapId = services.maps?.viewOf?.(code, player) ?? null;
    const grid = services.maps?.gridOf?.(code, mapId) ?? { size: 70, snap: true };
    const cellPx = validate.clampNumber(o.cell ?? grid.size ?? 70, 10, 400, { field: 'cell' });
    const sizeCells = compendium().SIZE_CELLS ?? {};
    const anchors = formation(detailed.map((g) => ({ cells: sizeCells[g.size] ?? 1, count: g.count })), x, y, cellPx, grid);

    const tokens = [];
    let warning = null;
    for (let i = 0; i < detailed.length; i++) {
      const g = detailed[i];
      try {
        const spawned = compendium().spawn(code, player, {
          id: g.monsterId, x: anchors[i].x, y: anchors[i].y, count: g.count, hp, layer: placement.layer, hidden: placement.hidden, cell: cellPx, sheet,
        });
        for (const t of spawned) tokens.push({ tokenId: t.id, monsterId: g.monsterId, name: t.name, xp: g.xp, dex: g.dex });
      } catch (err) {
        if (!tokens.length) throw err;
        warning = `Only part of the encounter was placed: ${err.message}`;
        break;
      }
    }

    const deployment = {
      id: newId('d_'),
      encounterId: saved?.id ?? null,
      name,
      createdAt: Date.now(),
      mapId,
      tokens,
      revealed: placement.layer === 'tokens' && !placement.hidden,
      awarded: false,
    };
    rooms.mutate(code, NS, initial(), (s) => {
      s.deployments = [deployment, ...(s.deployments ?? [])].slice(0, MAX_DEPLOYMENTS);
    });
    tokenIndex.delete(code);

    let init = null;
    if (initiative !== 'none' && services.initiative?.addTokens) {
      try {
        init = services.initiative.addTokens(code, tokens.map((t) => t.tokenId), { roll: initiative === 'roll', player });
      } catch (err) {
        warning = warning ?? `Placed, but not added to initiative: ${err.message}`;
      }
    }
    push(code);
    return { deployment, initiative: init, ...(warning ? { warning } : {}) };
  }

  rooms.on('encounter:deploy', { gm: true, rate: 2 }, ({ room, player, data }) => deploy(room.code, player, data));

  const findDeployment = (code, id) => {
    const d = read(code).deployments.find((x) => x.id === validate.cleanId(id, 'deployment id'));
    if (!d) throw new UserError('That encounter is no longer on the board', 404);
    return d;
  };
  const markDeployment = (code, id, patch) =>
    rooms.mutate(code, NS, initial(), (s) => {
      const d = s.deployments.find((x) => x.id === id);
      if (d) Object.assign(d, patch);
    });

  rooms.on('encounter:reveal', { gm: true, rate: 4 }, ({ room, data }) => {
    const d = findDeployment(room.code, data.id);
    const ids = d.tokens.map((t) => t.tokenId).filter((id) => services.tokens?.get(room.code, id));
    if (!ids.length) throw new UserError('None of its tokens are left on the board');
    if (services.layers?.reveal) services.layers.reveal(room.code, ids);
    else {
      for (const id of ids) {
        services.tokens.patch(room.code, id, (t) => {
          t.hidden = false;
          if (t.layer === 'gm') t.layer = 'tokens';
        });
      }
    }
    markDeployment(room.code, d.id, { revealed: true });
    push(room.code);
    return { revealed: ids.length };
  });

  // --------------------------------------------------------------- XP award
  /** Defeated = token gone from the board, or at 0 HP (with a max HP set). */
  function isDefeated(code, tokenId) {
    if (!services.tokens?.get(code, tokenId)) return true;
    const s = services.tokenstatus?.get?.(code, tokenId);
    return !!s && Number(s.max) > 0 && Number(s.hp) <= 0;
  }

  function award(code, player, raw) {
    const o = validate.asObject(raw);
    const d = findDeployment(code, o.id);
    const include = o.include === 'all' ? 'all' : 'defeated';
    const post = o.post === 'gm' ? 'gm' : o.post === 'none' ? 'none' : 'chat';
    let members;
    if (o.members !== undefined && o.members !== null) {
      if (!Array.isArray(o.members) || o.members.length > MAX_PARTY) throw new UserError(`Pick 1 to ${MAX_PARTY} characters`);
      members = o.members.map((n) => validate.cleanString(n, { max: 40, field: 'character name' }));
    } else {
      members = party(code).members.map((m) => m.name);
    }
    if (!members.length) throw new UserError('There is nobody to award XP to. Set up the party first.');

    const counted = d.tokens.filter((t) => include === 'all' || isDefeated(code, t.tokenId));
    if (!counted.length) throw new UserError('No monsters of this encounter are defeated yet (or award all)');
    const byMonster = new Map();
    for (const t of counted) {
      const m = compendium().get(code, t.monsterId);
      const label = m?.name ?? t.name.replace(/\s+\d+$/, '');
      const entry = byMonster.get(label) ?? { name: label, count: 0, xp: 0 };
      entry.count += 1;
      entry.xp += t.xp;
      byMonster.set(label, entry);
    }
    const total = counted.reduce((n, t) => n + t.xp, 0);
    const { each, remainder } = splitXp(total, members.length);
    const groups = [...byMonster.values()];
    const text = [
      `⚔ Victory! Defeated: ${groupsLabel(groups)}.`,
      `${total.toLocaleString('en-US')} XP total: ${each.toLocaleString('en-US')} XP each for ${members.join(', ')}${remainder ? ` (${remainder} left over)` : ''}.`,
    ].join('\n');
    const summary = { deploymentId: d.id, include, total, each, remainder, members, groups, text };
    if (post === 'chat' && services.chat) services.chat.post(code, { kind: 'system', text });
    else if (post === 'gm' && services.chat) services.chat.post(code, { kind: 'text', author: player, text, visibility: 'gm' });
    markDeployment(code, d.id, { awarded: true });
    push(code);
    return summary;
  }

  rooms.on('encounter:award', { gm: true, rate: 2 }, ({ room, player, data }) => ({ award: award(room.code, player, data) }));

  rooms.on('encounter:dismiss', { gm: true, rate: 4 }, ({ room, data }) => {
    const d = findDeployment(room.code, data.id);
    rooms.mutate(room.code, NS, initial(), (s) => {
      s.deployments = s.deployments.filter((x) => x.id !== d.id);
    });
    tokenIndex.delete(room.code);
    push(room.code);
  });

  services.encounter = {
    /** Rate groups [{ monsterId, count }] against levels (default: the room's party). */
    rate: (code, groups, levels = null) => rateEncounter(expand(code, groups), levels ?? party(code).levels),
    party: (code) => party(code),
    deploymentOf: (code, tokenId) => read(code).deployments.find((d) => d.tokens.some((t) => t.tokenId === tokenId)) ?? null,
  };
}
