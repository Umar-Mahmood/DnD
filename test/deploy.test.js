// F-065 self-hosting kit: env var docs stay complete, trust-proxy handling
// (HTTP and sockets agree, X-Forwarded-For cannot be spoofed), probes, the
// server backup job + restore drill + restore, and the deploy files.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import { clientAddress, parseTrustProxy } from '../server/core/clientip.js';
import { checkDocs, scanEnv, ROOT } from '../scripts/ops/env-scan.mjs';
import { runBackup, msUntil } from '../scripts/ops/backup.mjs';
import { drill, restore, openBackup } from '../scripts/ops/restore.mjs';
import { listBackups } from '../scripts/ops/lib.mjs';
import { smoke } from '../scripts/ops/smoke.mjs';

const quiet = { log() {}, info() {}, warn() {}, error() {}, debug() {} };
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const cleanup = [];
after(() => {
  for (const d of cleanup) fs.rmSync(d, { recursive: true, force: true });
});

// ------------------------------------------------------------------ env docs

test('every env var the code reads is in docs/ENV.md and .env.example (and nothing stale)', () => {
  const r = checkDocs();
  assert.ok(r.used.length >= 30, `scanner found only ${r.used.length} variables`);
  for (const v of ['PORT', 'DATA_DIR', 'TRUST_PROXY', 'WEBHOOKS_SECRET', 'ACCOUNTS_SECRET', 'BACKUP_SNAPSHOT_HOURS', 'HOUSEKEEPING_GRACE_MIN', 'BACKUP_DIR']) {
    assert.ok(r.used.includes(v), `scanner missed ${v}`);
  }
  assert.deepEqual(r.unscannable, [], 'dynamic process.env[...] outside an env<Name>() helper: the scanner cannot see which variable it reads');
  assert.deepEqual(r.missingFromEnvMd, [], 'add these to docs/ENV.md');
  assert.deepEqual(r.missingFromExample, [], 'add these to .env.example');
  assert.deepEqual(r.staleInEnvMd, [], 'no longer read: remove from docs/ENV.md');
  assert.deepEqual(r.staleInExample, [], 'no longer read: remove from .env.example');
});

test('env scanner sees every supported form and flags dynamic reads', () => {
  const root = tmp('dnd-envscan-');
  cleanup.push(root);
  fs.mkdirSync(path.join(root, 'server', 'modules', 'x'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'server', 'modules', 'x', 'index.js'),
    [
      "const a = process.env.ALPHA_ONE ?? '';",
      "const b = process.env['BRAVO_TWO'];",
      'export function f(env = process.env) { return env.CHARLIE_3; }',
      'const envNum = (name, d) => Number(process.env[name]) || d;',
      "const c = envNum('DELTA_FOUR', 1);",
      'const { ECHO_FIVE, FOX: renamed } = process.env;',
      '// process.env.IN_A_COMMENT is ignored',
      'const bad = (n) => process.env[n];',
    ].join('\n')
  );
  const { vars, unscannable } = scanEnv(root, ['server']);
  assert.deepEqual([...vars.keys()].sort(), ['ALPHA_ONE', 'BRAVO_TWO', 'CHARLIE_3', 'DELTA_FOUR', 'ECHO_FIVE', 'FOX']);
  assert.deepEqual(unscannable, ['server/modules/x/index.js:8']);
});

// ---------------------------------------------------------------- trust proxy

test('TRUST_PROXY parsing', () => {
  assert.equal(parseTrustProxy(undefined), 'loopback');
  assert.equal(parseTrustProxy(''), 'loopback');
  assert.equal(parseTrustProxy('off'), false);
  assert.equal(parseTrustProxy('false'), false);
  assert.equal(parseTrustProxy('true'), true);
  assert.equal(parseTrustProxy('2'), 2);
  assert.equal(parseTrustProxy(' loopback , uniquelocal '), 'loopback,uniquelocal');
  assert.equal(parseTrustProxy('10.0.0.0/8, ::1, 172.18.0.2'), '10.0.0.0/8,::1,172.18.0.2');
  for (const bad of ['lopback', '10.0.0.0/33', '1.2.3', 'yes please', '10.0.0.1/8/2']) assert.throws(() => parseTrustProxy(bad), /TRUST_PROXY/, bad);
});

test('clientAddress walks X-Forwarded-For right to left over trusted hops only', () => {
  const loop = (a) => a === '127.0.0.1' || a === '::1';
  // Client spoofs "6.6.6.6"; a loopback proxy appends the real peer.
  assert.equal(clientAddress('127.0.0.1', '6.6.6.6, 203.0.113.9', loop), '203.0.113.9');
  assert.equal(clientAddress('127.0.0.1', '203.0.113.9', loop), '203.0.113.9');
  // Direct (untrusted) peer: the header is ignored.
  assert.equal(clientAddress('198.51.100.7', '6.6.6.6', loop), '198.51.100.7');
  assert.equal(clientAddress('127.0.0.1', undefined, loop), '127.0.0.1');
  assert.equal(clientAddress('127.0.0.1', ['6.6.6.6', '203.0.113.9'], loop), '203.0.113.9');
  // Every hop trusted: the left-most entry.
  assert.equal(clientAddress('127.0.0.1', '203.0.113.9, 127.0.0.1', loop), '203.0.113.9');
});

