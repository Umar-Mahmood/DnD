import { startServer } from './core/server.js';

const port = Number.parseInt(process.env.PORT ?? '3000', 10);
const dataDir = process.env.DATA_DIR || undefined;

const instance = await startServer({ port, host: process.env.HOST, dataDir });
console.log(`[dnd] modules: ${instance.modules.loaded.join(', ') || '(none)'}`);
if (instance.modules.failed.length) console.warn(`[dnd] FAILED modules: ${instance.modules.failed.map((f) => f.name).join(', ')}`);
console.log(`[dnd] table ready at ${instance.url}`);

let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    if (stopping) process.exit(1);
    stopping = true;
    console.log(`[dnd] ${signal} received, saving state...`);
    await instance.close();
    process.exit(0);
  });
}
