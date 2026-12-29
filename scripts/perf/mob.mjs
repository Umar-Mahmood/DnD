// F-040 touch follow-ups e2e on a phone viewport: node mob.mjs <port> (after seed.mjs; the map must be fresh for the gridcal card).
import { createRequire } from 'node:module';
// playwright-core is not a project dependency: install it in the directory you run from
// (npm i playwright-core) and point CHROME at a Chrome/Chromium binary.
const pw = await import(createRequire(`${process.cwd()}/`).resolve('playwright-core'));
const chromium = pw.chromium ?? pw.default.chromium;
const CHROME = process.env.CHROME || '/usr/bin/google-chrome';
import fs from 'node:fs';
const port = Number(process.argv[2] || 4790);
const info = JSON.parse(fs.readFileSync(`info-${port}.json`, 'utf8'));
const browser = await chromium.launch({ executablePath: CHROME });
const ok = (c, m) => { console.log(c ? 'PASS' : 'FAIL', m); if (!c) process.exitCode = 1; };
async function open(who, { phone = true, seenGrid = true } = {}) {
  const c = await browser.newContext(phone ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, serviceWorkers: 'block' } : { viewport: { width: 1400, height: 900 }, serviceWorkers: 'block' });
  await c.addInitScript(({ code, who, seenGrid }) => {
    localStorage.setItem('rollhaven:name', JSON.stringify(who.name)); localStorage.setItem(`rollhaven:key:${code}`, JSON.stringify(who.key));
    for (const k of ['gmTour', 'playerTips', 'ownTokenTip']) localStorage.setItem(`rollhaven:onboarding:${k}`, 'true');
    if (seenGrid) localStorage.setItem(`rollhaven:gridcal:seen:${code}`, JSON.stringify(['m_bench']));
  }, { code: info.code, who, seenGrid });
  const page = await c.newPage();
  page.on('pageerror', (e) => console.log('pageerror', e.message));
  await page.goto(`http://127.0.0.1:${port}/table.html?room=${info.code}`);
  await page.waitForFunction(() => window.__table?.state?.tokens?.size >= 1 && window.__table.board.bounds, null, { timeout: 60000 });
  await page.waitForTimeout(2500);
  const cdp = await c.newCDPSession(page);
  return { c, page, cdp };
}
const touch = (cdp, type, pts) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: pts.map(([x, y], i) => ({ x, y, id: pts[i][2] ?? i })) });

// 1. Gridcal card on a phone (GM, map not yet "seen").
{
  const { c, page, cdp } = await open(info.gm, { seenGrid: false });
  const card = page.locator('.gc-card');
  await card.waitFor({ state: 'visible', timeout: 60000 }).catch(() => {});
  ok(await card.isVisible(), 'gridcal card appears for the GM');
  const b1 = await card.boundingBox();
  await page.screenshot({ path: 'mob-gc-open.png' });
  ok(b1 && b1.height < 200 && b1.y < 140, `card is a compact strip at the top (${JSON.stringify(b1)})`);
  // Touch the board: the card folds into a pill.
  const cv = await page.locator('canvas.board-canvas').boundingBox();
  await touch(cdp, 'touchStart', [[cv.x + cv.width / 2, cv.y + cv.height * 0.6]]);
  await touch(cdp, 'touchEnd', []);
  await page.waitForTimeout(300);
  ok(await card.evaluate((n) => n.classList.contains('gc-collapsed')), 'touching the board collapses the card');
  const b2 = await card.boundingBox();
  ok(b2.height <= 56, `collapsed pill is small (${Math.round(b2.width)}x${Math.round(b2.height)})`);
  await page.screenshot({ path: 'mob-gc-pill.png' });
  await page.locator('.gc-card-title').tap();
  ok(!(await card.evaluate((n) => n.classList.contains('gc-collapsed'))), 'tapping the pill unfolds it');
  await page.locator('.gc-card-close').tap();
  await page.waitForTimeout(200);
  ok(!(await card.isVisible()), '× dismisses the card');
  await c.close();
}

