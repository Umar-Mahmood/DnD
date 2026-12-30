// F-065: shared helpers for the backup job and the restore script.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const BACKUP_FORMAT = 'rollhaven-server-backup';
export const BACKUP_VERSION = 1;
export const BACKUP_DIR_RE = /^rollhaven-(\d{8}-\d{6})$/;
const DB_FILES = new Set(['dnd.db', 'dnd.db-wal', 'dnd.db-shm', 'dnd.db-journal']);

/** Data dir: --data-dir, else DATA_DIR (same rule as server/index.js), else ./data. */
export const resolveDataDir = (flag) => path.resolve(flag || process.env.DATA_DIR || path.join(ROOT, 'data'));
/** Where nightly backups go: --out, else BACKUP_DIR, else ./backups (outside the data dir). */
export const resolveBackupDir = (flag) => path.resolve(flag || process.env.BACKUP_DIR || path.join(ROOT, 'backups'));

export function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

export function sha256File(file) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(1 << 20);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

/**
 * Consistent online copy of a live SQLite database (WAL included), safe while
 * the server writes: VACUUM INTO runs inside one read transaction.
 */
export function copyDatabase(src, dest) {
  const db = new DatabaseSync(src);
  try {
    db.exec('PRAGMA busy_timeout = 15000');
    db.prepare('VACUUM INTO ?').run(dest);
  } finally {
    db.close();
  }
  fs.chmodSync(dest, 0o600);
}

export function integrityCheck(file) {
  const db = new DatabaseSync(file);
  try {
    const rows = db.prepare('PRAGMA integrity_check').all();
    const ok = rows.length === 1 && Object.values(rows[0])[0] === 'ok';
    const rooms = ok ? db.prepare('SELECT COUNT(*) AS n FROM rooms').get().n : null;
    return { ok, rooms, detail: ok ? 'ok' : rows.map((r) => Object.values(r)[0]).slice(0, 5).join('; ') };
  } finally {
    db.close();
  }
}

/**
 * Stage a copy of the data dir: the DB first (VACUUM INTO), then every other
 * file. In that order a file uploaded during the copy is at worst an unused
 * extra; the server's housekeeping sweeps it later. `backups/` (in-app room
 * snapshots, kept per room), restore leftovers and `skip` paths are left out.
 */
export function stageDataDir(dataDir, stageDir, { skip = [] } = {}) {
  if (!fs.existsSync(path.join(dataDir, 'dnd.db'))) throw new Error(`No dnd.db in ${dataDir}`);
  fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });
  copyDatabase(path.join(dataDir, 'dnd.db'), path.join(stageDir, 'dnd.db'));
  const skipAbs = new Set(skip.map((s) => path.resolve(s)));
  for (const entry of fs.readdirSync(dataDir)) {
    if (DB_FILES.has(entry) || entry === 'backups' || entry.startsWith('.before-restore-') || entry.startsWith('.restoring-')) continue;
    const src = path.join(dataDir, entry);
    if (skipAbs.has(path.resolve(src))) continue;
    fs.cpSync(src, path.join(stageDir, entry), {
      recursive: true,
      preserveTimestamps: true,
      // a file deleted mid-copy is fine; sockets, fifos and links are not data
      filter: (s) => {
        try {
          const st = fs.lstatSync(s);
          return st.isFile() || st.isDirectory();
        } catch {
          return false;
        }
      },
    });
  }
}

export function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
  if (r.error) throw new Error(`${cmd}: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed (${r.status}): ${(r.stderr || r.stdout || '').trim().slice(0, 500)}`);
  return r.stdout;
}

/** tar.gz the CONTENTS of dir (so it extracts straight into a data dir). */
export function tarDir(dir, outFile) {
  run('tar', ['-czf', outFile, '-C', dir, '.']);
  fs.chmodSync(outFile, 0o600);
}

/** Extract a data tarball into dir, refusing absolute paths and `..` entries. */
export function untar(file, dir) {
  const list = run('tar', ['-tzf', file]).split('\n').filter(Boolean);
  for (const name of list) {
    if (name.startsWith('/') || name.split('/').includes('..')) throw new Error(`Unsafe path in archive: ${name}`);
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  run('tar', ['-xzf', file, '-C', dir, '--no-same-owner']);
}

export const tmpDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

/**
 * Run stage-worker.mjs on a staged copy in a child process. The environment is
 * the caller's minus anything that could reach the outside world or the live
 * instance: webhook secrets and test origins are removed (the copy cannot
 * decrypt a Discord URL, so a copied schedule never posts), automatic
 * snapshots are off, and the copy's own webhook key file is deleted.
 */
export function runStageWorker(task) {
  fs.rmSync(path.join(task.dataDir, 'webhooks', 'secret.key'), { force: true });
  const env = { ...process.env, BACKUP_SNAPSHOT_HOURS: '0', HOUSEKEEPING_EVERY_HOURS: '0', LOG_LEVEL: 'error', NODE_ENV: 'production' };
  delete env.WEBHOOKS_SECRET;
  delete env.WEBHOOKS_TEST_ORIGIN;
  delete env.PORT;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'scripts', 'ops', 'stage-worker.mjs'), JSON.stringify(task)], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', reject);
    child.on('close', (code) => {
      const last = out.trim().split('\n').pop();
      let res = null;
      try {
        res = JSON.parse(last);
      } catch {
        /* fall through */
      }
      if (res?.ok) return resolve(res);
      reject(new Error(res?.error ?? `stage worker exited with ${code}: ${err.trim().slice(-500)}`));
    });
  });
}

/** Complete backups in dir, newest first. */
export function listBackups(dir) {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => BACKUP_DIR_RE.test(n) && fs.existsSync(path.join(dir, n, 'manifest.json')))
    .sort()
    .reverse()
    .map((n) => path.join(dir, n));
}
