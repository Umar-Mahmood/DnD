// Content pack container (F-051): a versioned ZIP (".rhpack") written and read
// with the backup module's zip.js. Packs come from strangers, so the reader
// re-validates everything: container (zip.js bounds checks, size and entry
// caps, zip-bomb cap), manifest, every item (each kind's own limits), and every
// file (content hash in the name must match, magic bytes must say PNG/JPEG/WebP).
//
// Layout:
//   manifest.json      { format: 'rollhaven-pack', formatVersion: 1, app, id, title, version,
//                        description, author, license, attribution, srd, createdAt,
//                        contents: { [kind]: count }, files: { [ref]: { bytes } } }
//   data/<kind>.json   { items: [...] } for kind in KINDS (see packs-logic.js)
//   files/<sha256/32>.<png|jpg|webp>
//
// Item shapes (every item has a pack-local `key` and a `name`):
//   monsters    { key, name, monster: <homebrew stat block> }
//   encounters  { key, name, notes, environment, groups: [{ monster: '<srd id>' | 'pack:<key>', count }] }
//   journal     { key, name, body, folder, tags }
//   handouts    { key, name, body, style, image: ref | null, w, h }
//   generators  { key, name, recipe }
//   maps        { key, name, folder, tags, notes, w, h, image: ref, thumb: ref | null,
//                 data: { grid, walls, lighting, tokens: [{ ..., image: ref | null }] } }
//   prefabs     { key, name, folder, tags, notes, prefab: <prefab data, token images as refs> }

import crypto from 'node:crypto';
import { sniffImage } from '../../core/uploads.js';
import { writeZip, readZip, ZipError } from '../backup/zip.js';
import { cleanHomebrew } from '../compendium/schema.js';
import { generate, recipeOf } from '../../../public/js/modules/generators-core.js';
import { STYLES as HANDOUT_STYLES, LIMITS as HANDOUT_LIMITS } from '../../../public/js/modules/handouts-format.js';
import { PACK_FORMAT, PACK_FORMAT_VERSION, KINDS, LICENSE_IDS } from '../../../public/js/modules/packs-logic.js';
import { cleanPrefab, isEmptyPrefab } from './prefab.js';

const MB = 1024 * 1024;
const envMb = (name, fb) => {
  const n = Number(process.env[name]);
  return (Number.isFinite(n) && n > 0 ? n : fb) * MB;
};
export const PACK_LIMITS = Object.freeze({
  archiveBytes: envMb('PACKS_MAX_MB', 100),
  unpackedBytes: 400 * MB,
  entries: 3000,
  manifestBytes: 256 * 1024,
  kindBytes: 16 * MB,
  items: { monsters: 200, encounters: 100, journal: 300, handouts: 100, generators: 200, maps: 30, prefabs: 100 },
  mapBytes: 20 * MB,
  thumbBytes: 512 * 1024,
  portraitBytes: 5 * MB,
  handoutBytes: 10 * MB,
  monsterBytes: 64 * 1024,
  warnings: 200,
});
const APP_VERSION = '0.1.0';
const REF_RE = /^files\/[a-f0-9]{32}\.(png|jpg|webp)$/;
const KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;
const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,19}$/;
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);

export class PackError extends Error {}

/** Collects pack files: refFor(buffer) -> 'files/<hash>.<ext>' (images only; null otherwise). */
export function fileCollector() {
  const files = new Map();
  return {
    files,
    refFor(buf) {
      const kind = Buffer.isBuffer(buf) && buf.length ? sniffImage(buf) : null;
      if (!kind) return null;
      const ref = `files/${sha(buf).slice(0, 32)}.${kind.ext}`;
      if (!files.has(ref)) files.set(ref, buf);
      return ref;
    },
  };
}

function cleanText(validate, v, max, { multiline = false, fb = '' } = {}) {
  try {
    return validate.cleanString(typeof v === 'string' || typeof v === 'number' ? String(v) : '', { max, allowEmpty: true, multiline }) || fb;
  } catch {
    return fb;
  }
}

