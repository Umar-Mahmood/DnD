// F-022 macros & quick-roll bar: the macro language (parser, interpreter,
// limits, fuzzing), every command mapping on a live server, prompts, the
// leak-safety of @target / blind rolls, permissions (private vs shared,
// spectators), the hotbar, import and the backup round trip.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import { parseMacro, runProgram, checkMacro, promptsOf, tidyDice, MacroError, LIMITS } from '../public/js/modules/macros-lang.js';

const quiet = { log() {}, info() {}, warn() {}, error() {} };
let srv;
let dataDir;
const clients = [];

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-macros-'));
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
const request = (socket, event, data = {}) => socket.timeout(4000).emitWithAck(event, data);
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
/** macros:run is rate limited (1/s, burst 2): space runs out. */
let lastRun = 0;
async function runAs(socket, data) {
  const wait = lastRun + 1050 - Date.now();
  if (wait > 0) await sleep(wait);
  lastRun = Date.now();
  return ok(socket, 'macros:run', data);
}

async function table() {
  const res = await fetch(`${srv.url}/api/rooms`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ roomName: 'Macros', playerName: 'Gemma' }) });
  const room = await res.json();
  const code = room.room.code;
  const gm = await client();
  const gmJoin = await request(gm, 'room:join', { code, name: 'Gemma', key: room.key });
  const a = await client();
  const aJoin = await request(a, 'room:join', { code, name: 'Ann' });
  const b = await client();
  const bJoin = await request(b, 'room:join', { code, name: 'Bo' });
  const states = {};
  for (const [k, s] of Object.entries({ gm, a, b })) s.on('macros:state', (st) => (states[k] = st));
  for (const s of [gm, a, b]) await request(s, 'room:sync');
  await ok(gm, 'fog:enable', { enabled: false }).catch(() => {});
  return { code, key: room.key, gm, a, b, gmMe: gmJoin.me, aMe: aJoin.me, bMe: bJoin.me, states };
}
async function token(socket, name, extra = {}) {
  return (await ok(socket, 'token:add', { name, x: 100, y: 100, ...extra })).token;
}
async function hero(socket, name, extra = {}) {
  const sheet = (
    await ok(socket, 'sheets:create', {
      name,
      data: {
        name,
        level: 5,
        hp: 30,
        hpMax: 30,
        ac: 16,
        abilities: { str: 16, dex: 14, con: 14, int: 10, wis: 12, cha: 8 },
        skills: { stealth: 1 },
        saves: { dex: true },
        spellAbility: 'wis',
        attacks: [{ name: 'Longsword', ability: 'str', prof: true, damage: '1d8', damageType: 'slashing' }],
        spells: [{ name: 'Fire Bolt', level: 0, attack: true, roll: '2d10' }],
        ...extra,
      },
    })
  ).sheet;
  const tok = await token(socket, name);
  await ok(socket, 'sheetlink:link', { tokenId: tok.id, sheetId: sheet.id });
  await sleep(20);
  return { tok, sheet };
}
/** Newest chat messages as `viewer` sees them (default: a GM, who sees all but others' whispers). */
const lastChat = (code, n = 1, viewer = { id: 'nobody', role: 'gm' }) => srv.services.chat.history(code, 100, viewer).slice(-n);
const playerOf = (code, id) => srv.rooms.getRoom(code).players.get(id);

// ------------------------------------------------------------------ language
const stubHost = (over = {}) => {
  const calls = [];
  return {
    calls,
    host: {
      value: (p) => {
        const vals = { str_mod: 3, 'target.ac': null, 'target.name': 'Goblin', level: 5, 'sheet.level': 5 };
        const k = p.join('.');
        return k in vals ? vals[k] : 1;
      },
      roll: (expr) => {
        calls.push(['roll', expr]);
        return { total: 7, nat: null, crit: false };
      },
      command: async (name, text) => {
        calls.push([name, text]);
        return over.command?.(name, text) ?? (name === 'r' ? { roll: { total: 15, nat: 12, crit: false } } : {});
      },
      sheet: async (list, key) => {
        calls.push(['sheet', list, key]);
        return { roll: { total: 20, nat: 20, crit: true }, hit: true };
      },
      macro: (name) => over.macro?.(name) ?? '/r 1d4',
      answer: (i, p) => over.answers?.[p.label] ?? p.default,
    },
  };
};

