import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Discover and register every server module in `dir`
 * (`<dir>/<name>/index.js` exporting `register(ctx)`).
 *
 * Modules load in alphabetical order unless they export a numeric `order`
 * (lower first, default 100). A module that throws while loading is logged and
 * skipped so one broken feature cannot take down the whole table; the result
 * lists failures so tests / the health endpoint can surface them.
 */
export async function loadModules(dir, ctx, log = console) {
  const loaded = [];
  const failed = [];
  if (!fs.existsSync(dir)) return { loaded, failed };

  const candidates = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name.startsWith('_')) continue;
    const file = path.join(dir, entry.name, 'index.js');
    if (!fs.existsSync(file)) continue;
    try {
      const mod = await import(pathToFileURL(file).href);
      if (typeof mod.register !== 'function') throw new Error('index.js does not export register()');
      candidates.push({ name: entry.name, mod, order: Number.isFinite(mod.order) ? mod.order : 100 });
    } catch (err) {
      log.error(`[modules] failed to import "${entry.name}":`, err);
      failed.push({ name: entry.name, error: err.message });
    }
  }

  candidates.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
  for (const { name, mod } of candidates) {
    try {
      await mod.register({ ...ctx, module: name });
      loaded.push(name);
    } catch (err) {
      log.error(`[modules] failed to register "${name}":`, err);
      failed.push({ name, error: err.message });
    }
  }
  return { loaded, failed };
}
