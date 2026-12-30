import { startServer } from './core/server.js';
import { createLogger } from './core/log.js';

const log = createLogger();
const port = Number.parseInt(process.env.PORT ?? '3000', 10);
const dataDir = process.env.DATA_DIR || undefined;

// Which reverse-proxy hops may set X-Forwarded-For (see core/clientip.js and docs/ENV.md).
const trustProxy = process.env.TRUST_PROXY;

const instance = await startServer({ port, host: process.env.HOST, dataDir, log, trustProxy });
log.info(`[dnd] modules: ${instance.modules.loaded.join(', ') || '(none)'}`);
if (instance.modules.failed.length) log.warn(`[dnd] FAILED modules: ${instance.modules.failed.map((f) => f.name).join(', ')}`);
log.info(`[dnd] table ready at ${instance.url}`, { port: instance.port });

// Graceful shutdown: flush every room's state before exiting. A second signal
// (or a hang past 10 s) exits immediately.
let stopping = false;
async function shutdown(reason, code = 0) {
  if (stopping) process.exit(1);
  stopping = true;
  log.info(`[dnd] ${reason}: saving state and shutting down`);
  setTimeout(() => {
    log.error('[dnd] shutdown timed out, exiting');
    process.exit(1);
  }, 10_000).unref();
  try {
    await instance.close();
  } catch (err) {
    log.error('[dnd] error during shutdown', err);
    code = 1;
  }
  process.exit(code);
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => shutdown(`${signal} received`));

process.on('unhandledRejection', (err) => log.error('[dnd] unhandled promise rejection', err instanceof Error ? err : { reason: String(err) }));
process.on('uncaughtException', (err) => {
  log.error('[dnd] uncaught exception', err);
  shutdown('uncaught exception', 1);
});
