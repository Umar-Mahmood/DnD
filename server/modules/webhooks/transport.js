// One outbound webhook POST (F-059): node:http(s) with a hard timeout, a
// response size cap, no redirects (http.request never follows them) and the
// private-address DNS guard. Returns { status, retryAfterMs, resetAfterMs, remaining }
// or throws on network errors / timeouts.
import http from 'node:http';
import https from 'node:https';
import { safeLookup } from './url.js';

const MAX_RESPONSE = 16 * 1024;

const secondsToMs = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.ceil(n * 1000) : null;
};

/**
 * @param {string} url      validated webhook URL
 * @param {object} payload  JSON body
 * @param {{ timeoutMs: number, trusted: boolean }} opts  trusted = test origin (skips the DNS guard)
 */
export function postJson(url, payload, { timeoutMs = 8000, trusted = false } = {}) {
  const body = Buffer.from(JSON.stringify(payload));
  const u = new URL(url);
  const lib = u.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (fn, v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn(v);
    };
    const req = lib.request(
      {
        protocol: u.protocol,
        hostname: u.hostname.replace(/^\[|\]$/g, ''),
        port: u.port || undefined,
        path: u.pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': body.length,
          'User-Agent': 'Rollhaven-Webhooks/1.0',
        },
        ...(trusted ? {} : { lookup: safeLookup }),
        agent: false,
      },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size <= MAX_RESPONSE) chunks.push(c);
          else res.destroy();
        });
        const end = () => {
          let json = null;
          try {
            json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            /* Discord answers 204 with no body */
          }
          const h = res.headers;
          // 429: body { retry_after: seconds (float), global } wins over the header.
          const retryAfterMs = res.statusCode === 429 ? secondsToMs(json?.retry_after) ?? secondsToMs(h['retry-after']) ?? secondsToMs(h['x-ratelimit-reset-after']) ?? 5000 : null;
          finish(resolve, {
            status: res.statusCode,
            retryAfterMs,
            resetAfterMs: secondsToMs(h['x-ratelimit-reset-after']),
            remaining: h['x-ratelimit-remaining'] === undefined ? null : Number(h['x-ratelimit-remaining']),
            global: !!json?.global,
          });
        };
        res.on('end', end);
        res.on('close', end);
        res.on('error', (err) => finish(reject, err));
      }
    );
    const timer = setTimeout(() => {
      req.destroy(Object.assign(new Error('Timed out'), { code: 'ETIMEDOUT' }));
    }, timeoutMs);
    req.on('error', (err) => finish(reject, err));
    req.end(body);
  });
}
