// Token status: hit points (current / max / temp), SRD conditions and
// exhaustion for tokens on the map.
//
// State (rooms ns "tokenstatus"): { [tokenId]: Status }
//   Status = { hp, max, temp, show, conditions: string[], exhaustion }
//   show   who sees the HP numbers/bar: 'gm' | 'owner' (owner + GM) | 'all'
//
// Hidden information: HP numbers are only sent to players allowed to see them
// (filtered server-side per recipient). Conditions, exhaustion and the "down"
// flag (0 HP) are visible on the battlefield and therefore sent to everyone
// who can see the token. Nothing at all is sent about a token the player may
// not see (fog, GM layer, hidden: services.tokens.canSee); when a token comes
// into view its status follows (tokens module 'token:visibility' event; several
// at once are coalesced into one tokenstatus:many { statuses } per player).
//
// Permissions: the GM edits everything. A token's owner may adjust HP when
// the bar is visible to them (show !== 'gm') and toggle conditions/exhaustion.
// Only the GM changes visibility or clears a status.
//
// Domain event: 'tokenstatus:changed' { roomCode, tokenId, status } after every
// change made through set/adjust/condition (and services.tokenstatus.adjust/set).

export const CONDITIONS = [
  'blinded', 'charmed', 'deafened', 'frightened', 'grappled', 'incapacitated', 'invisible',
  'paralyzed', 'petrified', 'poisoned', 'prone', 'restrained', 'stunned', 'unconscious',
];
export const VISIBILITY = ['gm', 'owner', 'all'];
const NS = 'tokenstatus';
const HP_LIMIT = 99999;
const MAX_EXHAUSTION = 6;

/** Apply a signed HP change: damage eats temp HP first; healing is capped at max (if set). */
export function applyDelta(status, delta) {
  const s = { ...status };
  if (delta < 0) {
    let dmg = -delta;
    const fromTemp = Math.min(s.temp, dmg);
    s.temp -= fromTemp;
    dmg -= fromTemp;
    s.hp = Math.max(0, s.hp - dmg);
  } else if (delta > 0) {
    s.hp = s.max > 0 ? Math.min(s.max, s.hp + delta) : Math.min(HP_LIMIT, s.hp + delta);
  }
  return s;
}

const isDown = (s) => s.max > 0 && s.hp <= 0;

