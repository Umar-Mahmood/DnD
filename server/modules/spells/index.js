// SRD spell compendium + click-to-cast (Sheets v3).
//
// Data: data/srd-spells.json, built and audited against the SRD 5.1 PDF by
// scripts/spells-srd-build.js (CC-BY-4.0; attribution in the file and in the
// spell browser). Records are validated with spells-rules.js checkSpell at load;
// an invalid record is logged and left out.
//
// Socket events (client -> server):
//   spells:list  {}                       -> { spells: [summary], attribution }   (cacheable)
//   spells:get   { id }                   -> { spell }                            (full record)
//   spells:cast  { sheetId, rowId? | srd?, slot?: 'pact' | '1'..'9', ritual?,
//                  tokenId?, combat?: bool, targetIds?, templateId?, mode?, visibility? }
//                -> { messageId?, combat?: messageId, castLevel, slotLabel }
//                Spends the slot (pact or regular, upcast allowed), sets the sheet's
//                concentration (and the linked tokens' in combat), then either hands the
//                attack / saving throw to the combat module (combat: true: combat:attack
//                custom or combat:save, so targets, AC, saves and damage use F-031 cards)
//                or posts a 'spell' chat card with the rolls (attack, damage, healing).
//   spells:concentration { sheetId, spell: null }  end concentration (sheet + linked tokens)
//
// services.spells: { get(id) -> record | null, all() -> records, byName(name) -> record | null }
// Chat card type 'spell' (public unless the caster picked a roll visibility).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkSpell, planCast, levelLabel } from '../../../public/js/modules/spells-rules.js';
import { canAct } from '../../../public/js/modules/conditions-rules.js';
import { spellStatsFor, combineRollAdjustments } from '../../../public/js/modules/sheets-rules.js';

/** "2d10" + 3 -> "2d10+3" (no-op for an empty expression or 0). */
const addMod = (expr, mod) => (!expr || !mod ? expr : `${expr}${mod > 0 ? '+' : '-'}${Math.abs(mod)}`);

export const order = 165; // after sheets, sheetlink (130), combat (160); all looked up lazily

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(HERE, 'data', 'srd-spells.json');
const CARD = 'spell';
const MODES = new Set(['normal', 'adv', 'dis']);

export function loadSpells(file = DATA, log = console) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const spells = [];
  for (const s of raw.spells ?? []) {
    const problems = checkSpell(s);
    if (problems.length) log.error?.(`[spells] skipping ${s?.id}: ${problems.join('; ')}`);
    else spells.push(Object.freeze(s));
  }
  return { spells, attribution: raw.attribution ?? '', license: raw.license ?? '' };
}

