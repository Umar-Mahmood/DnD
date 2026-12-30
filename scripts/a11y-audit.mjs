#!/usr/bin/env node
// F-023 browser accessibility audit (axe-core): landing, table as GM / player /
// spectator, every side-panel tool, dialogs (palette, invite, help), windows
// (sheet, stat block, journal), the token popover, the Board list, the
// high-contrast + large-text + readable-font + colour-blind preferences and
// the phone layout. Prints serious/critical counts per view and writes a JSON
// report. Not part of `npm test` (needs Chrome); see docs/ACCESSIBILITY.md.
//
//   mkdir -p /tmp/axe && npm i --prefix /tmp/axe axe-core playwright-core
//   AXE_DIR=/tmp/axe CHROME=/usr/bin/google-chrome node scripts/a11y-audit.mjs report.json [port]
//
// Exit code 1 when any serious or critical issue is found.
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const DIR = process.env.AXE_DIR ?? path.join(ROOT, 'node_modules');
const requireDep = createRequire(path.join(DIR, 'noop.js'));
const { chromium } = requireDep('playwright-core');
const OUT = process.argv[2] ?? 'a11y-report.json';
const PORT = Number(process.argv[3] ?? 3991);
const BASE = `http://127.0.0.1:${PORT}`;
const AXE = fs.readFileSync(requireDep.resolve('axe-core/axe.min.js'), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DATA = fs.mkdtempSync(path.join((await import('node:os')).tmpdir(), 'rh-a11y-'));
fs.rmSync(DATA, { recursive: true, force: true });
const srv = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/index.js'], {
  cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, HOST: '127.0.0.1', MAPLIBRARY_STARTER_SCALE: '0.2', ACCOUNTS_SCRYPT_N: '4096' },
});
srv.stderr.on('data', (d) => process.env.V && process.stderr.write(d));
for (let i = 0; i < 150; i++) { try { if ((await fetch(`${BASE}/api/health`)).ok) break; } catch {} await sleep(100); }