async function socketIp(srv, headers) {
  const s = connect(srv.url, { transports: ['websocket'], forceNew: true, reconnection: false, extraHeaders: headers });
  await new Promise((resolve, reject) => {
    s.once('connect', resolve);
    s.once('connect_error', reject);
  });
  const ip = srv.io.sockets.sockets.get(s.id)?.data.ip;
  s.disconnect();
  return ip;
}

test('server: sockets and HTTP use the same trust rule; probes answer', async () => {
  const dataDir = tmp('dnd-trust-');
  cleanup.push(dataDir);
  const srv = await startServer({ port: 0, host: '127.0.0.1', dataDir, log: quiet }); // default: loopback
  try {
    const spoof = { 'X-Forwarded-For': '6.6.6.6, 203.0.113.9', 'X-Forwarded-Proto': 'https' };
    assert.equal(await socketIp(srv, spoof), '203.0.113.9', 'the spoofed left-most entry must not win');
    assert.equal(await socketIp(srv, {}), '127.0.0.1');
    // req.secure follows the same trust: HSTS only when the trusted proxy says https.
    const r = await fetch(`${srv.url}/api/health`, { headers: spoof });
    assert.ok(r.headers.get('strict-transport-security'));
    assert.equal((await fetch(`${srv.url}/api/health`)).headers.get('strict-transport-security'), null);

    for (const p of ['/healthz', '/readyz']) {
      const res = await fetch(srv.url + p);
      assert.equal(res.status, 200, p);
      assert.deepEqual(await res.json(), { ok: true });
      assert.equal(res.headers.get('cache-control'), 'no-store');
    }
  } finally {
    await srv.close();
  }

  const srv2 = await startServer({ port: 0, host: '127.0.0.1', dataDir, log: quiet, trustProxy: 'off' });
  try {
    assert.equal(await socketIp(srv2, { 'X-Forwarded-For': '203.0.113.9' }), '127.0.0.1', 'TRUST_PROXY=off ignores the header');
    const r = await fetch(`${srv2.url}/api/health`, { headers: { 'X-Forwarded-Proto': 'https' } });
    assert.equal(r.headers.get('strict-transport-security'), null);
  } finally {
    await srv2.close();
  }
  await assert.rejects(startServer({ port: 0, host: '127.0.0.1', dataDir, log: quiet, trustProxy: 'lopback' }), /TRUST_PROXY/);
});

// --------------------------------------------------- backup, drill, restore

