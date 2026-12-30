// Macros & quick-roll bar (F-022): a per-player macro library, GM/player
// shared macros, a 10-slot hotbar per player, and a safe interpreter (see
// public/js/modules/macros-lang.js: no eval, step / action / output budgets).
//
// A macro runs AS the player who runs it: every action goes through the
// owning module's own socket handler via rooms.invoke (chat:send, sheets:roll,
// combat:attack, combat:save, spells:cast), so permissions, validation and
// per-viewer redaction are exactly those of a click. Values a macro can read
// are leak-safe: sheet variables come from a sheet the runner may edit,
// @target.* only from targets the runner can see, @target.ac only when the
// combat card rule says the runner knows it (else null, so a condition on it
// never depends on the hidden value), and `roll` after a blind roll is null.
//
// Storage: table `macros` (id, room_code, owner_id, shared, name, source);
// hotbars in room state ns "macros": { hotbars: { [playerId]: [slot|null x10] } },
// slot = { type: 'macro', id } | { type: 'attack' | 'spell', sheetId, ref, label }.
//
// Socket events (client -> server, never spectators):
//   macros:list   {}                                      -> { macros, hotbar }
//   macros:save   { id?, name, source, shared? }          -> { macro }
//   macros:remove { id }
//   macros:slot   { index 0-9, slot | null }              -> { hotbar }
//   macros:run    { id? | slot? | source?, answers?: { label: value }, sheetId?, tokenId?, visibility? }
//                 -> { ran: true, actions, steps } | { ran: false, error, line?, actions }
//   macros:import { macros: [{ name, source, shared? }] } -> { added, skipped: [{ name, error }] }
// Server -> client: macros:state { macros, hotbar } (per player).
// Chat: /macro <name> runs a macro by name (prompts take their defaults).
//
// services.macros (F-069 triggers reuse the interpreter):
//   run(roomCode, player, source, context) -> Promise<{ ran, actions, steps, error?, line? }>
//     source:  macro text, or { id } / { name } of a macro `player` may run
//     context: { answers?: { label: value }, sheetId?, tokenId?, targetIds?, visibility?,
//                limits?: { steps?, actions? } (only lower), origin? }
//   parse(source) / check(source) (the shared language), list(roomCode, player)

import crypto from 'node:crypto';
import { parseMacro, runProgram, checkMacro, MacroError, LIMITS, ROLL_CMDS, SHEET_VARS } from '../../../public/js/modules/macros-lang.js';

export const order = 180; // after chat, sheets, combat (160), spells (165)

const NS = 'macros';
export const SLOTS = 10;
export const MAX_OWN = 60; // macros per player
export const MAX_SHARED = 100; // shared macros per room
const MAX_ROOM = 1000;
const MAX_NAME = 40;
const MAX_IMPORT = 60;
const ABILITY_WORDS = { str: 'str', dex: 'dex', con: 'con', int: 'int', wis: 'wis', cha: 'cha', strength: 'str', dexterity: 'dex', constitution: 'con', intelligence: 'int', wisdom: 'wis', charisma: 'cha' };
const CHAT_CMDS = new Set([...ROLL_CMDS, 'w', 'whisper', 'msg', 'tell', 'me', 'emote']);
const SAVE_DC_MAX = 40;

