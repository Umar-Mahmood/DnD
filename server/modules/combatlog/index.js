// Combat log & replay (F-050).
//
// Records a structured timeline per encounter while the initiative tracker
// runs, purely by listening: it never changes combat, initiative or HP.
// Sources (domain events): 'initiative:changed' (start / round / turn / join /
// leave / end, read through services.initiative.state), 'chat:posted' and
// 'chat:cardUpdated' (combat cards: attacks, saves, concentration checks, damage
// applications and undo; plain rolls), 'tokenstatus:changed' (HP, 0 HP,
// conditions), 'token:moved' (summed per turn) and 'combat:concentration'.
//
// Hidden information: every event and every replay frame stores a snapshot of
// WHO could see it at that moment (non-GM players + the room's spectator
// viewer), taken with the same checks the live table uses
// (services.tokens.canSee, the tokenstatus HP rule, the combat card's `seen`
// lists, chat visibility). Views for players are cut from that snapshot
// (public/js/modules/combatlog-logic.js viewFor), so a replay never shows a
// player more than the table showed them live.
//
// Storage: table combatlog_encounters, one JSON row per encounter, at most
// COMBATLOG_MAX_ENCOUNTERS (default 50) per room (oldest dropped). The live
// encounter is held in memory and written ~1 s after changes (and on flush).
//
// Socket events (client -> server):
//   combatlog:list                                   -> { encounters }  (GM all; others: live + shared)
//   combatlog:get    { id }                          -> { encounter }   (per-viewer view; players: live or shared)
//   combatlog:share  { id, shared }                  GM
//   combatlog:rename { id, title }                   GM
//   combatlog:remove { id }                          GM
//   combatlog:export { id, audience: 'gm'|'players' } GM -> journal entry (Markdown) { entryId }
//   combatlog:summary { id }                         GM: post the summary card again
// Server -> client: combatlog:list { encounters }, combatlog:event { id, event } (live, per viewer).
// Chat card type 'combatlog' (end-of-encounter summary), per-viewer summaries.

import crypto from 'node:crypto';
import { KINDS, LIMITS, viewFor, summarize, toMarkdown } from '../../../public/js/modules/combatlog-logic.js';

export const order = 175; // after combat (160) and the map library (170); listens only

const CARD = 'combatlog';
const WRITE_DELAY_MS = 1000;
const ATTRIBUTE_LOOKBACK = 60; // events scanned back to attach a card to its HP change
const MAX_ROLLS_PER_ENCOUNTER = 1000;

export function maxEncounters(env = process.env) {
  const n = Number.parseInt(env.COMBATLOG_MAX_ENCOUNTERS ?? '', 10);
  return Number.isFinite(n) && n > 0 ? Math.min(500, n) : 50;
}

const newId = () => `cl_${crypto.randomBytes(9).toString('base64url')}`;
const isDown = (s) => !!s && s.max > 0 && s.hp <= 0;
const clip = (s, n = LIMITS.text) => String(s ?? '').slice(0, n);

