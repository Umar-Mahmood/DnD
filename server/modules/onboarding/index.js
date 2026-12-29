// Onboarding (F-041): the one-click demo table, and demo expiry.
//
// HTTP
//   POST /api/onboarding/demo  { playerName? }  -> 201 { room, me, key, demo: { expiresAt } }
//        Creates a throwaway room preloaded with an original scene: a
//        procedurally drawn map (mapgen.js), fog partly revealed, three party
//        tokens (one linked to a sample sheet), two SRD goblins, an initiative
//        order, two journal entries (one a GM secret) with a pin, and a welcome
//        chat message. Rate limited per IP; nothing needs an account.
//
// Socket (server -> client, on sync)
//   onboarding:info { demo: boolean, expiresAt: number | null }
//
// Lifecycle: demo rooms are deleted 24 h after creation (sweep every 15 min;
// a room with someone connected is kept until it is empty). Deletion removes
// the room's rows from every table that has a `room_code` column, its room
// state, and the upload files its data references, then emits the server
// event 'room:deleted' { roomCode } for modules that cache rooms in memory.
//
// services.onboarding: { isDemo(code), expiresAt(code), createDemo(name), sweep(now?), deleteRoom(code) }
//
// Seeding goes through the other modules' services, and through their own
// socket handlers where no service exists (sheets:create, journal:create,
// journal:pin:add, fog:op), so all demo data passes the same validation as
// user input.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import {
  DEMO_ROOM_NAME, DEMO_SCENE_NAME, DEMO_MAP, DEMO_GRID, DEMO_FOG_OPS, DEMO_PARTY, DEMO_MONSTER, DEMO_SHEET,
  DEMO_PIN, SECRET_ENTRY, WELCOME_CHAT, welcomeEntry,
} from './demo.js';

export const order = 200; // after every module whose services we use

export const DEMO_TTL_MS = 24 * 60 * 60 * 1000;
const SWEEP_EVERY_MS = 15 * 60 * 1000;
const MAX_ACTIVE_DEMOS = 300;
const DEMOS_PER_IP = 6; // per window
const IP_WINDOW_MS = 10 * 60 * 1000;
const UPLOAD_RE = /\/uploads\/[A-Za-z0-9_-]{8,64}\.(?:png|jpg|webp)/g;

