// F-028 SRD rules quick-reference + F-071 GM screen.
//  - data: schema, CC-BY attribution, audit report against the PDF has 0 unresolved,
//    every SRD condition present, structured tables (DCs, exhaustion, traps, objects);
//  - the table checker in the build script rejects a single wrong cell;
//  - fuzzy search ranking (exact, aliases, typos, prefixes, body text);
//  - /rule, /condition, /spell cards: public / GM / self visibility, live and in history;
//  - cross-compendium search (monsters GM-only), GM screen handlers are GM-only,
//    layouts are cleaned, saved per GM and survive a backup; party overview from sheets.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import {
  checkRules, buildIndex, search, rulesIndexEntries, editDistance, normalize, parseRuleArgs, cleanLayout, movePanel,
  entryText, clipBlocks, DEFAULT_LAYOUT, MAX_PINNED_RULES, CATEGORIES, passive,
} from '../public/js/modules/rulesref-logic.js';
import { tableProblem, cmp } from '../scripts/rulesref-srd-build.js';
import { spellEntry, monsterEntry } from '../server/modules/rulesref/index.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const DATA = JSON.parse(fs.readFileSync(path.join(ROOT, 'public/js/modules/rulesref-srd.json'), 'utf8'));
const AUDIT = JSON.parse(fs.readFileSync(path.join(ROOT, 'server/modules/rulesref/srd-rules.audit.json'), 'utf8'));
const byId = new Map(DATA.sections.map((s) => [s.id, s]));
const tableOf = (sid, tid) => byId.get(sid).blocks.find((b) => b.t === 'table' && b.id === tid);

// =================================================================== data

test('data: schema, attribution and the PDF audit (0 unresolved)', () => {
  assert.deepEqual(checkRules(DATA), []);
  assert.equal(DATA.license, 'CC-BY-4.0');
  assert.match(DATA.attribution, /System Reference Document 5\.1.*Wizards of the Coast LLC.*Creative Commons Attribution 4\.0/);
  assert.equal(AUDIT.counts.unresolved, 0);
  assert.deepEqual(AUDIT.unresolved, []);
  assert.equal(AUDIT.counts.sections, DATA.sections.length);
  assert.ok(DATA.sections.length >= 100, `${DATA.sections.length} sections`);
  assert.ok(AUDIT.counts.exact + AUDIT.counts.shingle === AUDIT.counts.blocks, 'every prose block was verified against the PDF');
  assert.equal(AUDIT.counts.tables, DATA.sections.flatMap((s) => s.blocks).filter((b) => b.t === 'table').length, 'every table was verified');
  // Every category is used; every decision is documented.
  for (const c of CATEGORIES) assert.ok(DATA.sections.some((s) => s.cat === c.id), c.id);
  for (const d of AUDIT.decisions) assert.match(d.msg, /^FIXES: /);
  // No stray PDF artefacts.
  const all = JSON.stringify(DATA.sections);
  assert.doesNotMatch(all, /System Reference Document 5\.1 \d/);
  assert.doesNotMatch(all, /[­‐‑̶\t]/);
});

