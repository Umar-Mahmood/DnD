#!/usr/bin/env node
// F-065: server backup job. Safe to run while the server is up.
//
//   npm run backup                      one backup now
//   npm run backup -- --keep 14         keep the 14 newest (default BACKUP_KEEP, 7)
//   node scripts/ops/backup.mjs --daily 03:30   stay running, back up every day
//                                               at 03:30 UTC (the compose `backup` service)
//   options: --data-dir DIR (DATA_DIR, ./data)  --out DIR (BACKUP_DIR, ./backups)
//            --no-rooms (skip per-room campaign zips)
//
// Writes <out>/rollhaven-YYYYMMDD-HHMMSS/:
//   data.tar.gz     the whole data dir: a consistent copy of dnd.db (VACUUM INTO,
//                   online) + uploads, handouts, audio, libraries, secret keys.
//                   This is what scripts/ops/restore.mjs restores.
//   rooms/CODE.zip  every room as a campaign archive (the in-app Export format),
//                   for restoring one campaign through "Restore a campaign".
//   manifest.json   sizes and sha256 of everything above.
// The folder is written as .partial-* and renamed when complete; the oldest
// complete backups beyond --keep are deleted. Exit codes: 0 ok, 1 failed,
// 3 data backed up but some room archives failed (see manifest.warnings).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BACKUP_FORMAT, BACKUP_VERSION, ROOT, listBackups, resolveBackupDir, resolveDataDir,
  runStageWorker, sha256File, stageDataDir, stamp, tarDir, integrityCheck,
} from './lib.mjs';

const envKeep = () => {
  const n = Number.parseInt(process.env.BACKUP_KEEP ?? '', 10);
  return Number.isFinite(n) && n >= 1 ? n : 7;
};

/**
 * @returns {Promise<{ dir, manifest, deleted: string[] }>}
 */
export async function runBackup({ dataDir, outDir, keep = envKeep(), rooms = true, now = new Date(), log = console } = {}) {
  dataDir = resolveDataDir(dataDir);
  outDir = resolveBackupDir(outDir);
  if (path.resolve(outDir).startsWith(path.resolve(dataDir) + path.sep)) throw new Error('The backup folder must not be inside the data dir');
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const name = `rollhaven-${stamp(now)}`;
  const final = path.join(outDir, name);
  if (fs.existsSync(final)) throw new Error(`${final} already exists`);
  const partial = path.join(outDir, `.partial-${name}`);
  fs.rmSync(partial, { recursive: true, force: true });
  fs.mkdirSync(partial, { mode: 0o700 });

  // Stage next to the backups (same disk, usually roomier than /tmp).
  const stage = fs.mkdtempSync(path.join(outDir, '.stage-'));
  const started = Date.now();
  try {
    const dataStage = path.join(stage, 'data');
    stageDataDir(dataDir, dataStage, { skip: [outDir] });
    const check = integrityCheck(path.join(dataStage, 'dnd.db'));
    if (!check.ok) throw new Error(`The database copy failed its integrity check: ${check.detail}`);
    tarDir(dataStage, path.join(partial, 'data.tar.gz'));

    const manifest = {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      app: JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version,
      createdAt: now.toISOString(),
      dataDir,
      data: { file: 'data.tar.gz', bytes: fs.statSync(path.join(partial, 'data.tar.gz')).size, sha256: sha256File(path.join(partial, 'data.tar.gz')), rooms: check.rooms },
      rooms: [],
      warnings: [],
    };

    if (rooms && check.rooms > 0) {
      // The tarball is already written: the stage is now a scratch copy.
      const res = await runStageWorker({ task: 'export', dataDir: dataStage, outDir: path.join(partial, 'rooms') });
      manifest.warnings.push(...res.warnings);
      for (const r of res.rooms) {
        const file = path.join(partial, 'rooms', r.file);
        manifest.rooms.push({ code: r.code, name: r.name, file: `rooms/${r.file}`, bytes: r.bytes, sha256: sha256File(file) });
      }
    }
    manifest.seconds = Math.round((Date.now() - started) / 100) / 10;
    fs.writeFileSync(path.join(partial, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(partial, final);

    const deleted = [];
    for (const old of listBackups(outDir).slice(keep)) {
      fs.rmSync(old, { recursive: true, force: true });
      deleted.push(path.basename(old));
    }
    // Leftovers of crashed runs.
    for (const n of fs.readdirSync(outDir)) {
      if ((n.startsWith('.partial-') && n !== path.basename(partial)) || (n.startsWith('.stage-') && n !== path.basename(stage))) {
        const p = path.join(outDir, n);
        if (Date.now() - fs.statSync(p).mtimeMs > 24 * 3600e3) fs.rmSync(p, { recursive: true, force: true });
      }
    }
    log.info?.(
      `[backup] ${name}: ${(manifest.data.bytes / 1e6).toFixed(1)} MB data, ${manifest.rooms.length}/${check.rooms} room archive(s), ${manifest.seconds}s` +
        (deleted.length ? `, removed ${deleted.join(', ')}` : '')
    );
    for (const w of manifest.warnings) log.warn?.(`[backup] ${w}`);
    return { dir: final, manifest, deleted };
  } catch (err) {
    fs.rmSync(partial, { recursive: true, force: true });
    throw err;
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

/** ms until the next HH:MM UTC. */
export function msUntil(hhmm, from = new Date()) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm);
  if (!m) throw new Error('--daily expects HH:MM (UTC), e.g. 03:30');
  const next = new Date(from);
  next.setUTCHours(Number(m[1]), Number(m[2]), 0, 0);
  if (next <= from) next.setUTCDate(next.getUTCDate() + 1);
  return next - from;
}

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = {
    dataDir: arg('--data-dir'),
    outDir: arg('--out'),
    keep: arg('--keep') ? Math.max(1, Number.parseInt(arg('--keep'), 10) || 1) : envKeep(),
    rooms: !process.argv.includes('--no-rooms'),
  };
  const daily = arg('--daily') ?? (process.argv.includes('--daily') ? process.env.BACKUP_AT || '03:30' : undefined);
  const once = async () => {
    try {
      const { manifest } = await runBackup({ ...opts, now: new Date() });
      return manifest.warnings.length ? 3 : 0;
    } catch (err) {
      console.error(`[backup] FAILED: ${err.message}`);
      return 1;
    }
  };
  if (!daily) {
    process.exit(await once());
  } else {
    msUntil(daily); // validate now
    console.log(`[backup] daily at ${daily} UTC into ${resolveBackupDir(opts.outDir)} (keep ${opts.keep})`);
    let stop = false;
    let timer = null;
    for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => {
      stop = true;
      clearTimeout(timer);
      process.exit(0);
    });
    while (!stop) {
      await new Promise((r) => (timer = setTimeout(r, msUntil(daily))));
      if (!stop) await once();
    }
  }
}