function cleanTags(validate, v) {
  const out = [];
  for (const t of Array.isArray(v) ? v.slice(0, 24) : []) {
    const tag = cleanText(validate, t, 32).toLowerCase();
    if (tag && !out.includes(tag)) out.push(tag);
    if (out.length >= 12) break;
  }
  return out;
}

/** Pack metadata from untrusted input (export form or manifest). */
export function cleanMeta(validate, raw, { srdAttribution = '' } = {}) {
  const m = obj(raw) ?? {};
  const title = cleanText(validate, m.title, 80);
  if (!title) throw new PackError('A pack needs a title');
  const version = typeof m.version === 'string' && VERSION_RE.test(m.version.trim()) ? m.version.trim() : '1.0.0';
  const srd = m.srd === true;
  return {
    title,
    version,
    author: cleanText(validate, m.author, 80, { fb: 'Unknown author' }),
    license: LICENSE_IDS.includes(m.license) ? m.license : 'personal',
    attribution: cleanText(validate, m.attribution, 1000, { multiline: true }),
    description: cleanText(validate, m.description, 2000, { multiline: true }),
    srd,
    // Never the pack's own text: the canonical SRD notice from this server.
    srdAttribution: srd ? srdAttribution : '',
  };
}

/**
 * Clean the items of one kind. ctx: { validate, UserError, warn, ref(r) -> r | null }.
 * Returns items with unique keys; invalid items are dropped with a warning.
 */
export function cleanItems(kind, raw, ctx) {
  const { validate, warn } = ctx;
  const max = PACK_LIMITS.items[kind];
  let list = Array.isArray(raw) ? raw : [];
  if (list.length > max) {
    warn(`${kind}: only the first ${max} were read`);
    list = list.slice(0, max);
  }
  const out = [];
  const keys = new Set();
  for (const [i, it] of list.entries()) {
    const o = obj(it);
    const label = `${kind} #${i + 1}`;
    try {
      if (!o) throw new PackError('not an object');
      const key = KEY_RE.test(o.key ?? '') && !keys.has(o.key) ? o.key : `${kind}-${i + 1}`;
      const name = cleanText(validate, o.name, kind === 'journal' ? 120 : kind === 'handouts' ? HANDOUT_LIMITS.title : kind === 'generators' ? 80 : 60);
      if (!name) throw new PackError('no name');
      const item = CLEAN[kind](o, { ...ctx, name });
      keys.add(key);
      out.push({ key, name, ...item });
    } catch (err) {
      warn(`${label} (${cleanText(validate, o?.name, 40) || 'unnamed'}) was skipped: ${err.message}`);
    }
  }
  return out;
}

