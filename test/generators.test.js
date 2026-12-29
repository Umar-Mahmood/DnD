import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import {
  GENERATORS, TYPES, generate, rerollLine, rerollAll, toggleLock, recipeOf, normalizeRecipe, parseCommand, toText, toMarkdown, formatCp, npcSheetData, SHOP_KINDS,
} from '../public/js/modules/generators-core.js';
import { createRng, hashSeed, rollTable, w } from '../public/js/modules/generators-engine.js';
import { EQUIPMENT, MAGIC_ITEMS, SRD_ATTRIBUTION } from '../public/js/modules/generators-srd.js';
import * as D from '../public/js/modules/generators-data.js';
import { cleanState } from '../server/modules/generators/index.js';

const quiet = { log() {}, info() {}, warn() {}, error() {} };

/** Every option combination's first choices plus a sweep of seeds. */
function* sweep(n = 120) {
  for (const type of TYPES) {
    const g = GENERATORS[type];
    for (let i = 0; i < n; i++) {
      const opts = {};
      for (const [j, o] of g.options.entries()) opts[o.key] = o.choices[(i + j * 3) % o.choices.length][0];
      yield generate({ type, seed: `t${i}`, opts });
    }
  }
}

// ------------------------------------------------------------------ engine

test('engine: seeded RNG is deterministic and roughly uniform', () => {
  const a = createRng('abc');
  const b = createRng('abc');
  const xs = Array.from({ length: 50 }, () => a.next());
  assert.deepEqual(xs, Array.from({ length: 50 }, () => b.next()));
  assert.notDeepEqual(xs, Array.from({ length: 50 }, createRng('abd').next));
  assert.equal(hashSeed('x'), hashSeed('x'));
  const r = createRng('uniform');
  const counts = [0, 0, 0, 0];
  for (let i = 0; i < 8000; i++) counts[r.int(0, 3)]++;
  for (const c of counts) assert.ok(c > 1700 && c < 2300, `bucket ${c}`);
});

test('engine: weighted picks, dice, sample, expand, rollTable', () => {
  const r = createRng('weights');
  let heavy = 0;
  for (let i = 0; i < 4000; i++) if (r.pick([w(9, 'a'), w(1, 'b')]) === 'a') heavy++;
  assert.ok(heavy > 3400 && heavy < 3800, `${heavy}`);
  for (let i = 0; i < 200; i++) {
    const d = r.dice('3d6+2');
    assert.ok(d >= 5 && d <= 20);
    const m = r.dice('2d6x100');
    assert.ok(m >= 200 && m <= 1200 && m % 100 === 0);
  }
  assert.equal(r.dice('7'), 7);
  assert.throws(() => r.dice('lots'));
  assert.equal(new Set(r.sample(['a', 'b', 'c', 'd'], 4)).size, 4);
  assert.equal(r.sample(['a'], 3).length, 1);
  assert.equal(r.expand('{x} and {missing}', { x: ['{y}'], y: ['deep'] }), 'deep and {missing}');
  assert.deepEqual(rollTable(['a', 'b', 'c'], 's1'), rollTable(['a', 'b', 'c'], 's1'));
  assert.throws(() => r.pick([]));
});

// ------------------------------------------------------------------ determinism

test('determinism: the same recipe gives the same result; seeds differ', () => {
  for (const type of TYPES) {
    const a = generate({ type, seed: 'fixed1' });
    const b = generate({ type, seed: 'fixed1' });
    assert.deepEqual(a, b, type);
    const texts = new Set();
    for (let i = 0; i < 8; i++) texts.add(toText(generate({ type, seed: `vary${i}` }), { seed: false }));
    assert.ok(texts.size >= 6, `${type}: seeds should vary the output (${texts.size} distinct)`);
  }
  // Known output stays stable across releases of the same tables (spot check).
  const npc = generate({ type: 'npc', seed: 'demo1' });
  assert.equal(npc.seed, 'demo1');
  assert.equal(npc.title, npc.lines.find((l) => l.key === 'name').text);
});

