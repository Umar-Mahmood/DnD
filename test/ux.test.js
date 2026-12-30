// UX pass: side-panel navigation model, visibility presets / empty-screen
// rules, and the server pieces behind them (auto-apply damage, neutral hidden
// turns, same-origin demo endpoint, consistent scene visibility defaults).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import {
  GROUPS, TAB_HOME, resolveTab, resolveSection, homeOf, visibleFor, splitCount, badgeText, groupBadge, pickGroupTab,
  parseNavState, pushRecent, scoreCommand, searchCommands,
  normalizeShortcut, shortcutOfEvent, findShortcutConflicts, shortcutsFor,
} from '../public/js/core/nav-logic.js';
import {
  PRESETS, presetOf, planFor, defaultPresetFor, libraryScenePlan, gmWarning, emptyReason, playersWithoutSight, nameList,
} from '../public/js/modules/visibility-logic.js';

// ------------------------------------------------------------------ navigation (pure)
test('nav: every known tab has a section; fog + vision merge; Players sections move out', () => {
  assert.deepEqual(GROUPS.map((g) => g.id), ['play', 'map', 'world', 'table']);
  for (const [id, home] of Object.entries(TAB_HOME)) assert.ok(GROUPS.some((g) => g.id === home.group), `${id} has a group`);
  assert.equal(resolveTab('fog'), 'visibility');
  assert.equal(resolveTab('vision'), 'visibility');
  assert.equal(resolveTab('chat'), 'chat');
  // Merged sections keep stacking after the host's own (fog before vision).
  const fogMain = resolveSection('fog', 'fog-main', 10);
  const visionScene = resolveSection('vision', 'scene', 10);
  assert.equal(fogMain.tab, 'visibility');
  assert.ok(fogMain.order > 5 && visionScene.order > fogMain.order);
  assert.deepEqual(resolveSection('players', 'access', 12), { tab: 'access', order: 12 });
  assert.deepEqual(resolveSection('players', 'backup', 60), { tab: 'backup', order: 60 });
  assert.deepEqual(resolveSection('players', 'storage', 70), { tab: 'backup', order: 70 });
  assert.deepEqual(resolveSection('players', 'pointer', 30), { tab: 'settings', order: 30 });
  assert.deepEqual(resolveSection('players', 'list', 10), { tab: 'players', order: 10 });
  // Unknown tabs: the module's group if valid, else World; curated tabs ignore the module's group.
  assert.equal(homeOf('mystery').group, 'world');
  assert.equal(homeOf('mystery', { group: 'table' }).group, 'table');
  assert.equal(homeOf('chat', { group: 'table' }).group, 'play');
  assert.ok(homeOf('mystery', { order: 5 }).order > homeOf('generate').order, 'unknown tabs sort after curated ones');
});

test('nav: role-aware lists; players see a short list', () => {
  const playerTabs = Object.entries(TAB_HOME).filter(([, h]) => visibleFor(h, 'player')).map(([id]) => id);
  const gmTabs = Object.entries(TAB_HOME).filter(([, h]) => visibleFor(h, 'gm')).map(([id]) => id);
  assert.ok(!playerTabs.includes('visibility') && !playerTabs.includes('bestiary') && !playerTabs.includes('access'));
  assert.ok(playerTabs.includes('chat') && playerTabs.includes('tokens') && playerTabs.includes('settings'));
  assert.equal(gmTabs.length, Object.keys(TAB_HOME).length);
  assert.ok(playerTabs.length <= 13);
  assert.equal(visibleFor(TAB_HOME.visibility, null), true, 'before join everything is listed');
});

