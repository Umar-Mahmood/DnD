// F-049 shared party inventory: coin math, splits, sheet transfers,
// permissions, hidden items, undo, loot drops, chat cards and backup.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import {
  cleanCoins, coinValueCp, consolidate, exchange, splitCoins, splitDelta, addCoins, fairSplitItems, encumbrance, parseLootText,
  lootFromResult, itemView, formatCoins, coinWeight, InvError,
} from '../public/js/modules/partyinv-logic.js';
import { generate } from '../public/js/modules/generators-core.js';
import { srdItems } from '../server/modules/partyinv/index.js';

const quiet = { log() {}, info() {}, warn() {}, error() {} };

// ------------------------------------------------------------ pure logic

test('coins: SRD exchange rates, consolidate, exchange', () => {
  assert.equal(coinValueCp({ cp: 1, sp: 1, ep: 1, gp: 1, pp: 1 }), 1 + 10 + 50 + 100 + 1000);
  assert.deepEqual(consolidate({ cp: 1234, sp: 0, ep: 3, gp: 0, pp: 0 }), { cp: 4, sp: 8, ep: 0, gp: 3, pp: 1 });
  assert.deepEqual(consolidate({ cp: 150, sp: 0, ep: 0, gp: 0, pp: 0 }, { ep: true }), { cp: 0, sp: 0, ep: 1, gp: 1, pp: 0 });
  assert.deepEqual(consolidate({ cp: 0, sp: 0, ep: 0, gp: 25, pp: 0 }, { pp: false }), { cp: 0, sp: 0, ep: 0, gp: 25, pp: 0 });
  assert.deepEqual(exchange('gp', 'sp', 3), { cp: 0, sp: 30, ep: 0, gp: -3, pp: 0 });
  assert.deepEqual(exchange('ep', 'gp', 4), { cp: 0, sp: 0, ep: -4, gp: 2, pp: 0 });
  assert.throws(() => exchange('sp', 'gp', 3), InvError); // 3 sp is not whole gold
  assert.throws(() => exchange('gp', 'gp', 1), InvError);
  assert.throws(() => addCoins({ gp: 1 }, { gp: -2 }), /Not enough gold/);
  assert.deepEqual(cleanCoins({ gp: '12', sp: -4, pp: 2.9 }), { cp: 0, sp: 0, ep: 0, gp: 12, pp: 2 });
  assert.deepEqual(cleanCoins({ gp: -4 }, { signed: true }).gp, -4);
  assert.throws(() => cleanCoins({ gp: 'lots' }), InvError);
  assert.equal(formatCoins({ cp: 5, gp: 1200 }), '1,200 gp, 5 cp');
  assert.equal(coinWeight({ gp: 100, sp: 25 }), 2.5); // fifty coins weigh a pound
});

test('split: equal value shares, remainder at most n-1 cp, delta leaves the remainder', () => {
  const src = { cp: 0, sp: 0, ep: 0, gp: 10, pp: 0 };
  const r = splitCoins(src, 3);
  assert.deepEqual(r.shares[0], { cp: 3, sp: 3, ep: 0, gp: 3, pp: 0 });
  assert.equal(r.shares.length, 3);
  assert.deepEqual(r.remainder, { cp: 1, sp: 0, ep: 0, gp: 0, pp: 0 });
  assert.equal(r.each * 3 + coinValueCp(r.remainder), coinValueCp(src));
  assert.deepEqual(addCoins(src, splitDelta(src, r)), r.remainder);
  // Without conversion, denominations stay and leftovers remain.
  const k = splitCoins({ cp: 0, sp: 5, ep: 1, gp: 7, pp: 0 }, 2, { convert: false });
  assert.deepEqual(k.shares[0], { cp: 0, sp: 2, ep: 0, gp: 3, pp: 0 });
  assert.deepEqual(k.remainder, { cp: 0, sp: 1, ep: 1, gp: 1, pp: 0 });
  // Property sweep: value is conserved and the remainder is tiny.
  for (let i = 0; i < 300; i++) {
    const c = { cp: (i * 7) % 23, sp: (i * 5) % 17, ep: i % 3, gp: (i * 13) % 101, pp: i % 4 };
    const n = 1 + (i % 6);
    const s = splitCoins(c, n);
    assert.equal(s.each * n + coinValueCp(s.remainder), coinValueCp(c));
    assert.ok(coinValueCp(s.remainder) < n, `remainder ${coinValueCp(s.remainder)} for n=${n}`);
    for (const sh of s.shares) assert.deepEqual(sh, s.shares[0]);
  }
  assert.throws(() => splitCoins(src, 0), InvError);
});

