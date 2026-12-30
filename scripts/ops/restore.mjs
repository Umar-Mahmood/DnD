#!/usr/bin/env node
// F-065: restore a server backup made by scripts/ops/backup.mjs, or rehearse it.
//
//   npm run restore:drill                       rehearse with the newest backup:
//        verify checksums -> extract into a temp dir -> SQLite integrity check ->
//        boot the server on the copy -> /readyz -> rooms match the manifest ->
//        import one room archive -> clean up. Touches nothing live.
//   node scripts/ops/restore.mjs --drill BACKUP   rehearse a specific backup
//   node scripts/ops/restore.mjs BACKUP --data-dir DIR [--force]
//        real restore into DIR. STOP THE SERVER FIRST. DIR must be empty or
//        missing; with --force its current files are moved into
//        DIR/.before-restore-<time>/ (never deleted; remove it once happy).
//   BACKUP is a backup folder (rollhaven-YYYYMMDD-HHMMSS), its data.tar.gz, or
//   `latest` (the newest in --out / BACKUP_DIR / ./backups).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BACKUP_FORMAT, integrityCheck, listBackups, resolveBackupDir, resolveDataDir, runStageWorker, sha256File, stamp, tmpDir, untar } from './lib.mjs';

/** Resolve BACKUP to { dir, manifest, tarball } and verify every checksum. */
export function openBackup(ref = 'latest', { backupDir } = {}) {
  let dir;
  if (!ref || ref === 'latest') {
    dir = listBackups(resolveBackupDir(backupDir))[0];
    if (!dir) throw new Error(`No backups found in ${resolveBackupDir(backupDir)}`);
  } else {
    const p = path.resolve(ref);
    dir = fs.statSync(p).isDirectory() ? p : path.dirname(p);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  if (manifest.format !== BACKUP_FORMAT) throw new Error(`${dir} is not a Rollhaven server backup`);
  const tarball = path.join(dir, manifest.data.file);
  const problems = [];
  if (sha256File(tarball) !== manifest.data.sha256) problems.push(manifest.data.file);
  for (const r of manifest.rooms) {
    const f = path.join(dir, r.file);
    if (!fs.existsSync(f) || sha256File(f) !== r.sha256) problems.push(r.file);
  }
  if (problems.length) throw new Error(`Checksum mismatch (damaged backup): ${problems.join(', ')}`);
  return { dir, manifest, tarball };
}

/** Extract + integrity-check into target. Returns the integrity result. */
function extractInto(tarball, target, manifest) {
  untar(tarball, target);
  const check = integrityCheck(path.join(target, 'dnd.db'));
  if (!check.ok) throw new Error(`Restored database failed its integrity check: ${check.detail}`);
  if (manifest.data.rooms != null && check.rooms !== manifest.data.rooms) throw new Error(`Restored database has ${check.rooms} rooms, the manifest says ${manifest.data.rooms}`);
  return check;
}

export async function drill(ref = 'latest', { backupDir, log = console } = {}) {
  const t0 = Date.now();
  const { dir, manifest, tarball } = openBackup(ref, { backupDir });
  const steps = [`checksums ok (${path.basename(dir)}, ${manifest.rooms.length} room archive(s))`];
  const scratch = tmpDir('rollhaven-drill-');
  try {
    const target = path.join(scratch, 'data');
    const check = extractInto(tarball, target, manifest);
    steps.push(`extracted, integrity_check ok, ${check.rooms} room(s)`);
    const biggest = [...manifest.rooms].sort((a, b) => b.bytes - a.bytes)[0];
    const res = await runStageWorker({ task: 'drill', dataDir: target, roomZip: biggest ? path.join(dir, biggest.file) : null });
    if (res.ready !== 200) throw new Error(`/readyz answered ${res.ready}`);
    if (res.roomCount !== check.rooms) throw new Error(`server sees ${res.roomCount} rooms, expected ${check.rooms}`);
    steps.push(`server booted on the copy: /readyz 200, status ${res.status}${res.failed.length ? ` (failed modules: ${res.failed.join(', ')})` : ''}`);
    if (res.imported) steps.push(`room archive ${biggest.file} imported (${res.imported.warnings} warning(s))`);
    const seconds = Math.round((Date.now() - t0) / 100) / 10;
    steps.push(`drill passed in ${seconds}s`);
    for (const s of steps) log.info?.(`[restore-drill] ${s}`);
    return { ok: true, backup: dir, steps, seconds };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

export function restore(ref, { dataDir, backupDir, force = false, log = console } = {}) {
  const target = resolveDataDir(dataDir);
  const { dir, manifest, tarball } = openBackup(ref, { backupDir });
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  // Work on the CONTENTS of target, inside target: it may be a Docker volume
  // mount point, which cannot be renamed, and renames stay on one filesystem.
  const current = fs.readdirSync(target).filter((n) => !n.startsWith('.restoring-'));
  const live = current.filter((n) => !n.startsWith('.before-restore-'));
  if (live.length && !force) throw new Error(`${target} is not empty. Stop the server, then re-run with --force (the current files are kept in ${target}/.before-restore-<time>/).`);
  const tmp = path.join(target, `.restoring-${process.pid}`);
  fs.rmSync(tmp, { recursive: true, force: true });
  let aside = null;
  try {
    const check = extractInto(tarball, tmp, manifest);
    if (live.length) {
      aside = path.join(target, `.before-restore-${stamp()}`);
      fs.mkdirSync(aside, { mode: 0o700 });
      for (const n of live) fs.renameSync(path.join(target, n), path.join(aside, n));
      log.info?.(`[restore] moved the current data to ${aside}`);
    }
    for (const n of fs.readdirSync(tmp)) fs.renameSync(path.join(tmp, n), path.join(target, n));
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.chmodSync(target, 0o700);
    log.info?.(`[restore] restored ${path.basename(dir)} (${check.rooms} rooms, made ${manifest.createdAt}) into ${target}`);
    return { ok: true, target, movedTo: aside, rooms: check.rooms };
  } catch (err) {
    // Put the previous data back if we got as far as moving it.
    if (aside) {
      for (const n of fs.readdirSync(target)) if (n !== path.basename(aside) && !n.startsWith('.restoring-')) fs.rmSync(path.join(target, n), { recursive: true, force: true });
      for (const n of fs.readdirSync(aside)) fs.renameSync(path.join(aside, n), path.join(target, n));
      fs.rmSync(aside, { recursive: true, force: true });
    }
    fs.rmSync(tmp, { recursive: true, force: true });
    throw err;
  }
}

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const backupDir = arg('--out');
  const positional = process.argv.slice(2).filter((a, i, all) => !a.startsWith('--') && !['--out', '--data-dir', '--drill'].includes(all[i - 1]));
  try {
    if (process.argv.includes('--drill')) {
      const ref = arg('--drill') && !arg('--drill').startsWith('--') ? arg('--drill') : positional[0];
      await drill(ref || 'latest', { backupDir });
    } else {
      if (!positional[0]) throw new Error('Usage: restore.mjs BACKUP|latest --data-dir DIR [--force]   or   restore.mjs --drill [BACKUP]');
      restore(positional[0], { dataDir: arg('--data-dir'), backupDir, force: process.argv.includes('--force') });
      console.log('[restore] done. Start the server and check /api/health.');
    }
    process.exit(0);
  } catch (err) {
    console.error(`[restore] FAILED: ${err.message}`);
    process.exit(1);
  }
}