// 2. Target from the long-press menu (player on a phone).
{
  const { c, page, cdp } = await open(info.player);
  // Find a goblin (not mine) that is visible to the player and on screen.
  const pick = await page.evaluate(() => {
    const t = window.__table; const b = t.board;
    const k = [...t.state.tokens.values()].find((k) => t.state.tokenAt(k.x, k.y)?.id === k.id);
    if (!k) return null;
    b.view.scale = 0.5; b.centerOn(k.x, k.y);
    const p = b.toScreen(k.x, k.y); const rc = b.canvas.getBoundingClientRect();
    return { id: k.id, x: p.x + rc.left, y: p.y + rc.top };
  });
  ok(!!pick, 'a visible token to long-press');
  if (pick) {
    await page.waitForTimeout(400);
    await touch(cdp, 'touchStart', [[pick.x, pick.y]]);
    await page.waitForTimeout(800);
    await touch(cdp, 'touchEnd', []);
    await page.waitForTimeout(300);
    const btn = page.locator('.cb-target-btn');
    ok(await btn.isVisible(), 'long-press menu has a Target button');
    await page.screenshot({ path: 'mob-target-menu.png' });
    await btn.tap();
    await page.waitForTimeout(500);
    const targeted = await page.evaluate((id) => document.querySelector('.cb-target-btn')?.getAttribute('aria-pressed') === 'true' || false, pick.id);
    const ring = await page.evaluate(() => [...document.querySelectorAll('.cb-target-btn')].map((b) => b.textContent));
    ok(targeted, `Target toggles to Untarget (${ring})`);
  }
  // 3. Ruler: tap with a second finger drops a waypoint.
  await page.evaluate(() => {
    window.__rulers = [];
    window.__table.socket.raw.onAnyOutgoing((ev, data) => ev === 'measure:ruler' && window.__rulers.push(data.points.length));
    document.querySelectorAll('.ts-popover, .cb-target-menu').forEach((n) => n.remove());
    
  });
  await page.locator('.measure-toolbar button').first().tap();
  await page.waitForTimeout(200);
  const cv = await page.locator('canvas.board-canvas').boundingBox();
  const x0 = cv.x + 60, y0 = cv.y + 60; // empty-ish spot near the top-left of the map view
  await touch(cdp, 'touchStart', [[x0, y0, 1]]);
  for (let i = 1; i <= 8; i++) { await touch(cdp, 'touchMove', [[x0 + i * 15, y0 + i * 10, 1]]); await page.waitForTimeout(30); }
  await touch(cdp, 'touchStart', [[x0 + 120, y0 + 80, 1], [cv.x + cv.width * 0.7, cv.y + cv.height * 0.6, 2]]); // second finger lands
  await page.waitForTimeout(120);
  await touch(cdp, 'touchEnd', [[cv.x + cv.width * 0.7, cv.y + cv.height * 0.6, 2]]); // ...and lifts quickly (CDP lists the released point)
  for (let i = 1; i <= 8; i++) { await touch(cdp, 'touchMove', [[x0 + 120 + i * 12, y0 + 80 + i * 20, 1]]); await page.waitForTimeout(30); }
  await page.waitForTimeout(150);
  const during = await page.evaluate(() => Math.max(...window.__rulers));
  await touch(cdp, 'touchEnd', []);
  await page.screenshot({ path: 'mob-ruler.png' });
  ok(during === 3, `ruler has start + 1 waypoint + cursor (${during} points sent)`);
  // A second finger that moves is still a pinch (zoom changes).
  const s0 = await page.evaluate(() => window.__table.board.view.scale);
  await touch(cdp, 'touchStart', [[x0, y0, 1]]);
  for (let i = 1; i <= 4; i++) { await touch(cdp, 'touchMove', [[x0 + i * 10, y0, 1]]); await page.waitForTimeout(30); }
  await touch(cdp, 'touchStart', [[x0 + 40, y0, 1], [x0 + 140, y0 + 100, 2]]);
  for (let i = 1; i <= 10; i++) { await touch(cdp, 'touchMove', [[x0 + 40 - i * 6, y0 - i * 6, 1], [x0 + 140 + i * 6, y0 + 100 + i * 6, 2]]); await page.waitForTimeout(30); }
  await touch(cdp, 'touchEnd', []);
  await page.waitForTimeout(300);
  const s1 = await page.evaluate(() => window.__table.board.view.scale);
  ok(s1 > s0 * 1.1, `two moving fingers still pinch-zoom (${s0.toFixed(3)} -> ${s1.toFixed(3)})`);
  await c.close();
}
// 4. Fallback menu: a token with no status that the player cannot edit.
{
  const gm = await open(info.gm, { phone: false });
  const hero = await gm.page.evaluate(() => [...window.__table.state.tokens.values()].find((k) => k.name === 'Hero 0'));
  await gm.page.evaluate(() => window.__table.socket.request('lighting:settings', { mapId: 'm_bench', enabled: false }));
  await gm.page.evaluate(async (h) => window.__table.socket.request('token:add', { name: 'Stranger', color: '#336699', size: 1, x: h.x + 100, y: h.y, ownerId: null, layer: 'tokens' }), hero);
  const { c, page, cdp } = await open(info.player);
  await page.waitForFunction(() => [...window.__table.state.tokens.values()].some((x) => x.name === 'Stranger'), null, { timeout: 8000 }).catch(() => {});
  const pick = await page.evaluate(() => {
    const t = window.__table; const b = t.board; const k = [...t.state.tokens.values()].find((x) => x.name === 'Stranger');
    if (!k) return null; b.view.scale = 0.6; b.centerOn(k.x, k.y);
    const p = b.toScreen(k.x, k.y); const rc = b.canvas.getBoundingClientRect(); return { x: p.x + rc.left, y: p.y + rc.top };
  });
  ok(!!pick, 'player sees the status-less GM token');
  if (pick) {
    await page.waitForTimeout(400);
    await touch(cdp, 'touchStart', [[pick.x, pick.y]]);
    await page.waitForTimeout(800);
    await touch(cdp, 'touchEnd', [[pick.x, pick.y]]);
    await page.waitForTimeout(300);
    ok(await page.locator('.cb-target-menu .cb-target-btn').isVisible(), 'long-press opens the small Target menu');
    await page.screenshot({ path: 'mob-target-fallback.png' });
    await page.locator('.cb-target-menu .cb-target-btn').tap();
    await page.waitForTimeout(400);
    ok(!(await page.locator('.cb-target-menu').count()), 'menu closes after targeting');
  }
  await gm.page.evaluate(() => window.__table.socket.request('lighting:settings', { mapId: 'm_bench', enabled: true }));
  await c.close(); await gm.c.close();
}
await browser.close();