const CLEAN = {
  monsters(o, { validate, UserError, name }) {
    const m = obj(o.monster);
    if (!m) throw new PackError('no stat block');
    if (JSON.stringify(m).length > PACK_LIMITS.monsterBytes) throw new PackError('stat block too large');
    // Same rules as the homebrew editor; compendium:homebrew:save checks again on import.
    const clean = cleanHomebrew({ ...m, name }, { validate, UserError });
    return { monster: clean, info: `CR ${clean.cr} ${clean.type}` };
  },
  encounters(o, { validate }) {
    const groups = [];
    for (const g of Array.isArray(o.groups) ? o.groups.slice(0, 12) : []) {
      const monster = typeof g?.monster === 'string' ? g.monster : '';
      if (!/^(pack:[A-Za-z0-9_-]{1,64}|[a-z0-9][a-z0-9-]{0,63})$/.test(monster)) continue;
      groups.push({ monster, count: Math.round(Math.min(20, Math.max(1, Number(g.count) || 1))) });
    }
    if (!groups.length) throw new PackError('no monsters');
    return {
      notes: cleanText(validate, o.notes, 1000, { multiline: true }),
      environment: typeof o.environment === 'string' && /^[a-z]{1,20}$/.test(o.environment) ? o.environment : '',
      groups,
      info: groups.map((g) => `${g.count}× ${g.monster.replace(/^pack:/, '')}`).join(', '),
    };
  },
  journal(o, { validate }) {
    const body = cleanText(validate, o.body, 20000, { multiline: true });
    return { body, folder: cleanText(validate, o.folder, 80), tags: cleanTags(validate, o.tags), info: `${body.length} characters` };
  },
  handouts(o, { validate, ref }) {
    const image = o.image ? ref(o.image) : null;
    const dim = (v) => (Number.isInteger(v) && v > 0 && v <= 20000 ? v : null);
    return {
      body: cleanText(validate, o.body, HANDOUT_LIMITS.body, { multiline: true }),
      style: HANDOUT_STYLES.includes(o.style) ? o.style : 'parchment',
      image,
      w: dim(o.w),
      h: dim(o.h),
      info: image ? 'with picture' : 'text',
    };
  },
  generators(o) {
    let recipe;
    try {
      recipe = recipeOf(generate(obj(o.recipe) ?? {}));
    } catch {
      throw new PackError('invalid generator recipe');
    }
    return { recipe, info: recipe.type };
  },
  maps(o, { validate, ref }) {
    const image = ref(o.image);
    if (!image) throw new PackError('no map image');
    const d = obj(o.data) ?? {};
    const tokens = (Array.isArray(d.tokens) ? d.tokens.slice(0, 200) : []).filter(obj).map((t) => ({ ...t, image: t.image ? ref(t.image) : null }));
    const dim = (v) => (Number.isInteger(v) && v >= 0 && v <= 30000 ? v : 0);
    // Deep cleaning of grid / walls / tokens happens in the map library (it owns that format).
    const data = { grid: obj(d.grid) ?? {}, walls: Array.isArray(d.walls) ? d.walls.slice(0, 2000) : [], lighting: obj(d.lighting), tokens };
    return {
      folder: cleanText(validate, o.folder, 40),
      tags: cleanTags(validate, o.tags),
      notes: cleanText(validate, o.notes, 2000, { multiline: true }),
      w: dim(o.w),
      h: dim(o.h),
      image,
      thumb: o.thumb ? ref(o.thumb) : null,
      data,
      info: `${data.walls.length} walls${tokens.length ? `, ${tokens.length} tokens` : ''}`,
    };
  },
  prefabs(o, { validate, ref, warn, name }) {
    const prefab = cleanPrefab(o.prefab, { validate, warn: (m) => warn(`prefab "${name}": ${m}`), image: (r) => ref(r) });
    if (isEmptyPrefab(prefab)) throw new PackError('empty prefab');
    return {
      folder: cleanText(validate, o.folder, 40),
      tags: cleanTags(validate, o.tags),
      notes: cleanText(validate, o.notes, 2000, { multiline: true }),
      prefab,
      info: [prefab.tokens.length && `${prefab.tokens.length} tokens`, prefab.walls.length && `${prefab.walls.length} walls`, prefab.drawings.length && `${prefab.drawings.length} drawings`]
        .filter(Boolean).join(', ') || 'notes and templates',
    };
  },
};

/** Write a pack. items: { [kind]: [packItem] } (already pack-shaped), files: Map(ref -> Buffer). */
export function buildPack({ meta, items, files }) {
  const contents = {};
  const entries = [];
  for (const kind of KINDS) {
    const list = (items[kind] ?? []).map(({ info, ...rest }) => rest);
    if (!list.length) continue;
    contents[kind] = list.length;
    entries.push({ name: `data/${kind}.json`, data: Buffer.from(JSON.stringify({ items: list })) });
  }
  if (!entries.length) throw new PackError('Choose at least one thing to put in the pack');
  const manifest = {
    format: PACK_FORMAT,
    formatVersion: PACK_FORMAT_VERSION,
    app: APP_VERSION,
    id: meta.id ?? crypto.randomBytes(12).toString('base64url'),
    title: meta.title,
    version: meta.version,
    description: meta.description,
    author: meta.author,
    license: meta.license,
    attribution: meta.attribution,
    srd: meta.srd,
    srdAttribution: meta.srdAttribution,
    createdAt: Date.now(),
    contents,
    files: Object.fromEntries([...files].map(([ref, buf]) => [ref, { bytes: buf.length }])),
  };
  return writeZip([
    { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2)) },
    ...entries,
    ...[...files].map(([ref, buf]) => ({ name: ref, data: buf, store: true })),
  ]);
}

