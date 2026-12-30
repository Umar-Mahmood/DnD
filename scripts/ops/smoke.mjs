#!/usr/bin/env node
// F-065: post-deploy smoke test. No dependencies (Node's built-in fetch and
// WebSocket speak the socket.io v4 wire format directly), so it runs from the
// production image, the server itself, or your laptop:
//
//   npm run smoke -- https://play.example.com
//   docker compose exec app node scripts/ops/smoke.mjs http://127.0.0.1:3000
//
// Checks /healthz, /readyz, /api/health, then over a real WebSocket: creates a
// demo room (deleted by the server after 24 h), joins as its GM, rolls dice and
// sends a chat message. Through a proxy it also checks HTTPS-only headers.
// Exit 0 = all good.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export async function smoke(base, { log = console, timeoutMs = 10_000 } = {}) {
  const url = new URL(base);
  const results = [];
  const step = (name, ok, detail = '') => {
    results.push({ name, ok, detail });
    log.info?.(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`);
    if (!ok) throw new Error(`${name} failed${detail ? `: ${detail}` : ''}`);
  };
  const get = (p) => fetch(new URL(p, url), { signal: AbortSignal.timeout(timeoutMs) });

  step('GET /healthz', (await get('/healthz')).status === 200);
  step('GET /readyz', (await get('/readyz')).status === 200);
  const healthRes = await get('/api/health');
  const health = await healthRes.json();
  step('GET /api/health', healthRes.status === 200 && health.status === 'ok', `${health.status}, v${health.version}, ${health.modules?.length} modules${health.failed?.length ? `, FAILED: ${health.failed.join(',')}` : ''}`);
  if (url.protocol === 'https:') {
    // HSTS is only sent when the app sees the request as HTTPS, i.e. the proxy
    // is trusted (TRUST_PROXY) and forwards X-Forwarded-Proto. Cookies get
    // `Secure` by the same rule.
    step('HTTPS seen by the app (HSTS header)', !!healthRes.headers.get('strict-transport-security'), 'if this fails, check TRUST_PROXY and X-Forwarded-Proto');
  }
  step('security headers (CSP, nosniff)', !!healthRes.headers.get('content-security-policy') && healthRes.headers.get('x-content-type-options') === 'nosniff');

  const demoRes = await fetch(new URL('/api/onboarding/demo', url), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: url.origin },
    body: JSON.stringify({ playerName: 'Smoke test' }),
    signal: AbortSignal.timeout(timeoutMs * 3),
  });
  const demo = await demoRes.json().catch(() => ({}));
  step('POST /api/onboarding/demo', demoRes.status === 201 && !!demo.key, demoRes.status === 201 ? demo.room.code : `${demoRes.status} ${demo.error ?? ''}`);

  const sock = await connectSocket(url, timeoutMs);
  try {
    step('WebSocket upgrade + socket.io connect', true, sock.transport);
    const join = await sock.request('room:join', { code: demo.room.code, name: 'Smoke test', key: demo.key });
    step('room:join', join?.ok === true, join?.error ?? `as ${join?.me?.role}`);
    const roll = await sock.request('dice:roll', { expression: '1d20+5', label: 'smoke' });
    step('dice:roll', roll?.ok === true, roll?.error ?? '');
    const chat = await sock.request('chat:send', { text: 'Smoke test passed.' });
    step('chat:send', chat?.ok === true, chat?.error ?? '');
  } finally {
    sock.close();
  }
  return results;
}

/** Minimal socket.io v4 client over Node's WebSocket (Engine.IO v4, default namespace). */
function connectSocket(url, timeoutMs) {
  const wsUrl = new URL('/socket.io/?EIO=4&transport=websocket', url);
  wsUrl.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const pending = new Map();
    let nextId = 1;
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error('WebSocket: no socket.io connect within the timeout (is the proxy forwarding Upgrade?)'));
    }, timeoutMs);
    const api = {
      transport: 'websocket',
      request(event, data) {
        const id = nextId++;
        ws.send(`42${id}${JSON.stringify([event, data])}`);
        return new Promise((res, rej) => {
          const t = setTimeout(() => rej(new Error(`${event}: no answer`)), timeoutMs);
          pending.set(id, (v) => (clearTimeout(t), res(v)));
        });
      },
      close: () => ws.close(),
    };
    ws.addEventListener('error', (e) => {
      clearTimeout(timer);
      reject(new Error(`WebSocket error: ${e.message ?? 'connection failed'}`));
    });
    ws.addEventListener('message', ({ data }) => {
      const msg = String(data);
      if (msg === '2') return ws.send('3'); // ping -> pong
      if (msg.startsWith('0')) return ws.send('40'); // engine open -> connect namespace
      if (msg.startsWith('40')) {
        clearTimeout(timer);
        return resolve(api);
      }
      if (msg.startsWith('44')) {
        clearTimeout(timer);
        return reject(new Error(`socket.io refused the connection: ${msg.slice(2)}`));
      }
      const ack = /^43(\d+)(.*)$/s.exec(msg);
      if (ack) {
        const fn = pending.get(Number(ack[1]));
        pending.delete(Number(ack[1]));
        fn?.(JSON.parse(ack[2])[0]);
      }
    });
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const base = process.argv[2] || `http://127.0.0.1:${process.env.PORT || 3000}`;
  smoke(base, { log: { info: (m) => console.log(m) } }).then(
    () => {
      console.log(`smoke test passed against ${base}`);
      process.exit(0);
    },
    (err) => {
      console.error(`smoke test FAILED against ${base}: ${err.message}`);
      process.exit(1);
    }
  );
}
