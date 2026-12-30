# Deploying Rollhaven

This guide takes a clean Linux VM to HTTPS play in about 15 minutes. There are
two paths:

- **A. Docker Compose** (recommended): the app, Caddy with automatic HTTPS, and
  a nightly backup service.
- **B. Bare Node + systemd**: Node 25 from packages, Caddy or nginx in front,
  and a systemd timer for backups.

Both paths use the same scripts: `npm run backup`, `npm run restore:drill`,
`npm run smoke` and `npm run preflight`. Every setting is an environment
variable, listed in [ENV.md](ENV.md).

**What you need:**

- A VM with 1 vCPU, 1 GB RAM and 10 GB of disk. That is enough for a few
  dozen concurrent tables; uploads and backups drive the disk size.
- A domain name, with an A (and optionally AAAA) record pointing at the VM.
- Ports 22, 80 and 443 open to the internet. Caddy and certbot need 80 and 443
  to get the certificate.

The commands below are for Ubuntu 24.04 or Debian 12, run as a sudo user.
Replace `play.example.com` with your domain.

---

## A. Docker Compose (≈10 min)

```bash
# 1. Docker + firewall (2-3 min)
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker "$USER" && newgrp docker
sudo ufw allow OpenSSH && sudo ufw allow 80/tcp && sudo ufw allow 443/tcp && sudo ufw allow 443/udp
sudo ufw --force enable

# 2. Code + config (1 min)
git clone https://github.com/Umar-Mahmood/DnD.git rollhaven && cd rollhaven
cp .env.example .env && chmod 600 .env
nano .env        # set DOMAIN=play.example.com and ACME_EMAIL=you@example.com

# 3. Build and start (3-4 min for the first build)
docker compose up -d --build
docker compose ps          # app "healthy", caddy and backup "running"

# 4. Check it end to end (HTTPS, WebSocket, dice, chat)
docker compose exec app node scripts/ops/smoke.mjs http://127.0.0.1:3000
docker run --rm --network host -v "$PWD/scripts/ops:/s:ro" node:25-slim node /s/smoke.mjs https://play.example.com

# 5. First backup + restore drill, then the preflight checklist
docker compose exec backup node scripts/ops/backup.mjs
docker compose exec backup node scripts/ops/restore.mjs --drill
docker compose exec app node scripts/ops/preflight.mjs
```

Open `https://play.example.com`, create a table and share the invite link.

**What runs:**