test('nav: counts, badges, group memory, persisted state', () => {
  assert.deepEqual(splitCount('Players (3)'), { label: 'Players', count: 3 });
  assert.deepEqual(splitCount('Scenes'), { label: 'Scenes', count: null });
  assert.deepEqual(splitCount('(2)'), { label: '(2)', count: null });
  assert.equal(badgeText(0), null);
  assert.equal(badgeText(null), null);
  assert.equal(badgeText(true), '');
  assert.equal(badgeText(4), '4');
  assert.equal(badgeText(250), '99+');
  assert.equal(groupBadge([null, 2, 3]), 5);
  assert.equal(groupBadge([null, true]), true);
  assert.equal(groupBadge([0, null]), null);
  assert.equal(pickGroupTab(['scenes', 'tokens'], 'tokens'), 'tokens');
  assert.equal(pickGroupTab(['scenes', 'tokens'], 'gone'), 'scenes');
  assert.equal(pickGroupTab([], 'x'), null);
  assert.deepEqual(parseNavState('{"tab":"tokens","perGroup":{"map":"tokens","bogus":"x","play":"<script>"},"recent":["tab:chat",5]}'), { tab: 'tokens', perGroup: { map: 'tokens' }, recent: ['tab:chat'] });
  assert.deepEqual(parseNavState('not json'), { tab: null, perGroup: {}, recent: [] });
  assert.deepEqual(parseNavState(null), { tab: null, perGroup: {}, recent: [] });
  assert.deepEqual(pushRecent(['a', 'b', 'c'], 'b', 3), ['b', 'a', 'c']);
  assert.equal(pushRecent(['a', 'b', 'c'], 'd', 3).length, 3);
});

test('nav: command search ranks labels, words, keywords and recents', () => {
  const cmds = [
    { id: 'tab:visibility', kind: 'tab', label: 'Fog & Vision', keywords: TAB_HOME.visibility.keywords, group: 'map', order: 30 },
    { id: 'tab:atmosphere', kind: 'tab', label: 'Atmosphere', keywords: TAB_HOME.atmosphere.keywords, group: 'map', order: 50 },
    { id: 'tab:chat', kind: 'tab', label: 'Chat', keywords: TAB_HOME.chat.keywords, group: 'play', order: 10 },
    { id: 'tab:combat', kind: 'tab', label: 'Combat', keywords: TAB_HOME.combat.keywords, group: 'play', order: 20 },
    { id: 'sec:combat/tracker', kind: 'section', label: 'Initiative', context: 'Play › Combat', keywords: TAB_HOME.combat.keywords, group: 'play' },
    { id: 'tab:bestiary', kind: 'tab', label: 'Bestiary', keywords: TAB_HOME.bestiary.keywords, group: 'world', order: 30 },
    { id: 'cmd:invite-players', kind: 'action', label: 'Invite players (link & QR)', keywords: 'invite share link qr', context: 'Command' },
  ];
  assert.equal(searchCommands(cmds, 'fog')[0].id, 'tab:visibility');
  assert.equal(searchCommands(cmds, 'vision')[0].id, 'tab:visibility', 'word prefix');
  assert.equal(searchCommands(cmds, 'init')[0].id, 'sec:combat/tracker');
  assert.equal(searchCommands(cmds, 'monster')[0].id, 'tab:bestiary', 'keywords');
  assert.equal(searchCommands(cmds, 'walls')[0].id, 'tab:visibility');
  assert.equal(searchCommands(cmds, 'qr')[0].id, 'cmd:invite-players');
  assert.equal(searchCommands(cmds, 'fv')[0].id, 'tab:visibility', 'letters in order');
  assert.equal(searchCommands(cmds, 'zzzz').length, 0);
  assert.ok(scoreCommand(cmds[2], 'chat') > scoreCommand(cmds[2], 'ch'));
  // Empty query: tabs in group order, recents first.
  const empty = searchCommands(cmds, '', { recent: ['tab:bestiary'] });
  assert.equal(empty[0].id, 'tab:bestiary');
  assert.equal(empty[1].id, 'tab:chat');
  assert.ok(!empty.some((c) => c.kind === 'section'), 'sections only when searched');
  assert.ok(searchCommands(cmds, 'c', { limit: 2 }).length <= 2);
});

