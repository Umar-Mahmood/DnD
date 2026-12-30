// SRD class features automation (F-068): one-click class features with the
// server deciding uses, eligibility and the dice. Pure rules (catalogue,
// numbers, checks) are in public/js/modules/features-rules.js.
//
// It builds on other modules only through services:
//   - sheets (F-063/F-033): resource trackers (`resources[].key`), slots, HP, rests
//     (domain event 'sheet:rest'); changes go through services.sheets.update.
//   - combat (F-031/F-067): attack cards. Hit-based features (Sneak Attack, Divine
//     Smite, Stunning Strike, Colossus Slayer, Divine Strike, Dark One's Blessing)
//     name a card + target row; extra dice go through services.combat.addDamage.
//     Ongoing effects answer services.combatHooks (attack / save / defenses):
//     Rage damage + B/P/S resistance + STR save advantage, Reckless Attack,
//     Patient Defense (dodging), Sacred Weapon, Hunter's Mark, Improved Divine
//     Smite, Brutal Critical, Improved Critical (crit range), Danger Sense.
//     Saves (Turn Undead, Stunning Strike) and unarmed strikes (Martial Arts,
//     Flurry of Blows) are combat:save / combat:attack invocations, so cards,
//     prompts, redaction and undo stay combat's.
//   - services.rollAdjusters: sheet rolls (Rage STR checks/saves, Danger Sense,
//     Feral Instinct, dodging DEX saves, an armed Bardic Inspiration die).
//   - spells: services.features.castPlan (rage blocks casting; Metamagic costs;
//     Agonizing Blast, Disciple of Life, Empowered Evocation modifiers), the
//     'spell:cast' event (Hunter's Mark target).
//   - services.turnhelper (F-070), when present: featureUsed(code, { tokenId, sheetId,
//     feature, slot, effect }) marks the action / bonus action / reaction (it may
//     throw a UserError when that slot is spent; then nothing is spent here).
//   - initiative: turn keys (`round:turnId`) for once-per-turn features; the start of
//     a creature's own turn ends its Reckless Attack / dodge and checks its rage.
//
// State (rooms ns "features"): { sheets: { [sheetId]: {
//     rage?: { on, round, at, frenzy, attacked, hurt, turn }, reckless?: { key, at }, dodge?: { key, at },
//     sacred?: { round, at, bonus }, inspiration?: { die, from, fromName, at, armed },
//     mark?: { tokenId }, wildShape?: { beastId, name, hp, ac, prevAc, prevTemp, at },
//     once?: { [featureId]: turnKey }, fontSlots?: { [level]: n }, metamagic?: [ids], invocations?: [ids], pact? } } }
//
// Socket events:
//   features:use    { sheetId, feature, tokenId?, targetIds?, messageId?, targetId?, ...options } -> { messageId?, ... }
//   features:config { sheetId, metamagic?: [ids], invocations?: [ids], pact?: '' | chain | blade | tome }
//   features:get    { sheetId } -> { state }
// Server -> client: features:state { sheetId, state } to the sheet's editors (owner + GMs).
// Chat card type 'feature': the actor is redacted like combat cards (snapshot `seen`),
// target names likewise; the card never carries HP or stat blocks.

import {
  CARD,
  NS,
  EXTRA_ACTIONS,
  FEATURES,
  classLevels,
  featureById,
  hasFeature,
  resourceOf,
  rageDamage,
  sneakAttackDice,
  martialArtsDie,
  bardicDie,
  brutalCriticalDice,
  divineStrikeDice,
  championCritRange,
  secondWindHeal,
  recoveryBudget,
  discipleOfLifeBonus,
  destroyUndeadCR,
  wildShapeLimits,
  smiteDice,
  featureDC,
  unarmedToHit,
  unarmedMod,
  spendOps,
  recoveryOps,
  slotSpendOps,
  lowestSlot,
  fontOps,
  weaponFacts,
  sneakAttackCheck,
  meleeHitCheck,
  isUndeadOrFiend,
  isUndead,
  wildShapeCheck,
  preserveLifeCheck,
  rollReasons,
  DANGER_SENSE_OFF,
  rageShouldEnd,
  checkMetamagic,
  checkInvocations,
  metamagicById,
  metamagicCost,
  invocationById,
  PACT_BOONS,
  layOnHandsPool,
  preserveLifePool,
} from '../../../public/js/modules/features-rules.js';
import { abilityMod } from '../../../public/js/modules/sheets-rules.js';
import { featureAction } from '../../../public/js/modules/turnhelper-logic.js';
import { classifyAttack, canAct, condSet } from '../../../public/js/modules/conditions-rules.js';

export const order = 168; // after sheets, sheetlink (130), combat (160), spells (165); services looked up lazily

const ACTIVE_LAYERS = new Set(['tokens', 'gm']);
const MINUTE_MS = 60_000;
const INSPIRATION_MS = 10 * MINUTE_MS;
const CARD_MAX_AGE_MS = 10 * MINUTE_MS;
const D20_KINDS = new Set(['ability', 'save', 'skill', 'init', 'attack', 'spellattack']);
const ABILITIES = ['str', 'dex', 'con', 'int', 'wis', 'cha'];

