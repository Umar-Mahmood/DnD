// "My turn" helper (F-070): the action economy of the creature whose turn it
// is (initiative), movement counted from its token drags, the SRD actions in
// combat with their effects, reactions with opportunity-attack prompts, and
// start-of-turn reminders. Pure rules: public/js/modules/turnhelper-logic.js;
// condition rules come from services.combat.conditions (F-067), never copied.
//
// State (rooms ns "turnhelper"):
//   { settings: { oaPrompts },
//     key      `${turnId}|${round}` of the turn below (a change starts a new turn)
//     turn     { entryId, tokenId, round, startedAt, eco, move, difficult, oaFired: [tokenId] } | null
//     reactions { [tokenId]: { at, round } }   used reactions (regained at the start of the creature's turn)
//     dodging   { [tokenId]: { round, at } }   Dodge, until the start of the creature's next turn }
//
// Movement: every `token:moved` of the turn's token extends the live leg; when
// the token rested for SETTLE_MS before a move, the previous leg is committed
// at the resting point (a drag = one leg, measured start to drop with the
// scene's measure rules). Difficult terrain and crawling multiply a leg's cost.
//
// Who gets what (turnhelper:state, per player, only when it changed):
//   turn       only to players who control the acting token (its owner; GMs for any)
//   reactions  used / dodging flags of the combatants the viewer controls
// Opportunity-attack prompts (GM setting `oaPrompts`, default off) go to the
// reactor's controller only when that player may see the mover
// (services.tokens.canSee) and the reactor can see it (vision / blinded /
// invisible); a prompt never names a creature the recipient cannot see.
//
// Socket events (client -> server):
//   turnhelper:get       {}                                     -> { state }
//   turnhelper:settings  { oaPrompts }                          GM
//   turnhelper:use       { tokenId, slot: action|bonus|reaction, used }
//   turnhelper:act       { tokenId, action: dash|disengage|dodge|help|hide|ready|search|object, bonus?, note? }
//   turnhelper:feature   { tokenId, id }                        class actions from sheet resources (FEATURE_ACTIONS)
//   turnhelper:terrain   { tokenId, difficult }                 difficult terrain for the next legs
//   turnhelper:standup   { tokenId }                            prone -> standing for half the speed
//   turnhelper:resetMove { tokenId }                            GM: movement back to 0 from here
//   turnhelper:oa        { id, attackId? | decline: true }      answer an opportunity-attack prompt
// Server -> client: turnhelper:state, turnhelper:oa { id, reactorId, reactorName, targetId, targetName, reachFt, expiresAt },
//   turnhelper:oaGone { id }.
//
// Other modules: services.turnhelper { state(code), dodging(code, tokenId), reactionAvailable(code, tokenId) };
// the Dodge effect is a services.combatEffectSources entry (combat attack cards, saves, sheet rolls).

import crypto from 'node:crypto';
import {
  CUNNING_ACTIONS,
  FEATURE_ACTIONS,
  SRD_ACTIONS,
  SRD_ACTION_IDS,
  attacksPerAction,
  castingSlot,
  commitLeg,
  featureAction,
  hasCunningAction,
  leavesReach,
  legMultiplier,
  movementBudget,
  movementUsed,
  newEconomy,
  newMove,
  reachOf,
  remindersFor,
  spendAttack,
  standUpCost,
} from '../../../public/js/modules/turnhelper-logic.js';
import { condSet } from '../../../public/js/modules/conditions-rules.js';
import { classesOf } from '../../../public/js/modules/sheets-rules.js';

export const order = 165; // after combat (160): services.combat, services.combatEffectSources

const NS = 'turnhelper';
const SETTLE_MS = Math.max(20, Number(process.env.TURNHELPER_SETTLE_MS) || 600);
const PROMPT_MS = Math.max(500, Number(process.env.TURNHELPER_PROMPT_MS) || 20000);
const MOVE_BROADCAST_MS = 60;
export const DEFAULT_SETTINGS = Object.freeze({ oaPrompts: false });
const ACTION_LABEL = Object.fromEntries(SRD_ACTIONS.map((a) => [a.id, a.label]));

