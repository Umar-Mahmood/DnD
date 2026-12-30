// Sheet <-> token link (F-019): a token can be tied to a character sheet.
//
// While linked, the token's hit points ARE the sheet's hit points: current,
// max and temp HP are mirrored both ways (token bar/quick box <-> sheet). The
// sheet is the source of truth when the link is made. The linked sheet also
// gives the initiative tracker its bonus (services.initiativeBonusSources) and
// is what the client's quick-roll menu rolls from.
//
// F-044 (v2): conditions and exhaustion are mirrored both ways too (sheet
// "Conditions" block <-> token badges), with the same loop-free equality checks
// as HP. On link the two sets are merged (union, higher exhaustion), then the
// sheet leads. Unlinked tokens keep token-only conditions. The sheet's AC is
// shown on linked tokens (sheetlink:state `ac`), visible to a player only when
// they know the link (token visible AND sheet viewable) AND the token's HP bar
// is visible to them; the GM always sees it. Compendium / encounter spawns may
// ask for an auto-created private NPC sheet per token (linkMonster); such
// sheets are deleted once their last linked token is gone.
//
// State (rooms ns "sheetlink"): { links: { [tokenId]: { sheetId, at } }, auto: { [sheetId]: true } }
//   A sheet may be linked to several tokens (copies on other scenes, a
//   duplicated scene); a token to at most one sheet.
//
// Socket events (client -> server):
//   sheetlink:link   { tokenId, sheetId }  needs control of the token (GM or owner)
//                                          AND edit rights on the sheet (GM or owner)
//   sheetlink:unlink { tokenId }           control of the token, or edit rights on its sheet
// Server -> client: sheetlink:state { links: { [tokenId]: sheetId }, ac: { [tokenId]: number } }, per player.
//
// Hidden information: a player only learns about a link when they may see the
// token (services.tokens.canSee: fog, GM layer, hidden, other scenes) AND may
// view the sheet (services.sheets.canView: private sheets). HP mirroring goes
// through services.tokenstatus, which filters HP per recipient as usual.
//
// services.sheetlink (e.g. for F-011 compendium monsters, F-031 combat):
//   sheetOf(code, tokenId) -> sheetId | null    tokensOf(code, sheetId) -> tokenIds
//   link(code, tokenId, sheetId)  (trusted)     unlink(code, tokenId)  (trusted)
//   acOf(code, tokenId) -> number | null (the linked sheet's AC; trusted, no visibility check)
//   linkMonster(code, tokenId, monster, { hp }) -> sheetId  (trusted: private NPC sheet from a
//     compendium stat block, linked to the token, removed with its last token)

import { CONDITION_KEYS } from '../../../public/js/modules/sheets-rules.js';
import { monsterSheetData } from './monster-sheet.js';

export const order = 130; // after tokens, tokenstatus, initiative, sheets (100) and scenes (120)

const NS = 'sheetlink';
const HP_FIELDS = new Set(['hp', 'hpMax', 'hpTemp', 'conditions', 'exhaustion']); // mirrored onto tokens
const INIT_FIELDS = new Set(['initBonus', 'abilities', 'jack', 'level']);

