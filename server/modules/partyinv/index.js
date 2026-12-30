// Shared party inventory & loot (F-049).
//
// A room-wide party stash (items + a coin purse), a GM "pending loot" pile
// players can claim from, transfers to and from character sheets, fair splits,
// SRD 5.1 item references with their rules text, encumbrance per sheet, and a
// transaction log the GM can undo.
//
// Every change is a list of primitive *effects* run by execute():
//   { t: 'item',       pile, item, dq }          stash/pending stack +dq (0 removes; missing + dq>0 re-creates `item`)
//   { t: 'edit',       pile, id, before, after } field changes of one entry
//   { t: 'coins',      pile, delta }             purse ('stash') or pending coins
//   { t: 'sheetItem',  sheetId, item, dq }       a sheet's inventory entry (same rules as 'item')
//   { t: 'sheetCoins', sheetId, delta }          a sheet's currency
// execute() first runs everything on copies (stash state and sheet data, with
// the sheets module's own op validation), so an action either fully happens
// or fails with a message. Undo runs the inverse effects through the same path,
// so it fails cleanly when the world has moved on (e.g. the potion was drunk).
// All of it is synchronous, so two players grabbing the last rope cannot both win.
//
// Hidden information: the server sends each viewer their own view. Hidden
// items never reach players or spectators; unidentified items show only their
// placeholder name, quantity and weight. Log lines and chat cards carry a
// separate public text (or none).
//
// Socket events (client -> server), acks { ok, ... }:
//   partyinv:get                                   -> { state }           (spectator-safe)
//   partyinv:srd:search { q }                      -> { results }         (spectator-safe)
//   partyinv:srd:get { key }                       -> { item }            (spectator-safe; rules text)
//   partyinv:add { pile, item }                    stash: GM or players with "add"; pending: GM
//   partyinv:edit { pile, id, patch }              GM any field; players (with "add") name/notes/tags/weight/value of visible items
//   partyinv:remove { pile, id, qty? }        (GM) discard
//   partyinv:move { pile, id, qty, to }            pending <-> stash (GM; players may claim pending -> stash)
//   partyinv:take { pile, id, qty, sheetId }       to a sheet's inventory (players: own sheet + "take" / "claim")
//   partyinv:give { sheetId, itemId, qty }         sheet -> stash (players: own sheet + "add")
//   partyinv:coins { op, pile?, coins?, sheetId?, from?, to?, amount? }
//        op: adjust (GM, signed), deposit (sheet -> purse), withdraw (purse -> sheet), exchange, consolidate,
//            collect (pending loot coins -> purse; GM or players with "claim")
//   partyinv:split { pile, sheetIds, convert }  (GM) coins split evenly onto sheets, remainder stays
//   partyinv:distribute { plan: [{ id, qty, sheetId }] } (GM) pending items onto sheets (fair-split helper)
//   partyinv:loot { text? | recipe? | items?, coins?, hidden? } (GM) into the pending pile
//   partyinv:undo { id }                      (GM)
//   partyinv:settings { add?, take?, claim?, variant?, coinWeight? } (GM)
// Server -> client: partyinv:state { ...view } (each viewer their own).
// Chat card type 'partyinv' (claims, takes, gifts, loot drops, splits).
// services.partyinv: { state(code), view(code, player), execute(code, player, effects, log) }.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  COINS, LIMITS, InvError, emptyCoins, cleanCoins, addCoins, negate, isZero, consolidate, exchange, splitCoins, splitDelta,
  formatCoins, formatGp, cleanItemFields, itemView, shownName, sameStack, encumbrance, parseLootText, lootFromResult, SRD_KEY_RE,
} from '../../../public/js/modules/partyinv-logic.js';
import { applyOp, SheetError, LIMITS as SHEET_LIMITS } from '../../../public/js/modules/sheets-rules.js';

export const order = 175; // after sheets (100), chat and generators (170)

const NS = 'partyinv';
const CARD = 'partyinv';
const PILES = new Set(['stash', 'pending']);
const SHEET_NOTES = 200; // sheets-rules inventory notes max
const SHEET_NAME = 60;
const ITEM_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const newId = () => crypto.randomBytes(9).toString('base64url').replace(/[^A-Za-z0-9]/g, 'x').slice(0, 12);
const logId = () => `l${crypto.randomBytes(6).toString('hex')}`;
const DEFAULT_SETTINGS = { add: true, take: true, claim: true, variant: false, coinWeight: false };

// ------------------------------------------------------------ SRD items
let srdCache = null;
/** SRD 5.1 items: { k, n, c, r?, w, v, t, s? } (see scripts/partyinv-srd-build.js). Loaded lazily. */
export function srdItems() {
  if (srdCache) return srdCache;
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), 'srd-items.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const byKey = new Map();
  const byName = new Map();
  for (const it of data.items) {
    byKey.set(it.k, it);
    if (!byName.has(it.n.toLowerCase())) byName.set(it.n.toLowerCase(), it); // gear before magic items ("Potion of healing")
  }
  srdCache = { list: data.items, byKey, byName };
  return srdCache;
}
const srdSummary = (it) => ({ key: it.k, name: it.n, category: it.c, rarity: it.r ?? null, weight: it.w, value: it.v });

