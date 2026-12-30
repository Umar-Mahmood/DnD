#!/usr/bin/env node
// F-065: production preflight, the automated part of the security checklist in
// docs/DEPLOY.md. Read-only. Run as the user the server runs as:
//
//   npm run preflight                          (bare Node: sudo -u rollhaven ...)
//   docker compose exec app node scripts/ops/preflight.mjs
//
// Exit 1 if any check FAILs; WARNs are advice.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTrustProxy } from '../../server/core/clientip.js';
import { listBackups, resolveBackupDir, resolveDataDir, ROOT } from './lib.mjs';

export function preflight({ dataDir, backupDir, envFile } = {}) {
  const out = [];
  const add = (level, msg) => out.push({ level, msg });
  dataDir = resolveDataDir(dataDir);

  const [maj, min] = process.versions.node.split('.').map(Number);
  add(maj > 22 || (maj === 22 && min >= 5) ? 'ok' : 'fail', `Node ${process.versions.node} (needs 22.5+, built for 25)`);
  if (process.getuid?.() === 0) add('fail', 'running as root: use a dedicated user (Docker image: node; systemd: rollhaven)');
  else add('ok', `running as uid ${process.getuid?.()}`);
  add(process.env.NODE_ENV === 'production' ? 'ok' : 'warn', `NODE_ENV=${process.env.NODE_ENV ?? '(unset)'} (production gives JSON logs)`);

  try {
    const t = parseTrustProxy(process.env.TRUST_PROXY);
    add(t === true ? 'warn' : 'ok', `TRUST_PROXY=${JSON.stringify(t)}${t === true ? ': trusts every hop, clients can spoof their IP unless the proxy strips X-Forwarded-For' : ''}`);
  } catch (err) {
    add('fail', err.message);
  }
  if (process.env.WEBHOOKS_TEST_ORIGIN) add('fail', 'WEBHOOKS_TEST_ORIGIN is set: tests only, unset it');
  if (process.env.ACCOUNTS_SCRYPT_N) add('warn', 'ACCOUNTS_SCRYPT_N is set: lowers password hashing cost, tests only');
  if (process.env.HOUSEKEEPING_DRY_RUN) add('warn', 'HOUSEKEEPING_DRY_RUN is set: orphaned files are never deleted');

  const mode = (p) => fs.statSync(p).mode & 0o777;
  if (!fs.existsSync(dataDir)) add('warn', `data dir ${dataDir} does not exist yet (created on first start)`);
  else {
    const m = mode(dataDir);
    add(m & 0o077 ? 'warn' : 'ok', `data dir ${dataDir} mode ${m.toString(8)}${m & 0o077 ? ' (chmod 700 recommended)' : ''}`);
    for (const rel of ['accounts/secret.key', 'webhooks/secret.key', 'roomsecurity/salt.key']) {
      const p = path.join(dataDir, rel);
      if (!fs.existsSync(p)) continue;
      const fm = mode(p);
      add(fm & 0o077 ? 'fail' : 'ok', `${rel} mode ${fm.toString(8)}${fm & 0o077 ? ': run chmod 600' : ''}`);
    }
    const db = path.join(dataDir, 'dnd.db');
    if (fs.existsSync(db)) {
      try {
        fs.accessSync(db, fs.constants.R_OK | fs.constants.W_OK);
        add('ok', 'dnd.db is writable by this user');
      } catch {
        add('fail', `dnd.db is not writable by uid ${process.getuid?.()}: fix the owner of ${dataDir}`);
      }
    }
  }

  const envPath = envFile ?? [path.join(ROOT, '.env'), '/etc/rollhaven/rollhaven.env'].find((p) => fs.existsSync(p));
  if (envPath && fs.existsSync(envPath)) {
    const em = mode(envPath);
    add(em & 0o077 ? 'fail' : 'ok', `${envPath} mode ${em.toString(8)}${em & 0o077 ? ': it may hold secrets, run chmod 600' : ''}`);
  }

  const bdir = resolveBackupDir(backupDir);
  const newest = listBackups(bdir)[0];
  if (!newest) add('warn', `no server backups in ${bdir} yet (npm run backup)`);
  else {
    const m = JSON.parse(fs.readFileSync(path.join(newest, 'manifest.json'), 'utf8'));
    const hours = (Date.now() - Date.parse(m.createdAt)) / 3600e3;
    add(hours > 36 ? 'warn' : 'ok', `newest backup ${path.basename(newest)} is ${hours.toFixed(1)} h old${hours > 36 ? ': is the nightly job running?' : ''}`);
    if (bdir.startsWith(dataDir + path.sep)) add('fail', 'BACKUP_DIR is inside the data dir');
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const res = preflight();
  for (const r of res) console.log(`${r.level.toUpperCase().padEnd(4)} ${r.msg}`);
  const fails = res.filter((r) => r.level === 'fail').length;
  console.log(fails ? `${fails} check(s) failed` : 'preflight passed');
  process.exit(fails ? 1 : 0);
}
