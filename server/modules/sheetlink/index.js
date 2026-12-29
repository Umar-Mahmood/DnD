// Sheet <-> token link (F-019): a token can be tied to a character sheet.
//
// While linked, the token's hit points ARE the sheet's hit points: current,
// max and temp HP are mirrored both ways (token bar/quick box <-> sheet). The
// sheet is the source of truth when the link is made. The linked sheet also
// gives the initiative tracker its bonus (services.initiativeBonusSources) and
// is what the client's quick-roll menu rolls from.
//
// State (rooms ns "sheetlink"): { links: { [tokenId]: { sheetId, at } } }
//   A sheet may be linked to several tokens (copies on other scenes, a
//   duplicated scene); a token to at most one sheet.
//
// Socket events (client -> server):
//   sheetlink:link   { tokenId, sheetId }  needs control of the token (GM or owner)
//                                          AND edit rights on the sheet (GM or owner)
//   sheetlink:unlink { tokenId }           control of the token, or edit rights on its sheet
// Server -> client: sheetlink:state { links: { [tokenId]: sheetId } }, per player.
//
// Hidden information: a player only learns about a link when they may see the
// token (services.tokens.canSee: fog, GM layer, hidden, other scenes) AND may
// view the sheet (services.sheets.canView: private sheets). HP mirroring goes
// through services.tokenstatus, which filters HP per recipient as usual.
//
// services.sheetlink (e.g. for F-011 compendium monsters, F-031 combat):
//   sheetOf(code, tokenId) -> sheetId | null    tokensOf(code, sheetId) -> tokenIds
//   link(code, tokenId, sheetId)  (trusted)     unlink(code, tokenId)  (trusted)
// A compendium module can create an NPC sheet from a stat block and call
// link() on the token it places; everything else (HP, rolls, initiative) follows.

export const order = 130; // after tokens, tokenstatus, initiative, sheets (100) and scenes (120)

