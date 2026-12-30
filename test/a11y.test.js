// F-023 Accessibility: board-list wording and grid maths (square / hex /
// gridless), keyboard steps, turn announcements, colour-blind palettes, the
// preference boot script, per-scene descriptions (no prep spoilers, GM only,
// scene remove/duplicate, spectators, backup) and static a11y regression
// checks of the shipped markup, theme contrast and client source.
//
// The full browser audit (axe-core on every panel, dialog and window) is
// scripts/a11y-audit.mjs; see docs/ACCESSIBILITY.md.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import {
  columnLetters, lettersToColumn, coordLabel, parseCoord, cellAt, distanceFeet, direction, bandOf, hpWords, conditionWords,
  boardList, describeRow, stepTarget, stepVectors, hexKeyHelp, MOVE_KEYS, turnAnnouncement, hpColors, safeColor, conditionColor,
  OKABE_ITO, speakable, DESCRIPTION_MAX,
} from '../public/js/modules/a11y-logic.js';
import { CONDITIONS } from '../public/js/modules/tokenstatus.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const quiet = { log() {}, info() {}, warn() {}, error() {} };
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

const SQUARE = { type: 'square', size: 70, offsetX: 0, offsetY: 0, snap: true };
const POINTY = { type: 'hex-pointy', size: 70, offsetX: 0, offsetY: 0, snap: true };
const FLAT = { type: 'hex-flat', size: 70, offsetX: 0, offsetY: 0, snap: true };
const NONE = { type: 'none', size: 70, offsetX: 0, offsetY: 0, snap: true };

// ------------------------------------------------------------------ contrast helpers
function lum(hex) {
  const n = parseInt(hex.replace('#', ''), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
    .map((v) => {
      const c = v / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    })
    .reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i], 0);
}
const contrast = (a, b) => {
  const x = lum(a);
  const y = lum(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};
function vars(css, selector) {
  const start = css.indexOf(`${selector} {`);
  assert.ok(start >= 0, `${selector} block`);
  const block = css.slice(start, css.indexOf('}', start));
  return Object.fromEntries([...block.matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6})/g)].map((m) => [m[1], m[2].toLowerCase()]));
}

// ------------------------------------------------------------------ pure: coordinates
test('column letters round-trip, cells are named like a chess board', () => {
  for (const n of [0, 1, 25, 26, 27, 51, 52, 701, 702]) assert.equal(lettersToColumn(columnLetters(n)), n);
  assert.equal(columnLetters(0), 'A');
  assert.equal(columnLetters(26), 'AA');
  assert.equal(coordLabel(SQUARE, 35, 35), 'A1');
  assert.equal(coordLabel(SQUARE, 175, 315), 'C5');
  assert.deepEqual(parseCoord(SQUARE, 'c5'), { x: 175, y: 315 });
  assert.deepEqual(parseCoord(SQUARE, ' C 5 '), { x: 175, y: 315 });
  assert.equal(parseCoord(SQUARE, '5C'), null);
  assert.equal(parseCoord(SQUARE, 'C0'), null);
  assert.equal(parseCoord(NONE, 'C5'), null, 'gridless maps have no cells');
  assert.match(coordLabel(NONE, 140, 70), /10 ft across, 5 ft down/);
  // Offsets move the lattice.
  assert.equal(coordLabel({ ...SQUARE, offsetX: 20 }, 30, 35), 'A1');
  assert.equal(coordLabel({ ...SQUARE, offsetX: 20 }, 10, 35), '-A1');
});

test('hex coordinates round-trip on pointy and flat grids', () => {
  for (const g of [POINTY, FLAT, { ...POINTY, offsetX: 13, offsetY: -9 }]) {
    for (let col = 0; col < 8; col++) {
      for (let row = 0; row < 8; row++) {
        const label = `${columnLetters(col)}${row + 1}`;
        const p = parseCoord(g, label);
        assert.ok(p, label);
        assert.equal(coordLabel(g, p.x, p.y), label, `${g.type} ${label}`);
        assert.deepEqual(cellAt(g, p.x, p.y), { col, row });
      }
    }
  }
});