test('data: all 15 SRD conditions, exhaustion levels and the GM tables', () => {
  const conds = DATA.sections.filter((s) => s.cat === 'conditions').map((s) => s.id);
  for (const c of ['blinded', 'charmed', 'deafened', 'exhaustion', 'frightened', 'grappled', 'incapacitated', 'invisible', 'paralyzed', 'petrified', 'poisoned', 'prone', 'restrained', 'stunned', 'unconscious']) {
    assert.ok(conds.includes(c), c);
  }
  assert.match(entryText(byId.get('grappled')).text, /speed becomes 0/);
  assert.match(entryText(byId.get('grappled')).text, /thunderwave spell/, 'PDF typo fixed');
  assert.deepEqual(tableOf('exhaustion', 'exhaustion').rows.map((r) => r[0]), ['1', '2', '3', '4', '5', '6']);
  assert.deepEqual(tableOf('ability-checks', 'dc').rows, [['Very easy', '5'], ['Easy', '10'], ['Medium', '15'], ['Hard', '20'], ['Very hard', '25'], ['Nearly impossible', '30']]);
  assert.deepEqual(tableOf('travel-pace', 'travel').rows.map((r) => r.slice(0, 4)), [['Fast', '400 feet', '4 miles', '30 miles'], ['Normal', '300 feet', '3 miles', '24 miles'], ['Slow', '200 feet', '2 miles', '18 miles']]);
  assert.deepEqual(tableOf('traps', 'damage-severity').rows[3], ['17th–20th', '10d10', '18d10', '24d10']);
  assert.deepEqual(tableOf('objects', 'object-ac').rows.at(-1), ['Adamantine', '23']);
  assert.equal(tableOf('objects', 'object-hp').rows.length, 4);
  // Prose after a table stays in its section (the object HP table is not the end of "Objects").
  assert.ok(byId.get('objects').blocks.some((b) => b.lead === 'Damage Threshold.'));
  // Cover text carries the numbers the GM screen shows.
  const cover = entryText(byId.get('cover')).text;
  assert.match(cover, /half cover has a \+2 bonus to AC and Dexterity saving throws/);
  assert.match(cover, /three-quarters cover has a \+5 bonus/);
  // Numbered steps are list items; the PDF's stroke dash is a real em dash.
  assert.equal(byId.get('combat-step-by-step').blocks.filter((b) => b.t === 'li').length, 5);
  assert.match(entryText(byId.get('combat-step-by-step')).text, /adversaries are—how far away/);
});

test('build: the table check rejects a single wrong cell, accepts the PDF rows', () => {
  const region = 'Typical Difficulty Classes Task Difficulty DC Very easy 5 Easy 10 Medium 15 Hard 20 Very hard 25 Nearly impossible 30';
  const t = { id: 'dc', caption: 'Typical Difficulty Classes', columns: ['Task Difficulty', 'DC'], rows: tableOf('ability-checks', 'dc').rows };
  assert.equal(tableProblem(t, region), null);
  const wrong = structuredClone(t);
  wrong.rows[1][1] = '15';
  assert.match(tableProblem(wrong, region), /Easy \| 15/);
  const swapped = structuredClone(t);
  [swapped.rows[2], swapped.rows[3]] = [swapped.rows[3], swapped.rows[2]];
  assert.ok(tableProblem(swapped, region));
  assert.match(tableProblem({ ...t, caption: 'Easy DCs' }, region), /caption/);
  assert.equal(cmp('Three-quarters “cover”—total'), 'threequarters cover total');
});

// =================================================================== search

const INDEX = buildIndex(rulesIndexEntries(DATA.sections));
const top = (q, opts) => search(INDEX, q, opts)[0]?.entry.id;

test('search: exact titles, aliases, typos, prefixes and body text rank sensibly', () => {
  assert.equal(top('grappled'), 'grappled');
  assert.equal(top('Grappled!'), 'grappled');
  assert.equal(top('grapple'), 'grappling');
  assert.equal(top('grapled'), 'grappled', 'one typo');
  assert.equal(top('exaustion'), 'exhaustion', 'missing letter');
  assert.equal(top('paralyz'), 'paralyzed', 'prefix');
  assert.equal(top('prone'), 'prone', 'the condition before "Being Prone"');
  assert.equal(search(INDEX, 'prone')[1].entry.id, 'being-prone');
  assert.equal(top('aoo'), 'opportunity-attacks', 'alias');
  assert.equal(top('half cover'), 'cover');
  assert.equal(top('temp hp'), 'temporary-hit-points');
  assert.equal(top('death save'), 'death-saves');
  assert.equal(top('dim light'), 'vision-and-light');
  assert.equal(top('long rest'), 'long-rest');
  assert.equal(top('object hp'), 'objects');
  assert.equal(top('hide'), 'hide', 'the action titled Hide');
  assert.equal(top('dash'), 'dash');
  // Body-text only matches still come back, ranked below title matches.
  const r = search(INDEX, 'portcullis');
  assert.equal(r[0].entry.id, 'cover');
  // Every word must match: nonsense finds nothing.
  assert.deepEqual(search(INDEX, 'grappled xyzzyq'), []);
  assert.deepEqual(search(INDEX, ''), []);
  // Category filter.
  assert.ok(search(INDEX, 'attack', { filter: (e) => e.cat === 'conditions' }).every((h) => h.entry.cat === 'conditions'));
  assert.ok(search(INDEX, 'a', { limit: 3 }).length <= 3);
});