test('language: statements, variables, inline rolls, prompts, conditionals', async () => {
  const src = [
    '// a comment',
    '/r 1d20+@str_mod # Attack ?{Bonus|0}',
    'let dmg = [[2d6]] + @str_mod',
    'if roll >= 15 then /r 1d8+@str_mod # Hit else /me misses',
    'if roll >= @target.ac then Known else Unknown',
    'if nat == 20',
    '  Crit $dmg',
    'else if roll > 10',
    '  Solid hit on @target.name for $dmg',
    'else',
    '  nope',
    'end',
    '@sheet.attacks["Longsword"]',
    'if hit and crit then Big else Small',
    '/w gm level @{level} \\@literal \\[[x]]',
  ].join('\n');
  const prog = parseMacro(src);
  assert.deepEqual(prog.prompts, [{ label: 'Bonus', default: '0', options: null }]);
  const { host, calls } = stubHost({ answers: { Bonus: '2' } });
  const res = await runProgram(prog, host);
  assert.deepEqual(
    calls.filter((c) => c[0] !== 'roll'),
    [
      ['r', '1d20+3 # Attack 2'],
      ['r', '1d8+3 # Hit'],
      ['say', 'Unknown'],
      ['say', 'Solid hit on Goblin for 10'],
      ['sheet', 'attacks', 'Longsword'],
      ['say', 'Big'],
      ['w', 'gm level 5 @literal [[x]]'],
    ]
  );
  assert.deepEqual(calls.find((c) => c[0] === 'roll'), ['roll', '2d6'], 'inline rolls go to the host');
  assert.equal(res.vars.dmg, 10);
  assert.equal(res.actions.length, 7);

  // Null (unknown) values: comparisons are false either way, roll args refuse them.
  const p2 = parseMacro('if @target.ac < 99 then A else B\nif not (@target.ac >= 99) then C\n/r 1d20+@target.ac');
  const s2 = stubHost();
  const r2 = runProgram(p2, s2.host);
  await assert.rejects(r2, /has no value you can use here/);
  assert.deepEqual(s2.calls.map((c) => c[1]), ['B', 'C'], 'an unknown AC never picks the "known" branch');

  // Choice prompts, prompt de-duplication, expressions.
  assert.deepEqual(promptsOf('/r ?{Mode|1d20|2d20kh1|2d20kl1} + ?{Bonus|2}\n/me ?{bonus} again'), [
    { label: 'Mode', default: '1d20', options: ['1d20', '2d20kh1', '2d20kl1'] },
    { label: 'Bonus', default: '2', options: null },
  ]);
  const p3 = parseMacro('let x = (2 + 3) * 4 - 10 / 3 % 2\nlet y = max(1, min(9, x), abs(-4))\nif x == 19 and y == 9 or false then ok $x $y');
  const s3 = stubHost();
  await runProgram(p3, s3.host);
  assert.deepEqual(s3.calls, [['say', 'ok 19 9']]);

  assert.equal(tidyDice('1d20+-1'), '1d20-1');
  assert.equal(tidyDice('1d20--2'), '1d20+2');
  assert.equal(tidyDice('1d20+ -3+-+4'), '1d20-3-4');
});