test('shortcuts: canonical combos, clash detection, per-role lists', () => {
  assert.equal(normalizeShortcut('shift+h'), 'Shift+H');
  assert.equal(normalizeShortcut('h + shift'), 'Shift+H');
  assert.equal(normalizeShortcut('ctrl + k'), 'Ctrl+K');
  assert.equal(normalizeShortcut('Cmd+K'), 'Meta+K');
  assert.equal(normalizeShortcut('delete'), 'Delete');
  assert.equal(normalizeShortcut('Shift'), null);
  assert.equal(normalizeShortcut(''), null);
  assert.equal(normalizeShortcut('Alt + click + drag'), null);
  assert.equal(shortcutOfEvent({ key: 'H', shiftKey: true }), 'Shift+H');
  assert.equal(shortcutOfEvent({ key: 'h' }), 'H');
  assert.equal(shortcutOfEvent({ key: 'k', ctrlKey: true }), 'Ctrl+K');
  assert.equal(shortcutOfEvent({ key: 'Shift', shiftKey: true }), null);

  // The clash the QA found: handouts and table mode both on plain H.
  assert.deepEqual(findShortcutConflicts([
    { id: 'handouts-open', keys: 'H' },
    { id: 'tablemode-hotseat', keys: 'h', roles: ['gm'] },
  ]), [{ keys: 'H', ids: ['handouts-open', 'tablemode-hotseat'] }]);
  assert.deepEqual(findShortcutConflicts([{ id: 'handouts-open', keys: 'H' }, { id: 'tablemode-hotseat', keys: 'Shift+H', roles: ['gm'] }]), []);
  assert.deepEqual(findShortcutConflicts([{ id: 'a', keys: 'L', roles: ['gm'] }, { id: 'b', keys: 'L', roles: ['player'] }]), [], 'different roles never meet');
  assert.deepEqual(findShortcutConflicts([{ id: 'a', keys: 'X' }, { id: 'a', keys: 'X' }]), [], 'the same id re-declaring is an update');
  assert.deepEqual(findShortcutConflicts([{ id: 'a', keys: 'Alt + click', scope: 'mouse' }, { id: 'b', keys: 'Alt + click', scope: 'mouse' }]), []);

  const list = [{ id: 'z', keys: 'L', label: 'Walls', roles: ['gm'], order: 5 }, { id: 'y', keys: 'H', label: 'Handouts', order: 1 }];
  assert.deepEqual(shortcutsFor(list, 'player').map((s) => s.id), ['y']);
  assert.deepEqual(shortcutsFor(list, 'gm').map((s) => s.id), ['y', 'z']);
});

test('shortcuts: the keys declared across modules do not clash', () => {
  // Every ui.shortcut declaration in the client (and onboarding's built-in list).
  const dir = path.resolve('public/js');
  const files = [...fs.readdirSync(path.join(dir, 'modules')).map((f) => path.join(dir, 'modules', f)), path.join(dir, 'core', 'ui.js')].filter((f) => f.endsWith('.js'));
  const found = [];
  const re = /\{\s*id:\s*'([^']+)',\s*keys:\s*'([^']+)'([^}]*)\}/g;
  for (const f of files) {
    // Code only: drop block comments and whole-line // comments (doc examples).
    const src = fs.readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    if (!src.includes('shortcut')) continue;
    for (const m of src.matchAll(re)) {
      const roles = /roles:\s*\[([^\]]*)\]/.exec(m[3])?.[1].match(/'([^']+)'/g)?.map((r) => r.slice(1, -1)) ?? null;
      found.push({ id: m[1], keys: m[2], roles, scope: /scope:\s*'mouse'/.test(m[3]) ? 'mouse' : 'key', file: path.basename(f) });
    }
  }
  const ids = found.map((s) => s.id);
  for (const want of ['handouts-open', 'tablemode-hotseat', 'combat-attack', 'palette']) assert.ok(ids.includes(want), `${want} is declared`);
  assert.equal(found.find((s) => s.id === 'tablemode-hotseat').keys, 'Shift+H');
  assert.deepEqual(findShortcutConflicts(found), []);
});

// ------------------------------------------------------------------ visibility (pure)
test('visibility: presets map to fog / vision switches and back', () => {
  assert.deepEqual(PRESETS.map((p) => p.id), ['open', 'fog', 'vision', 'memory']);
  for (const p of PRESETS) {
    assert.ok(p.line.length > 20 && p.line.length < 120, `${p.id} has a one-line explanation`);
    const plan = planFor(p.id);
    assert.equal(presetOf({ fog: plan.fog, vision: plan.vision, explore: plan.explore ?? true }), p.id, `${p.id} round-trips`);
  }
  assert.equal(presetOf({ fog: true, vision: true }), 'both');
  assert.equal(presetOf({}), 'open');
  assert.throws(() => planFor('nope'));
  assert.equal(defaultPresetFor({ walls: 12 }), 'memory');
  assert.equal(defaultPresetFor({ walls: 0, fogDefault: true }), 'fog');
  assert.equal(defaultPresetFor({ walls: 0, fogDefault: false }), 'open');
});