// ------------------------------------------------------------------ pure: distance & list
test('distances follow the ruler rules, edge to edge for big tokens', () => {
  const a = { x: 35, y: 35, size: 1 };
  assert.equal(distanceFeet(a, { x: 105, y: 35, size: 1 }, SQUARE), 5);
  assert.equal(distanceFeet(a, { x: 105, y: 105, size: 1 }, SQUARE), 5, '5/5/5 diagonal');
  assert.equal(distanceFeet(a, { x: 245, y: 245, size: 1 }, SQUARE), 15, 'three diagonals... five? no: 3 squares');
  assert.equal(distanceFeet(a, { x: 245, y: 245, size: 1 }, SQUARE, { diagonal: '5105' }), 20);
  assert.equal(distanceFeet(a, { x: 35, y: 35, size: 1 }, SQUARE), 0);
  // A Large token (2x2, centre on a corner) next to a Medium one is within reach.
  assert.equal(distanceFeet({ x: 140, y: 70, size: 2 }, { x: 35, y: 35, size: 1 }, SQUARE), 5);
  // Hex: steps. Gridless: straight line.
  const h0 = parseCoord(POINTY, 'C3');
  const h1 = parseCoord(POINTY, 'E3');
  assert.equal(distanceFeet({ ...h0, size: 1 }, { ...h1, size: 1 }, POINTY), 10);
  assert.equal(distanceFeet({ x: 0, y: 0 }, { x: 210, y: 0 }, NONE), 15);
  assert.equal(direction({ x: 0, y: 0 }, { x: 0, y: -10 }), 'north');
  assert.equal(direction({ x: 0, y: 0 }, { x: 10, y: 10 }), 'south-east');
  assert.equal(direction({ x: 0, y: 0 }, { x: 0, y: 0 }), null);
  assert.equal(bandOf(5).id, 'reach');
  assert.equal(bandOf(30).id, 'close');
  assert.equal(bandOf(500).id, 'distant');
});

test('HP and conditions in words, numbers only when this viewer was sent them', () => {
  assert.equal(hpWords(null), null);
  assert.equal(hpWords({ hasHp: false, down: false, conditions: [] }), null, 'bar hidden from this viewer: say nothing');
  assert.equal(hpWords({ hasHp: false, down: true }), 'down', 'the skull is public');
  assert.equal(hpWords({ hp: 20, max: 20 }), 'unhurt, 20 of 20 HP');
  assert.equal(hpWords({ hp: 9, max: 20, temp: 3 }), 'bloodied, 9 of 20 HP, 3 temporary');
  assert.equal(hpWords({ hp: 4, max: 20 }), 'badly wounded, 4 of 20 HP');
  assert.equal(hpWords({ hp: 0, max: 20 }), 'down, 0 of 20 HP');
  assert.equal(conditionWords({ conditions: ['poisoned', 'prone'], exhaustion: 2 }, CONDITIONS), 'poisoned, prone, exhaustion 2');
});