test('fair item split balances value', () => {
  const items = [{ id: 'a', qty: 1, value: 500 }, { id: 'b', qty: 4, value: 100 }, { id: 'c', qty: 2, value: 50 }, { id: 'd', qty: 1, value: 0 }];
  const { shares, totals } = fairSplitItems(items, 2);
  assert.deepEqual(totals, [500, 500]);
  const count = (id) => shares.flat().filter((x) => x.id === id).reduce((s, x) => s + x.qty, 0);
  assert.equal(count('b'), 4);
  assert.equal(count('c'), 2);
  assert.equal(count('d'), 1);
  const three = fairSplitItems([{ id: 'x', qty: 9, value: 10 }], 3);
  assert.deepEqual(three.totals, [30, 30, 30]);
});

test('encumbrance: SRD carrying capacity and the variant', () => {
  const data = (str, lb, currency = {}) => ({ abilities: { str }, inventory: [{ qty: 1, weight: lb }], currency });
  const e = encumbrance(data(10, 100));
  assert.equal(e.capacity, 150);
  assert.equal(e.push, 300);
  assert.equal(e.status, 'ok');
  assert.equal(encumbrance(data(10, 151)).status, 'over');
  assert.equal(encumbrance(data(10, 301)).status, 'immobile');
  assert.equal(encumbrance(data(10, 51), { variant: true }).status, 'encumbered');
  assert.equal(encumbrance(data(10, 51), { variant: true }).speed, -10);
  assert.equal(encumbrance(data(10, 101), { variant: true }).status, 'heavy');
  assert.equal(encumbrance(data(10, 50), { variant: true }).status, 'ok');
  assert.equal(encumbrance(data(10, 0, { gp: 500 }), { coins: true }).weight, 10);
});

test('loot parsing: pasted text and generator results', () => {
  const p = parseLootText('250 gp, 30 sp\n3x Potion of healing\nRope, hempen (50 feet)\nSilver ewer (25 gp)\nTorch x5\n- Cloak of Elvenkind — uncommon\n\n2 Ruby - 500 gp');
  assert.deepEqual(p.coins, { cp: 0, sp: 30, ep: 0, gp: 250, pp: 0 });
  assert.deepEqual(p.items.map((i) => [i.name, i.qty, i.value]), [
    ['Potion of healing', 3, 0],
    ['Rope, hempen (50 feet)', 1, 0],
    ['Silver ewer', 1, 25],
    ['Torch', 5, 0],
    ['Cloak of Elvenkind', 1, 0],
    ['Ruby', 2, 500],
  ]);
  let saw = 0;
  for (let i = 0; i < 60; i++) {
    const res = generate({ type: 'loot', seed: `pl${i}`, opts: { band: '11-16', mode: 'hoard' } });
    const loot = lootFromResult(res);
    assert.ok(coinValueCp(loot.coins) > 0);
    for (const it of loot.items) assert.ok(it.name && it.qty >= 1);
    const magic = loot.items.filter((x) => x.tags.includes('magic'));
    for (const m of magic) {
      saw++;
      assert.ok(srdItems().byName.has(m.srdName.toLowerCase()), `SRD item ${m.srdName}`);
    }
  }
  assert.ok(saw > 10);
});

test('SRD item data: SRD 5.1 only, with rules text for magic items', () => {
  const { list, byName } = srdItems();
  assert.ok(list.length > 500);
  assert.match(byName.get('bag of holding').t, /500 pounds/);
  assert.equal(byName.get('rope, hempen (50 feet)').w, 10);
  assert.equal(byName.get('longsword').v, 15);
  // Not SRD (Monster Manual / DMG-only names) must not be present.
  for (const n of ['vorpal sword', 'deck of many things']) assert.ok(byName.has(n), n);
  for (const n of ['blackrazor', 'wave', 'bag of bounty', 'sword of kas']) assert.ok(!byName.has(n), n);
  for (const it of list) assert.ok(it.k && it.n && typeof it.t === 'string');
});