test('determinism: rerolling one line changes only that line (and derived lines)', () => {
  for (const type of TYPES) {
    const base = generate({ type, seed: 'reroll' });
    for (const line of base.lines.filter((l) => !l.derived)) {
      let changed = null;
      for (let n = 0; n < 12 && !changed; n++) {
        const next = generate(rerollLine(recipeOf(base), line.key, `alt${n}`));
        if (next.lines.find((l) => l.key === line.key).text !== line.text) changed = next;
      }
      if (!changed) continue; // tiny tables (e.g. a fixed shop trade) may not change
      for (const other of changed.lines) {
        if (other.key === line.key || other.derived) continue;
        const before = base.lines.find((l) => l.key === other.key);
        // Lines that build on the rerolled one (name from ancestry, menu prices from quality) may move.
        const dependent = ['name', 'age', 'purpose', 'sense', 'feature', 'precip', 'room'].includes(other.key) || /^(dish|drink|item|magic|t\d|patron)/.test(other.key);
        if (!dependent) assert.equal(other.text, before.text, `${type}: rerolling ${line.key} changed ${other.key}`);
      }
      // Reproducible: the reroll recipe regenerates the same text.
      assert.deepEqual(generate(recipeOf(changed)), changed);
    }
  }
});

test('determinism: locked lines survive a new seed; unlock releases them', () => {
  const base = generate({ type: 'npc', seed: 'lockme', opts: { ancestry: 'dwarf' } });
  let rec = toggleLock(base, 'name');
  rec = toggleLock(generate(rec), 'secret');
  const name = base.lines.find((l) => l.key === 'name').text;
  const secret = base.lines.find((l) => l.key === 'secret').text;
  const rolled = generate(rerollAll(rec, 'another'));
  assert.equal(rolled.seed, 'another');
  assert.equal(rolled.lines.find((l) => l.key === 'name').text, name);
  assert.equal(rolled.lines.find((l) => l.key === 'secret').text, secret);
  assert.ok(rolled.lines.find((l) => l.key === 'name').locked);
  assert.notEqual(toText(rolled), toText(base));
  const unlocked = generate(toggleLock(rolled, 'name'));
  assert.equal(unlocked.lines.find((l) => l.key === 'name').locked, false);
  // A locked ancestry still drives the name (meta is recovered from the text).
  const elf = generate(toggleLock(generate({ type: 'npc', seed: 'e1', opts: { ancestry: 'elf' } }), 'ancestry'));
  assert.equal(generate(rerollAll(elf, 'zz9')).lines[0].text, 'Elf');
  // Derived lines cannot be locked.
  const loot = generate({ type: 'loot', seed: 'l1' });
  assert.deepEqual(toggleLock(loot, 'total').locked, {});
});

// ------------------------------------------------------------------ coverage & quality