test('board list groups visible tokens by distance from your token', () => {
  const me = { id: 't1', name: 'Aria', x: 35, y: 35, size: 1, ownerId: 'p1' };
  const list = [
    me,
    { id: 't2', name: 'Goblin', x: 105, y: 35, size: 1, ownerId: 'gm' },
    { id: 't3', name: 'Orc', x: 35, y: 595, size: 1, ownerId: 'gm' },
    { id: 't4', name: 'Dragon', x: 35, y: 35 + 70 * 40, size: 4, ownerId: 'gm' },
  ];
  const statuses = { t2: { hp: 3, max: 7, conditions: ['prone'] }, t3: { hasHp: false, down: false, conditions: [] } };
  const groups = boardList(list, { origin: me, grid: SQUARE, statusOf: (id) => statuses[id] ?? null, conditions: CONDITIONS, meId: 'p1' });
  assert.deepEqual(groups.map((g) => g.id), ['you', 'reach', 'near', 'distant']);
  const gob = groups[1].rows[0];
  assert.equal(describeRow(gob), 'Goblin, 5 ft east, at B1, bloodied, 3 of 7 HP, prone');
  assert.equal(describeRow(groups[0].rows[0]), 'Aria, you, at A1');
  assert.equal(describeRow(groups[2].rows[0]), 'Orc, 40 ft south, at A9', 'no HP words when the bar is hidden');
  // Without a token of your own: one plain group, nearest first is meaningless so by name.
  const flat = boardList(list.slice(1), { origin: null, grid: SQUARE });
  assert.deepEqual(flat.map((g) => g.id), ['all']);
  assert.deepEqual(flat[0].rows.map((r) => r.name), ['Dragon', 'Goblin', 'Orc']);
});

// ------------------------------------------------------------------ pure: movement
test('keyboard steps: 8 directions on squares, 6 on hexes, refusals explain the hex keys', () => {
  assert.equal(stepVectors(SQUARE).length, 8);
  assert.equal(stepVectors(POINTY).length, 6);
  const t = { x: 35, y: 35, size: 1 };
  assert.deepEqual(stepTarget(t, MOVE_KEYS.ArrowRight, SQUARE), { x: 105, y: 35, word: 'east' });
  assert.deepEqual(stepTarget(t, MOVE_KEYS.PageDown, SQUARE), { x: 105, y: 105, word: 'south-east' });
  assert.deepEqual(stepTarget({ x: 140, y: 140, size: 2 }, MOVE_KEYS.ArrowUp, SQUARE), { x: 140, y: 70, word: 'north' }, 'large tokens stay on corners');
  // Pointy-top hexes: no straight north; diagonals and east/west work and land on hex centres.
  const p = { ...parseCoord(POINTY, 'C3'), size: 1 };
  const north = stepTarget(p, MOVE_KEYS.ArrowUp, POINTY);
  assert.match(north.error, /no step north.*north-east \(Page Up\).*north-west \(Home\)|no step north.*north-west \(Home\).*north-east \(Page Up\)/);
  for (const key of ['ArrowRight', 'ArrowLeft', 'Home', 'PageUp', 'End', 'PageDown']) {
    const s = stepTarget(p, MOVE_KEYS[key], POINTY);
    assert.ok(!s.error, key);
    assert.equal(distanceFeet(p, { ...s, size: 1 }, POINTY), 5, `${key} is one hex`);
    assert.equal(parseCoord(POINTY, coordLabel(POINTY, s.x, s.y)).x.toFixed(3), s.x.toFixed(3), 'on a centre');
  }
  // Flat-top hexes: north/south exist, east/west do not.
  const f = { ...parseCoord(FLAT, 'C3'), size: 1 };
  assert.equal(stepTarget(f, MOVE_KEYS.ArrowUp, FLAT).word, 'north');
  assert.ok(stepTarget(f, MOVE_KEYS.ArrowRight, FLAT).error);
  assert.match(hexKeyHelp(POINTY), /Right arrow: east/);
  assert.match(hexKeyHelp(FLAT), /Up arrow: north/);
  assert.equal(hexKeyHelp(SQUARE), null);
  // Gridless: one 5-ft step, no snapping.
  assert.deepEqual(stepTarget({ x: 10, y: 10 }, MOVE_KEYS.ArrowDown, NONE), { x: 10, y: 80, word: 'south' });
});

