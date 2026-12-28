import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Open (or create) the SQLite database and create the core tables.
 * Feature modules create their own tables in register() with
 * CREATE TABLE IF NOT EXISTS.
 */
export function openDatabase(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS rooms (
      code        TEXT PRIMARY KEY,
      name        TEXT NOT NULL,
      created_at  INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS room_players (
      id          TEXT PRIMARY KEY,
      room_code   TEXT NOT NULL REFERENCES rooms(code) ON DELETE CASCADE,
      key_hash    TEXT NOT NULL UNIQUE,
      name        TEXT NOT NULL,
      role        TEXT NOT NULL CHECK (role IN ('gm', 'player')),
      created_at  INTEGER NOT NULL,
      last_seen   INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_room_players_room ON room_players(room_code);

    -- Generic namespaced JSON state per room (see RoomManager.getState/setState).
    CREATE TABLE IF NOT EXISTS room_state (
      room_code   TEXT NOT NULL REFERENCES rooms(code) ON DELETE CASCADE,
      ns          TEXT NOT NULL,
      json        TEXT NOT NULL,
      updated_at  INTEGER NOT NULL,
      PRIMARY KEY (room_code, ns)
    );
  `);
  return db;
}

/** Run fn inside a transaction (DatabaseSync has no helper for this). */
export function transaction(db, fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