test('backup job (online) -> restore drill -> restore, with retention and checksums', async () => {
  const dataDir = tmp('dnd-bk-data-');
  const outDir = tmp('dnd-bk-out-');
  const target = tmp('dnd-bk-target-');
  cleanup.push(dataDir, outDir, target);
  const srv = await startServer({ port: 0, host: '127.0.0.1', dataDir, log: quiet });
  let code;
  try {
    const res = await fetch(`${srv.url}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomName: 'Backup Keep', playerName: 'GM' }),
    });
    code = (await res.json()).room.code;
    fs.writeFileSync(path.join(dataDir, 'uploads', 'marker.txt'), 'hello');

    // The smoke test speaks raw socket.io over Node's WebSocket.
    const steps = await smoke(srv.url, { log: quiet });
    assert.ok(steps.every((s) => s.ok));

    // Online: the server keeps running (and holds the DB open) during the backup.
    const t0 = new Date('2026-01-01T03:30:00Z');
    const first = await runBackup({ dataDir, outDir, keep: 2, now: t0, log: quiet });
    assert.equal(path.basename(first.dir), 'rollhaven-20260101-033000');
    const m = first.manifest;
    assert.equal(m.format, 'rollhaven-server-backup');
    assert.equal(m.data.rooms, 2, 'the room + the smoke-test demo room');
    assert.deepEqual(m.warnings, []);
    assert.equal(m.rooms.length, 2);
    assert.ok(m.rooms.some((r) => r.code === code && r.name === 'Backup Keep'));
    for (const f of [m.data.file, ...m.rooms.map((r) => r.file)]) {
      const st = fs.statSync(path.join(first.dir, f));
      assert.equal(st.mode & 0o077, 0, `${f} must not be group/world readable`);
    }
    assert.equal(fs.statSync(first.dir).mode & 0o077, 0);
    assert.ok(!fs.readdirSync(outDir).some((n) => n.startsWith('.')), 'no stage or partial folders left behind');

    // Retention: keep 2.
    await runBackup({ dataDir, outDir, keep: 2, now: new Date('2026-01-02T03:30:00Z'), log: quiet });
    const third = await runBackup({ dataDir, outDir, keep: 2, now: new Date('2026-01-03T03:30:00Z'), log: quiet, rooms: false });
    assert.deepEqual(third.deleted, ['rollhaven-20260101-033000']);
    assert.deepEqual(listBackups(outDir).map((d) => path.basename(d)), ['rollhaven-20260103-033000', 'rollhaven-20260102-033000']);
    await assert.rejects(runBackup({ dataDir, outDir: path.join(dataDir, 'bk'), log: quiet }), /must not be inside the data dir/);
  } finally {
    await srv.close();
  }

  // Drill against the newest backup with room archives (the 01-02 one).
  const withRooms = path.join(outDir, 'rollhaven-20260102-033000');
  const d = await drill(withRooms, { log: quiet });
  assert.equal(d.ok, true);
  assert.ok(d.steps.some((s) => /imported/.test(s)), d.steps.join('\n'));

  // A damaged backup is refused before anything is touched.
  const dmg = path.join(outDir, 'rollhaven-20260103-033000');
  fs.appendFileSync(path.join(dmg, 'data.tar.gz'), 'x');
  assert.throws(() => openBackup(dmg), /Checksum mismatch/);
  await assert.rejects(drill('latest', { backupDir: outDir, log: quiet }), /Checksum mismatch/);

  // Real restore: refuses a non-empty dir without --force, keeps the old files aside.
  fs.writeFileSync(path.join(target, 'old.txt'), 'old');
  assert.throws(() => restore(withRooms, { dataDir: target, log: quiet }), /not empty/);
  const r = restore(withRooms, { dataDir: target, force: true, log: quiet });
  assert.equal(r.rooms, 2);
  assert.equal(fs.readFileSync(path.join(r.movedTo, 'old.txt'), 'utf8'), 'old');
  assert.equal(fs.readFileSync(path.join(target, 'uploads', 'marker.txt'), 'utf8'), 'hello');
  assert.ok(fs.existsSync(path.join(target, 'accounts', 'secret.key')), 'secret keys travel with the data');

  const back = await startServer({ port: 0, host: '127.0.0.1', dataDir: target, log: quiet });
  try {
    const res = await fetch(`${back.url}/api/rooms/${code}`);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).room.name, 'Backup Keep');
  } finally {
    await back.close();
  }
});

test('backup --daily schedule maths', () => {
  const from = new Date('2026-05-01T02:00:00Z');
  assert.equal(msUntil('03:30', from), 90 * 60e3);
  assert.equal(msUntil('02:00', from), 24 * 3600e3);
  assert.throws(() => msUntil('3:30'), /HH:MM/);
});

// ------------------------------------------------------------ deploy files

test('deploy files: Dockerfile, compose, Caddy, nginx, systemd, CI', () => {
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const docker = read('Dockerfile');
  assert.match(docker, /^FROM .* AS deps$/m);
  assert.match(docker, /^USER node$/m, 'runs as non-root');
  assert.match(docker, /^HEALTHCHECK .*/m);
  assert.match(docker, /readyz/);
  assert.match(read('.dockerignore'), /^data$/m, 'runtime data never goes into the image');
  assert.match(read('.dockerignore'), /^\.env$/m);

  const compose = read('docker-compose.yml');
  for (const s of ['caddy:', 'rollhaven-data:/app/data', 'rollhaven-backups:/backups', 'condition: service_healthy', 'backup.mjs', '--daily']) assert.ok(compose.includes(s), s);
  assert.doesNotMatch(compose, /"3000:3000"/, 'the app port is never published');
  assert.match(read('deploy/Caddyfile'), /reverse_proxy app:3000/);

  const nginx = read('deploy/nginx/rollhaven.conf');
  assert.match(nginx, /proxy_set_header Upgrade \$http_upgrade/);
  assert.match(nginx, /proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for/);
  assert.match(nginx, /proxy_set_header Host \$host/);
  const body = Number(/client_max_body_size (\d+)m/.exec(nginx)?.[1]);
  assert.ok(body > 600, 'client_max_body_size must exceed BACKUP_MAX_MB (600)');

  assert.match(read('deploy/systemd/rollhaven.service'), /^User=rollhaven$/m);
  assert.match(read('deploy/systemd/rollhaven-backup.timer'), /^OnCalendar=/m);

  const ci = read('.github/workflows/ci.yml');
  for (const s of ['npm ci', 'npm test', "cache: 'npm'", 'pull_request']) assert.ok(ci.includes(s), s);
  const pkg = JSON.parse(read('package.json'));
  for (const s of ['start:prod', 'backup', 'restore', 'restore:drill', 'smoke', 'preflight', 'env:check']) assert.ok(pkg.scripts[s], s);
});