test('item views: hidden items vanish, unidentified ones show only the placeholder', () => {
  const base = { id: 'i1', name: 'Potion of Poison', qty: 2, weight: 0.5, value: 100, notes: 'cursed', tags: ['potion'], srd: 'potion-of-poison', hidden: false, unid: true, alias: 'Red potion', addedBy: 'p1' };
  assert.deepEqual(itemView(base, false), { id: 'i1', name: 'Red potion', qty: 2, weight: 0.5, value: null, notes: '', tags: [], srd: null, unid: true });
  assert.equal(itemView({ ...base, hidden: true }, false), null);
  assert.equal(itemView(base, true).name, 'Potion of Poison');
  const plain = itemView({ ...base, unid: false }, false);
  assert.equal(plain.alias, undefined);
  assert.equal(plain.addedBy, undefined);
});

// ------------------------------------------------------------ server

let srv;
let dataDir;
const clients = [];
before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-pinv-'));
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
async function ok(socket, event, data) {
  const res = await request(socket, event, data);
  assert.equal(res.ok, true, `${event}: ${res.error}`);
  await wait(30); // stay well inside the per-socket rate limits
  return res;
}
async function no(socket, event, data, re) {
  const res = await request(socket, event, data);
  assert.equal(res.ok, false, `${event} should fail`);
  if (re) assert.match(res.error, re);
  await wait(30);
  return res;
}
function record(socket) {
  const seen = [];
  socket.onAny((event, data) => seen.push({ event, data }));
  return seen;
}
const state = async (socket) => (await ok(socket, 'partyinv:get')).state;
const sheetOf = async (socket, id) => (await ok(socket, 'sheets:get', { id })).sheet.data;

async function setup(name = 'Loot Table') {
  const res = await fetch(`${srv.url}/api/rooms`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ roomName: name, playerName: 'DM' }) });
  const { room, key: gmKey } = await res.json();
  const gm = await client();
  await request(gm, 'room:join', { code: room.code, name: 'DM', key: gmKey });
  await request(gm, 'room:sync');
  const join = async (n) => {
    const s = await client();
    const j = await request(s, 'room:join', { code: room.code, name: n });
    const seen = record(s);
    await request(s, 'room:sync');
    const sheet = (await ok(s, 'sheets:create', { name: n, data: { name: n, abilities: { str: 10 }, currency: { gp: 20 } } })).sheet;
    return { s, id: j.me.id, seen, sheetId: sheet.id };
  };
  const alice = await join('Alice');
  const bob = await join('Bob');
  return { room, gm, gmKey, alice, bob };
}