// ------------------------------------------------------------------ pure: turns & palettes
test('turn announcements: your turn is urgent, hidden turns say nothing', () => {
  const entries = [{ id: 'e1', tokenId: 't1', name: 'Aria', ownerId: 'p1' }, { id: 'e2', tokenId: 't2', name: 'Goblin', ownerId: 'gm' }];
  const s = (turnId, round = 1, active = true) => ({ active, round, turnId, entries });
  assert.deepEqual(turnAnnouncement(s(null, 0, false), s('e2'), { meId: 'p1' }), { text: "Combat started. Round 1. Goblin's turn.", urgent: false });
  assert.deepEqual(turnAnnouncement(s('e2'), s('e1'), { meId: 'p1' }), { text: 'Your turn: Aria.', urgent: true });
  assert.deepEqual(turnAnnouncement(s('e1'), s('e2', 2), { meId: 'p1' }), { text: "Round 2. Goblin's turn.", urgent: false });
  assert.equal(turnAnnouncement(s('e1'), s('e1'), { meId: 'p1' }), null, 'no change');
  assert.equal(turnAnnouncement(s('e1'), { active: true, round: 1, turnId: null, entries }, { meId: 'p1' }), null, 'a hidden entry is acting');
  assert.deepEqual(turnAnnouncement(s('e1'), s(null, 1, false), { meId: 'p1' }), { text: 'Combat ended.', urgent: false });
  // ownerId missing on the entry: fall back to the token's owner.
  const noOwner = { active: true, round: 1, turnId: 'e9', entries: [{ id: 'e9', tokenId: 't9', name: 'Pip' }] };
  assert.equal(turnAnnouncement(s('e2'), noOwner, { meId: 'p1', ownerOf: () => 'p1' }).urgent, true);
  assert.equal(speakable('  a\n\n b  '), 'a b');
  assert.equal(speakable('x'.repeat(300), 10).length, 10);
});

test('colour-blind palette uses Okabe-Ito colours; condition badges become label-only', () => {
  const safe = new Set(Object.values(OKABE_ITO));
  assert.deepEqual(hpColors(0.9), ['#62c48c', '#2f7d52'], 'default unchanged');
  assert.equal(hpColors(0.9, 'cb')[0], '#56b4e9');
  assert.equal(hpColors(0.1, 'cb')[1], '#d55e00');
  for (const c of ['#e0533f', '#3f8fe0', '#43b06b', '#b86fe0', '#e0a23f', '#3fc7c7', '#e05f9c', '#9ad04a']) assert.ok(safe.has(safeColor(c)), c);
  assert.equal(safeColor('#808080'), '#808080', 'greys keep their colour');
  assert.equal(safeColor('#e0533f', 'default'), '#e0533f');
  assert.equal(conditionColor('#b8427a', 'cb'), '#141414');
  assert.ok(contrast('#fff8e6', '#141414') >= 7);
});

// ------------------------------------------------------------------ static checks (CI, no browser)
test('theme text tokens meet WCAG AA on every panel colour, in both themes', () => {
  const theme = vars(read('public/css/theme.css'), ':root');
  const high = { ...theme, ...vars(read('public/css/a11y.css'), "html[data-contrast='high']") };
  for (const [name, t] of [['dark', theme], ['high contrast', high]]) {
    for (const fg of ['text', 'text-dim', 'text-faint']) {
      for (const bg of ['bg', 'bg-2', 'panel', 'panel-2', 'panel-3']) {
        const r = contrast(t[fg], t[bg]);
        assert.ok(r >= 4.5, `${name}: --${fg} ${t[fg]} on --${bg} ${t[bg]} is ${r.toFixed(2)}:1`);
      }
    }
  }
  for (const fg of ['text', 'text-dim', 'text-faint']) for (const bg of ['bg', 'panel', 'panel-2', 'panel-3']) assert.ok(contrast(high[fg], high[bg]) >= 7, `high contrast is AAA: --${fg} on --${bg}`);
});

test('condition badge colours keep their white label readable (4.5:1)', () => {
  for (const c of CONDITIONS) assert.ok(contrast('#fff8e6', c.color) >= 4.5, `${c.label} ${c.color}: ${contrast('#fff8e6', c.color).toFixed(2)}`);
});

