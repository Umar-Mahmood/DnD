// Initiative tracker: combat order, rounds and turns, synced in realtime.
//
// State (rooms ns "initiative"):
//   { active, round, turnId, entries: [{ id, tokenId, name, init, mod, hidden }] }
//   entries   ordered list (the turn order). Re-sorted (stable) whenever an
//             initiative value changes: init desc, then mod (DEX) desc; equal
//             entries keep their manual (drag) order, which is how the GM
//             breaks exact ties.
//   turnId    entry whose turn it is (null = combat started, not yet begun)
//   mod       initiative bonus, used for rolls (1d20 + mod) and tie-breaks
//   hidden    GM-only entry; never sent to players
//
// Every entry is tied to a token; name/colour/image/owner are read live from
// the tokens state, so renames and ownership changes just work. Entries whose
// token was deleted are pruned (on the tokens module's 'token:removed' event,
// and defensively on every read).
//
// Visibility: the GM gets the full state. Each player gets a filtered view:
// hidden entries, and entries whose token the player may not see (GM layer,
// hidden token, fog: services.tokens.canSee) are removed, and when it is a hidden entry's turn the player
// sees no active entry at all. Initiative bonuses are only sent for entries
// the player owns. `elsewhere: true` tells a player that no combatant is on the
// scene they are looking at (their client hides the round banner).
//
// Bonus sources (F-019): other modules may push functions onto the shared array
// `services.initiativeBonusSources` ((code, tokenId) => number | null), e.g. the
// linked character sheet's initiative. The first number wins. It is used when a
// token joins combat and on every roll, unless the bonus was set by hand
// (initiative:set mod, or an explicit /init bonus): then `modManual` sticks.

import crypto from 'node:crypto';

const NS = 'initiative';
const MAX_ENTRIES = 100;
const INIT_MIN = -50;
const INIT_MAX = 100;
const MOD_MIN = -20;
const MOD_MAX = 30;
const MAX_ROUND = 9999;

const initial = () => ({ active: false, round: 0, turnId: null, entries: [] });