test('stash: add, take to a sheet, give back, conflicts and encumbrance', async () => {
  const { gm, alice, bob } = await setup();
  const add = await ok(alice.s, 'partyinv:add', { item: { name: 'Rope, hempen (50 feet)', qty: 2, srd: 'rope-hempen-50-feet', weight: '', value: '' } });
  let st = await state(alice.s);
  assert.equal(st.items.length, 1);
  assert.equal(st.items[0].weight, 10); // filled from SRD
  assert.equal(st.items[0].qty, 2);
  // Same stack merges.
  await ok(bob.s, 'partyinv:add', { item: { name: 'Rope, hempen (50 feet)', qty: 1, srd: 'rope-hempen-50-feet', weight: '', value: '' } });
  st = await state(alice.s);
  assert.equal(st.items.length, 1);
  assert.equal(st.items[0].qty, 3);

  // Take two onto Alice's sheet.
  await ok(alice.s, 'partyinv:take', { pile: 'stash', id: add.id, qty: 2, sheetId: alice.sheetId });
  let sheet = await sheetOf(alice.s, alice.sheetId);
  const rope = sheet.inventory.find((i) => i.name === 'Rope, hempen (50 feet)');
  assert.equal(rope.qty, 2);
  assert.equal(rope.weight, 10);
  st = await state(alice.s);
  assert.equal(st.items[0].qty, 1);
  const me = st.party.find((p) => p.sheetId === alice.sheetId);
  assert.equal(me.enc.weight, 20);
  assert.equal(me.enc.capacity, 150);

  // Players cannot put things onto someone else's sheet.
  await no(alice.s, 'partyinv:take', { pile: 'stash', id: add.id, qty: 1, sheetId: bob.sheetId }, /own sheets/);
  // Conflict: Bob takes the last one, Alice's request for it then fails cleanly.
  await ok(bob.s, 'partyinv:take', { pile: 'stash', id: add.id, qty: 1, sheetId: bob.sheetId });
  await no(alice.s, 'partyinv:take', { pile: 'stash', id: add.id, qty: 1, sheetId: alice.sheetId }, /no longer there/);
  // Asking for more than is left fails without changing anything.
  const add2 = await ok(gm, 'partyinv:add', { item: { name: 'Torch', qty: 2, weight: 1 } });
  await no(alice.s, 'partyinv:take', { pile: 'stash', id: add2.id, qty: 3, sheetId: alice.sheetId }, /Only 2/);

  // Give one rope back from the sheet.
  await ok(alice.s, 'partyinv:give', { sheetId: alice.sheetId, itemId: rope.id, qty: 1 });
  sheet = await sheetOf(alice.s, alice.sheetId);
  assert.equal(sheet.inventory.find((i) => i.id === rope.id).qty, 1);
  st = await state(alice.s);
  const back = st.items.find((i) => i.name === 'Rope, hempen (50 feet)');
  assert.equal(back.qty, 1);
  assert.equal(back.srd, 'rope-hempen-50-feet');
  // Giving more than the sheet holds (stale client) is refused.
  await no(alice.s, 'partyinv:give', { sheetId: alice.sheetId, itemId: rope.id, qty: 5 }, /only has 1/);
  await no(alice.s, 'partyinv:give', { sheetId: alice.sheetId, itemId: 'nope', qty: 1 }, /no longer on the sheet/);
  await no(alice.s, 'partyinv:give', { sheetId: bob.sheetId, itemId: rope.id, qty: 1 }, /own sheets/);

  // Takes are announced as chat cards.
  const cards = bob.seen.filter((e) => e.event === 'chat:message' && e.data.kind === 'card' && e.data.card.type === 'partyinv');
  assert.ok(cards.some((c) => /Alice took/.test(c.data.card.title)), JSON.stringify(cards.map((c) => c.data.card.title)));

  // Variant encumbrance + coin weight (GM settings).
  await ok(gm, 'partyinv:settings', { variant: true, coinWeight: true });
  st = await state(alice.s);
  const p = st.party.find((x) => x.sheetId === alice.sheetId);
  assert.equal(p.enc.variant, true);
  assert.equal(p.enc.coinLb, 0.4); // 20 gp
});

test('coins: deposit, withdraw, split onto sheets, exchange, permissions', async () => {
  const { gm, alice, bob } = await setup();
  await ok(alice.s, 'partyinv:coins', { op: 'deposit', sheetId: alice.sheetId, coins: { gp: 15 } });
  assert.equal((await sheetOf(alice.s, alice.sheetId)).currency.gp, 5);
  assert.equal((await state(alice.s)).coins.gp, 15);
  await no(alice.s, 'partyinv:coins', { op: 'deposit', sheetId: alice.sheetId, coins: { gp: 6 } }, /Not enough gold/);
  await ok(bob.s, 'partyinv:coins', { op: 'withdraw', sheetId: bob.sheetId, coins: { gp: 5 } });
  assert.equal((await sheetOf(bob.s, bob.sheetId)).currency.gp, 25);
  assert.equal((await state(bob.s)).coins.gp, 10);
  await no(bob.s, 'partyinv:coins', { op: 'withdraw', sheetId: bob.sheetId, coins: { gp: 11 } }, /Not enough/);
  await no(bob.s, 'partyinv:coins', { op: 'adjust', coins: { gp: 100 } }, /GM/);
  await no(bob.s, 'partyinv:split', { sheetIds: [bob.sheetId] });

  // GM: add 1 pp and split between two: 1,100 cp each → 5 gp 5 sp each.
  await ok(gm, 'partyinv:coins', { op: 'adjust', coins: { pp: 1, gp: 0 } });
  const split = await ok(gm, 'partyinv:split', { pile: 'stash', sheetIds: [alice.sheetId, bob.sheetId] });
  assert.equal(coinValueCp(split.each), 1000);
  assert.deepEqual(split.remainder, { cp: 0, sp: 0, ep: 0, gp: 0, pp: 0 });
  assert.equal((await state(gm)).coins.gp, 0);
  assert.equal(coinValueCp((await sheetOf(alice.s, alice.sheetId)).currency), 1500);

  // Exchange in the purse.
  await ok(gm, 'partyinv:coins', { op: 'adjust', coins: { gp: 3 } });
  await ok(gm, 'partyinv:coins', { op: 'exchange', from: 'gp', to: 'sp', amount: 2 });
  let st = await state(gm);
  assert.equal(st.coins.gp, 1);
  assert.equal(st.coins.sp, 20);
  await ok(gm, 'partyinv:coins', { op: 'consolidate' });
  st = await state(gm);
  assert.deepEqual(st.coins, { cp: 0, sp: 0, ep: 0, gp: 3, pp: 0 });

  // Turning player take/add off blocks them, server-side.
  await ok(gm, 'partyinv:settings', { take: false, add: false });
  await no(alice.s, 'partyinv:coins', { op: 'withdraw', sheetId: alice.sheetId, coins: { gp: 1 } }, /not allowed/);
  await no(alice.s, 'partyinv:add', { item: { name: 'Pebble' } }, /not allowed/);
  await no(alice.s, 'partyinv:coins', { op: 'consolidate' }, /GM/);
});