test('every page: lang, title, a11y boot before modules, image alt text, labelled fields', () => {
  for (const f of fs.readdirSync(path.join(ROOT, 'public')).filter((n) => n.endsWith('.html'))) {
    const html = read(`public/${f}`);
    assert.match(html, /<html lang="[a-z]{2}/, `${f}: lang`);
    assert.match(html, /<title>[^<]+<\/title>/, `${f}: title`);
    const boot = html.indexOf('/js/a11y-boot.js');
    assert.ok(boot > 0, `${f}: loads a11y-boot.js`);
    assert.match(html, /\/css\/a11y\.css/, `${f}: a11y.css`);
    const firstModule = html.search(/<script type="module"/);
    if (firstModule > 0) assert.ok(boot < firstModule, `${f}: preferences apply before modules run`);
    for (const img of html.match(/<img\b[^>]*>/g) ?? []) assert.match(img, /\balt=/, `${f}: ${img}`);
    // Each visible input / select / textarea has a label (wrapping label, for=, aria-label or aria-labelledby).
    for (const m of html.matchAll(/<(input|select|textarea)\b([^>]*)>/g)) {
      const attrs = m[2];
      if (/type="(hidden|submit|button)"/.test(attrs)) continue;
      const id = /\bid="([^"]+)"/.exec(attrs)?.[1];
      const before = html.slice(Math.max(0, m.index - 400), m.index);
      const wrapped = before.lastIndexOf('<label') > before.lastIndexOf('</label>');
      const ok = /aria-label(ledby)?=/.test(attrs) || wrapped || (id && html.includes(`for="${id}"`));
      assert.ok(ok, `${f}: unlabelled <${m[1]}${attrs}>`);
    }
    assert.ok(!/maximum-scale=1|user-scalable=no/.test(html), `${f}: zoom must stay allowed`);
  }
});

test('client source: ARIA patterns that axe flagged stay fixed', () => {
  const dir = path.join(ROOT, 'public/js');
  const files = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(d, e.name));
      else if (e.name.endsWith('.js')) files.push(path.join(d, e.name));
    }
  };
  walk(dir);
  const problems = [];
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    const rel = path.relative(ROOT, f);
    // el(...) attribute objects on one line: a radio / checkbox / switch must say whether it is checked.
    for (const m of src.matchAll(/\{[^{}\n]*role: '(radio|checkbox|switch|menuitemradio)'[^{}\n]*\}/g)) {
      if (!/aria-checked/.test(m[0])) problems.push(`${rel}: role ${m[1]} without aria-checked: ${m[0].slice(0, 120)}`);
    }
    // role="button" on a non-button must be focusable.
    for (const m of src.matchAll(/\{[^{}\n]*role: 'button'[^{}\n]*\}/g)) if (!/tabindex/.test(m[0])) problems.push(`${rel}: role button without tabindex`);
    // A textbox may not carry aria-expanded (use a combobox input instead).
    for (const m of src.matchAll(/el\('textarea', \{[^}]*\}/gs)) if (/aria-expanded/.test(m[0])) problems.push(`${rel}: aria-expanded on a textarea`);
    if (/maximum-scale|user-scalable/.test(src)) problems.push(`${rel}: blocks zoom`);
  }
  assert.deepEqual(problems, []);
  // The chat log is not a live region of its own (the a11y module announces revealed messages).
  assert.match(read('public/js/modules/chat.js'), /class: 'chat-log', 'aria-live': 'off'/);
  // The a11y module loads first so ctx.state.a11y / ui.announce exist for everyone.
  assert.equal(JSON.parse(read('public/js/modules/index.json'))[0], 'a11y');
});

