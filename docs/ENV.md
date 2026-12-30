# Environment variables

Every variable the server (`server/`) and the ops scripts (`scripts/ops/`) read.
All are optional. [`.env.example`](../.env.example) lists them in a form you
can copy. `npm run env:check` (also run by `npm test`) fails when code reads a
variable that is missing here or in `.env.example`, or when one documented
here is no longer read. To add one, read it as `process.env.NAME` or through an
`env<Upper>('NAME', ...)` helper so the scanner (`scripts/ops/env-scan.mjs`)
can see it, then add a row below and a line to `.env.example`.

Numbers that are out of range or not numbers fall back to the default.

## Server

| Variable | Default | What it does |
|---|---|---|
| `PORT` | `3000` | HTTP port. |
| `HOST` | all interfaces | Listen address. Use `127.0.0.1` when nginx/Caddy runs on the same host, so the port is not reachable from outside. The Docker image listens on `0.0.0.0` inside the container. |
| `DATA_DIR` | `./data` | SQLite database (`dnd.db`), uploads, handouts, audio, libraries and generated secret keys. Docker: `/app/data` (volume `rollhaven-data`). |
| `NODE_ENV` | unset | `production` switches logs to JSON. Nothing else depends on it. |
| `TRUST_PROXY` | `loopback` | Which proxy hops may set `X-Forwarded-For` / `X-Forwarded-Proto`. This sets the client IP for rate limits, socket caps and bans, and `req.secure`, which decides `Secure` cookies and HSTS. Values: `loopback` (same-host proxy), `false` (no proxy: the app is exposed directly), a number of hops, or a comma list of `loopback`, `linklocal`, `uniquelocal`, IPs and CIDRs. `docker-compose.yml` uses `loopback, uniquelocal` because Caddy reaches the app over the private compose network. An invalid value stops the server at startup. See [DEPLOY.md](DEPLOY.md#trust-proxy). |
| `LOG_FORMAT` | `json` in production, else `text` | `json` writes one JSON object per line. |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error`. |

## Secrets

Each is generated into the data dir on first start when unset (mode 0600), so
a data-dir backup has everything it needs. Set them from env if you keep
secrets out of the data dir, but then back them up separately: without
`ACCOUNTS_SECRET` the *Open* links of signed-in players stop working, and
without `WEBHOOKS_SECRET` the Discord webhooks must be pasted again.

| Variable | Default | What it does |
|---|---|---|
| `ACCOUNTS_SECRET` | `<DATA_DIR>/accounts/secret.key` | 32+ bytes, hex or base64 (`openssl rand -hex 32`). Seals seat keys and signs CSRF tokens. |
| `WEBHOOKS_SECRET` | `<DATA_DIR>/webhooks/secret.key` | 32+ bytes, hex or base64. Seals Discord webhook URLs. The backup job and restore drill remove it from their throw-away server, so a copy can never post to Discord. |
| `ROOMSECURITY_SALT` | `<DATA_DIR>/roomsecurity/salt.key` | Salt for the IP hashes that IP bans store. Changing it lifts every IP ban. |

## Accounts

| Variable | Default | What it does |
|---|---|---|
| `ACCOUNTS_SESSION_DAYS` | `30` | Absolute session lifetime (1-365). |
| `ACCOUNTS_IDLE_DAYS` | `14` | Sessions unused this long expire (1-365). |
| `ACCOUNTS_SCRYPT_N` | `32768` | Password hash cost (scrypt N, 4096 to 2^20). Tests lower it. Leave it unset in production. |

## In-app campaign backups (per room)

| Variable | Default | What it does |
|---|---|---|
| `BACKUP_MAX_MB` | `600` | Largest campaign archive accepted by *Restore a campaign*. nginx's `client_max_body_size` must be a little larger. |
| `BACKUP_SNAPSHOT_HOURS` | `6` | Automatic snapshots of rooms with someone connected, in `<DATA_DIR>/backups/<CODE>/`. `0` turns them off. |
| `BACKUP_SNAPSHOT_KEEP` | `5` | Snapshots kept per room. |
| `BACKUP_SNAPSHOT_MAX_MB` | `200` | Rooms larger than this are not auto-snapshotted. |

## Server backups (`scripts/ops/backup.mjs`)

| Variable | Default | What it does |
|---|---|---|
| `BACKUP_DIR` | `./backups` | Where `npm run backup` writes `rollhaven-YYYYMMDD-HHMMSS/` folders. Must be outside the data dir. Docker: `/backups` (volume `rollhaven-backups`). |
| `BACKUP_KEEP` | `7` | Newest backups kept. Older ones are deleted after each successful run. |
| `BACKUP_AT` | `03:30` | Daily run time (UTC) for `backup.mjs --daily`, which the compose `backup` service uses. |

## Storage and housekeeping

| Variable | Default | What it does |
|---|---|---|
| `HOUSEKEEPING_EVERY_HOURS` | `24` | Orphaned-file sweep interval. The first sweep runs 10 min after start. `0` turns it off. |
| `HOUSEKEEPING_GRACE_MIN` | `60` | Unreferenced files younger than this are kept. |
| `HOUSEKEEPING_STALE_DAYS` | `180` | Rooms unused this long are listed in the report. They are never deleted. |
| `HOUSEKEEPING_DRY_RUN` | off | `1`/`true`/`yes`: only log what would be deleted. |
| `MAPLIBRARY_QUOTA_MB` | `250` | Map library quota per account. |
| `MAPLIBRARY_DEVICE_QUOTA_MB` | `50` | Map library quota per signed-out device. |
| `MAPLIBRARY_STARTER_SCALE` | `1` | Resolution of the generated starter maps (at most 1). Tests lower it. |
| `PACKS_QUOTA_MB` | `50` | Prefab library quota per account. |
| `PACKS_DEVICE_QUOTA_MB` | `10` | Prefab library quota per device. |
| `PACKS_MAX_MB` | `100` | Largest `.rhpack` upload. |
| `CHAT_HISTORY_KEEP` | `2000` | Newest chat messages kept per room (at least 500). |
| `COMBATLOG_MAX_ENCOUNTERS` | `50` | Combat-log encounters kept per room. |

## Discord webhooks and scheduling

| Variable | Default | What it does |
|---|---|---|
| `WEBHOOKS_TIMEOUT_MS` | `8000` | Request timeout for one Discord post. |
| `WEBHOOKS_MIN_GAP_MS` | `1200` | Minimum gap between posts to one webhook. |
| `WEBHOOKS_BATCH_MS` | `2000` | Events within this window are batched into one message. |
| `WEBHOOKS_BACKOFF_MS` | `2000` | First retry delay after a 5xx or timeout (doubles each try). |
| `WEBHOOKS_MAX_BACKOFF_MS` | `300000` | Retry delay cap. |
| `WEBHOOKS_MAX_FAILURES` | `5` | Failures in a row before a webhook is disabled. |
| `WEBHOOKS_TEST_ORIGIN` | unset | **Tests only.** Allows one loopback mock server as a webhook target. Never set this in production. |
| `SCHEDULE_TICK_MS` | `30000` | How often session reminders are checked. |
| `TURNHELPER_SETTLE_MS` | `600` | Turn helper: a token that rested this long before moving starts a new movement leg (one drag = one leg). |
| `TURNHELPER_PROMPT_MS` | `20000` | Turn helper: how long an opportunity-attack prompt stays open. |

## Client

| Variable | Default | What it does |
|---|---|---|
| `PWA_SW` | on | `off`/`0`/`false`/`no` serves a service worker that deletes its caches and unregisters itself. Use it to roll back the offline cache. |

## Deployment only (not read by the app)

| Variable | Default | What it does |
|---|---|---|
| `DOMAIN` | required | Public host name for Caddy's certificate (`docker-compose.yml`). Its DNS A/AAAA record must point at the server before the first start. |
| `ACME_EMAIL` | required | Contact address for Let's Encrypt (expiry notices). |