test('language: syntax errors carry line numbers; limits are enforced', async () => {
  const bad = {
    'if x >': /Line 1: Expression ends too early/,
    'if 1\n/r 1d4': /Missing "end"/,
    'else': /without a matching if/,
    '@nope': /Unknown variable @nope/,
    '/r [[1d4': /Unclosed \[\[/,
    '/r [[ [[1d4]] ]]': /nested/,
    'let if = 3': /reserved/,
    '/r ?{|x}': /Prompt labels/,
    'if 1 then if 2 then x': /block form/,
    '@target.hp': /@target.ac or @target.name/,
    '@sheet.skills.cooking': /unknown skill/,
    'if (((1)': /Missing \)/,
    'let a = "unterminated': /Unclosed "text"/,
    'x\ny\n/r @{a b}': /Line 3/,
  };
  for (const [src, re] of Object.entries(bad)) assert.match(checkMacro(src)?.message ?? 'parsed', re, src);
  assert.equal(checkMacro('if 1\nif 2\nok\nend\nend'), null);

  assert.match(checkMacro('x'.repeat(LIMITS.sourceChars + 1)).message, /at most/);
  assert.match(checkMacro(Array(LIMITS.lines + 1).fill('hi').join('\n')).message, /lines/);
  assert.match(checkMacro(Array(LIMITS.inlineRolls + 1).fill('[[1d4]]').join(' ')).message, /inline rolls/);
  assert.match(checkMacro(Array.from({ length: LIMITS.prompts + 1 }, (_, i) => `?{P${i}}`).join(' ')).message, /prompts/);
  assert.match(checkMacro(`if ${'('.repeat(40)}1${')'.repeat(40)} then x`).message, /nested too deeply/);
  const nest = Array.from({ length: LIMITS.blockDepth + 2 }, () => 'if 1').join('\n') + '\nx\n' + Array.from({ length: LIMITS.blockDepth + 2 }, () => 'end').join('\n');
  assert.match(checkMacro(nest).message, /nested/);

  // Step and action budgets.
  const many = parseMacro(Array.from({ length: 30 }, (_, i) => `let v${i % 20} = ${i} + 1 + 2 + 3`).join('\n'));
  await assert.rejects(runProgram(many, stubHost().host, { limits: { steps: 50 } }), /too many steps/);
  const chatty = parseMacro(Array.from({ length: LIMITS.actions + 1 }, (_, i) => `line ${i}`).join('\n'));
  await assert.rejects(runProgram(chatty, stubHost().host), /at most 8 things/);
  // Macros calling macros: depth limit, shared budget.
  const self = parseMacro('/macro me');
  await assert.rejects(runProgram(self, stubHost({ macro: () => '/macro me' }).host), /at most 3 deep/);
  await assert.rejects(runProgram(parseMacro('/r 1 / 0'), stubHost().host).then(() => runProgram(parseMacro('let x = 1 / 0'), stubHost().host)), /Division by zero/);
});

test('language fuzzing: random input never crashes or hangs the parser or the interpreter', async () => {
  let seed = 22;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const atoms = ['@', '@{', '}', '[[', ']]', '?{', '|', '$', '\\', '"', '(', ')', 'if ', ' then ', ' else ', 'end', 'else', 'let ', '=', '==', '>=', 'and', 'or', 'not', '\n', ' ', '/r ', '/w ', '/macro ', '1d20', '+', '-', '*', '/', '%', '7', 'roll', 'nat', '@str_mod', '@sheet.attacks["A"]', '@target.ac', 'x', 'min(', ',', '@sheet.', '.', '["', '"]', '\u0000', 'é', '🎲'];
  const started = Date.now();
  let parsed = 0;
  for (let n = 0; n < 4000; n++) {
    const len = 1 + Math.floor(rnd() * 60);
    let src = '';
    for (let k = 0; k < len; k++) src += atoms[Math.floor(rnd() * atoms.length)];
    let prog;
    try {
      prog = parseMacro(src);
      parsed++;
    } catch (err) {
      assert.ok(err instanceof MacroError, `non-MacroError for ${JSON.stringify(src)}: ${err}`);
      continue;
    }
    try {
      await runProgram(prog, stubHost().host);
    } catch (err) {
      assert.ok(err instanceof MacroError, `run threw ${err} for ${JSON.stringify(src)}`);
    }
  }
  // Pathological long inputs stay linear.
  for (const big of ['@'.repeat(3900), '[['.repeat(1900), '?{'.repeat(1900), 'if '.repeat(1300), '('.repeat(3900), ('a'.repeat(499) + '\n').repeat(8), '$'.repeat(3900), '@a.'.repeat(1300)]) {
    const t0 = Date.now();
    checkMacro(big);
    assert.ok(Date.now() - t0 < 200, 'linear time');
  }
  assert.ok(parsed > 50, `some random programs parse (${parsed})`);
  assert.ok(Date.now() - started < 15000, 'fuzzing finished quickly');
});

// ------------------------------------------------------------------ server: commands
test('commands: /r with sheet variables, /gmroll, /w, /me, text, /check, /st, inline rolls', async () => {
  const t = await table();
  const ann = await hero(t.a, 'Ann');
  const seenB = recorder(t.b);
  const src = [
    '/r 1d20+@str_mod+@prof # Swing',
    '/gmroll 1d20+@stealth # Sneak',
    '/w Bo psst [[1d1+4]] and @dex_save',
    '/me readies @{sheet.attacks["Longsword"].name}',
    'Spell DC @spell_dc, attack +@spell_atk, level @level',
    '/check stealth adv',
    '/st dex',
  ].join('\n');
  const saved = (await ok(t.a, 'macros:save', { name: 'Kit', source: src })).macro;
  const res = await runAs(t.a, { id: saved.id });
  assert.equal(res.ran, true, res.error);
  assert.equal(res.actions.length, 7);
  const msgs = lastChat(t.code, 7, playerOf(t.code, t.aMe.id));
  assert.equal(msgs[0].roll.expression, '1d20+3+3');
  assert.equal(msgs[0].text, 'Swing');
  assert.equal(msgs[1].visibility, 'gm');
  assert.equal(msgs[1].roll.expression, '1d20+5', 'stealth: dex +2, proficient +3');
  assert.equal(msgs[2].visibility, 'whisper');
  assert.equal(msgs[2].text, 'psst 5 and 5');
  assert.equal(msgs[3].kind, 'emote');
  assert.equal(msgs[3].text, 'readies Longsword');
  assert.equal(msgs[4].text, 'Spell DC 12, attack +4, level 5');
  assert.equal(msgs[5].roll.expression, '2d20kh1+5');
  assert.match(msgs[6].text, /Dexterity save/);
  assert.equal(msgs[6].roll.expression, '1d20+5');
  for (const m of msgs) assert.equal(m.author.id, t.aMe.id, 'everything runs as the runner');
  await sleep(50);
  assert.ok(!seenB.some((e) => e.event === 'chat:message' && e.data.text === 'Sneak'), 'a /gmroll never reaches other players');
  assert.ok(seenB.some((e) => e.event === 'chat:message' && e.data.text === 'psst 5 and 5'), 'the whisper reaches Bo');

  // A raw source run (the editor's "Test") works the same; errors come back with a line.
  const bad = await runAs(t.a, { source: 'ok\n/r 1d20+@target.ac' });
  assert.equal(bad.ran, false);
  assert.match(bad.error, /Line 2: @target.ac has no value/);
  assert.equal(bad.actions.length, 1, 'actions before the error happened');
  const unknown = await runAs(t.a, { source: '/frobnicate x' });
  assert.match(unknown.error, /Unknown command \/frobnicate/);
  const slash = await runAs(t.a, { source: '$x', answers: {} });
  assert.match(slash.error, /Unknown variable \$x/);
  // Text lines that turn into commands after substitution are refused.
  const inj = await runAs(t.a, { source: 'let x = "/broll 1d20"\n$x' });
  assert.match(inj.error, /cannot start with \//);
});

test('commands: @sheet attacks (sheet roll or combat), /attack, /save, /cast, /macro, /init passthrough', async () => {
  const t = await table();
  const ann = await hero(t.a, 'Ann');
  const goblin = await token(t.gm, 'Goblin', { x: 170, y: 100 });

  // No targets: @sheet.attacks rolls attack + damage from the sheet.
  const r1 = await runAs(t.a, { source: '@sheet.attacks["Longsword"]\nif roll > 0 then rolled' });
  assert.equal(r1.ran, true, r1.error);
  const m1 = lastChat(t.code, 3);
  assert.match(m1[0].text, /Longsword — attack/);
  assert.equal(m1[0].roll.expression, '1d20+6');
  assert.match(m1[1].text, /slashing damage/);
  assert.equal(m1[2].text, 'rolled', '`roll` is the attack roll');

  // With a target: the combat card, from the linked token.
  await ok(t.a, 'combat:target', { tokenIds: [goblin.id], sourceId: ann.tok.id });
  const r2 = await runAs(t.a, { source: '@sheet.attacks["longsword"]\n/attack Longsword adv' });
  assert.equal(r2.ran, true, r2.error);
  const cards = lastChat(t.code, 2);
  assert.equal(cards[0].card.kind, 'attack');
  assert.equal(cards[0].card.source.tokenId, ann.tok.id);
  assert.equal(cards[0].card.targets[0].tokenId, goblin.id);
  assert.equal(cards[1].card.mode, 'adv');

  const r3 = await runAs(t.a, { source: '/save DEX 14 2d6 fire half\n/cast Fire Bolt' });
  assert.equal(r3.ran, true, r3.error);
  const m3 = lastChat(t.code, 3);
  const save = m3.find((m) => m.card?.kind === 'save');
  assert.equal(save.card.dc, 14);
  assert.equal(save.card.ability, 'dex');
  assert.equal(save.card.damageExpr, '2d6');
  assert.equal(save.card.damageType, 'fire');
  assert.ok(m3.some((m) => m.card?.type === 'spell' || (m.card?.kind === 'attack' && m.card.title === 'Fire Bolt')), 'cast posted');

  // Nested macros and chat passthrough (initiative's /init command).
  await ok(t.a, 'macros:save', { name: 'Inner', source: 'inner says hi' });
  await ok(t.gm, 'initiative:start', {}).catch(() => {});
  const r4 = await runAs(t.a, { source: '/macro Inner\n/init +2' });
  assert.ok(r4.actions.length >= 1);
  assert.equal(lastChat(t.code, 5).some((m) => m.text === 'inner says hi'), true);

  // /macro from the chat box runs a macro by name.
  await ok(t.a, 'chat:send', { text: '/macro Inner' });
  assert.equal(lastChat(t.code)[0].text, 'inner says hi');
  assert.equal((await request(t.a, 'chat:send', { text: '/macro Nope' })).ok, false);

  // No token: combat commands explain what is missing.
  await ok(t.b, 'sheets:create', { name: 'Bo', data: { name: 'Bo', attacks: [{ name: 'Axe', damage: '1d6' }] } });
  const r5 = await runAs(t.b, { source: '/attack Axe' });
  assert.match(r5.error, /needs your token/);
});

test('prompts: answers by label, choice prompts only accept their choices, defaults otherwise', async () => {
  const t = await table();
  await hero(t.a, 'Ann');
  const m = (await ok(t.a, 'macros:save', { name: 'Ask', source: '/r ?{Die|1d4|1d6|1d8}+?{Bonus|1} # ?{Note|plain}' })).macro;
  await runAs(t.a, { id: m.id, answers: { Die: '1d8', Bonus: '4', Note: 'hello\nworld' } });
  let msg = lastChat(t.code)[0];
  assert.equal(msg.roll.expression, '1d8+4');
  assert.equal(msg.text, 'hello world', 'answers are single-line data');
  await runAs(t.a, { id: m.id, answers: { Die: '1000d1000', Bonus: '-2' } });
  msg = lastChat(t.code)[0];
  assert.equal(msg.roll.expression, '1d4-2', 'a choice outside the list falls back to the default');
  // Answers are data: a prompt cannot inject a statement or a second command.
  const inj = await runAs(t.a, { source: '/r 1d20 # ?{Label|x}', answers: { Label: 'x\n/w gm hacked' } });
  assert.equal(inj.ran, true);
  assert.equal(lastChat(t.code)[0].text, 'x /w gm hacked');
  assert.equal(lastChat(t.code)[0].kind, 'roll');
  // A dice prompt with junk is a dice error, not a crash.
  const junk = await runAs(t.a, { source: '/r ?{Dice|1d20}', answers: { Dice: 'eval(1)' } });
  assert.equal(junk.ran, false);
});

// ------------------------------------------------------------------ leak safety
test('leak safety: @target.ac only when known, hidden targets unseen, blind rolls give no roll', async () => {
  const t = await table();
  const ann = await hero(t.a, 'Ann');
  const bo = await hero(t.b, 'Bo', { ac: 13 });
  // A goblin with a private GM sheet (AC 17): players do not know its AC.
  const goblin = await token(t.gm, 'Goblin', { x: 170, y: 100 });
  const gSheet = (await ok(t.gm, 'sheets:create', { name: 'Goblin', data: { name: 'Goblin', ac: 17 } })).sheet;
  await ok(t.gm, 'sheetlink:link', { tokenId: goblin.id, sheetId: gSheet.id });
  const lurker = await token(t.gm, 'Lurker', { x: 240, y: 100, hidden: true });
  const seenA = recorder(t.a);

  const probe = 'AC [@target.ac] name [@target.name]\nif @target.ac >= 17 then high else low-or-unknown\nif @target.ac < 17 then low else high-or-unknown';
  await ok(t.a, 'combat:target', { tokenIds: [goblin.id], sourceId: ann.tok.id });
  let r = await runAs(t.a, { source: probe });
  assert.equal(r.ran, true, r.error);
  let msgs = lastChat(t.code, 3).map((m) => m.text);
  assert.deepEqual(msgs, ['AC [?] name [Goblin]', 'low-or-unknown', 'high-or-unknown']);

  // The GM knows it.
  await ok(t.gm, 'combat:target', { tokenIds: [goblin.id] });
  r = await runAs(t.gm, { source: probe });
  msgs = lastChat(t.code, 3).map((m) => m.text);
  assert.deepEqual(msgs, ['AC [17] name [Goblin]', 'high', 'high-or-unknown']);

  // Bo's hero: Ann may see Bo's public sheet, but its HP bar is owner-only, so the AC is unknown too.
  await ok(t.a, 'combat:target', { tokenIds: [bo.tok.id] });
  r = await runAs(t.a, { source: probe });
  assert.equal(lastChat(t.code, 3)[0].text, 'AC [?] name [Bo]');
  // Her own token: she knows her AC.
  await ok(t.a, 'combat:target', { tokenIds: [ann.tok.id] });
  r = await runAs(t.a, { source: probe });
  assert.equal(lastChat(t.code, 3)[0].text, 'AC [16] name [Ann]');

  // Trigger-style context with a hidden token: treated as no target at all.
  const res = await srv.services.macros.run(t.code, srv.rooms.getRoom(t.code).players.get(t.aMe.id), 'T [@target.name] [@target.ac]', { targetIds: [lurker.id] });
  assert.equal(res.ran, true, res.error);
  assert.equal(lastChat(t.code)[0].text, 'T [?] [?]');

  // Blind roll: the runner never learns the result, so `roll` is unknown.
  r = await runAs(t.a, { source: '/broll 1d20+100\nif roll >= 1 then saw-it else no-roll' });
  assert.equal(lastChat(t.code)[0].text, 'no-roll');
  await sleep(50);
  // (The GM's own probe above was posted publicly by the GM's choice: not a leak.)
  const leaked = seenA.filter((e) => e.data?.author?.role !== 'gm' && (e.json.includes('"ac":17') || e.json.includes('AC [17]') || e.json.includes('Lurker')));
  assert.deepEqual(leaked, [], 'Ann never receives the goblin AC or the lurker');
});

// ------------------------------------------------------------------ permissions
test('permissions: private vs shared macros, GM moderation, spectators cannot run macros', async () => {
  const t = await table();
  const priv = (await ok(t.a, 'macros:save', { name: 'Secret plan', source: '/r 1d20' })).macro;
  const pub = (await ok(t.a, 'macros:save', { name: 'Party cheer', source: 'Huzzah!', shared: true })).macro;
  await sleep(50);
  assert.deepEqual(t.states.b.macros.map((m) => m.name), ['Party cheer'], 'Bo only sees the shared macro');
  assert.ok(!JSON.stringify(t.states.gm).includes('Secret plan'), 'private macros are private (even from the GM)');
  assert.equal((await request(t.b, 'macros:run', { id: priv.id })).ok, false);
  assert.equal((await request(t.b, 'macros:remove', { id: pub.id })).ok, false, 'Bo cannot delete it');
  assert.equal((await request(t.b, 'macros:save', { id: pub.id, name: 'x', source: 'x' })).ok, false, 'Bo cannot edit it');
  assert.equal((await request(t.b, 'macros:slot', { index: 0, slot: { type: 'macro', id: priv.id } })).ok, false);

  // Bo runs the shared macro as himself.
  const r = await runAs(t.b, { id: pub.id });
  assert.equal(r.ran, true);
  assert.equal(lastChat(t.code)[0].author.id, t.bMe.id);

  // The GM can unshare (not share) and edit / delete shared macros.
  await ok(t.gm, 'macros:save', { id: pub.id, name: 'Party cheer', source: 'Hooray!', shared: false });
  await sleep(50);
  assert.deepEqual(t.states.b.macros, []);
  assert.equal((await request(t.gm, 'macros:save', { id: pub.id, name: 'x', source: 'x', shared: true })).ok, false, 'no longer visible to the GM');
  const gmShared = (await ok(t.gm, 'macros:save', { name: 'Ambush', source: '/r 1d20', shared: true })).macro;
  await sleep(50);
  assert.ok(t.states.a.macros.some((m) => m.id === gmShared.id && !m.editable));

  // Bad sources are refused on save.
  assert.match((await request(t.a, 'macros:save', { name: 'Bad', source: 'if 1' })).error, /end/);
  assert.match((await request(t.a, 'macros:save', { name: 'Big', source: 'x'.repeat(5000) })).error, /at most/);

  // Spectators: no state, every macro event refused, and services.macros.run refuses them.
  const inv = (await ok(t.gm, 'spectator:invite:create', {})).invite;
  const s = await client();
  const seenS = recorder(s);
  await ok(s, 'spectator:join', { token: inv.token });
  await ok(s, 'room:sync');
  for (const [ev, data] of [['macros:list', {}], ['macros:run', { id: gmShared.id }], ['macros:save', { name: 'x', source: 'x' }], ['macros:slot', { index: 0, slot: null }]]) {
    assert.equal((await request(s, ev, data)).ok, false, `${ev} refused`);
  }
  assert.ok(!seenS.some((e) => e.event === 'macros:state'));
  await assert.rejects(srv.services.macros.run(t.code, { id: 'spec', role: 'spectator', name: 'Viewer' }, 'hi'), /Spectators/);
});

// ------------------------------------------------------------------ hotbar, import, backup
test('hotbar: macro and sheet slots, run by slot, deleted macros drop out; import', async () => {
  const t = await table();
  const ann = await hero(t.a, 'Ann');
  const m = (await ok(t.a, 'macros:save', { name: 'Hello', source: 'Hello there' })).macro;
  const sheet = srv.services.sheets.get(t.code, ann.sheet.id);
  const attackId = sheet.data.attacks[0].id;
  await ok(t.a, 'macros:slot', { index: 0, slot: { type: 'macro', id: m.id } });
  const { hotbar } = await ok(t.a, 'macros:slot', { index: 9, slot: { type: 'attack', sheetId: sheet.id, ref: attackId } });
  assert.deepEqual(hotbar[9], { type: 'attack', sheetId: sheet.id, ref: attackId, label: 'Longsword' });
  assert.equal(hotbar.length, 10);
  assert.equal((await request(t.b, 'macros:slot', { index: 1, slot: { type: 'attack', sheetId: sheet.id, ref: attackId } })).ok, false, 'not Bo’s sheet');
  assert.equal((await request(t.a, 'macros:slot', { index: 10, slot: null })).ok, false);

  await runAs(t.a, { slot: 0 });
  assert.equal(lastChat(t.code)[0].text, 'Hello there');
  await runAs(t.a, { slot: 9 });
  assert.match(lastChat(t.code, 2)[0].text, /Longsword — attack/);
  assert.equal((await request(t.a, 'macros:run', { slot: 5 })).ok, false, 'empty slot');

  await ok(t.a, 'macros:remove', { id: m.id });
  await sleep(30);
  assert.equal(t.states.a.hotbar[0], null);

  const imp = await ok(t.a, 'macros:import', { macros: [{ name: 'One', source: '/r 1d6' }, { name: 'Broken', source: 'if 1' }, { name: '', source: 'x' }, { name: 'Two', source: 'hi', shared: true }] });
  assert.equal(imp.added, 2);
  assert.equal(imp.skipped.length, 2);
  await sleep(30);
  assert.deepEqual(t.states.b.macros.map((x) => x.name), ['Two']);
});

test('backup: macros and hotbars survive a round trip with fresh ids', async () => {
  const t = await table();
  const ann = await hero(t.a, 'Ann');
  const m = (await ok(t.a, 'macros:save', { name: 'Swing', source: '/r 1d20+@str_mod', shared: true })).macro;
  await ok(t.gm, 'macros:save', { name: 'GM only', source: '/gmroll 1d100' });
  const attackId = srv.services.sheets.get(t.code, ann.sheet.id).data.attacks[0].id;
  await ok(t.a, 'macros:slot', { index: 2, slot: { type: 'macro', id: m.id } });
  await ok(t.a, 'macros:slot', { index: 3, slot: { type: 'attack', sheetId: ann.sheet.id, ref: attackId } });
  await sleep(1100); // room state flush

  const exp = await fetch(`${srv.url}/api/rooms/${t.code}/backup`, { headers: { 'X-Player-Key': t.key } });
  assert.equal(exp.status, 200);
  const form = new FormData();
  form.append('file', new Blob([Buffer.from(await exp.arrayBuffer())], { type: 'application/zip' }), 'b.zip');
  const imp = await fetch(`${srv.url}/api/rooms/${t.code}/backup/import`, { method: 'POST', headers: { 'X-Player-Key': t.key }, body: form });
  const body = await imp.json();
  assert.equal(imp.status, 201, JSON.stringify(body));
  assert.ok(body.report.modules.macros?.ok, JSON.stringify(body.report.modules.macros));
  const code = body.room.code;
  const room = srv.rooms.getRoom(code);
  const gm = [...room.players.values()].find((p) => p.role === 'gm');
  const seat = [...room.players.values()].find((p) => p.name === 'Ann');
  const list = srv.services.macros.list(code, seat);
  assert.deepEqual(list.map((x) => [x.name, x.shared]), [['Swing', true]]);
  assert.notEqual(list[0].id, m.id);
  assert.deepEqual(srv.services.macros.list(code, gm).map((x) => x.name).sort(), ['GM only', 'Swing']);
  const bar = srv.rooms.getState(code, 'macros').hotbars[seat.id];
  assert.deepEqual(bar[2], { type: 'macro', id: list[0].id });
  assert.equal(bar[3].type, 'attack');
  assert.notEqual(bar[3].sheetId, ann.sheet.id);
  assert.ok(srv.services.sheets.get(code, bar[3].sheetId), 'sheet slot remapped to the restored sheet');
});