/** A fresh, valid state from anything (also used by the backup contributor). */
export function cleanState(raw, { fresh = false, keepLog = true } = {}) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const srd = srdItems();
  const items = (list, max) => {
    const out = [];
    const ids = new Set();
    for (const it of Array.isArray(list) ? list : []) {
      if (out.length >= max) break;
      if (!it || typeof it !== 'object') continue;
      const f = cleanItemFields(it);
      if (f.srd && !srd.byKey.has(f.srd)) f.srd = null;
      let id = !fresh && typeof it.id === 'string' && ITEM_ID_RE.test(it.id) ? it.id : newId();
      while (ids.has(id)) id = newId();
      ids.add(id);
      out.push({ id, ...f, addedBy: !fresh && typeof it.addedBy === 'string' ? it.addedBy : null, addedAt: Number.isFinite(it.addedAt) ? it.addedAt : Date.now() });
    }
    return out;
  };
  const settings = { ...DEFAULT_SETTINGS };
  for (const k of Object.keys(DEFAULT_SETTINGS)) if (typeof s.settings?.[k] === 'boolean') settings[k] = s.settings[k];
  let coins;
  let pendingCoins;
  try {
    coins = cleanCoins(s.coins);
    pendingCoins = cleanCoins(s.pendingCoins);
  } catch {
    coins = emptyCoins();
    pendingCoins = emptyCoins();
  }
  const log = keepLog && Array.isArray(s.log) ? s.log.filter((e) => e && typeof e === 'object' && typeof e.id === 'string').slice(-LIMITS.log) : [];
  return { settings, items: items(s.items, LIMITS.stash), pending: items(s.pending, LIMITS.pending), coins, pendingCoins, log };
}

