// Layers & hidden tokens (F-007).
//
// Every token sits on one of four layers (services.tokens.LAYERS):
//   map      props drawn under everything (doors, furniture, terrain pieces)
//   objects  loot, traps, markers
//   tokens   creatures (the default)
//   gm       the GM's staging layer: never sent to players
// and may additionally be `hidden` (GM only, also never sent to players).
//
// Hidden information: this module registers a *strict* visibility filter on
// the tokens module, so GM-layer and hidden tokens are filtered server-side
// for every player, owners included. All other token-scoped data (HP,
// initiative...) goes through services.tokens.canSee, so it follows along.
//
// Locks (room state ns "layers": { locked: { [layer]: bool } }): a locked
// layer's tokens cannot be dragged by anyone (server-enforced move guard);
// clients also make them click-through. Changing the layer still works.
//
// Server events (all GM):
//   layers:set    { ids: string[], layer }
//   layers:hide   { ids: string[], hidden: bool }
//   layers:reveal { ids: string[] }   un-hide, and lift GM-layer tokens to "tokens"
//   layers:lock   { layer, locked: bool }
// Server -> client: layers:state { locked } (everyone), layers:revealed { ids }
// (only to players who are about to see those tokens appear: animation cue).

const NS = 'layers';
const MAX_IDS = 500;

export const order = 105; // after tokens (100) so services.tokens exists; before fog (110)

export function register({ rooms, services, validate, UserError, log }) {
  const tokensApi = () => services.tokens;
  const LAYERS = services.tokens?.LAYERS ?? ['map', 'objects', 'tokens', 'gm'];
  const LABELS = { map: 'Map', objects: 'Objects', tokens: 'Tokens', gm: 'GM' };

  const initial = () => ({ locked: Object.fromEntries(LAYERS.map((l) => [l, false])) });
  const read = (code) => ({ ...initial(), ...(rooms.getState(code, NS, null) ?? {}) });
  const layerOf = (token) => (LAYERS.includes(token.layer) ? token.layer : 'tokens');
  const isConcealed = (token) => token.hidden === true || token.layer === 'gm';

  if (!services.tokens?.addVisibilityFilter) {
    log.warn?.('[layers] tokens service missing: hidden tokens cannot be filtered');
    return;
  }

  // ------------------------------------------------------------------ hooks
  services.tokens.addVisibilityFilter((_code, token) => !isConcealed(token), { strict: true, secret: true });
  services.tokens.addMoveGuard?.((code, token) => {
    const layer = layerOf(token);
    return read(code).locked[layer] ? `The ${LABELS[layer]} layer is locked` : null;
  });

  // ---------------------------------------------------------------- helpers
  function cleanIds(value) {
    if (!Array.isArray(value) || !value.length) throw new UserError('Select at least one token');
    if (value.length > MAX_IDS) throw new UserError(`Too many tokens (max ${MAX_IDS})`);
    return [...new Set(value.map((id) => validate.cleanId(id, 'token id')))];
  }

  const cleanLayer = (v) => {
    if (!LAYERS.includes(v)) throw new UserError('Invalid layer');
    return v;
  };

  /**
   * Apply `change(token)` to each token. Players who will newly see a token get
   * `layers:revealed` first (so their client fades it in when token:added
   * arrives), then the tokens module publishes the change per player.
   */
  function apply(room, ids, change) {
    const tokens = ids.map((id) => {
      const t = tokensApi().get(room.code, id);
      if (!t) throw new UserError('Token not found', 404);
      return t;
    });
    const reveals = new Map(); // playerId -> ids
    const online = new Set(room.members.values());
    for (const t of tokens) {
      const next = { ...t };
      change(next);
      for (const pid of online) {
        const p = room.players.get(pid);
        if (!p || p.role === 'gm') continue;
        if (!tokensApi().canSee(room.code, t, p) && tokensApi().canSee(room.code, next, p)) {
          if (!reveals.has(pid)) reveals.set(pid, []);
          reveals.get(pid).push(t.id);
        }
      }
    }
    for (const [pid, revealed] of reveals) rooms.emitToPlayer(room.code, pid, 'layers:revealed', { ids: revealed });
    const out = tokens.map((t) => tokensApi().patch(room.code, t.id, change));
    return { tokens: out.map((t) => ({ id: t.id, layer: layerOf(t), hidden: t.hidden === true })) };
  }

  // --------------------------------------------------------------- handlers
  rooms.on('layers:set', { gm: true, rate: 10 }, ({ room, data }) => {
    const layer = cleanLayer(data.layer);
    return apply(room, cleanIds(data.ids), (t) => {
      t.layer = layer;
    });
  });

  rooms.on('layers:hide', { gm: true, rate: 10 }, ({ room, data }) => {
    const hidden = validate.bool(data.hidden);
    return apply(room, cleanIds(data.ids), (t) => {
      t.hidden = hidden;
    });
  });

  const revealToken = (t) => {
    t.hidden = false;
    if (t.layer === 'gm') t.layer = 'tokens';
  };
  rooms.on('layers:reveal', { gm: true, rate: 10 }, ({ room, data }) => apply(room, cleanIds(data.ids), revealToken));

  rooms.on('layers:lock', { gm: true, rate: 10 }, ({ room, data }) => {
    const layer = cleanLayer(data.layer);
    const locked = validate.bool(data.locked);
    let state;
    rooms.mutate(room.code, NS, initial(), (s) => {
      s.locked = { ...initial().locked, ...s.locked, [layer]: locked };
      state = { locked: { ...s.locked } };
    });
    rooms.emit(room.code, 'layers:state', state);
    return state;
  });

  rooms.onSync(({ socket, room }) => {
    socket.emit('layers:state', { locked: read(room.code).locked });
  });

  services.layers = {
    LAYERS,
    isConcealed,
    isLocked: (code, layer) => !!read(code).locked[layer],
    /** Same as layers:reveal (F-016 "reveal encounter"): un-hide and lift GM-layer tokens to "tokens". */
    reveal(code, ids) {
      const room = rooms.getRoom(code);
      if (!room) throw new UserError('Room not found', 404);
      return apply(room, cleanIds(ids), revealToken);
    },
  };
}