test('search helpers: edit distance, normalize, clipping', () => {
  assert.equal(editDistance('grapled', 'grappled'), 1);
  assert.equal(editDistance('ab', 'ba'), 1, 'transposition');
  assert.equal(editDistance('kitten', 'sitting', 5), 3);
  assert.ok(editDistance('abc', 'xyzxyz', 2) > 2);
  assert.equal(normalize('Three-Quarters “Cover”'), 'three quarters cover');
  const { blocks, truncated } = clipBlocks(byId.get('traps').blocks, 300);
  assert.ok(truncated && blocks.length >= 1 && blocks.length < byId.get('traps').blocks.length);
  assert.ok(entryText(byId.get('traps'), { maxChars: 200 }).text.length <= 202);
});

test('commands: visibility flags; GM screen layout cleaning', () => {
  assert.deepEqual(parseRuleArgs('grappled'), { query: 'grappled', visibility: 'public' });
  assert.deepEqual(parseRuleArgs('-gm half cover'), { query: 'half cover', visibility: 'gm' });
  assert.deepEqual(parseRuleArgs('prone -me'), { query: 'prone', visibility: 'self' });
  assert.deepEqual(parseRuleArgs('  '), { query: '', visibility: 'public' });

  assert.deepEqual(cleanLayout(null), { ...DEFAULT_LAYOUT, panels: [...DEFAULT_LAYOUT.panels], collapsed: [] });
  const ids = new Set(['cover', 'prone']);
  const l = cleanLayout({ panels: ['dc', 'dc', 'bogus', 'rule:cover', 'rule:nope', '<img>', 5], collapsed: ['dc', 'party'], columns: 9 }, { ruleIds: ids });
  assert.deepEqual(l, { panels: ['dc', 'rule:cover'], collapsed: ['dc'], columns: DEFAULT_LAYOUT.columns });
  const many = cleanLayout({ panels: Array.from({ length: 20 }, (_, i) => `rule:r${i}x`) });
  assert.equal(many.panels.length, MAX_PINNED_RULES);
  const moved = movePanel({ panels: ['a', 'b', 'c'], collapsed: [], columns: 2 }, 'c', { delta: -1 });
  assert.deepEqual(moved.panels, ['a', 'c', 'b']);
  assert.deepEqual(movePanel(moved, 'a', { to: 9 }).panels, ['c', 'b', 'a']);
  assert.equal(passive(3), 13);
});

test('entries: spells and monsters become rules-style entries', () => {
  const fb = spellEntry({ id: 'fireball', name: 'Fireball', level: 3, school: 'Evocation', ritual: false, concentration: false, castingTime: '1 action', range: '150 feet', components: { v: true, s: true, m: true, material: 'bat guano' }, duration: 'Instantaneous', desc: ['Boom.'], higher: ['More boom.'] });
  assert.equal(fb.sub, '3rd-level evocation');
  assert.ok(fb.blocks.some((b) => b.text === 'Components: V, S, M (bat guano)'));
  assert.ok(fb.blocks.some((b) => b.lead === 'At Higher Levels.'));
  const gob = monsterEntry({ id: 'goblin', name: 'Goblin', size: 'Small', type: 'humanoid', subtype: 'goblinoid', cr: '1/4', ac: 15, hp: 7, abilities: { str: 8, dex: 14, con: 10, int: 10, wis: 8, cha: 8 }, traits: [], actions: [] });
  assert.equal(gob.sub, 'Small humanoid (goblinoid), CR 1/4');
  assert.equal(gob.blocks.find((b) => b.t === 'table').rows[0][1], '14 (+2)');
});