export function register({ rooms, services, events, validate, UserError }) {
  const isGM = (p) => rooms.isGM(p);
  const tokensState = (code) => rooms.getState(code, 'tokens', null) ?? {};
  const tokenOf = (code, id) => (id ? (tokensState(code)[id] ?? null) : null);
  const roomOf = (code) => rooms.getRoom(code);
  const isNpc = (code, token) => !token?.ownerId || isGM(roomOf(code)?.players.get(token.ownerId));
  const controls = (code, player, token) => !!token && (isGM(player) || (!!token.ownerId && token.ownerId === player.id));
  const canSee = (code, token, player) => services.tokens?.canSee?.(code, token, player) ?? true;

  const state = (code) => {
    const s = rooms.getState(code, NS, null) ?? {};
    return {
      settings: { ...DEFAULT_SETTINGS, ...s.settings },
      key: s.key ?? null,
      turn: s.turn ?? null,
      reactions: s.reactions ?? {},
      dodging: s.dodging ?? {},
    };
  };
  const mutate = (code, fn) => {
    let out;
    rooms.mutate(code, NS, {}, (s) => {
      s.settings ??= {};
      s.reactions ??= {};
      s.dodging ??= {};
      s.turn ??= null;
      out = fn(s);
    });
    return out;
  };
  const initiative = (code) => services.initiative?.state?.(code) ?? { active: false, entries: [], turnId: null, round: 0 };
  const inCombat = (code, tokenId) => initiative(code).active && initiative(code).entries.some((e) => e.tokenId === tokenId);

  // ------------------------------------------------------------ creature facts
  function sheetOf(code, tokenId) {
    const id = services.sheetlink?.sheetOf?.(code, tokenId);
    const sheet = id ? services.sheets?.get?.(code, id) : null;
    return sheet?.data ? sheet : null;
  }
  const condsOf = (code, tokenId) => condSet(services.tokenstatus?.get?.(code, tokenId)?.conditions);
  const baseSpeed = (code, tokenId) => {
    const v = sheetOf(code, tokenId)?.data?.speed;
    return Number.isFinite(v) ? v : 30;
  };
  const speedOf = (code, tokenId) => services.combat?.conditions?.speed?.(code, tokenId, baseSpeed(code, tokenId)) ?? { speed: baseSpeed(code, tokenId), reasons: [] };
  const actOf = (code, tokenId) => services.combat?.conditions?.canAct?.(code, tokenId) ?? { actions: true, reactions: true, reasons: [] };
  function measureOpts(code, mapId) {
    const grid = services.maps?.gridOf?.(code, mapId) ?? { size: 70, offsetX: 0, offsetY: 0 };
    const ms = services.measure?.settings?.(code, mapId) ?? {};
    return { grid, feetPerSquare: ms.feetPerSquare ?? 5, diagonal: ms.diagonal ?? '5' };
  }
  /** Can creature `viewer` see creature `target`? Vision first (null = no vision data), then blinded / invisible. */
  function creatureSees(code, viewer, target) {
    if (!viewer || !target) return true;
    if (condsOf(code, viewer.id).has('blinded')) return false;
    let v = null;
    try {
      v = services.lighting?.tokenSees?.(code, viewer, target) ?? null;
    } catch {
      v = null;
    }
    if (v === false) return false;
    if (condsOf(code, target.id).has('invisible') && v !== true) return false;
    return true;
  }
  /** Dodge ends early when the creature is incapacitated or its speed drops to 0. */
  const dodgeHolds = (code, tokenId) => actOf(code, tokenId).actions && speedOf(code, tokenId).speed > 0;

  // ------------------------------------------------------------ turns
  /** Follow the initiative tracker: a new active entry (or round) starts a new turn. */
  function syncTurn(code) {
    const ini = initiative(code);
    const st = state(code);
    if (!ini.active || !ini.turnId) {
      if (st.turn || st.key || Object.keys(st.reactions).length || Object.keys(st.dodging).length) {
        mutate(code, (s) => {
          s.turn = null;
          s.key = null;
          s.reactions = {};
          s.dodging = {};
        });
        clearPrompts(code);
      }
      scheduleBroadcast(code);
      return;
    }
    const entry = ini.entries.find((e) => e.id === ini.turnId);
    const key = `${ini.turnId}|${ini.round}`;
    if (entry && key !== st.key) startTurn(code, entry, ini.round, key);
    scheduleBroadcast(code);
  }

  function startTurn(code, entry, round, key) {
    const token = tokenOf(code, entry.tokenId);
    mutate(code, (s) => {
      s.key = key;
      s.turn = {
        entryId: entry.id,
        tokenId: entry.tokenId,
        round,
        startedAt: Date.now(),
        eco: newEconomy(),
        move: newMove(token, legMultiplier({ prone: condsOf(code, entry.tokenId).has('prone') })),
        difficult: false,
        oaFired: [],
      };
      // SRD: a creature regains its reaction at the start of its turn; Dodge and a readied action end then.
      delete s.reactions[entry.tokenId];
      delete s.dodging[entry.tokenId];
    });
    clearPrompts(code);
  }

  /** The turn, if `tokenId` is acting and `player` controls it; else a 409. */
  function requireTurn(code, player, tokenId) {
    const id = validate.cleanId(tokenId, 'token');
    const token = tokenOf(code, id);
    if (!token || !canSee(code, token, player)) throw new UserError('Token not found', 404);
    if (!controls(code, player, token)) throw new UserError('You do not control that token', 403);
    const st = state(code);
    if (!st.turn || st.turn.tokenId !== id || !initiative(code).active) throw new UserError(`It is not ${token.name}’s turn`, 409);
    return { token, st };
  }
  function requireCombatant(code, player, tokenId) {
    const id = validate.cleanId(tokenId, 'token');
    const token = tokenOf(code, id);
    if (!token || !canSee(code, token, player)) throw new UserError('Token not found', 404);
    if (!controls(code, player, token)) throw new UserError('You do not control that token', 403);
    if (!inCombat(code, id)) throw new UserError(`${token.name} is not in the initiative order`, 409);
    return token;
  }
  function requireAct(code, token, what = 'actions') {
    const a = actOf(code, token.id);
    if (!a[what]) throw new UserError(`${token.name} can’t act: ${a.reasons.join(', ')}`, 409);
  }
  function useReaction(code, token) {
    requireAct(code, token, 'reactions');
    if (state(code).reactions[token.id]) throw new UserError(`${token.name} has already used its reaction this round`, 409);
    const round = initiative(code).round;
    mutate(code, (s) => {
      s.reactions[token.id] = { at: Date.now(), round };
    });
  }

  // ------------------------------------------------------------ views
  function featuresOf(sheet) {
    if (!sheet) return [];
    const out = [];
    for (const f of FEATURE_ACTIONS) {
      const r = sheet.data.resources?.find((x) => x.key === f.key);
      if (!r) continue;
      out.push({ id: f.id, label: f.label, slot: f.slot, cost: f.cost, left: Math.max(0, r.max - r.used), max: r.max });
    }
    return out;
  }

  function turnView(code, st, token) {
    const t = st.turn;
    const sheet = sheetOf(code, token.id);
    const conds = condsOf(code, token.id);
    const status = services.tokenstatus?.get?.(code, token.id) ?? null;
    const speed = speedOf(code, token.id);
    const act = actOf(code, token.id);
    const { budget } = movementBudget(speed.speed, t.eco.dash);
    const opts = measureOpts(code, token.mapId);
    const onScene = token.mapId === t.move.mapId;
    const used = Math.round((movementUsed(t.move, onScene ? token : null, opts).ft + (t.eco.standUpFt ?? 0)) * 10) / 10;
    const classes = sheet ? classesOf(sheet.data) : [];
    const conc = services.combat?.concentration?.(code)?.[token.id]?.spell ?? (sheet?.data?.concentration || null);
    const reminders = remindersFor({
      conds,
      exhaustion: status?.exhaustion ?? 0,
      act,
      speed,
      concentration: conc,
      hp: status && status.max > 0 ? { hp: status.hp, max: status.max } : null,
      isPC: !isNpc(code, token),
      standUp: standUpCost(speed.speed),
    });
    if (t.eco.bonusSpell) reminders.push({ kind: 'info', text: 'You cast a spell as a bonus action: any other spell this turn must be a cantrip with a casting time of 1 action.' });
    if (t.eco.ready) reminders.push({ kind: 'info', text: `Readied: ${t.eco.ready}. Use your reaction when it triggers.` });
    return {
      entryId: t.entryId,
      tokenId: token.id,
      name: token.name,
      round: t.round,
      startedAt: t.startedAt,
      npc: isNpc(code, token),
      baseSpeed: baseSpeed(code, token.id),
      speed: speed.speed,
      speedReasons: speed.reasons,
      budget,
      used,
      left: Math.max(0, Math.round((budget - used) * 10) / 10),
      over: used > budget + 1e-6,
      difficult: !!t.difficult,
      prone: conds.has('prone'),
      standUpCost: standUpCost(speed.speed),
      eco: { ...t.eco, taken: [...t.eco.taken], over: [...t.eco.over] },
      attacksPerAction: attacksPerAction(sheet?.data, classes),
      cunning: hasCunningAction(sheet?.data, classes),
      features: featuresOf(sheet),
      canAct: act,
      reminders,
      dodging: !!st.dodging[token.id],
      reaction: !st.reactions[token.id],
      sheetId: sheet ? sheet.id : null,
    };
  }

  function view(code, player) {
    const st = state(code);
    const out = { settings: st.settings, turn: null, reactions: {} };
    const token = st.turn ? tokenOf(code, st.turn.tokenId) : null;
    if (token && controls(code, player, token) && canSee(code, token, player)) out.turn = turnView(code, st, token);
    const ini = initiative(code);
    if (ini.active) {
      for (const e of ini.entries) {
        const tok = tokenOf(code, e.tokenId);
        if (!tok || !controls(code, player, tok) || !canSee(code, tok, player)) continue;
        if (isGM(player) && !isNpc(code, tok)) continue; // GMs track their creatures; players their own
        out.reactions[tok.id] = { name: tok.name, used: !!st.reactions[tok.id], dodging: !!st.dodging[tok.id], canReact: actOf(code, tok.id).reactions };
      }
    }
    return out;
  }

  const lastSent = new Map(); // code -> Map(playerId -> json)
  function broadcast(code) {
    const room = roomOf(code);
    if (!room) return;
    let sent = lastSent.get(code);
    if (!sent) lastSent.set(code, (sent = new Map()));
    for (const p of room.players.values()) {
      if (rooms.isSpectator?.(p)) continue;
      const json = JSON.stringify(view(code, p));
      if (sent.get(p.id) === json) continue;
      sent.set(p.id, json);
      rooms.emitToPlayer(code, p.id, 'turnhelper:state', JSON.parse(json));
    }
  }
  const timers = new Map(); // code -> timeout
  function scheduleBroadcast(code, delay = 0) {
    if (timers.has(code)) return;
    timers.set(
      code,
      setTimeout(() => {
        timers.delete(code);
        try {
          broadcast(code);
        } catch {
          /* room gone */
        }
      }, delay)
    );
  }

  // ------------------------------------------------------------ opportunity attacks
  const prompts = new Map(); // code -> Map(id -> { reactorId, targetId, to: 'gm' | playerId, expires })
  const roomPrompts = (code) => {
    let m = prompts.get(code);
    if (!m) prompts.set(code, (m = new Map()));
    return m;
  };
  function sendGone(code, id, p) {
    if (p.to === 'gm') rooms.emitToGM(code, 'turnhelper:oaGone', { id });
    else rooms.emitToPlayer(code, p.to, 'turnhelper:oaGone', { id });
  }
  function clearPrompts(code) {
    const m = prompts.get(code);
    if (!m) return;
    for (const [id, p] of m) sendGone(code, id, p);
    m.clear();
  }

  function reactorReach(code, token) {
    const attacks = sheetOf(code, token.id)?.data?.attacks ?? [];
    return reachOf(attacks);
  }

  function checkOpportunity(code, mover) {
    const st = state(code);
    if (!st.settings.oaPrompts || !st.turn || st.turn.tokenId !== mover.id || st.turn.eco.disengaged) return;
    const start = st.turn.move.points.at(-1);
    if (!start || st.turn.move.mapId !== mover.mapId) return;
    const from = { ...mover, x: start.x, y: start.y };
    const opts = measureOpts(code, mover.mapId);
    const room = roomOf(code);
    const moverNpc = isNpc(code, mover);
    const fired = [];
    for (const e of initiative(code).entries) {
      const y = tokenOf(code, e.tokenId);
      if (!y || y.id === mover.id || y.mapId !== mover.mapId) continue;
      if (isNpc(code, y) === moverNpc || st.reactions[y.id] || st.turn.oaFired.includes(y.id)) continue;
      if (!actOf(code, y.id).reactions || !creatureSees(code, y, mover)) continue;
      const reach = reactorReach(code, y);
      if (!leavesReach(y, from, mover, reach, opts)) continue;
      let to;
      if (isNpc(code, y)) to = 'gm';
      else {
        const owner = room?.players.get(y.ownerId);
        if (!owner || !canSee(code, mover, owner) || !canSee(code, y, owner)) continue; // leak-safe
        to = owner.id;
      }
      const id = `oa_${crypto.randomBytes(6).toString('base64url')}`;
      const expires = Date.now() + PROMPT_MS;
      roomPrompts(code).set(id, { reactorId: y.id, targetId: mover.id, to, expires });
      const payload = { id, reactorId: y.id, reactorName: y.name, targetId: mover.id, targetName: mover.name, reachFt: reach, expiresAt: expires };
      if (to === 'gm') rooms.emitToGM(code, 'turnhelper:oa', payload);
      else rooms.emitToPlayer(code, to, 'turnhelper:oa', payload);
      fired.push(y.id);
    }
    if (fired.length) mutate(code, (s) => s.turn && s.turn.oaFired.push(...fired));
  }

  // ------------------------------------------------------------ movement
  function onMove(code, token, from) {
    const st = state(code);
    if (!st.turn || st.turn.tokenId !== token.id) return;
    const prone = condsOf(code, token.id).has('prone');
    mutate(code, (s) => {
      const t = s.turn;
      if (!t) return;
      if (t.move.mapId !== token.mapId) {
        t.move = newMove(token, legMultiplier({ difficult: t.difficult, prone })); // changed scene: start counting here
        return;
      }
      const now = Date.now();
      if (from && now - (t.move.lastAt ?? 0) > SETTLE_MS) commitLeg(t.move, from, legMultiplier({ difficult: t.difficult, prone }), measureOpts(code, token.mapId));
      t.move.lastAt = now;
    });
    checkOpportunity(code, token);
    scheduleBroadcast(code, MOVE_BROADCAST_MS);
  }

  // ------------------------------------------------------------ effects
  function applyEffect(s, tokenId, effect, note, round) {
    const eco = s.turn.eco;
    if (effect === 'dash') eco.dash += 1;
    else if (effect === 'disengage') eco.disengaged = true;
    else if (effect === 'dodge') s.dodging[tokenId] = { round, at: Date.now() };
    else if (effect === 'ready') eco.ready = note || 'an action';
  }
  /** Spend the action (or bonus action) of the turn in `s`. Throws a 409 when there is none left. */
  function spendSlot(s, slot, name) {
    const eco = s.turn.eco;
    if (slot === 'action') {
      if (eco.actionsUsed >= eco.actions) throw new UserError(`${name} has no action left this turn`, 409);
      eco.actionsUsed += 1;
      eco.attacksLeft = 0; // another action ends the Attack action's remaining attacks
    } else if (slot === 'bonus') {
      if (eco.bonus) throw new UserError(`${name} has already used its bonus action this turn`, 409);
      eco.bonus = true;
    }
  }

  // ------------------------------------------------------------ handlers
  rooms.on('turnhelper:get', { rate: 5 }, ({ room, player }) => ({ state: view(room.code, player) }));

  rooms.on('turnhelper:settings', { gm: true, rate: 5 }, ({ room, data }) => {
    const patch = {};
    if (data.oaPrompts !== undefined) patch.oaPrompts = validate.bool(data.oaPrompts);
    mutate(room.code, (s) => Object.assign(s.settings, patch));
    if (patch.oaPrompts === false) clearPrompts(room.code);
    scheduleBroadcast(room.code);
    return { settings: state(room.code).settings };
  });

  rooms.on('turnhelper:use', { rate: 10 }, ({ room, player, data }) => {
    const code = room.code;
    const slot = data.slot;
    const used = data.used === undefined ? true : validate.bool(data.used);
    if (slot === 'reaction') {
      const token = requireCombatant(code, player, data.tokenId);
      if (used) useReaction(code, token);
      else {
        if (!isGM(player)) throw new UserError('Only the GM can give a reaction back', 403);
        mutate(code, (s) => delete s.reactions[token.id]);
      }
    } else if (slot === 'action' || slot === 'bonus') {
      const { token } = requireTurn(code, player, data.tokenId);
      if (used) requireAct(code, token);
      mutate(code, (s) => {
        const eco = s.turn.eco;
        if (used) {
          spendSlot(s, slot, token.name);
          eco.taken.push(slot === 'action' ? 'Action' : 'Bonus action');
        } else if (slot === 'action') {
          eco.actionsUsed = Math.max(0, eco.actionsUsed - 1);
          eco.attacksLeft = 0;
        } else eco.bonus = false;
      });
    } else throw new UserError('Unknown action slot');
    scheduleBroadcast(code);
    return { state: view(code, player) };
  });

  rooms.on('turnhelper:act', { rate: 6 }, async ({ room, player, data }) => {
    const code = room.code;
    const action = data.action;
    if (!SRD_ACTION_IDS.includes(action)) throw new UserError('Unknown action');
    const { token } = requireTurn(code, player, data.tokenId);
    requireAct(code, token);
    const bonus = validate.bool(data.bonus ?? false);
    const sheet = sheetOf(code, token.id);
    if (bonus && !(CUNNING_ACTIONS.includes(action) && hasCunningAction(sheet?.data, sheet ? classesOf(sheet.data) : []))) {
      throw new UserError('Only Dash, Disengage or Hide, with Cunning Action, can be a bonus action', 409);
    }
    const note = validate.cleanString(data.note ?? '', { max: 120, allowEmpty: true, field: 'note' });
    const round = initiative(code).round;
    mutate(code, (s) => {
      spendSlot(s, bonus ? 'bonus' : 'action', token.name);
      applyEffect(s, token.id, action, note, round);
      s.turn.eco.taken.push(`${ACTION_LABEL[action]}${bonus ? ' (bonus)' : ''}`);
    });
    // Hide and Search roll from the linked sheet (GM rolls for NPCs stay with the GM).
    let roll = null;
    if ((action === 'hide' || action === 'search') && sheet && rooms.hasHandler('sheets:roll')) {
      try {
        const res = await rooms.invoke('sheets:roll', room, player, {
          id: sheet.id,
          kind: 'skill',
          key: action === 'hide' ? 'stealth' : 'perception',
          ...(isGM(player) ? { visibility: 'gm' } : {}),
        });
        roll = res?.roll ?? null;
      } catch {
        roll = null; // the action still counts; the player can roll by hand
      }
    }
    scheduleBroadcast(code);
    return { state: view(code, player), roll };
  });

  rooms.on('turnhelper:feature', { rate: 6 }, ({ room, player, data }) => {
    const code = room.code;
    const f = featureAction(validate.cleanString(data.id ?? '', { max: 40, field: 'feature' }));
    if (!f) throw new UserError('Unknown class action', 404);
    const token = f.slot === 'reaction' ? requireCombatant(code, player, data.tokenId) : requireTurn(code, player, data.tokenId).token;
    requireAct(code, token, f.slot === 'reaction' ? 'reactions' : 'actions');
    const sheet = sheetOf(code, token.id);
    const res = sheet?.data.resources?.find((r) => r.key === f.key);
    if (!sheet || !res) throw new UserError(`${f.label} is not on ${token.name}’s sheet`, 404);
    if (f.cost && res.max - res.used < f.cost) throw new UserError(`${f.label}: no uses left`, 409);
    const st = state(code);
    if (f.slot === 'reaction' && st.reactions[token.id]) throw new UserError(`${token.name} has already used its reaction this round`, 409);
    if (f.effect === 'surge' && st.turn?.eco.surged) throw new UserError('Action Surge: once per turn', 409);
    // Check the economy on a copy first, so a refused use spends nothing.
    if (f.slot === 'action' || f.slot === 'bonus') spendSlot(structuredClone(st), f.slot, token.name);
    if (f.cost) services.sheets.update(code, sheet.id, [{ op: 'set', path: ['resources', res.id, 'used'], value: res.used + f.cost }]);
    const round = initiative(code).round;
    if (f.slot === 'reaction') useReaction(code, token);
    else {
      mutate(code, (s) => {
        spendSlot(s, f.slot, token.name);
        if (f.effect === 'surge') {
          s.turn.eco.actions += 1;
          s.turn.eco.surged = true;
        } else if (f.effect) applyEffect(s, token.id, f.effect, '', round);
        s.turn.eco.taken.push(f.label);
      });
    }
    scheduleBroadcast(code);
    return { state: view(code, player) };
  });

  rooms.on('turnhelper:terrain', { rate: 10 }, ({ room, player, data }) => {
    const code = room.code;
    const { token } = requireTurn(code, player, data.tokenId);
    const difficult = validate.bool(data.difficult);
    const prone = condsOf(code, token.id).has('prone');
    mutate(code, (s) => {
      const t = s.turn;
      if (t.move.mapId === token.mapId) commitLeg(t.move, token, legMultiplier({ difficult, prone }), measureOpts(code, token.mapId));
      t.move.lastAt = 0;
      t.difficult = difficult;
    });
    scheduleBroadcast(code);
    return { state: view(code, player) };
  });

  rooms.on('turnhelper:standup', { rate: 4 }, ({ room, player, data }) => {
    const code = room.code;
    const { token, st } = requireTurn(code, player, data.tokenId);
    const conds = condsOf(code, token.id);
    if (!conds.has('prone')) throw new UserError(`${token.name} is not prone`, 409);
    const speed = speedOf(code, token.id).speed;
    if (speed <= 0) throw new UserError(`${token.name} can’t stand up with a speed of 0`, 409);
    const cost = standUpCost(speed);
    const v = turnView(code, st, token);
    if (v.left < cost) throw new UserError(`Standing up costs ${cost} ft; only ${v.left} ft of movement left`, 409);
    mutate(code, (s) => {
      const t = s.turn;
      if (t.move.mapId === token.mapId) commitLeg(t.move, token, legMultiplier({ difficult: t.difficult, prone: false }), measureOpts(code, token.mapId));
      t.move.lastAt = 0;
      t.eco.standUpFt = (t.eco.standUpFt ?? 0) + cost;
      t.eco.taken.push('Stand up');
    });
    services.tokenstatus?.set?.(code, token.id, { conditions: [...conds].filter((c) => c !== 'prone') });
    scheduleBroadcast(code);
    return { state: view(code, player) };
  });

  rooms.on('turnhelper:resetMove', { gm: true, rate: 6 }, ({ room, player, data }) => {
    const code = room.code;
    const { token } = requireTurn(code, player, data.tokenId);
    const prone = condsOf(code, token.id).has('prone');
    mutate(code, (s) => {
      s.turn.move = newMove(token, legMultiplier({ difficult: s.turn.difficult, prone }));
      s.turn.eco.standUpFt = 0;
    });
    scheduleBroadcast(code);
    return { state: view(code, player) };
  });

  rooms.on('turnhelper:oa', { rate: 4 }, async ({ room, player, data }) => {
    const code = room.code;
    const id = validate.cleanString(data.id ?? '', { max: 40, field: 'prompt' });
    const p = prompts.get(code)?.get(id);
    const mine = p && (p.to === 'gm' ? isGM(player) : p.to === player.id);
    if (!p || !mine || p.expires < Date.now()) {
      if (p && mine) prompts.get(code).delete(id);
      throw new UserError('That opportunity has passed', 410);
    }
    prompts.get(code).delete(id);
    if (validate.bool(data.decline ?? false)) return { declined: true };
    const reactor = requireCombatant(code, player, p.reactorId);
    const target = tokenOf(code, p.targetId);
    if (!target || !canSee(code, target, player)) throw new UserError('Target not found', 404);
    useReaction(code, reactor);
    try {
      const res = await rooms.invoke('combat:attack', room, player, {
        attackerId: reactor.id,
        targetIds: [target.id],
        reach: 'melee',
        ...(data.attackId ? { attackId: validate.cleanId(data.attackId, 'attack') } : { custom: { name: 'Opportunity attack', toHit: 0, damage: '' } }),
      });
      scheduleBroadcast(code);
      return { ...res, reactionUsed: true };
    } catch (err) {
      mutate(code, (s) => delete s.reactions[reactor.id]); // the attack was refused: the reaction is not spent
      scheduleBroadcast(code);
      throw err;
    }
  });

  rooms.onSync(({ socket, room, player }) => {
    if (rooms.isSpectator?.(player)) return;
    const v = view(room.code, player);
    lastSent.get(room.code)?.set(player.id, JSON.stringify(v));
    socket.emit('turnhelper:state', v);
  });

  // ------------------------------------------------------------ domain events
  events.on('initiative:changed', ({ roomCode }) => syncTurn(roomCode));
  events.on('token:moved', ({ roomCode, token, from }) => onMove(roomCode, token, from));
  events.on('tokenstatus:changed', ({ roomCode, tokenId }) => {
    const st = state(roomCode);
    // SRD: Dodge ends if the creature is incapacitated or its speed drops to 0.
    if (st.dodging[tokenId] && !dodgeHolds(roomCode, tokenId)) mutate(roomCode, (s) => delete s.dodging[tokenId]);
    if (st.turn || Object.keys(st.dodging).length) scheduleBroadcast(roomCode);
  });
  events.on('token:removed', ({ roomCode, tokenId }) => {
    const st = state(roomCode);
    if (st.reactions[tokenId] || st.dodging[tokenId]) {
      mutate(roomCode, (s) => {
        delete s.reactions[tokenId];
        delete s.dodging[tokenId];
      });
    }
  });
  for (const ev of ['sheet:updated', 'combat:concentration', 'token:updated', 'token:visibility', 'map:views']) {
    events.on(ev, ({ roomCode } = {}) => roomCode && state(roomCode).turn && scheduleBroadcast(roomCode, MOVE_BROADCAST_MS));
  }

  // Attacks made by the acting creature (any UI: this HUD, the A menu, the Combat tab, spells) use its Attack action.
  const lastAttack = new Map(); // code -> { tokenId, at, result }
  events.on('chat:posted', ({ roomCode, message }) => {
    const c = message?.kind === 'card' ? message.card : null;
    if (!c || c.type !== 'combat' || c.kind !== 'attack') return;
    // Bonus-action strikes (Flurry of Blows, Martial Arts) are charged by the features module.
    if (c.economy === 'bonus') return;
    const st = state(roomCode);
    const tokenId = c.source?.tokenId;
    if (!st.turn || st.turn.tokenId !== tokenId) return;
    const sheet = sheetOf(roomCode, tokenId);
    const per = attacksPerAction(sheet?.data, sheet ? classesOf(sheet.data) : []);
    let result;
    mutate(roomCode, (s) => {
      result = spendAttack(s.turn.eco, per);
    });
    lastAttack.set(roomCode, { tokenId, at: Date.now(), result });
    scheduleBroadcast(roomCode);
  });

  // Spells use the slot of their casting time. A spell attack already went through combat
  // (just above): that attack becomes the spell's action instead of a weapon attack.
  events.on('spell:cast', ({ roomCode, sheetId, spell }) => {
    const rec = spell?.id ? services.spells?.get?.(spell.id) : null;
    const slot = castingSlot(rec?.castingTime ?? '1 action'); // custom spells: an action
    if (!slot) return;
    const tokens = services.sheetlink?.tokensOf?.(roomCode, sheetId) ?? [];
    const st = state(roomCode);
    const name = spell?.name ?? 'a spell';
    if (slot === 'reaction') {
      const tokenId = tokens.find((id) => inCombat(roomCode, id) && !st.reactions[id]);
      if (tokenId) mutate(roomCode, (s) => (s.reactions[tokenId] = { at: Date.now(), round: initiative(roomCode).round }));
      scheduleBroadcast(roomCode);
      return;
    }
    if (!st.turn || !tokens.includes(st.turn.tokenId)) return;
    const prev = lastAttack.get(roomCode);
    const fromAttack = prev && prev.tokenId === st.turn.tokenId && Date.now() - prev.at < 3000;
    lastAttack.delete(roomCode);
    mutate(roomCode, (s) => {
      const eco = s.turn.eco;
      if (fromAttack) {
        eco.attacksMade = Math.max(0, eco.attacksMade - 1);
        if (prev.result === 'action') {
          eco.attacksLeft = 0;
          eco.taken[eco.taken.length - 1] = `Cast ${name}`;
          if (slot === 'action') return;
          eco.actionsUsed = Math.max(0, eco.actionsUsed - 1); // a bonus-action spell attack: give the action back
        } else if (prev.result === 'attack') eco.attacksLeft += 1;
        else eco.over.pop();
      }
      if (slot === 'action') {
        if (eco.actionsUsed < eco.actions) {
          eco.actionsUsed += 1;
          eco.attacksLeft = 0;
        } else eco.over.push(`Cast ${name}`);
      } else if (eco.bonus) eco.over.push(`Cast ${name} (bonus)`);
      else {
        eco.bonus = true;
        eco.bonusSpell = true;
      }
      eco.taken.push(`Cast ${name}${slot === 'bonus' ? ' (bonus)' : ''}`);
    });
    scheduleBroadcast(roomCode);
  });

  events.on('room:deleted', ({ roomCode }) => {
    prompts.delete(roomCode);
    lastSent.delete(roomCode);
    lastAttack.delete(roomCode);
    clearTimeout(timers.get(roomCode));
    timers.delete(roomCode);
  });
  rooms.onLeave(({ room, player }) => lastSent.get(room.code)?.delete(player.id));

  // ------------------------------------------------------------ Dodge (combat effect source)
  (services.combatEffectSources ??= []).push((code, { roll, attacker, target, ability }) => {
    if (!target) return null;
    const d = state(code).dodging[target.id];
    if (!d || !initiative(code).active || !dodgeHolds(code, target.id)) return null;
    if (roll === 'attack') {
      if (attacker && !creatureSees(code, target, attacker)) return null; // SRD: only attackers the dodger can see
      return [{ effect: 'dis', text: 'target Dodging', about: 'target' }];
    }
    if (roll === 'save' && ability === 'dex') return [{ effect: 'adv', text: 'Dodging (DEX save)', about: 'target' }];
    return null;
  });

  services.turnhelper = {
    state: (code) => structuredClone(state(code)),
    dodging: (code, tokenId) => !!state(code).dodging[tokenId] && dodgeHolds(code, tokenId),
    reactionAvailable: (code, tokenId) => inCombat(code, tokenId) && !state(code).reactions[tokenId] && actOf(code, tokenId).reactions,
    view: (code, player) => view(code, player),
  };

  // ------------------------------------------------------------ backup: the GM's settings only (turns are session state)
  services.backup?.register?.(NS, {
    version: 1,
    order: 74, // after initiative (70) and combat (72)
    export({ code, rooms: r }) {
      const s = r.getState(code, NS, null);
      return s?.settings ? { settings: { ...DEFAULT_SETTINGS, ...s.settings } } : null;
    },
    import({ code, rooms: r }, data) {
      const st = data?.settings && typeof data.settings === 'object' ? data.settings : {};
      const settings = { ...DEFAULT_SETTINGS };
      if (typeof st.oaPrompts === 'boolean') settings.oaPrompts = st.oaPrompts;
      r.setState(code, NS, { settings, key: null, turn: null, reactions: {}, dodging: {} });
    },
  });
}
