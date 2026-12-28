// Chat: persisted room chat with slash commands (/roll, /me, /help).
//
// Exposes services.chat for other modules:
//   services.chat.post(roomCode, { kind, author, text, roll }) -> message
//   services.chat.system(roomCode, text)                       -> message
//   services.chat.history(roomCode, limit)                     -> message[]

const HISTORY_LIMIT = 100;
const MAX_TEXT = 1000;
const KINDS = new Set(['text', 'roll', 'emote', 'system']);

const HELP = [
  'Commands:',
  '/roll <dice> [# label]  e.g. /roll 2d20kh1+5 # Stealth (alias /r)',
  '/me <action>            describe what your character does',
  'Dice: NdS, kh/kl/k (keep), dh/dl (drop), ! (explode), d% (d100).',
].join('\n');

export function register({ db, rooms, services, validate, UserError }) {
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

  const toMessage = (row) => {
    const data = row.data ? JSON.parse(row.data) : {};
    return {
      id: Number(row.id),
      ts: Number(row.ts),
      kind: row.kind,
      author: row.author_id ? { id: row.author_id, name: row.author_name, role: row.author_role } : null,
      text: row.text,
      ...(data.roll ? { roll: data.roll } : {}),
    };
  };

  function post(roomCode, { kind = 'text', author = null, text = '', roll = null }) {
    if (!KINDS.has(kind)) throw new Error(`Unknown chat message kind "${kind}"`);
    const ts = Date.now();
    const data = roll ? JSON.stringify({ roll }) : null;
    const { lastInsertRowid } = insert.run(roomCode, ts, kind, author?.id ?? null, author?.name ?? null, author?.role ?? null, text, data);
    const message = {
      id: Number(lastInsertRowid),
      ts,
      kind,
      author: author ? { id: author.id, name: author.name, role: author.role } : null,
      text,
      ...(roll ? { roll } : {}),
    };
    rooms.emit(roomCode, 'chat:message', message);
    return message;
  }

  const helpText = () => [HELP, ...[...(services.chatCommands?.values() ?? [])].map((c) => c.usage).filter(Boolean)].join('\n');

  services.chat = {
    post,
    system: (roomCode, text) => post(roomCode, { kind: 'system', text }),
    history: (roomCode, limit = HISTORY_LIMIT) => recent.all(roomCode, limit).reverse().map(toMessage),
  };

  rooms.on('chat:send', { rate: 4 }, ({ socket, room, player, data }) => {
    const text = validate.cleanString(data.text, { max: MAX_TEXT, multiline: true, field: 'message' });

    if (!text.startsWith('/')) return { message: post(room.code, { kind: 'text', author: player, text }) };

    const [, cmd, rest = ''] = /^\/(\S+)\s*([\s\S]*)$/.exec(text);
    switch (cmd.toLowerCase()) {
      case 'r':
      case 'roll': {
        if (!services.dice) throw new UserError('Dice are not available');
        const hash = rest.indexOf('#');
        const expression = (hash >= 0 ? rest.slice(0, hash) : rest).trim() || '1d20';
        const label = hash >= 0 ? validate.cleanString(rest.slice(hash + 1), { max: 80, allowEmpty: true }) : '';
        const roll = services.dice.roll(expression);
        return { message: post(room.code, { kind: 'roll', author: player, text: label, roll }) };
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

  rooms.on('chat:clear', { gm: true, rate: 1 }, ({ room }) => {
    clear.run(room.code);
    rooms.emit(room.code, 'chat:cleared', {});
  });

  rooms.onSync(({ socket, room }) => {
    socket.emit('chat:history', services.chat.history(room.code));
  });
}