// =================================================================== server

const quiet = { log() {}, info() {}, warn() {}, error() {}, debug() {} };
let srv;
let dataDir;
const clients = [];
before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-rulesref-'));
  srv = await startServer({ port: 0, host: '127.0.0.1', dataDir, log: quiet });
});
after(async () => {
  for (const c of clients) c.disconnect();
  await srv.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function client() {
  const socket = connect(srv.url, { transports: ['websocket'], forceNew: true, reconnection: false });
  socket.seen = [];
  socket.onAny((event, data) => socket.seen.push({ event, data }));
  clients.push(socket);
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', reject);
  });
}
const request = (socket, event, data = {}) => socket.timeout(4000).emitWithAck(event, data);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function ok(promise) {
  const res = await promise;
  assert.equal(res.ok, true, res.error);
  return res;
}
async function room(names = []) {
  const res = await fetch(`${srv.url}/api/rooms`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ roomName: 'Rules', playerName: 'DM' }) });
  const { room: r, key: gmKey } = await res.json();
  const gm = await client();
  const j = await ok(request(gm, 'room:join', { code: r.code, name: 'DM', key: gmKey }));
  await ok(request(gm, 'room:sync'));
  gm.me = j.me;
  const players = {};
  for (const name of names) {
    const s = await client();
    const pj = await ok(request(s, 'room:join', { code: r.code, name }));
    await ok(request(s, 'room:sync'));
    s.me = pj.me;
    players[name] = s;
  }
  return { code: r.code, gm, gmKey, players };
}
const cards = (socket) => socket.seen.filter((e) => e.event === 'chat:message' && e.data.kind === 'card' && e.data.card?.type === 'rulesref').map((e) => e.data);

test('health: the module loaded', async () => {
  const h = await (await fetch(`${srv.url}/api/health`)).json();
  assert.ok(!(h.modules?.failed ?? h.failed ?? []).includes('rulesref'));
  assert.ok(srv.services.rulesref.sections().length >= 100);
  assert.equal(srv.services.rulesref.search('grapled')[0].id, 'grappled');
});

