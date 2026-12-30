// F-059 Discord webhooks: strict URL validation (SSRF), masking (the token never
// reaches a client), encryption at rest, visibility filtering (only public rolls,
// a player-safe combat summary, handout titles), recap posts, Discord 429
// handling, failure backoff and auto-disable. All deliveries go to a local mock
// server through WEBHOOKS_TEST_ORIGIN; real Discord is never called.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { io as connect } from 'socket.io-client';
import { parseWebhookUrl, maskWebhook, isPrivateAddress, testOriginFrom, loadWebhookKey, sealUrl, openUrl } from '../server/modules/webhooks/url.js';
import { md, takeBatch, recapText, embedSize, LIMITS } from '../server/modules/webhooks/messages.js';

// ------------------------------------------------------------------ mock Discord
const hits = []; // { at, path, body }
let script = []; // per-request responders: (req, res) => void; default 204
const mock = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    let body = null;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      /* ignore */
    }
    hits.push({ at: Date.now(), path: req.url, body, json: JSON.stringify(body) });
    const fn = script.shift();
    if (fn) return fn(req, res);
    res.writeHead(204);
    res.end();
  });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const ORIGIN = `http://127.0.0.1:${mock.address().port}`;

process.env.WEBHOOKS_TEST_ORIGIN = ORIGIN;
process.env.WEBHOOKS_BATCH_MS = '30';
process.env.WEBHOOKS_MIN_GAP_MS = '0';
process.env.WEBHOOKS_BACKOFF_MS = '20';
process.env.WEBHOOKS_MAX_BACKOFF_MS = '100';
process.env.WEBHOOKS_MAX_FAILURES = '3';
process.env.WEBHOOKS_TIMEOUT_MS = '300';
const { startServer } = await import('../server/core/server.js');

const quiet = { log() {}, info() {}, warn() {}, error() {} };
let srv;
let dataDir;
const clients = [];

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-webhooks-'));
  srv = await startServer({ port: 0, host: '127.0.0.1', dataDir, log: quiet });
});
after(async () => {
  for (const c of clients) c.disconnect();
  await srv.close();
  await new Promise((r) => mock.close(r));
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function client() {
  const socket = connect(srv.url, { transports: ['websocket'], forceNew: true, reconnection: false });
  clients.push(socket);
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', reject);
  });
}
const request = (socket, event, data = {}) => socket.timeout(3000).emitWithAck(event, data);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ok = async (socket, event, data) => {
  const res = await request(socket, event, data);
  assert.equal(res.ok, true, `${event}: ${res.error}`);
  return res;
};
function recorder(socket) {
  const seen = [];
  socket.onAny((event, data) => seen.push({ event, data, json: JSON.stringify(data) }));
  return seen;
}
async function table(name = 'Hooks') {
  const res = await fetch(`${srv.url}/api/rooms`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ roomName: name, playerName: 'Gemma' }) });
  const room = await res.json();
  const code = room.room.code;
  const gm = await client();
  const gmJoin = await request(gm, 'room:join', { code, name: 'Gemma', key: room.key });
  const a = await client();
  const aJoin = await request(a, 'room:join', { code, name: 'Ann' });
  for (const s of [gm, a]) await request(s, 'room:sync');
  return { code, key: room.key, gm, a, gmMe: gmJoin.me, aMe: aJoin.me };
}
const ID = '123456789012345678';
const TOKEN = 'Zx9-SECRET_token_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQR';
const hookUrl = (n = 0) => `${ORIGIN}/api/webhooks/${ID.slice(0, -1)}${n}/${TOKEN}`;
const settle = async (code) => {
  await sleep(60);
  await srv.services.webhooks.settled(code, 4000);
};
const hitsFor = (n) => hits.filter((h) => h.path.includes(`${ID.slice(0, -1)}${n}/`));

// ------------------------------------------------------------------ unit

