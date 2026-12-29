// Chat: persisted room chat with slash commands (/roll, /me, /help, /w,
// /gmroll, /broll, /sroll).
//
// Messages can be private (see visibility.js). Private content is filtered
// here on the server, per recipient: it is never emitted to a socket that may
// not see it, and history is filtered for each player on sync.
//
// Exposes services.chat for other modules:
//   services.chat.post(roomCode, { kind, author, text, roll, visibility, to }) -> message
//   services.chat.system(roomCode, text)                                      -> message
//   services.chat.history(roomCode, limit, viewer?)  -> message[] (only what `viewer` may see;
//                                                       without a viewer: public messages only)
//   services.chat.ROLL_VISIBILITIES                  -> Set of visibilities a client may pick for a roll
//   services.chat.prune(roomCode, keep?)             -> rows deleted (history is also pruned
//                                                       automatically to CHAT_HISTORY_KEEP, default 2000)
//
// Cards (F-031): kind 'card' messages carry `card: { type, ... }` (any JSON).
// What each viewer receives is decided by the module that owns the type:
//   services.chat.registerCard(type, (message, viewer) => message view | null)
// (viewer may be null: the public view). Without a registered view a card is
// sent to nobody (fail closed). services.chat.getCard(roomCode, id) returns the
// stored message (full card), services.chat.updateCard(roomCode, id, card)
// stores a new card and sends 'chat:card' (each viewer's own view) to the room.

import { viewFor, canReveal, parseWhisper, VISIBILITIES, ROLL_VISIBILITIES } from './visibility.js';

const HISTORY_LIMIT = 100;
// Rows scanned to fill a player's history: private messages they may not see
// are skipped, so look further back than HISTORY_LIMIT.
const HISTORY_SCAN = 500;
const MAX_TEXT = 1000;
// History pruning (QA O10): keep the newest CHAT_HISTORY_KEEP messages per room
// (env, default 2000, at least HISTORY_SCAN so player history is unaffected).
// Checked every PRUNE_EVERY posts per room (and on a room's first post).
const DEFAULT_KEEP = 2000;
const PRUNE_EVERY = 25;
export function historyKeep(env = process.env) {
  const n = Number.parseInt(env.CHAT_HISTORY_KEEP ?? '', 10);
  return Number.isFinite(n) && n > 0 ? Math.max(HISTORY_SCAN, n) : DEFAULT_KEEP;
}
const KINDS = new Set(['text', 'roll', 'emote', 'system', 'card']);

const HELP = [
  'Commands:',
  '/roll <dice> [# label]  e.g. /roll 2d20kh1+5 # Stealth (alias /r)',
  '/me <action>            describe what your character does',
  '/w <name> <message>     whisper (/w gm …, /w Ann, Bo …)',
  '/gmroll <dice>          only you and the GM see it (alias /gr)',
  '/broll <dice>           blind: only the GM sees the result (alias /br)',
  '/sroll <dice>           only you see it (alias /sr)',
  'Dice: NdS, kh/kl/k (keep), dh/dl (drop), ! (explode), d% (d100).',
].join('\n');