test('visibility: library / starter scenes get the same defaults', () => {
  // Starter (no saved vision) with walls: vision + memory, fog off.
  assert.deepEqual(libraryScenePlan({ walls: 40, saved: null }), { vision: true, explore: true, fog: false });
  // Saved with vision on: fog off so the two never stack by accident.
  assert.deepEqual(libraryScenePlan({ walls: 4, saved: { enabled: true, explore: false } }), { vision: true, explore: false, fog: false });
  // Saved with vision off: keep it off, fog follows the room default.
  assert.deepEqual(libraryScenePlan({ walls: 4, saved: { enabled: false } }), { vision: false, explore: null, fog: null });
  // A plain image: nothing to change.
  assert.deepEqual(libraryScenePlan({ walls: 0, saved: null }), { vision: null, explore: null, fog: null });
  // An explicit fog choice wins over the defaults.
  assert.equal(libraryScenePlan({ walls: 40, saved: null, fogChoice: 'fogged' }).fog, null);
  assert.ok(gmWarning({ preset: 'both' }));
  assert.ok(gmWarning({ preset: 'memory', walls: 0 }));
  assert.equal(gmWarning({ preset: 'memory', walls: 3 }), null);
  assert.ok(gmWarning({ preset: 'fog', revealed: false }));
  assert.equal(gmWarning({ preset: 'open' }), null);
});

test('visibility: why a player screen is empty, and who the GM should help', () => {
  assert.equal(emptyReason({ scene: false }).id, 'no-scene');
  assert.equal(emptyReason({ scene: true, vision: true, sources: 0, ownTokens: 0 }).id, 'no-token');
  assert.equal(emptyReason({ scene: true, vision: true, sources: 0, ownTokens: 1 }).id, 'blind');
  assert.equal(emptyReason({ scene: true, vision: true, sources: 1, ownTokens: 1 }), null);
  assert.equal(emptyReason({ scene: true, vision: true, sources: 0, ownTokens: 0, explored: true }), null, 'remembered areas are something to look at');
  assert.equal(emptyReason({ scene: true, fog: true, revealed: false }).id, 'fogged');
  assert.equal(emptyReason({ scene: true, fog: true, revealed: true }), null);
  assert.equal(emptyReason({ scene: true }), null);
  for (const r of [emptyReason({ scene: false }), emptyReason({ scene: true, vision: true })]) assert.ok(r.actions.length && r.title && r.text);

  const players = [
    { id: 'g', name: 'GM', role: 'gm', online: true },
    { id: 'a', name: 'Alice', role: 'player', online: true },
    { id: 'b', name: 'Bob', role: 'player', online: true },
    { id: 'c', name: 'Cid', role: 'player', online: false },
  ];
  const tokens = [{ id: 't1', mapId: 'm1', ownerId: 'a' }, { id: 't2', mapId: 'm2', ownerId: 'b' }, { id: 't3', mapId: 'm1', ownerId: 'g' }];
  assert.deepEqual(playersWithoutSight({ players, tokens, mapId: 'm1' }).map((p) => p.id), ['b']);
  assert.deepEqual(playersWithoutSight({ players, tokens, mapId: 'm1', party: true }), [], 'party vision shares Alice’s sight');
  assert.deepEqual(playersWithoutSight({ players, tokens, mapId: null }), []);
  assert.equal(nameList(['A']), 'A');
  assert.equal(nameList(['A', 'B']), 'A and B');
  assert.equal(nameList(['A', 'B', 'C', 'D']), 'A, B and 2 others');
});

// ------------------------------------------------------------------ server
const quiet = { log() {}, info() {}, warn() {}, error() {}, debug() {} };
let srv;
let dataDir;
const clients = [];
before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-ux-'));
  srv = await startServer({ port: 0, host: '127.0.0.1', dataDir, log: quiet });
});
after(async () => {
  for (const c of clients) c.disconnect();
  await srv?.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});