test('preference boot script: cleans input, wraps prefers-reduced-motion, notifies', () => {
  const store = new Map();
  const listeners = [];
  const ds = {};
  const styles = {};
  const realMql = (q) => ({ media: q, matches: false, addEventListener: (t, fn) => listeners.push(fn) });
  const sandbox = {
    window: { matchMedia: realMql, addEventListener() {} },
    document: { documentElement: { dataset: ds, style: { setProperty: (k, v) => (styles[k] = v) } } },
    localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) },
    console,
  };
  store.set('rollhaven:a11y', JSON.stringify({ contrast: 'high', scale: 9, font: 'comic', motion: 'reduce', announce: { chat: false } }));
  vm.runInNewContext(read('public/js/a11y-boot.js'), sandbox);
  const api = sandbox.window.rollhavenA11y;
  assert.equal(ds.contrast, 'high');
  assert.equal(ds.font, 'default', 'unknown font ignored');
  assert.equal(styles['--text-scale'], '1', 'unknown scale ignored');
  assert.equal(api.get().announce.chat, false);
  assert.equal(api.get().announce.turns, true);
  const mq = sandbox.window.matchMedia('(prefers-reduced-motion: reduce)');
  assert.equal(mq.matches, true, 'in-app setting wins over the system');
  let fired = 0;
  mq.addEventListener('change', () => fired++);
  let notified = null;
  api.on((p) => (notified = p));
  api.set({ motion: 'auto', scale: 1.3, palette: 'cb' });
  assert.equal(mq.matches, false);
  assert.equal(fired, 1);
  assert.equal(notified.palette, 'cb');
  assert.equal(styles['--text-scale'], '1.3');
  assert.equal(JSON.parse(store.get('rollhaven:a11y')).scale, 1.3);
  assert.equal(sandbox.window.matchMedia('(min-width: 10px)').media, '(min-width: 10px)', 'other queries untouched');
});

// ------------------------------------------------------------------ server: scene descriptions
let srv;
let dataDir;
const clients = [];
before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-a11y-'));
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
  socket.seen = [];
  socket.onAny((event, data) => socket.seen.push({ event, data }));
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', reject);
  });
}
const request = (socket, event, data = {}) => socket.timeout(3000).emitWithAck(event, data);
async function ok(socket, event, data) {
  const res = await request(socket, event, data);
  assert.equal(res.ok, true, `${event}: ${res.error}`);
  return res;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lastOf = (socket, event) => [...socket.seen].reverse().find((e) => e.event === event)?.data;
async function uploadScene(code, key, name, activate = 'false') {
  const form = new FormData();
  form.append('name', name);
  form.append('activate', activate);
  form.append('file', new Blob([PNG], { type: 'image/png' }), 'map.png');
  const res = await fetch(`${srv.url}/api/rooms/${code}/maps`, { method: 'POST', headers: { 'X-Player-Key': key }, body: form });
  assert.equal(res.status, 201);
  return (await res.json()).map;
}
async function table() {
  const res = await fetch(`${srv.url}/api/rooms`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ roomName: 'Described', playerName: 'DM' }) });
  const { room, key: gmKey } = await res.json();
  const gm = await client();
  await ok(gm, 'room:join', { code: room.code, name: 'DM', key: gmKey });
  await ok(gm, 'room:sync');
  const main = await uploadScene(room.code, gmKey, 'Crypt', 'true');
  const prep = await uploadScene(room.code, gmKey, 'Secret lair');
  const p1 = await client();
  await ok(p1, 'room:join', { code: room.code, name: 'Alice' });
  await ok(p1, 'room:sync');
  await sleep(30);
  return { code: room.code, gm, gmKey, p1, main, prep };
}

test('a11y module loads', async () => {
  const health = await (await fetch(`${srv.url}/api/health`)).json();
  assert.ok(health.modules.includes('a11y'));
  assert.deepEqual(health.failed, []);
});