export function register({ rooms, services, events, validate, UserError, log }) {
  const linksOf = (code) => rooms.getState(code, NS, null)?.links ?? {};
  const tokensState = (code) => rooms.getState(code, 'tokens', null) ?? {};
  const isGM = (player) => rooms.isGM(player);

  const sheetOf = (code, tokenId) => linksOf(code)[tokenId]?.sheetId ?? null;
  const tokensOfSheet = (code, sheetId) =>
    Object.entries(linksOf(code))
      .filter(([, l]) => l.sheetId === sheetId)
      .map(([tokenId]) => tokenId);

  const canSeeToken = (code, token, player) => services.tokens?.canSee?.(code, token, player) ?? true;
  const canViewSheet = (code, sheetId, player) => !!services.sheets?.canView(code, sheetId, player);

  // ------------------------------------------------------------ views
  /** Who sees the token's HP bar sees its AC (same rule as tokenstatus; default 'owner'). */
  function seesHpBar(code, token, player) {
    if (isGM(player)) return true;
    const show = services.tokenstatus?.get?.(code, token.id)?.show ?? 'owner';
    return show === 'all' || (show === 'owner' && !!token.ownerId && token.ownerId === player.id);
  }

  /** What one player may know: { links: { tokenId: sheetId }, ac: { tokenId: number } }. */
  function viewFor(code, player) {
    const tokens = tokensState(code);
    const links = {};
    const ac = {};
    for (const [tokenId, l] of Object.entries(linksOf(code))) {
      const token = tokens[tokenId];
      if (!token) continue;
      if (!isGM(player) && !(canSeeToken(code, token, player) && canViewSheet(code, l.sheetId, player))) continue;
      const summary = services.sheets?.summary(code, l.sheetId);
      if (!summary) continue;
      links[tokenId] = l.sheetId;
      if (seesHpBar(code, token, player)) ac[tokenId] = summary.ac;
    }
    return { links, ac };
  }

  function broadcast(code) {
    const room = rooms.getRoom(code);
    if (!room) return;
    for (const pid of new Set(room.members.values())) {
      const player = room.players.get(pid);
      if (player) rooms.emitToPlayer(code, pid, 'sheetlink:state', viewFor(code, player));
    }
  }

  // Coalesced: a fog reveal or a scene move can touch many tokens at once.
  const pendingBroadcast = new Set();
  function scheduleBroadcast(code) {
    if (pendingBroadcast.has(code)) return;
    pendingBroadcast.add(code);
    queueMicrotask(() => {
      pendingBroadcast.delete(code);
      broadcast(code);
    });
  }

  // ---------------------------------------- HP / conditions mirroring
  /** What the token's HP should be for a sheet (token HP never goes below 0). */
  const hpFromSheet = (data) => ({
    hp: Math.max(0, data.hp),
    max: Math.max(0, data.hpMax),
    temp: Math.max(0, data.hpTemp),
  });
  const sameHp = (a, b) => !!a && !!b && a.hp === b.hp && a.max === b.max && a.temp === b.temp;

  /** Sheet conditions ({ prone: true, ... }) as the token's canonical list. */
  const conditionsFromSheet = (data) => CONDITION_KEYS.filter((k) => data.conditions?.[k]);
  const sameList = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => x === b[i]);
  const canonical = (list) => CONDITION_KEYS.filter((k) => list?.includes(k));

  /** Copy the sheet's HP, conditions and exhaustion onto one token (only the fields that differ). */
  function pushToToken(code, tokenId, data) {
    if (!services.tokenstatus?.set || !tokensState(code)[tokenId]) return;
    const want = hpFromSheet(data);
    const cur = services.tokenstatus.get(code, tokenId);
    // tokenstatus clamps hp to max; compare against the clamped value.
    const clamped = { ...want, hp: want.max > 0 ? Math.min(want.hp, want.max) : want.hp };
    const patch = sameHp(cur, clamped) ? {} : { ...want };
    const conditions = conditionsFromSheet(data);
    if (!sameList(canonical(cur?.conditions ?? []), conditions)) patch.conditions = conditions;
    const exhaustion = data.exhaustion ?? 0;
    if ((cur?.exhaustion ?? 0) !== exhaustion) patch.exhaustion = exhaustion;
    if (!Object.keys(patch).length) return;
    services.tokenstatus.set(code, tokenId, patch);
  }

  function pushSheet(code, sheetId) {
    const tokenIds = tokensOfSheet(code, sheetId);
    if (!tokenIds.length) return;
    const sheet = services.sheets?.get(code, sheetId);
    if (!sheet) return;
    for (const tokenId of tokenIds) pushToToken(code, tokenId, sheet.data);
  }

  /** Ops that make the sheet's conditions/exhaustion match a list and a level. */
  function conditionOps(d, conditions, exhaustion) {
    const ops = [];
    const want = new Set(conditions);
    for (const k of CONDITION_KEYS) {
      if (!!d.conditions?.[k] !== want.has(k)) ops.push({ op: 'set', path: ['conditions', k], value: want.has(k) });
    }
    if ((d.exhaustion ?? 0) !== exhaustion) ops.push({ op: 'set', path: ['exhaustion'], value: exhaustion });
    return ops;
  }

  /** A linked token's status changed (bar, quick box, condition badge, combat): write it to the sheet. */
  function pullFromToken(code, tokenId, status) {
    const sheetId = sheetOf(code, tokenId);
    if (!sheetId || !status) return;
    const sheet = services.sheets?.get(code, sheetId);
    if (!sheet) return;
    const d = sheet.data;
    const expected = hpFromSheet(d);
    if (expected.max > 0) expected.hp = Math.min(expected.hp, expected.max);
    const ops = [];
    // The token only reflects the sheet when they match. A sheet at negative HP
    // shows as 0 on the token: leave it alone then.
    if (!sameHp(status, expected)) {
      if (status.hp !== expected.hp) ops.push({ op: 'set', path: ['hp'], value: status.hp });
      if (status.max !== expected.max) ops.push({ op: 'set', path: ['hpMax'], value: status.max });
      if (status.temp !== expected.temp) ops.push({ op: 'set', path: ['hpTemp'], value: status.temp });
    }
    ops.push(...conditionOps(d, canonical(status.conditions ?? []), status.exhaustion ?? 0));
    if (!ops.length) return;
    try {
      services.sheets.update(code, sheetId, ops); // fires sheet:updated -> other linked tokens follow
    } catch (err) {
      log.warn?.(`[sheetlink] could not update sheet ${sheetId}: ${err.message}`);
    }
  }

  // ------------------------------------------------------------- links
  function link(code, tokenId, sheetId, { auto = false } = {}) {
    if (!tokensState(code)[tokenId]) throw new UserError('Token not found', 404);
    const sheet = services.sheets?.get(code, sheetId);
    if (!sheet) throw new UserError('That character sheet no longer exists', 404);
    const previous = sheetOf(code, tokenId);
    rooms.mutate(code, NS, { links: {} }, (st) => {
      st.links ??= {};
      st.links[tokenId] = { sheetId, at: Date.now() };
      if (auto) (st.auto ??= {})[sheetId] = true;
    });
    // Conditions already on the token are kept: merge them into the sheet
    // (union, higher exhaustion); sheet:updated then brings every linked token in step.
    const status = services.tokenstatus?.get?.(code, tokenId);
    if (status) {
      const merged = [...new Set([...conditionsFromSheet(sheet.data), ...(status.conditions ?? [])])];
      const ops = conditionOps(sheet.data, canonical(merged), Math.max(sheet.data.exhaustion ?? 0, status.exhaustion ?? 0));
      if (ops.length) {
        try {
          services.sheets.update(code, sheetId, ops);
        } catch (err) {
          log.warn?.(`[sheetlink] could not merge conditions into ${sheetId}: ${err.message}`);
        }
      }
    }
    pushSheet(code, sheetId);
    services.initiative?.refreshBonus?.(code, tokenId);
    if (previous && previous !== sheetId) collectAuto(code, previous);
    broadcast(code);
  }

  function unlink(code, tokenId) {
    const sheetId = sheetOf(code, tokenId);
    if (!sheetId) return false;
    rooms.mutate(code, NS, { links: {} }, (st) => {
      delete st.links[tokenId];
    });
    // The token keeps its HP and conditions (now token-only); AC leaves with the link.
    collectAuto(code, sheetId);
    broadcast(code);
    return true;
  }

  /** Delete an auto-created NPC sheet once no token is linked to it any more. */
  function collectAuto(code, sheetId) {
    const st = rooms.getState(code, NS, null);
    if (!st?.auto?.[sheetId] || tokensOfSheet(code, sheetId).length) return;
    delete st.auto[sheetId];
    rooms.setState(code, NS, st);
    try {
      services.sheets?.remove?.(code, sheetId); // fires sheet:removed (nothing left to unlink)
    } catch (err) {
      log.warn?.(`[sheetlink] could not remove NPC sheet ${sheetId}: ${err.message}`);
    }
  }

  /** Drop links whose token or sheet is gone (keeps the namespace bounded). */
  function prune(code) {
    const st = rooms.getState(code, NS, null);
    if (!st?.links) return false;
    const tokens = tokensState(code);
    let changed = false;
    const orphans = new Set();
    for (const [tokenId, l] of Object.entries(st.links)) {
      if (!tokens[tokenId] || !services.sheets?.summary(code, l.sheetId)) {
        delete st.links[tokenId];
        orphans.add(l.sheetId);
        changed = true;
      }
    }
    for (const sheetId of Object.keys(st.auto ?? {})) {
      if (!services.sheets?.summary(code, sheetId)) {
        delete st.auto[sheetId];
        changed = true;
      } else if (!tokensOfSheet(code, sheetId).length) orphans.add(sheetId);
    }
    if (changed) rooms.setState(code, NS, st);
    for (const sheetId of orphans) collectAuto(code, sheetId);
    return changed;
  }

  /** Create a private NPC sheet for a spawned monster token and link them (F-044). */
  function linkMonster(code, tokenId, monster, { hp } = {}) {
    const token = tokensState(code)[tokenId];
    if (!token) throw new UserError('Token not found', 404);
    if (!services.sheets?.create) throw new UserError('Character sheets are not available', 503);
    const data = monsterSheetData(monster, { name: token.name, hp, color: token.color });
    const sheet = services.sheets.create(code, { data, ownerId: null, private: true });
    link(code, tokenId, sheet.id, { auto: true });
    return sheet.id;
  }

  // ----------------------------------------------------------- sockets
  const findToken = (code, id, player) => {
    const token = tokensState(code)[validate.cleanId(id, 'token id')];
    if (!token || !canSeeToken(code, token, player)) throw new UserError('Token not found', 404);
    return token;
  };
  const controlsToken = (player, token) => isGM(player) || (!!token.ownerId && token.ownerId === player.id);

  rooms.on('sheetlink:link', { rate: 5 }, ({ room, player, data }) => {
    const token = findToken(room.code, data.tokenId, player);
    if (!controlsToken(player, token)) throw new UserError('You do not control that token', 403);
    const sheetId = validate.cleanId(data.sheetId, 'sheet');
    if (!services.sheets?.canView(room.code, sheetId, player)) throw new UserError('That character sheet no longer exists', 404);
    if (!services.sheets.canEdit(room.code, sheetId, player)) throw new UserError('You can only link sheets you control', 403);
    link(room.code, token.id, sheetId);
    return { tokenId: token.id, sheetId };
  });

  rooms.on('sheetlink:unlink', { rate: 5 }, ({ room, player, data }) => {
    const token = findToken(room.code, data.tokenId, player);
    const sheetId = sheetOf(room.code, token.id);
    if (!sheetId) return { unlinked: false };
    if (!controlsToken(player, token) && !services.sheets?.canEdit(room.code, sheetId, player)) {
      throw new UserError('You do not control that token', 403);
    }
    return { unlinked: unlink(room.code, token.id) };
  });

  rooms.onSync(({ socket, room, player }) => {
    prune(room.code);
    socket.emit('sheetlink:state', viewFor(room.code, player));
  });

  // ------------------------------------------------------ domain events
  events.on('sheet:updated', ({ roomCode, id, ops }) => {
    if (!tokensOfSheet(roomCode, id).length) return;
    const paths = ops ? ops.map((o) => o.path?.[0]) : null; // null: whole sheet replaced
    if (!paths || paths.some((p) => HP_FIELDS.has(p))) pushSheet(roomCode, id);
    if (!paths || paths.some((p) => INIT_FIELDS.has(p))) {
      for (const tokenId of tokensOfSheet(roomCode, id)) services.initiative?.refreshBonus?.(roomCode, tokenId);
    }
    if (!paths || paths.includes('ac')) scheduleBroadcast(roomCode); // AC shown on the tokens
  });

  // Last known HP-bar visibility per linked token: AC follows it, so re-send on change.
  const lastShow = new Map(); // `${code}:${tokenId}` -> show
  events.on('room:deleted', ({ roomCode }) => {
    for (const k of lastShow.keys()) if (k.startsWith(`${roomCode}:`)) lastShow.delete(k);
  });
  events.on('tokenstatus:changed', ({ roomCode, tokenId, status }) => {
    if (!linksOf(roomCode)[tokenId]) return;
    const key = `${roomCode}:${tokenId}`;
    if (lastShow.get(key) !== status?.show) scheduleBroadcast(roomCode); // also the first event after a restart
    lastShow.set(key, status?.show);
    pullFromToken(roomCode, tokenId, status);
  });

  events.on('sheet:removed', ({ roomCode, id }) => {
    const st = rooms.getState(roomCode, NS, null);
    if (st?.auto?.[id]) {
      delete st.auto[id];
      rooms.setState(roomCode, NS, st);
    }
    const tokenIds = tokensOfSheet(roomCode, id);
    if (!tokenIds.length) return;
    rooms.mutate(roomCode, NS, { links: {} }, (s) => {
      for (const t of tokenIds) delete s.links[t];
    });
    broadcast(roomCode);
  });
  // Owner / privacy changed: who may know about the link changed too.
  events.on('sheet:meta', ({ roomCode, id }) => {
    if (tokensOfSheet(roomCode, id).length) scheduleBroadcast(roomCode);
  });

  events.on('token:removed', ({ roomCode, tokenId }) => {
    lastShow.delete(`${roomCode}:${tokenId}`);
    const st = rooms.getState(roomCode, NS, null);
    const sheetId = st?.links?.[tokenId]?.sheetId;
    if (!sheetId) return;
    delete st.links[tokenId];
    rooms.setState(roomCode, NS, st);
    // Clients drop the link together with the token. An auto NPC sheet goes with its last token.
    collectAuto(roomCode, sheetId);
  });
  events.on('token:visibility', ({ roomCode, tokenId }) => {
    if (linksOf(roomCode)[tokenId]) scheduleBroadcast(roomCode);
  });
  events.on('token:updated', ({ roomCode, token }) => {
    if (token && linksOf(roomCode)[token.id]) scheduleBroadcast(roomCode);
  });
  // A duplicated scene copies its tokens: the copies stay linked to the same sheets.
  events.on('map:duplicated', ({ roomCode, tokenIds }) => {
    const links = linksOf(roomCode);
    const copies = Object.entries(tokenIds ?? {}).filter(([from]) => links[from]);
    if (!copies.length) return;
    rooms.mutate(roomCode, NS, { links: {} }, (st) => {
      for (const [from, to] of copies) st.links[to] = { sheetId: links[from].sheetId, at: Date.now() };
    });
    // GM sockets are re-synced by scenes right after this event.
  });

  // ------------------------------------------------- initiative bonus
  (services.initiativeBonusSources ??= []).push((code, tokenId) => {
    const sheetId = sheetOf(code, tokenId);
    if (!sheetId) return null;
    return services.sheets?.summary(code, sheetId)?.init ?? null;
  });

  services.sheetlink = {
    sheetOf,
    tokensOf: tokensOfSheet,
    link: (code, tokenId, sheetId, opts) => link(code, tokenId, sheetId, opts), // opts.auto: removed with its last token (F-051)
    unlink: (code, tokenId) => unlink(code, tokenId),
    acOf: (code, tokenId) => {
      const sheetId = sheetOf(code, tokenId);
      return sheetId ? (services.sheets?.summary(code, sheetId)?.ac ?? null) : null;
    },
    linkMonster,
  };
}
