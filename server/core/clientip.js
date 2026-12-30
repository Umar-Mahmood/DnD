import net from 'node:net';

// F-065: which hops may tell us the client address (X-Forwarded-For).
//
// One rule for HTTP and sockets: Express's `trust proxy` setting. HTTP uses it
// through `req.ip`; sockets use `clientAddress()` below with the same compiled
// function (`app.get('trust proxy fn')`), so a ban or per-IP cap can never be
// dodged on one path and not the other.

const NAMED = new Set(['loopback', 'linklocal', 'uniquelocal']);

/**
 * Parse the TRUST_PROXY env var into an Express `trust proxy` value.
 *
 *   unset / ''            'loopback' (a reverse proxy on the same host)
 *   false|off|none|no|0   false: never trust X-Forwarded-For (direct exposure)
 *   true|all              true: trust every hop (only behind a proxy that
 *                         strips client-sent X-Forwarded-For; avoid)
 *   N (1-9)               trust the N closest hops
 *   list                  comma-separated names (loopback, linklocal,
 *                         uniquelocal), IPs or CIDRs, e.g.
 *                         'loopback, uniquelocal' (Docker) or '10.0.0.5, ::1'
 *
 * Throws on anything else, so a typo fails at startup instead of silently
 * trusting the wrong hops.
 */
export function parseTrustProxy(raw) {
  if (raw === undefined || raw === null) return 'loopback';
  if (typeof raw === 'boolean' || typeof raw === 'number') return raw;
  const s = String(raw).trim();
  if (!s) return 'loopback';
  if (/^(false|off|none|no|0)$/i.test(s)) return false;
  if (/^(true|all)$/i.test(s)) return true;
  if (/^[1-9]$/.test(s)) return Number(s);
  const parts = s.split(',').map((p) => p.trim()).filter(Boolean);
  for (const p of parts) {
    if (NAMED.has(p)) continue;
    const [addr, bits, extra] = p.split('/');
    const kind = net.isIP(addr);
    const ok = kind && extra === undefined && (bits === undefined || (/^\d{1,3}$/.test(bits) && Number(bits) <= (kind === 4 ? 32 : 128)));
    if (!ok) throw new Error(`TRUST_PROXY: "${p}" is not loopback, linklocal, uniquelocal, an IP or a CIDR`);
  }
  return parts.join(',');
}

/**
 * The client address for a connection, the way Express computes `req.ip`:
 * walk from the socket peer through X-Forwarded-For **right to left** and stop
 * at the first hop that is not trusted. The left-most entry is whatever the
 * client typed, so it is only used when every hop after it is trusted.
 *
 * @param {string} remote             the TCP peer (socket.handshake.address)
 * @param {string|string[]} [forwarded] the X-Forwarded-For header
 * @param {(addr: string, i: number) => boolean} trust  `app.get('trust proxy fn')`
 */
export function clientAddress(remote, forwarded, trust) {
  if (!remote) return remote;
  const header = Array.isArray(forwarded) ? forwarded.join(',') : typeof forwarded === 'string' ? forwarded : '';
  const hops = [remote, ...header.split(',').map((h) => h.trim()).filter(Boolean).reverse()];
  for (let i = 0; i < hops.length - 1; i++) {
    if (!trust(hops[i], i)) return hops[i];
  }
  return hops[hops.length - 1];
}
