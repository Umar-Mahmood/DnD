// Combat automation (F-031): target -> attack roll vs AC -> one-click damage,
// saving-throw effects from AoE templates, concentration checks and undo.
//
// Targeting is session state (memory only): each player has a set of targeted
// tokens and, optionally, the token they target from (their attacker).
//
// Results are rich chat cards (chat kind 'card', type 'combat'). The stored
// card holds everything; each viewer gets their own view of it (cardView):
//   - a target appears only to players who could see that token when the card
//     was made (services.tokens.canSee, snapshot in `seen`), the attacker's name
//     likewise ("An unseen creature" otherwise). A card with no target the
//     viewer may see is not sent to them at all (unless they made it).
//   - a target's AC goes only to players who know it (the sheetlink rule: own
//     token, or a viewable linked sheet whose HP bar they see); everyone else
//     gets "Hit" / "Miss" only.
//   - NPC saving throws and concentration checks (rolled by the GM) show only
//     success / failure to players. HP never appears on a card.
//   - GM "secret" cards go to GMs only. Defence suggestions (resist/vuln/immune
//     parsed from NPC sheets) are GM-only.
//
// State (rooms ns "combat"):
//   { settings: { enabled, playersApply, concentration, autoApply },
//     concentration: { [tokenId]: { spell, at } },
//     undo: [{ id, msgId, tokenId, hpLost, tempLost, conc?, by, at }] }   (newest last, bounded)
//
// Socket events (client -> server):
//   combat:settings   { enabled?, playersApply?, concentration?, autoApply? } GM
//                     autoApply: damage of an attack whose hit is known (AC vs roll, or the
//                     GM marking it) is applied at once, with the GM's resist/vuln/immune
//                     suggestion; the card keeps its Undo.
//   combat:target     { tokenIds, sourceId? }        replace my targets (visible tokens on my scene)
//   combat:options    { tokenId }                    attacks / spells / save bonuses of a token I control
//   combat:attack     { attackerId, targetIds?, attackId? | custom: { name, toHit, damage, damageType },
//                       mode?, secret? (GM) }
//   combat:save       { sourceId?, targetIds? | templateId, ability, dc, damage?, damageType?, half?,
//                       label?, concentration?, secret? (GM) }
//   combat:roll       { messageId, tokenId? | npcs: true, mode? }   save / concentration roll for a target
//   combat:resolve    { messageId, tokenId, hit? | success? }       GM: mark an unknown hit / a save by hand
//   combat:apply      { messageId, tokenId, mult? }                 apply damage to one target
//   combat:applyAll   { messageId, mult? }                          every target not applied yet
//   combat:undo       {}                                             undo my (GM: anyone's) last application
//   combat:concentrate { tokenId, spell? | null }                    start / end concentration
// Server -> client: combat:state { settings, concentration, targets, undo } (per player),
//   combat:prompt { messageId, kind, tokenId, name, ability, dc, title } (to the player who must roll).
//
// services.combat: { settings(code), concentration(code), targetsOf(code, playerId),
//                   conditions: { canAct(code, tokenId), speed(code, tokenId, base), attack(code, attackerId, targetId, opts) },
//                   addDamage(code, player, messageId, tokenId, { expr, label, type }), card(code, id),
//                   canSeeTarget(code, id, tokenId, player), distanceFt(code, tokenA, tokenB) }   (F-068)
// services.combatHooks (F-068): shared array of { attack?, save?, defenses? } class-feature hooks (see below).
//
// Condition effects (F-067, rules in public/js/modules/conditions-rules.js):
//   settings.conditions 'auto' (default) | 'suggest' | 'off', settings.exhaustionRules '5.1' | '5.2'.
//   Attacks: attacker/target conditions, unseen attacker/target (services.lighting.tokenSees),
//   prone by distance (measure grid: square diagonal rule, hex steps, gridless), auto-crits
//   (paralyzed/unconscious within 5 ft), incapacitated or charmed-by-target attackers are refused
//   ('auto'; the GM may pass `override`). Saves: auto-fail STR/DEX, restrained DEX, exhaustion.
//   Every target row gets `mode` (rolled) + `why` (reasons about the target, or about both
//   ends); the card gets `why` (reasons about the attacker). Reasons are redacted per viewer
//   like names: attacker reasons only reach viewers who see the attacker. Advantage and
//   disadvantage cancel. 'suggest' rolls as chosen and shows `suggested` instead.
//   Fear / charm sources: state.sources[tokenId] = { frightened?: { sourceId, inSight }, charmed?: { sourceId } }
//   via combat:conditionSource { tokenId, condition, sourceId?, inSight? (GM) }; sent in combat:state
//   `effects` only to the token's controllers (a hidden source's id never).
//   Sheet rolls (checks, saves, initiative, attacks) go through services.rollAdjusters.
//   With 'auto' + 5.1 rules, exhaustion 4+ caps HP at half the maximum.

import crypto from 'node:crypto';
import {
  ABILITY_KEYS,
  MODES,
  MULTIPLIERS,
  LIMITS,
  DAMAGE_RE,
  abilityShort,
  attackOutcome,
  concentrationDC,
  critExpression,
  d20For,
  finalDamage,
  parseDefenses,
  suggestMultiplier,
  tokenInTemplate,
  withMod,
} from '../../../public/js/modules/combat-rules.js';
import {
  AUTOMATION_MODES,
  EXHAUSTION_RULES,
  attackEffects,
  canAct,
  checkEffects,
  classifyAttack,
  combineMode,
  condSet,
  describeReasons,
  effectiveMaxHp,
  saveEffects,
  speedFor,
  tokenDistanceFt,
} from '../../../public/js/modules/conditions-rules.js';
import { spellStatsFor } from '../../../public/js/modules/sheets-rules.js';

export const order = 160; // after tokens, tokenstatus, sheets, sheetlink (130), lighting (150)

const NS = 'combat';
const CARD = 'combat';
export const DEFAULT_SETTINGS = Object.freeze({ enabled: true, playersApply: true, concentration: true, autoApply: false, conditions: 'auto', exhaustionRules: '5.1' });
// Settings that are not booleans: their allowed values (F-067).
const ENUM_SETTINGS = Object.freeze({ conditions: AUTOMATION_MODES, exhaustionRules: EXHAUSTION_RULES });
const FEAR_CHARM = ['frightened', 'charmed'];
const ACTIVE_LAYERS = new Set(['tokens', 'gm']); // map/object layer tokens are scenery