export function register({ db, rooms, services, events, validate, UserError, log }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS combatlog_encounters (
      id         TEXT PRIMARY KEY,
      room_code  TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      ended_at   INTEGER,
      data       TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_combatlog_room ON combatlog_encounters(room_code, started_at);
  `);
  const stmt = {
    upsert: db.prepare(
      `INSERT INTO combatlog_encounters (id, room_code, started_at, ended_at, data) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET ended_at = excluded.ended_at, data = excluded.data`
    ),
    byId: db.prepare('SELECT data FROM combatlog_encounters WHERE room_code = ? AND id = ?'),
    byRoom: db.prepare('SELECT id, data FROM combatlog_encounters WHERE room_code = ? ORDER BY started_at DESC'),
    open: db.prepare('SELECT data FROM combatlog_encounters WHERE room_code = ? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1'),
    ids: db.prepare('SELECT id FROM combatlog_encounters WHERE room_code = ? ORDER BY started_at DESC'),
    remove: db.prepare('DELETE FROM combatlog_encounters WHERE room_code = ? AND id = ?'),
    count: db.prepare('SELECT COUNT(*) AS n FROM combatlog_encounters WHERE room_code = ?'),
  };
  const MAX = maxEncounters();

  const isGM = (p) => rooms.isGM(p);
  const tokensOf = (code) => rooms.getState(code, 'tokens', null) ?? {};
  const statusesOf = (code) => rooms.getState(code, 'tokenstatus', null) ?? {};
  const canSee = (code, token, player) => !!token && (services.tokens?.canSee?.(code, token, player) ?? true);

  // ------------------------------------------------------------ viewers
  /**
   * Everyone whose view is snapshotted: every non-GM seat of the room (online or
   * not) and the room's spectator viewer (stable id), whether connected or not.
   */
  function viewers(code) {
    const room = rooms.getRoom(code);
    if (!room) return [];
    const out = [...room.players.values()].filter((p) => !isGM(p));
    const sid = rooms.getState(code, 'spectator', null)?.viewerId;
    if (typeof sid === 'string' && /^s_[A-Za-z0-9_-]{6,40}$/.test(sid) && !room.players.has(sid)) out.push({ id: sid, name: 'Spectators', role: 'spectator' });
    return out;
  }
  const seenToken = (code, token, vs = viewers(code)) => (token ? vs.filter((p) => canSee(code, token, p)).map((p) => p.id) : []);
  /** The tokenstatus rule: HP numbers for 'all', or for the owner when 'owner'. */
  function hpSeen(code, token, status, vs = viewers(code)) {
    if (!token || !status) return [];
    const show = status.show ?? 'owner';
    return vs.filter((p) => canSee(code, token, p) && (show === 'all' || (show === 'owner' && token.ownerId && token.ownerId === p.id))).map((p) => p.id);
  }
  const allViewers = (code) => viewers(code).map((p) => p.id);

  // ------------------------------------------------------------ storage
  const live = new Map(); // code -> session (see startSession)
  const idle = new Set(); // codes known to have no combat (cheap fast path)
  const timers = new Map(); // code -> write timer

  const parse = (row) => {
    try {
      return row ? JSON.parse(row.data) : null;
    } catch {
      return null;
    }
  };
  function write(code, enc) {
    stmt.upsert.run(enc.id, code, enc.startedAt, enc.endedAt ?? null, JSON.stringify(enc));
  }
  function scheduleWrite(code) {
    if (timers.has(code)) return;
    timers.set(
      code,
      setTimeout(() => {
        timers.delete(code);
        const s = live.get(code);
        if (s) write(code, s.enc);
      }, WRITE_DELAY_MS).unref?.() ?? null
    );
  }
  function flush(code) {
    clearTimeout(timers.get(code));
    timers.delete(code);
    const s = live.get(code);
    if (s) write(code, s.enc);
  }
  /** Drop the oldest encounters beyond the per-room cap (never the live one). */
  function prune(code) {
    const keepLive = live.get(code)?.enc.id;
    const ids = stmt.ids.all(code).map((r) => r.id);
    let kept = 0;
    for (const id of ids) {
      if (id === keepLive || kept < MAX) {
        if (id !== keepLive) kept++;
        continue;
      }
      stmt.remove.run(code, id);
    }
  }
  function load(code, id) {
    const s = live.get(code);
    if (s && s.enc.id === id) return s.enc;
    return parse(stmt.byId.get(code, id));
  }

  // ------------------------------------------------------------ sessions
  const RESUME_WINDOW_MS = 6 * 60 * 60 * 1000;
  /**
   * The room's unfinished encounter after a restart, if recent enough to be the
   * same fight. An older one (the server died mid-combat long ago) is closed.
   */
  function openEncounter(code) {
    const open = parse(stmt.open.get(code));
    if (!open) return null;
    const lastAt = open.events?.at(-1)?.t ?? open.startedAt;
    if (open.v === 1 && Date.now() - lastAt < RESUME_WINDOW_MS) return open;
    open.endedAt = lastAt;
    write(code, open);
    return null;
  }

  const initState = (code) => services.initiative?.state?.(code) ?? { active: false, entries: [] };

  function tokenMeta(code, token) {
    const owner = token.ownerId ? rooms.getRoom(code)?.players.get(token.ownerId) : null;
    return {
      name: clip(token.name, LIMITS.text) || 'Token',
      color: typeof token.color === 'string' ? token.color : '#8b1e1e',
      image: typeof token.image === 'string' ? token.image : null,
      size: Number(token.size) || 1,
      ownerId: token.ownerId ?? null,
      npc: !token.ownerId || owner?.role === 'gm',
      mapId: token.mapId ?? null,
    };
  }

  /** Follow a token (combatant or creature on a combat card). Returns false when the cap is reached. */
  function track(code, s, tokenId) {
    if (s.enc.tokens[tokenId]) return true;
    const token = tokensOf(code)[tokenId];
    if (!token || Object.keys(s.enc.tokens).length >= LIMITS.tokens) return false;
    s.enc.tokens[tokenId] = tokenMeta(code, token);
    return true;
  }

  function startSession(code, st, { resume = null } = {}) {
    idle.delete(code);
    const enc = resume ?? {
      id: newId(),
      v: 1,
      title: `Encounter ${Number(stmt.count.get(code)?.n ?? 0) + 1}`,
      mapId: null,
      startedAt: Date.now(),
      endedAt: null,
      shared: false,
      truncated: false,
      tokens: {},
      events: [],
      frames: [],
    };
    const s = {
      enc,
      snap: { active: true, round: st.round, turnId: st.turnId, entries: new Map(st.entries.map((e) => [e.id, e.tokenId])), hidden: new Set(st.entries.filter((e) => e.hidden).map((e) => e.id)) },
      last: structuredClone(statusesOf(code)), // tokenId -> previous status (diffs)
      moves: new Map(), // tokenId -> { from, to, px }
      cards: new Map(), // chat message id -> processed keys
      rolls: 0,
    };
    live.set(code, s);
    if (!resume) {
      const tokens = tokensOf(code);
      for (const e of st.entries) track(code, s, e.tokenId);
      enc.mapId = st.entries.map((e) => tokens[e.tokenId]?.mapId).find((m) => m) ?? rooms.getState(code, 'maps', null)?.activeId ?? null;
      push(code, s, { k: 'start' }, allViewers(code));
      for (const e of st.entries) joinEvent(code, s, e);
      frame(code, s, st);
      write(code, enc);
      prune(code);
      announce(code);
    }
    return s;
  }

  /** The live session of a room, resuming an open encounter after a restart. */
  function session(code) {
    const s = live.get(code);
    if (s) return s;
    if (idle.has(code)) return null;
    const st = initState(code);
    if (!st.active) {
      idle.add(code);
      return null;
    }
    return startSession(code, st, { resume: openEncounter(code) });
  }

  // ------------------------------------------------------------ recording
  function push(code, s, ev, seen, extra = {}) {
    const enc = s.enc;
    if (enc.events.length >= LIMITS.events && ev.k !== 'end') {
      enc.truncated = true;
      return null;
    }
    const st = s.snap;
    const e = { i: enc.events.length, t: Date.now(), r: st.round ?? 0, ...ev, seen: [...new Set(seen)], ...extra };
    enc.events.push(e);
    deliverEvent(code, enc, e);
    scheduleWrite(code);
    return e;
  }

  /** Send one (new or updated) event to everyone allowed to see it, each their own view. */
  function deliverEvent(code, enc, e) {
    const room = rooms.getRoom(code);
    if (!room) return;
    const one = { ...enc, events: [e], frames: [] };
    const gmView = viewFor(one, null);
    rooms.emitToGM(code, 'combatlog:event', { id: enc.id, event: gmView.events[0], tokens: gmView.tokens });
    for (const pid of new Set(room.members.values())) {
      const p = room.players.get(pid);
      if (!p || isGM(p) || !e.seen.includes(pid)) continue;
      const v = viewFor(one, pid);
      if (v.events.length) rooms.emitToPlayer(code, pid, 'combatlog:event', { id: enc.id, event: v.events[0], tokens: v.tokens });
    }
  }

  function turnSeen(code, entry) {
    if (!entry || entry.hidden) return [];
    return seenToken(code, tokensOf(code)[entry.tokenId]);
  }

  function joinEvent(code, s, entry) {
    track(code, s, entry.tokenId);
    push(code, s, { k: 'join', tok: entry.tokenId }, turnSeen(code, entry));
  }

  /** Board snapshot of every followed creature (positions + HP), for the replay. */
  function frame(code, s, st) {
    const enc = s.enc;
    if (enc.frames.length >= LIMITS.frames) {
      enc.truncated = true;
      return;
    }
    const tokens = tokensOf(code);
    const statuses = statusesOf(code);
    const vs = viewers(code);
    const toks = [];
    for (const id of Object.keys(enc.tokens)) {
      const t = tokens[id];
      if (!t) continue;
      const status = statuses[id];
      const o = { id, x: Math.round(t.x), y: Math.round(t.y), mapId: t.mapId ?? null, seen: seenToken(code, t, vs) };
      if (status) Object.assign(o, { hp: status.hp, max: status.max, temp: status.temp, down: isDown(status), cond: [...(status.conditions ?? [])], hpSeen: hpSeen(code, t, status, vs) });
      toks.push(o);
    }
    const entry = st.entries.find((e) => e.id === st.turnId);
    enc.frames.push({ i: enc.events.length - 1, r: st.round ?? 0, t: Date.now(), turn: entry?.tokenId ?? null, turnSeen: turnSeen(code, entry), toks });
  }

  /** Movement of the turn that just ended: one event per creature that moved. */
  function flushMoves(code, s) {
    if (!s.moves.size) return;
    const tokens = tokensOf(code);
    const prev = s.enc.frames.at(-1);
    const vs = viewers(code);
    for (const [id, m] of s.moves) {
      const t = tokens[id];
      if (!t) continue;
      const fps = Number(services.measure?.settings?.(code, t.mapId)?.feetPerSquare) || 5;
      // Seen at the start of the turn (previous frame) AND now: a hidden start point stays hidden.
      const before = new Set(prev?.toks.find((x) => x.id === id)?.seen ?? []);
      const seen = seenToken(code, t, vs).filter((pid) => before.has(pid));
      push(code, s, { k: 'move', tgt: id, from: m.from, to: { x: Math.round(t.x), y: Math.round(t.y) }, ft: Math.round((m.squares * fps) * 10) / 10 }, seen);
    }
    s.moves.clear();
  }

  function onInitiative(code) {
    const st = initState(code);
    const s = live.get(code);
    if (!s) {
      if (!st.active) {
        idle.add(code);
        return;
      }
      // A restart during combat resumes the open encounter; otherwise this is a new fight.
      startSession(code, st, { resume: openEncounter(code) });
      return;
    }
    if (!st.active) return endSession(code, s);
    const snap = s.snap;
    // Joins and leaves.
    const now = new Map(st.entries.map((e) => [e.id, e.tokenId]));
    for (const e of st.entries) if (!snap.entries.has(e.id)) joinEvent(code, s, e);
    for (const [id, tokenId] of snap.entries) {
      if (!now.has(id)) push(code, s, { k: 'leave', tok: tokenId }, s.enc.frames.at(-1)?.toks.find((x) => x.id === tokenId)?.seen ?? []);
    }
    snap.entries = now;
    // The GM hid a combatant after adding it (the usual "add, then hide" flow):
    // its join was never meant for players, so take it out of their record.
    for (const e of st.entries) {
      if (!e.hidden || snap.hidden?.has(e.id)) continue;
      for (const ev of s.enc.events) if (ev.k === 'join' && ev.tok === e.tokenId) ev.seen = [];
    }
    snap.hidden = new Set(st.entries.filter((e) => e.hidden).map((e) => e.id));
    // Turn / round changes.
    if (st.turnId && (st.turnId !== snap.turnId || st.round !== snap.round)) {
      flushMoves(code, s);
      const roundChanged = st.round !== snap.round;
      snap.round = st.round;
      snap.turnId = st.turnId;
      if (roundChanged) push(code, s, { k: 'round', round: st.round }, allViewers(code));
      const entry = st.entries.find((e) => e.id === st.turnId);
      if (entry) push(code, s, { k: 'turn', tok: entry.tokenId }, turnSeen(code, entry));
      frame(code, s, st);
    } else {
      snap.round = st.round;
      snap.turnId = st.turnId;
    }
  }

  const COMBAT_KINDS = new Set(['attack', 'save', 'conc', 'hp', 'down', 'up', 'cond', 'concentration', 'move', 'roll', 'turn']);

  function endSession(code, s) {
    const enc = s.enc;
    flushMoves(code, s);
    frame(code, s, { round: s.snap.round, turnId: null, entries: [] });
    push(code, s, { k: 'end' }, allViewers(code));
    enc.endedAt = Date.now();
    live.delete(code);
    idle.add(code);
    clearTimeout(timers.get(code));
    timers.delete(code);
    // A tracker opened and closed without anything happening is not worth keeping.
    if (!enc.events.some((e) => COMBAT_KINDS.has(e.k))) {
      stmt.remove.run(code, enc.id);
      announce(code);
      return;
    }
    write(code, enc);
    prune(code);
    try {
      postSummary(code, enc);
    } catch (err) {
      log?.warn?.('[combatlog] summary card failed', err);
    }
    announce(code);
  }

  // HP, 0 HP and conditions.
  function onStatus(code, tokenId, status) {
    const s = session(code);
    if (!s) return;
    const prev = s.last[tokenId];
    s.last[tokenId] = structuredClone(status);
    if (!prev || !s.enc.tokens[tokenId]) return;
    const token = tokensOf(code)[tokenId];
    if (!token) return;
    const vs = viewers(code);
    const seen = seenToken(code, token, vs);
    const dh = (status.hp ?? 0) - (prev.hp ?? 0);
    const dt = (status.temp ?? 0) - (prev.temp ?? 0);
    const dmg = -(Math.min(0, dh) + Math.min(0, dt));
    const heal = Math.max(0, dh);
    const tempGain = Math.max(0, dt);
    if (dmg || heal || tempGain) {
      const hs = hpSeen(code, token, status, vs);
      push(code, s, { k: 'hp', tgt: tokenId, dmg, heal, tempGain, hp: status.hp, max: status.max, temp: status.temp }, hs, { hpSeen: hs });
    }
    if (!isDown(prev) && isDown(status)) push(code, s, { k: 'down', tgt: tokenId }, seen);
    else if (isDown(prev) && !isDown(status) && status.max > 0) push(code, s, { k: 'up', tgt: tokenId }, seen);
    const was = new Set(prev.conditions ?? []);
    const is = new Set(status.conditions ?? []);
    for (const c of is) if (!was.has(c)) push(code, s, { k: 'cond', tgt: tokenId, cond: clip(c, 30), on: true }, seen);
    for (const c of was) if (!is.has(c)) push(code, s, { k: 'cond', tgt: tokenId, cond: clip(c, 30), on: false }, seen);
  }

  function onMove(code, token, from) {
    const s = session(code);
    if (!s || !s.enc.tokens[token.id] || !from) return;
    const grid = services.maps?.gridOf?.(code, token.mapId) ?? null;
    const size = Number(grid?.size) > 0 ? Number(grid.size) : 70;
    const m = s.moves.get(token.id) ?? { from: { x: Math.round(from.x), y: Math.round(from.y) }, squares: 0 };
    // 5e default diagonals: every square counts 1 (Chebyshev distance).
    m.squares += Math.max(Math.abs(token.x - from.x), Math.abs(token.y - from.y)) / size;
    s.moves.set(token.id, m);
  }

  function onConcentration(code, tokenId, spell) {
    const s = session(code);
    if (!s) return;
    const token = tokensOf(code)[tokenId];
    if (!token || !track(code, s, tokenId)) return;
    const on = spell !== null && spell !== undefined;
    push(code, s, { k: 'concentration', tgt: tokenId, on, ...(on ? { spell: clip(spell) } : {}) }, seenToken(code, token), { owner: token.ownerId ?? null });
  }

  // ---- combat cards (type 'combat'): attacks, saves, concentration checks, damage
  const cardKey = (t) => ({
    hit: t.hit === true || t.hit === false ? t.hit : null,
    save: t.save ? true : false,
    applied: t.applied && !t.applied.undone ? 'on' : t.applied?.undone ? 'undone' : null,
  });

  function onCard(code, msg) {
    const c = msg.card;
    if (!c || c.type !== 'combat' || !Array.isArray(c.targets)) return;
    const s = session(code);
    if (!s) return;
    const seenSrc = c.secret ? [] : (c.source?.seen ?? []);
    const srcId = c.source?.tokenId ?? null;
    if (srcId) track(code, s, srcId);
    const done = s.cards.get(msg.id) ?? new Map();
    s.cards.set(msg.id, done);
    for (const t of c.targets) {
      if (!t?.tokenId || !track(code, s, t.tokenId)) continue;
      const before = done.get(t.tokenId) ?? { hit: null, save: false, applied: null };
      const now = cardKey(t);
      const seen = c.secret ? [] : (t.seen ?? []);
      // srcSeen: the card shows the attacker's name to its owner and to those who saw it.
      const srcSeen = c.source ? [...new Set([...(seenSrc ?? []), ...(c.source.ownerId ? [c.source.ownerId] : [])])] : [];
      if (c.kind === 'attack' && before.hit === null && now.hit !== null) {
        push(code, s, { k: 'attack', src: srcId, tgt: t.tokenId, title: clip(c.title), hit: now.hit, crit: !!t.crit, fumble: !!t.fumble, total: t.attack?.total ?? null, dmg: t.damage?.total ?? null, dtype: clip(c.damageType, 20), msg: msg.id }, seen, { srcSeen });
      }
      if ((c.kind === 'save' || c.kind === 'concentration') && !before.save && now.save) {
        const k = c.kind === 'save' ? 'save' : 'conc';
        const total = t.save.total ?? null;
        push(code, s, { k, src: k === 'save' ? srcId : null, tgt: t.tokenId, title: clip(c.title), ability: c.ability ?? 'con', dc: k === 'save' ? c.dc : t.dc, success: !!t.save.success, total, npc: !!t.npc, msg: msg.id }, seen, { srcSeen });
      }
      if (before.applied !== 'on' && now.applied === 'on') attribute(code, s, msg, t, srcId, srcSeen, seen);
      if (before.applied === 'on' && now.applied === 'undone') attributeUndo(code, s, msg, t);
      done.set(t.tokenId, now);
    }
  }

  /** A card's damage was applied: credit the HP change just recorded to its source. */
  function attribute(code, s, msg, t, srcId, srcSeen, cardSeen) {
    const ev = s.enc.events;
    for (let i = ev.length - 1; i >= Math.max(0, ev.length - ATTRIBUTE_LOOKBACK); i--) {
      const e = ev[i];
      if (e.k !== 'hp' || e.tgt !== t.tokenId || e.msg || e.undo || !(e.dmg > 0)) continue;
      Object.assign(e, { src: srcId, srcSeen, via: clip(msg.card.title), msg: msg.id });
      // The applied amount is printed on the card: whoever saw the card knows it.
      e.seen = [...new Set([...e.seen, ...cardSeen])];
      deliverEvent(code, s.enc, e);
      const down = ev[i + 1];
      if (down && down.k === 'down' && down.tgt === t.tokenId && !down.by && srcId) {
        Object.assign(down, { by: srcId, bySeen: srcSeen });
        deliverEvent(code, s.enc, down);
      }
      scheduleWrite(code);
      return;
    }
  }

  /** combat:undo restored the HP: mark both the restore and the original damage. */
  function attributeUndo(code, s, msg, t) {
    const ev = s.enc.events;
    let restore = null;
    for (let i = ev.length - 1; i >= Math.max(0, ev.length - ATTRIBUTE_LOOKBACK); i--) {
      const e = ev[i];
      if (e.k === 'hp' && e.tgt === t.tokenId && !e.msg && !e.undo && (e.heal > 0 || e.tempGain > 0)) {
        restore = e;
        break;
      }
    }
    if (restore) {
      Object.assign(restore, { undo: true, msg: msg.id, via: clip(msg.card.title) });
      deliverEvent(code, s.enc, restore);
    }
    for (let i = ev.length - 1; i >= 0; i--) {
      const e = ev[i];
      if (e.k === 'hp' && e.msg === msg.id && e.tgt === t.tokenId && !e.undo && !e.undone) {
        e.undone = true;
        deliverEvent(code, s.enc, e);
        const down = ev[i + 1];
        if (down && down.k === 'down' && down.tgt === t.tokenId) {
          down.undone = true;
          deliverEvent(code, s.enc, down);
        }
        break;
      }
    }
    scheduleWrite(code);
  }

  /** Plain dice rolls during combat, with the chat's own visibility (blind rolls: GM only). */
  function onRoll(code, msg) {
    const s = session(code);
    if (!s || !msg.roll || s.rolls >= MAX_ROLLS_PER_ENCOUNTER) return;
    s.rolls++;
    const vs = viewers(code);
    const seen = vs.filter((p) => services.chat?.viewFor?.(msg, p)?.roll?.total !== undefined).map((p) => p.id);
    push(code, s, { k: 'roll', who: clip(msg.author?.name ?? ''), label: clip(msg.text), expr: clip(msg.roll.expression, 60), total: Number(msg.roll.total) || 0 }, seen);
  }

  // ------------------------------------------------------------ domain events
  const safe = (fn) => (payload) => {
    try {
      fn(payload ?? {});
    } catch (err) {
      log?.warn?.('[combatlog] recording failed', err); // never break the module that emitted
    }
  };
  events.on('initiative:changed', safe(({ roomCode }) => roomCode && onInitiative(roomCode)));
  events.on('tokenstatus:changed', safe(({ roomCode, tokenId, status }) => roomCode && status && onStatus(roomCode, tokenId, status)));
  events.on('token:moved', safe(({ roomCode, token, from }) => roomCode && token && onMove(roomCode, token, from)));
  events.on('combat:concentration', safe(({ roomCode, tokenId, spell }) => roomCode && onConcentration(roomCode, tokenId, spell)));
  events.on('chat:posted', safe(({ roomCode, message }) => {
    if (!roomCode || !message) return;
    if (message.kind === 'card') onCard(roomCode, message);
    else if (message.kind === 'roll') onRoll(roomCode, message);
  }));
  events.on('chat:cardUpdated', safe(({ roomCode, message }) => roomCode && message && onCard(roomCode, message)));
  events.on('token:updated', safe(({ roomCode, token }) => {
    const s = live.get(roomCode);
    if (s && token && s.enc.tokens[token.id]) s.enc.tokens[token.id] = { ...tokenMeta(roomCode, token) };
  }));
  events.on('room:deleted', ({ roomCode }) => {
    clearTimeout(timers.get(roomCode));
    timers.delete(roomCode);
    live.delete(roomCode);
    idle.delete(roomCode);
  });

  // ------------------------------------------------------------ views
  /** May `player` open this encounter? GM: always; others: the live one or a shared one. */
  function mayOpen(code, enc, player) {
    if (isGM(player)) return true;
    return !!enc.shared || live.get(code)?.enc.id === enc.id;
  }
  function viewOf(code, enc, player) {
    const v = viewFor(enc, isGM(player) ? null : player.id);
    v.live = live.get(code)?.enc.id === enc.id;
    v.summary = summarize(v);
    return v;
  }
  function meta(code, enc, player) {
    const v = viewFor({ ...enc, frames: [] }, isGM(player) ? null : player.id);
    return {
      id: enc.id,
      title: enc.title,
      startedAt: enc.startedAt,
      endedAt: enc.endedAt ?? null,
      shared: !!enc.shared,
      live: live.get(code)?.enc.id === enc.id,
      rounds: enc.events.reduce((n, e) => Math.max(n, e.r ?? 0), 0),
      events: v.events.length,
      ...(isGM(player) ? { mapId: enc.mapId ?? null } : {}),
    };
  }
  function listFor(code, player) {
    const out = [];
    const l = live.get(code);
    for (const row of stmt.byRoom.all(code)) {
      const enc = row.id === l?.enc.id ? l.enc : parse(row);
      if (enc && mayOpen(code, enc, player)) out.push(meta(code, enc, player));
    }
    return out;
  }
  function announce(code) {
    const room = rooms.getRoom(code);
    if (!room) return;
    for (const pid of new Set(room.members.values())) {
      const p = room.players.get(pid);
      if (p) rooms.emitToPlayer(code, pid, 'combatlog:list', { encounters: listFor(code, p) });
    }
  }
  function find(code, id, player) {
    const enc = load(code, validate.cleanId(id, 'encounter id'));
    if (!enc || !mayOpen(code, enc, player)) throw new UserError('Encounter not found', 404);
    return enc;
  }
  /** Change a stored encounter (live or not). */
  function save(code, enc) {
    const s = live.get(code);
    if (s && s.enc.id === enc.id) s.enc = enc;
    write(code, enc);
  }

  // ------------------------------------------------------------ summary card
  function postSummary(code, enc) {
    if (!services.chat?.post) return null;
    const gm = summarize(viewFor(enc, null));
    const views = {};
    for (const p of viewers(code)) {
      const v = viewFor(enc, p.id);
      if (v.events.some((e) => COMBAT_KINDS.has(e.k))) views[p.id] = summarize(v);
    }
    const card = { type: CARD, v: 1, encounterId: enc.id, title: enc.title, gm, views };
    const msg = services.chat.post(code, { kind: 'card', author: null, text: `${enc.title}: combat summary`, card });
    return msg;
  }
  services.chat?.registerCard?.(CARD, (msg, viewer) => {
    const c = msg.card;
    if (!c || c.type !== CARD) return null;
    const summary = viewer && isGM(viewer) ? c.gm : viewer ? c.views?.[viewer.id] : null;
    if (!summary) return null; // joined later, or saw nothing of the fight
    return { ...msg, card: { type: CARD, v: c.v, encounterId: c.encounterId, title: c.title, summary } };
  });

  // ------------------------------------------------------------ handlers
  rooms.on('combatlog:list', { rate: 5, spectator: true }, ({ room, player }) => ({ encounters: listFor(room.code, player) }));

  rooms.on('combatlog:get', { rate: 5, spectator: true }, ({ room, player, data }) => {
    const enc = find(room.code, data.id, player);
    return { encounter: viewOf(room.code, enc, player) };
  });

  rooms.on('combatlog:share', { gm: true, rate: 5 }, ({ room, player, data }) => {
    const enc = find(room.code, data.id, player);
    enc.shared = validate.bool(data.shared);
    save(room.code, enc);
    announce(room.code);
    return { shared: enc.shared };
  });

  rooms.on('combatlog:rename', { gm: true, rate: 5 }, ({ room, player, data }) => {
    const enc = find(room.code, data.id, player);
    enc.title = validate.cleanString(data.title, { max: LIMITS.title, field: 'title' });
    save(room.code, enc);
    announce(room.code);
    return { title: enc.title };
  });

  rooms.on('combatlog:remove', { gm: true, rate: 5 }, ({ room, player, data }) => {
    const enc = find(room.code, data.id, player);
    if (live.get(room.code)?.enc.id === enc.id) throw new UserError('End the combat before deleting its log');
    stmt.remove.run(room.code, enc.id);
    announce(room.code);
    return {};
  });

  rooms.on('combatlog:export', { gm: true, rate: 2 }, async ({ room, player, data }) => {
    const enc = find(room.code, data.id, player);
    const audience = data.audience === 'players' ? 'players' : 'gm';
    let view;
    if (audience === 'players') {
      // Only what EVERY player at the table could see (spectators excluded): safe to share with all.
      const ids = viewers(room.code).filter((p) => !rooms.isSpectator?.(p) && p.role !== 'spectator').map((p) => p.id);
      view = ids.length ? viewFor(enc, ids) : viewFor({ ...enc, events: enc.events.filter((e) => ['start', 'end', 'round'].includes(e.k)), frames: [] }, null);
    } else view = viewFor(enc, null);
    const body = toMarkdown(view, { title: enc.title }).slice(0, 20000);
    if (!rooms.hasHandler('journal:create')) throw new UserError('The journal is not available', 503);
    const res = await rooms.invoke('journal:create', room.code, player, {
      title: `${enc.title} (combat log)`.slice(0, 120),
      body,
      folder: 'Combat logs',
      vis: audience === 'players' ? 'all' : 'private',
    });
    return { entryId: res?.entry?.id ?? null };
  });

  rooms.on('combatlog:summary', { gm: true, rate: 2 }, ({ room, player, data }) => {
    const enc = find(room.code, data.id, player);
    if (!enc.endedAt) throw new UserError('The combat is still running');
    const msg = postSummary(room.code, enc);
    return { messageId: msg?.id ?? null };
  });

  rooms.onSync(({ socket, room, player }) => {
    session(room.code); // resume a live encounter after a restart
    socket.emit('combatlog:list', { encounters: listFor(room.code, player) });
  });

  services.combatlog = {
    /** Write the live encounter now (graceful shutdown, backups). */
    flush,
    /** Full stored encounter (GM data!) or null. */
    get: (code, id) => structuredClone(load(code, id)),
    list: (code) => stmt.byRoom.all(code).map((r) => parse(r)).filter(Boolean).map((e) => ({ id: e.id, title: e.title, startedAt: e.startedAt, endedAt: e.endedAt ?? null, shared: !!e.shared })),
    liveId: (code) => live.get(code)?.enc.id ?? null,
    viewFor: (code, id, player) => {
      const enc = load(code, id);
      return enc ? viewOf(code, enc, player) : null;
    },
    MAX_ENCOUNTERS: MAX,
  };

  // ------------------------------------------------------------ backup
  services.backup?.register?.('combatlog', {
    version: 1,
    order: 78, // after tokens (20), initiative (70), combat (72), encounter (75)
    async export({ code, uploadRef }) {
      flush(code);
      const rows = stmt.byRoom.all(code).map(parse).filter(Boolean);
      if (!rows.length) return null;
      const encounters = [];
      for (const enc of rows) {
        const tokens = {};
        for (const [id, m] of Object.entries(enc.tokens ?? {})) tokens[id] = { ...m, image: m.image ? await uploadRef(m.image) : null };
        encounters.push({ ...enc, tokens });
      }
      return { encounters };
    },
    async import(ctx, data, ids) {
      const list = Array.isArray(data?.encounters) ? data.encounters.slice(0, MAX) : [];
      let skipped = 0;
      // QA2: at most ONE encounter may stay open (the newest), and only when the
      // restored initiative tracker is still running; any other "open" one (a
      // hostile or inconsistent archive) is closed, or a later fight would resume it.
      const restored = [];
      for (const raw of list) {
        try {
          const enc = await sanitizeEncounter(ctx, raw, ids);
          if (!enc) {
            skipped++;
            continue;
          }
          restored.push(enc);
        } catch (err) {
          skipped++;
          ctx.log?.warn?.('[combatlog] import skipped an encounter', err);
        }
      }
      const running = !!ctx.rooms.getState(ctx.code, 'initiative', null)?.active;
      const open = restored.filter((e) => e.endedAt === null).sort((a, b) => b.startedAt - a.startedAt);
      for (const enc of open.slice(running ? 1 : 0)) enc.endedAt = enc.events.at(-1)?.t ?? enc.startedAt;
      for (const enc of restored) {
        try {
          write(ctx.code, enc);
        } catch (err) {
          skipped++;
          ctx.log?.warn?.('[combatlog] import skipped an encounter', err);
        }
      }
      if (skipped) ctx.warn(`combatlog: skipped ${skipped} invalid encounter(s)`);
      prune(ctx.code);
    },
  });

  // ---- import validation: the archive is untrusted, every field is re-checked
  const KIND_SET = new Set(KINDS);
  const STR_FIELDS = { title: LIMITS.text, via: LIMITS.text, label: LIMITS.text, who: LIMITS.text, expr: 60, cond: 30, spell: LIMITS.text, dtype: 20, ability: 3 };
  const BOOL_FIELDS = ['hit', 'crit', 'fumble', 'success', 'dropped', 'on', 'npc', 'undo', 'undone', 'srcHidden'];
  const NUM_FIELDS = ['total', 'dmg', 'heal', 'tempGain', 'hp', 'max', 'temp', 'dc', 'round', 'ft'];
  const TOKEN_FIELDS = ['tok', 'src', 'tgt', 'by'];
  const LIST_FIELDS = ['seen', 'hpSeen', 'srcSeen', 'bySeen'];
  const num = (v, lo = -1e6, hi = 1e6) => (Number.isFinite(Number(v)) ? Math.max(lo, Math.min(hi, Math.round(Number(v) * 10) / 10)) : null);
  const point = (p) => (p && typeof p === 'object' ? { x: num(p.x, -1e5, 1e5) ?? 0, y: num(p.y, -1e5, 1e5) ?? 0 } : null);
  const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

  async function sanitizeEncounter(ctx, raw, ids) {
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.events)) return null;
    const tokenIds = new Map(); // archive token id -> new id (restored token, or a fresh synthetic one)
    const tok = (old) => {
      if (typeof old !== 'string' || !ID_RE.test(old)) return null;
      if (!tokenIds.has(old)) tokenIds.set(old, ids.get('token', old) ?? `t_${crypto.randomBytes(6).toString('base64url')}`);
      return tokenIds.get(old);
    };
    const pid = (old) => (typeof old === 'string' && ID_RE.test(old) ? (ids.player(old) ?? null) : null);
    const plist = (v) => (Array.isArray(v) ? [...new Set(v.slice(0, 200).map(pid).filter(Boolean))] : []);
    const tokens = {};
    for (const [old, m] of Object.entries(raw.tokens && typeof raw.tokens === 'object' ? raw.tokens : {}).slice(0, LIMITS.tokens)) {
      const id = tok(old);
      if (!id || !m || typeof m !== 'object') continue;
      const restored = ctx.rooms.getState(ctx.code, 'tokens', null)?.[id];
      tokens[id] = {
        name: clip(typeof m.name === 'string' ? m.name : 'Token') || 'Token',
        color: typeof m.color === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(m.color) ? m.color : '#8b1e1e',
        image: restored?.image ?? (m.image ? await ctx.upload(m.image, { maxBytes: 5 * 1024 * 1024, share: 'tokens' }).catch(() => null) : null),
        size: num(m.size, 0.25, 10) ?? 1,
        ownerId: pid(m.ownerId),
        npc: !!m.npc,
        mapId: typeof m.mapId === 'string' ? (ids.get('map', m.mapId) ?? null) : null,
      };
    }
    const events = [];
    for (const e of raw.events.slice(0, LIMITS.events)) {
      if (!e || typeof e !== 'object' || !KIND_SET.has(e.k)) continue;
      const o = { i: events.length, t: num(e.t, 0, Date.now()) ?? 0, r: num(e.r, 0, 9999) ?? 0, k: e.k };
      for (const f of TOKEN_FIELDS) if (e[f] !== undefined && e[f] !== null) o[f] = tok(e[f]);
      for (const [f, n] of Object.entries(STR_FIELDS)) if (typeof e[f] === 'string') o[f] = clip(e[f], n);
      for (const f of BOOL_FIELDS) if (typeof e[f] === 'boolean') o[f] = e[f];
      for (const f of NUM_FIELDS) if (e[f] !== undefined && e[f] !== null) o[f] = num(e[f]);
      if (e.from) o.from = point(e.from);
      if (e.to) o.to = point(e.to);
      if (e.owner) o.owner = pid(e.owner);
      for (const f of LIST_FIELDS) if (Array.isArray(e[f])) o[f] = plist(e[f]);
      o.seen ??= [];
      events.push(o);
    }
    const frames = [];
    for (const f of (Array.isArray(raw.frames) ? raw.frames : []).slice(0, LIMITS.frames)) {
      if (!f || typeof f !== 'object' || !Array.isArray(f.toks)) continue;
      const toks = [];
      for (const t of f.toks.slice(0, LIMITS.tokens)) {
        const id = t && tok(t.id);
        if (!id || !tokens[id]) continue;
        const o = { id, x: num(t.x, -1e5, 1e5) ?? 0, y: num(t.y, -1e5, 1e5) ?? 0, mapId: typeof t.mapId === 'string' ? (ids.get('map', t.mapId) ?? null) : null, seen: plist(t.seen) };
        if (t.hp !== undefined) {
          Object.assign(o, { hp: num(t.hp, 0, 99999) ?? 0, max: num(t.max, 0, 99999) ?? 0, temp: num(t.temp, 0, 99999) ?? 0, down: !!t.down, hpSeen: plist(t.hpSeen) });
          o.cond = Array.isArray(t.cond) ? t.cond.filter((c) => typeof c === 'string').slice(0, 20).map((c) => clip(c, 30)) : [];
        }
        toks.push(o);
      }
      frames.push({ i: num(f.i, -1, LIMITS.events) ?? 0, r: num(f.r, 0, 9999) ?? 0, t: num(f.t, 0, Date.now()) ?? 0, turn: f.turn ? tok(f.turn) : null, turnSeen: plist(f.turnSeen), toks });
    }
    const startedAt = num(raw.startedAt, 0, Date.now()) ?? Date.now();
    return {
      id: newId(),
      v: 1,
      title: validate.cleanString(typeof raw.title === 'string' && raw.title.trim() ? raw.title : 'Encounter', { max: LIMITS.title, allowEmpty: true }) || 'Encounter',
      mapId: typeof raw.mapId === 'string' ? (ids.get('map', raw.mapId) ?? null) : null,
      startedAt,
      // A fight that was running at export stays open: the restored tracker is still active and resumes it.
      endedAt: raw.endedAt === null || raw.endedAt === undefined ? null : (num(raw.endedAt, startedAt, Date.now()) ?? startedAt),
      shared: raw.shared === true,
      truncated: raw.truncated === true,
      tokens,
      events,
      frames,
    };
  }
}