test('coverage: every generator, option and table produces non-empty output', () => {
  const seenOptions = new Map();
  let n = 0;
  for (const r of sweep()) {
    n++;
    assert.ok(r.title && !/undefined|null|NaN|\{/.test(r.title), `${r.type} title "${r.title}"`);
    assert.ok(r.lines.length >= 3, `${r.type} has lines`);
    const keys = new Set();
    for (const l of r.lines) {
      assert.ok(!keys.has(l.key), `${r.type} duplicate key ${l.key}`);
      keys.add(l.key);
      assert.ok(l.label && l.text && l.text !== '—', `${r.type}.${l.key} empty`);
      assert.ok(!/undefined|null|NaN|\{[a-zA-Z]/.test(l.text), `${r.type}.${l.key}: "${l.text}"`);
    }
    for (const [k, v] of Object.entries(r.opts)) seenOptions.set(`${r.type}.${k}.${v}`, true);
  }
  assert.ok(n >= TYPES.length * 100);
  for (const type of TYPES) for (const o of GENERATORS[type].options) for (const [v] of o.choices) assert.ok(seenOptions.has(`${type}.${o.key}.${v}`), `${type} ${o.key}=${v} never generated`);
  assert.deepEqual(TYPES.sort(), ['dungeon', 'hook', 'loot', 'names', 'npc', 'shop', 'tavern', 'trinket', 'weather'].sort());
});

test('coverage: names come from every culture and every ancestry', () => {
  const cultures = new Set();
  for (const a of Object.keys(D.ANCESTRIES)) {
    for (let i = 0; i < 40; i++) {
      const r = generate({ type: 'npc', seed: `${a}${i}`, opts: { ancestry: a } });
      assert.equal(r.lines[0].text, D.ANCESTRIES[a].label);
      assert.match(r.lines[1].text, /^[A-Z][a-z'-]+/);
    }
    for (const c of D.ANCESTRIES[a].cultures) cultures.add(c);
  }
  assert.deepEqual([...cultures].sort(), Object.keys(D.CULTURES).sort());
  for (const [key, c] of Object.entries(D.CULTURES)) {
    for (const g of ['f', 'm', 'n']) assert.ok(c.end[g]?.length, `${key} ${g} endings`);
    assert.ok(c.start.length >= 10, key);
  }
});

test('coverage: no duplicates inside one tavern menu, shop or hoard', () => {
  for (let i = 0; i < 200; i++) {
    for (const type of ['tavern', 'shop', 'trinket']) {
      const r = generate({ type, seed: `dup${i}` });
      const group = (p) => r.lines.filter((l) => l.key.startsWith(p)).map((l) => l.text.split(' — ')[0].split(' (')[0]);
      for (const p of ['dish', 'patron', 'item', 't']) {
        const xs = group(p);
        assert.equal(new Set(xs).size, xs.length, `${type} ${p}: ${xs}`);
      }
    }
  }
});

// ------------------------------------------------------------------ SRD only

const SRD_MAGIC = new Set(MAGIC_ITEMS.map((m) => m[0]));
const SRD_EQUIP = new Set(EQUIPMENT.map((e) => e[0]));

test('SRD: magic items and equipment in results are SRD names with SRD rarity/prices', () => {
  const rarityOf = new Map(MAGIC_ITEMS.map((m) => [m[0], m[1]]));
  const priceOf = new Map(EQUIPMENT.map((e) => [e[0], formatCp(e[1] * { cp: 1, sp: 10, gp: 100 }[e[2]])]));
  let magic = 0;
  let equip = 0;
  for (let i = 0; i < 400; i++) {
    for (const band of Object.keys(D.LOOT_BANDS)) {
      const r = generate({ type: 'loot', seed: `srd${i}`, opts: { band, mode: 'hoard' } });
      for (const l of r.lines.filter((x) => x.key.startsWith('magic'))) {
        magic++;
        assert.ok(SRD_MAGIC.has(l.meta.srd), `not SRD: ${l.meta.srd}`);
        assert.ok(l.text.startsWith(l.meta.srd));
        assert.ok(l.text.endsWith(`— ${rarityOf.get(l.meta.srd)}`), l.text);
        // Rarity follows the band (no legendary items in a CR 0-4 hoard).
        if (band === '0-4') assert.ok(!['very rare', 'legendary'].includes(l.meta.rarity), l.text);
      }
    }
    const shop = generate({ type: 'shop', seed: `srd${i}` });
    for (const l of shop.lines) {
      if (l.key.startsWith('item')) {
        equip++;
        assert.ok(SRD_EQUIP.has(l.meta.srd), `not SRD: ${l.meta.srd}`);
        assert.ok(l.text.includes(`— ${priceOf.get(l.meta.srd)} (`), `${l.text} should cost ${priceOf.get(l.meta.srd)}`);
      }
      if (l.key.startsWith('magic')) assert.ok(SRD_MAGIC.has(l.meta.srd), l.meta.srd);
    }
  }
  assert.ok(magic > 500 && equip > 1000);
});

test('SRD: data tables hold names only and carry the CC BY 4.0 attribution', () => {
  assert.match(SRD_ATTRIBUTION, /System Reference Document 5\.1.*CC BY 4\.0/);
  const src = fs.readFileSync(new URL('../public/js/modules/generators-srd.js', import.meta.url), 'utf8');
  assert.match(src, /Creative Commons Attribution 4\.0/);
  // Spot checks against SRD 5.1.
  const eq = (n) => EQUIPMENT.find((e) => e[0] === n);
  assert.deepEqual(eq('Longsword').slice(1, 3), [15, 'gp']);
  assert.deepEqual(eq('Plate Armor').slice(1, 3), [1500, 'gp']);
  assert.deepEqual(eq('Rope, hempen (50 feet)').slice(1, 3), [1, 'gp']);
  const mi = (n) => MAGIC_ITEMS.find((m) => m[0] === n)?.[1];
  assert.equal(mi('Bag of Holding'), 'uncommon');
  assert.equal(mi('Potion of Healing'), 'common');
  assert.equal(mi('Vorpal Sword'), 'legendary');
  assert.equal(mi('Orb of Dragonkind'), undefined, 'artifacts are not loot');
  // Well-known non-SRD items must not appear.
  for (const n of ['Hand of Vecna', 'Eye of Vecna', 'Orb of Dragonkind', 'Bag of Tricks (Gray)', 'Wand of Orcus']) assert.ok(!SRD_MAGIC.has(n), n);
  for (const row of MAGIC_ITEMS) assert.ok(['common', 'uncommon', 'rare', 'very rare', 'legendary'].includes(row[1]), row[0]);
  for (const [k, s] of Object.entries(SHOP_KINDS)) assert.ok(s.stock().length >= 6, `${k} stock`);
});

// ------------------------------------------------------------------ recipes, commands, output

test('recipes: untrusted input is normalised', () => {
  assert.throws(() => normalizeRecipe({ type: 'nope' }), /Unknown generator/);
  assert.throws(() => normalizeRecipe({ type: '__proto__' }), /Unknown generator/);
  const r = normalizeRecipe({ type: 'loot', seed: 'bad seed!', opts: { band: '99', mode: 'x' }, over: { coins: 'ok1', 'BAD KEY': 'x', gems: 'no way' }, locked: { coins: 'x'.repeat(900), trinket: '  a\u0000b  ', total: 5 } });
  assert.match(r.seed, /^[a-z0-9]{6}$/);
  assert.deepEqual(r.opts, { band: '0-4', mode: 'hoard' });
  assert.deepEqual(r.over, { coins: 'ok1' });
  assert.equal(r.locked.coins.length, 300);
  assert.equal(r.locked.trinket, 'a b');
  assert.ok(!('total' in r.locked));
  // Unknown line keys are dropped from the result's recipe.
  const g = generate({ type: 'npc', seed: 'k', locked: { nosuch: 'x' }, over: { other: 'abc' } });
  assert.deepEqual(g.locked, {});
  assert.deepEqual(g.over, {});
});

test('chat command arguments', () => {
  assert.deepEqual(parseCommand('npc dwarf f #abc'), { type: 'npc', seed: 'abc', opts: { ancestry: 'dwarf', gender: 'f' } });
  assert.deepEqual(parseCommand('loot cr5').opts, { band: '5-10' });
  assert.deepEqual(parseCommand('loot cr1/2 individual').opts, { band: '0-4', mode: 'individual' });
  assert.deepEqual(parseCommand('treasure cr20 seed=xyz'), { type: 'loot', seed: 'xyz', opts: { band: '17+' } });
  assert.equal(parseCommand('shop blacksmith').opts.kind, 'blacksmith');
  assert.equal(parseCommand('weather arctic winter').opts.climate, 'arctic');
  assert.equal(parseCommand('weather arctic winter').opts.season, 'winter');
  assert.equal(parseCommand('names ship').opts.kind, 'ship');
  assert.equal(parseCommand('dragons'), null);
  assert.equal(generate(parseCommand('loot cr12')).title, 'Treasure hoard (CR 11–16)');
});

test('output: text, markdown and NPC sheet data', () => {
  const npc = generate({ type: 'npc', seed: 'out1', opts: { ancestry: 'gnome', role: 'scholar' } });
  const text = toText(npc);
  assert.ok(text.startsWith(`${npc.title} (npc)`));
  assert.ok(text.endsWith('seed out1'));
  assert.ok(toMarkdown(npc).includes('- **Secret:**'));
  assert.ok(toMarkdown(generate({ type: 'shop', seed: 'x' })).includes('System Reference Document 5.1'));
  const data = npcSheetData(npc);
  assert.equal(data.name, npc.title);
  assert.equal(data.species, 'Gnome');
  assert.ok(D.ROLES.scholar.includes(data.background));
  assert.match(data.notes, /Secret: /);
  assert.equal(formatCp(250), '2 gp 5 sp');
  assert.equal(formatCp(4), '4 cp');
  assert.equal(formatCp(123456), '1,234 gp 5 sp 6 cp');
});

test('loot: values add up; individual treasure has no hoard items', () => {
  for (let i = 0; i < 100; i++) {
    const r = generate({ type: 'loot', seed: `v${i}`, opts: { band: '5-10', mode: 'hoard' } });
    const sum = r.lines.filter((l) => ['coins', 'gems', 'art'].includes(l.key)).reduce((s, l) => s + l.meta.gp, 0);
    assert.ok(r.lines.at(-1).text.startsWith(`≈ ${Math.round(sum).toLocaleString('en-US')} gp`), r.lines.at(-1).text);
    const ind = generate({ type: 'loot', seed: `v${i}`, opts: { band: '17+', mode: 'individual' } });
    assert.ok(!ind.lines.some((l) => /^(magic|gems|art)/.test(l.key)));
  }
  // A locked coin line still counts toward the total.
  const base = generate({ type: 'loot', seed: 'lockcoins', opts: { band: '0-4' } });
  const locked = generate(rerollAll(toggleLock(base, 'coins'), 'q2'));
  assert.equal(locked.lines[0].text, base.lines[0].text);
  assert.ok(locked.lines[0].meta.gp > 0);
});

// ------------------------------------------------------------------ server

let srv;
let dataDir;
const clients = [];
before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-gen-'));
  srv = await startServer({ port: 0, host: '127.0.0.1', dataDir, log: quiet });
});
after(async () => {
  for (const c of clients) c.disconnect();
  await srv.close();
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
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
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
function recordAll(socket) {
  const seen = [];
  socket.onAny((event, data) => seen.push({ event, data }));
  return seen;
}

async function setup(name = 'Gen Test') {
  const res = await fetch(`${srv.url}/api/rooms`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ roomName: name, playerName: 'DM' }) });
  const { room, key: gmKey } = await res.json();
  const gm = await client();
  await request(gm, 'room:join', { code: room.code, name: 'DM', key: gmKey });
  const favs = nextEvent(gm, 'gen:favorites');
  await request(gm, 'room:sync');
  await favs;
  const alice = await client();
  const join = await request(alice, 'room:join', { code: room.code, name: 'Alice' });
  const aliceSeen = recordAll(alice);
  const settings = nextEvent(alice, 'gen:settings');
  await request(alice, 'room:sync');
  assert.deepEqual(await settings, { players: false });
  return { room, gm, gmKey, alice, aliceSeen, aliceId: join.me.id };
}

test('server: GM-only by default; roll, post, whisper and /gen', async () => {
  const { gm, alice, aliceSeen } = await setup();
  const recipe = { type: 'npc', seed: 'srv1', opts: { ancestry: 'halfling' } };

  const rolled = await request(gm, 'gen:roll', { recipe });
  assert.equal(rolled.ok, true, rolled.error);
  assert.deepEqual(rolled.result, generate(recipe));
  assert.equal((await request(gm, 'gen:roll', { recipe: { type: 'nope' } })).ok, false);

  // Players are refused everything while the GM has not opened the generators.
  for (const [ev, data] of [['gen:roll', { recipe }], ['gen:post', { recipe, to: 'chat' }], ['gen:journal', { recipe }], ['gen:npc', { recipe }], ['gen:fav:add', { recipe }], ['gen:settings', { players: true }]]) {
    const res = await request(alice, ev, data);
    assert.equal(res.ok, false, ev);
  }
  const cmd = await request(alice, 'chat:send', { text: '/gen npc' });
  assert.equal(cmd.ok, false);
  assert.match(cmd.error, /GM/);

  // Whisper to the GM: Alice never sees it.
  const whisper = await request(gm, 'gen:post', { recipe, to: 'gm' });
  assert.equal(whisper.ok, true, whisper.error);
  assert.equal(whisper.message.visibility, 'gm');
  assert.ok(whisper.message.text.includes(generate(recipe).title));
  // /gen goes to the GM only too.
  const gen = await request(gm, 'chat:send', { text: '/gen loot cr5 #abc' });
  assert.equal(gen.ok, true, gen.error);
  assert.ok(gen.message.text.startsWith('Treasure hoard (CR 5–10)'));
  assert.ok(gen.message.text.endsWith('seed abc'));
  assert.equal((await request(gm, 'chat:send', { text: '/gen wizards' })).ok, false);
  const help = nextEvent(gm, 'chat:message', (m) => m.ephemeral);
  await request(gm, 'chat:send', { text: '/help' });
  assert.match((await help).text, /\/gen /);

  // Posted publicly: Alice gets it.
  const pub = nextEvent(alice, 'chat:message', (m) => m.text.includes('seed srv1'));
  assert.equal((await request(gm, 'gen:post', { recipe, to: 'chat' })).ok, true);
  await pub;
  await wait(100);
  const leaked = aliceSeen.filter((e) => e.event === 'chat:message' && e.data.visibility === 'gm');
  assert.deepEqual(leaked, []);
  assert.ok(!aliceSeen.some((e) => e.event === 'gen:favorites'));
});

test('server: send to journal (GM secret), NPC sheet + linked GM-layer token', async () => {
  const { room, gm, aliceSeen } = await setup('Gen Journal');
  const recipe = { type: 'npc', seed: 'npc1', opts: { ancestry: 'tiefling', role: 'criminal' }, locked: { secret: 'Is secretly the baron.' } };
  const result = generate(recipe);

  const j = await request(gm, 'gen:journal', { recipe });
  assert.equal(j.ok, true, j.error);
  const entry = srv.services.journal.get(room.code, j.entry.id);
  assert.equal(entry.title, result.title);
  assert.equal(entry.vis, 'private');
  assert.ok(entry.body.includes('Is secretly the baron.'));
  assert.equal(entry.folder, 'Generated');

  const sheetOnly = await request(gm, 'gen:npc', { recipe });
  assert.equal(sheetOnly.ok, true, sheetOnly.error);
  assert.equal(sheetOnly.tokenId, null);
  const sheet = srv.services.sheets.get(room.code, sheetOnly.sheetId);
  assert.equal(sheet.data.name, result.title);
  assert.equal(sheet.data.species, 'Tiefling');
  assert.ok(sheet.private, 'NPC sheets are private');
  assert.equal(sheet.ownerId, null);

  const withToken = await request(gm, 'gen:npc', { recipe, token: true, x: 140, y: 210 });
  assert.equal(withToken.ok, true, withToken.error);
  const token = srv.services.tokens.get(room.code, withToken.tokenId);
  assert.equal(token.name, result.title.slice(0, 32));
  assert.equal(token.layer, 'gm');
  assert.equal(srv.services.sheetlink.sheetOf(room.code, token.id), withToken.sheetId);
  assert.equal((await request(gm, 'gen:npc', { recipe: { type: 'loot', seed: 'x' } })).ok, false);

  await wait(150);
  const names = JSON.stringify(aliceSeen);
  assert.ok(!names.includes('Is secretly the baron.'), 'the GM secret and NPC sheet never reach players');
  assert.ok(!names.includes(withToken.tokenId), 'the GM-layer token is hidden from players');
});

test('server: favourites (GM only, persisted) and the player toggle', async () => {
  const { room, gm, alice, aliceSeen } = await setup('Gen Favs');
  const recipe = { type: 'tavern', seed: 'fav1', opts: { quality: 'wealthy' }, locked: { name: 'The Gilded Toad' } };
  const pushed = nextEvent(gm, 'gen:favorites', (s) => s.favorites.length === 1);
  const add = await request(gm, 'gen:fav:add', { recipe });
  assert.equal(add.ok, true, add.error);
  assert.equal(add.favorite.name, 'The Gilded Toad');
  assert.deepEqual(generate(add.favorite.recipe), generate(recipe));
  await pushed;
  assert.equal((await request(gm, 'gen:fav:rename', { id: add.favorite.id, name: 'Our inn' })).ok, true);
  const st = await request(gm, 'gen:fav:add', { recipe: { type: 'weather', seed: 'w1' }, name: 'Storm day' });
  assert.equal(st.ok, true, st.error);
  assert.equal((await request(gm, 'gen:fav:remove', { id: st.favorite.id })).ok, true);
  assert.equal((await request(gm, 'gen:fav:remove', { id: st.favorite.id })).ok, false);

  // Re-sync shows the stored list to the GM only.
  const again = nextEvent(gm, 'gen:favorites');
  await request(gm, 'room:sync');
  const favs = (await again).favorites;
  assert.deepEqual(favs.map((f) => f.name), ['Our inn']);
  await wait(100);
  assert.ok(!aliceSeen.some((e) => e.event === 'gen:favorites'));

  // Let players in: they can roll and post, never favourite or make sheets.
  const told = nextEvent(alice, 'gen:settings', (s) => s.players === true);
  assert.equal((await request(gm, 'gen:settings', { players: true })).ok, true);
  await told;
  assert.equal((await request(alice, 'gen:roll', { recipe })).ok, true);
  const shown = await request(alice, 'gen:post', { recipe, to: 'gm' });
  assert.equal(shown.ok, true, shown.error);
  const note = await request(alice, 'gen:journal', { recipe: { type: 'hook', seed: 'h1' } });
  assert.equal(note.ok, true, note.error);
  assert.equal((await request(alice, 'gen:fav:add', { recipe })).ok, false);
  assert.equal((await request(alice, 'gen:npc', { recipe: { type: 'npc', seed: 'p' } })).ok, false);
  const cmd = await request(alice, 'chat:send', { text: '/gen weather desert' });
  assert.equal(cmd.ok, true, cmd.error);
  assert.equal((await request(gm, 'gen:settings', { players: false })).ok, true);
  assert.equal((await request(alice, 'gen:roll', { recipe })).ok, false);

  // Backup: export and restore into a new room keeps favourites, not stale ids.
  const { buffer } = await srv.services.backup.exportRoom(room.code);
  const restored = await srv.services.backup.importArchive(buffer, { gmName: 'DM' });
  const gm2 = await client();
  await request(gm2, 'room:join', { code: restored.room.code, name: 'DM', key: restored.key });
  const favs2 = nextEvent(gm2, 'gen:favorites');
  await request(gm2, 'room:sync');
  const list2 = (await favs2).favorites;
  assert.deepEqual(list2.map((f) => f.name), ['Our inn']);
  assert.notEqual(list2[0].id, favs[0].id);
  assert.deepEqual(generate(list2[0].recipe), generate(favs[0].recipe));
});

test('backup contributor: cleanState drops invalid favourites', () => {
  const s = cleanState({ players: 'yes', favorites: [null, { name: 'x', recipe: { type: 'bad' } }, { id: 'gf_000000000000', name: ' A  b ', recipe: { type: 'npc', seed: 'abc' } }, { recipe: { type: 'npc', seed: 'bad seed' } }] });
  assert.equal(s.players, false);
  assert.equal(s.favorites.length, 1);
  assert.equal(s.favorites[0].name, 'A b');
  assert.equal(s.favorites[0].id, 'gf_000000000000');
  assert.notEqual(cleanState(s, { fresh: true }).favorites[0].id, 'gf_000000000000');
  assert.equal(cleanState({ favorites: Array.from({ length: 300 }, () => ({ recipe: { type: 'npc', seed: 'a' } })) }).favorites.length, 200);
});