export function register({ rooms, services, events, validate, UserError }) {
  const isGM = (p) => rooms.isGM(p);
  const tokensState = (code) => rooms.getState(code, 'tokens', null) ?? {};
  const canSee = (code, token, player) => services.tokens?.canSee?.(code, token, player) ?? true;
  const mapOf = (code, player) => services.maps?.viewOf?.(code, player) ?? rooms.getState(code, 'maps', null)?.activeId ?? null;

  const state = (code) => {
    const s = rooms.getState(code, NS, null) ?? {};
    return {
      settings: { ...DEFAULT_SETTINGS, ...s.settings },
      concentration: s.concentration ?? {},
      undo: Array.isArray(s.undo) ? s.undo : [],
      sources: s.sources ?? {},
    };
  };
  const mutate = (code, fn) =>
    rooms.mutate(code, NS, {}, (s) => {
      s.settings ??= {};
      s.concentration ??= {};
      s.undo ??= [];
      s.sources ??= {};
      fn(s);
    });
  const settings = (code) => state(code).settings;
  const requireEnabled = (code) => {
    if (!settings(code).enabled) throw new UserError('Combat automation is turned off for this campaign');
  };

  const isNpc = (code, token) => !token.ownerId || isGM(rooms.getRoom(code)?.players.get(token.ownerId));
  const controls = (code, player, token) => isGM(player) || (!!token.ownerId && token.ownerId === player.id);

  function findToken(code, id, player, field = 'token') {
    const token = tokensState(code)[validate.cleanId(id, field)];
    if (!token || (player && !canSee(code, token, player))) throw new UserError('Token not found', 404);
    return token;
  }

  // ------------------------------------------------------------- sheets
  const sheetData = (code, tokenId) => {
    const sheetId = services.sheetlink?.sheetOf?.(code, tokenId);
    return sheetId ? (services.sheets?.get(code, sheetId)?.data ?? null) : null;
  };
  const derived = (data) => (data && services.sheets?.derive ? services.sheets.derive(data) : null);

  /** Who knows this token's AC (the sheetlink rule): its owner, or a viewer of its sheet who sees its HP bar. */
  function knowsAc(code, token, player) {
    if (isGM(player)) return true;
    if (token.ownerId && token.ownerId === player.id) return true;
    const sheetId = services.sheetlink?.sheetOf?.(code, token.id);
    if (!sheetId || !services.sheets?.canView(code, sheetId, player)) return false;
    const show = services.tokenstatus?.get?.(code, token.id)?.show ?? 'owner';
    return show === 'all';
  }

  /** Non-GM players who may see a token (snapshot for the card). */
  function seenBy(code, token) {
    const room = rooms.getRoom(code);
    if (!room) return [];
    return [...room.players.values()].filter((p) => !isGM(p) && canSee(code, token, p)).map((p) => p.id);
  }

  // ------------------------------------------------------------- feature hooks (F-068)
  // services.combatHooks: shared array of { attack?, save?, defenses? } objects (class features).
  //   attack(code, { attacker, target, attack, player }) -> { reasons?: [{effect, text, about}], toHit?: n,
  //          damage?: [{ expr, label, critOnly? }], critRange?: n } | null
  //   save(code, { token, ability, card }) -> { reasons?: [...] } | null
  //   defenses(code, token) -> { resistant?: [text], immune?: [text], vulnerable?: [text] } | null
  // Hooks only answer; they never change state (consumption happens through their own module).
  const hooks = () => services.combatHooks ?? [];
  function ask(kind, code, args) {
    const out = [];
    for (const h of hooks()) {
      if (typeof h?.[kind] !== 'function') continue;
      try {
        const r = h[kind](code, args);
        if (r) out.push(r);
      } catch {
        /* a broken hook must not break combat */
      }
    }
    return out;
  }
  function hookDefenses(code, token, base) {
    const extra = ask('defenses', code, token);
    if (!extra.length) return base;
    const out = base ? structuredClone(base) : { vulnerable: [], resistant: [], immune: [] };
    for (const e of extra) for (const k of ['vulnerable', 'resistant', 'immune']) if (Array.isArray(e[k])) out[k].push(...e[k].map((x) => String(x).toLowerCase()));
    return out;
  }
  function attackHooks(code, args) {
    const res = { reasons: [], toHit: 0, damage: [], critRange: 20 };
    for (const r of ask('attack', code, args)) {
      if (Array.isArray(r.reasons)) res.reasons.push(...r.reasons);
      res.toHit += Math.trunc(Number(r.toHit) || 0);
      if (Array.isArray(r.damage)) res.damage.push(...r.damage.filter((x) => x && DAMAGE_RE.test(String(x.expr ?? ''))));
      if (Number(r.critRange) >= 2 && Number(r.critRange) < res.critRange) res.critRange = Math.trunc(Number(r.critRange));
    }
    return res;
  }
  /** Natural d20 of an attack roll (the kept die). */
  const naturalOf = (r) => {
    const t = r?.terms?.find((x) => x.kind === 'dice' && x.sides === 20);
    const kept = (t?.rolls ?? []).filter((x) => x.kept !== false);
    return kept.length === 1 ? kept[0].value : null;
  };

  function targetEntry(code, token, { ac = undefined } = {}) {
    const room = rooms.getRoom(code);
    const players = [...(room?.players.values() ?? [])].filter((p) => !isGM(p));
    const seen = seenBy(code, token);
    const data = sheetData(code, token.id);
    return {
      tokenId: token.id,
      name: token.name,
      seen,
      acSeen: ac === undefined ? undefined : players.filter((p) => seen.includes(p.id) && knowsAc(code, token, p)).map((p) => p.id),
      ac: ac === undefined ? undefined : (services.sheetlink?.acOf?.(code, token.id) ?? null),
      npc: isNpc(code, token),
      ownerId: token.ownerId ?? null,
      defenses: hookDefenses(code, token, data ? parseDefenses(data.features) : null),
      applied: null,
    };
  }

  // ------------------------------------------------------------- targets (memory)
  const targets = new Map(); // code -> Map(playerId -> { sourceId, ids: [] })
  const roomTargets = (code) => {
    let m = targets.get(code);
    if (!m) targets.set(code, (m = new Map()));
    return m;
  };

  /** What one player may know about everyone's targets: both ends must be visible to them. */
  function targetsView(code, player) {
    const tokens = tokensState(code);
    const room = rooms.getRoom(code);
    const out = [];
    for (const [pid, t] of roomTargets(code)) {
      const mine = pid === player.id;
      const source = t.sourceId ? tokens[t.sourceId] : null;
      // Both ends must be visible: a marker from a token you cannot see is not shown.
      if (source && !mine && !canSee(code, source, player)) continue;
      const ids = t.ids.filter((id) => tokens[id] && canSee(code, tokens[id], player));
      if (!ids.length) continue;
      out.push({ by: pid, name: room?.players.get(pid)?.name ?? '', sourceId: source ? source.id : null, ids });
    }
    return out;
  }

  function concentrationView(code, player) {
    const tokens = tokensState(code);
    const out = {};
    for (const [tokenId, c] of Object.entries(state(code).concentration)) {
      const token = tokens[tokenId];
      if (!token || !canSee(code, token, player)) continue;
      out[tokenId] = controls(code, player, token) ? { spell: c.spell } : {};
    }
    return out;
  }

  function undoCount(code, player) {
    return state(code).undo.filter((u) => isGM(player) || u.by === player.id).length;
  }

  /** Fear / charm sources of the tokens `player` controls (a source they cannot see stays anonymous). */
  function effectsView(code, player) {
    const tokens = tokensState(code);
    const out = {};
    for (const [tokenId, src] of Object.entries(state(code).sources)) {
      const token = tokens[tokenId];
      if (!token || !controls(code, player, token) || !canSee(code, token, player)) continue;
      const v = {};
      for (const cond of FEAR_CHARM) {
        if (!src[cond]) continue;
        const from = src[cond].sourceId ? tokens[src[cond].sourceId] : null;
        v[cond] = { sourceId: from && canSee(code, from, player) ? from.id : null, known: !!from };
        if (cond === 'frightened' && typeof src[cond].inSight === 'boolean') v[cond].inSight = src[cond].inSight;
      }
      if (Object.keys(v).length) out[tokenId] = v;
    }
    return out;
  }

  const viewState = (code, player) => ({
    settings: settings(code),
    concentration: concentrationView(code, player),
    targets: targetsView(code, player),
    undo: undoCount(code, player),
    effects: effectsView(code, player),
  });

  function broadcast(code) {
    const room = rooms.getRoom(code);
    if (!room) return;
    for (const pid of new Set(room.members.values())) {
      const player = room.players.get(pid);
      if (player) rooms.emitToPlayer(code, pid, 'combat:state', viewState(code, player));
    }
  }
  const pending = new Set();
  function scheduleBroadcast(code) {
    if (pending.has(code)) return;
    pending.add(code);
    queueMicrotask(() => {
      pending.delete(code);
      broadcast(code);
    });
  }

  // ------------------------------------------------------------- cards
  function permsFor(card, viewer) {
    const vid = viewer?.id ?? null;
    const gm = !!viewer && isGM(viewer);
    const code = card.room;
    const s = code ? settings(code) : DEFAULT_SETTINGS;
    const apply = card.kind !== 'concentration' && (gm || (s.playersApply && card.by === vid && !!vid));
    const roll = [];
    if (card.kind === 'save' || card.kind === 'concentration') {
      for (const t of card.targets) {
        if (t.save) continue;
        if (gm ? true : !t.npc && t.ownerId === vid && !!vid) roll.push(t.tokenId);
      }
    }
    return { apply, roll, resolve: gm };
  }

  function redactTarget(t, card, vid, sourceSeen) {
    const out = { tokenId: t.tokenId, name: t.name, applied: t.applied };
    // F-067 why: reasons about this target are public with it; reasons about both ends need the attacker too.
    if (t.why) out.why = t.why.filter((r) => r.about !== 'both' || sourceSeen);
    for (const k of ['mode', 'cancelled', 'suggested', 'autoCrit', 'autoFail']) if (t[k] !== undefined) out[k] = t[k];
    if (card.kind === 'attack') {
      Object.assign(out, { attack: t.attack, hit: t.hit, crit: t.crit, fumble: t.fumble, damage: t.damage ?? null });
      if (t.bonus) out.bonus = t.bonus; // F-068: feature damage included in the roll (labels)
      if (t.extra) out.extra = t.extra.map((e) => ({ label: e.label, total: e.total, type: e.type }));
      if (t.acSeen?.includes(vid)) out.ac = t.ac;
    }
    if (card.kind === 'save' || card.kind === 'concentration') {
      if (t.save) out.save = t.npc ? { success: t.save.success, ...(t.save.auto ? { auto: true } : {}) } : t.save;
      if (card.kind === 'concentration') Object.assign(out, { dc: t.dc, damage: t.damage, dropped: t.dropped });
    }
    return out;
  }

  /** A card as `viewer` may see it (see the header). */
  function cardView(msg, viewer) {
    const c = msg.card;
    if (!c || c.type !== CARD || !Array.isArray(c.targets)) return null;
    const { room: code, ...stored } = c;
    if (viewer && isGM(viewer)) {
      const targetsOut = c.targets.map(({ seen: _s, acSeen: _a, defenses, ...t }) => ({
        ...t,
        suggest: c.kind === 'concentration' ? null : suggestFor(code, { ...t, defenses }, c.damageType),
      }));
      const { gmTitle, ...rest } = stored;
      return { ...msg, card: { ...rest, title: gmTitle ?? rest.title, targets: targetsOut, perm: permsFor(c, viewer) } };
    }
    if (c.secret) return null;
    const vid = viewer?.id ?? null;
    const sourceSeen = !!c.source && (c.source.ownerId === vid || c.source.seen.includes(vid));
    const visible = c.targets.filter((t) => vid && t.seen.includes(vid)).map((t) => redactTarget(t, c, vid, sourceSeen));
    if (!visible.length && (c.by !== vid || !vid)) return null;
    const card = {
      type: CARD,
      v: c.v,
      kind: c.kind,
      by: c.by,
      title: c.title,
      mode: c.mode,
      conditions: c.conditions ?? null,
      why: sourceSeen ? (c.why ?? []) : [], // reasons about an unseen attacker would describe it
      ability: c.ability,
      dc: c.dc,
      half: c.half,
      damageType: c.damageType,
      toHit: c.toHit, // already visible in every attack roll's expression
      damageExpr: c.damageExpr,
      damageRoll: c.damageRoll ?? null,
      source: c.source ? (sourceSeen ? { tokenId: c.source.tokenId, name: c.source.name } : { name: 'An unseen creature' }) : null,
      targets: visible,
      perm: permsFor(c, viewer),
    };
    return { ...msg, card };
  }
  services.chat?.registerCard?.(CARD, cardView);

  function postCard(code, player, card, text) {
    if (!services.chat?.post) throw new UserError('Chat is not available', 503);
    const full = { type: CARD, v: 1, room: code, by: player.id, ...card };
    const message = services.chat.post(code, { kind: 'card', author: player, text, card: full });
    return { messageId: message.id, message: services.chat.viewFor(message, player) };
  }

  function loadCard(code, messageId, kinds) {
    const id = validate.clampInt(messageId, 1, Number.MAX_SAFE_INTEGER, { field: 'message' });
    const msg = services.chat?.getCard?.(code, id);
    if (!msg || msg.card?.type !== CARD || (kinds && !kinds.includes(msg.card.kind))) throw new UserError('That combat card no longer exists', 404);
    return msg;
  }
  /** Would `player` see this card (and the target)? Unknown cards and targets are 404s. */
  function cardTarget(msg, player, tokenId) {
    const view = cardView(msg, player);
    if (!view) throw new UserError('That combat card no longer exists', 404);
    const id = validate.cleanId(tokenId, 'token');
    const t = msg.card.targets.find((x) => x.tokenId === id);
    if (!t || !view.card.targets.some((x) => x.tokenId === id)) throw new UserError('Token not found', 404);
    return t;
  }
  const saveCard = (code, msg) => services.chat.updateCard(code, msg.id, msg.card);
  const ackView = (code, msg, player) => services.chat.viewFor({ ...msg }, player);

  const roll = (expr) => {
    if (!services.dice) throw new UserError('Dice are not available', 503);
    return services.dice.roll(expr);
  };
  const cleanMode = (m) => (MODES.includes(m) ? m : 'normal');
  const cleanDamage = (v, field = 'damage') => {
    if (v === undefined || v === null || v === '') return '';
    const s = validate.cleanString(v, { max: LIMITS.damageExpr, allowEmpty: true, field }).replace(/\s+/g, '');
    if (!DAMAGE_RE.test(s)) throw new UserError(`Invalid ${field} dice`);
    if (s) roll(s); // throws a readable error for a bad expression
    return s;
  };
  const cleanType = (v) => validate.cleanString(v ?? '', { max: 20, allowEmpty: true, field: 'damage type' });

  /** Tokens for an action: explicit ids, or my current targets. Visible, active-layer tokens on my scene. */
  function resolveTargets(code, player, ids, { mapId }) {
    const list = Array.isArray(ids) ? ids : (roomTargets(code).get(player.id)?.ids ?? []);
    if (list.length > LIMITS.targets) throw new UserError(`At most ${LIMITS.targets} targets`);
    const tokens = tokensState(code);
    const out = [];
    for (const raw of list) {
      const token = tokens[validate.cleanId(raw, 'target')];
      if (!token || !canSee(code, token, player)) throw new UserError('Target not found', 404);
      if (mapId !== undefined && token.mapId !== mapId) throw new UserError('Targets must be on the same scene');
      if (!out.includes(token)) out.push(token);
    }
    return out;
  }

  // ------------------------------------------------------------- options
  function optionsOf(code, token) {
    const data = sheetData(code, token.id);
    const x = derived(data);
    if (!data || !x) return { linked: false, attacks: [], spells: [], saves: null, spellDC: null };
    const attacks = data.attacks.map((a) => ({
      id: a.id,
      name: a.name,
      kind: 'weapon',
      toHit: x.attacks[a.id]?.toHit ?? 0,
      damage: x.attacks[a.id]?.damage ?? '',
      damageType: a.damageType,
      range: a.range,
    }));
    const spells = [];
    for (const s of data.spells) {
      const stats = s.attack ? spellStatsFor(data, { source: s.source }, x) : null; // F-068: per-class ability
      if (s.attack && stats) {
        attacks.push({ id: s.id, name: s.name, kind: 'spell', toHit: stats.attack, damage: s.roll, damageType: '', concentration: s.concentration });
      } else if (s.roll) spells.push({ id: s.id, name: s.name, level: s.level, roll: s.roll, concentration: s.concentration });
    }
    return { linked: true, attacks, spells, saves: x.saves, spellDC: x.spellDC };
  }

  const saveBonus = (code, tokenId, ability) => derived(sheetData(code, tokenId))?.saves?.[ability] ?? 0;

  // ------------------------------------------------------------- condition effects (F-067)
  /** { conds, exhaustion } of a token (tokenstatus). */
  const statusOf = (code, tokenId) => {
    const s = services.tokenstatus?.get?.(code, tokenId);
    return { conds: condSet(s?.conditions), exhaustion: s?.exhaustion ?? 0 };
  };
  /** 'auto' | 'suggest' | null (off, or a GM override). */
  const automation = (code, override = false) => {
    const m = settings(code).conditions;
    return override || m === 'off' ? null : m === 'suggest' ? 'suggest' : 'auto';
  };
  const tokenSees = (code, viewer, target) => {
    try {
      return services.lighting?.tokenSees?.(code, viewer, target) ?? null;
    } catch {
      return null; // vision data unavailable: rules fall back to the conditions alone
    }
  };
  /** Is the source of `token`'s fear in sight? GM toggle first, then vision, else null (assume yes). */
  function fearInSight(code, token) {
    const f = state(code).sources[token.id]?.frightened;
    if (!f) return null;
    if (typeof f.inSight === 'boolean') return f.inSight;
    const src = f.sourceId ? tokensState(code)[f.sourceId] : null;
    return src ? tokenSees(code, token, src) : null;
  }
  /** Feet between two tokens on one scene by its grid and measure rules (null when unknown). */
  function distanceFt(code, a, b) {
    if (!a || !b || a.mapId !== b.mapId) return null;
    const grid = services.maps?.gridOf?.(code, a.mapId) ?? { size: 70 };
    const ms = services.measure?.settings?.(code, a.mapId) ?? {};
    try {
      return tokenDistanceFt(a, b, { grid, feetPerSquare: ms.feetPerSquare ?? 5, diagonal: ms.diagonal ?? '5' });
    } catch {
      return null;
    }
  }
  // F-070: other modules add reasons to attack rolls and saving throws (the turn helper's Dodge).
  // Shared array, order-independent like services.rollAdjusters:
  //   (code, { roll: 'attack' | 'save', attacker?, target, attack?, ability? }) => [{ effect, text, about }] | null
  // Only 'adv' / 'dis' / 'note' reasons are taken (blocks and crits stay with the condition rules).
  const effectSources = (services.combatEffectSources ??= []);
  function extraReasons(code, query) {
    const out = [];
    for (const fn of effectSources) {
      let list = null;
      try {
        list = fn(code, query);
      } catch {
        list = null;
      }
      for (const r of Array.isArray(list) ? list : []) {
        if (r && ['adv', 'dis', 'note'].includes(r.effect) && typeof r.text === 'string') out.push({ effect: r.effect, text: r.text.slice(0, 80), about: ['attacker', 'target', 'both'].includes(r.about) ? r.about : 'target' });
      }
    }
    return out;
  }
  /** attackEffects for attacker -> target with the room's state. */
  function attackRulesFor(code, attacker, target, attack = {}) {
    const eff = baseAttackRules(code, attacker, target, attack);
    eff.reasons.push(...extraReasons(code, { roll: 'attack', attacker, target, attack }));
    return eff;
  }
  function baseAttackRules(code, attacker, target, attack = {}) {
    const ranged = classifyAttack({ range: attack.range, kind: attack.kind, reach: attack.reach }).ranged;
    const a = statusOf(code, attacker.id);
    return attackEffects({
      attacker: a,
      target: statusOf(code, target.id),
      ranged,
      distanceFt: distanceFt(code, attacker, target),
      targetSees: tokenSees(code, target, attacker),
      attackerSees: tokenSees(code, attacker, target),
      frightenedInSight: a.conds.has('frightened') ? fearInSight(code, attacker) : null,
      charmedByTarget: state(code).sources[attacker.id]?.charmed?.sourceId === target.id,
      version: settings(code).exhaustionRules,
    });
  }
  /** Damage multiplier suggestion: stat-block defences, else petrified (resistance to all damage). */
  function suggestFor(code, t, damageType) {
    const fromSheet = suggestMultiplier(t.defenses, damageType);
    if (fromSheet !== null) return fromSheet;
    if (code && automation(code) && statusOf(code, t.tokenId).conds.has('petrified')) return 0.5;
    return null;
  }

  function setConcentration(code, tokenId, spell) {
    mutate(code, (s) => {
      if (spell === null) delete s.concentration[tokenId];
      else s.concentration[tokenId] = { spell: String(spell).slice(0, LIMITS.label), at: Date.now() };
    });
    events.emit('combat:concentration', { roomCode: code, tokenId, spell: spell === null ? null : String(spell).slice(0, LIMITS.label) }); // F-050
    scheduleBroadcast(code);
  }

  // ------------------------------------------------------------- handlers
  rooms.on('combat:settings', { gm: true, rate: 5 }, ({ room, data }) => {
    const patch = {};
    for (const k of Object.keys(DEFAULT_SETTINGS)) {
      if (data[k] === undefined) continue;
      if (ENUM_SETTINGS[k]) {
        if (!ENUM_SETTINGS[k].includes(data[k])) throw new UserError(`Invalid ${k} setting`);
        patch[k] = data[k];
      } else patch[k] = validate.bool(data[k]);
    }
    mutate(room.code, (s) => Object.assign(s.settings, patch));
    broadcast(room.code);
    return { settings: settings(room.code) };
  });

  rooms.on('combat:target', { rate: 15 }, ({ room, player, data }) => {
    const code = room.code;
    if (!Array.isArray(data.tokenIds)) throw new UserError('tokenIds must be a list');
    const tokens = resolveTargets(code, player, data.tokenIds, { mapId: mapOf(code, player) });
    let sourceId = null;
    if (data.sourceId) {
      const src = findToken(code, data.sourceId, player, 'source');
      if (controls(code, player, src)) sourceId = src.id;
    }
    if (tokens.length) roomTargets(code).set(player.id, { sourceId, ids: tokens.map((t) => t.id) });
    else roomTargets(code).delete(player.id);
    scheduleBroadcast(code);
    return { tokenIds: tokens.map((t) => t.id), sourceId };
  });

  rooms.on('combat:options', { rate: 10 }, ({ room, player, data }) => {
    const token = findToken(room.code, data.tokenId, player);
    if (!controls(room.code, player, token)) throw new UserError('You do not control that token', 403);
    return optionsOf(room.code, token);
  });

  rooms.on('combat:attack', { rate: 4 }, ({ room, player, data }) => {
    const code = room.code;
    requireEnabled(code);
    const attacker = findToken(code, data.attackerId, player, 'attacker');
    if (!controls(code, player, attacker)) throw new UserError('You do not control that token', 403);
    const targetsList = resolveTargets(code, player, data.targetIds, { mapId: attacker.mapId });
    if (!targetsList.length) throw new UserError('Target a token first');
    const mode = cleanMode(data.mode);

    let attack;
    if (data.attackId) {
      const id = validate.cleanId(data.attackId, 'attack');
      attack = optionsOf(code, attacker).attacks.find((a) => a.id === id);
      if (!attack) throw new UserError('That attack is not on the linked sheet', 404);
    } else {
      const c = validate.asObject(data.custom);
      attack = {
        name: validate.cleanString(c.name ?? 'Attack', { max: LIMITS.label, allowEmpty: true }) || 'Attack',
        toHit: validate.clampInt(c.toHit ?? 0, -20, 30, { field: 'to hit' }),
        damage: cleanDamage(c.damage),
        damageType: cleanType(c.damageType),
        range: validate.cleanString(c.range ?? '', { max: 30, allowEmpty: true, field: 'range' }),
      };
    }
    if (data.reach === 'melee' || data.reach === 'ranged') attack = { ...attack, reach: data.reach };
    const damageExpr = attack.damage ? cleanDamage(attack.damage) : '';

    // F-067: condition effects per target (the attacker's own apply to every row).
    const override = isGM(player) && validate.bool(data.override ?? false);
    const auto = automation(code, override);
    const effects = new Map(targetsList.map((token) => [token.id, auto ? attackRulesFor(code, attacker, token, attack) : null]));
    if (auto === 'auto') {
      const blocked = [...effects.values()].flatMap((e) => e.blocked);
      if (blocked.length) {
        const why = [...new Set(blocked.map((r) => r.text))].join(', ');
        throw new UserError(`${attacker.name} can’t attack: ${why}${isGM(player) ? ' (tick “Override conditions” to roll anyway)' : ''}`, 409);
      }
    }
    let cardWhy = null;
    const rows = targetsList.map((token) => {
      const t = targetEntry(code, token, { ac: null });
      const eff = effects.get(token.id);
      // F-068: class features (Reckless Attack, Sacred Weapon, Rage damage, Hunter's Mark...).
      const fx = attackHooks(code, { attacker, target: token, attack, player });
      let rollMode = mode;
      let toHit = attack.toHit + fx.toHit;
      if (eff) {
        const c = combineMode(mode, [...eff.reasons, ...fx.reasons]);
        cardWhy ??= [...eff.reasons, ...fx.reasons].filter((r) => r.about === 'attacker');
        t.why = [...eff.reasons, ...fx.reasons].filter((r) => r.about !== 'attacker');
        t.cancelled = c.cancelled;
        if (auto === 'auto') {
          rollMode = c.mode;
          toHit += eff.penalty;
        } else {
          rollMode = combineMode(mode, fx.reasons).mode; // features apply even when conditions only suggest
          t.suggested = { mode: c.mode, autoCrit: eff.autoCrit, penalty: eff.penalty };
        }
      } else if (fx.reasons.length) {
        const c = combineMode(mode, fx.reasons);
        cardWhy ??= fx.reasons.filter((r) => r.about === 'attacker');
        t.why = fx.reasons.filter((r) => r.about !== 'attacker');
        t.cancelled = c.cancelled;
        rollMode = c.mode;
      }
      t.mode = rollMode;
      t.attack = roll(withMod(d20For(rollMode), toHit));
      Object.assign(t, attackOutcome(t.attack, t.ac));
      // F-068 Improved Critical: a natural roll in the crit range is a critical hit.
      const nat = naturalOf(t.attack);
      if (fx.critRange < 20 && nat !== null && nat >= fx.critRange && !t.crit) Object.assign(t, { hit: true, crit: true, fumble: false });
      t.autoCrit = auto === 'auto' && !!eff?.autoCrit; // a hit becomes a critical hit
      if (t.autoCrit && t.hit === true && !t.crit) t.crit = true;
      // An unknown hit that would be an auto-crit rolls critical dice now (the GM only marks it).
      const critDice = t.crit || (t.autoCrit && t.hit === null);
      // Feature dice are doubled on a crit like the weapon's; critOnly extras (Brutal Critical) are added after.
      const extras = fx.damage.filter((x) => !x.critOnly);
      const critExtras = critDice ? fx.damage.filter((x) => x.critOnly) : [];
      const baseExpr = damageExpr ? [damageExpr, ...extras.map((x) => x.expr)].join('+') : '';
      const expr = baseExpr ? [critDice ? critExpression(baseExpr) : baseExpr, ...critExtras.map((x) => x.expr)].join('+').replace(/\+-/g, '-') : '';
      if (damageExpr && extras.length + critExtras.length) t.bonus = [...extras, ...critExtras].map((x) => String(x.label ?? '').slice(0, 40)).filter(Boolean);
      t.damage = expr && t.hit !== false ? roll(expr) : null;
      if (fx.damage.length && damageExpr) {
        // Kept for a hit the GM marks later (combat:resolve); stored only, never in a player's view.
        t.fxBase = baseExpr;
        t.fxCrit = fx.damage.filter((x) => x.critOnly).map((x) => x.expr);
      }
      return t;
    });
    if (attack.concentration) setConcentration(code, attacker.id, attack.name);
    const card = {
      kind: 'attack',
      title: attack.name,
      mode,
      conditions: override ? 'override' : auto,
      why: cardWhy ?? [],
      toHit: attack.toHit,
      damageExpr,
      damageType: attack.damageType || '',
      secret: isGM(player) && validate.bool(data.secret ?? false),
      source: { tokenId: attacker.id, name: attacker.name, ownerId: attacker.ownerId ?? null, seen: seenBy(code, attacker) },
      targets: rows,
      weapon: { id: attack.id ?? null, kind: attack.kind ?? 'custom', range: attack.range ?? '', reach: attack.reach ?? null, name: attack.name }, // F-068 (GM view + features only)
      // F-068: attacks made with a bonus action (Flurry of Blows, Martial Arts) are not the Attack action.
      ...(data.economy === 'bonus' ? { economy: 'bonus' } : {}),
    };
    const res = postCard(code, player, card, `Attack: ${attack.name}`);
    const msg = autoApply(code, player, res.messageId);
    return msg ? { ...res, message: ackView(code, msg, player), autoApplied: true } : res;
  });

  /**
   * GM setting `autoApply`: apply the damage of every target whose hit is decided
   * (and not applied yet), if this player may apply damage on the card. Returns the
   * updated message, or null when nothing was applied.
   */
  function autoApply(code, player, messageId, onlyTokenId = null) {
    if (!settings(code).autoApply || !services.tokenstatus?.adjust) return null;
    const msg = services.chat?.getCard?.(code, messageId);
    if (!msg || msg.card?.kind !== 'attack' || !permsFor(msg.card, player).apply) return null;
    const list = msg.card.targets.filter(
      (t) => t.hit === true && (t.damage?.total ?? 0) > 0 && !(t.applied && !t.applied.undone) && tokensState(code)[t.tokenId] && (!onlyTokenId || t.tokenId === onlyTokenId)
    );
    if (!list.length) return null;
    const entries = [];
    for (const t of list) {
      const mult = suggestFor(code, t, msg.card.damageType) ?? 1;
      try {
        entries.push([t, applyTo(code, msg, t, mult, player)]);
        t.applied.auto = true;
      } catch {
        /* token gone or already applied elsewhere: leave the button on the card */
      }
    }
    if (!entries.length) return null;
    saveCard(code, msg);
    for (const [t, e] of entries) if (e.check) concentrationCheck(code, player, msg, t);
    scheduleBroadcast(code);
    return msg;
  }

  rooms.on('combat:save', { rate: 4 }, ({ room, player, data }) => {
    const code = room.code;
    requireEnabled(code);
    let source = null;
    if (data.sourceId) {
      source = findToken(code, data.sourceId, player, 'source');
      if (!controls(code, player, source)) throw new UserError('You do not control that token', 403);
    }
    const mapId = source ? source.mapId : mapOf(code, player);
    let list;
    if (data.templateId) {
      const tpl = rooms.getState(code, 'measure', null)?.templates?.[validate.cleanId(data.templateId, 'template')];
      if (!tpl || (!isGM(player) && tpl.ownerId !== player.id) || tpl.mapId !== mapId) throw new UserError('Template not found', 404);
      const grid = services.maps?.gridOf?.(code, tpl.mapId);
      const fps = services.measure?.settings?.(code, tpl.mapId)?.feetPerSquare ?? 5;
      list = Object.values(tokensState(code)).filter(
        (t) => t.mapId === tpl.mapId && ACTIVE_LAYERS.has(t.layer ?? 'tokens') && canSee(code, t, player) && tokenInTemplate(tpl, t, grid, fps)
      );
      if (list.length > LIMITS.targets) list = list.slice(0, LIMITS.targets);
    } else list = resolveTargets(code, player, data.targetIds, { mapId });
    if (!list.length) throw new UserError('No creatures to affect');

    if (!ABILITY_KEYS.includes(data.ability)) throw new UserError('Pick a saving throw ability');
    const dc = validate.clampInt(data.dc, 1, 40, { field: 'DC' });
    const damageExpr = cleanDamage(data.damage);
    const title = validate.cleanString(data.label ?? '', { max: LIMITS.label, allowEmpty: true }) || `${abilityShort(data.ability)} save`;
    const card = {
      kind: 'save',
      title,
      ability: data.ability,
      dc,
      half: data.half === undefined ? true : validate.bool(data.half),
      damageExpr,
      damageType: cleanType(data.damageType),
      damageRoll: damageExpr ? roll(damageExpr) : null,
      secret: isGM(player) && validate.bool(data.secret ?? false),
      source: source ? { tokenId: source.id, name: source.name, ownerId: source.ownerId ?? null, seen: seenBy(code, source) } : null,
      targets: list.map((token) => ({ ...targetEntry(code, token), save: null })),
    };
    card.conditions = automation(code);
    for (const t of card.targets) previewSave(code, card, t);
    if (source && validate.bool(data.concentration ?? false)) setConcentration(code, source.id, title);
    const res = postCard(code, player, card, `${title} (DC ${dc})`);
    if (!card.secret) promptOwners(code, res.messageId, card);
    return res;
  });

  /** Tell the players who own targets of a save / concentration card to roll. */
  function promptOwners(code, messageId, card) {
    for (const t of card.targets) {
      if (t.npc || !t.ownerId || t.save) continue;
      rooms.emitToPlayer(code, t.ownerId, 'combat:prompt', {
        messageId,
        kind: card.kind,
        tokenId: t.tokenId,
        name: t.name,
        ability: card.kind === 'concentration' ? 'con' : card.ability,
        dc: card.kind === 'concentration' ? t.dc : card.dc,
        title: card.title,
        // F-067: the owner's own token, so its condition reasons are theirs to see.
        why: describeReasons(t.why ?? [], { cancelled: t.cancelled }),
        autoFail: !!t.autoFail,
      });
    }
  }

  /**
   * F-067: condition effects on one target's save (auto-fail, advantage / disadvantage,
   * exhaustion) with the token's current state, stored on the row as `why`.
   */
  function previewSave(code, card, t, override = false) {
    const auto = automation(code, override);
    delete t.why;
    delete t.autoFail;
    delete t.cancelled;
    delete t.suggested;
    if (!auto) return null;
    const ability = card.kind === 'concentration' ? 'con' : card.ability;
    const eff = saveEffects({ ...statusOf(code, t.tokenId), ability, version: settings(code).exhaustionRules });
    const target = tokensState(code)[t.tokenId];
    if (target) eff.reasons.push(...extraReasons(code, { roll: 'save', target, ability }));
    t.why = eff.reasons;
    if (auto === 'auto') t.autoFail = eff.autoFail;
    else t.suggested = { autoFail: eff.autoFail, penalty: eff.penalty, mode: combineMode('normal', eff.reasons).mode };
    return { auto, eff };
  }

  function rollSave(code, card, t, mode, override = false) {
    const ability = card.kind === 'concentration' ? 'con' : card.ability;
    const dc = card.kind === 'concentration' ? t.dc : card.dc;
    const rules = previewSave(code, card, t, override);
    if (override) t.override = true;
    if (rules?.auto === 'auto' && rules.eff.autoFail) {
      t.save = { success: false, auto: true, mode: 'normal' }; // no roll: the condition decides
    } else {
      let rollMode = mode;
      let bonus = saveBonus(code, t.tokenId, ability);
      // F-068: class features on saves (Rage: STR, Danger Sense / Patient Defense: DEX).
      const token = tokensState(code)[t.tokenId];
      const fx = token ? ask('save', code, { token, ability, card }).flatMap((r) => (Array.isArray(r.reasons) ? r.reasons : [])) : [];
      if (fx.length) t.why = [...(t.why ?? []), ...fx];
      if (rules?.auto === 'auto') {
        const c = combineMode(mode, [...rules.eff.reasons, ...fx]);
        rollMode = c.mode;
        t.cancelled = c.cancelled;
        bonus += rules.eff.penalty;
      } else {
        const c = combineMode(mode, fx);
        rollMode = c.mode;
        if (fx.length) t.cancelled = c.cancelled;
        if (rules) t.suggested.mode = combineMode(mode, [...rules.eff.reasons, ...fx]).mode;
      }
      const r = roll(withMod(d20For(rollMode), bonus));
      t.save = { roll: r, total: r.total, success: r.total >= dc, mode: rollMode };
    }
    if (card.kind === 'concentration' && !t.save.success) {
      t.dropped = true;
      if (state(code).concentration[t.tokenId]) setConcentration(code, t.tokenId, null);
    }
  }

  rooms.on('combat:roll', { rate: 6 }, ({ room, player, data }) => {
    const code = room.code;
    const msg = loadCard(code, data.messageId, ['save', 'concentration']);
    const mode = cleanMode(data.mode);
    const override = isGM(player) && validate.bool(data.override ?? false);
    const rolled = [];
    if (data.npcs) {
      if (!isGM(player)) throw new UserError('Only the GM rolls for NPCs', 403);
      for (const t of msg.card.targets) {
        if (!t.npc || t.save) continue;
        rollSave(code, msg.card, t, mode, override);
        rolled.push(t.tokenId);
      }
    } else {
      const t = cardTarget(msg, player, data.tokenId);
      if (!permsFor(msg.card, player).roll.includes(t.tokenId)) throw new UserError(t.save ? 'Already rolled' : 'You cannot roll for that creature', t.save ? 409 : 403);
      rollSave(code, msg.card, t, mode, override);
      rolled.push(t.tokenId);
    }
    if (rolled.length) saveCard(code, msg);
    return { rolled, message: ackView(code, msg, player) };
  });

  rooms.on('combat:resolve', { gm: true, rate: 10 }, ({ room, player, data }) => {
    const code = room.code;
    const msg = loadCard(code, data.messageId, ['attack', 'save', 'concentration']);
    const t = cardTarget(msg, player, data.tokenId);
    if (msg.card.kind === 'attack') {
      t.hit = validate.bool(data.hit);
      if (t.hit && t.autoCrit) t.crit = true; // F-067: paralyzed / unconscious within 5 ft
      if (!t.hit && t.autoCrit && !t.attack?.crit) t.crit = false;
      if (t.hit && !t.damage && msg.card.damageExpr) {
        const base = t.fxBase ?? msg.card.damageExpr; // F-068 feature dice
        t.damage = roll(t.crit ? [critExpression(base), ...(t.fxCrit ?? [])].join('+') : base);
      }
      if (t.hit) {
        saveCard(code, msg);
        const applied = autoApply(code, player, msg.id, t.tokenId);
        if (applied) return { message: ackView(code, applied, player), autoApplied: true };
      }
    } else {
      const success = validate.bool(data.success);
      t.save = { success, manual: true };
      if (msg.card.kind === 'concentration' && !success) {
        t.dropped = true;
        if (state(code).concentration[t.tokenId]) setConcentration(code, t.tokenId, null);
      }
    }
    saveCard(code, msg);
    return { message: ackView(code, msg, player) };
  });

  /** Damage one target of a card would take (before applying). */
  function baseDamage(card, t) {
    if (card.kind === 'attack') return t.hit ? (t.damage?.total ?? 0) : 0; // F-068 extras are folded into t.damage
    if (card.kind === 'save') return finalDamage(card.damageRoll?.total ?? 0, { saved: !!t.save?.success, half: card.half });
    return 0;
  }

  function applyTo(code, msg, t, mult, player) {
    if (t.applied && !t.applied.undone) throw new UserError(`Damage was already applied to ${t.name}`, 409);
    const token = tokensState(code)[t.tokenId];
    if (!token) throw new UserError(`${t.name} is no longer on the map`, 404);
    if (msg.card.kind === 'attack' && t.hit === null) throw new UserError('Mark the attack as a hit or a miss first');
    const amount = finalDamage(baseDamage(msg.card, t), { mult });
    const before = services.tokenstatus.get(code, t.tokenId) ?? { hp: 0, temp: 0 };
    const after = amount > 0 ? services.tokenstatus.adjust(code, t.tokenId, -amount) : before;
    const entry = {
      id: crypto.randomUUID(),
      msgId: msg.id,
      tokenId: t.tokenId,
      hpLost: Math.max(0, (before.hp ?? 0) - (after.hp ?? 0)),
      tempLost: Math.max(0, (before.temp ?? 0) - (after.temp ?? 0)),
      by: player.id,
      at: Date.now(),
    };
    t.applied = { amount, mult, by: player.name, undone: false };
    const conc = state(code).concentration[t.tokenId];
    if (amount > 0 && conc) {
      if (after.max > 0 && after.hp <= 0) {
        entry.conc = conc;
        setConcentration(code, t.tokenId, null);
        t.applied.droppedConcentration = true;
      } else if (settings(code).concentration) {
        entry.check = true;
      }
    }
    mutate(code, (s) => {
      s.undo.push(entry);
      if (s.undo.length > LIMITS.undo) s.undo.splice(0, s.undo.length - LIMITS.undo);
    });
    return entry;
  }

  /** Concentration check card for a damaged concentrating creature. */
  function concentrationCheck(code, player, msg, t) {
    const token = tokensState(code)[t.tokenId];
    if (!token) return;
    const conc = state(code).concentration[t.tokenId];
    const amount = t.applied.amount;
    const card = {
      kind: 'concentration',
      title: conc?.spell ? `Concentration: ${conc.spell}` : 'Concentration',
      ability: 'con',
      secret: !!msg.card.secret,
      source: null,
      targets: [{ ...targetEntry(code, token), dc: concentrationDC(amount), damage: amount, save: null }],
    };
    card.conditions = automation(code);
    previewSave(code, card, card.targets[0]);
    // Spell names of NPCs are the GM's business: players only see "Concentration".
    if (card.targets[0].npc) card.title = 'Concentration';
    const gmName = conc?.spell ? `Concentration: ${conc.spell}` : 'Concentration';
    const res = postCard(code, player, { ...card, gmTitle: gmName }, 'Concentration check');
    if (!card.secret) promptOwners(code, res.messageId, card);
  }

  function damageHandler({ room, player, data }, all) {
    const code = room.code;
    requireEnabled(code);
    if (!services.tokenstatus?.adjust) throw new UserError('Hit points are not available', 503);
    const msg = loadCard(code, data.messageId, ['attack', 'save']);
    if (!permsFor(msg.card, player).apply) throw new UserError('Only the GM can apply this damage', 403);
    const mult = data.mult === undefined ? 1 : Number(data.mult);
    if (!MULTIPLIERS.includes(mult)) throw new UserError('Unknown damage multiplier');
    let list;
    if (all) {
      const visible = new Set(cardView(msg, player)?.card.targets.map((t) => t.tokenId) ?? []);
      list = msg.card.targets.filter(
        (t) => visible.has(t.tokenId) && !(t.applied && !t.applied.undone) && tokensState(code)[t.tokenId] && !(msg.card.kind === 'attack' && t.hit === null)
      );
      if (!list.length) throw new UserError('Nothing left to apply');
    } else list = [cardTarget(msg, player, data.tokenId)];
    const entries = list.map((t) => applyTo(code, msg, t, mult, player));
    saveCard(code, msg);
    list.forEach((t, i) => entries[i].check && concentrationCheck(code, player, msg, t));
    scheduleBroadcast(code);
    return { applied: list.map((t) => ({ tokenId: t.tokenId, amount: t.applied.amount })), message: ackView(code, msg, player) };
  }
  rooms.on('combat:apply', { rate: 10 }, (args) => damageHandler(args, false));
  rooms.on('combat:applyAll', { rate: 4 }, (args) => damageHandler(args, true));

  rooms.on('combat:undo', { rate: 4 }, ({ room, player }) => {
    const code = room.code;
    const list = state(code).undo;
    let idx = -1;
    for (let i = list.length - 1; i >= 0; i--) {
      if (isGM(player) || list[i].by === player.id) {
        idx = i;
        break;
      }
    }
    if (idx < 0) throw new UserError('Nothing to undo');
    const entry = list[idx];
    mutate(code, (s) => {
      s.undo = s.undo.filter((u) => u.id !== entry.id);
    });
    const token = tokensState(code)[entry.tokenId];
    if (token && services.tokenstatus) {
      const cur = services.tokenstatus.get(code, entry.tokenId) ?? { hp: 0, temp: 0, max: 0 };
      services.tokenstatus.set(code, entry.tokenId, { hp: (cur.hp ?? 0) + entry.hpLost, temp: (cur.temp ?? 0) + entry.tempLost });
      if (entry.conc && !state(code).concentration[entry.tokenId]) setConcentration(code, entry.tokenId, entry.conc.spell);
    }
    const msg = services.chat?.getCard?.(code, entry.msgId);
    let name = 'a creature';
    const t = msg?.card?.targets?.find((x) => x.tokenId === entry.tokenId);
    if (t?.applied) {
      t.applied.undone = true;
      name = t.name;
      saveCard(code, msg);
    }
    scheduleBroadcast(code);
    const amount = entry.hpLost + entry.tempLost;
    return { undone: { tokenId: entry.tokenId, amount, name: token && canSee(code, token, player) ? name : 'a creature' } };
  });

  rooms.on('combat:concentrate', { rate: 6 }, ({ room, player, data }) => {
    const token = findToken(room.code, data.tokenId, player);
    if (!controls(room.code, player, token)) throw new UserError('You do not control that token', 403);
    const spell = data.spell === null || data.spell === undefined || data.spell === '' ? null : validate.cleanString(data.spell, { max: LIMITS.label, field: 'spell' });
    setConcentration(room.code, token.id, spell === null ? null : spell);
    return { tokenId: token.id, spell };
  });

  // F-067: who frightened / charmed a creature (and, GM only, whether the fear's source is in sight).
  rooms.on('combat:conditionSource', { rate: 6 }, ({ room, player, data }) => {
    const code = room.code;
    const token = findToken(code, data.tokenId, player);
    if (!controls(code, player, token)) throw new UserError('You do not control that token', 403);
    const cond = data.condition;
    if (!FEAR_CHARM.includes(cond)) throw new UserError('Only frightened and charmed have a source');
    if (!statusOf(code, token.id).conds.has(cond)) throw new UserError(`${token.name} is not ${cond}`);
    let sourceId;
    if (data.sourceId !== undefined) {
      if (data.sourceId === null || data.sourceId === '') sourceId = null;
      else {
        const src = findToken(code, data.sourceId, player, 'source');
        if (src.id === token.id || src.mapId !== token.mapId) throw new UserError('Pick another creature on this scene');
        sourceId = src.id;
      }
    }
    let inSight;
    if (data.inSight !== undefined) {
      if (!isGM(player)) throw new UserError('Only the GM decides whether the source is in sight', 403);
      if (cond !== 'frightened') throw new UserError('Only fear depends on sight');
      inSight = data.inSight === null ? null : validate.bool(data.inSight);
    }
    mutate(code, (s) => {
      const rec = (s.sources[token.id] ??= {});
      const entry = (rec[cond] ??= { sourceId: null });
      if (sourceId !== undefined) entry.sourceId = sourceId;
      if (inSight !== undefined) {
        if (inSight === null) delete entry.inSight;
        else entry.inSight = inSight;
      }
    });
    scheduleBroadcast(code);
    return { tokenId: token.id, effects: effectsView(code, player)[token.id] ?? {} };
  });

  rooms.onSync(({ socket, room, player }) => socket.emit('combat:state', viewState(room.code, player)));
  rooms.onLeave(({ room, player }) => {
    if (roomTargets(room.code).delete(player.id)) scheduleBroadcast(room.code);
  });

  // ------------------------------------------------------------- domain events
  events.on('room:deleted', ({ roomCode }) => {
    targets.delete(roomCode);
    pending.delete(roomCode);
  });
  events.on('token:removed', ({ roomCode, tokenId }) => {
    let changed = false;
    for (const [pid, t] of roomTargets(roomCode)) {
      if (t.sourceId === tokenId) t.sourceId = null;
      const before = t.ids.length;
      t.ids = t.ids.filter((id) => id !== tokenId);
      if (t.ids.length !== before) changed = true;
      if (!t.ids.length) roomTargets(roomCode).delete(pid);
    }
    if (state(roomCode).concentration[tokenId]) {
      mutate(roomCode, (s) => delete s.concentration[tokenId]);
      changed = true;
    }
    const sources = state(roomCode).sources;
    if (sources[tokenId] || Object.values(sources).some((r) => FEAR_CHARM.some((c) => r[c]?.sourceId === tokenId))) {
      mutate(roomCode, (s) => {
        delete s.sources[tokenId];
        for (const r of Object.values(s.sources)) for (const c of FEAR_CHARM) if (r[c]?.sourceId === tokenId) r[c].sourceId = null;
      });
      changed = true;
    }
    if (changed) scheduleBroadcast(roomCode);
  });

  // F-067: drop fear / charm sources with their condition; exhaustion 4+ (5.1) caps HP at half the maximum.
  events.on('tokenstatus:changed', ({ roomCode, tokenId, status }) => {
    if (!rooms.getRoom(roomCode) && !rooms.getState(roomCode, NS, null)) return;
    const conds = condSet(status?.conditions);
    const rec = state(roomCode).sources[tokenId];
    if (rec && FEAR_CHARM.some((c) => rec[c] && !conds.has(c))) {
      mutate(roomCode, (s) => {
        const r = s.sources[tokenId];
        if (!r) return;
        for (const c of FEAR_CHARM) if (r[c] && !conds.has(c)) delete r[c];
        if (!Object.keys(r).length) delete s.sources[tokenId];
      });
      scheduleBroadcast(roomCode);
    }
    const cfg = settings(roomCode);
    if (cfg.conditions !== 'auto' || !status || !(status.max > 0)) return;
    const cap = effectiveMaxHp(status.max, status.exhaustion, cfg.exhaustionRules);
    if (cap < status.max && status.hp > cap && services.tokenstatus?.set) services.tokenstatus.set(roomCode, tokenId, { hp: cap });
  });
  events.on('token:visibility', ({ roomCode }) => scheduleBroadcast(roomCode));
  events.on('fog:changed', ({ roomCode } = {}) => roomCode && scheduleBroadcast(roomCode));

  /**
   * F-068: extra damage dice on an attack card target that was hit (Sneak Attack, Divine
   * Smite...). Doubled on a critical hit. Folded into the row's damage; if the damage was
   * already applied, the extra is applied at once (with the row's multiplier) and can be
   * undone like any application. Trusted: the caller checks eligibility.
   * -> { roll, total, applied: amount | null }
   */
  function addDamage(code, player, messageId, tokenId, { expr, label, type = '' }) {
    const msg = loadCard(code, messageId, ['attack']);
    const t = msg.card.targets.find((x) => x.tokenId === tokenId);
    if (!t) throw new UserError('Token not found', 404);
    if (t.hit !== true) throw new UserError('Only a hit takes extra damage');
    const clean = cleanDamage(expr, 'extra damage');
    if (!clean) throw new UserError('Nothing to roll');
    const r = roll(t.crit ? critExpression(clean) : clean);
    const name = String(label ?? 'Extra').slice(0, 40);
    t.extra = [...(t.extra ?? []), { label: name, total: r.total, text: r.text, type: String(type ?? '').slice(0, 20) }].slice(-8);
    const base = t.damage ?? { expression: '', total: 0, text: '', terms: [], crit: null };
    t.damage = { ...base, total: (base.total ?? 0) + r.total, text: `${base.text ? `${base.text} + ` : ''}${name}: ${r.text}`.slice(0, 600) };
    let applied = null;
    if (t.applied && !t.applied.undone && tokensState(code)[t.tokenId] && services.tokenstatus?.adjust) {
      const amount = finalDamage(r.total, { mult: t.applied.mult ?? 1 });
      const before = services.tokenstatus.get(code, t.tokenId) ?? { hp: 0, temp: 0 };
      const after = amount > 0 ? services.tokenstatus.adjust(code, t.tokenId, -amount) : before;
      mutate(code, (s) => {
        s.undo.push({
          id: crypto.randomUUID(),
          msgId: msg.id,
          tokenId: t.tokenId,
          hpLost: Math.max(0, (before.hp ?? 0) - (after.hp ?? 0)),
          tempLost: Math.max(0, (before.temp ?? 0) - (after.temp ?? 0)),
          by: player.id,
          at: Date.now(),
        });
        if (s.undo.length > LIMITS.undo) s.undo.splice(0, s.undo.length - LIMITS.undo);
      });
      t.applied.amount += amount;
      applied = amount;
    }
    saveCard(code, msg);
    if (applied === null) autoApply(code, player, msg.id, t.tokenId);
    scheduleBroadcast(code);
    return { roll: r, total: r.total, applied };
  }

  services.combat = {
    addDamage,
    /** F-068: the stored card (full, trusted callers only) or null. */
    card: (code, messageId) => {
      const msg = services.chat?.getCard?.(code, Number(messageId));
      return msg?.card?.type === CARD ? structuredClone(msg) : null;
    },
    /** F-068: may `player` see this card and this target on it? */
    canSeeTarget: (code, messageId, tokenId, player) => {
      const msg = services.chat?.getCard?.(code, Number(messageId));
      if (!msg || msg.card?.type !== CARD) return false;
      const view = cardView(msg, player);
      return !!view?.card.targets.some((x) => x.tokenId === tokenId);
    },
    distanceFt: (code, a, b) => distanceFt(code, a, b),
    /** F-022 macros (@target.ac): does `player` know this token's AC? (the card rule, fail closed) */
    knowsAc: (code, tokenId, player) => {
      const token = tokensState(code)[tokenId];
      return !!token && !!player && canSee(code, token, player) && knowsAc(code, token, player);
    },
    settings,
    concentration: (code) => structuredClone(state(code).concentration),
    targetsOf: (code, playerId) => structuredClone(roomTargets(code).get(playerId) ?? null),
    // F-067 condition rules for other modules (F-068 features, F-070 turn helper): no second copy of the rules.
    conditions: {
      canAct: (code, tokenId) => {
        const s = statusOf(code, tokenId);
        return canAct(s.conds, s.exhaustion);
      },
      speed: (code, tokenId, base) => {
        const s = statusOf(code, tokenId);
        return speedFor(base, s.conds, s.exhaustion, settings(code).exhaustionRules);
      },
      attack: (code, attackerId, targetId, attack = {}) => {
        const tokens = tokensState(code);
        if (!tokens[attackerId] || !tokens[targetId]) return null;
        const eff = attackRulesFor(code, tokens[attackerId], tokens[targetId], attack);
        return { ...eff, ...combineMode(attack.mode ?? 'normal', eff.reasons) };
      },
    },
  };

  // F-067: condition effects on sheet rolls (sheets:roll asks every adjuster; first answer wins).
  const CHECK_KINDS = new Set(['ability', 'skill', 'init']);
  const ATTACK_KINDS = new Set(['attack', 'spellattack']);
  (services.rollAdjusters ??= []).push((code, { sheet, kind, key, mode, player }) => {
    const auto = automation(code);
    if (!auto || !sheet?.data) return null;
    const conds = condSet(sheet.data.conditions);
    const exhaustion = sheet.data.exhaustion ?? 0;
    const version = settings(code).exhaustionRules;
    const tokens = tokensState(code);
    const linked = (services.sheetlink?.tokensOf?.(code, sheet.id) ?? []).map((id) => tokens[id]).filter(Boolean);
    const fear = linked.map((t) => fearInSight(code, t)).find((v) => v !== null) ?? null;
    let eff;
    if (CHECK_KINDS.has(kind)) eff = checkEffects({ conds, exhaustion, frightenedInSight: fear, version });
    else if (kind === 'save') eff = saveEffects({ conds, exhaustion, ability: key, version });
    else if (kind === 'deathsave') eff = saveEffects({ conds, exhaustion, ability: null, version });
    else if (ATTACK_KINDS.has(kind)) {
      // No target here: only the roller's own conditions (blocks become a warning).
      const a = attackEffects({ attacker: { conds, exhaustion }, frightenedInSight: fear, version });
      eff = { reasons: a.reasons.filter((r) => r.about === 'attacker'), penalty: a.penalty };
    } else return null;
    // F-070 effect sources (Dodge): saves of the sheet's tokens; attacks against every current target.
    const extra = [];
    if (kind === 'save' && linked.length) extra.push(...extraReasons(code, { roll: 'save', target: linked[0], ability: key }));
    else if (ATTACK_KINDS.has(kind) && player) {
      const mine = roomTargets(code).get(player.id);
      const attackerTok = (mine?.sourceId && tokens[mine.sourceId]) || linked[0] || null;
      const per = (mine?.ids ?? []).map((id) => tokens[id]).filter(Boolean).map((target) => extraReasons(code, { roll: 'attack', attacker: attackerTok, target }));
      if (per.length) extra.push(...per[0].filter((r) => per.every((list) => list.some((x) => x.text === r.text && x.effect === r.effect))));
    }
    if (extra.length) eff = { ...eff, reasons: [...eff.reasons, ...extra] };
    if (!eff.reasons.length) return null;
    const c = combineMode(mode, eff.reasons);
    // Leak-safe wording: name the conditions only for a player's own character whose tokens
    // every player can see; otherwise the chat line just says "conditions".
    const room = rooms.getRoom(code);
    const owner = sheet.ownerId ? room?.players.get(sheet.ownerId) : null;
    const others = [...(room?.players.values() ?? [])].filter((p) => !isGM(p) && !rooms.isSpectator?.(p));
    const named = !!owner && !isGM(owner) && linked.every((t) => others.every((p) => canSee(code, t, p)));
    const shown = named ? eff.reasons : [...new Set(eff.reasons.map((r) => r.effect))].map((effect) => ({ effect, text: 'conditions' }));
    const text = describeReasons(shown, { cancelled: c.cancelled }).join('; ');
    if (auto === 'suggest') return { mode, bonus: 0, note: `suggested ${c.mode === 'normal' ? 'normal roll' : c.mode === 'adv' ? 'advantage' : 'disadvantage'} (${text})` };
    return { mode: c.mode, bonus: eff.penalty ?? 0, note: text, autoFail: !!eff.autoFail };
  });

  // ------------------------------------------------------------- backup
  services.backup?.register?.(NS, {
    version: 2, // v2 (F-067): settings.conditions / exhaustionRules, fear & charm sources
    order: 72, // after tokens (20) and initiative (70)
    export({ code, rooms: r }) {
      const s = r.getState(code, NS, null);
      if (!s) return null;
      const conc = Object.entries(s.concentration ?? {}).map(([tokenId, c]) => ({ tokenId, spell: c?.spell ?? '' }));
      const sources = [];
      for (const [tokenId, rec] of Object.entries(s.sources ?? {})) {
        for (const condition of FEAR_CHARM) {
          if (!rec?.[condition]) continue;
          const e = { tokenId, condition, sourceId: rec[condition].sourceId ?? null };
          if (typeof rec[condition].inSight === 'boolean') e.inSight = rec[condition].inSight;
          sources.push(e);
        }
      }
      return { settings: { ...DEFAULT_SETTINGS, ...s.settings }, concentration: conc, sources };
    },
    import({ code, rooms: r, warn }, data, ids) {
      if (!data || typeof data !== 'object') return;
      const out = { settings: { ...DEFAULT_SETTINGS }, concentration: {}, undo: [], sources: {} };
      const st = data.settings && typeof data.settings === 'object' ? data.settings : {};
      for (const k of Object.keys(DEFAULT_SETTINGS)) {
        if (ENUM_SETTINGS[k]) {
          if (ENUM_SETTINGS[k].includes(st[k])) out.settings[k] = st[k];
        } else if (typeof st[k] === 'boolean') out.settings[k] = st[k];
      }
      for (const e of Array.isArray(data.sources) ? data.sources.slice(0, 1000) : []) {
        const tokenId = e && typeof e.tokenId === 'string' ? ids.get('token', e.tokenId) : null;
        if (!tokenId || !FEAR_CHARM.includes(e.condition)) continue;
        const sourceId = typeof e.sourceId === 'string' ? (ids.get('token', e.sourceId) ?? null) : null;
        const entry = { sourceId };
        if (e.condition === 'frightened' && typeof e.inSight === 'boolean') entry.inSight = e.inSight;
        (out.sources[tokenId] ??= {})[e.condition] = entry;
      }
      const list = Array.isArray(data.concentration) ? data.concentration.slice(0, 500) : [];
      let skipped = 0;
      for (const c of list) {
        const tokenId = c && typeof c.tokenId === 'string' ? ids.get('token', c.tokenId) : null;
        if (!tokenId) {
          skipped++;
          continue;
        }
        out.concentration[tokenId] = { spell: typeof c.spell === 'string' ? c.spell.slice(0, LIMITS.label) : '', at: Date.now() };
      }
      if (skipped) warn(`combat: skipped ${skipped} concentration record(s) for missing tokens`);
      r.setState(code, NS, out);
    },
  });
}
