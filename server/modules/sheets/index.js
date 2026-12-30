// Character sheets (5e SRD): persisted per room, edited live by their owner
// and the GM, viewable by everyone unless marked private (then GM + owner).
//
// Storage: own table `sheets` (one JSON document per sheet), cached in memory
// per room while the room is in use. Every accepted edit is written through.
//
// Edits are small operations (see public/js/modules/sheets-rules.js, shared
// with the client) so two people editing different fields never clobber each
// other. Each accepted batch bumps the sheet's `rev` and is relayed as
// `sheets:changed { id, rev, ops, client }` to everyone who may view it.
//
// Socket events (client -> server):
//   sheets:get     { id }                                  -> { sheet }
//   sheets:create  { name?, data?, ownerId? (GM), private? } -> { sheet }
//                  (owner-less GM/NPC sheets default to private; players' default to public)
//   sheets:update  { id, ops: [...], client? }             -> { rev }
//   sheets:replace { id, data }  (JSON import over a sheet) -> { sheet }
//   sheets:meta    { id, private?, ownerId? (GM) }         -> { summary }
//   sheets:remove  { id }
//   sheets:roll    { id, kind, key?, mode?, crit?, visibility? } -> { roll | hidden, label }
// Sheets v3 (builder, level-up, rests; rules in public/js/modules/sheets-build.js):
//   sheets:srd           {}                      -> { srd }   SRD 5.1 classes / species / backgrounds / feats / items
//   sheets:rollAbilities {}                      -> { scores: [6 totals], rolls }  4d6 drop lowest x6, posted to chat;
//                        kept per player (in memory) for the 'roll' method of sheets:build
//   sheets:build         { choices, ownerId? (GM) } -> { sheet }   wizard: validated, HP rolled here when asked
//   sheets:levelup       { id, choice }          -> { summary }  (choice: see levelUpOps)
//   sheets:rest          { id, kind: 'short' | 'long', spend?: { d8: 2, ... } } -> { summary }
//   sheets:partyRest     { kind } (GM)           -> { count }   every player-owned sheet
//   Rests and level-ups post a chat summary.
// Server -> client: sheets:list { sheets }, sheets:upsert { sheet: summary },
//   sheets:changed { id, rev, ops, client }, sheets:replaced { sheet }, sheets:removed { id }.
//
// services.sheets (for F-019 sheet <-> token link, F-031, F-033):
//   get(code, id) -> sheet copy | null       list(code) -> sheet copies
//   summary(code, id) -> summary | null      derive(data) -> computed numbers
//   update(code, id, ops, { by? }) -> { rev, ops }   (trusted: no permission check)
//   create(code, { data, ownerId?, private? }) -> sheet copy, remove(code, id)  (trusted, F-044)
//   canView(code, id, player), canEdit(code, id, player)
// Domain events on `events`: 'sheet:created' / 'sheet:updated' { roomCode, id, ops, rev } / 'sheet:removed',
//   'sheet:meta' { roomCode, id } (owner or privacy changed: who may view it),
//   'sheet:rest' { roomCode, id, kind } (after a short / long rest's ops, F-068).

import crypto from 'node:crypto';
import {
  applyOp,
  buildRoll,
  derive,
  normalizeSheet,
  rollEffects,
  summarize,
  combineRollAdjustments,
  SheetError,
  LIMITS,
  ROLL_KINDS,
} from '../../../public/js/modules/sheets-rules.js';
import {
  buildCharacter,
  levelUpOps,
  shortRestOps,
  longRestOps,
  restSummaryText,
  BuildError,
} from '../../../public/js/modules/sheets-build.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SRD_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'data', 'srd-character.json');
/** SRD 5.1 character options (built + audited by scripts/sheets-srd-build.js). */
export const loadSrdCharacter = () => JSON.parse(fs.readFileSync(SRD_FILE, 'utf8'));