test('chat: /rule and /condition post cards with the chosen visibility (live and history)', async () => {
  const { gm, players } = await room(['Ana', 'Bo']);
  const { Ana: ana, Bo: bo } = players;

  const pub = await ok(request(ana, 'chat:send', { text: '/rule grapled' }));
  assert.equal(pub.message.card.id, 'grappled');
  assert.equal(pub.message.card.kind, 'rule');
  assert.ok(pub.message.card.blocks.length > 0);
  await wait(100);
  for (const s of [gm, ana, bo]) assert.ok(cards(s).some((c) => c.card.id === 'grappled'), 'everyone sees a public card');

  const secret = await ok(request(ana, 'chat:send', { text: '/rule -gm three-quarters cover' }));
  assert.equal(secret.message.card.id, 'cover');
  assert.equal(secret.message.visibility, 'gm');
  const mine = await ok(request(bo, 'chat:send', { text: '/condition stun -me' }));
  assert.equal(mine.message.card.id, 'stunned');
  await wait(100);
  assert.ok(cards(gm).some((c) => c.id === secret.message.id), 'GM sees the -gm card');
  assert.ok(!cards(bo).some((c) => c.id === secret.message.id), 'other players do not');
  assert.ok(!cards(gm).some((c) => c.id === mine.message.id), 'nobody else sees a -me card, not even the GM');
  assert.ok(!cards(ana).some((c) => c.id === mine.message.id));
  assert.ok(!JSON.stringify(bo.seen).includes('three-quarters cover has a +5'), 'no text of the GM card reaches Bo');

  // History on resync is filtered the same way.
  bo.seen.length = 0;
  await ok(request(bo, 'room:sync'));
  const hist = bo.seen.find((e) => e.event === 'chat:history').data;
  assert.ok(hist.some((m) => m.id === pub.message.id));
  assert.ok(!hist.some((m) => m.id === secret.message.id));

  // /condition only finds conditions; unknown queries fail without posting.
  const bad = await request(ana, 'chat:send', { text: '/condition fireball' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /No condition matches/);
  assert.equal((await request(ana, 'chat:send', { text: '/rule' })).ok, false);
  assert.equal((await request(ana, 'chat:send', { text: '/rule qwxzzv' })).ok, false);
  // /help lists the commands.
  ana.seen.length = 0;
  await ok(request(ana, 'chat:send', { text: '/help' }));
  const help = ana.seen.find((e) => e.event === 'chat:message')?.data.text ?? '';
  assert.match(help, /\/rule <query>/);
  assert.match(help, /\/condition <name>/);
});

test('chat: /spell and /rule reach the spell compendium when it is there', async (t) => {
  if (!srv.services.spells) return t.skip('spells module not present');
  const { players } = await room(['Ana']);
  const res = await ok(request(players.Ana, 'chat:send', { text: '/spell firebal' }));
  assert.equal(res.message.card.kind, 'spell');
  assert.equal(res.message.card.title, 'Fireball');
  const r2 = await ok(request(players.Ana, 'chat:send', { text: '/rule magic missile' }));
  assert.equal(r2.message.card.kind, 'spell');
});

test('search across compendiums: monsters only for the GM; get/post entries', async () => {
  const { gm, players } = await room(['Ana']);
  const ana = players.Ana;
  const g = await ok(request(gm, 'rulesref:search', { q: 'goblin' }));
  assert.ok(g.monsters.some((m) => m.id === 'goblin'));
  const p = await ok(request(ana, 'rulesref:search', { q: 'goblin' }));
  assert.deepEqual(p.monsters, []);
  assert.equal((await request(ana, 'rulesref:get', { kind: 'monster', id: 'goblin' })).ok, false);
  const m = await ok(request(gm, 'rulesref:get', { kind: 'monster', id: 'goblin' }));
  assert.equal(m.entry.title, 'Goblin');
  if (srv.services.partyinv) {
    const items = await ok(request(ana, 'rulesref:search', { q: 'rope' }));
    assert.ok(items.items.length > 0);
  }
  const rule = await ok(request(ana, 'rulesref:get', { kind: 'rule', id: 'cover' }));
  assert.equal(rule.entry.title, 'Cover');
  assert.equal((await request(ana, 'rulesref:get', { kind: 'bogus', id: 'x' })).ok, false);
  assert.equal((await request(ana, 'rulesref:get', { kind: 'rule', id: 'nope' })).ok, false);
  const posted = await ok(request(ana, 'rulesref:post', { kind: 'rule', id: 'prone', visibility: 'self' }));
  assert.equal(posted.message.visibility, 'self');
  assert.equal((await request(ana, 'rulesref:post', { kind: 'monster', id: 'goblin' })).ok, false, 'players cannot post monster cards');
});

test('GM screen: GM-only handlers, layouts per GM, party overview, quick NPC', async () => {
  const { gm, players } = await room(['Ana']);
  const ana = players.Ana;
  for (const [ev, data] of [['gmscreen:layout', { layout: {} }], ['gmscreen:party', {}], ['gmscreen:watch', { on: true }], ['gmscreen:npc', {}]]) {
    assert.equal((await request(ana, ev, data)).ok, false, `${ev} refused for players`);
  }
  // The GM got the default layout on sync.
  assert.ok(gm.seen.some((e) => e.event === 'gmscreen:layout'));
  const saved = await ok(request(gm, 'gmscreen:layout', { layout: { panels: ['dc', 'rule:grappled', 'rule:nope', 'evil'], collapsed: ['dc'], columns: 2 } }));
  assert.deepEqual(saved.layout, { panels: ['dc', 'rule:grappled'], collapsed: ['dc'], columns: 2 });
  gm.seen.length = 0;
  await ok(request(gm, 'room:sync'));
  assert.deepEqual(gm.seen.find((e) => e.event === 'gmscreen:layout').data.layout, saved.layout);
  assert.ok(!ana.seen.some((e) => e.event === 'gmscreen:layout'), 'players never get GM layouts');

  // Party overview from a player's sheet.
  if (srv.services.sheets) {
    const created = await ok(request(ana, 'sheets:create', { name: 'Thalia', data: { name: 'Thalia', level: 5, ac: 16, hp: 30, hpMax: 38, abilities: { str: 10, dex: 14, con: 12, int: 14, wis: 16, cha: 8 }, skills: { perception: 1, insight: 2 } } }));
    assert.ok(created.sheet?.id ?? created.id);
    await ok(request(gm, 'gmscreen:watch', { on: true }));
    const res = await ok(request(gm, 'gmscreen:party', {}));
    const t = res.party.find((p) => p.name === 'Thalia');
    assert.ok(t, 'PC listed');
    assert.equal(t.ac, 16);
    assert.equal(t.hp, 30);
    assert.equal(t.hpMax, 38);
    // Level 5: PB +3. Perception proficient: 10 + 3 + 3 = 16; Insight expertise: 10 + 3 + 6 = 19; Investigation: 10 + 2 = 12.
    assert.equal(t.perception, 16);
    assert.equal(t.insight, 19);
    assert.equal(t.investigation, 12);
    // A sheet change is pushed to the watching GM (batched).
    const sheetId = created.sheet?.id ?? created.id;
    gm.seen.length = 0;
    await ok(request(ana, 'sheets:update', { id: sheetId, ops: [{ op: 'set', path: ['hp'], value: 12 }] }));
    await wait(450);
    const push = gm.seen.filter((e) => e.event === 'gmscreen:party').at(-1);
    assert.ok(push, 'pushed');
    assert.equal(push.data.party.find((p) => p.name === 'Thalia').hp, 12);
    assert.ok(!ana.seen.some((e) => e.event === 'gmscreen:party'), 'never to players');
    assert.equal(push.data.party[0].skills, undefined, 'skill tables stay on the server');

    // Secret group check: one roll per PC, GM eyes only.
    ana.seen.length = 0;
    const gc = await ok(request(gm, 'gmscreen:groupcheck', { skill: 'perception', label: 'Perception' }));
    assert.equal(gc.results.length, 1);
    assert.equal(gc.results[0].bonus, 6);
    assert.ok(gc.results[0].total >= 7 && gc.results[0].total <= 26);
    assert.equal(gc.message.visibility, 'gm');
    await wait(100);
    assert.ok(!JSON.stringify(ana.seen).includes('Secret group check'), 'players never see the group check');
    assert.equal((await request(gm, 'gmscreen:groupcheck', { skill: 'flying' })).ok, false);
    assert.equal((await request(ana, 'gmscreen:groupcheck', { skill: 'perception' })).ok, false);
  }

  if (srv.services.generators) {
    const n = await ok(request(gm, 'gmscreen:npc', { ancestry: 'dwarf' }));
    assert.ok(n.npc.name.length > 1);
    assert.equal(n.npc.ancestry, 'Dwarf');
  }
});

test('backup: GM screen layouts survive a restore, mapped to the importing GM', async () => {
  const { code, gm } = await room([]);
  await ok(request(gm, 'gmscreen:layout', { layout: { panels: ['party', 'rule:cover'], collapsed: [], columns: 4 } }));
  const { buffer } = await srv.services.backup.exportRoom(code);
  const imp = await srv.services.backup.importArchive(buffer, { gmName: 'DM' });
  const newCode = imp.room?.code ?? imp.code;
  const st = srv.rooms.getState(newCode, 'gmscreen', null);
  const layouts = Object.values(st?.layouts ?? {});
  assert.equal(layouts.length, 1);
  assert.deepEqual(layouts[0], { panels: ['party', 'rule:cover'], collapsed: [], columns: 4 });
});
