// Credential primitives for F-013 accounts. Everything here is node:crypto,
// no dependencies:
//  - passwords: scrypt with a per-user random salt, verified in constant time
//  - session tokens / recovery codes: high-entropy randoms, stored as SHA-256
//  - player keys bound to an account: AES-256-GCM with a server secret, so the
//    account can hand its seat key to a new device (core only keeps a hash of
//    the key, which cannot be turned back into a key)
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const scryptAsync = promisify(crypto.scrypt);

// N=2^15, r=8: ~32 MiB and ~50-100 ms per hash on a server core. maxmem must
// be raised above Node's 32 MiB default for these parameters.
export const SCRYPT = { N: 32768, r: 8, p: 1, keylen: 32 };
const maxmem = (N, r) => 128 * N * r * 2;

/** Hash a password: `scrypt$N$r$p$salt$hash` (salt and hash base64url). */
export async function hashPassword(password, params = SCRYPT) {
  const salt = crypto.randomBytes(16);
  const { N, r, p, keylen } = params;
  const hash = await scryptAsync(String(password).normalize('NFKC'), salt, keylen, { N, r, p, maxmem: maxmem(N, r) });
  return `scrypt$${N}$${r}$${p}$${salt.toString('base64url')}$${hash.toString('base64url')}`;
}

/** Constant-time check of a password against a stored hash. Never throws on bad input. */
export async function verifyPassword(password, stored) {
  const parts = typeof stored === 'string' ? stored.split('$') : [];
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, saltB64, hashB64] = parts;
  const N = Number(n);
  const R = Number(r);
  const P = Number(p);
  // Only accept sane parameters, so a tampered row cannot make us burn the CPU.
  if (![N, R, P].every(Number.isInteger) || N < 1024 || N > 1 << 20 || R < 1 || R > 32 || P < 1 || P > 4) return false;
  const expected = Buffer.from(hashB64, 'base64url');
  if (expected.length < 16 || expected.length > 64) return false;
  const actual = await scryptAsync(String(password).normalize('NFKC'), Buffer.from(saltB64, 'base64url'), expected.length, { N, r: R, p: P, maxmem: maxmem(N, R) });
  return crypto.timingSafeEqual(actual, expected);
}

/** Does a stored hash use weaker parameters than today's? (re-hash on next login) */
export function needsRehash(stored, params = SCRYPT) {
  const parts = String(stored).split('$');
  return parts.length !== 6 || Number(parts[1]) < params.N || Number(parts[2]) < params.r;
}

export const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');

/** Constant-time string equality (different lengths compare unequal, still in constant time per length). */
export function safeEqual(a, b) {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  if (x.length !== y.length) {
    crypto.timingSafeEqual(x, x); // keep the work comparable
    return false;
  }
  return crypto.timingSafeEqual(x, y);
}

// Recovery codes: 10 characters from a 31-symbol alphabet without look-alikes
// (i, l, o, 0, 1), about 49 bits, shown as "abcde-fghjk". Login rate limits and
// lockout apply to them too. Stored only as SHA-256 of account id + code.
const RECOVERY_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

export function newRecoveryCode() {
  let s = '';
  for (let i = 0; i < 10; i++) s += RECOVERY_ALPHABET[crypto.randomInt(RECOVERY_ALPHABET.length)];
  return `${s.slice(0, 5)}-${s.slice(5)}`;
}
export const normaliseRecoveryCode = (code) => String(code ?? '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 20);
export const hashRecoveryCode = (accountId, code) => sha256(`${accountId}:${normaliseRecoveryCode(code)}`);

/**
 * The server secret (32+ bytes): ACCOUNTS_SECRET (hex or base64), else
 * `<dataDir>/accounts/secret.key`, created on first start with mode 0600.
 * Two sub-keys are derived with HKDF: one encrypts seat keys, one signs CSRF tokens.
 */
export function loadSecret(dataDir, env = process.env) {
  let master = null;
  const fromEnv = env.ACCOUNTS_SECRET;
  if (fromEnv) {
    master = /^[0-9a-f]{64,}$/i.test(fromEnv) ? Buffer.from(fromEnv, 'hex') : Buffer.from(fromEnv, 'base64');
    if (master.length < 32) throw new Error('ACCOUNTS_SECRET must be at least 32 bytes (64 hex characters)');
  } else {
    const dir = path.join(dataDir, 'accounts');
    const file = path.join(dir, 'secret.key');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      master = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex');
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    if (!master || master.length < 32) {
      master = crypto.randomBytes(32);
      fs.writeFileSync(file, master.toString('hex'), { mode: 0o600, flag: 'w' });
    }
  }
  const derive = (info) => Buffer.from(crypto.hkdfSync('sha256', master, Buffer.alloc(0), info, 32));
  return { encKey: derive('rollhaven/accounts/seat-keys'), csrfKey: derive('rollhaven/accounts/csrf') };
}

/** Encrypt a seat key; `aad` binds the ciphertext to its row (room + player). */
export function sealKey(encKey, plain, aad) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', encKey, iv);
  c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return `v1.${Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64url')}`;
}

/** Decrypt a sealed seat key, or null (wrong secret, tampered row, other row's ciphertext). */
export function openKey(encKey, sealed, aad) {
  try {
    if (typeof sealed !== 'string' || !sealed.startsWith('v1.')) return null;
    const buf = Buffer.from(sealed.slice(3), 'base64url');
    if (buf.length < 29) return null;
    const d = crypto.createDecipheriv('aes-256-gcm', encKey, buf.subarray(0, 12));
    d.setAAD(Buffer.from(aad));
    d.setAuthTag(buf.subarray(12, 28));
    return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8');
  } catch {
    return null;
  }
}

export const csrfFor = (csrfKey, sessionId) => crypto.createHmac('sha256', csrfKey).update(`csrf:${sessionId}`).digest('base64url');