const MAX_SHEETS_PER_ROOM = 200;
const MAX_SHEETS_PER_PLAYER = 12;
const MODES = new Set(['normal', 'adv', 'dis']);

export function register({ db, rooms, services, events, validate, UserError, log }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sheets (
      id          TEXT PRIMARY KEY,
      room_code   TEXT NOT NULL REFERENCES rooms(code) ON DELETE CASCADE,
      owner_id    TEXT,
      private     INTEGER NOT NULL DEFAULT 0,
      rev         INTEGER NOT NULL DEFAULT 0,
      data        TEXT NOT NULL,
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sheets_room ON sheets(room_code);
  `);
  const stmt = {
    byRoom: db.prepare('SELECT * FROM sheets WHERE room_code = ? ORDER BY created_at'),
    insert: db.prepare(
      'INSERT INTO sheets (id, room_code, owner_id, private, rev, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ),
    save: db.prepare('UPDATE sheets SET owner_id = ?, private = ?, rev = ?, data = ?, updated_at = ? WHERE id = ? AND room_code = ?'),
    remove: db.prepare('DELETE FROM sheets WHERE id = ? AND room_code = ?'),
  };

  // ------------------------------------------------------------ storage
  const cache = new Map(); // roomCode -> Map(id -> sheet)
  events.on('room:deleted', ({ roomCode }) => cache.delete(roomCode));

  function roomSheets(code) {
    let m = cache.get(code);
    if (m) return m;
    m = new Map();
    for (const row of stmt.byRoom.all(code)) {
      let data;
      try {
        data = normalizeSheet(JSON.parse(row.data));
      } catch (err) {
        log.error(`[sheets] unreadable sheet ${row.id} in ${code}:`, err);
        continue;
      }
      m.set(row.id, {
        id: row.id,
        ownerId: row.owner_id ?? null,
        private: !!row.private,
        rev: Number(row.rev),
        data,
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
      });
    }
    cache.set(code, m);
    return m;
  }

  function persist(code, sheet) {
    stmt.save.run(sheet.ownerId, sheet.private ? 1 : 0, sheet.rev, JSON.stringify(sheet.data), sheet.updatedAt, sheet.id, code);
  }

  function requireSheet(code, id) {
    const sheet = roomSheets(code).get(validate.cleanId(id, 'sheet'));
    if (!sheet) throw new UserError('That character sheet no longer exists', 404);
    return sheet;
  }

  // -------------------------------------------------------- permissions
  const isGM = (player) => rooms.isGM(player);
  const canView = (sheet, player) => !!player && (isGM(player) || sheet.ownerId === player.id || !sheet.private);
  const canEdit = (sheet, player) => !!player && (isGM(player) || (!!sheet.ownerId && sheet.ownerId === player.id));

  function ownerName(code, sheet) {
    if (!sheet.ownerId) return null;
    return rooms.getRoom(code)?.players.get(sheet.ownerId)?.name ?? null;
  }

  const summaryOf = (code, sheet) => ({
    id: sheet.id,
    ownerId: sheet.ownerId,
    ownerName: ownerName(code, sheet),
    private: sheet.private,
    rev: sheet.rev,
    updatedAt: sheet.updatedAt,
    ...summarize(sheet.data),
  });
  const fullOf = (code, sheet) => ({ ...summaryOf(code, sheet), data: sheet.data });

  /** Call `fn(player)` for every room member who may view the sheet. */
  function forViewers(code, sheet, fn) {
    const room = rooms.getRoom(code);
    if (!room) return;
    for (const player of room.players.values()) if (canView(sheet, player)) fn(player);
  }

  /** Re-send a sheet's summary: upsert to viewers, removal to players who just lost access. */
  function announce(code, sheet, viewersBefore = null) {
    const summary = summaryOf(code, sheet);
    const room = rooms.getRoom(code);
    if (!room) return;
    for (const player of room.players.values()) {
      if (canView(sheet, player)) rooms.emitToPlayer(code, player.id, 'sheets:upsert', { sheet: summary });
      else if (!viewersBefore || viewersBefore.has(player.id)) rooms.emitToPlayer(code, player.id, 'sheets:removed', { id: sheet.id });
    }
  }

  const viewerIds = (code, sheet) => {
    const ids = new Set();
    forViewers(code, sheet, (p) => ids.add(p.id));
    return ids;
  };

  // --------------------------------------------------------------- edits
  const SUMMARY_FIELDS = new Set(['name', 'cls', 'subclass', 'level', 'species', 'color', 'hp', 'hpMax', 'hpTemp', 'ac', 'abilities', 'initBonus', 'jack', 'classes', 'concentration']);

  /** Apply ops atomically (all or nothing), persist and relay. Returns { rev, ops }. */
  function applyOps(code, sheet, rawOps, { client = null, maxOps = LIMITS.opsPerUpdate } = {}) {
    if (!Array.isArray(rawOps) || rawOps.length === 0) throw new UserError('Nothing to change');
    if (rawOps.length > maxOps) throw new UserError('Too many changes at once');
    const draft = structuredClone(sheet.data);
    const clean = [];
    try {
      for (const op of rawOps) {
        const out = applyOp(draft, op);
        if (!out.skipped) clean.push(out);
      }
    } catch (err) {
      if (err instanceof SheetError) throw new UserError(err.message);
      throw err;
    }
    if (!clean.length) return { rev: sheet.rev, ops: [] };
    const json = JSON.stringify(draft);
    if (json.length > LIMITS.sheetBytes) throw new UserError('This sheet is too large; trim some notes or lists');

    sheet.data = draft;
    sheet.rev += 1;
    sheet.updatedAt = Date.now();
    persist(code, sheet);

    const payload = { id: sheet.id, rev: sheet.rev, ops: clean, client };
    forViewers(code, sheet, (p) => rooms.emitToPlayer(code, p.id, 'sheets:changed', payload));
    // Content edits never change who may view the sheet: announce to viewers only
    // (QA2: a null "before" set made every private NPC sheet's HP change send
    // sheets:removed { id } to every player, a timing side channel).
    if (clean.some((o) => SUMMARY_FIELDS.has(o.path[0]))) announce(code, sheet, viewerIds(code, sheet));
    events.emit('sheet:updated', { roomCode: code, id: sheet.id, ops: clean, rev: sheet.rev });
    return { rev: sheet.rev, ops: clean };
  }

  function createSheet(code, { ownerId, isPrivate, data }) {
    const sheets = roomSheets(code);
    if (sheets.size >= MAX_SHEETS_PER_ROOM) throw new UserError(`A table can hold at most ${MAX_SHEETS_PER_ROOM} sheets`);
    const now = Date.now();
    const sheet = { id: crypto.randomBytes(9).toString('base64url'), ownerId, private: isPrivate, rev: 1, data, createdAt: now, updatedAt: now };
    const json = JSON.stringify(data);
    if (json.length > LIMITS.sheetBytes) throw new UserError('That sheet is too large to import');
    stmt.insert.run(sheet.id, code, ownerId, isPrivate ? 1 : 0, sheet.rev, json, now, now);
    sheets.set(sheet.id, sheet);
    announce(code, sheet, new Set());
    events.emit('sheet:created', { roomCode: code, id: sheet.id });
    return sheet;
  }

  /** Lenient import of client JSON (wrapper or raw data). */
  function importData(raw, fallbackName) {
    const src = validate.asObject(raw);
    const data = normalizeSheet(src);
    if (fallbackName && !(src.data?.name ?? src.name)) data.name = fallbackName;
    return data;
  }

  // ------------------------------------------------------------- sockets
  rooms.onSync(({ socket, room, player }) => {
    const sheets = [...roomSheets(room.code).values()].filter((s) => canView(s, player)).map((s) => summaryOf(room.code, s));
    socket.emit('sheets:list', { sheets });
  });

  // Free the cache once nobody is at the table (the DB stays authoritative).
  rooms.onLeave(({ room }) => {
    if (!rooms.presence(room.code).some((p) => p.online)) cache.delete(room.code);
  });

  rooms.on('sheets:get', { rate: 20 }, ({ room, player, data }) => {
    const sheet = requireSheet(room.code, data.id);
    if (!canView(sheet, player)) throw new UserError('That sheet is private', 403);
    return { sheet: fullOf(room.code, sheet) };
  });

  rooms.on('sheets:create', { rate: 2 }, ({ room, player, data }) => {
    let ownerId = player.id;
    if (isGM(player)) {
      // The GM may create sheets for a player, or for themselves (NPCs: ownerId null).
      if (data.ownerId === null || data.ownerId === undefined || data.ownerId === '') ownerId = null;
      else {
        ownerId = validate.cleanId(data.ownerId, 'owner');
        if (!room.players.has(ownerId)) throw new UserError('Unknown player');
      }
    } else {
      const owned = [...roomSheets(room.code).values()].filter((s) => s.ownerId === player.id).length;
      if (owned >= MAX_SHEETS_PER_PLAYER) throw new UserError(`You can have at most ${MAX_SHEETS_PER_PLAYER} sheets here`);
    }
    const name = validate.cleanString(data.name, { max: 60, allowEmpty: true });
    const sheetData = data.data !== undefined ? importData(data.data, name) : normalizeSheet({ name: name || 'New Adventurer' });
    if (name && data.data === undefined) sheetData.name = name;
    // Owner-less (NPC) sheets made by the GM start private so prepared foes are
    // not spoiled; an explicit `private: false` still makes them public.
    const isPrivate = data.private === undefined || data.private === null ? ownerId === null : validate.bool(data.private);
    const sheet = createSheet(room.code, { ownerId, isPrivate, data: sheetData });
    return { sheet: fullOf(room.code, sheet) };
  });

  rooms.on('sheets:update', { rate: 15 }, ({ room, player, data }) => {
    const sheet = requireSheet(room.code, data.id);
    if (!canEdit(sheet, player)) throw new UserError('You can only edit your own sheets', 403);
    const client = typeof data.client === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(data.client) ? data.client : null;
    const { rev } = applyOps(room.code, sheet, data.ops, { client });
    return { rev };
  });

  rooms.on('sheets:replace', { rate: 2 }, ({ room, player, data }) => {
    const sheet = requireSheet(room.code, data.id);
    if (!canEdit(sheet, player)) throw new UserError('You can only edit your own sheets', 403);
    const next = importData(data.data, sheet.data.name);
    if (JSON.stringify(next).length > LIMITS.sheetBytes) throw new UserError('That sheet is too large to import');
    sheet.data = next;
    sheet.rev += 1;
    sheet.updatedAt = Date.now();
    persist(room.code, sheet);
    const full = fullOf(room.code, sheet);
    forViewers(room.code, sheet, (p) => rooms.emitToPlayer(room.code, p.id, 'sheets:replaced', { sheet: full }));
    announce(room.code, sheet, viewerIds(room.code, sheet));
    events.emit('sheet:updated', { roomCode: room.code, id: sheet.id, ops: null, rev: sheet.rev });
    return { sheet: full };
  });

  rooms.on('sheets:meta', { rate: 5 }, ({ room, player, data }) => {
    const sheet = requireSheet(room.code, data.id);
    if (!canEdit(sheet, player)) throw new UserError('You can only change your own sheets', 403);
    const before = viewerIds(room.code, sheet);
    if (data.private !== undefined) sheet.private = validate.bool(data.private);
    if (data.ownerId !== undefined) {
      if (!isGM(player)) throw new UserError('Only the GM can hand a sheet to someone else', 403);
      if (data.ownerId === null || data.ownerId === '') sheet.ownerId = null;
      else {
        const id = validate.cleanId(data.ownerId, 'owner');
        if (!room.players.has(id)) throw new UserError('Unknown player');
        sheet.ownerId = id;
      }
    }
    sheet.updatedAt = Date.now();
    persist(room.code, sheet);
    announce(room.code, sheet, before);
    events.emit('sheet:meta', { roomCode: room.code, id: sheet.id });
    // New viewers need the full document only when they open it (sheets:get).
    return { summary: summaryOf(room.code, sheet) };
  });

  function removeSheet(code, sheet) {
    const viewers = viewerIds(code, sheet);
    stmt.remove.run(sheet.id, code);
    roomSheets(code).delete(sheet.id);
    for (const id of viewers) rooms.emitToPlayer(code, id, 'sheets:removed', { id: sheet.id });
    events.emit('sheet:removed', { roomCode: code, id: sheet.id });
  }

  rooms.on('sheets:remove', { rate: 3 }, ({ room, player, data }) => {
    const sheet = requireSheet(room.code, data.id);
    if (!canEdit(sheet, player)) throw new UserError('You can only delete your own sheets', 403);
    removeSheet(room.code, sheet);
    return {};
  });

  rooms.on('sheets:roll', { rate: 5 }, ({ room, player, data }) => {
    const sheet = requireSheet(room.code, data.id);
    if (!canEdit(sheet, player)) throw new UserError('Only the owner or the GM can roll from this sheet', 403);
    if (!ROLL_KINDS.includes(data.kind)) throw new UserError('Unknown roll');
    const key = data.key === undefined || data.key === null ? null : validate.cleanString(data.key, { max: 40, field: 'roll' });
    let mode = MODES.has(data.mode) ? data.mode : 'normal';
    const crit = validate.bool(data.crit);
    const build = (m) => {
      try {
        return buildRoll(sheet.data, { kind: data.kind, key, mode: m, crit });
      } catch (err) {
        if (err instanceof SheetError) throw new UserError(err.message);
        throw err;
      }
    };
    let built = build(mode); // refuse a roll with nothing to roll before any adjuster spends anything
    // Roll adjusters (F-067 conditions, F-068 class features): every answer counts, see
    // combineRollAdjustments. Only d20 rolls are adjusted.
    const adjust = built.d20
      ? combineRollAdjustments(mode, (services.rollAdjusters ?? []).map((fn) => {
          try {
            return fn(room.code, { sheet, kind: data.kind, key, mode, player });
          } catch {
            return null; // one broken adjuster must not block the roll
          }
        }))
      : null;
    if (adjust) {
      if (adjust.mode !== mode) built = build((mode = adjust.mode));
      if (adjust.bonus) built.expression = `${built.expression}${adjust.bonus > 0 ? '+' : '-'}${Math.abs(adjust.bonus)}`;
      for (const die of adjust.dice) built.expression = `${built.expression}+${die}`;
      if (adjust.notes.length) built.label = `${built.label} · ${adjust.notes.join('; ')}`;
    }
    if (!services.dice) throw new UserError('Dice are not available');
    const roll = services.dice.roll(built.expression);

    const allowed = services.chat?.ROLL_VISIBILITIES;
    const visibility = typeof data.visibility === 'string' && allowed?.has(data.visibility) ? data.visibility : 'public';
    let result;
    if (services.chat) {
      const message = services.chat.post(room.code, { kind: 'roll', author: player, text: built.label.slice(0, 120), roll, visibility });
      const own = services.chat.viewFor ? services.chat.viewFor(message, player) : message;
      result = own?.hidden ? { hidden: true } : { roll };
    } else {
      rooms.emit(room.code, 'dice:rolled', { author: player, label: built.label, roll, ts: Date.now() });
      result = { roll };
    }

    // Death saves and hit dice update the sheet, unless the roller may not
    // know the result (a blind roll).
    const effects = result.hidden ? [] : rollEffects(sheet.data, built, roll);
    if (effects.length) applyOps(room.code, sheet, effects);
    return { ...result, label: built.label, effects: effects.length };
  });

  // --------------------------------------------------- Sheets v3: builder, level-up, rests
  const srd = loadSrdCharacter();
  const spellList = () => services.spells?.all?.() ?? [];
  const rolledScores = new Map(); // `${roomCode}:${playerId}` -> [six totals]
  events.on('room:deleted', ({ roomCode }) => {
    for (const k of rolledScores.keys()) if (k.startsWith(`${roomCode}:`)) rolledScores.delete(k);
  });
  const diceRoll = (expr) => {
    if (!services.dice) throw new UserError('Dice are not available', 503);
    const r = services.dice.roll(expr);
    return { total: r.total, text: r.text, roll: r };
  };
  const ruled = (fn) => {
    try {
      return fn();
    } catch (err) {
      if (err instanceof BuildError || err instanceof SheetError) throw new UserError(err.message);
      throw err;
    }
  };
  const say = (code, text) => services.chat?.system?.(code, text.slice(0, 1000));
  /**
   * A chat line about one sheet. A private sheet (e.g. a GM's NPC) is only
   * announced to its viewers' side: the GM(s) and the acting player (QA sweep
   * #3: "Mira created Vex the assassin…" used to reach every player).
   */
  const sayAbout = (code, sheet, player, text) => {
    if (!sheet.private) return say(code, text);
    services.chat?.post?.(code, { kind: 'system', author: { id: player.id, name: player.name, role: player.role }, text: text.slice(0, 1000), visibility: 'gm' });
  };

  rooms.on('sheets:srd', { rate: 3 }, () => ({ srd }));

  rooms.on('sheets:rollAbilities', { rate: 2 }, ({ room, player }) => {
    const rolls = Array.from({ length: 6 }, () => diceRoll('4d6dl1'));
    const scores = rolls.map((r) => r.total);
    rolledScores.set(`${room.code}:${player.id}`, scores);
    say(room.code, `${player.name} rolls ability scores (4d6, drop lowest): ${scores.join(', ')}`);
    return { scores, rolls: rolls.map((r) => r.text) };
  });

  rooms.on('sheets:build', { rate: 2 }, ({ room, player, data }) => {
    let ownerId = player.id;
    if (isGM(player) && data.ownerId !== undefined) {
      ownerId = data.ownerId === null || data.ownerId === '' ? null : validate.cleanId(data.ownerId, 'owner');
      if (ownerId !== null && !room.players.has(ownerId)) throw new UserError('Unknown player');
    } else {
      const owned = [...roomSheets(room.code).values()].filter((s) => s.ownerId === player.id).length;
      if (owned >= MAX_SHEETS_PER_PLAYER) throw new UserError(`You can have at most ${MAX_SHEETS_PER_PLAYER} sheets here`);
    }
    const choices = validate.asObject(data.choices);
    if (JSON.stringify(choices).length > 20_000) throw new UserError('Too many choices');
    const key = `${room.code}:${player.id}`;
    const { data: sheetData, hpRolls } = ruled(() => buildCharacter(srd, spellList(), choices, { rolledScores: rolledScores.get(key) ?? null, roll: diceRoll }));
    if (choices.abilityMethod === 'roll') rolledScores.delete(key); // one character per set of rolls
    const sheet = createSheet(room.code, { ownerId, isPrivate: ownerId === null, data: sheetData });
    const d = sheet.data;
    sayAbout(room.code, sheet, player, `${player.name} created ${d.name}, a level ${d.level} ${d.species} ${d.cls}${hpRolls.length ? ` (HP rolls: ${hpRolls.join(', ')})` : ''}.`);
    return { sheet: fullOf(room.code, sheet) };
  });

  rooms.on('sheets:levelup', { rate: 2 }, ({ room, player, data }) => {
    const sheet = requireSheet(room.code, data.id);
    if (!canEdit(sheet, player)) throw new UserError('You can only level up your own sheets', 403);
    const choice = validate.asObject(data.choice);
    const { ops, summary } = ruled(() => levelUpOps(srd, spellList(), sheet.data, choice, { roll: diceRoll }));
    // Level-ups can exceed one update's op budget (features + spells): apply in one atomic draft.
    applyOps(room.code, sheet, ops, { maxOps: 400 });
    sayAbout(room.code, sheet, player, `${sheet.data.name} reaches level ${sheet.data.level}! ${summary.lines.join(' · ')}`);
    return { summary };
  });

  function rest(code, sheet, kind, spend) {
    const res = ruled(() => (kind === 'short' ? shortRestOps(sheet.data, { spend, roll: diceRoll }) : longRestOps(sheet.data)));
    if (res.ops.length) applyOps(code, sheet, res.ops, { maxOps: 400 });
    events.emit('sheet:rest', { roomCode: code, id: sheet.id, kind }); // F-068: features end / recharge their own state
    return { ...res.summary, text: restSummaryText(sheet.data.name, kind, res.summary) };
  }

  rooms.on('sheets:rest', { rate: 3 }, ({ room, player, data }) => {
    const sheet = requireSheet(room.code, data.id);
    if (!canEdit(sheet, player)) throw new UserError('You can only rest your own characters', 403);
    if (data.kind !== 'short' && data.kind !== 'long') throw new UserError('Pick a short or long rest');
    const spend = {};
    if (data.spend !== undefined && data.spend !== null) {
      for (const [die, n] of Object.entries(validate.asObject(data.spend))) spend[die] = validate.clampInt(n, 0, 20, { field: 'hit dice' });
    }
    const summary = rest(room.code, sheet, data.kind, spend);
    sayAbout(room.code, sheet, player, summary.text);
    return { summary };
  });

  rooms.on('sheets:partyRest', { gm: true, rate: 1 }, ({ room, data }) => {
    if (data.kind !== 'short' && data.kind !== 'long') throw new UserError('Pick a short or long rest');
    const lines = [];
    for (const sheet of roomSheets(room.code).values()) {
      if (!sheet.ownerId) continue; // NPC sheets rest when the GM says so, one by one
      lines.push(rest(room.code, sheet, data.kind, {}).text);
    }
    say(room.code, `The party takes a ${data.kind} rest.${lines.length ? `\n${lines.join('\n')}` : ' (No player characters.)'}`);
    return { count: lines.length };
  });

  // ------------------------------------------------------------ services
  const copy = (sheet) => (sheet ? structuredClone({ ...sheet }) : null);
  services.sheets = {
    get: (code, id) => copy(roomSheets(code).get(id)),
    list: (code) => [...roomSheets(code).values()].map(copy),
    summary: (code, id) => {
      const sheet = roomSheets(code).get(id);
      return sheet ? summaryOf(code, sheet) : null;
    },
    derive,
    update(code, id, ops, { client = null } = {}) {
      const sheet = roomSheets(code).get(id);
      if (!sheet) throw new UserError('That character sheet no longer exists', 404);
      return applyOps(code, sheet, ops, { client });
    },
    /** Trusted (F-044 NPC sheets): create from raw data, normalised like an import. Returns a copy. */
    create(code, { data = {}, ownerId = null, private: isPrivate = ownerId === null } = {}) {
      if (ownerId !== null && !rooms.getRoom(code)?.players.has(ownerId)) throw new UserError('Unknown player');
      return copy(createSheet(code, { ownerId, isPrivate: !!isPrivate, data: normalizeSheet(data) }));
    },
    /** Trusted: delete a sheet (no permission check). Returns false when it did not exist. */
    remove(code, id) {
      const sheet = roomSheets(code).get(id);
      if (!sheet) return false;
      removeSheet(code, sheet);
      return true;
    },
    canView: (code, id, player) => {
      const sheet = roomSheets(code).get(id);
      return !!sheet && canView(sheet, player);
    },
    canEdit: (code, id, player) => {
      const sheet = roomSheets(code).get(id);
      return !!sheet && canEdit(sheet, player);
    },
  };
}
