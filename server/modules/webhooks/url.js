// Discord webhook URL validation, masking, at-rest sealing and the SSRF guard
// for outbound requests (F-059). Pure helpers, no module state.
//
// Only https://discord.com/api/webhooks/<id>/<token> (or discordapp.com) is
// accepted: no other host, port, credentials, query or fragment. Tests may
// allow ONE extra loopback origin through WEBHOOKS_TEST_ORIGIN (env only).
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import dns from 'node:dns';
import { UserError } from '../../core/errors.js';
import { sealKey, openKey } from '../accounts/secrets.js';

export const DISCORD_HOSTS = new Set(['discord.com', 'discordapp.com']);
// Snowflake ids are 17-20 digits today; tokens are ~68 url-safe characters.
const PATH_RE = /^\/api\/webhooks\/(\d{15,22})\/([A-Za-z0-9_-]{30,120})$/;
const MAX_URL = 300;
const BAD = 'That is not a Discord webhook URL. In Discord: Channel settings → Integrations → Webhooks → Copy Webhook URL.';

/**
 * The extra origin tests may use (a local mock server), from env only.
 * Must be http(s)://127.0.0.1|localhost|[::1]:<port>; anything else is ignored.
 */
export function testOriginFrom(env = process.env) {
  const raw = env.WEBHOOKS_TEST_ORIGIN;
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (!['http:', 'https:'].includes(u.protocol)) return null;
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) return null;
    return u.origin;
  } catch {
    return null;
  }
}

/**
 * Validate a pasted webhook URL. Returns { url (canonical), id, token, test }.
 * Throws a UserError for anything else.
 */
export function parseWebhookUrl(input, { testOrigin = null } = {}) {
  if (typeof input !== 'string') throw new UserError(BAD);
  const raw = input.trim();
  if (!raw || raw.length > MAX_URL || /[\s\u0000-\u001f\u007f\\]/.test(raw)) throw new UserError(BAD);
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new UserError(BAD);
  }
  if (u.username || u.password || u.search || u.hash || raw.includes('?') || raw.includes('#') || raw.includes('@')) throw new UserError(BAD);
  const test = !!testOrigin && u.origin === testOrigin;
  if (!test) {
    if (u.protocol !== 'https:') throw new UserError('Webhook URLs must start with https://');
    if (!DISCORD_HOSTS.has(u.hostname) || u.port !== '') throw new UserError(BAD);
  }
  const m = PATH_RE.exec(u.pathname);
  if (!m) throw new UserError(BAD);
  const [, id, token] = m;
  return { url: test ? `${u.origin}${u.pathname}` : `https://discord.com/api/webhooks/${id}/${token}`, id, token, test };
}

/** What clients see of a saved webhook: never the token. */
export function maskWebhook(id) {
  const s = String(id ?? '');
  const shown = s.length > 8 ? `${s.slice(0, 4)}…${s.slice(-4)}` : '…';
  return `https://discord.com/api/webhooks/${shown}/••••••••`;
}

// ------------------------------------------------------------------ at rest

/**
 * The webhook sealing key: WEBHOOKS_SECRET (hex or base64, 32+ bytes), else
 * `<dataDir>/webhooks/secret.key` (created with mode 0600). Separate from the
 * accounts secret so neither can be used to open the other's data.
 */
export function loadWebhookKey(dataDir, env = process.env) {
  let master = null;
  if (env.WEBHOOKS_SECRET) {
    const v = env.WEBHOOKS_SECRET;
    master = /^[0-9a-f]{64,}$/i.test(v) ? Buffer.from(v, 'hex') : Buffer.from(v, 'base64');
    if (master.length < 32) throw new Error('WEBHOOKS_SECRET must be at least 32 bytes (64 hex characters)');
  } else {
    const dir = path.join(dataDir, 'webhooks');
    const file = path.join(dir, 'secret.key');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      master = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex');
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    if (!master || master.length < 32) {
      master = crypto.randomBytes(32);
      fs.writeFileSync(file, master.toString('hex'), { mode: 0o600 });
    }
  }
  return Buffer.from(crypto.hkdfSync('sha256', master, Buffer.alloc(0), 'rollhaven/webhooks/url', 32));
}

const aad = (code) => `rollhaven/webhooks/${code}`;
/** AES-256-GCM, bound to the room (a row copied to another room does not open). */
export const sealUrl = (key, code, url) => sealKey(key, url, aad(code));
export const openUrl = (key, code, sealed) => openKey(key, sealed, aad(code));

// ------------------------------------------------------------------ SSRF guard

/** Loopback, private, link-local, CGNAT, multicast, reserved and mapped addresses. */
export function isPrivateAddress(ip) {
  const v = net.isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split('.').map(Number);
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19))
    );
  }
  if (v === 6) {
    const s = ip.toLowerCase();
    if (s === '::' || s === '::1') return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
    if (mapped) return isPrivateAddress(mapped[1]);
    return /^(fc|fd|fe[89ab]|ff)/.test(s) || s.startsWith('64:ff9b:') || s.startsWith('2001:db8');
  }
  return true; // not an IP at all: refuse
}

/**
 * dns.lookup replacement for http(s).request that refuses private addresses,
 * so even a poisoned resolver cannot point discord.com at the LAN.
 */
export function safeLookup(hostname, options, callback) {
  const cb = typeof options === 'function' ? options : callback;
  const opts = typeof options === 'object' && options ? options : {};
  dns.lookup(hostname, { ...opts, all: true }, (err, addresses) => {
    if (err) return cb(err);
    const list = Array.isArray(addresses) ? addresses : [{ address: addresses, family: net.isIP(addresses) }];
    const ok = list.filter((a) => !isPrivateAddress(a.address));
    if (!ok.length) return cb(Object.assign(new Error(`Refusing to connect to a private address for ${hostname}`), { code: 'EPRIVATE' }));
    if (opts.all) return cb(null, ok);
    cb(null, ok[0].address, ok[0].family);
  });
}