test('hidden and unidentified items never leak to players or spectators', async () => {
  const { room, gm, alice } = await setup();
  const hidden = await ok(gm, 'partyinv:add', { item: { name: 'Secret Crown of Doom', hidden: true, notes: 'very evil', value: 5000 } });
  const unid = await ok(gm, 'partyinv:add', { item: { name: 'Potion of Poison', unid: true, alias: 'Red potion', notes: 'deadly', srd: 'potion-of-poison' } });
  await ok(gm, 'partyinv:loot', { text: '1x Hidden Wand of Wonder', hidden: true });

  // Spectator view too.
  const { invite } = await ok(gm, 'spectator:invite:create', {});
  const spec = await client();
  const sj = await request(spec, 'spectator:join', { token: invite.token });
  assert.equal(sj.ok, true, sj.error);
  const specSeen = record(spec);
  await request(spec, 'room:sync');

  const views = [await state(alice.s)];
  views.push((await request(spec, 'partyinv:get')).state);
  views.push(specSeen.find((e) => e.event === 'partyinv:state').data);
  for (const st of views) {
    const blob = JSON.stringify(st);
    for (const secret of ['Secret Crown', 'very evil', 'Potion of Poison', 'deadly', 'potion-of-poison', 'Wand of Wonder', hidden.id]) assert.ok(!blob.includes(secret), `leaked ${secret}`);
    assert.equal(st.items.length, 1);
    assert.equal(st.items[0].name, 'Red potion');
    assert.equal(st.pending.length, 0);
  }
  // Every live event Alice got is clean too (state pushes, chat cards).
  const all = JSON.stringify(alice.seen);
  for (const secret of ['Secret Crown', 'very evil', 'Potion of Poison', 'Wand of Wonder', 'deadly']) assert.ok(!all.includes(secret), `event leaked ${secret}`);

  // Players cannot act on hidden ones (and get the same "not there" as for garbage ids).
  await no(alice.s, 'partyinv:take', { pile: 'stash', id: hidden.id, sheetId: alice.sheetId }, /no longer there/);
  await no(alice.s, 'partyinv:srd:get', { pile: 'stash', id: unid.id }, /identified/);
  await no(alice.s, 'partyinv:edit', { pile: 'stash', id: unid.id, patch: { name: 'x' } }, /GM/);
  await no(alice.s, 'partyinv:remove', { pile: 'stash', id: unid.id });

  // Taking the unidentified potion puts only the placeholder on the sheet.
  await ok(alice.s, 'partyinv:take', { pile: 'stash', id: unid.id, qty: 1, sheetId: alice.sheetId });
  const inv = (await sheetOf(alice.s, alice.sheetId)).inventory;
  assert.ok(inv.some((i) => i.name === 'Red potion'));
  assert.ok(!JSON.stringify(inv).includes('Poison'));

  // GM log has the truth; the GM undoes the take.
  const gmState = await state(gm);
  assert.ok(gmState.items.some((i) => i.name === 'Secret Crown of Doom'));
  const take = gmState.log.findLast((e) => /took/.test(e.text));
  assert.match(take.text, /Potion of Poison/);
  const pl = await state(alice.s);
  assert.ok(pl.log.every((e) => !/Poison|Crown|Wand/.test(e.text)));
  assert.equal(pl.log.some((e) => e.canUndo !== undefined), false);
  await no(alice.s, 'partyinv:undo', { id: take.id });
  await ok(gm, 'partyinv:undo', { id: take.id });
  assert.ok(!(await sheetOf(alice.s, alice.sheetId)).inventory.some((i) => i.name === 'Red potion'));
  assert.equal((await state(gm)).items.find((i) => i.id === unid.id).qty, 1);
  await no(gm, 'partyinv:undo', { id: take.id }, /Already/);

  // Reveal and identify.
  await ok(gm, 'partyinv:edit', { pile: 'stash', id: hidden.id, patch: { hidden: false } });
  await ok(gm, 'partyinv:edit', { pile: 'stash', id: unid.id, patch: { unid: false } });
  const after = await state(alice.s);
  assert.ok(after.items.some((i) => i.name === 'Secret Crown of Doom'));
  assert.ok(after.items.some((i) => i.name === 'Potion of Poison'));
  const rules = await ok(alice.s, 'partyinv:srd:get', { pile: 'stash', id: unid.id });
  assert.match(rules.item.text, /poison/i);
  void room;
});