/**
 * Read an untrusted pack. Returns { meta, items: { [kind]: cleaned[] }, file(ref, maxBytes) -> Buffer | null, warnings }.
 * Throws PackError for anything that makes the whole pack unusable.
 */
export function readPack(buffer, { validate, UserError, srdAttribution }) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) throw new PackError('Not a Rollhaven content pack');
  if (buffer.length > PACK_LIMITS.archiveBytes) throw new PackError('The pack is too large');
  // Magic bytes: a ZIP local file header (or an empty archive) must come first.
  const sig = buffer.readUInt32LE(0);
  if (sig !== 0x04034b50 && sig !== 0x06054b50) throw new PackError('Not a Rollhaven content pack (not a ZIP file)');
  let zip;
  try {
    zip = readZip(buffer, { maxEntries: PACK_LIMITS.entries, maxTotalBytes: PACK_LIMITS.unpackedBytes });
  } catch (err) {
    if (err instanceof ZipError) throw new PackError(`Not a valid pack: ${err.message}`);
    throw err;
  }
  const json = (name, max) => {
    try {
      return JSON.parse(zip.read(name, max).toString('utf8'));
    } catch (err) {
      throw new PackError(err instanceof ZipError ? err.message : `The pack is damaged (${name} is not valid JSON)`);
    }
  };
  if (!zip.has('manifest.json')) throw new PackError('Not a Rollhaven content pack (no manifest)');
  const manifest = obj(json('manifest.json', PACK_LIMITS.manifestBytes));
  if (!manifest || manifest.format !== PACK_FORMAT) throw new PackError('Not a Rollhaven content pack');
  if (!Number.isInteger(manifest.formatVersion) || manifest.formatVersion < 1) throw new PackError('The pack has an invalid format version');
  if (manifest.formatVersion > PACK_FORMAT_VERSION) throw new PackError('This pack was made by a newer version of Rollhaven');
  let meta;
  try {
    meta = cleanMeta(validate, manifest, { srdAttribution });
  } catch (err) {
    throw new PackError(err.message);
  }
  meta.id = typeof manifest.id === 'string' && KEY_RE.test(manifest.id) ? manifest.id : null;
  meta.createdAt = Number.isFinite(manifest.createdAt) && manifest.createdAt > 0 ? manifest.createdAt : null;

  const warnings = [];
  const warn = (m) => warnings.length < PACK_LIMITS.warnings && warnings.push(String(m).slice(0, 300));
  const ref = (r) => {
    if (typeof r !== 'string' || !REF_RE.test(r) || !zip.has(r)) {
      warn('a file reference in the pack is missing or invalid');
      return null;
    }
    return r;
  };
  const items = {};
  for (const kind of KINDS) {
    const name = `data/${kind}.json`;
    if (!zip.has(name)) continue;
    const doc = obj(json(name, PACK_LIMITS.kindBytes));
    items[kind] = cleanItems(kind, doc?.items, { validate, UserError, warn, ref });
  }
  for (const n of zip.names) {
    if (n !== 'manifest.json' && !REF_RE.test(n) && !/^data\/[a-z]+\.json$/.test(n)) warn(`unknown file "${n.slice(0, 60)}" was ignored`);
  }
  if (!Object.values(items).some((l) => l.length)) throw new PackError('The pack contains nothing this version of Rollhaven can import');

  /** A file's bytes: hash must match its name and the magic bytes must be an image. */
  function file(r, maxBytes) {
    if (typeof r !== 'string' || !REF_RE.test(r) || !zip.has(r)) return null;
    let buf;
    try {
      buf = zip.read(r, maxBytes);
    } catch (err) {
      warn(err instanceof ZipError ? err.message : `could not read ${r}`);
      return null;
    }
    const kind = sniffImage(buf);
    if (sha(buf).slice(0, 32) !== r.slice(6, 38) || !kind || kind.ext !== r.split('.').pop()) {
      warn(`a file in the pack is damaged or not an image and was skipped (${r})`);
      return null;
    }
    return buf;
  }
  return { meta, items, file, warnings, warn };
}