function client() {
  const socket = connect(srv.url, { transports: ['websocket'], forceNew: true, reconnection: false });
  clients.push(socket);
  socket.seen = [];
  socket.onAny((event, data) => socket.seen.push({ event, data }));
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', reject);
  });
}
const request = (socket, event, data = {}) => socket.timeout(4000).emitWithAck(event, data);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function ok(socket, event, data) {
  const res = await request(socket, event, data);
  assert.equal(res.ok, true, `${event}: ${res.error}`);
  return res;
}
async function table() {
  const res = await fetch(`${srv.url}/api/rooms`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ roomName: 'UX', playerName: 'GM' }) });
  const { room, key } = await res.json();
  const gm = await client();
  await ok(gm, 'room:join', { code: room.code, name: 'GM', key });
  await ok(gm, 'room:sync');
  const a = await client();
  const aj = await ok(a, 'room:join', { code: room.code, name: 'Ann' });
  await ok(a, 'room:sync');
  return { code: room.code, gm, a, aMe: aj.me };
}

test('combat: auto-apply damage (GM setting) once a hit is known', async () => {
  const t = await table();
  const ann = (await ok(t.a, 'token:add', { name: 'Ann', x: 100, y: 100 })).token;
  const ogre = (await ok(t.gm, 'token:add', { name: 'Ogre', x: 200, y: 100 })).token;
  await ok(t.gm, 'tokenstatus:set', { id: ogre.id, hp: 40, max: 40 });
  const hp = () => srv.services.tokenstatus.get(t.code, ogre.id).hp;
  const bolt = { name: 'Bolt', toHit: 4, damage: '1d1+4', damageType: 'force' }; // 5 (6 on a crit)

  // Off by default: marking the hit applies nothing.
  assert.equal(srv.services.combat.settings(t.code).autoApply, false);
  let res = await ok(t.a, 'combat:attack', { attackerId: ann.id, targetIds: [ogre.id], custom: bolt });
  let r = await ok(t.gm, 'combat:resolve', { messageId: res.messageId, tokenId: ogre.id, hit: true });
  assert.equal(r.autoApplied, undefined);
  assert.equal(hp(), 40);

  // Players may not turn it on.
  assert.equal((await request(t.a, 'combat:settings', { autoApply: true })).ok, false);
  await ok(t.gm, 'combat:settings', { autoApply: true });
  await sleep(260);
  // A natural 20 hits whatever the AC, so it is applied at once: roll until the hit is unknown.
  for (let i = 0; i < 5; i++) {
    res = await ok(t.a, 'combat:attack', { attackerId: ann.id, targetIds: [ogre.id], custom: bolt });
    if (!res.autoApplied) break;
    await ok(t.gm, 'combat:undo', {});
    await sleep(260);
  }
  assert.equal(res.autoApplied, undefined, 'AC unknown: nothing to apply yet');
  assert.equal(hp(), 40);
  r = await ok(t.gm, 'combat:resolve', { messageId: res.messageId, tokenId: ogre.id, hit: true });
  assert.equal(r.autoApplied, true);
  const dealt = r.message.card.targets[0].damage.total;
  assert.equal(hp(), 40 - dealt);
  assert.equal(r.message.card.targets[0].applied.auto, true);
  assert.equal((await request(t.a, 'combat:apply', { messageId: res.messageId, tokenId: ogre.id })).ok, false, 'not applied twice');
  // Undo still works on an auto-applied hit.
  await ok(t.gm, 'combat:undo', {});
  assert.equal(hp(), 40);

  // A miss applies nothing.
  await sleep(260);
  res = await ok(t.a, 'combat:attack', { attackerId: ann.id, targetIds: [ogre.id], custom: bolt });
  if (res.autoApplied) {
    await ok(t.gm, 'combat:undo', {}); // natural 20
  } else {
    r = await ok(t.gm, 'combat:resolve', { messageId: res.messageId, tokenId: ogre.id, hit: false });
    assert.equal(r.autoApplied, undefined);
  }
  assert.equal(hp(), 40);

  // With playersApply off, a player's attack is left for the GM; a GM attack still applies.
  await ok(t.gm, 'combat:settings', { playersApply: false });
  await sleep(260);
  res = await ok(t.a, 'combat:attack', { attackerId: ann.id, targetIds: [ogre.id], custom: bolt });
  assert.equal(res.autoApplied, undefined, 'a player may not apply: even a natural 20 waits for the GM');
  assert.equal(hp(), 40);
  if (!res.message.card.targets[0].hit) {
    // The GM resolving it applies (the GM may apply any card).
    r = await ok(t.gm, 'combat:resolve', { messageId: res.messageId, tokenId: ogre.id, hit: true });
    assert.equal(r.autoApplied, true);
    assert.ok(hp() < 40);
  }
});

