---
name: project-deploy-kit
description: F-065 deploy kit contracts - TRUST_PROXY rule shared by HTTP+sockets, env-var doc test, ops scripts boot server on throw-away copy, local docker gotchas
metadata:
  type: project
---

F-065 shipped 2026-12-30 (deploy kit; F-066 load tests are meant to run on this image).

- Client IP: always `req.ip` / `socket.data.ip`; both come from `TRUST_PROXY` via core/clientip.js (right-to-left XFF walk). Compose needs `loopback, uniquelocal` because Caddy is not on loopback.
- Every new `process.env` read must go in docs/ENV.md + .env.example, or test/deploy.test.js fails. Dynamic reads only allowed inside helpers named `env<Upper>...`.
- scripts/ops/backup.mjs and restore --drill boot the real server on a COPY in a child (stage-worker) with webhook secret stripped, so the schedule module can't post to Discord. Reuse that pattern for any offline tooling.
- Local machine: docker has no buildx (legacy builder), so no `RUN --mount` in the Dockerfile. Compose v5 supports `!override`. Ports 80/443 were free, but tests used an override on 18443 with DOMAIN=localhost (Caddy internal CA; smoke with NODE_TLS_REJECT_UNAUTHORIZED=0).
- Other builders' commits sweep up uncommitted files. Don't assume your new files are untracked.

**Why:** these are the non-obvious contracts behind the deploy files.
**How to apply:** any feature that reads env, client IPs or outbound calls, or that adds persisted data dirs (they're included in the tarball automatically, except `backups/`). Related: [[project-vtt-foundation]], [[project-webhooks-schedule]].
