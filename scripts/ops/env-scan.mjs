#!/usr/bin/env node
// F-065: find every environment variable the server (and the ops scripts) read.
//
// Used by test/deploy.test.js to fail when a variable is read but missing from
// docs/ENV.md or .env.example, or documented but no longer read.
//
//   node scripts/ops/env-scan.mjs          list variables with the files that read them
//   node scripts/ops/env-scan.mjs --check  exit 1 if docs/ENV.md or .env.example are out of date
//
// Recognised forms (keep new code to these, or the scan fails loudly):
//   process.env.NAME   process.env['NAME']   env.NAME / env['NAME'] (env = process.env)
//   const { NAME } = process.env
//   envNum('NAME', ...) / envInt(...) / envMb(...)  any helper named env<Upper>...
// A dynamic read (`process.env[name]`, `env[name]`) is only allowed inside such
// an env<Upper>... helper; anywhere else it is reported as unscannable.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const SCAN_DIRS = ['server', 'scripts/ops'];
/** Read by docker-compose.yml / the Caddyfile, not by the code: documented, never "stale". */
export const DEPLOY_ONLY = new Set(['DOMAIN', 'ACME_EMAIL']);

const NAME = '[A-Z][A-Z0-9_]*';
const PATTERNS = [
  new RegExp(`process\\.env\\??\\.(${NAME})\\b`, 'g'),
  new RegExp(`process\\.env\\[\\s*['"\`](${NAME})['"\`]\\s*\\]`, 'g'),
  new RegExp(`\\benv\\??\\.(${NAME})\\b`, 'g'),
  new RegExp(`\\benv\\[\\s*['"\`](${NAME})['"\`]\\s*\\]`, 'g'),
  new RegExp(`\\benv[A-Z]\\w*\\(\\s*['"\`](${NAME})['"\`]`, 'g'),
];
const DESTRUCTURE = /\{([^}]*)\}\s*=\s*process\.env\b/g;
const DYNAMIC = /(?:process\.env|\benv)\[\s*(?!['"`])/g;
const HELPER = /(?:const|let|function)\s+env[A-Z]\w*/;

function* walk(dir) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== 'node_modules') yield* walk(p);
    } else if (/\.(c|m)?js$/.test(e.name)) yield p;
  }
}

const stripComments = (src) =>
  src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"`\\])\/\/.*$/gm, (m, pre) => pre + ' '.repeat(m.length - pre.length));

/**
 * @returns {{ vars: Map<string, Set<string>>, unscannable: string[] }}
 *   vars: NAME -> files (relative to the repo root) that read it
 */
export function scanEnv(root = ROOT, dirs = SCAN_DIRS) {
  const vars = new Map();
  const unscannable = [];
  const add = (name, file) => {
    if (!vars.has(name)) vars.set(name, new Set());
    vars.get(name).add(file);
  };
  for (const dir of dirs) {
    for (const file of walk(path.join(root, dir))) {
      const rel = path.relative(root, file).split(path.sep).join('/');
      if (rel === 'scripts/ops/env-scan.mjs') continue; // this file's docs mention the patterns
      const src = stripComments(fs.readFileSync(file, 'utf8'));
      for (const re of PATTERNS) for (const m of src.matchAll(re)) add(m[1], rel);
      for (const m of src.matchAll(DESTRUCTURE)) {
        for (const part of m[1].split(',')) {
          const key = part.split(':')[0].split('=')[0].trim();
          if (new RegExp(`^${NAME}$`).test(key)) add(key, rel);
        }
      }
      const lines = src.split('\n');
      for (const m of src.matchAll(DYNAMIC)) {
        const line = src.slice(0, m.index).split('\n').length - 1;
        const near = lines.slice(Math.max(0, line - 3), line + 1).join('\n');
        if (!HELPER.test(near)) unscannable.push(`${rel}:${line + 1}`);
      }
    }
  }
  return { vars, unscannable };
}

/** Variable names documented in docs/ENV.md: table rows that start with | `NAME` |. */
export function documentedInEnvMd(text) {
  return new Set([...text.matchAll(/^\|\s*`([A-Z][A-Z0-9_]*)`\s*\|/gm)].map((m) => m[1]));
}

/** Variable names in .env.example, set or commented out: `NAME=` or `# NAME=`. */
export function documentedInEnvExample(text) {
  return new Set([...text.matchAll(/^#?\s*([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]));
}

export function checkDocs(root = ROOT) {
  const { vars, unscannable } = scanEnv(root);
  const md = documentedInEnvMd(fs.readFileSync(path.join(root, 'docs', 'ENV.md'), 'utf8'));
  const ex = documentedInEnvExample(fs.readFileSync(path.join(root, '.env.example'), 'utf8'));
  const used = [...vars.keys()].sort();
  return {
    used,
    unscannable,
    missingFromEnvMd: used.filter((v) => !md.has(v)),
    missingFromExample: used.filter((v) => !ex.has(v)),
    staleInEnvMd: [...md].filter((v) => !vars.has(v) && !DEPLOY_ONLY.has(v)).sort(),
    staleInExample: [...ex].filter((v) => !vars.has(v) && !DEPLOY_ONLY.has(v)).sort(),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--check')) {
    const r = checkDocs();
    const problems = Object.entries(r).filter(([k, v]) => k !== 'used' && v.length);
    for (const [k, v] of problems) console.error(`${k}: ${v.join(', ')}`);
    if (problems.length) process.exit(1);
    console.log(`ok: ${r.used.length} variables documented`);
  } else {
    const { vars, unscannable } = scanEnv();
    for (const [name, files] of [...vars].sort(([a], [b]) => a.localeCompare(b))) console.log(`${name.padEnd(30)} ${[...files].join(', ')}`);
    if (unscannable.length) console.error(`unscannable dynamic reads: ${unscannable.join(', ')}`);
  }
}