export function register({ rooms, services, events, validate, UserError, log }) {
  const { spells, attribution } = loadSpells(DATA, log);
  const byId = new Map(spells.map((s) => [s.id, s]));
  const byName = new Map(spells.map((s) => [s.name.toLowerCase(), s]));
  const summaries = spells.map((s) => ({
    id: s.id,
    name: s.name,
    level: s.level,
    school: s.school,
    ritual: s.ritual,
    concentration: s.concentration,
    classes: s.classes,
    castingTime: s.castingTime,
    range: s.range,
    duration: s.duration,
    components: `${['v', 's', 'm'].filter((k) => s.components[k]).join(', ').toUpperCase()}`,
    attack: s.attack,
    save: s.save?.ability ?? null,
    damage: s.damage.length > 0,
    heal: !!s.heal,
  }));

  services.spells = {
    get: (id) => byId.get(id) ?? null,
    all: () => spells,
    byName: (name) => byName.get(String(name ?? '').trim().toLowerCase()) ?? null,
  };

  rooms.on('spells:list', { rate: 3, spectator: true }, () => ({ spells: summaries, attribution }));
  rooms.on('spells:get', { rate: 30, spectator: true }, ({ data }) => {
    const spell = byId.get(validate.cleanString(data.id, { max: 60, field: 'spell' }));
    if (!spell) throw new UserError('Unknown spell', 404);
    return { spell };
  });

  // Every viewer sees a spell card as posted (visibility handled by chat).
  services.chat?.registerCard?.(CARD, (message) => message);

  const roll = (expr) => {
    if (!services.dice) throw new UserError('Dice are not available', 503);
    return services.dice.roll(expr);
  };

  function sheetFor(code, player, id) {
    const sheetId = validate.cleanId(id, 'sheet');
    const sheet = services.sheets?.get(code, sheetId);
    if (!sheet) throw new UserError('That character sheet no longer exists', 404);
    if (!services.sheets.canEdit(code, sheetId, player)) throw new UserError('Only the owner or the GM can cast from this sheet', 403);
    return sheet;
  }

  /** Linked tokens of a sheet: tell combat about concentration (best effort, per token). */
  async function concentrateTokens(room, player, sheetId, spell) {
    if (!services.combat) return;
    for (const tokenId of services.sheetlink?.tokensOf?.(room.code, sheetId) ?? []) {
      try {
        await rooms.invoke('combat:concentrate', room, player, { tokenId, spell });
      } catch {
        /* a token the caster does not control or cannot see: skip it */
      }
    }
  }

  rooms.on('spells:cast', { rate: 4 }, async ({ room, player, data }) => {
    const code = room.code;
    const sheet = sheetFor(code, player, data.sheetId);
    const d = sheet.data;
    let row = null;
    if (data.rowId) {
      row = d.spells.find((s) => s.id === validate.cleanId(data.rowId, 'spell'));
      if (!row) throw new UserError('That spell is not on the sheet', 404);
    }
    let spell = null;
    if (row) spell = (row.srd && byId.get(row.srd)) || byName.get(row.name.toLowerCase()) || null;
    else {
      spell = byId.get(validate.cleanString(data.srd, { max: 60, field: 'spell' })) ?? null;
      if (!spell) throw new UserError('Unknown spell', 404);
    }
    const slot = data.slot === undefined || data.slot === null || data.slot === '' ? null : String(data.slot);
    if (slot !== null && slot !== 'pact' && !/^[1-9]$/.test(slot)) throw new UserError('Unknown spell slot');
    const x = services.sheets.derive(d);
    // F-068: a multiclass sheet casts each class's spells with that class's ability.
    const stats = spellStatsFor(d, { source: row?.source ?? '', classes: spell?.classes ?? null }, x);
    let plan;
    try {
      plan = planCast(d, spell, row, {
        slot,
        ritual: validate.bool(data.ritual ?? false),
        spellMod: stats?.mod ?? 0,
        spellAttack: stats?.attack ?? 0,
        spellDC: stats?.dc ?? 10,
        charLevel: d.level,
      });
    } catch (err) {
      throw new UserError(err.message);
    }
    if ((plan.attack || plan.save) && !stats && !row?.attack) {
      throw new UserError('Choose a spellcasting ability on the sheet first');
    }
    const name = spell?.name ?? row.name;
    // F-067: an incapacitated (or dead) caster cannot cast; same rule as combat.
    const able = canAct(d.conditions, d.exhaustion);
    if (!able.actions) throw new UserError(`${d.name || 'This character'} can't cast spells right now (${able.reasons.join(', ')})`);
    // F-068 class features: rage blocks casting; metamagic, Agonizing Blast, Disciple of Life,
    // Empowered Evocation change the plan (validated and costed there; ops spent with the slot).
    const extras = services.features?.castPlan
      ? services.features.castPlan(code, sheet, spell, plan, {
          metamagic: Array.isArray(data.metamagic) ? data.metamagic.slice(0, 4) : [],
          targetIds: Array.isArray(data.targetIds) ? data.targetIds : null,
          player,
          source: row?.source ?? '',
        })
      : null;
    if (extras) {
      plan.ops.push(...extras.ops);
      if (extras.damageMod) {
        plan.damage = addMod(plan.damage, extras.damageMod);
        if (plan.attack) plan.attack.damage = addMod(plan.attack.damage, extras.damageMod);
        if (plan.save) plan.save.damage = addMod(plan.save.damage, extras.damageMod);
      }
      if (extras.healMod && plan.heal) plan.heal = addMod(plan.heal, extras.healMod);
    }
    const label = `${name}${plan.castLevel > plan.level ? ` (${levelLabel(plan.castLevel)})` : ''}`.slice(0, 60);
    let mode = MODES.has(data.mode) ? data.mode : 'normal';

    // Hand attacks and saves to combat first: if that fails (no target, combat
    // off), nothing has been spent yet.
    let combatId = null;
    if (validate.bool(data.combat ?? false) && (plan.attack || plan.save)) {
      if (!services.combat) throw new UserError('Combat automation is not available');
      const tokenId = data.tokenId ? validate.cleanId(data.tokenId, 'token') : null;
      if (tokenId && services.sheetlink?.sheetOf?.(code, tokenId) !== sheet.id) throw new UserError('That token is not linked to this sheet');
      const targetIds = Array.isArray(data.targetIds) ? data.targetIds : undefined;
      let res;
      if (plan.attack) {
        if (!tokenId) throw new UserError('Pick the token you cast from');
        res = await rooms.invoke('combat:attack', room, player, {
          attackerId: tokenId,
          targetIds,
          mode,
          custom: { name: label, toHit: plan.attack.toHit, damage: plan.attack.damage, damageType: plan.attack.damageType.split(' + ')[0] },
        });
      } else {
        res = await rooms.invoke('combat:save', room, player, {
          sourceId: tokenId ?? undefined,
          targetIds: data.templateId ? undefined : targetIds,
          templateId: data.templateId ? validate.cleanId(data.templateId, 'template') : undefined,
          ability: plan.save.ability,
          dc: plan.save.dc,
          damage: plan.save.damage,
          damageType: plan.save.damageType.split(' + ')[0],
          half: plan.save.half,
          label,
          concentration: !!plan.concentration && !!tokenId,
        });
      }
      combatId = res?.messageId ?? null;
    }

    // Spend the slot and set concentration (one atomic sheet update).
    const before = d.concentration;
    if (plan.ops.length) services.sheets.update(code, sheet.id, plan.ops);
    if (plan.concentration) await concentrateTokens(room, player, sheet.id, plan.concentration.slice(0, 60));

    // The spell card: what was cast, with the rolls combat did not make.
    const card = {
      type: CARD,
      v: 1,
      sheetId: sheet.id,
      caster: d.name,
      spell: spell ? { id: spell.id, name: spell.name, level: spell.level, school: spell.school } : { id: '', name, level: plan.level, school: '' },
      castLevel: plan.castLevel,
      slot: plan.slotLabel,
      ritual: plan.ritual,
      concentration: !!plan.concentration,
      dropped: plan.concentration && before && before !== plan.concentration ? before : null,
      castingTime: spell?.castingTime ?? '',
      range: spell?.range ?? '',
      duration: spell?.duration ?? '',
      area: spell?.area ?? null,
      combat: combatId,
      attack: null,
      damage: null,
      damageType: plan.damageType,
      save: plan.save ? { ability: plan.save.ability, dc: plan.save.dc, half: plan.save.half } : null,
      heal: null,
      summary: spell ? spell.desc[0].slice(0, 280) + (spell.desc[0].length > 280 ? '…' : '') : row.notes,
      features: extras?.notes?.length ? extras.notes.slice(0, 6) : undefined, // F-068: metamagic / invocation lines
    };
    if (!combatId) {
      if (plan.attack) {
        // Same path as sheet attack rolls: condition effects from services.rollAdjusters (F-067).
        // Through combat (above) the attack card applies them per target itself.
        const adjust = combineRollAdjustments(mode, (services.rollAdjusters ?? []).map((fn) => fn(code, { sheet, kind: 'spellattack', key: row?.id ?? null, mode, player })));
        if (adjust) mode = adjust.mode;
        const toHit = plan.attack.toHit + (adjust?.bonus ?? 0);
        const dice = (adjust?.dice ?? []).map((x) => `+${x}`).join('');
        card.attack = { toHit, mode, note: adjust?.notes.length ? adjust.notes.join('; ').slice(0, 160) : '', roll: roll(`${mode === 'adv' ? '2d20kh1' : mode === 'dis' ? '2d20kl1' : '1d20'}${toHit >= 0 ? '+' : '-'}${Math.abs(toHit)}${dice}`) };
      }
      if (plan.damage) card.damage = roll(plan.damage);
    }
    if (plan.heal) card.heal = roll(plan.heal);
    const allowed = services.chat?.ROLL_VISIBILITIES;
    const visibility = typeof data.visibility === 'string' && allowed?.has(data.visibility) ? data.visibility : 'public';
    let messageId = null;
    if (services.chat?.post) {
      const msg = services.chat.post(code, { kind: 'card', author: player, text: `${d.name} casts ${label}`, card, visibility });
      messageId = msg.id;
    }
    events.emit('spell:cast', { roomCode: code, sheetId: sheet.id, spell: card.spell, castLevel: plan.castLevel, by: player.id, tokenId: data.tokenId ?? null, targetIds: Array.isArray(data.targetIds) ? data.targetIds.slice(0, 30) : null });
    return { messageId, combat: combatId, castLevel: plan.castLevel, slotLabel: plan.slotLabel, concentration: plan.concentration };
  });

  rooms.on('spells:concentration', { rate: 6 }, async ({ room, player, data }) => {
    const sheet = sheetFor(room.code, player, data.sheetId);
    if (data.spell !== null) throw new UserError('Concentration starts by casting a spell');
    if (sheet.data.concentration) services.sheets.update(room.code, sheet.id, [{ op: 'set', path: ['concentration'], value: '' }]);
    await concentrateTokens(room, player, sheet.id, null);
    return {};
  });

  // Combat dropped a token's concentration (failed check, undo, token removed):
  // clear it on the linked sheet too.
  events.on('combat:concentration', ({ roomCode, tokenId, spell }) => {
    if (spell !== null || !roomCode || !services.sheets) return;
    const sheetId = services.sheetlink?.sheetOf?.(roomCode, tokenId);
    const sheet = sheetId ? services.sheets.get(roomCode, sheetId) : null;
    if (sheet?.data.concentration) {
      try {
        services.sheets.update(roomCode, sheetId, [{ op: 'set', path: ['concentration'], value: '' }]);
      } catch (err) {
        log.warn?.('[spells] could not clear concentration', err);
      }
    }
  });
}