test('scene descriptions: GM writes, players on that scene read, prepared scenes never leak', async () => {
  const { gm, p1, main, prep } = await table();
  const SECRET = 'A dragon sleeps on a hoard of 9137 coins';
  const r = await ok(gm, 'a11y:set', { mapId: main.id, text: '  A damp crypt.\r\n\r\n\r\nFour stone coffins line the walls.  ' });
  assert.equal(r.text, 'A damp crypt.\n\nFour stone coffins line the walls.');
  await sleep(50);
  assert.equal(lastOf(p1, 'a11y:description').text, r.text, 'live to players on the scene');
  assert.equal((await ok(p1, 'a11y:get')).text, r.text);

  await ok(gm, 'a11y:set', { mapId: prep.id, text: SECRET });
  await sleep(50);
  assert.ok(!JSON.stringify(p1.seen).includes('9137 coins'), 'prep scene text not sent to players');
  assert.equal((await ok(p1, 'a11y:get', { mapId: prep.id })).mapId, main.id, 'players can only ask for their own scene');

  // Players cannot write; bad input refused.
  assert.equal((await request(p1, 'a11y:set', { mapId: main.id, text: 'hacked' })).ok, false);
  assert.match((await request(gm, 'a11y:set', { mapId: main.id, text: 'x'.repeat(DESCRIPTION_MAX + 1) })).error, /too long/);
  assert.match((await request(gm, 'a11y:set', { mapId: 'm_nope', text: 'x' })).error, /not found/i);
  assert.equal((await request(gm, 'a11y:set', { mapId: main.id, text: { a: 1 } })).ok, false);

  // Moving the players there delivers it with the scene.
  p1.seen.length = 0;
  await ok(gm, 'map:activate', { id: prep.id });
  await sleep(120);
  assert.equal(lastOf(p1, 'a11y:description')?.text, SECRET);

  // Clearing.
  await ok(gm, 'a11y:set', { mapId: prep.id, text: '' });
  assert.equal((await ok(p1, 'a11y:get')).text, '');
});

test('descriptions are copied with a duplicated scene and deleted with a removed one', async () => {
  const { code, gm, main } = await table();
  await ok(gm, 'a11y:set', { mapId: main.id, text: 'Moss and bones.' });
  const dup = await ok(gm, 'scene:duplicate', { id: main.id });
  const dupId = dup.scene?.id ?? dup.map?.id ?? dup.id;
  await sleep(30);
  assert.equal(srv.services.a11y.description(code, dupId), 'Moss and bones.');
  await ok(gm, 'map:remove', { id: main.id });
  await sleep(30);
  assert.equal(srv.rooms.getState(code, 'a11y').scenes[main.id], undefined);
});

test('spectators may read the description but not change it', async () => {
  const { gm, main } = await table();
  await ok(gm, 'a11y:set', { mapId: main.id, text: 'Torchlit hall.' });
  const { invite } = await ok(gm, 'spectator:invite:create', { label: 'OBS' });
  const s = await client();
  await ok(s, 'spectator:join', { token: invite.token });
  assert.equal((await ok(s, 'a11y:get')).text, 'Torchlit hall.');
  assert.equal((await request(s, 'a11y:set', { text: 'x' })).ok, false);
});

test('backup round trip keeps descriptions on the restored scenes', async () => {
  const { code, gm, gmKey, main } = await table();
  await ok(gm, 'a11y:set', { mapId: main.id, text: 'Rain on the cobbles.' });
  const exp = await fetch(`${srv.url}/api/rooms/${code}/backup`, { headers: { 'X-Player-Key': gmKey } });
  assert.equal(exp.status, 200);
  const form = new FormData();
  form.append('file', new Blob([Buffer.from(await exp.arrayBuffer())], { type: 'application/zip' }), 'b.zip');
  const imp = await fetch(`${srv.url}/api/rooms/${code}/backup/import`, { method: 'POST', headers: { 'X-Player-Key': gmKey }, body: form });
  const body = await imp.json();
  assert.equal(imp.status, 201, JSON.stringify(body));
  assert.ok(body.report.modules.a11y?.ok, JSON.stringify(body.report.modules.a11y));
  const scenes = Object.entries(srv.rooms.getState(body.room.code, 'a11y').scenes);
  assert.equal(scenes.length, 1);
  assert.notEqual(scenes[0][0], main.id);
  assert.equal(scenes[0][1].text, 'Rain on the cobbles.');
});