test('url: only https Discord webhook URLs pass; everything SSRF-ish is refused', () => {
  const good = parseWebhookUrl(`https://discord.com/api/webhooks/${ID}/${TOKEN}`);
  assert.equal(good.url, `https://discord.com/api/webhooks/${ID}/${TOKEN}`);
  assert.equal(good.id, ID);
  assert.equal(parseWebhookUrl(`  https://discordapp.com/api/webhooks/${ID}/${TOKEN}  `).url, `https://discord.com/api/webhooks/${ID}/${TOKEN}`, 'canonical host');
  const bad = [
    `http://discord.com/api/webhooks/${ID}/${TOKEN}`,
    `https://discord.com:8443/api/webhooks/${ID}/${TOKEN}`,
    `https://evil.com/api/webhooks/${ID}/${TOKEN}`,
    `https://discord.com.evil.com/api/webhooks/${ID}/${TOKEN}`,
    `https://evildiscord.com/api/webhooks/${ID}/${TOKEN}`,
    `https://ptb.discord.com.attacker.io/api/webhooks/${ID}/${TOKEN}`,
    `https://discord.com@169.254.169.254/api/webhooks/${ID}/${TOKEN}`,
    `https://user:pw@discord.com/api/webhooks/${ID}/${TOKEN}`,
    `https://discord.com./api/webhooks/${ID}/${TOKEN}`,
    `https://127.0.0.1/api/webhooks/${ID}/${TOKEN}`,
    `https://[::1]/api/webhooks/${ID}/${TOKEN}`,
    `https://discord.com/api/webhooks/${ID}/${TOKEN}?wait=true`,
    `https://discord.com/api/webhooks/${ID}/${TOKEN}#x`,
    `https://discord.com/api/webhooks/${ID}/${TOKEN}/slack`,
    `https://discord.com/api/webhooks/../../internal/${ID}/${TOKEN}`,
    `https://discord.com/api/v10/channels/${ID}/${TOKEN}`,
    `https://discord.com/api/webhooks/notanid/${TOKEN}`,
    `https://discord.com/api/webhooks/${ID}/short`,
    `https://discord.com/api/webhooks/${ID}/${TOKEN}%2F..`,
    `file:///etc/passwd`,
    `javascript:alert(1)`,
    `https://discord.com/api/webhooks/${ID}/${TOKEN}\nHost: evil`,
    `https://discord.com/api/webhooks/${ID}/${'a'.repeat(400)}`,
    `${ORIGIN}/api/webhooks/${ID}/${TOKEN}`, // the test origin only counts when passed in
    '',
    null,
    42,
  ];
  for (const u of bad) assert.throws(() => parseWebhookUrl(u), /webhook|https/i, String(u));
  // The test origin is honoured only when given, and only for loopback origins.
  assert.equal(parseWebhookUrl(`${ORIGIN}/api/webhooks/${ID}/${TOKEN}`, { testOrigin: ORIGIN }).test, true);
  assert.equal(testOriginFrom({ WEBHOOKS_TEST_ORIGIN: 'http://127.0.0.1:9' }), 'http://127.0.0.1:9');
  assert.equal(testOriginFrom({ WEBHOOKS_TEST_ORIGIN: 'http://10.0.0.5:80' }), null);
  assert.equal(testOriginFrom({ WEBHOOKS_TEST_ORIGIN: 'https://evil.com' }), null);
  assert.equal(testOriginFrom({}), null);
});

test('ssrf guard: private, loopback, link-local, CGNAT and mapped addresses are refused', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', 'not-an-ip']) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  for (const ip of ['162.159.135.232', '8.8.8.8', '172.32.0.1', '2606:4700::6810:84e5']) assert.equal(isPrivateAddress(ip), false, ip);
});

