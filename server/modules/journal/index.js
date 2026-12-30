// Journal & notes (F-017): the campaign's memory. GM lore entries, session
// recaps, player notes and party notes, with folders, tags, search, @-links and
// map pins.
//
// Who sees an entry (`canView`) — decided here, on the server, for every emit:
//   - its owner always;
//   - vis 'all'      everyone in the room;
//   - vis 'players'  the chosen players (+ GMs);
//   - vis 'private'  nobody else. A GM's private entry is a *GM secret*, shared
//                    by all GMs of the room; a player's private note is theirs
//                    alone (the GM does not get it either).
// Who edits (`canEdit`): the owner, a GM (for anything the GM can see), and,
// when the owner ticked `collab` ("party can edit"), everyone who can see it.
// Only the owner (or a GM, for GM-owned entries) changes sharing.
//
// Hidden information never leaves the server: snapshots, live changes, search
// results, backlinks and map pins are all filtered per player through
// `canView`. Players never learn who else an entry is shared with. A player
// who loses access gets `journal:removed`. Pins are also filtered by scene
// (`services.maps.viewOf`) and by fog + vision (`services.visibility`: revealed,
// and in sight or explored on scenes with vision, QA O11); the owner of a pin
// always sees it.
//
// Editing is last-write-wins per field (title, body, folder, tags) with a
// revision per field: an update carries the revision it was based on, and a
// stale write is refused with the current value (`conflicts`) unless the
// client sends `force` (the user chose "keep mine"). So nobody overwrites a
// collaborator's text without seeing it first.
//
// Storage: own table `journal_entries` (one JSON document per entry, written
// through on every change, cached per room). Pins live in the `journal` room
// state ({ pins: [...] }).
//
// Socket events (client -> server):
//   journal:get    { id }                                   -> { entry, backlinks }
//   journal:create { title, body?, folder?, tags?, vis?, players?, collab? } -> { entry }
//   journal:recap  { date? }  (GM)  new "Session N" recap entry   -> { entry }
//   journal:update { id, fields: {title?,body?,folder?,tags?}, base: {field: rev}, force?, client? }
//                                                            -> { revs, applied, conflicts }
//   journal:share  { id, vis, players?, collab? }           -> { entry }
//   journal:remove { id }
//   journal:search { q }                                    -> { results: [{ id, snippet }] }
//   journal:pin:add    { entryId, x, y, mapId? }            -> { pin }
//   journal:pin:move   { id, x, y }
//   journal:pin:remove { id }
//   journal:pins:get   { }  re-read the pins of my scene (a GM's preview does not re-sync) -> { mapId, pins }
// Server -> client:
//   journal:state   { entries: [summary] }      snapshot on sync (filtered)
//   journal:upsert  { entry: summary, reason }  created | shared | updated | received
//   journal:changed { id, fields, revs, by, client, excerpt, size, updatedAt }
//   journal:removed { id }                       deleted, or access revoked
//   journal:pins    { mapId, pins }              snapshot for the player's scene
//   journal:pin:upsert { pins }  /  journal:pin:removed { ids }
//
// services.journal: list(code, player), get(code, id), canView(code, id, player), pins(code, player).

import crypto from 'node:crypto';
import {
  LIMITS,
  normalizeFolder,
  normalizeTags,
  excerpt,
  extractLinks,
  parseQuery,
  matches,
  snippet,
} from '../../../public/js/modules/journal-format.js';

export const order = 140; // after maps (100), fog (110) and scenes (120)

const NS = 'journal';
const MAX_ENTRIES = 1000; // per room
const MAX_PLAYER_ENTRIES = 200; // per (non-GM) player
const MAX_PINS_PER_MAP = 300;
const MAX_PLAYER_PINS = 60; // per player per room
const MAX_SHARE_IDS = 100;
const MAX_RESULTS = 60;
const COORD = 100000;
const FIELDS = ['title', 'body', 'folder', 'tags'];
const VIS = new Set(['private', 'all', 'players']);
const FOG_REFRESH_MS = 120;

const newId = (prefix) => `${prefix}${crypto.randomBytes(9).toString('base64url')}`;