export function register({ rooms, services, events, validate, UserError, log }) {
  const isGM = (p) => rooms.isGM(p);
  const tokensState = (code) => rooms.getState(code, 'tokens', null) ?? {};
  const canSee = (code, token, player) => services.tokens?.canSee?.(code, token, player) ?? true;
  const sheetOf = (code, tokenId) => services.sheetlink?.sheetOf?.(code, tokenId) ?? null;
  const tokensOfSheet = (code, sheetId) => services.sheetlink?.tokensOf?.(code, sheetId) ?? [];
  const sheetData = (code, sheetId) => (sheetId ? (services.sheets?.get(code, sheetId)?.data ?? null) : null);
  const ruled = (fn) => {
    try {
      return fn();
    } catch (err) {
      if (err instanceof UserError) throw err;
      throw new UserError(err.message);
    }
  };

  // ------------------------------------------------------------- state
  const all = (code) => rooms.getState(code, NS, null)?.sheets ?? {};
  const fsOf = (code, sheetId) => all(code)[sheetId] ?? {};
  function edit(code, sheetId, fn) {
    rooms.mutate(code, NS, { sheets: {} }, (s) => {
      s.sheets ??= {};
      const e = (s.sheets[sheetId] ??= {});
      fn(e);
      for (const k of Object.keys(e)) if (e[k] === undefined || e[k] === null) delete e[k];
      if (!Object.keys(e).length) delete s.sheets[sheetId];
    });
    sendState(code, sheetId);
  }

  /** What the sheet's editors see (everything here is theirs). */
  const publicState = (code, sheetId) => {
    const e = fsOf(code, sheetId);
    const out = structuredClone(e);
    if (out.inspiration && Date.now() - out.inspiration.at > INSPIRATION_MS) delete out.inspiration;
    if (out.reckless && !recklessActive(code, e)) delete out.reckless;
    if (out.dodge && !dodgeActive(code, e)) delete out.dodge;
    if (out.sacred && !minuteActive(code, e.sacred)) delete out.sacred;
    delete out.once;
    out.turn = turnKey(code);
    return out;
  };
  function sendState(code, sheetId) {
    const room = rooms.getRoom(code);
    if (!room || !services.sheets) return;
    for (const p of room.players.values()) {
      if (services.sheets.canEdit(code, sheetId, p)) rooms.emitToPlayer(code, p.id, 'features:state', { sheetId, state: publicState(code, sheetId) });
    }
  }

  // ------------------------------------------------------------- turns
  const initiative = (code) => services.initiative?.state?.(code) ?? null;
  /** Once-per-turn key: the initiative turn, or a 6-second window outside combat. */
  function turnKey(code) {
    const st = initiative(code);
    if (st?.active && st.turnId) return `${st.round}:${st.turnId}`;
    return `t${Math.floor(Date.now() / 6000)}`;
  }
  const inCombat = (code) => !!initiative(code)?.active;
  const round = (code) => (inCombat(code) ? (initiative(code).round ?? 0) : null);
  /** 1-minute effects: 10 rounds when started in combat, else 60 s. */
  function minuteActive(code, e) {
    if (!e) return false;
    if (e.round !== null && e.round !== undefined && inCombat(code)) return round(code) < e.round + 10;
    return Date.now() - e.at < MINUTE_MS;
  }
  // Reckless / dodge last until the creature's next turn: cleared when it starts (see initiative listener).
  const recklessActive = (code, e) => !!e.reckless && (inCombat(code) ? true : Date.now() - e.reckless.at < MINUTE_MS);
  const recklessThisTurn = (code, e) => !!e.reckless && e.reckless.key === turnKey(code);
  const dodgeActive = (code, e) => !!e.dodge && (inCombat(code) ? true : Date.now() - e.dodge.at < MINUTE_MS);
  const raging = (code, sheetId) => !!fsOf(code, sheetId).rage?.on;

  // ------------------------------------------------------------- cards
  /** Non-GM players who may know about the actor (snapshot). */
  function actorSeen(code, sheet) {
    const room = rooms.getRoom(code);
    if (!room) return [];
    const linked = tokensOfSheet(code, sheet.id).map((id) => tokensState(code)[id]).filter(Boolean);
    return [...room.players.values()]
      .filter((p) => !isGM(p))
      .filter((p) => p.id === sheet.ownerId || (linked.length ? linked.some((t) => canSee(code, t, p)) : services.sheets.canView(code, sheet.id, p)))
      .map((p) => p.id);
  }
  function tokenSeen(code, token) {
    const room = rooms.getRoom(code);
    if (!room || !token) return [];
    return [...room.players.values()].filter((p) => !isGM(p) && canSee(code, token, p)).map((p) => p.id);
  }
  function cardView(msg, viewer) {
    const c = msg.card;
    if (!c || c.type !== CARD) return null;
    if (viewer && isGM(viewer)) return msg;
    const vid = viewer?.id ?? null;
    if (!vid || (!c.seen.includes(vid) && c.by !== vid)) return null;
    const targets = (c.targets ?? []).map((t) => (t.seen.includes(vid) || t.ownerId === vid ? { name: t.name } : { name: 'a creature' }));
    return { ...msg, card: { type: CARD, v: c.v, feature: c.feature, title: c.title, actor: c.actor, lines: c.lines, rolls: c.rolls, targets, combat: c.combat ?? null } };
  }
  services.chat?.registerCard?.(CARD, cardView);

  function postCard(code, author, sheet, { feature, title, lines = [], rolls = [], targets = [], combat = null }) {
    if (!services.chat?.post) return null;
    const card = {
      type: CARD,
      v: 1,
      by: author?.id ?? null,
      sheetId: sheet.id,
      feature,
      title: String(title).slice(0, 80),
      actor: sheet.data.name,
      seen: actorSeen(code, sheet),
      lines: lines.filter(Boolean).map((l) => String(l).slice(0, 240)).slice(0, 8),
      rolls: rolls.slice(0, 6).map((r) => ({ label: String(r.label).slice(0, 60), roll: r.roll })),
      targets: targets.slice(0, 12).map((t) => ({ name: t.name, ownerId: t.ownerId ?? null, seen: tokenSeen(code, t) })),
      combat,
    };
    const msg = services.chat.post(code, { kind: 'card', author, text: `${sheet.data.name}: ${card.title}`, card });
    return msg.id;
  }
  /** Author for automatic events: the sheet's owner, else a GM. */
  function authorFor(code, sheet) {
    const room = rooms.getRoom(code);
    return room?.players.get(sheet.ownerId) ?? [...(room?.players.values() ?? [])].find((p) => isGM(p)) ?? null;
  }

  // ------------------------------------------------------------- helpers
  const roll = (expr) => {
    if (!services.dice) throw new UserError('Dice are not available', 503);
    return services.dice.roll(expr);
  };
  const update = (code, sheetId, ops) => (ops.length ? services.sheets.update(code, sheetId, ops) : null);

  function requireSheet(code, player, id) {
    const sheetId = validate.cleanId(id, 'sheet');
    const sheet = services.sheets?.get(code, sheetId);
    if (!sheet) throw new UserError('That character sheet no longer exists', 404);
    if (!services.sheets.canEdit(code, sheetId, player)) throw new UserError('Only the owner or the GM can use this character’s features', 403);
    return sheet;
  }

  /** The sheet's linked token the player acts with (explicit, else the first on their scene). */
  function actingToken(code, player, sheet, tokenId) {
    const linked = tokensOfSheet(code, sheet.id);
    const tokens = tokensState(code);
    if (tokenId) {
      const id = validate.cleanId(tokenId, 'token');
      if (!linked.includes(id) || !tokens[id]) throw new UserError('That token is not linked to this sheet');
      return tokens[id];
    }
    const scene = services.maps?.viewOf?.(code, player) ?? null;
    return linked.map((id) => tokens[id]).find((t) => t && (!scene || t.mapId === scene)) ?? linked.map((id) => tokens[id]).find(Boolean) ?? null;
  }

  /** Target tokens: explicit ids, else my combat targets. Visible to me; same scene as `from` when given. */
  function targetTokens(code, player, ids, from = null) {
    const list = Array.isArray(ids) ? ids : (services.combat?.targetsOf?.(code, player.id)?.ids ?? []);
    if (list.length > 30) throw new UserError('At most 30 targets');
    const tokens = tokensState(code);
    const out = [];
    for (const raw of list) {
      const t = tokens[validate.cleanId(raw, 'target')];
      if (!t || !canSee(code, t, player)) throw new UserError('Target not found', 404);
      if (from && t.mapId !== from.mapId) throw new UserError('Targets must be on the same scene');
      if (!out.includes(t)) out.push(t);
    }
    return out;
  }
  const distance = (code, a, b) => (a && b ? (services.combat?.distanceFt?.(code, a, b) ?? null) : null);
  function inRange(code, a, b, ft, what) {
    const dist = distance(code, a, b);
    if (dist !== null && dist > ft) throw new UserError(`${what} is out of range (${ft} ft)`);
  }

  /** F-067: a character who can't act can't use actions, bonus actions or reactions. */
  function requireAble(code, sheet, token, f) {
    if (!f || !['action', 'bonus', 'reaction'].includes(f.slot)) return;
    const able = token && services.combat?.conditions ? services.combat.conditions.canAct(code, token.id) : canAct(sheet.data.conditions, sheet.data.exhaustion);
    if (!able.actions) throw new UserError(`${sheet.data.name || 'This character'} can’t act right now (${able.reasons.join(', ')})`);
  }

  /**
   * F-070 action economy. When the turn helper runs and it is this token's turn (or, for a
   * reaction, the token is in the initiative order), the use is marked there first:
   * turnhelper:feature for the class actions it knows (it also spends their resource and
   * applies Dodge / Dash / Action Surge), turnhelper:use for any other action / bonus
   * action / reaction. Its refusals (slot already used) stop the feature before anything is
   * spent here. Outside its turn, or without the turn helper, nothing is marked.
   * -> true when the turn helper spent the feature's resource (the caller must not spend it again).
   */
  // The turn helper's ids for our features (the same resource, slot and cost).
  const TH_IDS = { 'flurry-of-blows': 'flurry', 'turn-undead': 'channel-divinity', 'turn-the-unholy': 'channel-divinity', 'sacred-weapon': 'channel-divinity', 'preserve-life': 'channel-divinity' };
  /**
   * Marks the action economy in the turn helper (F-070) when it runs and this is the token's turn
   * (reactions: any combatant). Class actions it knows go through turnhelper:feature, which also
   * spends the use: returns true then, and the caller must not spend it again. Cunning Action goes
   * through turnhelper:act (Disengage stops opportunity-attack prompts; Hide rolls Stealth there):
   * returns 'acted'. Refusals (no bonus action left...) throw before anything is spent.
   */
  async function economy(ctx, effect = null) {
    const { code, room, player, token, f } = ctx;
    if (!f || !['action', 'bonus', 'reaction', 'free'].includes(f.slot) || !token || !services.turnhelper?.state || !rooms.hasHandler('turnhelper:use')) return false;
    const th = services.turnhelper.state(code);
    const init = initiative(code);
    const myTurn = !!init?.active && th?.turn?.tokenId === token.id;
    const combatant = !!init?.active && (init.entries ?? []).some((e) => e.tokenId === token.id);
    if (!(f.slot === 'reaction' ? combatant : myTurn)) return false;
    if (f.id === 'cunning-action' && rooms.hasHandler('turnhelper:act')) {
      await rooms.invoke('turnhelper:act', room, player, { tokenId: token.id, action: effect, bonus: true });
      return 'acted';
    }
    const thId = TH_IDS[f.id] ?? f.id;
    const known = featureAction(thId);
    const tracked = !known?.cost || !!resourceOf(ctx.sheet.data, known.key); // level-20 rage has no tracker
    if (known && tracked && known.slot === f.slot && known.key === f.resource && known.cost === (f.cost ?? 0) && (known.effect ?? null) === effect) {
      await rooms.invoke('turnhelper:feature', room, player, { tokenId: token.id, id: thId });
      return !!known.cost;
    }
    if (f.slot === 'free') return false; // nothing to mark
    await rooms.invoke('turnhelper:use', room, player, { tokenId: token.id, slot: f.slot, used: true });
    return false;
  }
  /** economy(), then spend `ops` unless the turn helper already spent the resource. */
  async function spendWith(ctx, ops, effect = null, extra = []) {
    const spent = await economy(ctx, effect);
    update(ctx.code, ctx.sheet.id, [...(spent ? [] : ops), ...extra]);
  }

  const onceUsed = (code, sheetId, id) => fsOf(code, sheetId).once?.[id] === turnKey(code);
  const markOnce = (code, sheetId, id) =>
    edit(code, sheetId, (e) => {
      e.once = { ...(e.once ?? {}), [id]: turnKey(code) };
    });

  function heal(code, sheet, amount) {
    const d = services.sheets.get(code, sheet.id).data;
    const hp = Math.min(d.hpMax, Math.max(0, d.hp) + Math.max(0, amount));
    update(code, sheet.id, [{ op: 'set', path: ['hp'], value: hp }]);
    return hp - Math.max(0, d.hp);
  }

  // ------------------------------------------------------------- hit-based features
  /**
   * The attack card row a hit-based feature is used on: the card must be mine (or I am the GM),
   * made by a token linked to this sheet, recent, and the target must be one I can see on it.
   */
  function hitContext(code, player, sheet, data) {
    if (!services.combat?.card) throw new UserError('Combat automation is not available', 503);
    const messageId = validate.clampInt(data.messageId, 1, Number.MAX_SAFE_INTEGER, { field: 'card' });
    const targetId = validate.cleanId(data.targetId, 'target');
    const msg = services.combat.card(code, messageId);
    if (!msg || msg.card.kind !== 'attack' || !services.combat.canSeeTarget(code, messageId, targetId, player)) throw new UserError('That attack is gone', 404);
    if (msg.card.by !== player.id && !isGM(player)) throw new UserError('Use it on your own attack', 403);
    const source = msg.card.source?.tokenId;
    if (!source || sheetOf(code, source) !== sheet.id) throw new UserError('That attack was not made by this character');
    if (Date.now() - (msg.ts ?? 0) > CARD_MAX_AGE_MS) throw new UserError('That attack is too old');
    const t = msg.card.targets.find((x) => x.tokenId === targetId);
    const w = msg.card.weapon ?? {};
    const row = w.kind === 'weapon' && w.id ? sheet.data.attacks.find((a) => a.id === w.id) : null;
    const unarmed = /unarmed strike/i.test(w.name ?? '');
    const ranged = classifyAttack({ range: w.range, kind: w.kind === 'spell' ? 'spell' : 'weapon', reach: w.reach }).ranged;
    let weapon = row ? weaponFacts(row, { ranged }) : { weapon: unarmed, finesse: false, ranged, melee: !ranged, str: unarmed };
    if (w.kind === 'spell' || (w.kind === 'custom' && !unarmed)) weapon = { weapon: false, finesse: false, ranged, melee: !ranged, str: false };
    const target = tokensState(code)[targetId] ?? null;
    return { msg, t, target, source: tokensState(code)[source] ?? null, weapon };
  }
  const usedOnRow = (t, label) => (t.extra ?? []).some((e) => e.label === label);
  /** Another creature on the target's side's enemies within 5 ft of the target, able to act (Sneak Attack). */
  function allyNextTo(code, attacker, target) {
    const isNpc = (tok) => !tok.ownerId || isGM(rooms.getRoom(code)?.players.get(tok.ownerId));
    const targetNpc = isNpc(target);
    for (const tok of Object.values(tokensState(code))) {
      if (tok.id === attacker?.id || tok.id === target.id || tok.mapId !== target.mapId || !ACTIVE_LAYERS.has(tok.layer ?? 'tokens')) continue;
      if (isNpc(tok) === targetNpc) continue; // same side as the target
      const st = services.tokenstatus?.get?.(code, tok.id);
      if (st && st.max > 0 && st.hp <= 0) continue;
      if (services.combat?.conditions && !services.combat.conditions.canAct(code, tok.id).actions) continue;
      const dist = distance(code, tok, target);
      if (dist !== null && dist <= 5) return true;
    }
    return false;
  }
  const typeOf = (code, token) => sheetData(code, token ? sheetOf(code, token.id) : null)?.species ?? '';

  // ------------------------------------------------------------- rage
  async function startRage(ctx) {
    const { code, room, player, sheet, lv } = ctx;
    if (raging(code, sheet.id)) return endRage(code, sheet, 'ended by choice', player);
    const ops = lv.levels.barbarian >= 20 ? [] : ruled(() => spendOps(sheet.data, 'rage', 1));
    await spendWith(ctx, ops);
    const frenzy = !!ctx.data.frenzy && hasFeature(sheet.data, 'frenzy', lv);
    edit(code, sheet.id, (e) => {
      e.rage = { on: true, round: round(code), at: Date.now(), frenzy, attacked: true, hurt: false, turn: turnKey(code) };
    });
    const conc = sheet.data.concentration;
    if (conc) rooms.invoke('spells:concentration', room, player, { sheetId: sheet.id, spell: null }).catch(() => {});
    const dmg = rageDamage(lv.levels.barbarian);
    return {
      messageId: postCard(code, player, sheet, {
        feature: 'rage',
        title: frenzy ? 'Rage (frenzy)' : 'Rage',
        lines: [
          `+${dmg} damage on melee weapon attacks with Strength; resistance to bludgeoning, piercing and slashing damage; advantage on Strength checks and saving throws.`,
          frenzy ? 'Frenzy: a melee weapon attack as a bonus action on each turn; one level of exhaustion when the rage ends.' : '',
          conc ? `Concentration on ${conc} ends (no spells while raging).` : '',
        ],
      }),
    };
  }
  function endRage(code, sheet, reason, author = null) {
    const rage = fsOf(code, sheet.id).rage;
    if (!rage?.on) throw new UserError('Not raging');
    edit(code, sheet.id, (e) => {
      delete e.rage;
    });
    const lines = [`The rage ends (${reason}).`];
    if (rage.frenzy) {
      const d = services.sheets.get(code, sheet.id)?.data;
      if (d) {
        update(code, sheet.id, [{ op: 'set', path: ['exhaustion'], value: Math.min(6, d.exhaustion + 1) }]);
        lines.push(`Frenzy: exhaustion is now ${Math.min(6, d.exhaustion + 1)}.`);
      }
    }
    return { messageId: postCard(code, author ?? authorFor(code, sheet), services.sheets.get(code, sheet.id) ?? sheet, { feature: 'rage-end', title: 'Rage ends', lines }) };
  }

  // ------------------------------------------------------------- handlers
  const H = {};

  H.rage = startRage;
  H['rage-end'] = (ctx) => endRage(ctx.code, ctx.sheet, 'ended by choice', ctx.player);

  H['reckless-attack'] = async (ctx) => {
    const { code, sheet, player } = ctx;
    await economy(ctx);
    edit(code, sheet.id, (e) => {
      e.reckless = { key: turnKey(code), at: Date.now() };
    });
    return { messageId: postCard(code, player, sheet, { feature: 'reckless-attack', title: 'Reckless Attack', lines: ['Advantage on melee weapon attacks using Strength this turn; attacks against them have advantage until their next turn.'] }) };
  };

  H['bardic-inspiration'] = async (ctx) => {
    const { code, sheet, player, lv, token } = ctx;
    const [target] = targetTokens(code, player, ctx.data.targetIds ?? (ctx.data.targetId ? [ctx.data.targetId] : undefined), token);
    if (!target) throw new UserError('Target the creature to inspire');
    const toSheet = sheetOf(code, target.id);
    if (!toSheet) throw new UserError('That creature has no linked character sheet');
    if (toSheet === sheet.id) throw new UserError('Inspire someone other than yourself');
    inRange(code, token, target, 60, target.name);
    const held = fsOf(code, toSheet).inspiration;
    if (held && Date.now() - held.at < INSPIRATION_MS) throw new UserError(`${target.name} already has a Bardic Inspiration die`);
    const ops = ruled(() => spendOps(sheet.data, 'bardic-inspiration', 1));
    await spendWith(ctx, ops);
    const die = bardicDie(lv.levels.bard);
    edit(code, toSheet, (e) => {
      e.inspiration = { die, from: sheet.id, fromName: sheet.data.name.slice(0, 60), at: Date.now(), armed: false };
    });
    return { messageId: postCard(code, player, sheet, { feature: 'bardic-inspiration', title: 'Bardic Inspiration', lines: [`Gives a ${die} to add to one ability check, attack roll or saving throw in the next 10 minutes.`], targets: [target] }), die };
  };

  H['use-inspiration'] = async (ctx) => {
    const { code, sheet, player } = ctx;
    const insp = fsOf(code, sheet.id).inspiration;
    if (!insp || Date.now() - insp.at > INSPIRATION_MS) throw new UserError('No Bardic Inspiration to spend');
    const mode = ['arm', 'disarm', 'now'].includes(ctx.data.mode) ? ctx.data.mode : 'now';
    if (mode !== 'now') {
      edit(code, sheet.id, (e) => {
        if (e.inspiration) e.inspiration.armed = mode === 'arm';
      });
      return { armed: mode === 'arm' };
    }
    const r = roll(`1${insp.die}`);
    edit(code, sheet.id, (e) => {
      delete e.inspiration;
    });
    return { messageId: postCard(code, player, sheet, { feature: 'use-inspiration', title: 'Bardic Inspiration', lines: [`Adds ${r.total} to their roll (from ${insp.fromName}).`], rolls: [{ label: insp.die, roll: r }] }), total: r.total };
  };

  H['cutting-words'] = async (ctx) => {
    const { code, sheet, player, lv } = ctx;
    const ops = ruled(() => spendOps(sheet.data, 'bardic-inspiration', 1));
    await spendWith(ctx, ops);
    const die = bardicDie(lv.levels.bard);
    const r = roll(`1${die}`);
    return { messageId: postCard(code, player, sheet, { feature: 'cutting-words', title: 'Cutting Words', lines: [`Subtracts ${r.total} from a creature’s attack roll, ability check or damage roll.`], rolls: [{ label: die, roll: r }] }), total: r.total };
  };

  async function turnSave(ctx, { resource, ability, label, lines, needs }) {
    const { code, room, sheet, player, token } = ctx;
    const ops = ruled(() => spendOps(sheet.data, resource, 1)); // checked before anything is rolled
    const targets = targetTokens(code, player, ctx.data.targetIds, token);
    if (!targets.length) throw new UserError(`Target the ${needs} first`);
    for (const t of targets) inRange(code, token, t, 30, t.name);
    await economy(ctx);
    const res = await rooms.invoke('combat:save', room, player, {
      sourceId: token?.id,
      targetIds: targets.map((t) => t.id),
      ability,
      dc: featureDC(sheet.data, ctx.f.cls === 'paladin' ? 'cha' : 'wis'), // the class's spell save DC
      label,
    });
    update(code, sheet.id, ops);
    return { combat: res?.messageId ?? null, messageId: postCard(code, player, sheet, { feature: ctx.f.id, title: label, lines, combat: res?.messageId ?? null }) };
  }
  H['turn-undead'] = async (ctx) => {
    const cr = destroyUndeadCR(ctx.lv.levels.cleric);
    return turnSave(ctx, {
      resource: 'channel-divinity',
      ability: 'wis',
      label: 'Turn Undead',
      needs: 'undead',
      lines: ['Each undead that can see or hear the cleric within 30 ft makes a Wisdom save or is turned for 1 minute (or until it takes damage).', cr !== null ? `Destroy Undead: a turned undead of CR ${cr === 0.5 ? '1/2' : cr} or lower is destroyed.` : ''],
    });
  };
  H['turn-the-unholy'] = (ctx) =>
    turnSave(ctx, {
      resource: 'channel-divinity',
      ability: 'wis',
      label: 'Turn the Unholy',
      needs: 'fiends or undead',
      lines: ['Each fiend or undead that can hear the paladin within 30 ft makes a Wisdom save or is turned for 1 minute (or until it takes damage).'],
    });

  H['preserve-life'] = async (ctx) => {
    const { code, sheet, player, lv, token } = ctx;
    const raw = Array.isArray(ctx.data.heal) ? ctx.data.heal.slice(0, 12) : [];
    const tokens = tokensState(code);
    const list = raw.map((h) => {
      const tok = tokens[validate.cleanId(h?.tokenId, 'creature')];
      if (!tok || !canSee(code, tok, player)) throw new UserError('Creature not found', 404);
      inRange(code, token, tok, 30, tok.name);
      const st = services.tokenstatus?.get?.(code, tok.id);
      if (!st || !(st.max > 0)) throw new UserError(`${tok.name} has no hit points to restore`);
      if (isUndead(typeOf(code, tok)) || /\bconstruct\b/i.test(typeOf(code, tok))) throw new UserError(`Preserve Life has no effect on ${tok.name}`);
      return { tokenId: tok.id, token: tok, amount: validate.clampInt(h.amount, 1, 9999, { field: 'amount' }), hp: st.hp, max: st.max };
    });
    const total = ruled(() => preserveLifeCheck(list, preserveLifePool(lv.levels.cleric)));
    const ops = ruled(() => spendOps(sheet.data, 'channel-divinity', 1));
    await spendWith(ctx, ops);
    for (const a of list) services.tokenstatus.adjust(code, a.tokenId, a.amount);
    return { messageId: postCard(code, player, sheet, { feature: 'preserve-life', title: 'Preserve Life', lines: [`Restores ${total} hit points among ${list.length} creature${list.length > 1 ? 's' : ''}.`], targets: list.map((a) => a.token) }), total };
  };

  H['wild-shape'] = async (ctx) => {
    const { code, sheet, player, lv } = ctx;
    if (fsOf(code, sheet.id).wildShape) throw new UserError('Already in a beast form: revert first');
    const id = validate.cleanString(ctx.data.beastId, { max: 80, field: 'beast' });
    const beast = services.compendium?.get?.(code, id);
    if (!beast) throw new UserError('Unknown beast', 404);
    const check = wildShapeCheck(lv.levels.druid, beast);
    if (!check.ok) throw new UserError(check.reason);
    const ops = ruled(() => spendOps(sheet.data, 'wild-shape', 1));
    const spent = await economy(ctx);
    const d = sheet.data;
    const hp = Math.max(1, Math.round(Number(beast.hp) || 1));
    const ac = Math.max(0, Math.min(99, Math.round(Number(beast.ac) || 10)));
    edit(code, sheet.id, (e) => {
      e.wildShape = { beastId: beast.id ?? id, name: String(beast.name).slice(0, 60), hp, ac, prevAc: d.ac, prevTemp: d.hpTemp, at: Date.now(), hours: wildShapeLimits(lv.levels.druid).hours };
    });
    update(code, sheet.id, [...(spent ? [] : ops), { op: 'set', path: ['hpTemp'], value: hp }, { op: 'set', path: ['ac'], value: ac }]);
    return {
      messageId: postCard(code, player, sheet, {
        feature: 'wild-shape',
        title: `Wild Shape: ${String(beast.name).slice(0, 40)}`,
        lines: [`Takes the shape of a ${beast.name} for up to ${wildShapeLimits(lv.levels.druid).hours} hour${wildShapeLimits(lv.levels.druid).hours > 1 ? 's' : ''}. The beast’s hit points are a buffer: at 0 the druid reverts and excess damage carries over.`],
      }),
    };
  };
  function revertShape(code, sheet, reason, author) {
    const ws = fsOf(code, sheet.id).wildShape;
    if (!ws) throw new UserError('Not in a beast form');
    edit(code, sheet.id, (e) => {
      delete e.wildShape;
    });
    const d = services.sheets.get(code, sheet.id)?.data;
    // Beast HP left over is lost; temporary HP the druid had before shifting come back unless the form was knocked out.
    if (d) update(code, sheet.id, [{ op: 'set', path: ['ac'], value: ws.prevAc }, { op: 'set', path: ['hpTemp'], value: d.hpTemp <= 0 ? 0 : (ws.prevTemp ?? 0) }]);
    return { messageId: postCard(code, author ?? authorFor(code, sheet), sheet, { feature: 'wild-shape-end', title: `Reverts from ${ws.name}`, lines: [`Back in their normal form (${reason}).`] }) };
  }
  H['wild-shape-end'] = async (ctx) => {
    await economy(ctx);
    return revertShape(ctx.code, ctx.sheet, 'by choice', ctx.player);
  };

  function recovery(ctx, cls, key, name) {
    const { code, sheet, player, lv } = ctx;
    const picks = {};
    for (const [k, v] of Object.entries(validate.asObject(ctx.data.slots ?? {}))) picks[validate.clampInt(k, 1, 9, { field: 'slot level' })] = validate.clampInt(v, 0, 9, { field: 'slots' });
    const { ops, total } = ruled(() => recoveryOps(sheet.data, picks, recoveryBudget(lv.levels[cls])));
    const spend = ruled(() => spendOps(sheet.data, key, 1));
    update(code, sheet.id, [...spend, ...ops]);
    return { messageId: postCard(code, player, sheet, { feature: ctx.f.id, title: name, lines: [`Recovers spell slots with a combined level of ${total}.`] }), total };
  }
  H['natural-recovery'] = (ctx) => recovery(ctx, 'druid', 'natural-recovery', 'Natural Recovery');
  H['arcane-recovery'] = (ctx) => recovery(ctx, 'wizard', 'arcane-recovery', 'Arcane Recovery');

  H['second-wind'] = async (ctx) => {
    const { code, sheet, player, lv } = ctx;
    const ops = ruled(() => spendOps(sheet.data, 'second-wind', 1));
    await spendWith(ctx, ops);
    const r = roll(secondWindHeal(lv.levels.fighter));
    const healed = heal(code, sheet, r.total);
    return { messageId: postCard(code, player, sheet, { feature: 'second-wind', title: 'Second Wind', lines: [`Regains ${healed} hit points.`], rolls: [{ label: 'Healing', roll: r }] }), healed };
  };

  H['action-surge'] = async (ctx) => {
    const { code, sheet, player } = ctx;
    const ops = ruled(() => spendOps(sheet.data, 'action-surge', 1));
    await spendWith(ctx, ops, 'surge');
    return { messageId: postCard(code, player, sheet, { feature: 'action-surge', title: 'Action Surge', lines: ['Takes one additional action this turn.'] }) };
  };

  H.indomitable = async (ctx) => {
    const { code, room, sheet, player } = ctx;
    const ability = ABILITIES.includes(ctx.data.ability) ? ctx.data.ability : null;
    if (!ability) throw new UserError('Pick the saving throw to reroll');
    const ops = ruled(() => spendOps(sheet.data, 'indomitable', 1));
    update(code, sheet.id, ops);
    const res = await rooms.invoke('sheets:roll', room, player, { id: sheet.id, kind: 'save', key: ability });
    return { messageId: postCard(code, player, sheet, { feature: 'indomitable', title: 'Indomitable', lines: [`Rerolls a failed ${ability.toUpperCase()} saving throw (the new roll is in chat).`] }), roll: res.roll ?? null };
  };

  async function unarmedStrikes(ctx, count, label) {
    const { code, room, sheet, player, lv, token } = ctx;
    if (!token) throw new UserError('Place a token linked to this sheet first');
    const d = sheet.data;
    const die = martialArtsDie(lv.levels.monk);
    const mod = unarmedMod(d);
    const custom = { name: `${label} — unarmed strike`, toHit: unarmedToHit(d), damage: `1${die}${mod ? (mod > 0 ? `+${mod}` : `${mod}`) : ''}`, damageType: 'bludgeoning', range: '5 ft' };
    const targetIds = Array.isArray(ctx.data.targetIds) ? ctx.data.targetIds : undefined;
    const ids = [];
    for (let i = 0; i < count; i++) {
      const res = await rooms.invoke('combat:attack', room, player, { attackerId: token.id, targetIds, custom, reach: 'melee', economy: 'bonus', mode: ['adv', 'dis'].includes(ctx.data.mode) ? ctx.data.mode : 'normal' });
      ids.push(res.messageId);
    }
    return ids;
  }
  H['martial-arts'] = async (ctx) => {
    await economy(ctx);
    const ids = await unarmedStrikes(ctx, 1, 'Martial Arts');
    return { combat: ids };
  };
  H['flurry-of-blows'] = async (ctx) => {
    const ops = ruled(() => spendOps(ctx.sheet.data, 'ki', 1));
    const spent = await economy(ctx);
    const ids = await unarmedStrikes(ctx, 2, 'Flurry of Blows');
    if (!spent) update(ctx.code, ctx.sheet.id, ops);
    return { combat: ids };
  };
  H['patient-defense'] = async (ctx) => {
    const { code, sheet, player } = ctx;
    const ops = ruled(() => spendOps(sheet.data, 'ki', 1));
    await spendWith(ctx, ops, 'dodge');
    edit(code, sheet.id, (e) => {
      e.dodge = { key: turnKey(code), at: Date.now() };
    });
    return { messageId: postCard(code, player, sheet, { feature: 'patient-defense', title: 'Patient Defense', lines: ['Dodges: attacks against them have disadvantage and they have advantage on DEX saves until their next turn.'] }) };
  };
  H['step-of-the-wind'] = async (ctx) => {
    const { code, sheet, player } = ctx;
    const choice = ctx.data.choice === 'disengage' ? 'disengage' : 'dash';
    const ops = ruled(() => spendOps(sheet.data, 'ki', 1));
    await spendWith(ctx, ops, choice);
    return { messageId: postCard(code, player, sheet, { feature: 'step-of-the-wind', title: 'Step of the Wind', lines: [`${choice === 'dash' ? 'Dashes' : 'Disengages'} as a bonus action; jump distance doubled this turn.`] }) };
  };
  H['deflect-missiles'] = async (ctx) => {
    const { code, sheet, player, lv } = ctx;
    await economy(ctx);
    const r = roll(`1d10+${Math.max(0, abilityMod(sheet.data.abilities.dex) + lv.levels.monk)}`);
    return { messageId: postCard(code, player, sheet, { feature: 'deflect-missiles', title: 'Deflect Missiles', lines: [`Reduces the ranged weapon attack’s damage by ${r.total}. At 0 they catch the missile (1 ki to throw it back).`], rolls: [{ label: 'Reduction', roll: r }] }), total: r.total };
  };
  H['slow-fall'] = async (ctx) => {
    await economy(ctx);
    return { messageId: postCard(ctx.code, ctx.player, ctx.sheet, { feature: 'slow-fall', title: 'Slow Fall', lines: [`Reduces falling damage by ${5 * ctx.lv.levels.monk}.`] }) };
  };
  H['stunning-strike'] = async (ctx) => {
    const { code, room, sheet, player } = ctx;
    const h = hitContext(code, player, sheet, ctx.data);
    const ok = meleeHitCheck({ hit: h.t.hit, weapon: h.weapon }, 'Stunning Strike');
    if (!ok.ok) throw new UserError(ok.reason);
    if (usedOnRow(h.t, 'Stunning Strike') || fsOf(code, sheet.id).once?.[`stun:${h.msg.id}:${h.t.tokenId}`]) throw new UserError('Already used on this hit');
    const ops = ruled(() => spendOps(sheet.data, 'ki', 1));
    const res = await rooms.invoke('combat:save', room, player, { sourceId: h.source?.id, targetIds: [h.t.tokenId], ability: 'con', dc: featureDC(sheet.data, 'wis'), label: 'Stunning Strike' });
    update(code, sheet.id, ops);
    edit(code, sheet.id, (e) => {
      e.once = { ...(e.once ?? {}), [`stun:${h.msg.id}:${h.t.tokenId}`]: turnKey(code) };
    });
    return { combat: res?.messageId ?? null };
  };

  H['divine-sense'] = async (ctx) => {
    const { code, sheet, player } = ctx;
    const ops = ruled(() => spendOps(sheet.data, 'divine-sense', 1));
    await spendWith(ctx, ops);
    return { messageId: postCard(code, player, sheet, { feature: 'divine-sense', title: 'Divine Sense', lines: ['Knows the location of any celestial, fiend or undead within 60 ft that is not behind total cover, until the end of their next turn. (The GM points them out.)'] }) };
  };

  H['lay-on-hands'] = async (ctx) => {
    const { code, sheet, player, token } = ctx;
    const pool = resourceOf(sheet.data, 'lay-on-hands');
    if (!pool) throw new UserError('Track the Lay on Hands pool on the sheet first');
    const cure = ctx.data.cure === 'poison' || ctx.data.cure === 'disease' ? ctx.data.cure : null;
    const amount = cure ? 5 : validate.clampInt(ctx.data.amount, 1, pool.max || 1, { field: 'amount' });
    if (amount > pool.left) throw new UserError(`Only ${pool.left} left in the pool`);
    let target = null;
    if (ctx.data.targetId) {
      [target] = targetTokens(code, player, [ctx.data.targetId], token);
      inRange(code, token, target, 5, target.name);
      const type = typeOf(code, target);
      if (isUndead(type) || /\bconstruct\b/i.test(type)) throw new UserError(`Lay on Hands has no effect on ${target.name}`);
    }
    const ops = ruled(() => spendOps(sheet.data, 'lay-on-hands', amount));
    await spendWith(ctx, ops);
    const lines = [];
    const self = !target || sheetOf(code, target.id) === sheet.id;
    if (cure === 'poison') {
      if (target) {
        const st = services.tokenstatus?.get?.(code, target.id);
        if (st?.conditions?.includes('poisoned')) services.tokenstatus.set(code, target.id, { conditions: st.conditions.filter((c) => c !== 'poisoned') });
      } else if (sheet.data.conditions.poisoned) update(code, sheet.id, [{ op: 'set', path: ['conditions', 'poisoned'], value: false }]);
      lines.push('Neutralises a poison (5 points from the pool).');
    } else if (cure === 'disease') lines.push('Cures a disease (5 points from the pool).');
    else if (self) lines.push(`Restores ${heal(code, sheet, amount)} hit points.`);
    else {
      services.tokenstatus.adjust(code, target.id, amount);
      lines.push(`Restores ${amount} hit points.`);
    }
    return { messageId: postCard(code, player, sheet, { feature: 'lay-on-hands', title: 'Lay on Hands', lines, targets: target && !self ? [target] : [] }), left: pool.left - amount };
  };

  H['divine-smite'] = async (ctx) => {
    const { code, player, sheet } = ctx;
    const h = hitContext(code, player, sheet, ctx.data);
    const ok = meleeHitCheck({ hit: h.t.hit, weapon: h.weapon }, 'Divine Smite');
    if (!ok.ok) throw new UserError(ok.reason);
    if (usedOnRow(h.t, 'Divine Smite')) throw new UserError('Already smitten on this hit');
    const slot = ctx.data.slot === undefined || ctx.data.slot === null || ctx.data.slot === '' ? lowestSlot(sheet.data) : String(ctx.data.slot);
    if (!slot) throw new UserError('No spell slots left');
    const spend = ruled(() => slotSpendOps(sheet.data, slot));
    const dice = smiteDice(spend.level, { undeadOrFiend: isUndeadOrFiend(typeOf(code, h.target)) });
    const res = services.combat.addDamage(code, player, h.msg.id, h.t.tokenId, { expr: dice, label: 'Divine Smite', type: 'radiant' });
    update(code, sheet.id, spend.ops);
    return { total: res.total, applied: res.applied, slotLevel: spend.level };
  };

  H['sacred-weapon'] = async (ctx) => {
    const { code, sheet, player } = ctx;
    const ops = ruled(() => spendOps(sheet.data, 'channel-divinity', 1));
    await spendWith(ctx, ops);
    const bonus = Math.max(1, abilityMod(sheet.data.abilities.cha));
    edit(code, sheet.id, (e) => {
      e.sacred = { round: round(code), at: Date.now(), bonus };
    });
    return { messageId: postCard(code, player, sheet, { feature: 'sacred-weapon', title: 'Sacred Weapon', lines: [`For 1 minute: +${bonus} to weapon attack rolls; the weapon sheds bright light and counts as magical.`] }) };
  };

  H['hunters-mark-move'] = async (ctx) => {
    const { code, sheet, player, token } = ctx;
    const mark = fsOf(code, sheet.id).mark;
    if (!mark || !/hunter.s mark/i.test(sheet.data.concentration)) throw new UserError('You are not concentrating on Hunter’s Mark');
    const [target] = targetTokens(code, player, ctx.data.targetIds ?? (ctx.data.targetId ? [ctx.data.targetId] : undefined), token);
    if (!target) throw new UserError('Target the creature to mark');
    const old = mark.tokenId ? tokensState(code)[mark.tokenId] : null;
    const oldHp = old ? services.tokenstatus?.get?.(code, old.id) : null;
    if (old && !(oldHp && oldHp.max > 0 && oldHp.hp <= 0)) throw new UserError('Move the mark when the marked creature drops to 0 hit points');
    await economy(ctx);
    edit(code, sheet.id, (e) => {
      e.mark = { tokenId: target.id };
    });
    return { messageId: postCard(code, player, sheet, { feature: 'hunters-mark-move', title: 'Hunter’s Mark moves', lines: ['Weapon hits on the marked creature deal an extra 1d6.'], targets: [target] }) };
  };

  function oncePerTurnDice(ctx, { id, label, expr, type, check }) {
    const { code, player, sheet } = ctx;
    if (onceUsed(code, sheet.id, id)) throw new UserError(`${label} was already used this turn`);
    const h = hitContext(code, player, sheet, ctx.data);
    const ok = check(h);
    if (!ok.ok) throw new UserError(ok.reason);
    const res = services.combat.addDamage(code, player, h.msg.id, h.t.tokenId, { expr, label, type });
    markOnce(code, sheet.id, id);
    return { total: res.total, applied: res.applied, why: ok.reason };
  }
  H['sneak-attack'] = (ctx) =>
    oncePerTurnDice(ctx, {
      id: 'sneak-attack',
      label: 'Sneak Attack',
      expr: sneakAttackDice(ctx.lv.levels.rogue),
      type: '',
      check: (h) =>
        sneakAttackCheck({
          hit: h.t.hit,
          weapon: h.weapon,
          mode: h.t.mode ?? h.msg.card.mode,
          cancelled: !!h.t.cancelled,
          allyAdjacent: h.target ? allyNextTo(ctx.code, h.source, h.target) : false,
          usedThisTurn: false,
        }),
    });
  H['divine-strike'] = (ctx) =>
    oncePerTurnDice(ctx, {
      id: 'divine-strike',
      label: 'Divine Strike',
      expr: divineStrikeDice(ctx.lv.levels.cleric),
      type: 'radiant',
      check: (h) => (h.t.hit !== true ? { ok: false, reason: 'Divine Strike needs a hit' } : !h.weapon.weapon ? { ok: false, reason: 'Divine Strike needs a weapon attack' } : { ok: true, reason: '' }),
    });
  H['colossus-slayer'] = (ctx) =>
    oncePerTurnDice(ctx, {
      id: 'colossus-slayer',
      label: 'Colossus Slayer',
      expr: '1d8',
      type: '',
      check: (h) => {
        if (h.t.hit !== true) return { ok: false, reason: 'Colossus Slayer needs a hit' };
        if (!h.weapon.weapon) return { ok: false, reason: 'Colossus Slayer needs a weapon attack' };
        const st = services.tokenstatus?.get?.(ctx.code, h.t.tokenId);
        // The damage of this very hit counts if it was applied; otherwise the creature must already be hurt.
        if (!st || !(st.max > 0) || st.hp >= st.max) return { ok: false, reason: 'The creature must be below its hit point maximum' };
        return { ok: true, reason: '' };
      },
    });

  H['dark-ones-blessing'] = async (ctx) => {
    const { code, player, sheet, lv } = ctx;
    const h = hitContext(code, player, sheet, ctx.data);
    const key = `bless:${h.msg.id}:${h.t.tokenId}`;
    if (fsOf(code, sheet.id).once?.[key]) throw new UserError('Already gained from this creature');
    const st = services.tokenstatus?.get?.(code, h.t.tokenId);
    if (!h.t.applied || h.t.applied.undone || !st || !(st.max > 0) || st.hp > 0) throw new UserError('Dark One’s Blessing needs the creature reduced to 0 hit points by this attack');
    if (h.target?.ownerId && !isGM(rooms.getRoom(code)?.players.get(h.target.ownerId))) throw new UserError('Only for hostile creatures');
    const temp = Math.max(1, abilityMod(sheet.data.abilities.cha) + lv.levels.warlock);
    const d = services.sheets.get(code, sheet.id).data;
    if (temp > d.hpTemp) update(code, sheet.id, [{ op: 'set', path: ['hpTemp'], value: temp }]);
    edit(code, sheet.id, (e) => {
      e.once = { ...(e.once ?? {}), [key]: turnKey(code) };
    });
    return { messageId: postCard(code, player, sheet, { feature: 'dark-ones-blessing', title: 'Dark One’s Blessing', lines: [`Gains ${temp} temporary hit points${temp > d.hpTemp ? '' : ' (kept the higher amount they had)'}.`] }), temp };
  };
  H['dark-ones-own-luck'] = async (ctx) => {
    const { code, sheet, player } = ctx;
    const ops = ruled(() => spendOps(sheet.data, 'dark-ones-own-luck', 1));
    update(code, sheet.id, ops);
    const r = roll('1d10');
    return { messageId: postCard(code, player, sheet, { feature: 'dark-ones-own-luck', title: 'Dark One’s Own Luck', lines: [`Adds ${r.total} to an ability check or saving throw.`], rolls: [{ label: 'd10', roll: r }] }), total: r.total };
  };

  H['cunning-action'] = async (ctx) => {
    const { code, room, sheet, player } = ctx;
    const choice = ['dash', 'disengage', 'hide'].includes(ctx.data.choice) ? ctx.data.choice : null;
    if (!choice) throw new UserError('Pick Dash, Disengage or Hide');
    const acted = await economy(ctx, choice);
    const messageId = postCard(code, player, sheet, { feature: 'cunning-action', title: `Cunning Action: ${choice[0].toUpperCase()}${choice.slice(1)}`, lines: [choice === 'hide' ? 'Tries to hide (Stealth roll in chat).' : `${choice === 'dash' ? 'Dashes' : 'Disengages'} as a bonus action.`] });
    let rollRes = null;
    if (choice === 'hide' && acted !== 'acted') rollRes = await rooms.invoke('sheets:roll', room, player, { id: sheet.id, kind: 'skill', key: 'stealth', visibility: ctx.data.visibility });
    return { messageId, roll: rollRes?.roll ?? null };
  };
  H['uncanny-dodge'] = async (ctx) => {
    await economy(ctx);
    return { messageId: postCard(ctx.code, ctx.player, ctx.sheet, { feature: 'uncanny-dodge', title: 'Uncanny Dodge', lines: ['Halves the damage of the attack that hit them (apply it with ½).'] }) };
  };

  H['font-of-magic'] = async (ctx) => {
    const { code, sheet, player, lv } = ctx;
    const kind = ctx.data.kind === 'toSlot' ? 'toSlot' : ctx.data.kind === 'toPoints' ? 'toPoints' : null;
    if (!kind) throw new UserError('Pick a conversion');
    const level = validate.clampInt(ctx.data.level, 1, 9, { field: 'slot level' });
    const res = ruled(() => fontOps(sheet.data, { kind, level }, lv.levels.sorcerer));
    await economy(ctx);
    update(code, sheet.id, res.ops);
    if (res.extra) {
      edit(code, sheet.id, (e) => {
        e.fontSlots = { ...(e.fontSlots ?? {}), [level]: (e.fontSlots?.[level] ?? 0) + 1 };
      });
    }
    const line = kind === 'toPoints' ? `Turns a level ${level} spell slot into ${res.points} sorcery point${res.points > 1 ? 's' : ''}.` : `Spends ${-res.points} sorcery points to create a level ${level} spell slot.`;
    return { messageId: postCard(code, player, sheet, { feature: 'font-of-magic', title: 'Font of Magic', lines: [line] }) };
  };

  // ------------------------------------------------------------- sockets
  rooms.on('features:use', { rate: 6 }, async ({ room, player, data }) => {
    const code = room.code;
    const sheet = requireSheet(code, player, data.sheetId);
    const id = validate.cleanString(data.feature, { max: 40, field: 'feature' });
    const lv = classLevels(sheet.data);
    const f = featureById(id);
    if (!EXTRA_ACTIONS.includes(id)) {
      if (!f || !H[id]) throw new UserError('Unknown feature');
      if (!hasFeature(sheet.data, id, lv)) throw new UserError(`${sheet.data.name || 'This character'} doesn’t have ${f.name}`);
    }
    const token = actingToken(code, player, sheet, data.tokenId);
    requireAble(code, sheet, token, f);
    return (await H[id]({ code, room, player, sheet, data, lv, f, token })) ?? {};
  });

  rooms.on('features:config', { rate: 4 }, ({ room, player, data }) => {
    const code = room.code;
    const sheet = requireSheet(code, player, data.sheetId);
    const lv = classLevels(sheet.data);
    const patch = {};
    if (data.metamagic !== undefined) patch.metamagic = ruled(() => checkMetamagic(data.metamagic, lv.levels.sorcerer ?? 0));
    if (data.pact !== undefined) {
      if (!PACT_BOONS.includes(data.pact)) throw new UserError('Unknown pact boon');
      if (data.pact && (lv.levels.warlock ?? 0) < 3) throw new UserError('Pact boons start at warlock level 3');
      patch.pact = data.pact;
    }
    if (data.invocations !== undefined) {
      const hasEldritchBlast = sheet.data.spells.some((s) => s.srd === 'eldritch-blast' || /^eldritch blast$/i.test(s.name));
      patch.invocations = ruled(() => checkInvocations(data.invocations, { level: lv.levels.warlock ?? 0, pact: patch.pact ?? fsOf(code, sheet.id).pact ?? '', hasEldritchBlast }));
    }
    edit(code, sheet.id, (e) => Object.assign(e, patch));
    return { state: publicState(code, sheet.id) };
  });

  rooms.on('features:get', { rate: 10 }, ({ room, player, data }) => {
    const sheet = requireSheet(room.code, player, data.sheetId);
    return { state: publicState(room.code, sheet.id) };
  });

  rooms.onSync(({ socket, room, player }) => {
    if (!services.sheets) return;
    for (const sheetId of Object.keys(all(room.code))) {
      if (services.sheets.canEdit(room.code, sheetId, player)) socket.emit('features:state', { sheetId, state: publicState(room.code, sheetId) });
    }
  });

  // ------------------------------------------------------------- spells hook
  services.features = {
    state: (code, sheetId) => publicState(code, sheetId),
    raging: (code, sheetId) => raging(code, sheetId),
    /**
     * Called by spells:cast before anything is spent. Throws a UserError to refuse the
     * cast. -> { ops, notes, damageMod, healMod }
     */
    castPlan(code, sheet, spell, plan, { metamagic = [], targetIds = null, source = '' } = {}) {
      if (raging(code, sheet.id)) throw new UserError(`${sheet.data.name || 'This character'} can’t cast spells while raging`);
      const d = sheet.data;
      const lv = classLevels(d);
      const st = fsOf(code, sheet.id);
      const out = { ops: [], notes: [], damageMod: 0, healMod: 0 };
      const id = spell?.id ?? '';
      if (id === 'eldritch-blast') {
        const inv = st.invocations ?? [];
        if (inv.includes('agonizing-blast') && hasFeature(d, 'eldritch-invocations', lv)) {
          out.damageMod += abilityMod(d.abilities.cha);
          out.notes.push(`Agonizing Blast: +${abilityMod(d.abilities.cha)} damage`);
        }
        if (inv.includes('eldritch-spear')) out.notes.push('Eldritch Spear: range 300 feet');
        if (inv.includes('repelling-blast')) out.notes.push('Repelling Blast: a creature hit can be pushed 10 feet away');
      }
      if (plan.heal && plan.castLevel >= 1 && hasFeature(d, 'disciple-of-life', lv)) {
        out.healMod += discipleOfLifeBonus(plan.castLevel);
        out.notes.push(`Disciple of Life: +${discipleOfLifeBonus(plan.castLevel)} healing`);
      }
      const wizardSpell = /wizard|evocation/i.test(source) || (!source && spell?.classes?.includes('Wizard'));
      if (plan.damage && spell?.school === 'Evocation' && wizardSpell && hasFeature(d, 'empowered-evocation', lv) && abilityMod(d.abilities.int) > 0) {
        out.damageMod += abilityMod(d.abilities.int);
        out.notes.push(`Empowered Evocation: +${abilityMod(d.abilities.int)} damage`);
      }
      const list = [...new Set((metamagic ?? []).map(String))];
      if (list.length) {
        if (!hasFeature(d, 'metamagic', lv)) throw new UserError('Metamagic needs sorcerer level 3');
        const known = st.metamagic ?? [];
        let cost = 0;
        for (const m of list) {
          const mm = metamagicById(m);
          if (!mm) throw new UserError('Unknown Metamagic option');
          if (!known.includes(m)) throw new UserError(`${mm.name} is not one of your Metamagic options (pick them on the sheet)`);
          cost += metamagicCost(m, plan.castLevel);
        }
        if (list.filter((m) => m !== 'empowered').length > 1) throw new UserError('Only one Metamagic option per spell (Empowered Spell can be added)');
        if (list.includes('quickened') && !/^1 action$/i.test(spell?.castingTime ?? '')) throw new UserError('Quickened Spell needs a casting time of 1 action');
        if (list.includes('twinned')) {
          if (!spell || spell.area || /^self/i.test(spell.range ?? '')) throw new UserError('Twinned Spell needs a spell that targets one creature');
          if (Array.isArray(targetIds) && targetIds.length > 2) throw new UserError('Twinned Spell targets two creatures at most');
        }
        if ((list.includes('careful') || list.includes('heightened')) && !plan.save) throw new UserError('That Metamagic option needs a spell with a saving throw');
        if (list.includes('extended') && !/minute|hour|day/i.test(spell?.duration ?? '')) throw new UserError('Extended Spell needs a duration of 1 minute or longer');
        out.ops.push(...ruled(() => spendOps(d, 'sorcery-points', cost)));
        out.notes.push(...list.map((m) => `${metamagicById(m).name} (${metamagicCost(m, plan.castLevel)} SP): ${metamagicById(m).text}`));
      }
      return out;
    },
  };

  // ------------------------------------------------------------- combat hooks
  (services.combatHooks ??= []).push({
    attack(code, { attacker, target, attack }) {
      const res = { reasons: [], toHit: 0, damage: [], critRange: 20 };
      const aSheet = sheetOf(code, attacker.id);
      const ad = sheetData(code, aSheet);
      const ranged = classifyAttack({ range: attack.range, kind: attack.kind, reach: attack.reach }).ranged;
      const unarmed = /unarmed strike/i.test(attack.name ?? '');
      const isWeapon = attack.kind === 'weapon' || unarmed;
      if (ad) {
        const lv = classLevels(ad);
        const st = fsOf(code, aSheet);
        const row = attack.kind === 'weapon' ? ad.attacks.find((a) => a.id === attack.id) : null;
        const facts = row ? weaponFacts(row, { ranged }) : { weapon: unarmed, melee: !ranged, str: unarmed && abilityMod(ad.abilities.str) >= abilityMod(ad.abilities.dex) };
        const meleeStr = isWeapon && !ranged && facts.str;
        if (st.rage?.on && meleeStr) res.damage.push({ expr: String(rageDamage(lv.levels.barbarian ?? 1)), label: `Rage +${rageDamage(lv.levels.barbarian ?? 1)}` });
        if (meleeStr && recklessThisTurn(code, st)) res.reasons.push({ effect: 'adv', text: 'Reckless Attack', about: 'attacker' });
        if (isWeapon && minuteActive(code, st.sacred)) res.toHit += st.sacred.bonus;
        if (isWeapon && st.mark?.tokenId === target.id && /hunter.s mark/i.test(ad.concentration)) res.damage.push({ expr: '1d6', label: 'Hunter’s Mark' });
        if (isWeapon && !ranged && hasFeature(ad, 'improved-divine-smite', lv)) res.damage.push({ expr: '1d8', label: 'Improved Divine Smite' });
        const brutal = brutalCriticalDice(lv.levels.barbarian ?? 0);
        const die = /d(\d+)/.exec(row?.damage ?? '')?.[1];
        if (brutal && isWeapon && !ranged && die) res.damage.push({ expr: `${brutal}d${die}`, label: 'Brutal Critical', critOnly: true });
        if (isWeapon && hasFeature(ad, 'improved-critical', lv)) res.critRange = championCritRange(lv.levels.fighter);
      }
      const tSheet = sheetOf(code, target.id);
      if (tSheet) {
        const ts = fsOf(code, tSheet);
        if (recklessActive(code, ts) && ts.reckless) res.reasons.push({ effect: 'adv', text: 'target attacks recklessly', about: 'target' });
        // The turn helper's own Dodge (F-070) already counts through services.combatEffectSources.
        if (dodgeActive(code, ts) && ts.dodge && !services.turnhelper?.dodging?.(code, target.id)) res.reasons.push({ effect: 'dis', text: 'target is dodging', about: 'target' });
      }
      return res.reasons.length || res.toHit || res.damage.length || res.critRange < 20 ? res : null;
    },
    save(code, { token, ability }) {
      const sheetId = sheetOf(code, token.id);
      const d = sheetData(code, sheetId);
      if (!d) return null;
      const reasons = rollReasons(d, fxFor(code, sheetId, d, token), { kind: 'save', key: ability }).map((r) => ({ ...r, about: 'target' }));
      return reasons.length ? { reasons } : null;
    },
    defenses(code, token) {
      const sheetId = sheetOf(code, token.id);
      return sheetId && raging(code, sheetId) ? { resistant: ['bludgeoning, piercing, and slashing (rage)'] } : null;
    },
  });

  /** Active feature effects of a sheet for rollReasons. */
  function fxFor(code, sheetId, d, token = null) {
    const st = fsOf(code, sheetId);
    const tokConds = token ? condSet(services.tokenstatus?.get?.(code, token.id)?.conditions) : null;
    const conds = tokConds ?? condSet(Object.keys(d.conditions ?? {}).filter((k) => d.conditions[k]));
    const linked = token ? [token.id] : tokensOfSheet(code, sheetId);
    const thDodge = linked.some((id) => services.turnhelper?.dodging?.(code, id)); // counted by the turn helper itself
    return { raging: !!st.rage?.on, dodging: dodgeActive(code, st) && !thDodge, dangerSenseOk: !DANGER_SENSE_OFF.some((c) => conds.has(c)) };
  }

  // ------------------------------------------------------------- roll adjuster (sheet rolls)
  (services.rollAdjusters ??= []).push((code, { sheet, kind, key }) => {
    if (!sheet?.data || !D20_KINDS.has(kind)) return null;
    const reasons = rollReasons(sheet.data, fxFor(code, sheet.id, sheet.data), { kind, key });
    const out = {};
    const notes = [];
    if (reasons.length) {
      out.adv = reasons.some((r) => r.effect === 'adv');
      out.dis = reasons.some((r) => r.effect === 'dis');
      notes.push(...reasons.map((r) => r.text));
    }
    const insp = fsOf(code, sheet.id).inspiration;
    if (insp?.armed && Date.now() - insp.at < INSPIRATION_MS && kind !== 'init') {
      // Spent by this roll (sheets:roll validated the roll before asking the adjusters).
      out.dice = [`1${insp.die}`];
      notes.push(`Bardic Inspiration +1${insp.die}`);
      edit(code, sheet.id, (e) => {
        delete e.inspiration;
      });
    }
    if (!notes.length) return null;
    out.note = notes.join(', ');
    return out;
  });

  // ------------------------------------------------------------- domain events
  /** Sheets in a room that have feature state (cheap: the state is small). */
  const lastHp = new Map(); // `${code}:${tokenId}` -> hp + temp
  events.on('room:deleted', ({ roomCode }) => {
    for (const k of lastHp.keys()) if (k.startsWith(`${roomCode}:`)) lastHp.delete(k);
  });

  // Rage: record attacks (combat attack cards by a raging sheet's token).
  events.on('chat:posted', ({ roomCode, message }) => {
    const c = message?.card;
    if (c?.type !== 'combat' || c.kind !== 'attack' || !c.source?.tokenId) return;
    const sheetId = sheetOf(roomCode, c.source.tokenId);
    if (sheetId && raging(roomCode, sheetId) && !fsOf(roomCode, sheetId).rage.attacked) {
      edit(roomCode, sheetId, (e) => {
        if (e.rage) e.rage.attacked = true;
      });
    }
  });

  // Rage: damage taken / unconscious; Hunter's Mark target at 0 HP keeps the mark (it can move).
  events.on('tokenstatus:changed', ({ roomCode, tokenId, status }) => {
    const key = `${roomCode}:${tokenId}`;
    const now = (status?.hp ?? 0) + (status?.temp ?? 0);
    const before = lastHp.get(key);
    lastHp.set(key, now);
    const sheetId = sheetOf(roomCode, tokenId);
    if (!sheetId || !raging(roomCode, sheetId)) return;
    const sheet = services.sheets?.get(roomCode, sheetId);
    if (!sheet) return;
    if (status?.conditions?.includes('unconscious') || (status?.max > 0 && status.hp <= 0)) {
      endRage(roomCode, sheet, 'unconscious');
      return;
    }
    if (before !== undefined && now < before && !fsOf(roomCode, sheetId).rage.hurt) {
      edit(roomCode, sheetId, (e) => {
        if (e.rage) e.rage.hurt = true;
      });
    }
  });

  // Start of a creature's own turn: Reckless Attack / dodging end; rage checks its minute and engagement.
  events.on('initiative:changed', ({ roomCode }) => {
    const st = initiative(roomCode);
    const code = roomCode;
    if (!st?.active) {
      for (const [sheetId, e] of Object.entries(all(code))) if (e.reckless || e.dodge) edit(code, sheetId, (x) => (delete x.reckless, delete x.dodge, undefined));
      return;
    }
    const entry = st.entries?.find((x) => x.id === st.turnId);
    if (!entry) return;
    const sheetId = sheetOf(code, entry.tokenId);
    if (!sheetId) return;
    const e = fsOf(code, sheetId);
    const key = `${st.round}:${st.turnId}`;
    if ((e.reckless && e.reckless.key !== key) || (e.dodge && e.dodge.key !== key)) {
      edit(code, sheetId, (x) => {
        if (x.reckless && x.reckless.key !== key) delete x.reckless;
        if (x.dodge && x.dodge.key !== key) delete x.dodge;
      });
    }
    const rage = fsOf(code, sheetId).rage;
    if (rage?.on && rage.turn !== key) {
      const sheet = services.sheets?.get(code, sheetId);
      if (!sheet) return;
      const lv = classLevels(sheet.data);
      const reason = rageShouldEnd({
        unconscious: !!sheet.data.conditions?.unconscious,
        rounds: rage.round !== null && rage.round !== undefined ? st.round - rage.round : 0,
        attacked: rage.attacked,
        hurt: rage.hurt,
        persistent: (lv.levels.barbarian ?? 0) >= 15,
      });
      if (reason) endRage(code, sheet, reason);
      else {
        edit(code, sheetId, (x) => {
          if (x.rage) Object.assign(x.rage, { attacked: false, hurt: false, turn: key, round: x.rage.round ?? st.round });
        });
      }
    }
  });

  // Sheet changes: wild shape ends at 0 beast HP; Hunter's Mark ends with its concentration; rage ends unconscious.
  events.on('sheet:updated', ({ roomCode, id }) => {
    const e = all(roomCode)[id];
    if (!e) return;
    const sheet = services.sheets?.get(roomCode, id);
    if (!sheet) return;
    if (e.wildShape && sheet.data.hpTemp <= 0) revertShape(roomCode, sheet, 'the beast form dropped to 0 hit points', null);
    if (e.mark && !/hunter.s mark/i.test(sheet.data.concentration)) edit(roomCode, id, (x) => (delete x.mark, undefined));
    if (e.rage?.on && (sheet.data.conditions?.unconscious || (sheet.data.hpMax > 0 && sheet.data.hp <= 0))) endRage(roomCode, sheet, 'unconscious');
  });

  // Rests: rages and ongoing effects end; a long rest also reverts wild shape and drops Font of Magic slots.
  events.on('sheet:rest', ({ roomCode, id, kind }) => {
    const e = all(roomCode)[id];
    if (!e) return;
    const sheet = services.sheets?.get(roomCode, id);
    if (!sheet) return;
    if (e.rage?.on) endRage(roomCode, sheet, 'rested');
    if (kind === 'long' && e.wildShape) revertShape(roomCode, sheet, 'long rest', null);
    const ops = [];
    if (kind === 'long' && e.fontSlots) {
      const d = services.sheets.get(roomCode, id).data;
      for (const [lvl, n] of Object.entries(e.fontSlots)) ops.push({ op: 'set', path: ['slots', lvl, 'max'], value: Math.max(0, d.slots[lvl].max - n) });
    }
    if (ops.length) update(roomCode, id, ops);
    edit(roomCode, id, (x) => {
      delete x.reckless;
      delete x.dodge;
      delete x.sacred;
      delete x.inspiration;
      delete x.once;
      if (kind === 'long') delete x.fontSlots;
    });
  });

  // Hunter's Mark: the target comes from the cast (targetIds) or the caster's combat targets.
  events.on('spell:cast', ({ roomCode, sheetId, spell, by, targetIds }) => {
    if (spell?.id !== 'hunters-mark' || !sheetId) return;
    const tokenId = targetIds?.[0] ?? services.combat?.targetsOf?.(roomCode, by)?.ids?.[0] ?? null;
    const tokens = tokensState(roomCode);
    edit(roomCode, sheetId, (e) => {
      e.mark = { tokenId: tokenId && tokens[tokenId] ? tokenId : null };
    });
  });

  events.on('token:removed', ({ roomCode, tokenId }) => {
    lastHp.delete(`${roomCode}:${tokenId}`);
    for (const [sheetId, e] of Object.entries(all(roomCode))) {
      if (e.mark?.tokenId === tokenId) edit(roomCode, sheetId, (x) => (x.mark = { tokenId: null }));
    }
  });
  events.on('sheet:removed', ({ roomCode, id }) => {
    if (all(roomCode)[id]) rooms.mutate(roomCode, NS, { sheets: {} }, (s) => void delete s.sheets?.[id]);
  });

  // ------------------------------------------------------------- backup
  services.backup?.register?.(NS, {
    version: 1,
    order: 45, // after sheets (40)
    export({ code, rooms: r }) {
      const s = r.getState(code, NS, null)?.sheets ?? {};
      const out = [];
      for (const [sheetId, e] of Object.entries(s)) {
        const keep = {};
        if (e.metamagic?.length) keep.metamagic = e.metamagic;
        if (e.invocations?.length) keep.invocations = e.invocations;
        if (e.pact) keep.pact = e.pact;
        if (e.fontSlots) keep.fontSlots = e.fontSlots;
        if (e.wildShape) keep.wildShape = e.wildShape;
        if (Object.keys(keep).length) out.push({ sheetId, ...keep });
      }
      return out.length ? { sheets: out } : null;
    },
    import({ code, rooms: r, warn }, data, ids) {
      const sheets = {};
      let skipped = 0;
      for (const raw of Array.isArray(data?.sheets) ? data.sheets.slice(0, 500) : []) {
        const sheetId = raw && typeof raw.sheetId === 'string' ? ids.get('sheet', raw.sheetId) : null;
        if (!sheetId) {
          skipped++;
          continue;
        }
        const e = {};
        try {
          if (Array.isArray(raw.metamagic)) e.metamagic = checkMetamagic(raw.metamagic.slice(0, 4), 20);
          if (Array.isArray(raw.invocations)) e.invocations = [...new Set(raw.invocations.filter((i) => typeof i === 'string' && invocationById(i)))].slice(0, 8);
        } catch {
          /* bad picks are dropped */
        }
        if (PACT_BOONS.includes(raw.pact) && raw.pact) e.pact = raw.pact;
        if (raw.fontSlots && typeof raw.fontSlots === 'object') {
          const fsl = {};
          for (const [k, v] of Object.entries(raw.fontSlots)) if (/^[1-5]$/.test(k) && Number.isInteger(v) && v > 0 && v <= 9) fsl[k] = v;
          if (Object.keys(fsl).length) e.fontSlots = fsl;
        }
        const w = raw.wildShape;
        if (w && typeof w === 'object' && typeof w.name === 'string') {
          const n = (v, max) => Math.max(0, Math.min(max, Math.round(Number(v) || 0)));
          e.wildShape = { beastId: String(w.beastId ?? '').slice(0, 80), name: w.name.slice(0, 60), hp: n(w.hp, 99999), ac: n(w.ac, 99), prevAc: n(w.prevAc, 99), prevTemp: n(w.prevTemp, 99999), at: Date.now(), hours: n(w.hours, 24) };
        }
        if (Object.keys(e).length) sheets[sheetId] = e;
      }
      if (skipped) warn(`features: skipped ${skipped} record(s) for missing sheets`);
      if (Object.keys(sheets).length) r.setState(code, NS, { sheets });
    },
  });

  log.debug?.(`[features] ${FEATURES.length} SRD class features`);
}