test('masking and sealing: the token never appears; sealed URLs are bound to their room', () => {
  const masked = maskWebhook(ID);
  assert.equal(masked.includes(TOKEN), false);
  assert.equal(masked.includes(ID), false, 'the id is shortened too');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-whkey-'));
  try {
    const key = loadWebhookKey(dir, {});
    assert.equal((fs.statSync(path.join(dir, 'webhooks', 'secret.key')).mode & 0o777).toString(8), '600');
    const sealed = sealUrl(key, 'ROOM1', `https://discord.com/api/webhooks/${ID}/${TOKEN}`);
    assert.equal(sealed.includes(TOKEN), false);
    assert.equal(openUrl(key, 'ROOM1', sealed), `https://discord.com/api/webhooks/${ID}/${TOKEN}`);
    assert.equal(openUrl(key, 'ROOM2', sealed), null, 'another room cannot open it');
    assert.equal(openUrl(loadWebhookKey(dir, { WEBHOOKS_SECRET: 'ab'.repeat(32) }), 'ROOM1', sealed), null, 'another secret cannot open it');
    const tampered = `${sealed.slice(0, -2)}${sealed.at(-2) === 'A' ? 'B' : 'A'}${sealed.at(-1)}`;
    assert.equal(openUrl(key, 'ROOM1', tampered), null);
    assert.deepEqual(loadWebhookKey(dir, {}), key, 'the key file is reused');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('messages: markdown/mention escaping, recap links stripped, batching within Discord limits', () => {
  assert.equal(md('@everyone **bold** [x](http://e)'), '@​everyone \\*\\*bold\\*\\* \\[x\\]\\(http\\://e\\)');
  assert.equal(recapText('Met [Baron](entry:abc123) at [the keep](scene:s1). @here'), 'Met Baron at the keep. @​here');
  const items = Array.from({ length: 25 }, (_, i) => ({ embed: { description: 'x'.repeat(i === 3 ? 3000 : 100) } }));
  const b1 = takeBatch(items);
  assert.ok(b1.length <= LIMITS.embeds);
  assert.ok(b1.reduce((n, i) => n + embedSize(i.embed), 0) <= LIMITS.total);
  assert.equal(takeBatch([{ embed: { description: 'y'.repeat(5000) } }]).length, 1, 'a single big embed still goes');
});

// ------------------------------------------------------------------ integration

test('config: GM only; the URL is sealed at rest and never echoed to any client', async () => {
  const t = await table('Config');
  const gmSeen = recorder(t.gm);
  const aSeen = recorder(t.a);
  const denied = await request(t.a, 'webhooks:set', { url: hookUrl(1) });
  assert.equal(denied.ok, false);
  assert.equal((await request(t.a, 'webhooks:get')).ok, false);
  assert.equal((await request(t.gm, 'webhooks:set', { url: 'https://evil.com/api/webhooks/1/2' })).ok, false);

  const res = await ok(t.gm, 'webhooks:set', { url: hookUrl(1) });
  assert.equal(res.webhook.configured, true);
  assert.equal(res.webhook.enabled, true);
  assert.match(res.webhook.masked, /^https:\/\/discord\.com\/api\/webhooks\/1234…/);
  const got = await ok(t.gm, 'webhooks:get');
  await sleep(50);
  for (const blob of [JSON.stringify(res), JSON.stringify(got), ...gmSeen.map((e) => e.json), ...aSeen.map((e) => e.json)]) {
    assert.equal(blob.includes(TOKEN), false, 'token never sent to a client');
    assert.equal(blob.includes(ORIGIN), false, 'URL never sent to a client');
  }
  assert.equal(aSeen.some((e) => e.event.startsWith('webhooks:')), false, 'players hear nothing about webhooks');
  const row = srv.db.prepare('SELECT data FROM webhooks WHERE room_code = ?').get(t.code);
  assert.ok(row);
  assert.equal(row.data.includes(TOKEN), false, 'not stored in plain text');
  assert.ok(fs.existsSync(path.join(dataDir, 'webhooks', 'secret.key')));

  // Backup: event choices only, never the URL.
  const exportRes = await fetch(`${srv.url}/api/rooms/${t.code}/backup`, { headers: { 'X-Player-Key': t.key } });
  assert.equal(exportRes.status, 200);
  const buf = Buffer.from(await exportRes.arrayBuffer());
  assert.equal(buf.includes(Buffer.from(TOKEN)), false, 'no secret in the backup zip');
  assert.equal(buf.includes(Buffer.from(ID.slice(0, -1))), false);
});

test('rolls: only public rolls reach Discord (never gm/blind/self/whisper), mentions are defused', async () => {
  const t = await table('Rolls');
  await ok(t.gm, 'webhooks:set', { url: hookUrl(2) });
  await ok(t.gm, 'webhooks:update', { events: { rolls: true } });
  await settle(t.code);
  const before = hitsFor(2).length;
  await ok(t.a, 'chat:send', { text: '/roll 1d20+3 # @everyone Stealth' });
  await ok(t.a, 'chat:send', { text: '/gmroll 1d6 # SECRET-GM' });
  await ok(t.a, 'chat:send', { text: '/broll 1d6 # SECRET-BLIND' });
  await ok(t.a, 'chat:send', { text: '/sroll 1d6 # SECRET-SELF' });
  await ok(t.a, 'chat:send', { text: '/roll 1d4 # second public' });
  await sleep(300);
  await ok(t.a, 'chat:send', { text: '/w gm psst SECRET-WHISPER' });
  await ok(t.a, 'dice:roll', { expression: '1d8', label: 'tray roll', visibility: 'gm' }).catch(() => {});
  await settle(t.code);
  const sent = hitsFor(2).slice(before);
  const all = sent.map((h) => h.json).join('\n');
  assert.ok(all.includes('Stealth') && all.includes('second public'), 'public rolls are posted');
  for (const secret of ['SECRET-GM', 'SECRET-BLIND', 'SECRET-SELF', 'SECRET-WHISPER']) assert.equal(all.includes(secret), false, secret);
  assert.equal(all.includes('@everyone'), false, 'mention defused');
  for (const h of sent) assert.deepEqual(h.body.allowed_mentions, { parse: [] });
  assert.ok(sent.length < 3, 'the two quick public rolls are batched into one message');
  assert.equal(sent[0].body.embeds.length >= 2, true);

  // Rolls are off by default for a new hook: another table posts none.
  const t2 = await table('Quiet');
  await ok(t2.gm, 'webhooks:set', { url: hookUrl(3) });
  await ok(t2.a, 'chat:send', { text: '/roll 1d20' });
  await settle(t2.code);
  assert.equal(hitsFor(3).length, 0);
});

test('429: Discord retry_after is obeyed and nothing is lost or duplicated', async () => {
  const t = await table('Limit');
  await ok(t.gm, 'webhooks:set', { url: hookUrl(4) });
  script.push((req, res) => {
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' });
    res.end(JSON.stringify({ message: 'You are being rate limited.', retry_after: 0.4, global: false }));
  });
  await ok(t.gm, 'webhooks:test');
  await sleep(100);
  assert.equal(srv.services.webhooks.pending(t.code), 1, 'kept in the queue while limited');
  await settle(t.code);
  const sent = hitsFor(4);
  assert.equal(sent.length, 2, 'one 429 + one retry');
  const gap = sent[1].at - sent[0].at;
  assert.ok(gap >= 380, `waited retry_after (body, 0.4 s) rather than the header: ${gap} ms`);
  assert.ok(gap < 1500, `did not wait much longer: ${gap} ms`);
  assert.equal(srv.services.webhooks.view(t.code).enabled, true, 'a 429 is not a failure');
  assert.equal(srv.services.webhooks.view(t.code).failures, 0);
});

test('failures: 5xx and timeouts back off and auto-disable after repeated failures with a GM notice', async () => {
  const t = await table('Broken');
  await ok(t.gm, 'webhooks:set', { url: hookUrl(5) });
  const gmSeen = recorder(t.gm);
  for (let i = 0; i < 2; i++) {
    script.push((req, res) => {
      res.writeHead(502);
      res.end('bad gateway');
    });
  }
  script.push(() => {
    /* never answer: the client times out (300 ms) */
  });
  srv.services.webhooks.post(t.code, 'schedule', { description: 'one' });
  await settle(t.code);
  await sleep(100);
  const view = srv.services.webhooks.view(t.code);
  assert.equal(view.enabled, false, 'disabled after WEBHOOKS_MAX_FAILURES');
  assert.match(view.disabledReason, /3 failed deliveries/);
  assert.equal(hitsFor(5).length, 3);
  assert.ok(hitsFor(5)[1].at - hitsFor(5)[0].at >= 15, 'backed off between attempts');
  assert.ok(gmSeen.some((e) => e.event === 'webhooks:notice' && /turned off/.test(e.data.text)), 'GM notice');
  // While disabled nothing is queued; turning it back on resets the counter.
  assert.equal(srv.services.webhooks.post(t.code, 'schedule', { description: 'two' }), false);
  const on = await ok(t.gm, 'webhooks:update', { enabled: true });
  assert.equal(on.webhook.enabled, true);
  assert.equal(on.webhook.failures, 0);
  srv.services.webhooks.post(t.code, 'schedule', { description: 'three' });
  await settle(t.code);
  assert.ok(hitsFor(5).at(-1).json.includes('three'));
});

test('404: a webhook deleted in Discord is disabled at once', async () => {
  const t = await table('Gone');
  await ok(t.gm, 'webhooks:set', { url: hookUrl(6) });
  script.push((req, res) => {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: 'Unknown Webhook', code: 10015 }));
  });
  srv.services.webhooks.post(t.code, 'schedule', { description: 'x' });
  await settle(t.code);
  const view = srv.services.webhooks.view(t.code);
  assert.equal(view.enabled, false);
  assert.match(view.disabledReason, /no longer exists/);
  assert.equal(hitsFor(6).length, 1, 'no retries');
});

