import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import {
  parse,
  parseInline,
  excerpt,
  extractLinks,
  linkMarkup,
  normalizeFolder,
  normalizeTags,
  parseQuery,
  matches,
  snippet,
  LIMITS,
} from '../public/js/modules/journal-format.js';

const quiet = { log() {}, info() {}, warn() {}, error() {} };
let srv;
let dataDir;
const clients = [];

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-journal-'));
  srv = await startServer({ port: 0, host: '127.0.0.1', dataDir, log: quiet });
});

after(async () => {
  for (const c of clients) c.disconnect();
  await srv?.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function client(url = srv.url) {
  const socket = connect(url, { transports: ['websocket'], forceNew: true, reconnection: false });
  clients.push(socket);
  // Record everything the socket receives, to prove what it did *not* get.
  socket.seen = [];
  socket.onAny((event, data) => socket.seen.push({ event, data }));
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', reject);
  });
}

const request = (socket, event, data = {}) => socket.timeout(3000).emitWithAck(event, data);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const leaked = (socket, marker) => JSON.stringify(socket.seen).includes(marker);
const events = (socket, name) => socket.seen.filter((s) => s.event === name).map((s) => s.data);

function nextEvent(socket, event, predicate = () => true, ms = 3000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`Timed out waiting for ${event}`));
    }, ms);
    function handler(data) {
      if (!predicate(data)) return;
      clearTimeout(timer);
      socket.off(event, handler);
      resolve(data);
    }
    socket.on(event, handler);
  });
}

async function synced(socket, event) {
  const got = nextEvent(socket, event);
  await request(socket, 'room:sync');
  return got;
}

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

async function uploadMap(code, key, name = 'Crypt', url = srv.url) {
  const form = new FormData();
  form.append('name', name);
  form.append('file', new Blob([PNG], { type: 'image/png' }), 'map.png');
  const res = await fetch(`${url}/api/rooms/${code}/maps`, { method: 'POST', headers: { 'X-Player-Key': key }, body: form });
  assert.equal(res.status, 201);
  return (await res.json()).map;
}