export function register({ rooms, services, events, validate, UserError, log: logger }) {
  const isGM = (p) => rooms.isGM(p);
  const isSpectator = (p) => (rooms.isSpectator ? rooms.isSpectator(p) : p?.role === 'spectator');
  const roomState = (code) => {
    const s = rooms.getState(code, NS, null);
    return s ? s : cleanState(null);
  };
  const pileOf = (s, pile) => (pile === 'pending' ? s.pending : s.items);
  const pileName = (pile) => (pile === 'pending' ? 'pending loot' : 'party stash');
  const coinsKey = (pile) => (pile === 'pending' ? 'pendingCoins' : 'coins');
  const fail = (err) => {
    if (err instanceof InvError || err instanceof SheetError) throw new UserError(err.message);
    throw err;
  };

  // --------------------------------------------------------- arguments
  const pileArg = (v) => {
    if (!PILES.has(v)) throw new UserError('Unknown pile');
    return v;
  };
  const idArg = (v, what = 'item') => {
    if (typeof v !== 'string' || !ITEM_ID_RE.test(v)) throw new UserError(`Invalid ${what}`);
    return v;
  };
  const qtyArg = (v, max) => {
    if (v === undefined || v === null) return max;
    const n = validate.clampInt(v, 1, LIMITS.qty, { field: 'quantity' });
    return n;
  };
  const sheetsSvc = () => {
    if (!services.sheets?.get) throw new UserError('Character sheets are not available', 503);
    return services.sheets;
  };
  function sheetArg(code, player, raw, { mustEdit = true } = {}) {
    const id = idArg(raw, 'sheet');
    const svc = sheetsSvc();
    const sheet = svc.get(code, id);
    if (!sheet || !svc.canView(code, id, player)) throw new UserError('That character sheet no longer exists', 404);
    if (mustEdit && !svc.canEdit(code, id, player)) throw new UserError('You can only move items to and from your own sheets', 403);
    return sheet;
  }
  const settingsOf = (code) => roomState(code).settings;
  function requirePerm(code, player, perm, label) {
    if (isSpectator(player)) throw new UserError('Spectators can only watch', 403);
    if (isGM(player)) return;
    if (!settingsOf(code)[perm]) throw new UserError(`The GM has not allowed players to ${label}`, 403);
  }
  /** The entry a viewer may act on (hidden ones are "not found" for players: no existence leak). */
  function findVisible(s, pile, id, player) {
    const item = pileOf(s, pile).find((x) => x.id === id);
    if (!item || (!isGM(player) && item.hidden)) throw new UserError('That item is no longer there', 404);
    return item;
  }

  // --------------------------------------------------------- execution
  function applyStash(draft, e) {
    if (e.t === 'item') {
      const list = pileOf(draft, e.pile);
      const at = list.findIndex((x) => x.id === e.item.id);
      if (at >= 0) {
        const qty = list[at].qty + e.dq;
        if (qty < 0) throw new InvError(`Only ${list[at].qty} × ${shownName(list[at])} left`);
        if (qty > LIMITS.qty) throw new InvError('That stack is too large');
        if (qty === 0) list.splice(at, 1);
        else list[at].qty = qty;
      } else if (e.dq > 0) {
        if (list.length >= (e.pile === 'pending' ? LIMITS.pending : LIMITS.stash)) throw new InvError(`The ${pileName(e.pile)} is full`);
        list.push({ ...structuredClone(e.item), qty: e.dq });
      } else if (e.dq < 0) {
        throw new InvError(`${shownName(e.item)} is no longer in the ${pileName(e.pile)}`);
      }
    } else if (e.t === 'edit') {
      const item = pileOf(draft, e.pile).find((x) => x.id === e.id);
      if (!item) throw new InvError('That item is no longer there');
      Object.assign(item, structuredClone(e.after));
    } else if (e.t === 'coins') {
      draft[coinsKey(e.pile)] = addCoins(draft[coinsKey(e.pile)], e.delta);
    }
  }

  /** Sheet ops for the sheet effects, validated on a copy of each sheet. Map sheetId -> ops. */
  function planSheets(code, effects) {
    const plans = new Map(); // id -> { data, ops }
    for (const e of effects) {
      if (e.t !== 'sheetItem' && e.t !== 'sheetCoins') continue;
      let plan = plans.get(e.sheetId);
      if (!plan) {
        const sheet = sheetsSvc().get(code, e.sheetId);
        if (!sheet) throw new InvError('That character sheet no longer exists');
        plan = { data: structuredClone(sheet.data), ops: [], name: sheet.data.name };
        plans.set(e.sheetId, plan);
      }
      const push = (op) => {
        applyOp(plan.data, op);
        plan.ops.push(op);
      };
      if (e.t === 'sheetCoins') {
        let next;
        try {
          next = addCoins(plan.data.currency, e.delta);
        } catch (err) {
          throw new InvError(`${plan.name}: ${err.message}`);
        }
        for (const k of COINS) if (next[k] !== plan.data.currency[k]) push({ op: 'set', path: ['currency', k], value: next[k] });
      } else {
        const cur = plan.data.inventory.find((x) => x.id === e.item.id);
        if (cur) {
          const qty = cur.qty + e.dq;
          if (qty < 0) throw new InvError(`${plan.name} only has ${cur.qty} × ${cur.name}`);
          if (qty > LIMITS.qty) throw new InvError('That stack is too large');
          if (qty === 0) push({ op: 'remove', path: ['inventory'], id: cur.id });
          else push({ op: 'set', path: ['inventory', cur.id, 'qty'], value: qty });
        } else if (e.dq > 0) {
          if (plan.data.inventory.length >= SHEET_LIMITS.inventory) throw new InvError(`${plan.name}'s inventory is full`);
          push({ op: 'add', path: ['inventory'], item: { ...e.item, qty: e.dq } });
        } else if (e.dq < 0) {
          throw new InvError(`${e.item.name} is no longer on ${plan.name}'s sheet`);
        }
      }
    }
    for (const plan of plans.values()) {
      if (JSON.stringify(plan.data).length > SHEET_LIMITS.sheetBytes) throw new InvError(`${plan.name}'s sheet is too large`);
    }
    return plans;
  }

  /**
   * Run effects atomically and log them. `entry` = { gm, pub, card? } texts.
   * Returns the log entry.
   */
  function execute(code, player, effects, entry, { undoOf = null } = {}) {
    const draft = structuredClone(roomState(code));
    let plans;
    try {
      for (const e of effects) applyStash(draft, e);
      plans = planSheets(code, effects);
    } catch (err) {
      fail(err);
    }
    for (const [id, plan] of plans) {
      for (let i = 0; i < plan.ops.length; i += SHEET_LIMITS.opsPerUpdate) {
        services.sheets.update(code, id, plan.ops.slice(i, i + SHEET_LIMITS.opsPerUpdate), { client: 'partyinv' });
      }
    }
    const rec = {
      id: logId(),
      t: Date.now(),
      by: player?.id ?? null,
      byName: player?.name ?? 'GM',
      gm: String(entry.gm).slice(0, 400),
      pub: entry.pub == null ? null : String(entry.pub).slice(0, 400),
      effects: undoOf ? [] : effects,
      undone: false,
      ...(undoOf ? { undoOf } : {}),
    };
    if (undoOf) {
      const orig = draft.log.find((x) => x.id === undoOf);
      if (orig) orig.undone = true;
    }
    draft.log.push(rec);
    if (draft.log.length > LIMITS.log) draft.log.splice(0, draft.log.length - LIMITS.log);
    rooms.setState(code, NS, draft);
    broadcast(code);
    if (entry.card) postCard(code, player, entry.card);
    return rec;
  }

  const inverse = (effects) =>
    [...effects].reverse().map((e) => {
      if (e.t === 'item' || e.t === 'sheetItem') return { ...e, dq: -e.dq };
      if (e.t === 'edit') return { ...e, before: e.after, after: e.before };
      return { ...e, delta: negate(e.delta) };
    });

  // ------------------------------------------------------------ views
  function partyOf(code, player) {
    const svc = services.sheets;
    if (!svc?.list) return [];
    const room = rooms.getRoom(code);
    const s = settingsOf(code);
    const online = new Set(rooms.presence(code).filter((p) => p.online).map((p) => p.id));
    const out = [];
    for (const sheet of svc.list(code)) {
      if (!sheet.ownerId) continue;
      const owner = room?.players.get(sheet.ownerId);
      if (owner && isGM(owner)) continue; // the GM's own sheets are not party members
      if (!svc.canView(code, sheet.id, player)) continue;
      const enc = encumbrance(sheet.data, { variant: s.variant, coins: s.coinWeight });
      out.push({
        sheetId: sheet.id,
        name: sheet.data.name,
        ownerId: sheet.ownerId,
        ownerName: owner?.name ?? null,
        online: online.has(sheet.ownerId),
        color: sheet.data.color,
        mine: sheet.ownerId === player?.id,
        canEdit: svc.canEdit(code, sheet.id, player),
        enc,
      });
    }
    return out;
  }

  function viewFor(code, player) {
    const s = roomState(code);
    const gm = !!player && isGM(player);
    const vis = (list) => list.map((it) => itemView(it, gm)).filter(Boolean);
    const logView = s.log
      .filter((e) => gm || e.pub)
      .slice(-LIMITS.logView)
      .map((e) => ({
        id: e.id,
        t: e.t,
        byName: e.byName,
        text: gm ? e.gm : e.pub,
        undone: !!e.undone,
        ...(gm ? { canUndo: !e.undone && !e.undoOf && Array.isArray(e.effects) && e.effects.length > 0, undoOf: e.undoOf ?? null } : {}),
      }));
    return {
      gm,
      settings: { ...s.settings },
      items: vis(s.items),
      pending: vis(s.pending),
      coins: { ...s.coins },
      pendingCoins: { ...s.pendingCoins },
      log: logView,
      party: partyOf(code, player),
    };
  }

  function broadcast(code) {
    const room = rooms.getRoom(code);
    if (!room) return;
    for (const p of room.players.values()) rooms.emitToPlayer(code, p.id, 'partyinv:state', viewFor(code, p));
  }

  // Sheet changes move the encumbrance numbers: re-send (debounced) when they matter.
  const timers = new Map();
  function soon(code) {
    if (timers.has(code)) return;
    timers.set(
      code,
      setTimeout(() => {
        timers.delete(code);
        if (rooms.getRoom(code)) broadcast(code);
      }, 300)
    );
  }
  const RELEVANT = new Set(['inventory', 'currency', 'abilities', 'name', 'color']);
  events.on('sheet:updated', ({ roomCode, ops }) => {
    if (!ops || ops.some((o) => RELEVANT.has(o.path?.[0]))) soon(roomCode);
  });
  for (const ev of ['sheet:created', 'sheet:removed', 'sheet:meta']) events.on(ev, ({ roomCode }) => soon(roomCode));
  events.on('room:deleted', ({ roomCode }) => {
    clearTimeout(timers.get(roomCode));
    timers.delete(roomCode);
  });
  events.on('server:shutdown', () => {
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
  });

  rooms.onSync(({ socket, room, player }) => socket.emit('partyinv:state', viewFor(room.code, player)));

  // ------------------------------------------------------------ chat cards
  services.chat?.registerCard?.(CARD, (msg, viewer) => {
    const c = msg.card;
    if (!c || c.type !== CARD) return null;
    if (viewer && isGM(viewer)) return { ...msg, card: { type: CARD, title: c.gm.title, lines: c.gm.lines, kind: c.kind } };
    if (!c.pub) return null;
    return { ...msg, card: { type: CARD, title: c.pub.title, lines: c.pub.lines, kind: c.kind } };
  });
  function postCard(code, player, card) {
    if (!services.chat?.post) return;
    try {
      services.chat.post(code, {
        kind: 'card',
        author: player,
        text: card.pub?.title ?? 'Party inventory',
        card: { type: CARD, kind: card.kind, gm: card.gm, pub: card.pub ?? null },
      });
    } catch (err) {
      logger.warn?.(`[partyinv] chat card failed: ${err.message}`);
    }
  }
  /** Card + log texts from lines [{ gm, pub|null }]. */
  function texts(kind, gmTitle, pubTitle, lines) {
    const gmLines = lines.map((l) => l.gm).slice(0, 30);
    const pubLines = lines.map((l) => l.pub).filter(Boolean).slice(0, 30);
    const pub = pubTitle && (pubLines.length || !lines.length) ? { title: pubTitle, lines: pubLines } : null;
    return {
      gm: [gmTitle, gmLines.join('; ')].filter(Boolean).join(': '),
      pub: pub ? [pubTitle, pubLines.join('; ')].filter(Boolean).join(': ') : null,
      card: { kind, gm: { title: gmTitle, lines: gmLines }, pub },
    };
  }
  const itemLine = (item, qty) => {
    const base = `${qty} × ${item.name}`;
    return {
      gm: `${base}${item.hidden ? ' (hidden)' : ''}${item.unid ? ` (unidentified as “${shownName(item)}”)` : ''}`,
      pub: item.hidden ? null : `${qty} × ${shownName(item)}`,
    };
  };

  // ------------------------------------------------------------ handlers
  const W = { rate: 8 };

  rooms.on('partyinv:get', { rate: 5, spectator: true }, ({ room, player }) => ({ state: viewFor(room.code, player) }));

  rooms.on('partyinv:srd:search', { rate: 10, spectator: true }, ({ data }) => {
    const q = validate.cleanString(data.q ?? '', { max: 60, allowEmpty: true, field: 'search' }).toLowerCase();
    const { list } = srdItems();
    const hits = [];
    if (q.length >= 2) {
      for (const it of list) {
        const n = it.n.toLowerCase();
        const score = n === q ? 0 : n.startsWith(q) ? 1 : n.includes(q) ? 2 : -1;
        if (score >= 0) hits.push([score, it]);
      }
    }
    hits.sort((a, b) => a[0] - b[0] || a[1].n.localeCompare(b[1].n));
    return { results: hits.slice(0, 20).map(([, it]) => srdSummary(it)) };
  });

  rooms.on('partyinv:srd:get', { rate: 10, spectator: true }, ({ room, player, data }) => {
    // Either an SRD key or an entry in a pile (players only for entries they may see identified).
    let key = null;
    if (typeof data.key === 'string') key = data.key;
    else if (data.pile !== undefined) {
      const item = findVisible(roomState(room.code), pileArg(data.pile), idArg(data.id), player);
      if (item.unid && !isGM(player)) throw new UserError('Nobody has identified that item yet', 404);
      key = item.srd;
    }
    const it = key && SRD_KEY_RE.test(key) ? srdItems().byKey.get(key) : null;
    if (!it) throw new UserError('No SRD entry for that item', 404);
    return { item: { ...srdSummary(it), section: it.s ?? null, text: it.t, attribution: 'SRD 5.1, Wizards of the Coast LLC, CC BY 4.0' } };
  });

  function newEntry(fields, player) {
    return { id: newId(), ...fields, addedBy: player?.id ?? null, addedAt: Date.now() };
  }
  function srdFill(fields, raw) {
    if (!fields.srd) return fields;
    const it = srdItems().byKey.get(fields.srd);
    if (!it) return { ...fields, srd: null };
    // Fill the blanks from the SRD entry (explicit values win).
    if (!raw || raw.name === undefined || raw.name === '') fields.name = it.n.slice(0, LIMITS.name);
    if (!raw || raw.weight === undefined || raw.weight === '') fields.weight = it.w;
    if (!raw || raw.value === undefined || raw.value === '') fields.value = it.v;
    return fields;
  }
  /** An effect adding `fields` to a pile, merged into a matching stack. */
  function addEffect(s, pile, fields, player) {
    const existing = pileOf(s, pile).find((x) => sameStack(x, fields));
    if (existing) return { t: 'item', pile, item: structuredClone(existing), dq: fields.qty };
    const { qty, ...rest } = fields;
    return { t: 'item', pile, item: newEntry(rest, player), dq: qty };
  }

  rooms.on('partyinv:add', W, ({ room, player, data }) => {
    const pile = pileArg(data.pile ?? 'stash');
    if (pile === 'pending' && !isGM(player)) throw new UserError('Only the GM can drop loot', 403);
    requirePerm(room.code, player, 'add', 'add to the stash');
    const raw = validate.asObject(data.item ?? {}, 'item');
    const fields = srdFill(cleanItemFields(raw), raw);
    if (!isGM(player)) Object.assign(fields, { hidden: false, unid: false, alias: '' });
    const s = roomState(room.code);
    const eff = addEffect(s, pile, fields, player);
    const line = itemLine({ ...eff.item, ...fields }, fields.qty);
    const t = texts('add', `${player.name} added to the ${pileName(pile)}`, `${player.name} added to the ${pileName(pile)}`, [line]);
    const rec = execute(room.code, player, [eff], { gm: t.gm, pub: t.pub });
    return { id: eff.item.id, log: rec.id };
  });

  const PLAYER_EDIT = new Set(['name', 'notes', 'tags', 'weight', 'value', 'srd']);
  rooms.on('partyinv:edit', W, ({ room, player, data }) => {
    const pile = pileArg(data.pile ?? 'stash');
    const id = idArg(data.id);
    const s = roomState(room.code);
    const item = findVisible(s, pile, id, player);
    const gm = isGM(player);
    if (!gm) {
      requirePerm(room.code, player, 'add', 'edit the stash');
      if (pile !== 'stash' || item.unid) throw new UserError('Only the GM can change that item', 403);
    }
    const raw = validate.asObject(data.patch ?? {}, 'patch');
    const patch = cleanItemFields(raw, { partial: true });
    delete patch.qty; // quantities change through add / take / remove, so the log stays meaningful
    if (patch.srd && !srdItems().byKey.has(patch.srd)) patch.srd = null;
    for (const k of Object.keys(patch)) if (!gm && !PLAYER_EDIT.has(k)) delete patch[k];
    const before = {};
    const after = {};
    for (const [k, v] of Object.entries(patch)) {
      if (JSON.stringify(item[k]) === JSON.stringify(v)) continue;
      before[k] = structuredClone(item[k]);
      after[k] = v;
    }
    if (!Object.keys(after).length) return { changed: false };
    const next = { ...item, ...after };
    let gmText = `${player.name} edited ${item.name}`;
    let pub = item.hidden && next.hidden ? null : `${player.name} edited ${shownName(next)}`;
    if ('unid' in after && !after.unid && item.unid) {
      gmText = `${player.name} identified ${shownName(item)} as ${next.name}`;
      pub = next.hidden ? null : `${shownName(item)} was identified: ${next.name}`;
    } else if ('hidden' in after && !after.hidden) {
      gmText = `${player.name} revealed ${next.name}`;
      pub = `${shownName(next)} appeared in the ${pileName(pile)}`;
    } else if ('hidden' in after && after.hidden) {
      gmText = `${player.name} hid ${next.name}`;
      pub = null;
    }
    const rec = execute(room.code, player, [{ t: 'edit', pile, id, before, after }], { gm: gmText, pub });
    return { changed: true, log: rec.id };
  });

  rooms.on('partyinv:remove', { gm: true, rate: 6 }, ({ room, player, data }) => {
    const pile = pileArg(data.pile ?? 'stash');
    const item = findVisible(roomState(room.code), pile, idArg(data.id), player);
    const qty = Math.min(item.qty, qtyArg(data.qty, item.qty));
    const line = itemLine(item, qty);
    const rec = execute(room.code, player, [{ t: 'item', pile, item: structuredClone(item), dq: -qty }], {
      gm: `${player.name} discarded ${line.gm} from the ${pileName(pile)}`,
      pub: line.pub && `${player.name} discarded ${line.pub} from the ${pileName(pile)}`,
    });
    return { log: rec.id };
  });

  rooms.on('partyinv:move', W, ({ room, player, data }) => {
    const pile = pileArg(data.pile ?? 'pending');
    const to = pileArg(data.to ?? (pile === 'pending' ? 'stash' : 'pending'));
    if (pile === to) throw new UserError('Pick another pile');
    if (!isGM(player)) {
      if (pile !== 'pending') throw new UserError('Only the GM can move stash items back to the loot pile', 403);
      requirePerm(room.code, player, 'claim', 'claim loot');
    }
    const s = roomState(room.code);
    const item = findVisible(s, pile, idArg(data.id), player);
    const qty = qtyArg(data.qty, item.qty);
    if (qty > item.qty) throw new UserError(`Only ${item.qty} left`);
    const { id: _i, qty: _q, addedBy: _b, addedAt: _a, ...fields } = item;
    const add = addEffect(s, to, { ...fields, qty }, player);
    const line = itemLine(item, qty);
    const t = texts('move', `${player.name} moved to the ${pileName(to)}`, `${player.name} moved to the ${pileName(to)}`, [line]);
    const rec = execute(room.code, player, [{ t: 'item', pile, item: structuredClone(item), dq: -qty }, add], { gm: t.gm, pub: t.pub, card: pile === 'pending' ? t.card : null });
    return { log: rec.id };
  });

  /** A sheet inventory entry for a stash item: merges into a matching entry on the sheet. */
  function sheetItemFor(sheet, item) {
    const name = shownName(item).slice(0, SHEET_NAME);
    const notes = (item.unid ? '' : item.notes || '').replace(/\s+/g, ' ').slice(0, SHEET_NOTES);
    const match = sheet.data.inventory.find((x) => x.name.toLowerCase() === name.toLowerCase() && x.weight === item.weight && !x.equipped);
    if (match) return { id: match.id, name: match.name, weight: match.weight, notes: match.notes, equipped: false };
    return { id: newId(), name, weight: item.weight, notes, equipped: false };
  }

  function takeEffects(code, player, pile, item, qty, sheet) {
    if (qty > item.qty) throw new UserError(`Only ${item.qty} × ${shownName(item)} left`);
    return [
      { t: 'item', pile, item: structuredClone(item), dq: -qty },
      { t: 'sheetItem', sheetId: sheet.id, item: sheetItemFor(sheet, item), dq: qty },
    ];
  }

  rooms.on('partyinv:take', W, ({ room, player, data }) => {
    const pile = pileArg(data.pile ?? 'stash');
    requirePerm(room.code, player, pile === 'pending' ? 'claim' : 'take', pile === 'pending' ? 'claim loot' : 'take from the stash');
    const sheet = sheetArg(room.code, player, data.sheetId);
    const item = findVisible(roomState(room.code), pile, idArg(data.id), player);
    const qty = qtyArg(data.qty, item.qty);
    const effects = takeEffects(room.code, player, pile, item, qty, sheet);
    const line = itemLine(item, qty);
    const verb = pile === 'pending' ? (isGM(player) && sheet.ownerId !== player.id ? 'gave' : 'claimed') : 'took';
    const title = verb === 'gave' ? `${player.name} gave ${sheet.data.name}` : `${sheet.data.name} ${verb}`;
    const t = texts(pile === 'pending' ? 'claim' : 'take', title, title, [line]);
    const rec = execute(room.code, player, effects, { gm: `${t.gm} (from the ${pileName(pile)})`, pub: t.pub && `${t.pub} (from the ${pileName(pile)})`, card: t.card });
    return { log: rec.id };
  });

  rooms.on('partyinv:give', W, ({ room, player, data }) => {
    requirePerm(room.code, player, 'add', 'add to the stash');
    const sheet = sheetArg(room.code, player, data.sheetId);
    const itemId = idArg(data.itemId);
    const entry = sheet.data.inventory.find((x) => x.id === itemId);
    if (!entry) throw new UserError('That item is no longer on the sheet', 409);
    const qty = qtyArg(data.qty, entry.qty);
    if (qty > entry.qty) throw new UserError(`${sheet.data.name} only has ${entry.qty}`, 409);
    if (entry.qty === 0) throw new UserError('There is nothing to give', 409);
    const s = roomState(room.code);
    const fields = cleanItemFields({ name: entry.name, qty, weight: entry.weight, notes: entry.notes });
    const known = srdItems().byName.get(entry.name.toLowerCase());
    const match = s.items.find((x) => !x.hidden && !x.unid && x.name.toLowerCase() === entry.name.toLowerCase() && x.weight === entry.weight);
    const add = match ? { t: 'item', pile: 'stash', item: structuredClone(match), dq: qty } : addEffect(s, 'stash', { ...fields, srd: known?.k ?? null, value: known?.v ?? 0 }, player);
    const effects = [{ t: 'sheetItem', sheetId: sheet.id, item: { id: entry.id, name: entry.name, weight: entry.weight, notes: entry.notes, equipped: entry.equipped }, dq: -qty }, add];
    const title = `${sheet.data.name} put into the party stash`;
    const t = texts('give', title, title, [{ gm: `${qty} × ${entry.name}`, pub: `${qty} × ${entry.name}` }]);
    const rec = execute(room.code, player, effects, t);
    return { log: rec.id, id: add.item.id };
  });

  rooms.on('partyinv:coins', W, ({ room, player, data }) => {
    const op = data.op;
    const pile = pileArg(data.pile ?? 'stash');
    const code = room.code;
    const s = roomState(code);
    const name = pile === 'pending' ? 'the loot pile' : 'the party purse';
    const wrap = (fn) => {
      try {
        return fn();
      } catch (err) {
        return fail(err);
      }
    };
    if (op === 'adjust') {
      if (!isGM(player)) throw new UserError('Only the GM can change the coins directly', 403);
      const delta = wrap(() => cleanCoins(data.coins, { signed: true }));
      if (isZero(delta)) throw new UserError('No coins to change');
      const plus = Object.fromEntries(COINS.map((k) => [k, Math.max(0, delta[k])]));
      const minus = Object.fromEntries(COINS.map((k) => [k, Math.max(0, -delta[k])]));
      const parts = [!isZero(plus) && `added ${formatCoins(plus)}`, !isZero(minus) && `removed ${formatCoins(minus)}`].filter(Boolean).join(' and ');
      const text = `${player.name} ${parts} (${name})`;
      const rec = execute(code, player, [{ t: 'coins', pile, delta }], { gm: text, pub: text });
      return { log: rec.id };
    }
    if (op === 'deposit' || op === 'withdraw') {
      if (pile !== 'stash') throw new UserError('Coins move between sheets and the party purse');
      requirePerm(code, player, op === 'deposit' ? 'add' : 'take', op === 'deposit' ? 'add to the purse' : 'take from the purse');
      const sheet = sheetArg(code, player, data.sheetId);
      const coins = wrap(() => cleanCoins(data.coins));
      if (isZero(coins)) throw new UserError('No coins to move');
      const sign = op === 'deposit' ? 1 : -1;
      const effects = [
        { t: 'sheetCoins', sheetId: sheet.id, delta: op === 'deposit' ? negate(coins) : coins },
        { t: 'coins', pile: 'stash', delta: sign > 0 ? coins : negate(coins) },
      ];
      const title = op === 'deposit' ? `${sheet.data.name} put ${formatCoins(coins)} into the party purse` : `${sheet.data.name} took ${formatCoins(coins)} from the party purse`;
      const rec = execute(code, player, effects, { gm: title, pub: title, card: { kind: op, gm: { title, lines: [] }, pub: { title, lines: [] } } });
      return { log: rec.id };
    }
    if (op === 'exchange' || op === 'consolidate') {
      if (!isGM(player) && !(settingsOf(code).add && settingsOf(code).take)) throw new UserError('Only the GM can change coins here', 403);
      if (isSpectator(player)) throw new UserError('Spectators can only watch', 403);
      const cur = s[coinsKey(pile)];
      let delta;
      let text;
      if (op === 'exchange') {
        const from = COINS.includes(data.from) ? data.from : null;
        const to = COINS.includes(data.to) ? data.to : null;
        if (!from || !to) throw new UserError('Unknown coin');
        delta = wrap(() => exchange(from, to, validate.clampInt(data.amount, 1, 1e9, { field: 'amount' })));
        text = `${player.name} exchanged ${-delta[from]} ${from} for ${delta[to]} ${to} (${name})`;
      } else {
        const next = wrap(() => consolidate(cur, { ep: data.ep === true }));
        delta = Object.fromEntries(COINS.map((k) => [k, next[k] - cur[k]]));
        if (isZero(delta)) return { log: null };
        text = `${player.name} exchanged ${name} into ${formatCoins(next)}`;
      }
      const rec = execute(code, player, [{ t: 'coins', pile, delta }], { gm: text, pub: text });
      return { log: rec.id };
    }
    if (op === 'collect') {
      // Pending loot coins -> party purse (GM, or players allowed to claim).
      requirePerm(code, player, 'claim', 'claim loot');
      const coins = { ...s.pendingCoins };
      if (isZero(coins)) throw new UserError('There are no loot coins');
      const text = `${player.name} put ${formatCoins(coins)} from the loot into the party purse`;
      const rec = execute(code, player, [{ t: 'coins', pile: 'pending', delta: negate(coins) }, { t: 'coins', pile: 'stash', delta: coins }], { gm: text, pub: text, card: { kind: 'collect', gm: { title: text, lines: [] }, pub: { title: text, lines: [] } } });
      return { log: rec.id };
    }
    throw new UserError('Unknown coin action');
  });

  rooms.on('partyinv:split', { gm: true, rate: 3 }, ({ room, player, data }) => {
    const code = room.code;
    const pile = pileArg(data.pile ?? 'stash');
    if (!Array.isArray(data.sheetIds) || !data.sheetIds.length) throw new UserError('Pick who gets a share');
    if (data.sheetIds.length > LIMITS.split) throw new UserError(`At most ${LIMITS.split} shares`);
    const ids = [...new Set(data.sheetIds.map((x) => idArg(x, 'sheet')))];
    const sheets = ids.map((id) => sheetArg(code, player, id));
    const s = roomState(code);
    const source = s[coinsKey(pile)];
    if (isZero(source)) throw new UserError('There are no coins to split');
    let result;
    try {
      result = splitCoins(source, sheets.length, { convert: data.convert !== false });
    } catch (err) {
      fail(err);
    }
    if (!result.each) throw new UserError('Not enough coins for everyone to get a share');
    const effects = [{ t: 'coins', pile, delta: splitDelta(source, result) }, ...sheets.map((sh, i) => ({ t: 'sheetCoins', sheetId: sh.id, delta: result.shares[i] }))];
    const share = formatCoins(result.shares[0]);
    const lines = sheets.map((sh) => ({ gm: `${sh.data.name}: ${share}`, pub: `${sh.data.name}: ${share}` }));
    const left = isZero(result.remainder) ? '' : ` (${formatCoins(result.remainder)} left over)`;
    const title = `${player.name} split ${pile === 'pending' ? 'the loot coins' : 'the party purse'}: ${formatGp(result.each)} each${left}`;
    const t = texts('split', title, title, lines);
    const rec = execute(code, player, effects, t);
    return { log: rec.id, each: result.shares[0], remainder: result.remainder };
  });

  rooms.on('partyinv:distribute', { gm: true, rate: 3 }, ({ room, player, data }) => {
    const code = room.code;
    if (!Array.isArray(data.plan) || !data.plan.length) throw new UserError('Nothing to hand out');
    if (data.plan.length > LIMITS.pending * LIMITS.split) throw new UserError('Too many assignments');
    const s = roomState(code);
    const sheetCache = new Map();
    const effects = [];
    const lines = [];
    const used = new Map();
    for (const raw of data.plan) {
      const a = validate.asObject(raw, 'assignment');
      const item = findVisible(s, 'pending', idArg(a.id), player);
      const qty = qtyArg(a.qty, item.qty);
      used.set(item.id, (used.get(item.id) ?? 0) + qty);
      if (used.get(item.id) > item.qty) throw new UserError(`Only ${item.qty} × ${item.name} in the loot pile`);
      const sid = idArg(a.sheetId, 'sheet');
      let sheet = sheetCache.get(sid);
      if (!sheet) {
        sheet = sheetArg(code, player, sid);
        sheetCache.set(sid, sheet);
      }
      // Merge onto a stack this plan already created on the same sheet.
      const prev = effects.find((e) => e.t === 'sheetItem' && e.sheetId === sid && e.srcId === item.id);
      const sheetItem = prev ? prev.item : sheetItemFor(sheet, item);
      effects.push({ t: 'item', pile: 'pending', item: structuredClone(item), dq: -qty });
      effects.push({ t: 'sheetItem', sheetId: sid, item: sheetItem, dq: qty, srcId: item.id });
      const l = itemLine(item, qty);
      lines.push({ gm: `${sheet.data.name}: ${l.gm}`, pub: l.pub && `${sheet.data.name}: ${l.pub}` });
    }
    for (const e of effects) delete e.srcId;
    const title = `${player.name} handed out the loot`;
    const t = texts('distribute', title, title, lines);
    const rec = execute(code, player, effects, t);
    return { log: rec.id };
  });

  rooms.on('partyinv:loot', { gm: true, rate: 3 }, ({ room, player, data }) => {
    const code = room.code;
    let parsed;
    let source = 'by hand';
    if (data.recipe !== undefined) {
      if (!services.generators?.generate) throw new UserError('The generators are not available', 503);
      const result = services.generators.generate(validate.asObject(data.recipe, 'recipe'));
      if (result.type !== 'loot') throw new UserError('Use a loot recipe');
      parsed = lootFromResult(result);
      source = `${result.title} #${result.seed}`;
    } else if (typeof data.text === 'string') {
      parsed = parseLootText(data.text.slice(0, LIMITS.lootText));
    } else if (Array.isArray(data.items)) {
      parsed = { items: data.items.slice(0, LIMITS.lootLines), coins: emptyCoins() };
    } else parsed = { items: [], coins: emptyCoins() };
    let extra;
    try {
      extra = data.coins !== undefined ? cleanCoins(data.coins) : emptyCoins();
      parsed.coins = addCoins(parsed.coins, extra);
    } catch (err) {
      fail(err);
    }
    if (!parsed.items.length && isZero(parsed.coins)) throw new UserError('No loot found in that text');
    const hidden = data.hidden === true;
    const srd = srdItems();
    const s = structuredClone(roomState(code));
    const effects = [];
    const lines = [];
    for (const raw of parsed.items) {
      const known = raw.srdName ? srd.byName.get(String(raw.srdName).toLowerCase()) : srd.byName.get(String(raw.name ?? '').toLowerCase());
      const fields = cleanItemFields({ ...raw, srd: raw.srd ?? known?.k ?? null, hidden: hidden || raw.hidden === true });
      if (fields.srd && !srd.byKey.has(fields.srd)) fields.srd = null;
      if (known && !raw.weight) fields.weight = known.w;
      if (known && !raw.value) fields.value = known.v;
      const eff = addEffect(s, 'pending', fields, player);
      // Keep later lines merging into stacks created earlier in this drop.
      applyStash(s, eff);
      effects.push(eff);
      lines.push(itemLine({ ...eff.item, ...fields }, fields.qty));
    }
    if (!isZero(parsed.coins)) {
      effects.push({ t: 'coins', pile: 'pending', delta: parsed.coins });
      lines.push({ gm: formatCoins(parsed.coins), pub: formatCoins(parsed.coins) });
    }
    const title = `${player.name} dropped loot (${source})`;
    const t = texts('loot', title, 'Loot!', lines);
    const rec = execute(code, player, effects, t);
    return { log: rec.id, items: parsed.items.length, coins: parsed.coins };
  });

  rooms.on('partyinv:undo', { gm: true, rate: 3 }, ({ room, player, data }) => {
    const id = typeof data.id === 'string' && /^l[a-f0-9]{12}$/.test(data.id) ? data.id : null;
    if (!id) throw new UserError('Unknown log entry');
    const entry = roomState(room.code).log.find((e) => e.id === id);
    if (!entry) throw new UserError('That log entry is gone', 404);
    if (entry.undone) throw new UserError('Already undone');
    if (entry.undoOf || !entry.effects?.length) throw new UserError('That entry cannot be undone');
    const rec = execute(room.code, player, inverse(entry.effects), { gm: `${player.name} undid: ${entry.gm}`, pub: entry.pub ? `${player.name} undid: ${entry.pub}` : null }, { undoOf: id });
    return { log: rec.id };
  });

  rooms.on('partyinv:settings', { gm: true, rate: 3 }, ({ room, data }) => {
    const s = structuredClone(roomState(room.code));
    for (const k of Object.keys(DEFAULT_SETTINGS)) if (data[k] !== undefined) s.settings[k] = validate.bool(data[k]);
    rooms.setState(room.code, NS, s);
    broadcast(room.code);
    return { settings: s.settings };
  });

  // ------------------------------------------------------------ services
  services.partyinv = {
    state: (code) => structuredClone(roomState(code)),
    view: viewFor,
    execute,
    srd: (key) => srdItems().byKey.get(key) ?? null,
  };

  // ------------------------------------------------------------ backup
  // Items, coins and settings are kept. The log is kept as text only: undo
  // data names sheets and inventory ids of the old room, so it is not restored.
  services.backup?.register?.(NS, {
    version: 1,
    order: 88, // after sheets (40)
    export({ code, rooms: r }) {
      const s = r.getState(code, NS, null);
      if (!s) return null;
      const empty = !s.items?.length && !s.pending?.length && isZero(s.coins) && isZero(s.pendingCoins) && !s.log?.length;
      if (empty) return null;
      return {
        settings: s.settings,
        items: s.items,
        pending: s.pending,
        coins: s.coins,
        pendingCoins: s.pendingCoins,
        log: (s.log ?? []).map((e) => ({ t: e.t, by: e.by, byName: e.byName, gm: e.gm, pub: e.pub, undone: !!e.undone })),
      };
    },
    import({ code, rooms: r, warn }, data, ids) {
      const before = (Array.isArray(data?.items) ? data.items.length : 0) + (Array.isArray(data?.pending) ? data.pending.length : 0);
      const clean = cleanState(data, { fresh: true, keepLog: false });
      for (const it of [...clean.items, ...clean.pending]) it.addedBy = null;
      const remap = (list, src) =>
        list.forEach((it, i) => {
          const old = Array.isArray(src) ? src[i] : null;
          it.addedBy = old && typeof old.addedBy === 'string' ? ids.player(old.addedBy) ?? null : null;
        });
      remap(clean.items, data?.items);
      remap(clean.pending, data?.pending);
      const after = clean.items.length + clean.pending.length;
      if (after < Math.min(before, LIMITS.stash + LIMITS.pending)) warn(`${before - after} party inventory items were invalid and skipped`);
      clean.log = (Array.isArray(data?.log) ? data.log.slice(-LIMITS.log) : [])
        .filter((e) => e && typeof e === 'object' && typeof e.gm === 'string')
        .map((e) => ({
          id: logId(),
          t: Number.isFinite(e.t) ? e.t : Date.now(),
          by: typeof e.by === 'string' ? ids.player(e.by) ?? null : null,
          byName: validate.cleanString(String(e.byName ?? ''), { max: 60, allowEmpty: true }) || 'Someone',
          gm: String(e.gm).slice(0, 400),
          pub: typeof e.pub === 'string' ? e.pub.slice(0, 400) : null,
          effects: [],
          undone: e.undone === true,
        }));
      r.setState(code, NS, clean);
    },
  });

  // Make the SRD list ready before the first search (it is ~430 KB of JSON).
  setImmediate(() => {
    try {
      srdItems();
    } catch (err) {
      logger.error?.('[partyinv] SRD items unreadable', err);
    }
  });
}
