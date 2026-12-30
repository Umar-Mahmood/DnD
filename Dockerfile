# Rollhaven production image (F-065). See docs/DEPLOY.md.
#   docker build -t rollhaven .
#   docker run -p 3000:3000 -v rollhaven-data:/app/data rollhaven

ARG NODE_IMAGE=node:25-slim

# ---- deps: production node_modules only (no native modules: node:sqlite is built in)
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force

# ---- runtime
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
    PORT=3000 \
    DATA_DIR=/app/data \
    BACKUP_DIR=/backups \
    TRUST_PROXY=loopback
WORKDIR /app

# Data and backup folders owned by the unprivileged `node` user (uid 1000), so
# fresh named volumes inherit that owner.
RUN mkdir -p /app/data /backups && chown node:node /app/data /backups && chmod 700 /app/data /backups

COPY --from=deps --chown=root:root /app/node_modules ./node_modules
COPY --chown=root:root package.json package-lock.json ./
COPY --chown=root:root server ./server
COPY --chown=root:root public ./public
COPY --chown=root:root scripts/ops ./scripts/ops

# App code stays root-owned and read-only for the app user; only data/ is writable.
USER node
VOLUME ["/app/data"]
EXPOSE 3000

# /readyz: 200 when the DB answers, 503 while shutting down. No curl in slim:
# Node's fetch does the probe.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/readyz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

# SIGTERM triggers the graceful shutdown (rooms flushed, DB closed) in server/index.js.
STOPSIGNAL SIGTERM
CMD ["node", "--disable-warning=ExperimentalWarning", "server/index.js"]