/** A room with a GM and two players. */
async function table(name = 'Chronicle') {
  const res = await fetch(`${srv.url}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomName: name, playerName: 'DM' }),
  });
  const { room, key: gmKey } = await res.json();
  const gm = await client();
  await request(gm, 'room:join', { code: room.code, name: 'DM', key: gmKey });
  await request(gm, 'room:sync');
  const p1 = await client();
  const j1 = await request(p1, 'room:join', { code: room.code, name: 'Alice' });
  await request(p1, 'room:sync');
  const p2 = await client();
  const j2 = await request(p2, 'room:join', { code: room.code, name: 'Bram' });
  await request(p2, 'room:sync');
  await sleep(30);
  for (const s of [gm, p1, p2]) s.seen.length = 0;
  return { code: room.code, gm, gmKey, p1, p1Id: j1.me.id, p1Key: j1.key, p2, p2Id: j2.me.id, p2Key: j2.key };
}

async function create(socket, data) {
  const res = await request(socket, 'journal:create', data);
  assert.equal(res.ok, true, res.error);
  return res.entry;
}

// ---------------------------------------------------------------- format

test('journal module loads', async () => {
  const health = await (await fetch(`${srv.url}/api/health`)).json();
  assert.ok(health.modules.includes('journal'));
  assert.deepEqual(health.failed, []);
});

test('format: blocks, inline marks, tasks and @-links', () => {
  const blocks = parse('# Lore\n- [ ] find the key\n- [x] **beat** @[Strahd](entry:j_abc)\n1. one\n> quoted\n---\nplain `code` @[The Raven]');
  assert.deepEqual(blocks.map((b) => b.type), ['h', 'ul', 'ol', 'quote', 'hr', 'p']);
  assert.equal(blocks[1].items[0].task, false);
  assert.equal(blocks[1].items[1].task, true);
  const spans = blocks[1].items[1].spans;
  assert.deepEqual(spans[0], { text: 'beat', b: true });
  assert.deepEqual(spans[2].link, { kind: 'entry', id: 'j_abc', label: 'Strahd' });
  const p = blocks[5].lines[0];
  assert.deepEqual(p[1], { code: 'code' });
  assert.deepEqual(p[3].link, { kind: 'title', id: null, label: 'The Raven' });

  // Markup inside bold, and hostile text stays text.
  const bold = parseInline('**see @[Map](scene:m_1)**');
  assert.equal(bold[1].link.kind, 'scene');
  assert.equal(bold[1].b, true);
  const xss = parseInline('<img src=x onerror=alert(1)> @[x](javascript:alert)');
  assert.equal(xss[0].text, '<img src=x onerror=alert(1)> ', 'HTML stays text');
  assert.deepEqual(xss[1].link, { kind: 'title', id: null, label: 'x' }, 'unknown link targets degrade to a title link');
  assert.equal(xss[2].text, '(javascript:alert)');

  assert.deepEqual(
    extractLinks('@[A](entry:j_1) and @[B](sheet:s_2) and @[Title]').map((l) => l.kind),
    ['entry', 'sheet', 'title']
  );
  assert.equal(linkMarkup('entry', 'j_1', 'The [Big] Bad'), '@[The Big Bad](entry:j_1)');
  assert.equal(linkMarkup('evil', 'x', 'X'), '@[X]');
  assert.equal(excerpt('# Head\n**Bold** words here', 50), 'Head Bold words here');
  // Empty items (recap template) stay list items; "-word" and "---" do not.
  const empty = parse('-\n- [ ]\n-word\n---');
  assert.deepEqual(empty.map((b) => b.type), ['ul', 'p', 'hr']);
  assert.deepEqual(empty[0].items.map((it) => [it.spans.length, it.task]), [[0, null], [0, false]]);
});

test('format: folders, tags and search helpers', () => {
  assert.equal(normalizeFolder('  NPCs / / Waterdeep /a/b/c/d '), 'NPCs/Waterdeep/a/b');
  assert.equal(normalizeFolder(42), '');
  assert.deepEqual(normalizeTags('NPC, #Villain  villain, x!y'), ['npc', 'villain', 'xy']);
  assert.equal(normalizeTags(Array.from({ length: 40 }, (_, i) => `t${i}`)).length, LIMITS.tags);
  const q = parseQuery('Raven #NPC  queen');
  assert.deepEqual(q, { words: ['raven', 'queen'], tags: ['npc'] });
  const entry = { title: 'The Raven Queen', folder: 'Gods', tags: ['npc'], body: 'Lives in **Letherna**.' };
  assert.equal(matches(entry, q), true);
  assert.equal(matches(entry, parseQuery('letherna')), true, 'searches the plain body');
  assert.equal(matches(entry, parseQuery('#villain')), false);
  assert.match(snippet('a '.repeat(200) + 'needle here', ['needle']), /^….*needle here$/);
});

// ------------------------------------------------------------------ leaks

test('a GM secret never reaches players: live, snapshot, get, search, backlinks', async () => {
  const t = await table();
  const secret = await create(t.gm, { title: 'SECRET_TITLE_1', body: 'The vicar is SECRET_BODY_1', tags: ['plot'], folder: 'Spoilers' });
  assert.equal(secret.vis, 'private');
  assert.equal(secret.gmOwned, true);
  await request(t.gm, 'journal:update', { id: secret.id, fields: { body: 'Still SECRET_BODY_1 and more' }, base: { body: secret.revs.body } });
  // A shared entry that the secret links to, and that links to the secret.
  const open = await create(t.gm, { title: 'Village', body: `See @[the vicar](entry:${secret.id})`, vis: 'all' });
  await request(t.gm, 'journal:update', { id: secret.id, fields: { body: `SECRET_BODY_1 lives in @[Village](entry:${open.id})` }, base: { body: secret.revs.body + 1 } });
  await sleep(60);

  for (const p of [t.p1, t.p2]) {
    assert.equal(leaked(p, 'SECRET_'), false, 'no live event mentions the secret');
    assert.equal(leaked(p, secret.id), false, 'not even its id');
    const state = await synced(p, 'journal:state');
    assert.deepEqual(state.entries.map((e) => e.id), [open.id]);
    const got = await request(p, 'journal:get', { id: secret.id });
    assert.deepEqual(got, { ok: false, error: 'Entry not found' });
    const search = await request(p, 'journal:search', { q: 'secret_body_1' });
    assert.deepEqual(search.results, [], 'search only covers visible entries');
    const tagSearch = await request(p, 'journal:search', { q: '#plot' });
    assert.deepEqual(tagSearch.results, []);
    const village = await request(p, 'journal:get', { id: open.id });
    assert.deepEqual(village.backlinks, [], 'the secret does not show up as a backlink');
    assert.equal(JSON.stringify(village).includes('SECRET_'), false);
    // Edits, shares and deletes of the secret are refused like it does not exist.
    assert.equal((await request(p, 'journal:update', { id: secret.id, fields: { body: 'x' } })).error, 'Entry not found');
    assert.equal((await request(p, 'journal:share', { id: secret.id, vis: 'all' })).error, 'Entry not found');
    assert.equal((await request(p, 'journal:remove', { id: secret.id })).error, 'Entry not found');
    assert.equal((await request(p, 'journal:pin:add', { entryId: secret.id, x: 1, y: 1 })).error, 'Entry not found');
  }
  // The GM sees it, with backlinks.
  const gmView = await request(t.gm, 'journal:get', { id: open.id });
  assert.deepEqual(gmView.backlinks, [{ id: secret.id, title: 'SECRET_TITLE_1' }]);
  const gmSearch = await request(t.gm, 'journal:search', { q: 'village' });
  assert.deepEqual(gmSearch.results.map((r) => r.id).sort(), [open.id, secret.id].sort());
});

test('sharing with selected players: delivery, no audience leak, revoke', async () => {
  const t = await table();
  const e = await create(t.gm, { title: 'Letter for Alice', body: 'ONLY_ALICE_2' });
  const got = nextEvent(t.p1, 'journal:upsert');
  const res = await request(t.gm, 'journal:share', { id: e.id, vis: 'players', players: [t.p1Id] });
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(res.entry.players, [t.p1Id], 'the GM sees the share list');
  const up = await got;
  assert.equal(up.reason, 'received');
  assert.equal(up.entry.players, undefined, 'players never see who else holds it');
  assert.equal(up.entry.canEdit, false);
  assert.equal((await request(t.p1, 'journal:get', { id: e.id })).entry.body, 'ONLY_ALICE_2');
  // Players cannot change sharing of the GM's entry, or edit it.
  assert.equal((await request(t.p1, 'journal:share', { id: e.id, vis: 'all' })).ok, false);
  assert.equal((await request(t.p1, 'journal:update', { id: e.id, fields: { body: 'hacked' } })).error, 'You cannot edit this entry');
  await sleep(50);
  assert.equal(leaked(t.p2, 'ONLY_ALICE_2'), false);
  assert.equal(leaked(t.p2, e.id), false);
  assert.equal((await request(t.p2, 'journal:get', { id: e.id })).ok, false);

  // Live edits reach Alice only.
  const changed = nextEvent(t.p1, 'journal:changed');
  await request(t.gm, 'journal:update', { id: e.id, fields: { body: 'ONLY_ALICE_2 (amended)' }, base: { body: 1 } });
  assert.equal((await changed).fields.body, 'ONLY_ALICE_2 (amended)');

  // Revoke.
  const removed = nextEvent(t.p1, 'journal:removed');
  await request(t.gm, 'journal:share', { id: e.id, vis: 'private' });
  assert.deepEqual(await removed, { id: e.id });
  assert.equal((await request(t.p1, 'journal:get', { id: e.id })).ok, false);
  t.p1.seen.length = 0;
  await request(t.gm, 'journal:update', { id: e.id, fields: { title: 'POST_REVOKE_2' }, base: {} });
  await sleep(50);
  assert.equal(leaked(t.p1, 'POST_REVOKE_2'), false);
  assert.equal(leaked(t.p2, 'ONLY_ALICE_2'), false);

  // Unknown players are rejected.
  assert.equal((await request(t.gm, 'journal:share', { id: e.id, vis: 'players', players: ['p_nobody'] })).ok, false);
  assert.equal((await request(t.gm, 'journal:share', { id: e.id, vis: 'everyone' })).error, 'Invalid visibility');
});

test('player notes: private stays with its owner (not even the GM); party notes are shared and editable', async () => {
  const t = await table();
  const mine = await create(t.p1, { title: 'My suspicions', body: 'PRIVATE_NOTE_3: the GM is plotting' });
  assert.equal(mine.gmOwned, false);
  assert.equal(mine.canShare, true);
  await sleep(50);
  for (const s of [t.gm, t.p2]) {
    assert.equal(leaked(s, 'PRIVATE_NOTE_3'), false);
    assert.equal((await request(s, 'journal:get', { id: mine.id })).ok, false);
    const state = await synced(s, 'journal:state');
    assert.equal(state.entries.some((e) => e.id === mine.id), false);
  }

  // A read-only note shared with everyone.
  const shared = await create(t.p1, { title: 'Shopping list', body: 'rope', vis: 'all' });
  assert.equal((await request(t.p2, 'journal:update', { id: shared.id, fields: { body: 'no rope' } })).error, 'You cannot edit this entry');
  // The GM may edit (moderation) and delete it, but not change its sharing.
  assert.equal((await request(t.gm, 'journal:share', { id: shared.id, vis: 'private' })).ok, false);

  // Party note: everyone can edit.
  const party = await create(t.p1, { title: 'Party loot', body: '- 20 gp', vis: 'all', collab: true });
  const res = await request(t.p2, 'journal:update', { id: party.id, fields: { body: '- 20 gp\n- a cursed ring' }, base: { body: party.revs.body } });
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(res.applied, ['body']);
  const back = await request(t.p1, 'journal:get', { id: party.id });
  assert.equal(back.entry.body, '- 20 gp\n- a cursed ring');
  assert.equal(back.entry.updatedBy, 'Bram');
  // Only the owner or the GM deletes it.
  assert.equal((await request(t.p2, 'journal:remove', { id: party.id })).ok, false);
  const gone = nextEvent(t.p2, 'journal:removed');
  assert.equal((await request(t.gm, 'journal:remove', { id: party.id })).ok, true);
  assert.deepEqual(await gone, { id: party.id });
});

test('editing is last-write-wins per field with conflict detection', async () => {
  const t = await table();
  const e = await create(t.gm, { title: 'Quest', body: 'v1', vis: 'all', collab: true });
  const base = { ...e.revs };
  // Alice edits the body; Bram edits the title at the same time: both apply.
  const a = await request(t.p1, 'journal:update', { id: e.id, fields: { body: 'alice body' }, base: { body: base.body }, client: 'A' });
  const b = await request(t.p2, 'journal:update', { id: e.id, fields: { title: 'Bram title' }, base: { title: base.title }, client: 'B' });
  assert.deepEqual([a.applied, b.applied], [['body'], ['title']]);
  // Bram now edits the body from the old revision: refused, with Alice's text.
  const c = await request(t.p2, 'journal:update', { id: e.id, fields: { body: 'bram body' }, base: { body: base.body }, client: 'B' });
  assert.deepEqual(c.applied, []);
  assert.equal(c.conflicts.body.value, 'alice body');
  assert.equal(c.conflicts.body.by, 'Alice');
  // "Keep mine" forces it.
  const d = await request(t.p2, 'journal:update', { id: e.id, fields: { body: 'bram body' }, base: { body: base.body }, force: true, client: 'B' });
  assert.deepEqual(d.applied, ['body']);
  assert.equal(d.revs.body, base.body + 2);
  // Tags and folder are normalised.
  const f = await request(t.gm, 'journal:update', { id: e.id, fields: { tags: ['Main Quest', '#urgent'], folder: ' Quests // Act 1 ' }, base: {} });
  assert.deepEqual(f.applied.sort(), ['folder', 'tags']);
  const got = await request(t.p1, 'journal:get', { id: e.id });
  assert.deepEqual(got.entry.tags, ['mainquest', 'urgent']);
  assert.equal(got.entry.folder, 'Quests/Act 1');
  assert.equal(got.entry.body, 'bram body');
  // Validation.
  assert.equal((await request(t.gm, 'journal:update', { id: e.id, fields: { title: '' } })).ok, false);
  assert.equal((await request(t.gm, 'journal:update', { id: e.id, fields: { body: 'x'.repeat(LIMITS.body * 2) } })).ok, false);
  assert.equal((await request(t.gm, 'journal:update', { id: e.id, fields: { body: { evil: 1 } } })).ok, false);
  const long = await request(t.gm, 'journal:update', { id: e.id, fields: { body: 'y'.repeat(LIMITS.body + 50) }, base: {} });
  assert.equal(long.ok, true);
  assert.equal((await request(t.gm, 'journal:get', { id: e.id })).entry.body.length, LIMITS.body);
});

test('session recap helper numbers and dates the sessions', async () => {
  const t = await table();
  const r1 = await request(t.gm, 'journal:recap', { date: '2026-12-28' });
  assert.equal(r1.ok, true, r1.error);
  assert.equal(r1.entry.title, 'Session 1 — 2026-12-28');
  assert.deepEqual(r1.entry.recap, { date: '2026-12-28', n: 1 });
  assert.equal(r1.entry.folder, 'Sessions');
  assert.deepEqual(r1.entry.tags, ['recap']);
  assert.equal(r1.entry.vis, 'private', 'recaps start as GM secrets');
  assert.match(r1.entry.body, /# Session 1 recap/);
  const r2 = await request(t.gm, 'journal:recap', { date: 'not a date' });
  assert.equal(r2.entry.recap.n, 2);
  assert.match(r2.entry.recap.date, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal((await request(t.p1, 'journal:recap', {})).ok, false, 'GM only');
  await sleep(40);
  assert.equal(leaked(t.p1, 'Session 1'), false);
});

test('rate limits and room caps apply', async () => {
  const t = await table();
  const results = [];
  for (let i = 0; i < 12; i++) results.push(request(t.p1, 'journal:create', { title: `n${i}` }));
  const acks = await Promise.all(results);
  assert.ok(acks.some((a) => !a.ok && /too fast/.test(a.error)), 'burst is limited');
  const searches = await Promise.all(Array.from({ length: 20 }, () => request(t.p1, 'journal:search', { q: 'n' })));
  assert.ok(searches.some((a) => !a.ok));
});

// ------------------------------------------------------------------- pins

test('map pins: hidden with their entry, behind fog, and on other scenes', async () => {
  const t = await table();
  const map = await uploadMap(t.code, t.gmKey);
  await sleep(80);
  const lore = await create(t.gm, { title: 'PIN_LORE_4', body: 'tomb' });
  const pin = await request(t.gm, 'journal:pin:add', { entryId: lore.id, x: 50, y: 60 });
  assert.equal(pin.ok, true, pin.error);
  assert.equal(pin.pin.mapId, map.id);
  await sleep(60);
  // Secret entry: no pin for players.
  for (const p of [t.p1, t.p2]) {
    assert.equal(leaked(p, pin.pin.id), false);
    assert.equal(leaked(p, 'PIN_LORE_4'), false);
    assert.deepEqual((await synced(p, 'journal:pins')).pins, []);
  }
  // Shared, but the map starts fogged: still nothing.
  await request(t.gm, 'journal:share', { id: lore.id, vis: 'all' });
  await sleep(60);
  assert.equal(leaked(t.p1, pin.pin.id), false, 'a pin in fog stays hidden');
  assert.deepEqual((await synced(t.p1, 'journal:pins')).pins, []);
  // Reveal the fog: the pin arrives.
  const arrives = nextEvent(t.p1, 'journal:pin:upsert');
  await request(t.gm, 'fog:revealAll', { mapId: map.id });
  const up = await arrives;
  assert.deepEqual(up.pins.map((p) => [p.id, p.title, p.canMove]), [[pin.pin.id, 'PIN_LORE_4', false]]);
  // Players cannot move or remove the GM's pin.
  assert.equal((await request(t.p1, 'journal:pin:move', { id: pin.pin.id, x: 1, y: 1 })).ok, false);
  assert.equal((await request(t.p1, 'journal:pin:remove', { id: pin.pin.id })).ok, false);
  // Title changes follow the pin.
  const renamed = nextEvent(t.p1, 'journal:pin:upsert');
  await request(t.gm, 'journal:update', { id: lore.id, fields: { title: 'Tomb of Kings' }, base: {} });
  assert.equal((await renamed).pins[0].title, 'Tomb of Kings');
  // Fog covers it again: withdrawn.
  const hidden = nextEvent(t.p1, 'journal:pin:removed');
  await request(t.gm, 'fog:reset', { mapId: map.id });
  assert.deepEqual((await hidden).ids, [pin.pin.id]);
  await request(t.gm, 'fog:revealAll', { mapId: map.id });
  await nextEvent(t.p1, 'journal:pin:upsert');

  // A player's own pin of a private note: in fog or not, only they see it.
  await request(t.gm, 'fog:reset', { mapId: map.id });
  const note = await create(t.p2, { title: 'BRAM_PIN_NOTE_4' });
  const own = await request(t.p2, 'journal:pin:add', { entryId: note.id, x: 5, y: 5 });
  assert.equal(own.ok, true, own.error);
  assert.equal(own.pin.canMove, true);
  await sleep(60);
  assert.equal(leaked(t.p1, 'BRAM_PIN_NOTE_4'), false);
  assert.equal(leaked(t.gm, 'BRAM_PIN_NOTE_4'), false);
  assert.deepEqual((await synced(t.p2, 'journal:pins')).pins.map((p) => p.id), [own.pin.id]);
  const moved = await request(t.p2, 'journal:pin:move', { id: own.pin.id, x: 9, y: 9 });
  assert.equal(moved.ok, true);

  // Another scene: pins of the first scene are not sent there.
  const map2 = await uploadMap(t.code, t.gmKey, 'Second');
  await request(t.gm, 'fog:revealAll', { mapId: map.id });
  const moveDone = nextEvent(t.p1, 'journal:pins');
  await request(t.gm, 'scene:move', { id: map2.id });
  const after = await moveDone;
  assert.equal(after.mapId, map2.id);
  assert.deepEqual(after.pins, []);

  // Deleting the entry removes its pins.
  await request(t.gm, 'scene:move', { id: map.id });
  await sleep(80);
  const removed = nextEvent(t.p1, 'journal:pin:removed');
  await request(t.gm, 'journal:remove', { id: lore.id });
  assert.deepEqual((await removed).ids, [pin.pin.id]);
  const gmPins = await request(t.gm, 'journal:pins:get');
  assert.equal(gmPins.pins.some((p) => p.entryId === lore.id), false);
});

test('pins: validation and limits', async () => {
  const t = await table();
  const e = await create(t.gm, { title: 'X', vis: 'all' });
  assert.equal((await request(t.gm, 'journal:pin:add', { entryId: e.id, x: 1, y: 1 })).error, 'There is no map to pin to');
  await uploadMap(t.code, t.gmKey);
  await sleep(60);
  assert.equal((await request(t.gm, 'journal:pin:add', { entryId: e.id, x: 'a', y: 1 })).ok, false);
  assert.equal((await request(t.gm, 'journal:pin:add', { entryId: e.id, x: 1, y: 1, mapId: 'other' })).ok, false);
  const far = await request(t.gm, 'journal:pin:add', { entryId: e.id, x: 1e9, y: -1e9 });
  assert.equal(far.pin.x, 100000);
  assert.equal(far.pin.y, -100000);
});

// ------------------------------------------------------------ persistence

test('entries and pins survive a server restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-journal-restart-'));
  let s = await startServer({ port: 0, host: '127.0.0.1', dataDir: dir, log: quiet });
  try {
    const res = await fetch(`${s.url}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomName: 'Persist', playerName: 'DM' }),
    });
    const { room, key } = await res.json();
    let gm = await client(s.url);
    await request(gm, 'room:join', { code: room.code, name: 'DM', key });
    await request(gm, 'room:sync');
    await uploadMap(room.code, key, 'Keep', s.url);
    await sleep(60);
    const e = (await request(gm, 'journal:create', { title: 'Durable', body: 'kept **forever**', tags: ['x'], vis: 'all' })).entry;
    await request(gm, 'journal:update', { id: e.id, fields: { body: 'kept **forever** v2' }, base: { body: 1 } });
    const pin = (await request(gm, 'journal:pin:add', { entryId: e.id, x: 3, y: 4 })).pin;
    gm.disconnect();
    await s.close();

    s = await startServer({ port: 0, host: '127.0.0.1', dataDir: dir, log: quiet });
    gm = await client(s.url);
    await request(gm, 'room:join', { code: room.code, name: 'DM', key });
    const pinsP = nextEvent(gm, 'journal:pins');
    const state = await synced(gm, 'journal:state');
    assert.deepEqual(state.entries.map((x) => [x.id, x.title, x.tags, x.revs.body]), [[e.id, 'Durable', ['x'], 2]]);
    assert.equal((await request(gm, 'journal:get', { id: e.id })).entry.body, 'kept **forever** v2');
    assert.deepEqual((await pinsP).pins.map((p) => [p.id, p.x, p.y]), [[pin.id, 3, 4]]);
    gm.disconnect();
  } finally {
    await s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('players joining later receive shared entries but not secrets', async () => {
  const t = await table();
  await create(t.gm, { title: 'LATE_SECRET_5' });
  await create(t.gm, { title: 'Public lore', vis: 'all' });
  const late = await client();
  await request(late, 'room:join', { code: t.code, name: 'Cora' });
  const state = await synced(late, 'journal:state');
  assert.deepEqual(state.entries.map((e) => e.title), ['Public lore']);
  assert.equal(leaked(late, 'LATE_SECRET_5'), false);
  assert.equal(events(late, 'journal:upsert').length, 0);
});
