// Perf HUD (F-040): a developer overlay with board render statistics.
// Off unless the page URL has ?perf (or ?perf=1); then it costs nothing when
// the board is idle (it samples twice a second and never requests a render).
//
//   /table.html?room=CODE&perf=1
//
// Shows renders/s, render time (mean / p95 / max of the last 120 renders),
// how cached bands were used (baked / copied / stretched / live), cache and
// sprite memory, JS heap, DOM size and socket traffic. Checkboxes switch the
// per-layer timing (which flushes the canvas after each layer, so it includes
// rasterising) and turn layer caching off for A/B comparisons.

import { rollingStats } from '../core/perf-logic.js';

export function init(ctx) {
  const params = new URLSearchParams(location.search);
  if (!params.has('perf') || params.get('perf') === '0') return;
  const { el, ui, board, socket } = ctx;
  ui.stylesheet('/css/modules/perf.css');

  // Socket traffic counters.
  const traffic = { in: 0, out: 0, moves: 0 };
  socket.raw.onAny?.((event) => {
    traffic.in++;
    if (event === 'token:moved') traffic.moves++;
  });
  socket.raw.onAnyOutgoing?.(() => traffic.out++);

  const lines = el('pre', { class: 'perf-lines', 'aria-live': 'off' });
  const layersBox = el('pre', { class: 'perf-layers' });
  const profileBox = el('input', {
    type: 'checkbox',
    onchange: () => {
      board.profile = profileBox.checked;
      layersBox.hidden = !profileBox.checked;
      board.requestRender();
    },
  });
  const cacheBox = el('input', { type: 'checkbox', checked: board.caching !== false, onchange: () => (board.caching = cacheBox.checked) });
  const hud = el(
    'div',
    { class: 'perf-hud', 'data-no-board-keys': '', role: 'status', 'aria-label': 'Performance statistics' },
    el('div', { class: 'perf-title' }, el('strong', { text: 'Perf' }), el('button', { class: 'perf-close', type: 'button', 'aria-label': 'Close perf HUD', text: '×', onclick: () => stop() })),
    lines,
    el('label', { class: 'perf-opt' }, profileBox, ' time layers'),
    el('label', { class: 'perf-opt' }, cacheBox, ' layer caching'),
    layersBox
  );
  layersBox.hidden = true;
  document.body.append(hud);

  const mb = (n) => `${(n / 1048576).toFixed(1)} MB`;
  let prev = { ...board.stats, t: performance.now(), ...traffic };
  function sample() {
    const s = board.stats;
    if (!s) {
      lines.textContent = 'This board has no stats.';
      return;
    }
    const t = performance.now();
    const dt = (t - prev.t) / 1000 || 1;
    const rate = (k) => ((s[k] - prev[k]) / dt).toFixed(0);
    const f = rollingStats(s.frameMs);
    const cache = board.cacheBytes?.() ?? { bands: 0, sprites: 0, spriteCount: 0 };
    const heap = performance.memory?.usedJSHeapSize;
    const idle = s.frames === prev.frames;
    lines.textContent = [
      `renders/s ${rate('frames')}${idle ? '  (idle)' : ''}`,
      `render ms ${f.mean.toFixed(2)} avg · ${f.p95.toFixed(2)} p95 · ${f.max.toFixed(1)} max`,
      `bands/s   bake ${rate('bakes')} · copy ${rate('blits')} · zoom ${rate('scaled')} · live ${rate('live')}`,
      `cache     ${mb(cache.bands)} bands · ${mb(cache.sprites)} in ${cache.spriteCount} sprites`,
      heap ? `JS heap   ${mb(heap)}` : null,
      `tokens    ${ctx.state.tokens?.size ?? 0} · DOM ${document.getElementsByTagName('*').length} nodes`,
      `socket/s  in ${((traffic.in - prev.in) / dt).toFixed(0)} (moves ${((traffic.moves - prev.moves) / dt).toFixed(0)}) · out ${((traffic.out - prev.out) / dt).toFixed(0)}`,
      `zoom      ${(board.view.scale * 100).toFixed(0)}% · dpr ${board.pixelRatio}`,
    ]
      .filter(Boolean)
      .join('\n');
    if (board.profile) {
      layersBox.textContent = Object.entries(s.layerMs)
        .sort((a, b) => b[1] - a[1])
        .map(([id, ms]) => `${id.padEnd(18)} ${ms.toFixed(2)} ms`)
        .join('\n');
    }
    prev = { ...s, t, ...traffic };
  }
  const timer = setInterval(sample, 500);
  sample();

  function stop() {
    clearInterval(timer);
    board.profile = false;
    if (board.caching === false) board.caching = true;
    hud.remove();
  }
  ctx.state.perfHud = { stop, sample };
}