export function register({ db, rooms, services, events, validate, UserError, log }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS macros (
      id          TEXT PRIMARY KEY,
      room_code   TEXT NOT NULL REFERENCES rooms(code) ON DELETE CASCADE,
      owner_id    TEXT NOT NULL,
      shared      INTEGER NOT NULL DEFAULT 0,
      name        TEXT NOT NULL,
      source      TEXT NOT NULL,
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_macros_room ON macros(room_code, owner_id);
  `);
  const stmt = {
    byRoom: db.prepare('SELECT * FROM macros WHERE room_code = ? ORDER BY created_at, id'),
    byId: db.prepare('SELECT * FROM macros WHERE room_code = ? AND id = ?'),
    insert: db.prepare('INSERT INTO macros (id, room_code, owner_id, shared, name, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
    update: db.prepare('UPDATE macros SET shared = ?, name = ?, source = ?, updated_at = ? WHERE room_code = ? AND id = ?'),
    remove: db.prepare('DELETE FROM macros WHERE room_code = ? AND id = ?'),
    countOwn: db.prepare('SELECT COUNT(*) AS n FROM macros WHERE room_code = ? AND owner_id = ?'),
    countShared: db.prepare('SELECT COUNT(*) AS n FROM macros WHERE room_code = ? AND shared = 1'),
    countRoom: db.prepare('SELECT COUNT(*) AS n FROM macros WHERE room_code = ?'),
  };
  const newId = () => crypto.randomBytes(9).toString('base64url');
  const isGM = (p) => rooms.isGM(p);
  const isSpectator = (p) => !p || p.role === 'spectator' || !!rooms.isSpectator?.(p);
  const rowOf = (r) => ({ id: r.id, ownerId: r.owner_id, shared: !!r.shared, name: r.name, source: r.source, createdAt: Number(r.created_at), updatedAt: Number(r.updated_at) });
  const all = (code) => stmt.byRoom.all(code).map(rowOf);
  const getMacro = (code, id) => {
    const r = stmt.byId.get(code, id);
    return r ? rowOf(r) : null;
  };
  // Visibility: your own macros, and every shared one. Editing: the owner; shared ones also the GM.
  const canView = (m, p) => !!p && (m.ownerId === p.id || m.shared);
  const canEdit = (m, p) => !!p && (m.ownerId === p.id || (m.shared && isGM(p)));

  // ------------------------------------------------------------- views
  function viewOf(code, m, player) {
    const owner = rooms.getRoom(code)?.players.get(m.ownerId);
    return { id: m.id, name: m.name, source: m.source, shared: m.shared, mine: m.ownerId === player.id, ownerName: owner?.name ?? null, editable: canEdit(m, player) };
  }
  const listFor = (code, player) => all(code).filter((m) => canView(m, player)).map((m) => viewOf(code, m, player));
  const hotbarOf = (code, playerId) => {
    const h = rooms.getState(code, NS, null)?.hotbars?.[playerId];
    return Array.from({ length: SLOTS }, (_, i) => (h && h[i]) || null);
  };
  /** A player's hotbar as they may see it: slots pointing at macros they can no longer see are empty. */
  function hotbarFor(code, player) {
    const visible = new Set(all(code).filter((m) => canView(m, player)).map((m) => m.id));
    return hotbarOf(code, player.id).map((s) => (s && s.type === 'macro' && !visible.has(s.id) ? null : s));
  }
  const stateFor = (code, player) => ({ macros: listFor(code, player), hotbar: hotbarFor(code, player) });
  function sendState(code, player) {
    if (isSpectator(player)) return;
    rooms.emitToPlayer(code, player.id, 'macros:state', stateFor(code, player));
  }
  /** Re-send state to everyone affected by a change to `m` (its owner; everyone when shared now or before). */
  function broadcast(code, m, wasShared = false) {
    const room = rooms.getRoom(code);
    if (!room) return;
    for (const p of room.players.values()) {
      if (isSpectator(p)) continue;
      if (p.id === m.ownerId || m.shared || wasShared) sendState(code, p);
    }
  }

  // ------------------------------------------------------------- validation
  function cleanSource(raw) {
    if (typeof raw !== 'string') throw new UserError('The macro must be text');
    if (raw.length > LIMITS.sourceChars) throw new UserError(`Macros are at most ${LIMITS.sourceChars} characters`);
    const source = validate.cleanString(raw, { max: LIMITS.sourceChars, multiline: true, field: 'macro' });
    const err = checkMacro(source);
    if (err) throw new UserError(err.message);
    return source;
  }
  const cleanMacroName = (raw) => validate.cleanString(raw, { max: MAX_NAME, field: 'macro name' });

  function checkQuota(code, player, { shared, ownerId = player.id }) {
    if (stmt.countRoom.get(code).n >= MAX_ROOM) throw new UserError(`A table can hold at most ${MAX_ROOM} macros`);
    if (stmt.countOwn.get(code, ownerId).n >= MAX_OWN) throw new UserError(`You can keep at most ${MAX_OWN} macros`);
    if (shared && stmt.countShared.get(code).n >= MAX_SHARED) throw new UserError(`A table can share at most ${MAX_SHARED} macros`);
  }

  function createMacro(code, ownerId, { name, source, shared }) {
    const now = Date.now();
    const m = { id: newId(), ownerId, shared: !!shared, name, source, createdAt: now, updatedAt: now };
    stmt.insert.run(m.id, code, ownerId, m.shared ? 1 : 0, name, source, now, now);
    return m;
  }

  // ------------------------------------------------------------- hotbar slots
  function cleanSlot(code, player, raw) {
    if (raw === null || raw === undefined) return null;
    const s = validate.asObject(raw);
    if (s.type === 'macro') {
      const m = getMacro(code, validate.cleanId(s.id, 'macro'));
      if (!m || !canView(m, player)) throw new UserError('That macro no longer exists', 404);
      return { type: 'macro', id: m.id };
    }
    if (s.type === 'attack' || s.type === 'spell') {
      const sheetId = validate.cleanId(s.sheetId, 'sheet');
      const sheet = services.sheets?.get(code, sheetId);
      if (!sheet || !services.sheets.canEdit(code, sheetId, player)) throw new UserError('That character sheet is not yours to roll from', 404);
      const ref = validate.cleanId(s.ref, s.type);
      const row = (s.type === 'attack' ? sheet.data.attacks : sheet.data.spells).find((r) => r.id === ref);
      if (!row) throw new UserError(`That ${s.type} is not on the sheet`, 404);
      const label = validate.cleanString(s.label ?? row.name, { max: MAX_NAME, allowEmpty: true }) || row.name.slice(0, MAX_NAME);
      return { type: s.type, sheetId, ref, label };
    }
    throw new UserError('Unknown hotbar slot');
  }

  // ------------------------------------------------------------- running
  const tokensState = (code) => rooms.getState(code, 'tokens', null) ?? {};
  const canSeeToken = (code, token, player) => !!token && (services.tokens?.canSee?.(code, token, player) ?? true);
  const controls = (player, token) => isGM(player) || (!!token.ownerId && token.ownerId === player.id);
  const mapOf = (code, player) => services.maps?.viewOf?.(code, player) ?? rooms.getState(code, 'maps', null)?.activeId ?? null;

  /** Who and what a run is about: { sheet, x (derived), token, targets }. Everything checked for `player`. */
  function runContext(code, player, ctx) {
    const tokens = tokensState(code);
    let token = null;
    let sheet = null;
    if (ctx.tokenId) {
      const t = tokens[validate.cleanId(ctx.tokenId, 'token')];
      if (!t || !canSeeToken(code, t, player)) throw new UserError('Token not found', 404);
      if (!controls(player, t)) throw new UserError('You do not control that token', 403);
      token = t;
    }
    if (ctx.sheetId) {
      const id = validate.cleanId(ctx.sheetId, 'sheet');
      const s = services.sheets?.get(code, id);
      if (!s || !services.sheets.canEdit(code, id, player)) throw new UserError('That character sheet is not yours to roll from', 404);
      sheet = s;
    }
    if (!sheet && token) {
      const id = services.sheetlink?.sheetOf?.(code, token.id);
      if (id && services.sheets?.canEdit(code, id, player)) sheet = services.sheets.get(code, id);
    }
    if (!sheet && !isGM(player)) sheet = (services.sheets?.list?.(code) ?? []).find((s) => s.ownerId === player.id) ?? null;
    if (sheet && !token) {
      const mapId = mapOf(code, player);
      const ids = services.sheetlink?.tokensOf?.(code, sheet.id) ?? [];
      token = ids.map((id) => tokens[id]).find((t) => t && t.mapId === mapId && canSeeToken(code, t, player) && controls(player, t)) ?? null;
    }
    const wanted = Array.isArray(ctx.targetIds) ? ctx.targetIds.slice(0, 30) : (services.combat?.targetsOf?.(code, player.id)?.ids ?? []);
    const targets = [];
    for (const id of wanted) {
      const t = typeof id === 'string' ? tokens[id] : null;
      if (t && canSeeToken(code, t, player) && !targets.includes(t)) targets.push(t);
    }
    const x = sheet && services.sheets?.derive ? services.sheets.derive(sheet.data) : null;
    return { sheet, x, token, targets };
  }

  const findRow = (list, key) => {
    const k = String(key ?? '').trim().toLowerCase();
    return list.find((r) => r.id === key) ?? list.find((r) => r.name.trim().toLowerCase() === k) ?? null;
  };
  const natOf = (roll) => {
    const t = roll?.terms?.find((x) => x.kind === 'dice' && x.sides === 20);
    const kept = (t?.rolls ?? []).filter((r) => r.kept !== false);
    return kept.length === 1 ? kept[0].value : null;
  };
  const rollInfo = (roll) => (roll && Number.isFinite(roll.total) ? { total: roll.total, nat: natOf(roll), crit: roll.crit === 'success' } : null);

  /** The host the interpreter talks to: values and actions, all as `player`. */
  function makeHost(code, player, rc, { answers, visibility }) {
    const needSheet = (name) => {
      if (!rc.sheet) throw new MacroError(`${name} needs a character sheet: own one, or select a token linked to yours`);
      return rc.sheet.data;
    };
    function flat(key, label) {
      const d = needSheet(label);
      const x = rc.x;
      const [what, k] = SHEET_VARS[key].split(':');
      switch (what) {
        case 'score': return d.abilities[k] ?? null;
        case 'mod': return x.mods[k] ?? null;
        case 'save': return x.saves[k] ?? null;
        case 'skill': return x.skills[k] ?? null;
        case 'prof': return x.pb;
        case 'level': return d.level;
        case 'ac': return d.ac ?? null;
        case 'hp': return d.hp;
        case 'hpMax': return d.hpMax;
        case 'hpTemp': return d.hpTemp ?? 0;
        case 'init': return x.init;
        case 'speed': return d.speed ?? null;
        case 'spellDC': return x.spellDC;
        case 'spellAttack': return x.spellAttack;
        case 'spellMod': return x.spellMod;
        case 'name': return d.name || null;
        case 'passive': return x.passivePerception;
        case 'hitDice': return x.hitDiceLeft;
        default: return null;
      }
    }
    const target = () => rc.targets[0] ?? null;
    const invoke = async (event, data) => {
      try {
        return await rooms.invoke(event, code, player, data);
      } catch (err) {
        if (err instanceof UserError || err?.name === 'UserError' || err?.status) throw new MacroError(err.message);
        throw err;
      }
    };
    const needToken = (what) => {
      if (!rc.token) throw new MacroError(`${what} needs your token on this scene, linked to your sheet (or select it)`);
      return rc.token;
    };
    const needTargets = (what) => {
      if (!rc.targets.length) throw new MacroError(`${what}: target a token first (X)`);
      return rc.targets.map((t) => t.id);
    };
    /** Attack roll / hit of the first target, from the runner's own view of the card. */
    function attackResult(messageId) {
      const msg = services.chat?.getCard?.(code, messageId);
      const view = msg ? services.chat.viewFor(msg, player) : null;
      const row = view?.card?.targets?.[0];
      return { roll: rollInfo(row?.attack), hit: typeof row?.hit === 'boolean' ? row.hit : null };
    }
    const modeWord = (words) => (words.includes('adv') || words.includes('advantage') ? 'adv' : words.includes('dis') || words.includes('disadvantage') ? 'dis' : 'normal');
    const stripMode = (text) => text.replace(/\s+(adv|advantage|dis|disadvantage)$/i, '').trim();

    async function combatAttack(attackKey, mode) {
      const token = needToken('An attack');
      const targetIds = needTargets('Attack');
      const opts = await invoke('combat:options', { tokenId: token.id });
      const attack = findRow(opts.attacks ?? [], attackKey);
      if (!attack) throw new MacroError(`${token.name} has no attack called "${String(attackKey).slice(0, 40)}"`);
      const res = await invoke('combat:attack', { attackerId: token.id, targetIds, attackId: attack.id, mode });
      return attackResult(res.messageId);
    }
    async function sheetRoll(kind, key, mode = 'normal') {
      needSheet('A sheet roll');
      const res = await invoke('sheets:roll', { id: rc.sheet.id, kind, key, mode, visibility });
      return { roll: res.hidden ? null : rollInfo(res.roll) };
    }
    async function cast(key, slot) {
      const d = needSheet('Casting');
      const row = findRow(d.spells, key);
      if (!row) throw new MacroError(`No spell called "${String(key).slice(0, 40)}" on ${d.name || 'the sheet'}`);
      const combat = !!rc.token && rc.targets.length > 0;
      const res = await invoke('spells:cast', {
        sheetId: rc.sheet.id,
        rowId: row.id,
        ...(slot ? { slot } : {}),
        ...(combat ? { combat: true, tokenId: rc.token.id, targetIds: rc.targets.map((t) => t.id) } : {}),
        visibility,
      });
      return res.combat ? attackResult(res.combat) : {};
    }
    const chatSend = async (text) => {
      const res = await invoke('chat:send', { text, visibility });
      const m = res?.message;
      return m?.roll && !m.hidden ? { roll: rollInfo(m.roll) } : m?.kind === 'roll' ? { roll: null } : {};
    };

    return {
      value(path) {
        const [root, a, b, c] = path;
        if (root === 'me') return player.name;
        if (root === 'token') return rc.token?.name ?? null;
        if (root === 'target') {
          const t = target();
          if (!t) return null;
          if (String(a).toLowerCase() === 'name') return t.name;
          // AC only when the runner knows it (combat's card rule); otherwise unknown, never an error.
          if (!services.combat?.knowsAc?.(code, t.id, player)) return null;
          return services.sheetlink?.acOf?.(code, t.id) ?? null;
        }
        if (root !== 'sheet') return flat(root, `@${root}`);
        const label = `@${path.join('.')}`;
        if (a === 'attacks' || a === 'spells') {
          const d = needSheet(label);
          const row = findRow(d[a], b);
          if (!row) throw new MacroError(`${label}: no ${a === 'attacks' ? 'attack' : 'spell'} called "${String(b).slice(0, 40)}"`);
          const f = String(c ?? '').toLowerCase();
          if (a === 'attacks') return f === 'name' ? row.name : f === 'damage' ? (rc.x.attacks[row.id]?.damage ?? '') : (rc.x.attacks[row.id]?.toHit ?? 0);
          return f === 'name' ? row.name : f === 'roll' ? row.roll || '' : row.level;
        }
        if (a === 'abilities') return needSheet(label).abilities[b] ?? null;
        if (a === 'mods' || a === 'saves' || a === 'skills') {
          needSheet(label);
          const key = a === 'skills' ? SHEET_VARS[b].split(':')[1] : b;
          return rc.x[a][key] ?? null;
        }
        return flat(String(a).toLowerCase(), label);
      },
      roll(expr) {
        if (!services.dice) throw new MacroError('Dice are not available');
        try {
          return rollInfo(services.dice.roll(expr));
        } catch (err) {
          throw new MacroError(err.message);
        }
      },
      async command(name, text) {
        if (name === 'say') {
          if (text.startsWith('/')) throw new MacroError('A text line cannot start with / after substitution');
          return chatSend(text);
        }
        if (CHAT_CMDS.has(name)) return chatSend(`/${name} ${text}`);
        if (name === 'attack' || name === 'a') {
          const words = text.toLowerCase().split(/\s+/);
          return combatAttack(stripMode(text), modeWord(words.slice(-1)));
        }
        if (name === 'check' || name === 'st' || name === 'savethrow') {
          const words = text.toLowerCase().split(/\s+/).filter(Boolean);
          const mode = modeWord(words.slice(-1));
          const what = (mode === 'normal' ? words : words.slice(0, -1)).join('_');
          if (name !== 'check') {
            const ab = ABILITY_WORDS[what];
            if (!ab) throw new MacroError(`/${name} needs an ability: str dex con int wis cha`);
            return sheetRoll('save', ab, mode);
          }
          if (ABILITY_WORDS[what]) return sheetRoll('ability', ABILITY_WORDS[what], mode);
          const skill = SHEET_VARS[what]?.startsWith('skill:') ? SHEET_VARS[what].split(':')[1] : null;
          if (!skill) throw new MacroError(`/check needs a skill or ability, e.g. /check stealth`);
          return sheetRoll('skill', skill, mode);
        }
        if (name === 'save') {
          // /save DEX 15 [damage] [type] [half|nohalf]
          const words = text.split(/\s+/).filter(Boolean);
          const ab = ABILITY_WORDS[String(words[0] ?? '').toLowerCase()];
          const dc = Number(words[1]);
          if (!ab || !Number.isInteger(dc) || dc < 1 || dc > SAVE_DC_MAX) throw new MacroError('Usage: /save DEX 15 [2d6 fire] [half|nohalf]');
          let half = true;
          const rest = words.slice(2).filter((w) => {
            if (/^half$/i.test(w)) return false;
            if (/^(nohalf|none)$/i.test(w)) return !(half = false);
            return true;
          });
          const damage = rest[0] && /\d*d\d/i.test(rest[0]) ? rest[0] : '';
          const damageType = damage ? (rest[1] ?? '') : '';
          const res = await invoke('combat:save', {
            ...(rc.token ? { sourceId: rc.token.id } : {}),
            targetIds: needTargets('A saving throw'),
            ability: ab,
            dc,
            ...(damage ? { damage, damageType } : {}),
            half,
          });
          return { messageId: res.messageId };
        }
        if (name === 'cast') {
          const m = /^(.*?)(?:\s+(?:level|at|lvl)\s+([1-9]|pact))?$/i.exec(text);
          return cast(m[1].trim(), m[2] ? m[2].toLowerCase() : null);
        }
        if (name === 'help') throw new MacroError('/help is not available in macros');
        if (services.chatCommands?.has?.(name)) return chatSend(`/${name} ${text}`);
        throw new MacroError(`Unknown command /${name}`);
      },
      async sheet(list, key) {
        if (list === 'spells') return cast(key, null);
        const d = needSheet('@sheet.attacks');
        const row = findRow(d.attacks, key);
        if (!row) throw new MacroError(`No attack called "${String(key).slice(0, 40)}" on ${d.name || 'the sheet'}`);
        if (rc.token && rc.targets.length && services.combat?.settings?.(code)?.enabled) return combatAttack(row.id, 'normal');
        const atk = await sheetRoll('attack', row.id);
        if (rc.x.attacks[row.id]?.damage) await sheetRoll('damage', row.id);
        return atk;
      },
      macro(name) {
        const m = findMacroByName(code, player, name);
        if (!m) throw new MacroError(`No macro called "${String(name).slice(0, 40)}"`);
        return m.source;
      },
      answer(idx, prompt) {
        const v = answers?.[prompt.label] ?? answers?.[prompt.label.toLowerCase()];
        if (v === undefined || v === null) return prompt.default;
        const s = String(v).replace(/[\r\n]+/g, ' ').slice(0, LIMITS.answerChars);
        // A choice prompt only accepts one of its choices.
        if (prompt.options && !prompt.options.some((o) => o === s)) return prompt.default;
        return s;
      },
    };
  }

  function findMacroByName(code, player, name) {
    const n = String(name ?? '').trim().toLowerCase();
    if (!n) return null;
    const list = all(code).filter((m) => canView(m, player) && m.name.toLowerCase() === n);
    return list.find((m) => m.ownerId === player.id) ?? list[0] ?? null;
  }

  /** Run macro source (or a saved macro) as `player`. Never throws for macro errors: returns { ran: false, error }. */
  async function run(code, player, source, context = {}) {
    if (!player || isSpectator(player)) throw new UserError('Spectators cannot run macros', 403);
    let text = source;
    if (source && typeof source === 'object') {
      const m = source.id ? getMacro(code, validate.cleanId(source.id, 'macro')) : findMacroByName(code, player, source.name);
      if (!m || !canView(m, player)) throw new UserError('That macro no longer exists', 404);
      text = m.source;
    }
    if (typeof text !== 'string') throw new UserError('Nothing to run');
    let program;
    try {
      program = parseMacro(text);
    } catch (err) {
      if (err instanceof MacroError) return { ran: false, error: err.message, line: err.line, actions: [] };
      throw err;
    }
    const rc = runContext(code, player, context);
    const vis = typeof context.visibility === 'string' && services.chat?.ROLL_VISIBILITIES?.has(context.visibility) ? context.visibility : 'public';
    const answers = context.answers && typeof context.answers === 'object' && !Array.isArray(context.answers) ? context.answers : {};
    const limits = {};
    for (const k of ['steps', 'actions']) {
      const n = Number(context.limits?.[k]);
      if (Number.isInteger(n) && n > 0 && n < LIMITS[k]) limits[k] = n; // callers may only lower the budgets
    }
    const host = makeHost(code, player, rc, { answers, visibility: vis });
    const runtime = { steps: 0, actions: [], output: 0, inline: 0, vars: new Map(), last: { roll: null, nat: null, crit: null, hit: null }, limits: { ...LIMITS, ...limits } };
    try {
      const res = await runProgram(program, host, { runtime });
      events.emit('macro:ran', { roomCode: code, playerId: player.id, origin: context.origin ?? 'macro', actions: res.actions.length });
      return { ran: true, actions: res.actions, steps: res.steps };
    } catch (err) {
      if (err instanceof MacroError) return { ran: false, error: err.message, line: err.line, actions: runtime.actions, steps: runtime.steps };
      log.error('[macros] run failed:', err);
      return { ran: false, error: 'The macro failed', actions: runtime.actions, steps: runtime.steps };
    }
  }

  services.macros = {
    run,
    parse: parseMacro,
    check: checkMacro,
    list: (code, player) => listFor(code, player),
  };

  // /macro <name> from chat (prompts take their defaults).
  (services.chatCommands ??= new Map()).set('macro', {
    usage: '/macro <name>          run one of your (or a shared) macros',
    async run({ room, player, args }) {
      const name = String(args ?? '').trim();
      if (!name) throw new UserError('Usage: /macro <name>');
      const res = await run(room.code, player, { name });
      if (!res.ran) throw new UserError(`Macro: ${res.error}`);
      return { macro: res };
    },
  });

  // ------------------------------------------------------------- sockets
  rooms.onSync(({ socket, room, player }) => {
    if (isSpectator(player)) return;
    socket.emit('macros:state', stateFor(room.code, player));
  });

  rooms.on('macros:list', { rate: 5 }, ({ room, player }) => stateFor(room.code, player));

  rooms.on('macros:save', { rate: 4 }, ({ room, player, data }) => {
    const code = room.code;
    const name = cleanMacroName(data.name);
    const source = cleanSource(data.source);
    if (data.id) {
      const m = getMacro(code, validate.cleanId(data.id, 'macro'));
      if (!m || !canView(m, player)) throw new UserError('That macro no longer exists', 404);
      if (!canEdit(m, player)) throw new UserError('Only its owner (or the GM, for a shared macro) can change this macro', 403);
      // Only the owner decides whether it is shared (the GM may un-share a player's macro).
      let shared = m.shared;
      if (data.shared !== undefined) {
        const want = validate.bool(data.shared);
        if (m.ownerId === player.id || (isGM(player) && !want)) shared = want;
      }
      if (shared && !m.shared && stmt.countShared.get(code).n >= MAX_SHARED) throw new UserError(`A table can share at most ${MAX_SHARED} macros`);
      stmt.update.run(shared ? 1 : 0, name, source, Date.now(), code, m.id);
      const next = getMacro(code, m.id);
      broadcast(code, next, m.shared);
      return { macro: viewOf(code, next, player) };
    }
    const shared = validate.bool(data.shared ?? false);
    checkQuota(code, player, { shared });
    const m = createMacro(code, player.id, { name, source, shared });
    broadcast(code, m);
    return { macro: viewOf(code, m, player) };
  });

  rooms.on('macros:remove', { rate: 4 }, ({ room, player, data }) => {
    const m = getMacro(room.code, validate.cleanId(data.id, 'macro'));
    if (!m || !canView(m, player)) throw new UserError('That macro no longer exists', 404);
    if (!canEdit(m, player)) throw new UserError('Only its owner (or the GM, for a shared macro) can delete this macro', 403);
    stmt.remove.run(room.code, m.id);
    // Hotbar slots pointing at it are dropped for everyone.
    rooms.mutate(room.code, NS, {}, (s) => {
      for (const bar of Object.values(s.hotbars ?? {})) for (let i = 0; i < bar.length; i++) if (bar[i]?.type === 'macro' && bar[i].id === m.id) bar[i] = null;
    });
    broadcast(room.code, m);
    return {};
  });

  rooms.on('macros:slot', { rate: 10 }, ({ room, player, data }) => {
    const index = slotIndex(data.index);
    const slot = cleanSlot(room.code, player, data.slot);
    rooms.mutate(room.code, NS, {}, (s) => {
      s.hotbars ??= {};
      const bar = hotbarOf(room.code, player.id);
      bar[index] = slot;
      s.hotbars[player.id] = bar;
    });
    return { hotbar: hotbarFor(room.code, player) };
  });

  rooms.on('macros:run', { rate: 1 }, async ({ room, player, data }) => {
    const code = room.code;
    let source;
    const ctx = {
      answers: data.answers && typeof data.answers === 'object' && !Array.isArray(data.answers) ? cleanAnswers(data.answers) : {},
      sheetId: data.sheetId ?? undefined,
      tokenId: data.tokenId ?? undefined,
      visibility: data.visibility,
      origin: 'player',
    };
    if (data.slot !== undefined && data.slot !== null) {
      const slot = hotbarFor(code, player)[slotIndex(data.slot)];
      if (!slot) throw new UserError('That hotbar slot is empty');
      if (slot.type === 'macro') source = { id: slot.id };
      else {
        // Sheet attacks / spells on the bar run as a one-line macro on their own sheet.
        source = `@sheet.${slot.type === 'attack' ? 'attacks' : 'spells'}["${slot.ref}"]`;
        ctx.sheetId = slot.sheetId;
        if (ctx.tokenId) {
          const t = tokensState(code)[ctx.tokenId];
          if (!t || services.sheetlink?.sheetOf?.(code, t.id) !== slot.sheetId) ctx.tokenId = undefined;
        }
      }
    } else if (data.id) source = { id: validate.cleanId(data.id, 'macro') };
    else if (typeof data.source === 'string') {
      if (data.source.length > LIMITS.sourceChars) throw new UserError(`Macros are at most ${LIMITS.sourceChars} characters`);
      source = data.source;
    } else throw new UserError('Nothing to run');
    return run(code, player, source, ctx);
  });

  function slotIndex(v) {
    if (!Number.isInteger(v) || v < 0 || v >= SLOTS) throw new UserError(`Hotbar slots are 0–${SLOTS - 1}`);
    return v;
  }

  function cleanAnswers(raw) {
    const out = {};
    for (const [k, v] of Object.entries(raw).slice(0, LIMITS.prompts * 2)) {
      if (typeof k !== 'string' || k.length > LIMITS.promptLabel) continue;
      if (typeof v !== 'string' && typeof v !== 'number') continue;
      out[k] = String(v).replace(/[\r\n]+/g, ' ').slice(0, LIMITS.answerChars);
    }
    return out;
  }

  rooms.on('macros:import', { rate: 1 }, ({ room, player, data }) => {
    if (!Array.isArray(data.macros)) throw new UserError('Nothing to import');
    if (data.macros.length > MAX_IMPORT) throw new UserError(`Import at most ${MAX_IMPORT} macros at once`);
    let added = 0;
    const skipped = [];
    for (const raw of data.macros) {
      const label = typeof raw?.name === 'string' ? raw.name.slice(0, MAX_NAME) : '(unnamed)';
      try {
        const m = validate.asObject(raw);
        const name = cleanMacroName(m.name);
        const source = cleanSource(m.source);
        const shared = validate.bool(m.shared ?? false);
        checkQuota(room.code, player, { shared });
        createMacro(room.code, player.id, { name, source, shared });
        added++;
      } catch (err) {
        if (!(err instanceof UserError)) throw err;
        skipped.push({ name: label, error: err.message });
      }
    }
    if (added) {
      const room2 = rooms.getRoom(room.code);
      for (const p of room2?.players.values() ?? []) if (!isSpectator(p)) sendState(room.code, p);
    }
    return { added, skipped };
  });

  // ------------------------------------------------------------- backup
  services.backup?.register?.(NS, {
    version: 1,
    order: 92, // after sheets (40): hotbar slots point at sheets
    export({ code, rooms: r }) {
      const macros = all(code).map((m) => ({ id: m.id, ownerId: m.ownerId, shared: m.shared, name: m.name, source: m.source, createdAt: m.createdAt }));
      const hotbars = r.getState(code, NS, null)?.hotbars ?? {};
      if (!macros.length && !Object.keys(hotbars).length) return null;
      return { macros, hotbars };
    },
    import({ code, rooms: r, warn }, data, ids) {
      const list = Array.isArray(data?.macros) ? data.macros.slice(0, MAX_ROOM) : [];
      const perOwner = new Map();
      let shared = 0;
      for (const raw of list) {
        try {
          const ownerId = ids.player(raw?.ownerId);
          if (!ownerId) throw new UserError('its owner was not restored');
          const name = cleanMacroName(raw.name);
          const source = cleanSource(raw.source);
          const isShared = validate.bool(raw.shared ?? false) && shared < MAX_SHARED;
          const n = perOwner.get(ownerId) ?? 0;
          if (n >= MAX_OWN) throw new UserError('too many macros for one player');
          perOwner.set(ownerId, n + 1);
          if (isShared) shared++;
          const m = createMacro(code, ownerId, { name, source, shared: isShared });
          if (typeof raw.id === 'string') ids.set('macro', raw.id, m.id);
        } catch (err) {
          warn(`skipped a macro (${err.message})`);
        }
      }
      const hotbars = {};
      const src = data?.hotbars && typeof data.hotbars === 'object' ? data.hotbars : {};
      for (const [oldPid, bar] of Object.entries(src).slice(0, 500)) {
        const pid = ids.player(oldPid);
        if (!pid || !Array.isArray(bar)) continue;
        hotbars[pid] = Array.from({ length: SLOTS }, (_, i) => {
          const s = bar[i];
          if (!s || typeof s !== 'object') return null;
          if (s.type === 'macro') {
            const id = ids.get('macro', s.id);
            return id ? { type: 'macro', id } : null;
          }
          if (s.type === 'attack' || s.type === 'spell') {
            const sheetId = ids.get('sheet', s.sheetId);
            if (!sheetId || typeof s.ref !== 'string' || !/^[\w-]{1,64}$/.test(s.ref)) return null;
            const label = typeof s.label === 'string' ? s.label.replace(/[\u0000-\u001f]/g, '').slice(0, MAX_NAME) : '';
            return { type: s.type, sheetId, ref: s.ref, label };
          }
          return null;
        });
      }
      if (Object.keys(hotbars).length) r.setState(code, NS, { hotbars });
    },
  });
}