| Service | Image | Role |
|---|---|---|
| `app` | `rollhaven:latest` (this repo's `Dockerfile`) | Node 25 slim. Runs as the non-root `node` user with a read-only root filesystem and no capabilities. Its port 3000 is reachable only on the compose network. The health check is `/readyz`. |
| `caddy` | `caddy:2` | Automatic Let's Encrypt certificates, HTTP→HTTPS redirect, HTTP/2 and HTTP/3. Proxies WebSockets without extra configuration. Config: [`deploy/Caddyfile`](../deploy/Caddyfile). |
| `backup` | `rollhaven:latest` | `backup.mjs --daily`: every day at `BACKUP_AT` (03:30 UTC), keeps `BACKUP_KEEP` (7). |

**Volumes:**

| Volume | Mounted at | Contents |
|---|---|---|
| `rollhaven-data` | `/app/data` | `dnd.db` (+ `-wal`/`-shm`), `uploads/`, `handouts/`, `audio/`, `maplibrary/`, `packs/`, the generated secret keys (`accounts/`, `webhooks/`, `roomsecurity/`), and the in-app per-room snapshots (`backups/`). |
| `rollhaven-backups` | `/backups` (read-only in `app`) | Nightly server backups (see [Backups](#backups-and-the-restore-drill)). |
| `caddy-data` | `/data` | TLS certificates and the ACME account. Keep it; losing it only means certificates are fetched again, but Let's Encrypt rate-limits that. |

The image is also usable on its own:
`docker run -d -p 127.0.0.1:3000:3000 -v rollhaven-data:/app/data rollhaven:latest`.
Put your own TLS proxy in front of it, and set `TRUST_PROXY` for it (see
[Trust proxy](#trust-proxy)).

---

## B. Bare Node + systemd (≈15 min)

```bash
# 1. Node 25 + a service user
curl -fsSL https://deb.nodesource.com/setup_25.x | sudo -E bash -
sudo apt-get install -y nodejs git
sudo useradd --system --home /var/lib/rollhaven --shell /usr/sbin/nologin rollhaven
sudo install -d -o rollhaven -g rollhaven -m 700 /var/lib/rollhaven /var/backups/rollhaven

# 2. Code (root-owned, read-only for the service)
sudo git clone https://github.com/Umar-Mahmood/DnD.git /opt/rollhaven
cd /opt/rollhaven && sudo npm ci --omit=dev

# 3. Config
sudo install -d -m 755 /etc/rollhaven
sudo install -m 600 -o rollhaven -g rollhaven .env.example /etc/rollhaven/rollhaven.env
sudo nano /etc/rollhaven/rollhaven.env
#   set:  HOST=127.0.0.1   DATA_DIR=/var/lib/rollhaven   BACKUP_DIR=/var/backups/rollhaven
#   (the DOMAIN/ACME_EMAIL lines are only for Docker; they are harmless here)

# 4. Services: app + nightly backup timer
sudo cp deploy/systemd/rollhaven.service deploy/systemd/rollhaven-backup.service deploy/systemd/rollhaven-backup.timer /etc/systemd/system/
sudo sed -i 's|ReadWritePaths=/var/lib/rollhaven$|ReadWritePaths=/var/lib/rollhaven /var/backups/rollhaven|' /etc/systemd/system/rollhaven.service
sudo systemctl daemon-reload
sudo systemctl enable --now rollhaven rollhaven-backup.timer
curl -s http://127.0.0.1:3000/readyz      # {"ok":true}
```

The `sed` line gives the app service read access to the backups folder, so
`preflight` can check them. It is optional.

**5a. HTTPS with Caddy** (simplest):

```bash
sudo apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo apt-get update && sudo apt-get install -y caddy
printf 'play.example.com {\n\treverse_proxy 127.0.0.1:3000\n\theader -Server\n}\n' | sudo tee /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

**5b. Or HTTPS with nginx + certbot:**

```bash
sudo apt-get install -y nginx certbot python3-certbot-nginx
sudo cp deploy/nginx/rollhaven.conf /etc/nginx/sites-available/rollhaven
sudo sed -i 's/play.example.com/YOUR.DOMAIN/g' /etc/nginx/sites-available/rollhaven
# certbot needs the port-80 block first: get the certificate, then enable the full site
sudo certbot certonly --nginx -d YOUR.DOMAIN -m you@example.com --agree-tos -n
sudo ln -s /etc/nginx/sites-available/rollhaven /etc/nginx/sites-enabled/ && sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t && sudo systemctl reload nginx
```

[`deploy/nginx/rollhaven.conf`](../deploy/nginx/rollhaven.conf) has the
WebSocket upgrade headers, `Host`/`X-Forwarded-*`, long socket timeouts,
unbuffered uploads, and `client_max_body_size 610m`. That last value is a
little above the largest upload the app accepts, the campaign import
(`BACKUP_MAX_MB`, 600). Lower both together if you want.

**6. Check** (the ops scripts read the same env file as the service):

```bash
cd /opt/rollhaven
npm run smoke -- https://play.example.com
ops() { sudo -u rollhaven bash -c "set -a; . /etc/rollhaven/rollhaven.env; set +a; cd /opt/rollhaven; npm run --silent $1"; }
ops backup && ops restore:drill && ops preflight
```

Logs: `journalctl -u rollhaven -f` (one JSON object per line in production).
Backups: `systemctl list-timers rollhaven-backup.timer`.

---

## Trust proxy

The app needs to know the real client address for its rate limits, the
40-sockets-per-IP cap and IP bans. It also needs to know whether the request
was HTTPS, which decides `Secure` cookies and HSTS. Behind a proxy, both come
from `X-Forwarded-For` / `X-Forwarded-Proto`, and the app trusts those headers
only from the hops that `TRUST_PROXY` names:

| Setup | `TRUST_PROXY` |
|---|---|
| nginx or Caddy on the same host (path B) | `loopback` (default) |
| Docker Compose (Caddy in another container) | `loopback, uniquelocal` (set in `docker-compose.yml`) |
| A load balancer at a known address | its IP or CIDR, e.g. `10.0.0.0/24` |
| No proxy: the app terminates nothing and faces the internet | `false` |

HTTP requests (`req.ip`) and sockets read the same rule, and both walk the
header right to left. A client that sends its own `X-Forwarded-For: 1.2.3.4`
therefore gets nothing from it. nginx appends the real peer after the spoofed
value, and the app takes the right-most address that is not a trusted proxy.
Before F-065, sockets took the left-most entry, so a client could pick its
own address and dodge IP bans and the per-IP socket cap. A wrong value fails
at startup.

`npm run smoke -- https://your.domain` checks the HTTPS half: it fails when the
app does not send HSTS, which means it did not see the request as HTTPS.

---

## Backups and the restore drill

There are two layers:

1. **In-app snapshots** (per room, automatic every `BACKUP_SNAPSHOT_HOURS` for
   rooms in use) live in the data dir. GMs restore them from the Backup panel.
   They protect against "we deleted the wrong map", not against a lost disk.
2. **Server backups** (`scripts/ops/backup.mjs`, nightly) cover the whole
   instance. They are safe to run while the server is up. Each one is a folder
   `rollhaven-YYYYMMDD-HHMMSS/` in `BACKUP_DIR` with:
   - `data.tar.gz`: the whole data dir with a **consistent online copy** of
     `dnd.db` (SQLite `VACUUM INTO`, WAL included), the uploads, the libraries
     and the secret keys. The in-app snapshots in `backups/` are left out.
   - `rooms/CODE.zip`: every room as a campaign archive, the same format as the
     GM's *Export* button. A single campaign can be restored into any instance
     with *Restore a campaign*.
   - `manifest.json`: sizes, sha256 checksums and the room count.

   The folder is written as `.partial-…` and renamed only when complete. The
   newest `BACKUP_KEEP` (7) are kept. Exit code 3 means the data was saved but
   some room archives failed (listed in `manifest.warnings`).

The per-room archives are made by booting the real server on a throw-away copy
of the data. That copy has no webhook secret and no automatic snapshots, so it
can never post to Discord or touch the live instance.

**Keep backups off the machine.** The backup folder holds the secret keys:
copy it somewhere encrypted that only you can read. For example, from another
host:

```bash
# Docker: the volume lives in /var/lib/docker/volumes/rollhaven_rollhaven-backups/_data
rsync -a --delete root@vm:/var/lib/docker/volumes/rollhaven_rollhaven-backups/_data/ ./rollhaven-backups/
# Bare Node:
rsync -a --delete root@vm:/var/backups/rollhaven/ ./rollhaven-backups/
```

### Restore drill (do it monthly, takes seconds)

`restore:drill` is a full rehearsal that touches nothing live. It verifies
every checksum, extracts into a temp dir, runs SQLite `integrity_check`,
checks the room count against the manifest, boots the server on the copy,
waits for `/readyz` = 200, then imports the largest room archive.

```bash
docker compose exec backup node scripts/ops/restore.mjs --drill          # newest backup
docker compose exec backup node scripts/ops/restore.mjs --drill /backups/rollhaven-20270101-033000
npm run restore:drill                                                    # bare Node
```

### Real restore (step by step)

1. **Pick the backup.** List them with
   `docker compose exec backup ls /backups`, or `ls /var/backups/rollhaven`.
   Run the drill on it first.
2. **Stop the app** (the backup service can keep running):
   `docker compose stop app`, or `sudo systemctl stop rollhaven`.
3. **Restore.** The data dir's current files are moved into
   `DATA_DIR/.before-restore-<time>/`, never deleted. If anything fails, they
   are put back.
   ```bash
   docker compose run --rm --no-deps app node scripts/ops/restore.mjs latest --data-dir /app/data --force
   # bare Node:
   sudo -u rollhaven node --disable-warning=ExperimentalWarning /opt/rollhaven/scripts/ops/restore.mjs latest --data-dir /var/lib/rollhaven --out /var/backups/rollhaven --force
   ```
   To restore from an offsite copy, give the folder instead of `latest`.
4. **Start the app and check it:** `docker compose up -d` (or `systemctl start
   rollhaven`), then `npm run smoke -- https://your.domain`.
5. Once you are happy, delete `DATA_DIR/.before-restore-*`.

If the secrets came from env (`ACCOUNTS_SECRET`, `WEBHOOKS_SECRET`,
`ROOMSECURITY_SALT`) and not from the data dir, restore them into the env file
too.

**Moving to a new server** uses the same steps: deploy, copy a backup folder
over, restore, then point DNS at the new server.

---

## Upgrades and data migrations

```bash
docker compose exec backup node scripts/ops/backup.mjs      # 1. backup first, always
git pull                                                     # 2. new code
docker compose up -d --build                                 # 3. rebuild and restart (about 5 s of downtime)
docker compose exec app node scripts/ops/smoke.mjs http://127.0.0.1:3000
```

Bare Node: `ops backup` (step 6 above), then
`cd /opt/rollhaven && sudo git pull && sudo npm ci --omit=dev && sudo systemctl restart rollhaven`.

- **Restart behaviour:** `SIGTERM` starts a graceful shutdown. Clients get
  `server:shutdown { reconnect: true }`, every room is flushed and the DB is
  closed. Clients reconnect and re-sync on their own, and queued chat, rolls
  and sheet edits are resent.
- **Migrations run at start-up.** Each module creates its own tables with
  `CREATE TABLE IF NOT EXISTS` when it registers, so there is no separate
  migrate step. Per-room state is JSON that modules read with defaults for
  missing fields. That is why a backup before every upgrade is step 1.
- **Rollback:** check out the previous commit or tag and rebuild. New tables
  are ignored by older code. If the older version misbehaves on newer data,
  restore the pre-upgrade backup ([Real restore](#real-restore-step-by-step)).
- Pin a version in production with `image: rollhaven:<tag>` and
  `docker build -t rollhaven:<tag> .` if you want explicit rollbacks.

---

## Security checklist

`preflight` checks the items marked ✔︎ automatically:
`docker compose exec app node scripts/ops/preflight.mjs`, or `npm run preflight`
as the service user.

- [ ] ✔︎ **Not root.** The image runs as `node` (uid 1000), and systemd uses
      `rollhaven` with `ProtectSystem=strict`. The compose services also drop
      all capabilities and use a read-only root filesystem.
- [ ] ✔︎ **Secret files are 0600 and the data dir is 0700:** `.env` /
      `/etc/rollhaven/rollhaven.env`, `accounts/secret.key`,
      `webhooks/secret.key`, `roomsecurity/salt.key`. Backups are written 0600
      in 0700 folders. Never commit `.env`; it is in `.gitignore` and
      `.dockerignore`.
- [ ] ✔︎ **No test-only variables** (`WEBHOOKS_TEST_ORIGIN`,
      `ACCOUNTS_SCRYPT_N`, `HOUSEKEEPING_DRY_RUN`).
- [ ] **HTTPS only.** Caddy and the nginx config redirect port 80. The app sends
      HSTS (180 days) and `Secure` cookies once it sees HTTPS through a trusted
      proxy. `npm run smoke -- https://…` fails if it does not.
- [ ] **Cookies:** the account session cookie `rh_session` is `HttpOnly`,
      `SameSite=Lax` and `Secure` over HTTPS. Cookie-authenticated writes need
      `X-CSRF-Token` plus a same-origin `Origin`. The proxy must pass `Host`
      unchanged (both configs do).
- [ ] **CSP and headers** come from the app on every response:
      `default-src 'self'`, `script-src 'self'`, `object-src 'none'`,
      `frame-ancestors 'none'`, `nosniff`, `X-Frame-Options: DENY`, COOP/CORP
      `same-origin`, and a `Permissions-Policy` that turns off camera,
      microphone and geolocation. `/uploads` adds `sandbox`. Do not add
      conflicting CSP headers in the proxy.
- [ ] ✔︎ **`TRUST_PROXY` matches your topology** (table above). Never use `true`
      unless the proxy strips client-sent `X-Forwarded-For`.
- [ ] **Exposed ports:** only 22, 80 and 443 (`sudo ufw status`). Compose never
      publishes 3000, and path B binds `HOST=127.0.0.1`. Note that Docker's
      published ports bypass ufw. Only `caddy` publishes any.
- [ ] **SSH:** key-only (`PasswordAuthentication no`), and optionally
      `sudo apt install fail2ban`. Its default `sshd` jail is enough; the app
      rate-limits its own login, room-creation and join routes (429 +
      `Retry-After`). To ban HTTP abusers as well, add a jail on the proxy's
      access log for repeated 429s.
- [ ] ✔︎ **Backups run nightly and are copied offsite.** The restore drill passes
      (monthly).
- [ ] **Updates:** `unattended-upgrades` for the OS, and rebuild the image
      monthly for Node and Debian security fixes (`docker compose build --pull
      && docker compose up -d`).

---

## Probes and troubleshooting

| Endpoint | Meaning |
|---|---|
| `GET /healthz` | Liveness: the process answers. 503 only while shutting down. |
| `GET /readyz` | Readiness: the DB answers. 503 while shutting down or if the DB fails. Used by the Docker `HEALTHCHECK`. |
| `GET /api/health` | Details: version, uptime, loaded/failed modules, DB, rooms, sockets, housekeeping. `status: degraded` if an optional module failed to load. |

- **Caddy says "no certificate" or "challenge failed":** DNS does not point at
  the VM yet, or port 80/443 is blocked. Check with `docker compose logs caddy`.
- **The page loads but "Connecting…" never ends:** the proxy is not forwarding
  the WebSocket upgrade. nginx needs the `Upgrade` and `Connection` headers
  from the example config. `npm run smoke` reports this explicitly.
- **Everyone shares one rate limit or gets "Too many connections":** the app
  sees the proxy's address as every client's. Fix `TRUST_PROXY`.
- **Sign-in works over HTTP but the cookie is not `Secure`, or smoke reports no
  HSTS:** the app does not trust the proxy's `X-Forwarded-Proto`. Fix
  `TRUST_PROXY`.
- **413 on campaign import:** raise nginx `client_max_body_size` (and
  `BACKUP_MAX_MB` if needed).