test('combat: auto-apply on an attack against a known AC', async () => {
  const t = await table();
  const sheet = (await ok(t.a, 'sheets:create', { name: 'Ann', data: { name: 'Ann', hp: 30, hpMax: 30, ac: 12, abilities: { str: 10, dex: 10, con: 10, int: 10, wis: 10, cha: 10 } } })).sheet;
  const ann = (await ok(t.a, 'token:add', { name: 'Ann', x: 100, y: 100 })).token;
  await ok(t.a, 'sheetlink:link', { tokenId: ann.id, sheetId: sheet.id });
  const ogre = (await ok(t.gm, 'token:add', { name: 'Ogre', x: 200, y: 100 })).token;
  await ok(t.gm, 'combat:settings', { autoApply: true });
  await sleep(50);
  const before = srv.services.tokenstatus.get(t.code, ann.id).hp;
  const res = await ok(t.gm, 'combat:attack', { attackerId: ogre.id, targetIds: [ann.id], custom: { name: 'Club', toHit: 20, damage: '1d1+2', damageType: 'bludgeoning' } });
  const row = res.message.card.targets[0];
  const after = srv.services.tokenstatus.get(t.code, ann.id).hp;
  if (row.hit) {
    assert.equal(res.autoApplied, true);
    assert.equal(after, before - row.damage.total);
  } else {
    assert.equal(after, before, 'a natural 1 misses and applies nothing');
  }
});

test('initiative: a hidden creature’s turn reads as a neutral "enemy turn" for players', async () => {
  const t = await table();
  const ann = (await ok(t.a, 'token:add', { name: 'Ann', x: 100, y: 100 })).token;
  const lurker = (await ok(t.gm, 'token:add', { name: 'Secret Lurker', x: 300, y: 100 })).token;
  await ok(t.gm, 'initiative:start', { tokenIds: [ann.id, lurker.id] });
  const st = srv.rooms.getState(t.code, 'initiative', null);
  const lurkEntry = st.entries.find((e) => e.tokenId === lurker.id);
  const annEntry = st.entries.find((e) => e.tokenId === ann.id);
  await ok(t.gm, 'initiative:set', { id: lurkEntry.id, init: 20, hidden: true });
  await ok(t.gm, 'initiative:set', { id: annEntry.id, init: 5 });
  t.a.seen.length = 0;
  await ok(t.gm, 'initiative:next', {}); // begins: the lurker acts first
  await sleep(80);
  const states = t.a.seen.filter((e) => e.event === 'initiative:state').map((e) => e.data);
  const last = states.at(-1);
  assert.equal(last.turnId, null);
  assert.equal(last.hiddenTurn, true);
  assert.equal(last.entries.length, 1);
  assert.equal(JSON.stringify(states).includes('Secret Lurker') || JSON.stringify(states).includes(lurkEntry.id), false, 'the hidden creature is never named');
  await ok(t.gm, 'initiative:next', {}); // Ann's turn
  await sleep(80);
  const now = t.a.seen.filter((e) => e.event === 'initiative:state').at(-1).data;
  assert.equal(now.turnId, annEntry.id);
  assert.equal(now.hiddenTurn, undefined);
});

test('onboarding: the demo endpoint refuses cross-site requests', async () => {
  const cross = await fetch(`${srv.url}/api/onboarding/demo`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' }, body: '{}' });
  assert.equal(cross.status, 403);
  const site = await fetch(`${srv.url}/api/onboarding/demo`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' }, body: '{}' });
  assert.equal(site.status, 403);
  const bad = await fetch(`${srv.url}/api/onboarding/demo`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'null' }, body: '{}' });
  assert.equal(bad.status, 403);
});