const NS = 'sheetlink';
const HP_FIELDS = new Set(['hp', 'hpMax', 'hpTemp']);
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
  /** The links one player may know about: { tokenId: sheetId }. */
  function viewFor(code, player) {
    const tokens = tokensState(code);
    const out = {};
    for (const [tokenId, l] of Object.entries(linksOf(code))) {
      const token = tokens[tokenId];
      if (!token) continue;
      if (!isGM(player) && !(canSeeToken(code, token, player) && canViewSheet(code, l.sheetId, player))) continue;
      if (isGM(player) && !services.sheets?.summary(code, l.sheetId)) continue;
      out[tokenId] = l.sheetId;
    }
    return out;
  }

  function broadcast(code) {
    const room = rooms.getRoom(code);
    if (!room) return;
    for (const pid of new Set(room.members.values())) {
      const player = room.players.get(pid);
      if (player) rooms.emitToPlayer(code, pid, 'sheetlink:state', { links: viewFor(code, player) });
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

  // ------------------------------------------------------- HP mirroring
  /** What the token's HP should be for a sheet (token HP never goes below 0). */
  const hpFromSheet = (data) => ({
    hp: Math.max(0, data.hp),
    max: Math.max(0, data.hpMax),
    temp: Math.max(0, data.hpTemp),
  });
  const sameHp = (a, b) => !!a && !!b && a.hp === b.hp && a.max === b.max && a.temp === b.temp;

  /** Copy the sheet's HP onto one token (no-op when it already matches). */
  function pushToToken(code, tokenId, data) {
    if (!services.tokenstatus?.set || !tokensState(code)[tokenId]) return;
    const want = hpFromSheet(data);
    const cur = services.tokenstatus.get(code, tokenId);
    // tokenstatus clamps hp to max; compare against the clamped value.
    const clamped = { ...want, hp: want.max > 0 ? Math.min(want.hp, want.max) : want.hp };
    if (sameHp(cur, clamped)) return;
    services.tokenstatus.set(code, tokenId, want);
  }

  function pushSheet(code, sheetId) {
    const tokenIds = tokensOfSheet(code, sheetId);
    if (!tokenIds.length) return;
    const sheet = services.sheets?.get(code, sheetId);
    if (!sheet) return;
    for (const tokenId of tokenIds) pushToToken(code, tokenId, sheet.data);
  }

  /** A linked token's HP changed (bar, quick box, combat): write it to the sheet. */
  function pullFromToken(code, tokenId, status) {
    const sheetId = sheetOf(code, tokenId);
    if (!sheetId || !status) return;
    const sheet = services.sheets?.get(code, sheetId);
    if (!sheet) return;
    const d = sheet.data;
    const expected = hpFromSheet(d);
    if (expected.max > 0) expected.hp = Math.min(expected.hp, expected.max);
    if (sameHp(status, expected)) return; // the token only reflects the sheet
    const ops = [];
    // A sheet at negative HP shows as 0 on the token: leave it alone then.
    if (status.hp !== expected.hp) ops.push({ op: 'set', path: ['hp'], value: status.hp });
    if (status.max !== expected.max) ops.push({ op: 'set', path: ['hpMax'], value: status.max });
    if (status.temp !== expected.temp) ops.push({ op: 'set', path: ['hpTemp'], value: status.temp });
    if (!ops.length) return;
    try {
      services.sheets.update(code, sheetId, ops); // fires sheet:updated -> other linked tokens follow
    } catch (err) {
      log.warn?.(`[sheetlink] could not update sheet ${sheetId}: ${err.message}`);
    }
  }

  // ------------------------------------------------------------- links
  function link(code, tokenId, sheetId) {
    if (!tokensState(code)[tokenId]) throw new UserError('Token not found', 404);
    if (!services.sheets?.summary(code, sheetId)) throw new UserError('That character sheet no longer exists', 404);
    rooms.mutate(code, NS, { links: {} }, (st) => {
      st.links ??= {};
      st.links[tokenId] = { sheetId, at: Date.now() };
    });
    pushSheet(code, sheetId);
    services.initiative?.refreshBonus?.(code, tokenId);
    broadcast(code);
  }

  function unlink(code, tokenId) {
    if (!linksOf(code)[tokenId]) return false;
    rooms.mutate(code, NS, { links: {} }, (st) => {
      delete st.links[tokenId];
    });
    broadcast(code);
    return true;
  }

  /** Drop links whose token or sheet is gone (keeps the namespace bounded). */
  function prune(code) {
    const st = rooms.getState(code, NS, null);
    if (!st?.links) return false;
    const tokens = tokensState(code);
    let changed = false;
    for (const [tokenId, l] of Object.entries(st.links)) {
      if (!tokens[tokenId] || !services.sheets?.summary(code, l.sheetId)) {
        delete st.links[tokenId];
        changed = true;
      }
    }
    if (changed) rooms.setState(code, NS, st);
    return changed;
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
    socket.emit('sheetlink:state', { links: viewFor(room.code, player) });
  });

  // ------------------------------------------------------ domain events
  events.on('sheet:updated', ({ roomCode, id, ops }) => {
    if (!tokensOfSheet(roomCode, id).length) return;
    const paths = ops ? ops.map((o) => o.path?.[0]) : null; // null: whole sheet replaced
    if (!paths || paths.some((p) => HP_FIELDS.has(p))) pushSheet(roomCode, id);
    if (!paths || paths.some((p) => INIT_FIELDS.has(p))) {
      for (const tokenId of tokensOfSheet(roomCode, id)) services.initiative?.refreshBonus?.(roomCode, tokenId);
    }
  });
  events.on('tokenstatus:changed', ({ roomCode, tokenId, status }) => pullFromToken(roomCode, tokenId, status));

  events.on('sheet:removed', ({ roomCode, id }) => {
    const tokenIds = tokensOfSheet(roomCode, id);
    if (!tokenIds.length) return;
    rooms.mutate(roomCode, NS, { links: {} }, (st) => {
      for (const t of tokenIds) delete st.links[t];
    });
    broadcast(roomCode);
  });
  // Owner / privacy changed: who may know about the link changed too.
  events.on('sheet:meta', ({ roomCode, id }) => {
    if (tokensOfSheet(roomCode, id).length) scheduleBroadcast(roomCode);
  });

  events.on('token:removed', ({ roomCode, tokenId }) => {
    const st = rooms.getState(roomCode, NS, null);
    if (!st?.links?.[tokenId]) return;
    delete st.links[tokenId];
    rooms.setState(roomCode, NS, st);
    // Clients drop the link together with the token.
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
    link: (code, tokenId, sheetId) => link(code, tokenId, sheetId),
    unlink: (code, tokenId) => unlink(code, tokenId),
  };
}