export function register({ rooms, services, events, validate, UserError }) {
  const read = (code) => rooms.getState(code, NS, null) ?? initial();
  const bonusSources = (services.initiativeBonusSources ??= []);
  /** Initiative bonus from another module (linked sheet), or null. */
  function bonusFor(code, tokenId) {
    for (const fn of bonusSources) {
      let v = null;
      try {
        v = fn(code, tokenId);
      } catch {
        v = null;
      }
      if (Number.isFinite(v)) return Math.max(MOD_MIN, Math.min(MOD_MAX, Math.round(v)));
    }
    return null;
  }
  const tokensOf = (code) => rooms.getState(code, 'tokens', null) ?? {};
  const isGM = (player) => rooms.isGM(player);

  // GM-layer / hidden token (F-007), shown to the GM as a hidden entry.
  const tokenHidden = (t) => t?.hidden === true || t?.layer === 'gm';
  // The shared per-player check (fog + layers); falls back to the flags above.
  const tokenVisibleTo = (code, t, player) =>
    !!t && (services.tokens?.canSee ? services.tokens.canSee(code, t, player) : !tokenHidden(t));
  /** May this (non-GM) player know that the entry exists? */
  const entryVisibleTo = (code, e, player) => isGM(player) || (!e.hidden && tokenVisibleTo(code, tokensOf(code)[e.tokenId], player));

  const ownerOf = (code, entry) => tokensOf(code)[entry.tokenId]?.ownerId ?? null;
  // GM-controlled combatant: no owner, or owned by a GM (tokens a GM places via
  // services.tokens.add, e.g. compendium monsters, are owned by that GM).
  const isNpc = (code, entry) => {
    const owner = ownerOf(code, entry);
    return !owner || rooms.getRoom(code)?.players.get(owner)?.role === 'gm';
  };
  const canControl = (code, player, entry) =>
    isGM(player) || (ownerOf(code, entry) === player.id && entryVisibleTo(code, entry, player));

  /** Stable sort: rolled entries first, by initiative then bonus, both descending. */
  function sortEntries(entries) {
    const indexed = entries.map((e, i) => ({ e, i }));
    indexed.sort((a, b) => {
      const ai = a.e.init;
      const bi = b.e.init;
      if (ai === null && bi === null) return a.i - b.i;
      if (ai === null) return 1;
      if (bi === null) return -1;
      return bi - ai || b.e.mod - a.e.mod || a.i - b.i;
    });
    return indexed.map((x) => x.e);
  }

  /** Drop entries whose token no longer exists. Returns true if anything changed. */
  function prune(code, st) {
    const tokens = tokensOf(code);
    const before = st.entries.length;
    st.entries = st.entries.filter((e) => tokens[e.tokenId]);
    if (st.turnId && !st.entries.some((e) => e.id === st.turnId)) st.turnId = st.entries[0]?.id ?? null;
    return st.entries.length !== before;
  }

  function viewEntry(code, e, viewer) {
    const t = tokensOf(code)[e.tokenId] ?? {};
    const ownerId = t.ownerId ?? null;
    const out = {
      id: e.id,
      tokenId: e.tokenId,
      name: t.name ?? e.name,
      color: t.color ?? '#8b1e1e',
      image: t.image ?? null,
      ownerId,
      init: e.init,
    };
    if (!viewer || ownerId === viewer.id) out.mod = e.mod;
    if (!viewer) out.hidden = e.hidden || tokenHidden(t);
    return out;
  }

  /** viewer = null for the GM view, otherwise the player it is for. */
  function view(code, st, viewer) {
    const visible = (e) => !viewer || entryVisibleTo(code, e, viewer);
    const entries = st.entries.filter(visible).map((e) => viewEntry(code, e, viewer));
    const turnVisible = entries.some((e) => e.id === st.turnId);
    const out = { active: st.active, round: st.round, turnId: turnVisible ? st.turnId : null, entries };
    // A creature the viewer cannot see is acting: say so neutrally ("Enemy turn"), never which one.
    if (viewer && st.active && st.turnId && !turnVisible) out.hiddenTurn = true;
    if (viewer && st.active && st.entries.length) {
      // Combat is room-wide, but a player on another scene should not get the
      // round banner (QA O4): `elsewhere` when no combatant is on their scene.
      const scene = services.maps?.viewOf?.(code, viewer) ?? null;
      const tokens = tokensOf(code);
      out.elsewhere = !st.entries.some((e) => {
        const mapId = tokens[e.tokenId]?.mapId ?? null;
        return mapId === null || mapId === scene;
      });
    }
    return out;
  }

  function broadcast(code) {
    const st = read(code);
    if (prune(code, st)) rooms.setState(code, NS, st);
    rooms.emitToGM(code, 'initiative:state', view(code, st, null));
    const room = rooms.getRoom(code);
    if (room) {
      for (const p of room.players.values()) {
        if (!isGM(p)) rooms.emitToPlayer(code, p.id, 'initiative:state', view(code, st, p));
      }
    }
    // Domain event (F-050 combat log): the tracker may have changed; read services.initiative.state().
    events.emit('initiative:changed', { roomCode: code });
  }

  /** Mutate the state, persist it and push fresh views to everyone. */
  function update(code, fn) {
    let result;
    rooms.mutate(code, NS, initial(), (st) => {
      prune(code, st);
      result = fn(st);
    });
    broadcast(code);
    return result;
  }

  // With a player: entries they may not see do not exist for them.
  const findEntry = (st, id, player = null, code = null) => {
    const entry = st.entries.find((e) => e.id === validate.cleanId(id, 'combatant id'));
    if (!entry || (player && !entryVisibleTo(code, entry, player))) throw new UserError('Combatant not found', 404);
    return entry;
  };

  const requireActive = (st) => {
    if (!st.active) throw new UserError('No combat in progress');
  };

  function cleanTokenIds(value) {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw new UserError('tokenIds must be a list');
    if (value.length > MAX_ENTRIES) throw new UserError(`Too many tokens (max ${MAX_ENTRIES})`);
    return [...new Set(value.map((id) => validate.cleanId(id, 'token id')))];
  }

  function addTokens(code, st, tokenIds) {
    const tokens = tokensOf(code);
    const present = new Set(st.entries.map((e) => e.tokenId));
    const added = [];
    for (const tokenId of tokenIds) {
      const t = tokens[tokenId];
      if (!t) throw new UserError('Token not found', 404);
      if (present.has(tokenId)) continue;
      if (st.entries.length >= MAX_ENTRIES) throw new UserError(`Too many combatants (max ${MAX_ENTRIES})`);
      const entry = { id: `i_${crypto.randomBytes(6).toString('base64url')}`, tokenId, name: t.name, init: null, mod: bonusFor(code, tokenId) ?? 0, hidden: false };
      st.entries.push(entry);
      present.add(tokenId);
      added.push(entry.id);
    }
    st.entries = sortEntries(st.entries);
    return added;
  }

  /**
   * Roll 1d20+mod for an entry. Player rolls are public (posted to chat);
   * GM rolls stay secret, so hidden monsters are never revealed.
   */
  function rollFor(code, st, entry, player) {
    if (!services.dice) throw new UserError('Dice are not available');
    if (!entry.modManual) entry.mod = bonusFor(code, entry.tokenId) ?? entry.mod;
    const mod = entry.mod;
    const expression = mod ? `1d20${mod > 0 ? '+' : '-'}${Math.abs(mod)}` : '1d20';
    const roll = services.dice.roll(expression);
    entry.init = Math.max(INIT_MIN, Math.min(INIT_MAX, roll.total));
    if (!isGM(player) && services.chat) {
      const name = tokensOf(code)[entry.tokenId]?.name ?? entry.name;
      services.chat.post(code, { kind: 'roll', author: player, text: `Initiative · ${name}`, roll });
    }
    return { id: entry.id, total: entry.init, expression };
  }

  /**
   * Roll for a set of entries. With no id: a player rolls for every entry they
   * own; the GM rolls for every GM-controlled entry that has no initiative yet.
   */
  function roll(code, player, { id, mod } = {}) {
    return update(code, (st) => {
      requireActive(st);
      let targets;
      if (id !== undefined && id !== null) {
        const entry = findEntry(st, id, player, code);
        if (!canControl(code, player, entry)) throw new UserError('You do not control that combatant', 403);
        targets = [entry];
      } else if (isGM(player)) {
        targets = st.entries.filter((e) => e.init === null && isNpc(code, e));
        if (!targets.length) throw new UserError('No unrolled GM combatants');
      } else {
        targets = st.entries.filter((e) => ownerOf(code, e) === player.id && entryVisibleTo(code, e, player));
        if (!targets.length) throw new UserError('You have no combatants in the initiative order');
      }
      if (mod !== undefined && mod !== null && mod !== '') {
        const m = validate.clampInt(mod, MOD_MIN, MOD_MAX, { field: 'initiative bonus' });
        for (const e of targets) Object.assign(e, { mod: m, modManual: true });
      }
      const rolls = targets.map((e) => rollFor(code, st, e, player));
      st.entries = sortEntries(st.entries);
      return { rolls };
    });
  }

  function step(st, dir) {
    if (!st.entries.length) throw new UserError('Nobody is in the initiative order');
    const idx = st.entries.findIndex((e) => e.id === st.turnId);
    if (dir > 0) {
      if (idx === -1) {
        st.turnId = st.entries[0].id;
        st.round = Math.max(1, st.round);
      } else if (idx === st.entries.length - 1) {
        st.turnId = st.entries[0].id;
        st.round = Math.min(MAX_ROUND, st.round + 1);
      } else {
        st.turnId = st.entries[idx + 1].id;
      }
    } else {
      if (idx === -1) throw new UserError('Combat has not begun yet');
      if (idx > 0) st.turnId = st.entries[idx - 1].id;
      else if (st.round > 1) {
        st.turnId = st.entries.at(-1).id;
        st.round -= 1;
      } else {
        st.turnId = null; // back to "not yet begun"
      }
    }
  }

  // ------------------------------------------------------------ handlers

  rooms.on('initiative:start', { gm: true, rate: 2 }, ({ room, data }) => {
    const tokenIds = cleanTokenIds(data.tokenIds);
    return update(room.code, (st) => {
      if (st.active) throw new UserError('Combat is already in progress');
      Object.assign(st, initial(), { active: true, round: 1 });
      const added = addTokens(room.code, st, tokenIds);
      return { added };
    });
  });

  rooms.on('initiative:add', { gm: true, rate: 5 }, ({ room, data }) => {
    const tokenIds = cleanTokenIds(data.tokenIds);
    if (!tokenIds.length) throw new UserError('Select at least one token');
    return update(room.code, (st) => {
      requireActive(st);
      return { added: addTokens(room.code, st, tokenIds) };
    });
  });

  rooms.on('initiative:remove', { gm: true, rate: 10 }, ({ room, data }) => {
    update(room.code, (st) => {
      const entry = findEntry(st, data.id);
      const idx = st.entries.indexOf(entry);
      st.entries.splice(idx, 1);
      if (st.turnId === entry.id) st.turnId = st.entries.length ? st.entries[idx % st.entries.length].id : null;
    });
  });

  rooms.on('initiative:roll', { rate: 5 }, ({ room, player, data }) =>
    roll(room.code, player, { id: data.id, mod: data.mod })
  );

  rooms.on('initiative:set', { rate: 10 }, ({ room, player, data }) => {
    update(room.code, (st) => {
      const entry = findEntry(st, data.id, player, room.code);
      if (!canControl(room.code, player, entry)) throw new UserError('You do not control that combatant', 403);
      let resort = false;
      if ('init' in data) {
        entry.init = data.init === null || data.init === '' ? null : validate.clampInt(data.init, INIT_MIN, INIT_MAX, { field: 'initiative' });
        resort = true;
      }
      if ('mod' in data) {
        entry.mod = validate.clampInt(data.mod, MOD_MIN, MOD_MAX, { field: 'initiative bonus' });
        entry.modManual = true;
        resort = true;
      }
      if ('hidden' in data) {
        if (!isGM(player)) throw new UserError('Only the GM can hide combatants', 403);
        entry.hidden = validate.bool(data.hidden);
      }
      if (resort) st.entries = sortEntries(st.entries);
    });
  });

  // Manual reorder (drag & drop) — used to break ties or override the order.
  rooms.on('initiative:move', { gm: true, rate: 10 }, ({ room, data }) => {
    update(room.code, (st) => {
      const entry = findEntry(st, data.id);
      const to = validate.clampInt(data.index, 0, st.entries.length - 1, { field: 'index' });
      st.entries.splice(st.entries.indexOf(entry), 1);
      st.entries.splice(to, 0, entry);
    });
  });

  // The GM, or the player whose turn it is ("End turn"), may advance.
  rooms.on('initiative:next', { rate: 4 }, ({ room, player }) =>
    update(room.code, (st) => {
      requireActive(st);
      if (!isGM(player)) {
        const current = st.entries.find((e) => e.id === st.turnId);
        if (!current || !canControl(room.code, player, current)) throw new UserError('It is not your turn', 403);
      }
      step(st, 1);
      return { round: st.round };
    })
  );

  rooms.on('initiative:prev', { gm: true, rate: 4 }, ({ room }) =>
    update(room.code, (st) => {
      requireActive(st);
      step(st, -1);
      return { round: st.round };
    })
  );

  rooms.on('initiative:end', { gm: true, rate: 2 }, ({ room }) => {
    rooms.setState(room.code, NS, initial(), { immediate: true });
    broadcast(room.code);
  });

  // Keep views fresh when tokens change (domain events from the tokens module).
  // Coalesced: one fog reveal or layer change can touch many tokens at once.
  const pending = new Set();
  function scheduleBroadcast(code) {
    if (pending.has(code)) return;
    pending.add(code);
    queueMicrotask(() => {
      pending.delete(code);
      broadcast(code);
    });
  }
  const inCombat = (code, tokenId) => read(code).entries.some((e) => e.tokenId === tokenId);
  events.on('token:removed', ({ roomCode, tokenId }) => {
    if (inCombat(roomCode, tokenId)) broadcast(roomCode); // broadcast() prunes the entry
  });
  events.on('token:updated', ({ roomCode, token }) => {
    if (token && inCombat(roomCode, token.id)) scheduleBroadcast(roomCode); // owner/visibility may have changed
  });
  // A combatant's token came into / went out of view for a player (fog, layers).
  events.on('token:visibility', ({ roomCode, tokenId }) => {
    if (inCombat(roomCode, tokenId)) scheduleBroadcast(roomCode);
  });
  // Players moved to another scene: `elsewhere` may have changed.
  events.on('map:views', ({ roomCode }) => {
    if (read(roomCode).active) scheduleBroadcast(roomCode);
  });

  rooms.onSync(({ socket, room, player }) => {
    const st = read(room.code);
    if (prune(room.code, st)) rooms.setState(room.code, NS, st);
    socket.emit('initiative:state', view(room.code, st, isGM(player) ? null : player));
  });

  // `/init [bonus]` chat command. The chat module consults this registry for
  // commands it does not know itself.
  const commands = (services.chatCommands ??= new Map());
  commands.set('init', {
    usage: '/init [bonus]           roll initiative for your combatants (GM: unrolled monsters)',
    run: ({ room, player, args }) => {
      const mod = args.trim();
      if (mod && !/^[+-]?\d{1,2}$/.test(mod)) throw new UserError('Usage: /init [bonus], e.g. /init +3');
      return roll(room.code, player, { mod: mod || undefined });
    },
  });

  services.initiative = {
    /** Current GM view of the tracker for a room (read-only snapshot). */
    state: (code) => view(code, read(code), null),
    /** Re-send views, e.g. after a module changes token visibility. */
    refresh: (code) => broadcast(code),
    /**
     * Add tokens to the tracker (F-016 encounter deploy), starting combat if none
     * is running. With roll: true, the new entries roll 1d20 + bonus as `player`
     * (a GM: secret, nothing posted to chat). -> { started, added, rolls }
     */
    addTokens(code, tokenIds, { roll: doRoll = false, player = null } = {}) {
      const ids = cleanTokenIds(tokenIds);
      return update(code, (st) => {
        const started = !st.active;
        if (started) Object.assign(st, initial(), { active: true, round: 1 });
        const added = addTokens(code, st, ids);
        let rolls = [];
        if (doRoll && player && isGM(player) && services.dice) {
          rolls = added.map((id) => rollFor(code, st, st.entries.find((e) => e.id === id), player));
          st.entries = sortEntries(st.entries);
        }
        return { started, added, rolls };
      });
    },
    /** Re-read bonuses from the bonus sources (e.g. a linked sheet changed). */
    refreshBonus(code, tokenId = null) {
      const st = read(code);
      if (!st.active || !st.entries.some((e) => !e.modManual && (!tokenId || e.tokenId === tokenId))) return;
      update(code, (s) => {
        let changed = false;
        for (const e of s.entries) {
          if (e.modManual || (tokenId && e.tokenId !== tokenId)) continue;
          const v = bonusFor(code, e.tokenId);
          if (v !== null && v !== e.mod) {
            e.mod = v;
            changed = true;
          }
        }
        if (changed) s.entries = sortEntries(s.entries);
      });
    },
  };
}