export function register({ app, db, rooms, uploads, services, events, validate, UserError, log, config }) {
  db.exec(`CREATE TABLE IF NOT EXISTS onboarding_demos (
    code       TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  )`);
  const q = {
    insert: db.prepare('INSERT INTO onboarding_demos (code, created_at, expires_at) VALUES (?, ?, ?)'),
    get: db.prepare('SELECT expires_at FROM onboarding_demos WHERE code = ?'),
    count: db.prepare('SELECT COUNT(*) AS n FROM onboarding_demos'),
    expired: db.prepare('SELECT code FROM onboarding_demos WHERE expires_at <= ? ORDER BY expires_at LIMIT 50'),
    remove: db.prepare('DELETE FROM onboarding_demos WHERE code = ?'),
  };

  const expiresAt = (code) => q.get.get(code)?.expires_at ?? null;

  // ------------------------------------------------------------ map image
  // Rendered once in a worker thread and cached in the data directory.
  const cacheFile = path.join(config.dataDir, 'onboarding-demo-map.png');
  let mapPromise = null;
  function demoMap() {
    mapPromise ??= (async () => {
      try {
        return await fs.promises.readFile(cacheFile);
      } catch {
        /* not rendered yet */
      }
      const png = await new Promise((resolve, reject) => {
        const worker = new Worker(new URL('./worker.js', import.meta.url));
        worker.unref(); // never keeps the process alive
        worker.once('message', (buf) => resolve(Buffer.from(buf)));
        worker.once('error', reject);
        worker.once('exit', (codeNum) => codeNum !== 0 && reject(new Error(`map worker exited with ${codeNum}`)));
      });
      await fs.promises.writeFile(cacheFile, png).catch((err) => log.warn?.('[onboarding] could not cache demo map:', err.message));
      return png;
    })();
    mapPromise.catch(() => {
      mapPromise = null; // retry next time
    });
    return mapPromise;
  }

  // ------------------------------------------------------- seeding helpers
  /** Run another module's socket handler as `player` (same validation as a client). */
  async function invoke(event, room, player, data) {
    const h = rooms.handlers.get(event);
    if (!h) throw new Error(`handler ${event} is not registered`);
    return (await h.fn({ socket: null, io: rooms.io, room, player, data })) ?? {};
  }

  /** Each step is optional: a missing module (or a failing step) leaves the rest of the demo intact. */
  async function step(name, fn) {
    try {
      return await fn();
    } catch (err) {
      log.warn?.(`[onboarding] demo step "${name}" failed:`, err?.message ?? err);
      return null;
    }
  }

  async function seed(room, gm) {
    const code = room.code;
    const png = await demoMap();
    const { url } = await uploads.saveImage({ buffer: png });
    const map = { id: `m_${crypto.randomBytes(6).toString('base64url')}`, name: DEMO_SCENE_NAME, url, createdAt: Date.now(), grid: { ...DEMO_GRID } };
    if (services.maps?.update) {
      services.maps.update(code, (s) => {
        s.maps.push(map);
        s.activeId = map.id;
        s.views = {};
        s.grid = { ...DEMO_GRID };
      });
    } else {
      rooms.setState(code, 'maps', { maps: [map], activeId: map.id, views: {}, gmViews: {}, grid: { ...DEMO_GRID } });
    }

    await step('fog', async () => {
      await invoke('fog:dims', room, gm, { mapId: map.id, w: DEMO_MAP.width, h: DEMO_MAP.height });
      for (const op of DEMO_FOG_OPS) await invoke('fog:op', room, gm, { mapId: map.id, op });
    });

    const sheet = await step('sheet', async () => (await invoke('sheets:create', room, gm, { name: DEMO_SHEET.name, data: DEMO_SHEET, ownerId: null })).sheet);

    const tokenIds = [];
    for (const p of DEMO_PARTY) {
      const token = await step(`token ${p.key}`, () => services.tokens.add(code, gm, { name: p.name, color: p.color, size: 1, x: p.x, y: p.y, layer: 'tokens' }));
      if (!token) continue;
      tokenIds.push(token.id);
      if (p.key === 'brenna' && sheet) await step('sheet link', () => services.sheetlink?.link(code, token.id, sheet.id));
      else if (p.max) await step('hp', () => services.tokenstatus?.set(code, token.id, { hp: p.hp, max: p.max }));
    }

    const monsters = (await step('monsters', () => services.compendium?.spawn(code, gm, DEMO_MONSTER))) ?? [];
    for (const m of monsters) tokenIds.push(m.id);

    await step('initiative', async () => {
      if (!services.initiative?.addTokens) return;
      services.initiative.addTokens(code, tokenIds, { roll: true, player: gm });
      await invoke('initiative:next', room, gm, {}); // the first combatant is up
    });

    await step('journal', async () => {
      const { entry } = await invoke('journal:create', room, gm, welcomeEntry(sheet?.id ?? 'none'));
      await invoke('journal:create', room, gm, SECRET_ENTRY);
      await invoke('journal:pin:add', room, gm, { entryId: entry.id, x: DEMO_PIN.x, y: DEMO_PIN.y });
    });

    await step('chat', () => services.chat?.system(code, WELCOME_CHAT));
    rooms.flushRoom(room);
  }

  async function createDemo(playerName) {
    if (q.count.get().n >= MAX_ACTIVE_DEMOS) {
      await sweep();
      if (q.count.get().n >= MAX_ACTIVE_DEMOS) throw new UserError('Too many demo tables are running right now. Please try again later.', 503);
    }
    const gmName = validate.cleanString(playerName ?? '', { max: 32, allowEmpty: true, field: 'your name' }) || 'Game Master';
    const { room, player, key } = rooms.createRoom({ name: DEMO_ROOM_NAME, gmName });
    const now = Date.now();
    q.insert.run(room.code, now, now + DEMO_TTL_MS);
    try {
      await seed(room, player);
    } catch (err) {
      deleteRoom(room.code, { force: true });
      throw err;
    }
    return { room: rooms.publicRoom(room), me: player, key, demo: { expiresAt: now + DEMO_TTL_MS } };
  }

  // ------------------------------------------------------------- deletion
  let roomTables = null;
  /** Tables (other than core `rooms`) that hold per-room rows in a `room_code` column. */
  function tablesWithRoomCode() {
    if (roomTables) return roomTables;
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name);
    roomTables = names.filter((n) => /^[A-Za-z0-9_]+$/.test(n) && db.prepare(`PRAGMA table_info(${n})`).all().some((col) => col.name === 'room_code'));
    return roomTables;
  }

  /** Delete a room and everything it owns. Returns false if someone is connected (unless force). */
  function deleteRoom(code, { force = false } = {}) {
    const room = rooms.getRoom(code);
    if (room && room.members.size && !force) return false;
    roomTables = null; // modules may create tables lazily
    const urls = new Set();
    const scan = (value) => {
      if (typeof value === 'string') for (const m of value.matchAll(UPLOAD_RE)) urls.add(m[0]);
    };
    if (room) for (const value of room.state.values()) scan(JSON.stringify(value));
    db.exec('BEGIN');
    try {
      for (const table of tablesWithRoomCode()) {
        for (const row of db.prepare(`SELECT * FROM ${table} WHERE room_code = ?`).iterate(code)) for (const v of Object.values(row)) scan(v);
        db.prepare(`DELETE FROM ${table} WHERE room_code = ?`).run(code);
      }
      db.prepare('DELETE FROM rooms WHERE code = ?').run(code);
      q.remove.run(code);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    if (room) {
      for (const socketId of room.members.keys()) rooms.io.sockets.sockets.get(socketId)?.disconnect(true);
      clearTimeout(room.evictTimer);
      room.dirty.clear(); // nothing may be flushed back
      rooms.cache.delete(code);
    }
    for (const url of urls) uploads.remove(url).catch(() => {});
    events.emit('room:deleted', { roomCode: code });
    return true;
  }

  async function sweep(now = Date.now()) {
    let removed = 0;
    for (const { code } of q.expired.all(now)) {
      try {
        if (deleteRoom(code)) removed++;
      } catch (err) {
        log.error?.(`[onboarding] could not delete demo ${code}:`, err);
      }
    }
    if (removed) log.info?.(`[onboarding] removed ${removed} expired demo table(s)`);
    return removed;
  }

  const timer = setInterval(() => sweep().catch(() => {}), SWEEP_EVERY_MS);
  timer.unref();
  setTimeout(() => sweep().catch(() => {}), 5000).unref();
  // Pre-render the map in the background so the first "Try a demo" is quick.
  setTimeout(() => demoMap().catch(() => {}), 20000).unref();

  // ----------------------------------------------------------------- http
  const hits = new Map(); // ip -> [timestamps]
  function rateLimit(ip) {
    const now = Date.now();
    const list = (hits.get(ip) ?? []).filter((t) => now - t < IP_WINDOW_MS);
    if (list.length >= DEMOS_PER_IP) {
      const retry = Math.ceil((IP_WINDOW_MS - (now - list[0])) / 1000);
      throw Object.assign(new UserError('You have started several demo tables already. Please wait a few minutes.', 429), { retryAfter: retry });
    }
    list.push(now);
    hits.set(ip, list);
    if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => now - t < IP_WINDOW_MS)) hits.delete(k);
  }

  app.post('/api/onboarding/demo', async (req, res) => {
    try {
      rateLimit(req.ip ?? 'unknown');
    } catch (err) {
      if (err.retryAfter) res.set('Retry-After', String(err.retryAfter));
      throw err;
    }
    const body = validate.asObject(req.body ?? {});
    res.status(201).json({ ok: true, ...(await createDemo(body.playerName)) });
  });

  // --------------------------------------------------------------- socket
  rooms.onSync(({ socket, room }) => {
    const at = expiresAt(room.code);
    socket.emit('onboarding:info', { demo: at !== null, expiresAt: at });
  });

  services.onboarding = {
    isDemo: (code) => expiresAt(code) !== null,
    expiresAt,
    createDemo,
    sweep,
    deleteRoom,
    demoMap,
  };
}