export function register({ db, rooms, services, events, validate, UserError, log }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS journal_entries (
      id          TEXT PRIMARY KEY,
      room_code   TEXT NOT NULL REFERENCES rooms(code) ON DELETE CASCADE,
      owner_id    TEXT NOT NULL,
      data        TEXT NOT NULL,
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_journal_room ON journal_entries(room_code);
  `);
  const stmt = {
    byRoom: db.prepare('SELECT data FROM journal_entries WHERE room_code = ? ORDER BY created_at'),
    upsert: db.prepare(
      `INSERT INTO journal_entries (id, room_code, owner_id, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`
    ),
    remove: db.prepare('DELETE FROM journal_entries WHERE id = ? AND room_code = ?'),
  };

  // ------------------------------------------------------------- storage
  const cache = new Map(); // room code -> Map(id -> entry)
  events.on('room:deleted', ({ roomCode }) => {
    cache.delete(roomCode);
    seen.delete(roomCode);
  });

  function all(code) {
    let map = cache.get(code);
    if (!map) {
      map = new Map();
      for (const row of stmt.byRoom.all(code)) {
        try {
          const e = JSON.parse(row.data);
          map.set(e.id, e);
        } catch (err) {
          log.warn?.('[journal] skipping unreadable row', err);
        }
      }
      cache.set(code, map);
    }
    return map;
  }

  const save = (code, e) => stmt.upsert.run(e.id, code, e.ownerId, JSON.stringify(e), e.createdAt, e.updatedAt);

  /** Links are parsed once per body revision (backlinks scan every visible entry). */
  const linkCache = new Map(); // entry id -> { rev, ids: Set, titles: Set }
  function linksOf(e) {
    const hit = linkCache.get(e.id);
    if (hit && hit.rev === e.revs.body) return hit;
    const ids = new Set();
    const titles = new Set();
    for (const l of extractLinks(e.body)) {
      if (l.kind === 'entry') ids.add(l.id);
      else if (l.kind === 'title') titles.add(l.label.toLowerCase());
    }
    const out = { rev: e.revs.body, ids, titles };
    linkCache.set(e.id, out);
    return out;
  }

  // ------------------------------------------------------------ visibility
  const isGM = (p) => rooms.isGM(p);
  const roomPlayers = (code) => [...(rooms.getRoom(code)?.players.values() ?? [])];
  const onlinePlayers = (code) => {
    const room = rooms.getRoom(code);
    if (!room) return [];
    return [...new Set(room.members.values())].map((id) => room.players.get(id)).filter(Boolean);
  };

  function canView(e, p) {
    if (!e || !p) return false;
    if (e.ownerId === p.id) return true;
    if (e.vis === 'all') return true;
    if (e.vis === 'players') return isGM(p) || e.players.includes(p.id);
    return e.gmOwned && isGM(p); // private: GM secrets are shared by the GMs
  }
  const canEdit = (e, p) => canView(e, p) && (e.ownerId === p.id || isGM(p) || e.collab);
  const canShare = (e, p) => !!p && (e.ownerId === p.id || (e.gmOwned && isGM(p)));
  const canDelete = (e, p) => canView(e, p) && (e.ownerId === p.id || isGM(p));

  const ownerName = (code, e) => rooms.getRoom(code)?.players.get(e.ownerId)?.name ?? 'Someone';

  /** The entry's list data as `p` may see it (no body). */
  function summary(code, e, p) {
    const out = {
      id: e.id,
      title: e.title,
      folder: e.folder,
      tags: [...e.tags],
      vis: e.vis,
      collab: e.collab,
      gmOwned: e.gmOwned,
      mine: e.ownerId === p.id,
      owner: ownerName(code, e),
      canEdit: canEdit(e, p),
      canShare: canShare(e, p),
      canDelete: canDelete(e, p),
      recap: e.recap ? { ...e.recap } : null,
      excerpt: excerpt(e.body),
      size: e.body.length,
      revs: { ...e.revs },
      createdAt: e.createdAt,
      updatedAt: e.updatedAt,
      updatedBy: e.updatedBy,
    };
    // The share list only goes to whoever may change it.
    if (out.canShare) out.players = [...e.players];
    return out;
  }
  const full = (code, e, p) => ({ ...summary(code, e, p), body: e.body });

  function backlinks(code, e, p) {
    const title = e.title.toLowerCase();
    const out = [];
    for (const other of all(code).values()) {
      if (other.id === e.id || !canView(other, p)) continue;
      const l = linksOf(other);
      if (l.ids.has(e.id) || l.titles.has(title)) out.push({ id: other.id, title: other.title });
    }
    return out.slice(0, 50);
  }

  function find(code, id, p) {
    const e = all(code).get(validate.cleanId(id, 'entry id'));
    // "Not found" for entries the player may not see: they can't probe for secrets.
    if (!e || !canView(e, p)) throw new UserError('Entry not found', 404);
    return e;
  }

  // -------------------------------------------------------------- emitting
  /** Holders (player ids) of an entry right now. */
  const holders = (code, e) => new Set(roomPlayers(code).filter((p) => canView(e, p)).map((p) => p.id));

  /** Re-announce an entry after any change of access; send removals to those who lost it. */
  function reshare(code, e, before, reason) {
    for (const p of roomPlayers(code)) {
      const had = before.has(p.id);
      const has = canView(e, p);
      if (had && !has) rooms.emitToPlayer(code, p.id, 'journal:removed', { id: e.id });
      if (has) rooms.emitToPlayer(code, p.id, 'journal:upsert', { entry: summary(code, e, p), reason: had ? reason : 'received' });
    }
  }

  function touch(code, e, player) {
    e.updatedAt = Date.now();
    e.updatedBy = player?.name ?? e.updatedBy;
    e.rev += 1;
    save(code, e);
  }

  // --------------------------------------------------------- validation
  const cleanTitle = (v) => validate.cleanString(v, { max: LIMITS.title, field: 'Title' });
  function cleanBody(v) {
    if (v !== undefined && v !== null && typeof v !== 'string') throw new UserError('Text must be text');
    if (typeof v === 'string' && v.length > LIMITS.body * 1.5) throw new UserError(`Text is too long (max ${LIMITS.body} characters)`);
    const s = validate.cleanString(v ?? '', { max: LIMITS.body, multiline: true, allowEmpty: true, field: 'Text' });
    return s;
  }
  function cleanFolder(v) {
    if (v !== undefined && v !== null && typeof v !== 'string') throw new UserError('Folder must be text');
    return normalizeFolder(v ?? '');
  }
  function cleanTags(v) {
    if (v !== undefined && v !== null && typeof v !== 'string' && !Array.isArray(v)) throw new UserError('Tags must be a list');
    return normalizeTags(v ?? []);
  }
  const CLEAN = { title: cleanTitle, body: cleanBody, folder: cleanFolder, tags: cleanTags };
  const same = (a, b) => (Array.isArray(a) ? Array.isArray(b) && a.length === b.length && a.every((x, i) => x === b[i]) : a === b);

  /** { vis, players, collab } from a payload, checked against the room's players. */
  function cleanShare(code, data, e, owner) {
    const vis = data.vis === undefined ? e?.vis ?? 'private' : data.vis;
    if (!VIS.has(vis)) throw new UserError('Invalid visibility');
    let players = [];
    if (vis === 'players') {
      const raw = data.players ?? e?.players ?? [];
      if (!Array.isArray(raw) || raw.length > MAX_SHARE_IDS) throw new UserError('Invalid player list');
      const room = rooms.getRoom(code);
      for (const id of raw) {
        const p = room?.players.get(validate.cleanId(id, 'player id'));
        if (!p) throw new UserError('Unknown player', 404);
        // GMs see shared entries anyway; the owner always does.
        if (!isGM(p) && p.id !== owner.id && !players.includes(p.id)) players.push(p.id);
      }
    }
    const collab = data.collab === undefined ? !!e?.collab : validate.bool(data.collab);
    return { vis, players, collab };
  }

  function createEntry(code, player, data, extra = {}) {
    const map = all(code);
    if (map.size >= MAX_ENTRIES) throw new UserError(`A room can hold at most ${MAX_ENTRIES} journal entries`);
    if (!isGM(player)) {
      let mine = 0;
      for (const e of map.values()) if (e.ownerId === player.id) mine++;
      if (mine >= MAX_PLAYER_ENTRIES) throw new UserError(`You can keep at most ${MAX_PLAYER_ENTRIES} notes`);
    }
    const now = Date.now();
    const e = {
      id: newId('j_'),
      ownerId: player.id,
      gmOwned: isGM(player),
      title: cleanTitle(data.title),
      body: cleanBody(data.body),
      folder: cleanFolder(data.folder),
      tags: cleanTags(data.tags),
      ...cleanShare(code, data, null, player),
      recap: null,
      revs: { title: 1, body: 1, folder: 1, tags: 1 },
      rev: 1,
      createdAt: now,
      updatedAt: now,
      updatedBy: player.name,
      ...extra,
    };
    map.set(e.id, e);
    save(code, e);
    for (const p of roomPlayers(code)) {
      if (canView(e, p)) rooms.emitToPlayer(code, p.id, 'journal:upsert', { entry: summary(code, e, p), reason: p.id === player.id ? 'created' : 'received' });
    }
    return e;
  }

  // ------------------------------------------------------------------ pins
  const pinState = (code) => rooms.getState(code, NS, null) ?? { pins: [] };
  const mutatePins = (code, fn) =>
    rooms.mutate(code, NS, { pins: [] }, (s) => {
      s.pins ??= [];
      fn(s);
    });

  const viewOf = (code, p) => services.maps?.viewOf?.(code, p) ?? null;

  function pinVisible(code, pin, p, mapId = viewOf(code, p)) {
    if (!mapId || pin.mapId !== mapId) return false;
    const e = all(code).get(pin.entryId);
    if (!canView(e, p)) return false;
    if (isGM(p) || pin.ownerId === p.id) return true;
    const vis = services.visibility;
    return !vis || vis.pointVisibleTo(code, pin.mapId, p, { x: pin.x, y: pin.y }, { memory: true });
  }

  function pinView(code, pin, p) {
    const e = all(code).get(pin.entryId);
    return {
      id: pin.id,
      entryId: pin.entryId,
      mapId: pin.mapId,
      x: pin.x,
      y: pin.y,
      title: e.title,
      vis: e.vis,
      gmOwned: e.gmOwned,
      mine: pin.ownerId === p.id,
      canMove: pin.ownerId === p.id || isGM(p),
    };
  }

  function pinsFor(code, p) {
    const mapId = viewOf(code, p);
    return pinState(code).pins.filter((pin) => pinVisible(code, pin, p, mapId)).map((pin) => pinView(code, pin, p));
  }

  const seen = new Map(); // room code -> Map(playerId -> Map(pinId -> key))
  const seenFor = (code, playerId) => {
    let room = seen.get(code);
    if (!room) seen.set(code, (room = new Map()));
    let s = room.get(playerId);
    if (!s) room.set(playerId, (s = new Map()));
    return s;
  };
  const pinKey = (v) => `${v.x},${v.y}|${v.title}|${v.vis}|${v.canMove}`;

  /** Re-check pin visibility for every online player and send the differences. */
  function refreshPins(code) {
    for (const p of onlinePlayers(code)) {
      const s = seenFor(code, p.id);
      const visible = pinsFor(code, p);
      const ids = new Set(visible.map((v) => v.id));
      const changed = visible.filter((v) => s.get(v.id) !== pinKey(v));
      const gone = [...s.keys()].filter((id) => !ids.has(id));
      s.clear();
      for (const v of visible) s.set(v.id, pinKey(v));
      if (changed.length) rooms.emitToPlayer(code, p.id, 'journal:pin:upsert', { pins: changed });
      if (gone.length) rooms.emitToPlayer(code, p.id, 'journal:pin:removed', { ids: gone });
    }
  }

  const pending = new Map();
  function scheduleRefresh(code) {
    if (pending.has(code)) return;
    const t = setTimeout(() => {
      pending.delete(code);
      if (rooms.getRoom(code)) refreshPins(code);
    }, FOG_REFRESH_MS);
    t.unref?.();
    pending.set(code, t);
  }

  function findPin(code, id, p) {
    const pin = pinState(code).pins.find((x) => x.id === validate.cleanId(id, 'pin id'));
    if (!pin || !pinVisible(code, pin, p)) throw new UserError('Pin not found', 404);
    if (pin.ownerId !== p.id && !isGM(p)) throw new UserError('Only the owner or the GM can change this pin', 403);
    return pin;
  }

  const coord = (v, field) => Math.round(validate.clampNumber(v, -COORD, COORD, { field }) * 10) / 10;

  // ------------------------------------------------------------- sockets
  rooms.onSync(({ socket, room, player }) => {
    const entries = [...all(room.code).values()].filter((e) => canView(e, player)).map((e) => summary(room.code, e, player));
    socket.emit('journal:state', { entries });
    const pins = pinsFor(room.code, player);
    const s = seenFor(room.code, player.id);
    s.clear();
    for (const v of pins) s.set(v.id, pinKey(v));
    socket.emit('journal:pins', { mapId: viewOf(room.code, player), pins });
  });

  rooms.onLeave(({ room, player }) => seen.get(room.code)?.delete(player.id));

  // A GM's own scene changes (preview, moving the table) do not re-sync them, so clients ask.
  rooms.on('journal:pins:get', { rate: 6 }, ({ room, player }) => {
    const pins = pinsFor(room.code, player);
    const s = seenFor(room.code, player.id);
    s.clear();
    for (const v of pins) s.set(v.id, pinKey(v));
    return { mapId: viewOf(room.code, player), pins };
  });

  rooms.on('journal:get', { rate: 20 },({ room, player, data }) => {
    const e = find(room.code, data.id, player);
    return { entry: full(room.code, e, player), backlinks: backlinks(room.code, e, player) };
  });

  rooms.on('journal:create', { rate: 3 }, ({ room, player, data }) => {
    const e = createEntry(room.code, player, data);
    return { entry: full(room.code, e, player) };
  });

  rooms.on('journal:recap', { gm: true, rate: 2 }, ({ room, player, data }) => {
    const date = typeof data.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(data.date) && !Number.isNaN(Date.parse(data.date))
      ? data.date
      : new Date().toISOString().slice(0, 10);
    let n = 0;
    for (const e of all(room.code).values()) if (e.recap) n = Math.max(n, e.recap.n ?? 0);
    n += 1;
    const body = [
      `# Session ${n} recap`,
      `*Played ${date}*`,
      '',
      '## What happened',
      '- ',
      '',
      '## People & places',
      '- ',
      '',
      '## Loot & rewards',
      '- ',
      '',
      '## Open threads',
      '- [ ] ',
    ].join('\n');
    const e = createEntry(
      room.code,
      player,
      { title: `Session ${n} — ${date}`, body, folder: 'Sessions', tags: ['recap'], vis: 'private' },
      { recap: { date, n } }
    );
    return { entry: full(room.code, e, player) };
  });

  rooms.on('journal:update', { rate: 8 }, ({ room, player, data }) => {
    const e = find(room.code, data.id, player);
    if (!canEdit(e, player)) throw new UserError('You cannot edit this entry', 403);
    const fields = validate.asObject(data.fields);
    const base = validate.asObject(data.base);
    const force = validate.bool(data.force);
    const applied = {};
    const conflicts = {};
    for (const f of FIELDS) {
      if (!(f in fields)) continue;
      const value = CLEAN[f](fields[f]);
      if (same(value, e[f])) continue;
      const b = base[f];
      if (!force && b !== undefined && b !== e.revs[f]) {
        conflicts[f] = { value: e[f], rev: e.revs[f], by: e.lastBy?.[f] ?? e.updatedBy };
        continue;
      }
      e[f] = value;
      e.revs[f] += 1;
      (e.lastBy ??= {})[f] = player.name;
      applied[f] = value;
    }
    if (Object.keys(applied).length) {
      touch(room.code, e, player);
      const client = typeof data.client === 'string' ? data.client.slice(0, 40) : null;
      const msg = { id: e.id, fields: applied, revs: { ...e.revs }, by: player.name, client, excerpt: excerpt(e.body), size: e.body.length, updatedAt: e.updatedAt };
      for (const p of roomPlayers(room.code)) if (canView(e, p)) rooms.emitToPlayer(room.code, p.id, 'journal:changed', msg);
      if ('title' in applied) refreshPins(room.code);
    }
    return { revs: { ...e.revs }, applied: Object.keys(applied), conflicts };
  });

  rooms.on('journal:share', { rate: 5 }, ({ room, player, data }) => {
    const e = find(room.code, data.id, player);
    if (!canShare(e, player)) throw new UserError('Only the owner can change who sees this entry', 403);
    const owner = rooms.getRoom(room.code).players.get(e.ownerId) ?? player;
    const next = cleanShare(room.code, data, e, owner);
    const before = holders(room.code, e);
    Object.assign(e, next);
    touch(room.code, e, null);
    reshare(room.code, e, before, 'shared');
    refreshPins(room.code);
    return { entry: full(room.code, e, player) };
  });

  rooms.on('journal:remove', { rate: 5 }, ({ room, player, data }) => {
    const e = find(room.code, data.id, player);
    if (!canDelete(e, player)) throw new UserError('Only the owner or the GM can delete this entry', 403);
    const before = holders(room.code, e);
    all(room.code).delete(e.id);
    linkCache.delete(e.id);
    stmt.remove.run(e.id, room.code);
    if (pinState(room.code).pins.some((p) => p.entryId === e.id)) {
      mutatePins(room.code, (s) => {
        s.pins = s.pins.filter((p) => p.entryId !== e.id);
      });
    }
    for (const id of before) rooms.emitToPlayer(room.code, id, 'journal:removed', { id: e.id });
    refreshPins(room.code);
  });

  rooms.on('journal:search', { rate: 5 }, ({ room, player, data }) => {
    const q = validate.cleanString(data.q, { max: 200, allowEmpty: true, field: 'Search' });
    const query = parseQuery(q);
    if (!query.words.length && !query.tags.length) return { results: [] };
    const results = [];
    for (const e of all(room.code).values()) {
      if (!canView(e, player) || !matches(e, query)) continue;
      results.push({ id: e.id, snippet: snippet(e.body, query.words) });
      if (results.length >= MAX_RESULTS) break;
    }
    return { results };
  });

  rooms.on('journal:pin:add', { rate: 4 }, ({ room, player, data }) => {
    const e = find(room.code, data.entryId, player);
    const mapId = viewOf(room.code, player);
    if (!mapId) throw new UserError('There is no map to pin to');
    if ('mapId' in data && data.mapId !== mapId) throw new UserError('The map has changed — try again');
    const x = coord(data.x, 'x');
    const y = coord(data.y, 'y');
    const pins = pinState(room.code).pins;
    if (pins.filter((p) => p.mapId === mapId).length >= MAX_PINS_PER_MAP) throw new UserError(`A map holds at most ${MAX_PINS_PER_MAP} pins`);
    if (!isGM(player) && pins.filter((p) => p.ownerId === player.id).length >= MAX_PLAYER_PINS) {
      throw new UserError(`You can place at most ${MAX_PLAYER_PINS} pins`);
    }
    const pin = { id: newId('jp_'), mapId, entryId: e.id, x, y, ownerId: player.id, createdAt: Date.now() };
    mutatePins(room.code, (s) => {
      s.pins.push(pin);
    });
    refreshPins(room.code);
    return { pin: pinView(room.code, pin, player) };
  });

  rooms.on('journal:pin:move', { rate: 15 }, ({ room, player, data }) => {
    const pin = findPin(room.code, data.id, player);
    const x = coord(data.x, 'x');
    const y = coord(data.y, 'y');
    mutatePins(room.code, () => {
      pin.x = x;
      pin.y = y;
    });
    refreshPins(room.code);
  });

  rooms.on('journal:pin:remove', { rate: 6 }, ({ room, player, data }) => {
    const pin = findPin(room.code, data.id, player);
    mutatePins(room.code, (s) => {
      s.pins = s.pins.filter((p) => p.id !== pin.id);
    });
    refreshPins(room.code);
  });

  // --------------------------------------------------------- domain events
  // Fog edits and vision changes (every step of a token drag): batched by scheduleRefresh.
  events.on('visibility:changed', ({ roomCode, mapId }) => {
    if (pinState(roomCode).pins.some((p) => !mapId || p.mapId === mapId)) scheduleRefresh(roomCode);
  });
  events.on('map:views', ({ roomCode }) => scheduleRefresh(roomCode)); // GMs' previews are not re-synced

  events.on('map:removed', ({ roomCode, mapId }) => {
    if (!pinState(roomCode).pins.some((p) => p.mapId === mapId)) return;
    mutatePins(roomCode, (s) => {
      s.pins = s.pins.filter((p) => p.mapId !== mapId);
    });
    scheduleRefresh(roomCode);
  });

  events.on('map:duplicated', ({ roomCode, fromId, toId }) => {
    const src = pinState(roomCode).pins.filter((p) => p.mapId === fromId);
    if (!src.length) return;
    mutatePins(roomCode, (s) => {
      for (const p of src) s.pins.push({ ...p, id: newId('jp_'), mapId: toId, createdAt: Date.now() });
    });
    scheduleRefresh(roomCode);
  });

  // ------------------------------------------------------------ services
  services.journal = {
    list: (code, player) => [...all(code).values()].filter((e) => canView(e, player)).map((e) => summary(code, e, player)),
    get: (code, id) => {
      const e = all(code).get(id);
      return e ? structuredClone(e) : null;
    },
    canView: (code, id, player) => canView(all(code).get(id), player),
    pins: (code, player) => pinsFor(code, player),
  };
}