test('undo: refuses when the world moved on; reverses splits and loot', async () => {
  const { gm, alice, bob } = await setup();
  const potion = await ok(gm, 'partyinv:add', { item: { name: 'Potion of healing', qty: 1, weight: 0.5 } });
  const take = await ok(alice.s, 'partyinv:take', { pile: 'stash', id: potion.id, sheetId: alice.sheetId });
  // Alice drinks it: the sheet entry is gone, so undo must fail cleanly.
  const sheet = await sheetOf(alice.s, alice.sheetId);
  const entry = sheet.inventory.find((i) => i.name === 'Potion of healing');
  await ok(alice.s, 'sheets:update', { id: alice.sheetId, ops: [{ op: 'remove', path: ['inventory'], id: entry.id }] });
  await no(gm, 'partyinv:undo', { id: take.log }, /no longer on/);
  assert.equal((await state(gm)).items.length, 0); // nothing half-applied

  // Split + undo restores purse and sheets.
  await ok(gm, 'partyinv:coins', { op: 'adjust', coins: { gp: 9 } });
  const split = await ok(gm, 'partyinv:split', { sheetIds: [alice.sheetId, bob.sheetId] });
  assert.equal(coinValueCp((await sheetOf(bob.s, bob.sheetId)).currency), 2450);
  await ok(gm, 'partyinv:undo', { id: split.log });
  assert.equal((await state(gm)).coins.gp, 9);
  assert.equal(coinValueCp((await sheetOf(bob.s, bob.sheetId)).currency), 2000);

  // Loot drop + undo empties the pending pile again.
  const drop = await ok(gm, 'partyinv:loot', { text: '2x Gem (10 gp)\n40 gp' });
  let st = await state(gm);
  assert.equal(st.pending.length, 1);
  assert.equal(st.pendingCoins.gp, 40);
  await ok(gm, 'partyinv:undo', { id: drop.log });
  st = await state(gm);
  assert.equal(st.pending.length, 0);
  assert.equal(st.pendingCoins.gp, 0);
  assert.ok(st.log.find((e) => e.id === drop.log).undone);
});

