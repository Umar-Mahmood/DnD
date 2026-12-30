#!/usr/bin/env node
// F-065: boots the real server (every module, every backup contributor) on a
// throw-away COPY of the data dir, for the backup job and the restore drill.
// Never point it at the live data dir.
//
// Always run through runStageWorker() (lib.mjs), which starts it as a child
// process with a sanitized environment: no webhook secret (so a copied
// schedule cannot post reminders to Discord), no automatic snapshots.
//
//   node stage-worker.mjs '{"task":"export","dataDir":"...","outDir":"..."}'
//   node stage-worker.mjs '{"task":"drill","dataDir":"...","roomZip":"..."}'
// Prints one JSON line: { ok, ...result } (or { ok: false, error }).
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './lib.mjs';

const quiet = { log() {}, info() {}, debug() {}, warn() {}, error: (...a) => console.error(...a) };

async function main() {
  const args = JSON.parse(process.argv[2] ?? '{}');
  if (!args.dataDir || !fs.existsSync(path.join(args.dataDir, 'dnd.db'))) throw new Error('stage-worker: dataDir with a dnd.db is required');
  const { startServer } = await import(path.join(ROOT, 'server', 'core', 'server.js'));
  const srv = await startServer({ port: 0, host: '127.0.0.1', dataDir: args.dataDir, log: quiet });
  try {
    if (args.task === 'export') return await exportAll(srv, args);
    if (args.task === 'drill') return await drill(srv, args);
    throw new Error(`stage-worker: unknown task ${args.task}`);
  } finally {
    await srv.close();
  }
}

/** One campaign zip per room (the same archive the GM's Export button makes). */
async function exportAll(srv, { outDir }) {
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const rows = srv.db.prepare('SELECT code, name FROM rooms ORDER BY code').all();
  const rooms = [];
  const warnings = [];
  for (const { code, name } of rows) {
    try {
      const { buffer } = await srv.services.backup.exportRoom(code, { chat: true });
      const file = `${code}.zip`;
      fs.writeFileSync(path.join(outDir, file), buffer, { mode: 0o600 });
      rooms.push({ code, name, file, bytes: buffer.length });
    } catch (err) {
      warnings.push(`room ${code}: ${err.message}`);
    }
  }
  return { rooms, warnings, total: rows.length };
}

/** Restore drill: the copy boots, is ready, and a room archive imports cleanly. */
async function drill(srv, { roomZip }) {
  const ready = await fetch(`${srv.url}/readyz`).then((r) => r.status);
  const health = await fetch(`${srv.url}/api/health`).then((r) => r.json());
  const roomCount = srv.db.prepare('SELECT COUNT(*) AS n FROM rooms').get().n;
  let imported = null;
  if (roomZip) {
    const r = await srv.services.backup.importArchive(fs.readFileSync(roomZip), { gmName: 'Restore drill' });
    imported = { code: r.room.code, warnings: r.report.warnings.length };
    srv.rooms.deleteRoom(r.room.code, { force: true });
  }
  return { ready, status: health.status, failed: health.failed, roomCount, imported };
}

main().then(
  (r) => {
    process.stdout.write(`${JSON.stringify({ ok: true, ...r })}\n`);
    process.exit(0);
  },
  (err) => {
    process.stdout.write(`${JSON.stringify({ ok: false, error: err.message })}\n`);
    process.exit(1);
  }
);