const browser = await chromium.launch({ executablePath: process.env.CHROME ?? '/usr/bin/google-chrome', headless: true, args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader'] });
const all = {}; // where -> violations
const errors = [];

async function mkPage(label, { mobile = false, init = {} } = {}) {
  const ctx = await browser.newContext({
    bypassCSP: true, serviceWorkers: 'block', reducedMotion: 'reduce',
    viewport: mobile ? { width: 390, height: 844 } : { width: 1400, height: 900 },
    ...(mobile ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}),
  });
  await ctx.addInitScript(([n, c, k, prefs]) => {
    if (n) localStorage.setItem('rollhaven:name', JSON.stringify(n));
    for (const t of ['gmTour', 'playerTips', 'ownTokenTip']) localStorage.setItem('rollhaven:onboarding:' + t, '1');
    if (k && c) localStorage.setItem(`rollhaven:key:${c}`, JSON.stringify(k));
    if (prefs) localStorage.setItem('rollhaven:a11y', JSON.stringify(prefs));
  }, [init.name, init.code, init.key, init.prefs]);
  const p = await ctx.newPage();
  p.label = label;
  p.on('pageerror', (e) => errors.push(`${label}: ${e.message}`));
  return p;
}
async function axe(p, where, opts = {}) {
  await p.evaluate(AXE);
  const res = await p.evaluate(async (o) => {
    const r = await window.axe.run(document, { resultTypes: ['violations'], runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'] }, ...o });
    return r.violations.map((v) => ({ id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.map((n) => ({ t: n.target.join(' '), s: n.failureSummary?.split('\n').slice(0, 3).join(' | '), h: n.html.slice(0, 160) })) }));
  }, opts);
  all[where] = res;
  const ser = res.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  console.log(`${where}: ${res.length} rules (${ser.length} serious/critical: ${ser.map((v) => `${v.id}x${v.nodes.length}`).join(', ')})`);
}
const ready = (p) => p.waitForFunction(() => window.__table?.modules?.length > 20 && document.querySelector('#conn-status')?.dataset.state === 'online', null, { timeout: 30000 }).then(() => sleep(800));
const req = (p, ev, data = {}) => p.evaluate(([e, d]) => window.__table.socket.request(e, d).catch((err) => ({ ok: false, error: err.message })), [ev, data]);

async function panels(p, prefix) {
  const groups = await p.$$eval('.nav-group[data-group]', (b) => b.filter((x) => !x.hidden).map((x) => x.dataset.group));
  for (const g of groups) {
    await p.click(`.nav-group[data-group=${g}]`);
    await sleep(200);
    const chips = await p.$$eval('.nav-chip', (b) => b.filter((x) => !x.hidden).map((x) => x.dataset.tab));
    for (const c of chips) {
      await p.click(`.nav-chip[data-tab="${c}"]`);
      await sleep(350);
      await axe(p, `${prefix}/panel:${g}/${c}`, { include: [['#panel']] });
    }
  }
}

try {
  // ---------------------------------------------------------------- landing
  const land = await mkPage('landing');
  await land.goto(BASE + '/');
  await sleep(1200);
  await axe(land, 'landing');
  const landM = await mkPage('landing-m', { mobile: true });
  await landM.goto(BASE + '/');
  await sleep(1200);
  await axe(landM, 'landing/mobile');

  // ---------------------------------------------------------------- demo room (GM)
  const demo = await fetch(`${BASE}/api/onboarding/demo`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ playerName: 'Mira' }) }).then((r) => r.json());
  const code = demo.room.code;
  const gm = await mkPage('GM', { init: { name: 'Mira', code, key: demo.key, prefs: process.env.PREFS ? JSON.parse(process.env.PREFS) : undefined } });
  await gm.goto(`${BASE}/table.html?room=${code}`);
  await ready(gm);
  await sleep(1500);
  await axe(gm, 'gm/table');
  await panels(gm, 'gm');

  const pl = await mkPage('Player', { init: { name: 'Alice' } });
  await pl.goto(`${BASE}/table.html?room=${code}`);
  await ready(pl);
  // give the player a token + sheet
  const me = await pl.evaluate(() => window.__table.me.id);
  await req(pl, 'token:add', { name: 'Aria', x: 300, y: 300 });
  const sheet = await req(pl, 'sheets:create', { name: 'Aria', data: { name: 'Aria', hp: 20, hpMax: 20, ac: 15 } });
  await sleep(1000);
  await axe(pl, 'player/table');
  await panels(pl, 'player');

  // ---------------------------------------------------------------- dialogs & windows (GM)
  const tryStep = async (name, fn) => { try { await fn(); } catch (e) { console.log('skip', name, e.message.split('\n')[0]); } };
  await tryStep('palette', async () => { await gm.keyboard.press('Control+k'); await sleep(300); await axe(gm, 'gm/dialog:palette'); await gm.keyboard.press('Escape'); });
  await tryStep('invite', async () => { await gm.click('#room-code-btn'); await sleep(500); await axe(gm, 'gm/dialog:invite'); await gm.keyboard.press('Escape'); await sleep(200); });
  await tryStep('help', async () => { await gm.locator('[data-action=onboarding-help]').click(); await sleep(500); await axe(gm, 'gm/dialog:help'); await gm.keyboard.press('Escape'); await sleep(200); });
  await tryStep('sheet window', async () => {
    const r = await pl.evaluate(() => [...document.querySelectorAll('.tab-sheets button:not([hidden])')].map((b) => b.textContent).slice(0, 8));
    console.log('sheet buttons', r);
    await pl.click('.nav-group[data-group=play]');
    await pl.locator('.nav-chip[data-tab=sheets]').click();
    await sleep(300);
    await pl.locator('.tab-sheets button:visible', { hasText: 'Aria' }).first().click();
    await sleep(800);
    await axe(pl, 'player/window:sheet');
  });
  await tryStep('statblock', async () => {
    await gm.click('.nav-group[data-group=world]');
    await gm.locator('.nav-chip[data-tab=bestiary]').click();
    await sleep(400);
    await gm.locator('.cmp-row:visible').first().click();
    await sleep(700);
    await axe(gm, 'gm/window:statblock');
  });
  await tryStep('journal', async () => {
    await gm.click('.nav-group[data-group=world]');
    await gm.locator('.nav-chip[data-tab=journal]').click();
    await sleep(400);
    await gm.locator('.jr-row:visible').first().click();
    await sleep(700);
    await axe(gm, 'gm/window:journal');
  });
  await tryStep('token popover', async () => {
    const pos = await gm.evaluate(() => { const t = [...window.__table.state.tokens.values()][0]; const s = window.__table.board.toScreen(t.x, t.y); const r = window.__table.board.canvas.getBoundingClientRect(); return { x: r.left + s.x, y: r.top + s.y }; });
    await gm.mouse.click(pos.x, pos.y, { button: 'right' });
    await sleep(600);
    await axe(gm, 'gm/popover:token');
    await gm.keyboard.press('Escape');
  });

  await tryStep('boardlist', async () => {
    await pl.keyboard.press('Escape');
    await pl.click('#board');
    await pl.keyboard.press('Shift+B');
    await sleep(600);
    await axe(pl, 'player/boardlist');
    console.log('rows', await pl.$$eval('.a11y-row', (b) => b.map((x) => x.textContent).slice(0, 4)));
    await pl.focus('.a11y-pad');
    await pl.keyboard.press('ArrowRight');
    await sleep(900);
    console.log('live', await pl.evaluate(() => [...document.querySelectorAll('[id^=a11y-live]')].map((n) => n.textContent)));
    await axe(pl, 'player/boardlist-after-move');
  });
  await tryStep('high contrast', async () => {
    await pl.evaluate(() => window.rollhavenA11y.set({ contrast: 'high', scale: 1.3, font: 'readable', palette: 'cb' }));
    await sleep(400);
    await axe(pl, 'player/high-contrast/table');
    await panels(pl, 'player/high-contrast');
    await pl.evaluate(() => window.rollhavenA11y.set({ contrast: 'normal', scale: 1, font: 'default', palette: 'default' }));
  });

  // ---------------------------------------------------------------- spectator
  await tryStep('spectator', async () => {
    const inv = await req(gm, 'spectator:invite:create', { label: 'audit' });
    const sp = await mkPage('Spectator');
    await sp.goto(`${BASE}/table.html#watch=${inv.invite.token}`);
    await sp.waitForFunction(() => window.__table?.modules?.length > 20, null, { timeout: 30000 });
    await sleep(1500);
    await axe(sp, 'spectator/table');
  });

  // ---------------------------------------------------------------- mobile player
  const mob = await mkPage('Mobile', { mobile: true, init: { name: 'Bob' } });
  await mob.goto(`${BASE}/table.html?room=${code}`);
  await ready(mob);
  await axe(mob, 'mobile/table');
  await tryStep('mobile panels', async () => panels(mob, 'mobile'));
} catch (e) {
  console.error('FATAL', e);
} finally {
  // summary: dedupe by rule+target
  const uniq = new Map();
  for (const [where, vs] of Object.entries(all)) for (const v of vs) for (const n of v.nodes) {
    const k = `${v.id}|${n.t}`;
    if (!uniq.has(k)) uniq.set(k, { id: v.id, impact: v.impact, t: n.t, s: n.s, h: n.h, where });
  }
  const list = [...uniq.values()];
  const by = (imp) => list.filter((x) => x.impact === imp).length;
  const summary = { views: Object.keys(all).length, unique: list.length, critical: by('critical'), serious: by('serious'), moderate: by('moderate'), minor: by('minor'),
    perView: Object.fromEntries(Object.entries(all).map(([w, vs]) => [w, vs.filter((v) => v.impact === 'serious' || v.impact === 'critical').reduce((a, v) => a + v.nodes.length, 0)])) };
  fs.writeFileSync(OUT, JSON.stringify({ summary, list, errors }, null, 1));
  console.log(JSON.stringify({ ...summary, perView: undefined }));
  console.log('errors', errors.slice(0, 10));
  await browser.close();
  srv.kill('SIGTERM');
  fs.rmSync(DATA, { recursive: true, force: true });
  process.exitCode = summary.critical + summary.serious > 0 ? 1 : 0;
}
