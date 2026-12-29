// F-040 bench, step 3: node bench.mjs <port> gm|player <label>  -> result-<label>-<role>.json (see docs/PERF.md).
// PROFILE=1 also records per-layer times (board.profile).
import { createRequire } from 'node:module';
// playwright-core is not a project dependency: install it in the directory you run from
// (npm i playwright-core) and point CHROME at a Chrome/Chromium binary.
const pw = await import(createRequire(`${process.cwd()}/`).resolve('playwright-core'));
const chromium = pw.chromium ?? pw.default.chromium;
const CHROME = process.env.CHROME || '/usr/bin/google-chrome';
import fs from 'node:fs';
import { execSync } from 'node:child_process';
const port = Number(process.argv[2] || 4790);
const role = process.argv[3] || 'gm';
const label = process.argv[4] || 'run';
const info = JSON.parse(fs.readFileSync(`info-${port}.json`, 'utf8'));
const who = info[role === 'gm' ? 'gm' : 'player'];
const tag = `--bench-tag-${port}-${Date.now()}`;
const browser = await chromium.launch({ executablePath: CHROME, args: [tag, '--enable-precise-memory-info'] });
const ctxB = await browser.newContext({ viewport: { width: 1600, height: 900 }, serviceWorkers: 'block', deviceScaleFactor: 1 });
await ctxB.addInitScript(({ code, who }) => {
  localStorage.setItem('rollhaven:name', JSON.stringify(who.name));
  localStorage.setItem(`rollhaven:key:${code}`, JSON.stringify(who.key));
  for (const k of ['gmTour', 'playerTips', 'ownTokenTip']) localStorage.setItem(`rollhaven:onboarding:${k}`, JSON.stringify(true));
  localStorage.setItem(`rollhaven:gridcal:seen:${code}`, JSON.stringify(['m_bench']));
  // rAF instrumentation: per-frame script time of every rAF callback.
  const raf = window.requestAnimationFrame.bind(window);
  const B = (window.__bench = { frames: [], on: false, cur: null });
  window.requestAnimationFrame = (cb) => raf((ts) => {
    const t0 = performance.now();
    try { cb(ts); } finally {
      if (B.on) {
        const d = performance.now() - t0;
        if (B.cur && B.cur.ts === ts) { B.cur.ms += d; B.cur.n++; } else { B.cur = { ts, ms: d, n: 1 }; B.frames.push(B.cur); }
      }
    }
  });
}, { code: info.code, who });
const page = await ctxB.newPage();
page.on('pageerror', (e) => console.error('pageerror', e.message));
const cdp = await ctxB.newCDPSession(page);
await cdp.send('Performance.enable');
await page.goto(`http://127.0.0.1:${port}/table.html?room=${info.code}`);
await page.waitForFunction(() => window.__table?.state?.tokens?.size >= (window.__table.isGM() ? 300 : 1) && window.__table.board.bounds, null, { timeout: 60000 });
await page.waitForTimeout(4000);
await page.evaluate(() => document.querySelectorAll('.gc-card').forEach((n) => n.remove()));
if (process.env.PROFILE) await page.evaluate(() => { if ('profile' in window.__table.board) window.__table.board.profile = true; });
const box = await page.locator('canvas.board-canvas').boundingBox();
const metric = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
function rss() {
  const pid = execSync(`pgrep -f -- '${tag}' | head -1`).toString().trim();
  const rows = execSync('ps -eo pid,ppid,rss').toString().trim().split('\n').slice(1).map((l) => l.trim().split(/\s+/).map(Number));
  const kids = new Set([Number(pid)]); let grew = true;
  while (grew) { grew = false; for (const [p, pp] of rows) if (kids.has(pp) && !kids.has(p)) { kids.add(p); grew = true; } }
  return Math.round(rows.filter(([p]) => kids.has(p)).reduce((s, r) => s + r[2], 0) / 1024);
}
async function measure(name, fn) {
  await page.evaluate(() => { window.__bench.frames = []; window.__bench.cur = null; window.__bench.on = true; const st = window.__table.board.stats; window.__bench.s0 = st ? { ...st, frameMs: 0, layerMs: 0 } : null; });
  const m0 = await metric(); const t0 = Date.now();
  await fn();
  const wall = (Date.now() - t0) / 1000; const m1 = await metric();
  const frames = await page.evaluate(() => { window.__bench.on = false; return window.__bench.frames.map((f) => f.ms); });
  const bstats = await page.evaluate(() => { const st = window.__table.board.stats, s0 = window.__bench.s0; if (!st || !s0) return null; const o = {}; for (const k of ['frames', 'bakes', 'blits', 'scaled', 'live']) o[k] = st[k] - s0[k]; o.layerMs = Object.fromEntries(Object.entries(st.layerMs).filter(([, v]) => v > 0.2).map(([k, v]) => [k, +v.toFixed(2)])); return o; });
  const s = [...frames].sort((a, b) => a - b);
  const pct = (q) => s.length ? +s[Math.min(s.length - 1, Math.floor(q * s.length))].toFixed(2) : 0;
  return { name, wall: +wall.toFixed(2), frames: frames.length, fps: +(frames.length / wall).toFixed(1), meanMs: s.length ? +(s.reduce((a, b) => a + b, 0) / s.length).toFixed(2) : 0, p95Ms: pct(0.95), maxMs: pct(1), board: bstats, cpuPct: +(((m1.TaskDuration - m0.TaskDuration) / wall) * 100).toFixed(1), scriptPct: +(((m1.ScriptDuration - m0.ScriptDuration) / wall) * 100).toFixed(1) };
}
const cx = box.x + box.width / 2, cy = box.y + box.height / 2;
async function drag(button, sx, sy, dx, dy, steps = 150) {
  await page.mouse.move(sx, sy); await page.mouse.down({ button });
  for (let i = 1; i <= steps; i++) { const k = Math.sin((i / steps) * Math.PI * 2); await page.mouse.move(sx + dx * k, sy + dy * (i / steps)); await page.waitForTimeout(16); }
  await page.mouse.up({ button });
}
const out = { label, role, results: [] };
const fitView = () => page.evaluate(() => window.__table.board.fitContent());
await fitView(); await page.waitForTimeout(1500);
out.results.push(await measure('idle 5s (fit)', () => page.waitForTimeout(5000)));
out.results.push(await measure('pan, fit zoom (whole map)', () => drag('middle', cx, cy, 300, 120)));
const rafPan = () => page.evaluate(() => new Promise((done) => { const b = window.__table.board; const t0 = performance.now(); const x0 = b.view.x; (function step(t) { const k = (t - t0) / 3000; b.view.x = x0 + Math.sin(k * Math.PI * 2) * 250; b.centerOn((b.size.w / 2 - b.view.x) / b.view.scale, (b.size.h / 2 - b.view.y) / b.view.scale); if (k < 1) requestAnimationFrame(step); else done(); })(t0); }));
out.results.push(await measure('pan in-page 3s, fit zoom', rafPan));
await page.evaluate(() => { const b = window.__table.board; b.view.scale = 1; b.centerOn(4000, 4000); }); await page.waitForTimeout(1500);
out.results.push(await measure('pan, 100% zoom', () => drag('middle', cx, cy, 300, 120)));
out.results.push(await measure('pan in-page 3s, 100% zoom', rafPan));
await page.evaluate(() => { const b = window.__table.board; b.view.scale = 0.4; b.centerOn(4000, 4000); }); await page.waitForTimeout(1500);
const tok = await page.evaluate(() => {
  const t = window.__table; const r = t.board.visibleRect();
  const list = [...t.state.tokens.values()].filter((k) => (t.isGM() || k.ownerId === t.me.id) && t.state.tokenAt(k.x, k.y)?.id === k.id && k.x > r.x + 200 && k.x < r.x + r.w - 600 && k.y > r.y + 200 && k.y < r.y + r.h - 600);
  const k = list[0]; const p = t.board.toScreen(k.x, k.y); return { id: k.id, x: p.x, y: p.y };
});
out.results.push(await measure('drag token, 40% zoom', () => drag('left', box.x + tok.x, box.y + tok.y, 120, 150)));
await page.waitForTimeout(1500);
await fitView(); await page.waitForTimeout(1500);
const tok2 = await page.evaluate(() => {
  const t = window.__table; const list = [...t.state.tokens.values()].filter((k) => (t.isGM() || k.ownerId === t.me.id) && t.state.tokenAt(k.x, k.y)?.id === k.id).sort((a, b) => Math.hypot(a.x - 3000, a.y - 3000) - Math.hypot(b.x - 3000, b.y - 3000));
  const p = t.board.toScreen(list[0].x, list[0].y); return { x: p.x, y: p.y, id: list[0].id };
});
out.results.push(await measure('drag token, fit zoom', () => drag('left', box.x + tok2.x, box.y + tok2.y, 60, 60)));
await page.evaluate(() => { const b = window.__table.board; b.view.scale = 0.4; b.centerOn(4000, 4000); }); await page.waitForTimeout(1500);
out.results.push(await measure('zoom wheel, 40%..', async () => { await page.mouse.move(cx, cy); for (let i = 0; i < 60; i++) { await page.mouse.wheel(0, i < 30 ? -40 : 40); await page.waitForTimeout(16); } }));
await page.waitForTimeout(1500);
out.results.push(await measure('idle 5s (after interaction)', () => page.waitForTimeout(5000)));
const m = await metric();
out.memory = { jsHeapMB: +(m.JSHeapUsedSize / 1048576).toFixed(1), chromeRssMB: rss() };
console.log(JSON.stringify(out, null, 1));
fs.writeFileSync(`result-${label}-${role}.json`, JSON.stringify(out, null, 1));
await browser.close();