test('loot drop: generated loot, claims, fair distribution and cards', async () => {
  const { gm, alice, bob } = await setup();
  const recipe = { type: 'loot', seed: 'pinv-hoard', opts: { band: '5-10', mode: 'hoard' } };
  const expected = lootFromResult(generate(recipe));
  await ok(gm, 'partyinv:loot', { recipe });
  let st = await state(alice.s);
  assert.equal(st.pending.reduce((s, i) => s + i.qty, 0), expected.items.reduce((s, i) => s + i.qty, 0));
  assert.deepEqual(st.pendingCoins, expected.coins);
  const magic = st.pending.find((i) => i.tags.includes('magic'));
  if (magic) assert.ok(magic.srd, 'magic items link their SRD entry');
  const cards = alice.seen.filter((e) => e.event === 'chat:message' && e.data.card?.type === 'partyinv');
  assert.ok(cards.some((c) => c.data.card.title === 'Loot!'));

  // Alice claims the first item onto her sheet; Bob claims one into the stash.
  const first = st.pending[0];
  await ok(alice.s, 'partyinv:take', { pile: 'pending', id: first.id, qty: 1, sheetId: alice.sheetId });
  st = await state(alice.s);
  const second = st.pending[0];
  if (second) {
    await ok(bob.s, 'partyinv:move', { pile: 'pending', id: second.id, qty: 1, to: 'stash' });
    assert.ok((await state(bob.s)).items.length >= 1);
  }
  await no(bob.s, 'partyinv:distribute', { plan: [] });
  const claimCard = bob.seen.find((e) => e.event === 'chat:message' && /Alice claimed/.test(e.data.card?.title ?? ''));
  assert.ok(claimCard, 'claims are announced');

  // GM distributes the rest fairly and splits the coins.
  st = await state(gm);
  if (st.pending.length) {
    const plan = fairSplitItems(st.pending, 2).shares.flatMap((share, i) => share.map((x) => ({ ...x, sheetId: [alice.sheetId, bob.sheetId][i] })));
    await ok(gm, 'partyinv:distribute', { plan });
    assert.equal((await state(gm)).pending.length, 0);
  }
  await ok(gm, 'partyinv:split', { pile: 'pending', sheetIds: [alice.sheetId, bob.sheetId] });
  assert.ok(coinValueCp((await state(gm)).pendingCoins) < 2);

  // Players cannot claim when the GM says no.
  await ok(gm, 'partyinv:loot', { text: 'Shiny rock' });
  await ok(gm, 'partyinv:settings', { claim: false });
  const rock = (await state(alice.s)).pending[0];
  await no(alice.s, 'partyinv:take', { pile: 'pending', id: rock.id, sheetId: alice.sheetId }, /not allowed/);
  await no(alice.s, 'partyinv:loot', { text: 'free gold 100 gp' });
  await no(alice.s, 'partyinv:add', { pile: 'pending', item: { name: 'x' } }, /GM/);
});

test('SRD search and rules text are available to everyone', async () => {
  const { alice } = await setup();
  const { results } = await ok(alice.s, 'partyinv:srd:search', { q: 'bag of' });
  assert.ok(results.some((r) => r.name === 'Bag of Holding'));
  const { item } = await ok(alice.s, 'partyinv:srd:get', { key: 'bag-of-holding' });
  assert.match(item.text, /Astral Plane/);
  assert.match(item.attribution, /CC BY 4\.0/);
  await no(alice.s, 'partyinv:srd:get', { key: 'blackrazor' });
});

test('backup: stash, pending loot, coins and log text survive a restore', async () => {
  const { room, gm } = await setup('Backup Loot');
  await ok(gm, 'partyinv:add', { item: { name: 'Bag of Holding', srd: 'bag-of-holding', tags: ['magic'] } });
  await ok(gm, 'partyinv:add', { item: { name: 'Secret thing', hidden: true } });
  await ok(gm, 'partyinv:coins', { op: 'adjust', coins: { gp: 42, cp: 7 } });
  await ok(gm, 'partyinv:loot', { text: '3x Arrow' });
  await ok(gm, 'partyinv:settings', { variant: true, claim: false });

  const { buffer } = await srv.services.backup.exportRoom(room.code);
  const restored = await srv.services.backup.importArchive(buffer, { gmName: 'DM' });
  const gm2 = await client();
  await request(gm2, 'room:join', { code: restored.room.code, name: 'DM', key: restored.key });
  await request(gm2, 'room:sync');
  const before = await state(gm);
  const after = await state(gm2);
  assert.deepEqual(after.items.map((i) => [i.name, i.qty, i.srd, i.hidden]), before.items.map((i) => [i.name, i.qty, i.srd, i.hidden]));
  assert.notEqual(after.items[0].id, before.items[0].id);
  assert.deepEqual(after.pending.map((i) => [i.name, i.qty]), [['Arrow', 3]]);
  assert.deepEqual(after.coins, before.coins);
  assert.deepEqual(after.settings, before.settings);
  assert.deepEqual(after.log.map((e) => e.text), before.log.map((e) => e.text));
  assert.ok(after.log.every((e) => e.canUndo === false), 'restored log entries carry no undo data');
});