export function register({ rooms, events, services, validate, UserError }) {
  const all = (code) => rooms.getState(code, NS, null) ?? {};
  const tokensOf = (code) => rooms.getState(code, 'tokens', null) ?? {};

  const blank = () => ({ hp: 0, max: 0, temp: 0, show: 'owner', conditions: [], exhaustion: 0 });

  // The shared "may this player know about this token" check (fog + layers).
  const canSeeToken = (code, token, player) => services.tokens?.canSee?.(code, token, player) ?? true;

  const findToken = (code, id, player = null) => {
    const token = tokensOf(code)[validate.cleanId(id, 'token id')];
    if (!token || (player && !canSeeToken(code, token, player))) throw new UserError('Token not found', 404);
    return token;
  };

  const isOwner = (player, token) => !!token.ownerId && token.ownerId === player.id;
  const canSeeHp = (player, token, s) =>
    player.role === 'gm' || s.show === 'all' || (s.show === 'owner' && isOwner(player, token));

  /** What one player may know about a token's status. */
  function view(player, token, s) {
    const v = { id: token.id, conditions: [...s.conditions], exhaustion: s.exhaustion, down: isDown(s), hasHp: false };
    if (canSeeHp(player, token, s)) Object.assign(v, { hasHp: true, hp: s.hp, max: s.max, temp: s.temp, show: s.show });
    return v;
  }

  /** Send one token's status to every online player, filtered per recipient. */
  function broadcast(code, tokenId) {
    const room = rooms.getRoom(code);
    if (!room) return;
    const token = tokensOf(code)[tokenId];
    const s = all(code)[tokenId];
    const online = new Set(room.members.values());
    for (const pid of online) {
      const player = room.players.get(pid);
      if (!player) continue;
      if (token && !canSeeToken(code, token, player)) continue;
      if (!token || !s) rooms.emitToPlayer(code, pid, 'tokenstatus:removed', { id: tokenId });
      else rooms.emitToPlayer(code, pid, 'tokenstatus:updated', view(player, token, s));
    }
  }

  /** Drop statuses whose token no longer exists (keeps the namespace bounded). */
  function prune(code) {
    const tokens = tokensOf(code);
    const statuses = rooms.getState(code, NS, null);
    if (!statuses) return;
    let changed = false;
    for (const id of Object.keys(statuses)) {
      if (!tokens[id]) {
        delete statuses[id];
        changed = true;
      }
    }
    if (changed) rooms.setState(code, NS, statuses);
  }

  /** Read-modify-write one token's status, then broadcast. Returns the new status. */
  function update(code, tokenId, fn) {
    let next;
    rooms.mutate(code, NS, {}, (state) => {
      next = fn(state[tokenId] ? structuredClone(state[tokenId]) : blank());
      state[tokenId] = next;
    });
    prune(code);
    broadcast(code, tokenId);
    // Domain event for modules that mirror HP elsewhere (F-019 sheet links).
    events.emit('tokenstatus:changed', { roomCode: code, tokenId, status: structuredClone(next) });
    return next;
  }

  const cleanHp = (v, field) => validate.clampInt(v, 0, HP_LIMIT, { field });

  function requireEditor(player, token, s, { hp = false } = {}) {
    if (player.role === 'gm') return;
    if (!isOwner(player, token)) throw new UserError('You do not control that token', 403);
    if (hp && s.show === 'gm') throw new UserError('Only the GM can change this token’s hit points', 403);
  }

  // Set any subset of fields. { id, hp?, max?, temp?, show?, conditions?, exhaustion? }
  rooms.on('tokenstatus:set', { rate: 10 }, ({ room, player, data }) => {
    const token = findToken(room.code, data.id, player);
    const current = all(room.code)[token.id] ?? blank();
    const touchesHp = ['hp', 'max', 'temp'].some((k) => k in data);
    requireEditor(player, token, current, { hp: touchesHp });
    if ('show' in data && player.role !== 'gm') throw new UserError('Only the GM can change who sees the HP bar', 403);

    const patch = {};
    if ('max' in data) patch.max = cleanHp(data.max, 'max HP');
    if ('hp' in data) patch.hp = cleanHp(data.hp, 'HP');
    if ('temp' in data) patch.temp = cleanHp(data.temp, 'temp HP');
    if ('show' in data) {
      if (!VISIBILITY.includes(data.show)) throw new UserError('Invalid visibility');
      patch.show = data.show;
    }
    if ('conditions' in data) {
      if (!Array.isArray(data.conditions) || data.conditions.length > CONDITIONS.length) throw new UserError('Invalid conditions');
      for (const c of data.conditions) if (!CONDITIONS.includes(c)) throw new UserError('Unknown condition');
      patch.conditions = CONDITIONS.filter((c) => data.conditions.includes(c)); // canonical order, no dupes
    }
    if ('exhaustion' in data) patch.exhaustion = validate.clampInt(data.exhaustion, 0, MAX_EXHAUSTION, { field: 'exhaustion' });

    const status = update(room.code, token.id, (s) => {
      const firstMax = 'max' in patch && s.max === 0 && !('hp' in patch);
      Object.assign(s, patch);
      if (firstMax) s.hp = s.max; // setting max for the first time starts at full health
      if (s.max > 0 && s.hp > s.max) s.hp = s.max;
      return s;
    });
    return { status: view(player, token, status) };
  });

  // Quick damage / healing. { id, delta } (negative = damage)
  rooms.on('tokenstatus:adjust', { rate: 10 }, ({ room, player, data }) => {
    const token = findToken(room.code, data.id, player);
    const current = all(room.code)[token.id] ?? blank();
    requireEditor(player, token, current, { hp: true });
    const delta = validate.clampInt(data.delta, -HP_LIMIT, HP_LIMIT, { field: 'amount' });
    const status = update(room.code, token.id, (s) => applyDelta(s, delta));
    return { status: view(player, token, status) };
  });

  // Toggle one condition (race-free, unlike sending the whole list). { id, condition, on }
  rooms.on('tokenstatus:condition', { rate: 15 }, ({ room, player, data }) => {
    const token = findToken(room.code, data.id, player);
    if (!CONDITIONS.includes(data.condition)) throw new UserError('Unknown condition');
    requireEditor(player, token, all(room.code)[token.id] ?? blank());
    const on = validate.bool(data.on);
    const status = update(room.code, token.id, (s) => {
      const set = new Set(s.conditions);
      if (on) set.add(data.condition);
      else set.delete(data.condition);
      s.conditions = CONDITIONS.filter((c) => set.has(c));
      return s;
    });
    return { status: view(player, token, status) };
  });

  // Remove the whole status from a token (GM).
  rooms.on('tokenstatus:clear', { gm: true, rate: 10 }, ({ room, data }) => {
    const token = findToken(room.code, data.id);
    rooms.mutate(room.code, NS, {}, (state) => {
      delete state[token.id];
    });
    broadcast(room.code, token.id);
  });

  events.on('token:removed', ({ roomCode, tokenId }) => {
    const statuses = rooms.getState(roomCode, NS, null);
    if (!statuses?.[tokenId]) return;
    delete statuses[tokenId];
    rooms.setState(roomCode, NS, statuses);
    // Clients drop the status when they see token:removed; nothing else to send.
  });

  // Ownership decides who sees "owner"-visible HP: re-send on change.
  events.on('token:updated', ({ roomCode, token, prevOwnerId }) => {
    if (token.ownerId !== prevOwnerId && all(roomCode)[token.id]) broadcast(roomCode, token.id);
  });

  // A token came into view for one player: send its status (on the way out the
  // client drops it together with the token on token:removed).
  // Coalesced per player: a fog reveal can bring many tokens into view at once,
  // which then costs one tokenstatus:many packet instead of one per token.
  const cameIntoView = new Map(); // `${roomCode}\u0000${playerId}` -> Set(tokenId)
  events.on('room:deleted', ({ roomCode }) => {
    for (const k of cameIntoView.keys()) if (k.startsWith(`${roomCode}\u0000`)) cameIntoView.delete(k);
  });
  events.on('token:visibility', ({ roomCode, playerId, tokenId, visible }) => {
    if (!visible || !all(roomCode)[tokenId]) return;
    const key = `${roomCode}\u0000${playerId}`;
    let ids = cameIntoView.get(key);
    if (ids) return void ids.add(tokenId);
    cameIntoView.set(key, (ids = new Set([tokenId])));
    queueMicrotask(() => {
      cameIntoView.delete(key);
      const player = rooms.getRoom(roomCode)?.players.get(playerId);
      if (!player) return;
      const tokens = tokensOf(roomCode);
      const statuses = all(roomCode);
      const out = [...ids]
        .filter((id) => tokens[id] && statuses[id] && canSeeToken(roomCode, tokens[id], player))
        .map((id) => view(player, tokens[id], statuses[id]));
      if (out.length === 1) rooms.emitToPlayer(roomCode, playerId, 'tokenstatus:updated', out[0]);
      else if (out.length > 1) rooms.emitToPlayer(roomCode, playerId, 'tokenstatus:many', { statuses: out });
    });
  });

  rooms.onSync(({ socket, room, player }) => {
    prune(room.code);
    const tokens = tokensOf(room.code);
    const statuses = Object.entries(all(room.code))
      .filter(([id]) => tokens[id] && canSeeToken(room.code, tokens[id], player))
      .map(([id, s]) => view(player, tokens[id], s));
    socket.emit('tokenstatus:state', { statuses });
  });

  // For other modules (e.g. combat automation, sheet links).
  services.tokenstatus = {
    conditions: CONDITIONS,
    get: (code, tokenId) => structuredClone(all(code)[tokenId] ?? null),
    adjust(code, tokenId, delta) {
      findToken(code, tokenId);
      const d = validate.clampInt(delta, -HP_LIMIT, HP_LIMIT, { field: 'amount' });
      return structuredClone(update(code, tokenId, (s) => applyDelta(s, d)));
    },
    /**
     * Trusted: set any of { hp, max, temp, conditions, exhaustion } (clamped like
     * tokenstatus:set; unknown conditions are dropped).
     */
    set(code, tokenId, patch = {}) {
      findToken(code, tokenId);
      const clean = {};
      for (const k of ['hp', 'max', 'temp']) if (k in patch) clean[k] = Math.max(0, Math.min(HP_LIMIT, Math.round(Number(patch[k]) || 0)));
      if (Array.isArray(patch.conditions)) clean.conditions = CONDITIONS.filter((c) => patch.conditions.includes(c));
      if ('exhaustion' in patch) clean.exhaustion = Math.max(0, Math.min(MAX_EXHAUSTION, Math.round(Number(patch.exhaustion) || 0)));
      return structuredClone(
        update(code, tokenId, (s) => {
          Object.assign(s, clean);
          if (s.max > 0 && s.hp > s.max) s.hp = s.max;
          return s;
        })
      );
    },
  };
}