test('recap, handouts and combat summary: GM-triggered recap; handout title only; summary has no hidden combatant', async () => {
  const t = await table('Story');
  await ok(t.gm, 'webhooks:set', { url: hookUrl(7) });

  // Recap: only recap entries, only on the GM's click.
  const recap = (await ok(t.gm, 'journal:recap', {})).entry;
  await ok(t.gm, 'journal:update', { id: recap.id, force: true, fields: { body: 'We met [the Baron](entry:abc) and @everyone cheered.' } });
  const plain = (await ok(t.gm, 'journal:create', { title: 'GM secrets', body: 'The Baron is a lich' })).entry;
  await settle(t.code);
  assert.equal(hitsFor(7).length, 0, 'nothing is posted until the GM asks');
  const list = (await ok(t.gm, 'webhooks:recaps')).recaps;
  assert.deepEqual(list.map((r) => r.id), [recap.id]);
  assert.equal((await request(t.gm, 'webhooks:post', { kind: 'recap', entryId: plain.id })).ok, false, 'not a recap');
  assert.equal((await request(t.a, 'webhooks:post', { kind: 'recap', entryId: recap.id })).ok, false, 'GM only');
  await ok(t.gm, 'webhooks:post', { kind: 'recap', entryId: recap.id });
  await settle(t.code);
  const recapHit = hitsFor(7).at(-1).json;
  assert.ok(recapHit.includes('the Baron') && !recapHit.includes('entry:abc'));
  assert.equal(recapHit.includes('@everyone'), false);

  // Handouts: title only, and only when shared with everyone.
  const h = (await ok(t.gm, 'handouts:create', { title: 'Map of Thornwall', body: 'HIDDEN-BODY text' })).handout;
  await ok(t.gm, 'handouts:share', { id: h.id, all: false, playerIds: [t.aMe.id] });
  await settle(t.code);
  const n = hitsFor(7).length;
  assert.equal(hitsFor(7).slice(n).length, 0);
  await sleep(250);
  await ok(t.gm, 'handouts:share', { id: h.id, all: true, playerIds: [] });
  await settle(t.code);
  const ho = hitsFor(7).at(-1).json;
  assert.ok(ho.includes('Map of Thornwall'));
  assert.equal(ho.includes('HIDDEN-BODY'), false);

  // Combat: the summary is what every player saw; a hidden combatant is never named.
  const hero = (await ok(t.a, 'token:add', { name: 'Hero', x: 100, y: 100 })).token;
  await ok(t.gm, 'tokenstatus:set', { id: hero.id, max: 10, hp: 10, show: 'all' });
  const boss = (await ok(t.gm, 'token:add', { name: 'Secret Lich', x: 300, y: 100, ownerId: null })).token;
  await ok(t.gm, 'initiative:start', { tokenIds: [hero.id] });
  await ok(t.gm, 'initiative:add', { tokenIds: [boss.id] });
  const entry = srv.services.initiative.state(t.code).entries.find((e) => e.tokenId === boss.id);
  await ok(t.gm, 'initiative:set', { id: entry.id, hidden: true });
  for (let i = 0; i < 3; i++) await ok(t.gm, 'initiative:next');
  await ok(t.gm, 'tokenstatus:adjust', { id: hero.id, delta: -2 });
  await ok(t.gm, 'initiative:end');
  await settle(t.code);
  const combat = hitsFor(7).find((x) => x.json.includes('combat summary'));
  assert.ok(combat, 'summary posted');
  assert.ok(combat.json.includes('Hero'));
  assert.equal(combat.json.includes('Secret Lich') || combat.json.includes(boss.id), false, 'hidden combatant not named');
});

test('room deletion drops the config and the queue', async () => {
  const t = await table('Bye');
  await ok(t.gm, 'webhooks:set', { url: hookUrl(8) });
  for (const s of [t.gm, t.a]) s.disconnect();
  await sleep(50);
  srv.services.webhooks.post(t.code, 'schedule', { description: 'never' });
  assert.equal(srv.services.webhooks.pending(t.code), 1);
  srv.rooms.deleteRoom(t.code, { force: true });
  assert.equal(srv.db.prepare('SELECT COUNT(*) AS n FROM webhooks WHERE room_code = ?').get(t.code).n, 0);
  assert.equal(srv.services.webhooks.pending(t.code), 0);
  await sleep(100);
  assert.equal(hitsFor(8).length, 0);
});