export function register({ db, rooms, services, events, validate, UserError }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_messages (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      room_code   TEXT NOT NULL REFERENCES rooms(code) ON DELETE CASCADE,
      ts          INTEGER NOT NULL,
      kind        TEXT NOT NULL,
      author_id   TEXT,
      author_name TEXT,
      author_role TEXT,
      text        TEXT NOT NULL DEFAULT '',
      data        TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_chat_room ON chat_messages(room_code, id);
  `);

  const insert = db.prepare(
    'INSERT INTO chat_messages (room_code, ts, kind, author_id, author_name, author_role, text, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  );
  const recent = db.prepare('SELECT * FROM chat_messages WHERE room_code = ? ORDER BY id DESC LIMIT ?');
  const clear = db.prepare('DELETE FROM chat_messages WHERE room_code = ?');
  const KEEP = historyKeep();
  const pruneOld = db.prepare(
    `DELETE FROM chat_messages WHERE room_code = ? AND id <= (
       SELECT id FROM chat_messages WHERE room_code = ? ORDER BY id DESC LIMIT 1 OFFSET ?
     )`
  );
  const postsSincePrune = new Map(); // roomCode -> count
  events.on('room:deleted', ({ roomCode }) => postsSincePrune.delete(roomCode));
  /** Drop all but the newest `keep` messages of a room. Returns the number deleted. */
  const prune = (roomCode, keep = KEEP) => Number(pruneOld.run(roomCode, roomCode, keep).changes);

  const byId = db.prepare('SELECT * FROM chat_messages WHERE room_code = ? AND id = ?');
  const setData = db.prepare('UPDATE chat_messages SET data = ? WHERE room_code = ? AND id = ?');

  // Visibility, recipients and reveal info live in the `data` JSON column next
  // to the roll, so no schema change is needed. Old rows have no `vis`: public.
  const encode = ({ roll, visibility, to, revealed, card }) => {
    const data = {
      ...(roll ? { roll } : {}),
      ...(card ? { card } : {}),
      ...(visibility && visibility !== 'public' ? { vis: visibility } : {}),
      ...(to?.length ? { to } : {}),
      ...(revealed ? { revealed } : {}),
    };
    return Object.keys(data).length ? JSON.stringify(data) : null;
  };

  const toMessage = (row) => {
    const data = row.data ? JSON.parse(row.data) : {};
    return {
      id: Number(row.id),
      ts: Number(row.ts),
      kind: row.kind,
      author: row.author_id ? { id: row.author_id, name: row.author_name, role: row.author_role } : null,
      text: row.text,
      ...(data.roll ? { roll: data.roll } : {}),
      ...(data.card ? { card: data.card } : {}),
      ...(data.vis ? { visibility: data.vis } : {}),
      ...(data.to ? { to: data.to } : {}),
      ...(data.revealed ? { revealed: data.revealed } : {}),
    };
  };

  /**
   * Send a message to everyone allowed to see it, each getting their own view
   * (full, redacted or nothing). Public messages are a single broadcast.
   */
  const cardViews = new Map(); // card type -> (message, viewer) => view | null

  /** viewFor() plus the owning module's per-viewer view for cards. */
  function viewOf(message, viewer) {
    const base = viewFor(message, viewer);
    if (!base || message.kind !== 'card') return base;
    const fn = cardViews.get(message.card?.type);
    if (!fn) return null;
    try {
      return fn(base, viewer ?? null) ?? null;
    } catch {
      return null; // a broken view must not leak the full card
    }
  }

  function deliver(roomCode, event, message) {
    if ((message.visibility ?? 'public') === 'public' && message.kind !== 'card') return rooms.emit(roomCode, event, message);
    const room = rooms.getRoom(roomCode);
    if (!room) return;
    for (const player of room.players.values()) {
      const view = viewOf(message, player);
      if (view) rooms.emitToPlayer(roomCode, player.id, event, view);
    }
  }

  function post(roomCode, { kind = 'text', author = null, text = '', roll = null, visibility = 'public', to = null, card = null }) {
    if (!KINDS.has(kind)) throw new Error(`Unknown chat message kind "${kind}"`);
    if (!VISIBILITIES.includes(visibility)) throw new Error(`Unknown chat visibility "${visibility}"`);
    if (visibility !== 'public' && !author) throw new Error('A private chat message needs an author');
    if (visibility === 'whisper' && !to?.length) throw new Error('A whisper needs recipients');
    if ((kind === 'card') !== !!card?.type) throw new Error('A card message needs a card { type } (and only cards have one)');
    const recipients = visibility === 'whisper' ? to.map((p) => ({ id: p.id, name: p.name, role: p.role })) : null;
    const ts = Date.now();
    const data = encode({ roll, visibility, to: recipients, card });
    const { lastInsertRowid } = insert.run(roomCode, ts, kind, author?.id ?? null, author?.name ?? null, author?.role ?? null, text, data);
    const message = {
      id: Number(lastInsertRowid),
      ts,
      kind,
      author: author ? { id: author.id, name: author.name, role: author.role } : null,
      text,
      ...(roll ? { roll } : {}),
      ...(card ? { card } : {}),
      ...(visibility !== 'public' ? { visibility } : {}),
      ...(recipients ? { to: recipients } : {}),
    };
    deliver(roomCode, 'chat:message', message);
    events.emit('chat:posted', { roomCode, message }); // domain event (F-050 combat log); full message, never send it raw
    const n = postsSincePrune.get(roomCode) ?? 0;
    postsSincePrune.set(roomCode, (n + 1) % PRUNE_EVERY);
    if (n === 0) prune(roomCode);
    return message;
  }

  function history(roomCode, limit = HISTORY_LIMIT, viewer = null) {
    const rows = recent.all(roomCode, Math.max(limit, HISTORY_SCAN));
    const out = [];
    for (const row of rows) {
      const view = viewOf(toMessage(row), viewer);
      if (view) out.push(view);
      if (out.length >= limit) break;
    }
    return out.reverse();
  }

  /** Roll `rest` ("<dice> [# label]") and post it with the given visibility. */
  function rollCommand(room, player, rest, visibility) {
    if (!services.dice) throw new UserError('Dice are not available');
    const hash = rest.indexOf('#');
    const expression = (hash >= 0 ? rest.slice(0, hash) : rest).trim() || '1d20';
    const label = hash >= 0 ? validate.cleanString(rest.slice(hash + 1), { max: 80, allowEmpty: true }) : '';
    const roll = services.dice.roll(expression);
    // The ack goes back to the roller: only their own view (a blind roll stays hidden).
    return { message: viewFor(post(room.code, { kind: 'roll', author: player, text: label, roll, visibility }), player) };
  }

  /** A client-chosen roll visibility; anything unknown falls back to public. */
  const rollVisibility = (value) => (typeof value === 'string' && ROLL_VISIBILITIES.has(value) ? value : 'public');

  const helpText = () => [HELP, ...[...(services.chatCommands?.values() ?? [])].map((c) => c.usage).filter(Boolean)].join('\n');

  services.chat = {
    post,
    system: (roomCode, text) => post(roomCode, { kind: 'system', text }),
    history,
    ROLL_VISIBILITIES,
    /** Message as `viewer` may see it (or null), e.g. for acks. */
    viewFor: viewOf,
    registerCard: (type, fn) => cardViews.set(String(type), fn),
    getCard(roomCode, id) {
      const row = byId.get(roomCode, id);
      const msg = row ? toMessage(row) : null;
      return msg?.kind === 'card' ? msg : null;
    },
    /** Replace a card's data and send everyone their new view of it ('chat:card'). */
    updateCard(roomCode, id, card) {
      const row = byId.get(roomCode, id);
      const msg = row ? toMessage(row) : null;
      if (msg?.kind !== 'card' || card?.type !== msg.card?.type) return null;
      setData.run(encode({ visibility: msg.visibility, to: msg.to, revealed: msg.revealed, card }), roomCode, id);
      const next = { ...msg, card };
      deliver(roomCode, 'chat:card', next);
      events.emit('chat:cardUpdated', { roomCode, message: next }); // domain event (F-050 combat log)
      return next;
    },
    /** Trim a room's history to the newest `keep` messages (default: CHAT_HISTORY_KEEP). */
    prune: (roomCode, keep) => prune(roomCode, keep === undefined ? KEEP : Math.max(1, Math.floor(keep))),
    historyKeep: KEEP,
  };

  rooms.on('chat:send', { rate: 4 }, ({ socket, room, player, data }) => {
    const text = validate.cleanString(data.text, { max: MAX_TEXT, multiline: true, field: 'message' });

    if (!text.startsWith('/')) return { message: post(room.code, { kind: 'text', author: player, text }) };

    const [, cmd, rest = ''] = /^\/(\S+)\s*([\s\S]*)$/.exec(text);
    switch (cmd.toLowerCase()) {
      case 'r':
      case 'roll':
        // Plain /roll follows the roll-visibility selector in the chat UI.
        return rollCommand(room, player, rest, rollVisibility(data.visibility));
      case 'gr':
      case 'gmr':
      case 'gmroll':
        return rollCommand(room, player, rest, 'gm');
      case 'br':
      case 'broll':
      case 'blindroll':
        return rollCommand(room, player, rest, 'blind');
      case 'sr':
      case 'sroll':
      case 'selfroll':
        return rollCommand(room, player, rest, 'self');
      case 'w':
      case 'whisper':
      case 'msg':
      case 'tell': {
        const { targets, text: body } = parseWhisper(rest, [...room.players.values()].filter((p) => p.role !== 'spectator'));
        if (!body) throw new UserError('Your whisper is empty — usage: /w <name> <message>');
        const to = targets.filter((p) => p.id !== player.id);
        if (!to.length) throw new UserError('Whisper to someone other than yourself');
        return { message: post(room.code, { kind: 'text', author: player, text: body, visibility: 'whisper', to }) };
      }
      case 'me':
      case 'emote':
        if (!rest.trim()) throw new UserError('Usage: /me <action>');
        return { message: post(room.code, { kind: 'emote', author: player, text: rest.trim() }) };
      case 'help':
      case '?':
        // Ephemeral: only the sender sees it, not persisted.
        socket.emit('chat:message', { id: -Date.now(), ts: Date.now(), kind: 'system', author: null, text: helpText(), ephemeral: true });
        return {};
      default: {
        // Commands contributed by other modules (services.chatCommands: name -> { usage, run }).
        const extra = services.chatCommands?.get(cmd.toLowerCase());
        if (extra) return extra.run({ socket, room, player, args: rest }) ?? {};
        throw new UserError(`Unknown command /${cmd.slice(0, 20)} — try /help`);
      }
    }
  });

  // GM publishes a hidden roll (GM-only, blind, or their own self roll) to
  // everyone. The message keeps its id; clients replace or insert it in place.
  rooms.on('chat:reveal', { gm: true, rate: 2 }, ({ room, player, data }) => {
    const id = validate.clampInt(data.id, 1, Number.MAX_SAFE_INTEGER, { field: 'message id' });
    const row = byId.get(room.code, id);
    if (!row) throw new UserError('That message no longer exists', 404);
    const msg = toMessage(row);
    if ((msg.visibility ?? 'public') === 'public') throw new UserError('That roll is already public');
    if (!canReveal(msg, player)) throw new UserError('Only hidden rolls can be revealed', 403);
    const revealed = { by: player.name, from: msg.visibility, ts: Date.now() };
    setData.run(encode({ roll: msg.roll, revealed }), room.code, id);
    const { visibility: _was, ...open } = msg;
    const message = { ...open, revealed };
    rooms.emit(room.code, 'chat:revealed', message);
    return { message };
  });

  rooms.on('chat:clear', { gm: true, rate: 1 }, ({ room }) => {
    clear.run(room.code);
    rooms.emit(room.code, 'chat:cleared', {});
  });

  rooms.onSync(({ socket, room, player }) => {
    socket.emit('chat:history', history(room.code, HISTORY_LIMIT, player));
  });
}
