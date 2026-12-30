// Mobile & touch (F-015). Makes the table work on phones and tablets without
// each module growing its own touch code:
//
// - Bottom-sheet side panel (narrow screens): drag handle + tab strip swipe,
//   snap points peek / half / full, a fast flick moves one snap, tapping the
//   handle cycles. The map keeps the space above the sheet.
// - Phone-size floating windows (sheets, stat blocks, journal) are full-screen
//   sheets (CSS); the browser/OS back gesture closes the top one (history
//   entries), and so do their own close buttons.
// - Board: long-press a token = its context menu (the same `contextmenu` the
//   tokenstatus / sheetlink modules answer for right-click: HP, conditions,
//   sheet, quick rolls). Long-press on empty map still pings. Double-tap =
//   dblclick (open a linked sheet, finish a fog polygon). Two-finger pan and
//   pinch live in core board.js (a second finger cancels a token drag).
// - Thumb tool dock: the ruler/template and draw docks move to the bottom-left
//   of the map, and while a board tool is on, a touch bar offers Done (Enter),
//   Undo (Ctrl+Z) and Pan (turn every board tool off).
// - Large tap targets, safe-area insets and no hover-only controls: CSS
//   (css/modules/mobile.css, scoped to body.mob-touch / media queries).
// - On-screen keyboard: the page height follows visualViewport (iOS), and the
//   sheet opens fully while you type in it.
// - Performance: a device tier (cores, memory, Save-Data, touch) sets the board
//   pixel-ratio cap, the 3D dice pixel ratio and the lighting mask scale
//   (ctx.state.perf, bus 'perf:tier'), and slow frames lower it at runtime.
//
// Shared hook: ctx.state.perf = { tier, boardDpr, diceDpr, maskScale }.
// Bus out: 'board:longpress' ({ x, y, tokenId }), 'perf:tier' (settings).

import {
  sheetSnaps,
  pickSnap,
  nextSnap,
  SNAP_ORDER,
  perfTier,
  perfSettings,
  lowerTier,
  frameVerdict,
  createPressTracker,
  keyboardOpen,
  rollToastText,
} from './mobile-logic.js';

const SNAP_KEY = 'rollhaven:mobile:snap';
const LONG_PRESS_MS = 500; // ping's own long-press is 550 ms, so a token menu wins over a ping
const DOUBLE_TAP_MS = 350;

const load = (k, fallback) => {
  try {
    return JSON.parse(localStorage.getItem(k) ?? 'null') ?? fallback;
  } catch {
    return fallback;
  }
};
const save = (k, v) => {
  try {
    localStorage.setItem(k, JSON.stringify(v));
  } catch {
    /* storage disabled */
  }
};

export function init(ctx) {
  const { el, ui, bus, board } = ctx;
  ui.stylesheet('/css/modules/mobile.css');
  const body = document.body;
  const root = document.documentElement;
  const panel = document.getElementById('panel');
  const layout = document.querySelector('.table-layout');
  const tabsNav = document.getElementById('tabs');
  const canvas = board.canvas;
  const boardHost = canvas.parentElement;

  // ------------------------------------------------------------ device classes
  const mq = (q) => window.matchMedia?.(q) ?? { matches: false, addEventListener() {} };
  const coarseQ = mq('(pointer: coarse)');
  const anyCoarseQ = mq('(any-pointer: coarse)');
  const compactQ = mq('(max-width: 900px)');
  const phoneQ = mq('(max-width: 600px), (max-height: 500px) and (pointer: coarse)');
  const landscapeQ = mq('(max-height: 500px) and (orientation: landscape)');
  const isTouch = () => coarseQ.matches || anyCoarseQ.matches || navigator.maxTouchPoints > 0;
  const sheetMode = () => compactQ.matches && !landscapeQ.matches;
  const isPhone = () => phoneQ.matches;

  function applyClasses() {
    body.classList.toggle('mob-touch', isTouch());
    body.classList.toggle('mob-coarse', coarseQ.matches);
    body.classList.toggle('mob-sheet', sheetMode());
    body.classList.toggle('mob-phone', isPhone());
    body.classList.toggle('mob-landscape', compactQ.matches && landscapeQ.matches);
    if (sheetMode()) body.classList.remove('panel-collapsed');
    placeDocks();
    layoutSheet();
    syncWindows();
  }
  for (const q of [coarseQ, anyCoarseQ, compactQ, phoneQ, landscapeQ]) q.addEventListener?.('change', applyClasses);

  // ---------------------------------------------------------- bottom sheet
  let snap = SNAP_ORDER.includes(load(SNAP_KEY, 'half')) ? load(SNAP_KEY, 'half') : 'half';
  let kbOpen = false;
  let dragging = null; // { startY, startH, from, samples: [{y, t}] }

  const handle = el(
    'div',
    { class: 'mob-handle', role: 'button', tabindex: '0', 'aria-label': 'Resize the panel (tap to cycle, drag to resize)', title: 'Drag or tap to resize' },
    el('span', { class: 'mob-grip', 'aria-hidden': 'true' })
  );
  panel?.prepend(handle);

  function snaps() {
    const available = layout?.clientHeight ?? window.innerHeight;
    const peekH = Math.round(handle.offsetHeight + (tabsNav?.offsetHeight ?? 44) + 2);
    return sheetSnaps(available, { peekH: Math.max(64, peekH) });
  }

  /** The snap actually shown: the whole sheet while the keyboard is up for a field inside it. */
  function effectiveSnap() {
    if (kbOpen && panel?.contains(document.activeElement)) return 'full';
    return snap;
  }

  function layoutSheet() {
    if (!panel) return;
    if (!sheetMode()) {
      panel.style.removeProperty('height');
      root.style.removeProperty('--mob-board-inset');
      delete panel.dataset.snap;
      return;
    }
    if (dragging) return;
    const s = snaps();
    const name = effectiveSnap();
    panel.dataset.snap = name;
    panel.style.height = `${s[name]}px`;
    // The board keeps the space above the sheet, but never shrinks below the
    // "half" layout: a full sheet just covers it (no canvas resize churn).
    root.style.setProperty('--mob-board-inset', `${Math.min(s[name], s.half)}px`);
    // F-023: a button has no value; say the current size in its name instead.
    handle.setAttribute('aria-label', `Resize the panel, now ${name} (tap to cycle, drag to resize)`);
  }

  function setSnap(name, { remember = true } = {}) {
    if (!SNAP_ORDER.includes(name)) return;
    snap = name;
    if (remember) save(SNAP_KEY, name);
    layoutSheet();
  }

  function startDrag(ev) {
    if (!sheetMode() || !panel) return;
    dragging = { id: ev.pointerId, startY: ev.clientY, startH: panel.getBoundingClientRect().height, from: panel.dataset.snap ?? snap, samples: [{ y: ev.clientY, t: ev.timeStamp }], moved: false };
    panel.classList.add('mob-dragging');
  }
  function moveDrag(ev) {
    if (!dragging || ev.pointerId !== dragging.id) return;
    const dy = ev.clientY - dragging.startY;
    if (Math.abs(dy) > 4) dragging.moved = true;
    const s = snaps();
    const h = Math.max(s.peek * 0.7, Math.min(s.full, dragging.startH - dy));
    panel.style.height = `${h}px`;
    dragging.samples.push({ y: ev.clientY, t: ev.timeStamp });
    if (dragging.samples.length > 6) dragging.samples.shift();
  }
  function endDrag(ev) {
    if (!dragging || ev.pointerId !== dragging.id) return false;
    const d = dragging;
    dragging = null;
    panel.classList.remove('mob-dragging');
    if (!d.moved) {
      layoutSheet();
      return false;
    }
    const a = d.samples[0];
    const b = d.samples[d.samples.length - 1];
    const velocity = b.t > a.t ? -(b.y - a.y) / (b.t - a.t) : 0; // px/ms, positive = growing
    setSnap(pickSnap(panel.getBoundingClientRect().height, velocity, snaps(), { from: d.from }) ?? snap);
    return true;
  }

  handle.addEventListener('pointerdown', (ev) => {
    handle.setPointerCapture(ev.pointerId);
    startDrag(ev);
  });
  handle.addEventListener('pointermove', moveDrag);
  handle.addEventListener('pointerup', (ev) => {
    if (!endDrag(ev) && sheetMode()) setSnap(nextSnap(panel.dataset.snap ?? snap));
  });
  handle.addEventListener('pointercancel', (ev) => endDrag(ev));
  handle.addEventListener('keydown', (ev) => {
    if (!sheetMode()) return;
    const i = SNAP_ORDER.indexOf(snap);
    if (ev.key === 'ArrowUp') setSnap(SNAP_ORDER[Math.min(SNAP_ORDER.length - 1, i + 1)]);
    else if (ev.key === 'ArrowDown') setSnap(SNAP_ORDER[Math.max(0, i - 1)]);
    else if (ev.key === 'Enter' || ev.key === ' ') setSnap(nextSnap(snap));
    else return;
    ev.preventDefault();
  });

  // Vertical swipes on the tab strip move the sheet too (horizontal ones scroll the tabs).
  let tabSwipe = null;
  tabsNav?.addEventListener('pointerdown', (ev) => {
    if (!sheetMode() || ev.button > 0) return;
    tabSwipe = { id: ev.pointerId, x: ev.clientX, y: ev.clientY, ev };
  });
  tabsNav?.addEventListener('pointermove', (ev) => {
    if (dragging) return moveDrag(ev);
    if (!tabSwipe || ev.pointerId !== tabSwipe.id) return;
    const dx = ev.clientX - tabSwipe.x;
    const dy = ev.clientY - tabSwipe.y;
    if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx) * 1.3) {
      tabsNav.setPointerCapture(ev.pointerId);
      startDrag(tabSwipe.ev);
      tabSwipe = null;
      moveDrag(ev);
    } else if (Math.abs(dx) > 10) tabSwipe = null;
  });
  const tabUp = (ev) => {
    tabSwipe = null;
    if (endDrag(ev)) {
      // The release of a swipe must not also activate the tab under the finger.
      const swallow = (e) => {
        e.stopPropagation();
        e.preventDefault();
      };
      tabsNav.addEventListener('click', swallow, { capture: true, once: true });
      setTimeout(() => tabsNav.removeEventListener('click', swallow, { capture: true }), 50);
    }
  };
  tabsNav?.addEventListener('pointerup', tabUp);
  tabsNav?.addEventListener('pointercancel', tabUp);
  // Picking a tab while the sheet is only peeking opens it.
  tabsNav?.addEventListener('click', (ev) => {
    if (sheetMode() && snap === 'peek' && ev.target.closest('.tab')) setSnap('half');
  });

  // The top-bar ☰ toggle: on the bottom sheet it peeks / opens instead of hiding the panel.
  document.getElementById('panel-toggle')?.addEventListener(
    'click',
    (ev) => {
      if (!sheetMode()) return;
      ev.stopImmediatePropagation();
      setSnap(snap === 'peek' ? 'half' : 'peek');
    },
    true
  );

  // Typing in the sheet: make sure it is open.
  panel?.addEventListener('focusin', (ev) => {
    if (!sheetMode() || !ev.target.matches?.('input, textarea, select, [contenteditable]')) return;
    if (snap === 'peek') setSnap('half');
    layoutSheet();
  });
  panel?.addEventListener('focusout', () => setTimeout(layoutSheet, 50));
  new ResizeObserver(() => layoutSheet()).observe(layout ?? document.body);

  // -------------------------------------------------- on-screen keyboard
  const vv = window.visualViewport;
  function onViewport() {
    if (!vv) return;
    const open = keyboardOpen({ layoutH: window.innerHeight, visualH: vv.height, scale: vv.scale });
    // iOS keeps the layout viewport when the keyboard opens: follow the visual
    // viewport so the chat input stays above the keyboard. (Android Chrome
    // resizes the layout itself thanks to interactive-widget=resizes-content.)
    if (open) root.style.setProperty('--app-h', `${Math.round(vv.height)}px`);
    else root.style.removeProperty('--app-h');
    if (open !== kbOpen) {
      kbOpen = open;
      body.classList.toggle('mob-kb', open);
    }
    if (open && vv.offsetTop > 0 && body.classList.contains('table-page')) window.scrollTo(0, 0);
    layoutSheet();
  }
  vv?.addEventListener('resize', onViewport);
  vv?.addEventListener('scroll', onViewport);

  // ------------------------------------- full-screen windows + back gesture
  // Floating windows mark themselves via ui.raise ([data-floating-window]).
  const WINDOW_SEL = '[data-floating-window], dialog[open]:not(#name-dialog)';
  const CLOSE_SEL = '[aria-label="Close"], [aria-label^="Close "], [data-mobile-close]';
  const stack = []; // windows (top last) that own a history entry
  let pendingBacks = 0; // history.back() calls we made ourselves
  const isOpen = (w) => w.isConnected && !w.hidden && w.getClientRects().length > 0 && (w.tagName !== 'DIALOG' || w.open);
  const zOf = (w) => Number(getComputedStyle(w).zIndex) || 0;

  function syncWindows() {
    const open = [...document.querySelectorAll(WINDOW_SEL)].filter(isOpen);
    body.classList.toggle('mob-window-open', isPhone() && open.some((w) => w.hasAttribute('data-floating-window')));
    // Windows that closed by themselves: drop their history entry.
    for (let i = stack.length - 1; i >= 0; i--) {
      if (open.includes(stack[i])) continue;
      stack.splice(i, 1);
      pendingBacks++;
      history.back();
    }
    if (!isPhone()) return;
    for (const w of open.sort((a, b) => zOf(a) - zOf(b))) {
      if (stack.includes(w)) continue;
      stack.push(w);
      history.pushState({ ...(history.state ?? {}), rhMobileWin: stack.length }, '');
    }
  }
  let syncQueued = false;
  new MutationObserver(() => {
    if (syncQueued) return;
    syncQueued = true;
    requestAnimationFrame(() => {
      syncQueued = false;
      syncWindows();
    });
  }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'open', 'data-floating-window'] });

  function closeWindow(w) {
    if (w.tagName === 'DIALOG') {
      if (w.requestClose) w.requestClose();
      else w.close();
      return;
    }
    const btn = [...w.querySelectorAll(CLOSE_SEL)].find((b) => b.getClientRects().length > 0);
    if (btn) btn.click();
    else w.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  }

  window.addEventListener('popstate', () => {
    if (pendingBacks > 0) {
      pendingBacks--;
      return;
    }
    const top = [...stack].sort((a, b) => zOf(a) - zOf(b)).pop();
    if (!top) return;
    stack.splice(stack.indexOf(top), 1);
    closeWindow(top);
    // A window that refused to close (unsaved draft prompt...) gets a new entry on the next sync.
    setTimeout(syncWindows, 300);
  });

  // While a full-screen window hides the chat, show your own roll results as toasts.
  bus.on('chat:message', (msg) => {
    if (!body.classList.contains('mob-window-open') || msg?.author?.id !== ctx.me?.id) return;
    const text = rollToastText(msg);
    if (text) ui.toast(text, { type: 'success', ms: 4000 });
  });

  // ------------------------------------------------ board: long-press, double-tap
  const press = createPressTracker({ longMs: LONG_PRESS_MS, doubleMs: DOUBLE_TAP_MS });
  let pressTimer = 0;
  let pressPoint = null;
  let lastTouchAt = -Infinity;
  let synthetic = false;

  const worldAt = (clientX, clientY) => {
    const r = canvas.getBoundingClientRect();
    return board.toWorld(clientX - r.left, clientY - r.top);
  };

  canvas.addEventListener('pointerdown', (ev) => {
    if (ev.pointerType !== 'touch') return;
    lastTouchAt = performance.now();
    clearTimeout(pressTimer);
    press.down(ev.pointerId, ev.clientX, ev.clientY, performance.now());
    if (!press.active) return;
    pressPoint = { x: ev.clientX, y: ev.clientY };
    pressTimer = setTimeout(onLongPress, LONG_PRESS_MS);
  });
  canvas.addEventListener('pointermove', (ev) => {
    if (ev.pointerType !== 'touch') return;
    if (press.move(ev.pointerId, ev.clientX, ev.clientY) === 'cancel') clearTimeout(pressTimer);
  });
  const touchEnd = (ev) => {
    if (ev.pointerType !== 'touch') return;
    lastTouchAt = performance.now();
    clearTimeout(pressTimer);
    const r = ev.type === 'pointercancel' ? press.up(ev.pointerId, Infinity, Infinity, Infinity) : press.up(ev.pointerId, ev.clientX, ev.clientY, performance.now());
    if (r === 'doubletap') {
      synthetic = true;
      canvas.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, clientX: ev.clientX, clientY: ev.clientY, detail: 2, view: window }));
      synthetic = false;
    }
  };
  canvas.addEventListener('pointerup', touchEnd);
  canvas.addEventListener('pointercancel', touchEnd);

  function onLongPress() {
    if (press.due(performance.now()) !== 'longpress' || !pressPoint) return;
    const w = worldAt(pressPoint.x, pressPoint.y);
    const token = ctx.state.tokenAt?.(w.x, w.y);
    if (!token) return; // empty map: the ping module's long-press ping goes ahead
    // Same path as a right-click: tokenstatus (HP, conditions + sheet/rolls bar)
    // or, when it has nothing to show, the sheetlink quick-roll menu.
    const evt = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: pressPoint.x, clientY: pressPoint.y, button: 2, view: window });
    synthetic = true;
    canvas.dispatchEvent(evt);
    synthetic = false;
    if (!evt.defaultPrevented) return; // nothing to show for this token: let the ping happen
    bus.emit('board:longpress', { x: w.x, y: w.y, tokenId: token.id });
    board.cancelGesture(); // the finger is still down: it must not drag the token now
    navigator.vibrate?.(12);
    // A popover that focused its HP box would pop the keyboard up: not on touch.
    const a = document.activeElement;
    if (a?.matches?.('input, textarea') && a.closest('.ts-popover, .sl-menu')) a.blur();
  }

  // Native long-press / double-tap events from touch: replaced by the synthetic ones above.
  for (const type of ['contextmenu', 'dblclick']) {
    window.addEventListener(
      type,
      (ev) => {
        if (synthetic || !ev.isTrusted || ev.target !== canvas) return;
        if (performance.now() - lastTouchAt > 1200) return; // a real mouse
        ev.preventDefault();
        ev.stopImmediatePropagation();
      },
      true
    );
  }

  // ------------------------------------------------------- thumb tool dock
  const dock = el('div', { class: 'mob-tooldock' });
  const key = (k, mods = {}) => {
    canvas.focus({ preventScroll: true });
    canvas.dispatchEvent(new KeyboardEvent('keydown', { key: k, code: k === 'z' ? 'KeyZ' : k, bubbles: true, cancelable: true, ...mods }));
    canvas.dispatchEvent(new KeyboardEvent('keyup', { key: k, code: k === 'z' ? 'KeyZ' : k, bubbles: true, cancelable: true, ...mods }));
    setTimeout(refreshToolbar, 0);
  };
  const btn = (text, label, onclick, cls = '') =>
    el('button', { type: 'button', class: `mob-tool-btn ${cls}`.trim(), 'aria-label': label, title: label, onclick }, text);
  const doneBtn = btn('✓ Done', 'Finish the shape or wall chain (Enter)', () => key('Enter'), 'is-primary');
  const undoBtn = btn('↶ Undo', 'Undo (Ctrl+Z)', () => key('z', { ctrlKey: true }));
  const panBtn = btn('✋ Pan', 'Stop the board tool: drag to pan again', () => stopTools());
  const toolbar = el('div', { class: 'mob-toolbar', role: 'toolbar', 'aria-label': 'Board tool actions', hidden: true, 'data-no-board-keys': '' }, doneBtn, undoBtn, panBtn);
  boardHost.append(dock, toolbar);

  function placeDocks() {
    // Move the measure and draw docks into the thumb dock on touch screens (and back).
    const docks = [...document.querySelectorAll('.measure-dock, .draw-dock')];
    if (isTouch()) for (const d of docks) if (d.parentElement !== dock) dock.append(d);
    if (!isTouch()) for (const d of docks) if (d.parentElement === dock) boardHost.append(d);
  }

  const activeTools = new Set();
  bus.on('board:tool', (t) => {
    if (!t?.id || t.id === 'mobile-pan') return;
    if (t.active) activeTools.add(t.id);
    else activeTools.delete(t.id);
    refreshToolbar();
  });
  const fogTool = () => document.querySelector('.fog-tool[aria-pressed="true"]:not([data-tool="none"])');
  const measureOn = () => canvas.classList.contains('measure-tool') || !!document.querySelector('.measure-tool-btn[aria-pressed="true"]');

  function refreshToolbar() {
    const fog = fogTool();
    const any = activeTools.size > 0 || measureOn() || !!fog;
    toolbar.hidden = !(isTouch() && any);
    doneBtn.hidden = !(activeTools.has('lighting-walls') || fog?.dataset.tool === 'poly');
    undoBtn.hidden = !(activeTools.has('draw') || fog);
  }
  function stopTools() {
    bus.emit('board:tool', { id: 'mobile-pan', active: true }); // draw, walls, pins, deploy stand down
    for (const b of document.querySelectorAll('.measure-tool-btn[aria-pressed="true"]')) b.click();
    if (fogTool()) document.querySelector('.fog-tool[data-tool="none"]')?.click();
    activeTools.clear();
    refreshToolbar();
  }
  new MutationObserver(refreshToolbar).observe(canvas, { attributes: true, attributeFilter: ['class', 'data-draw-tool'] });
  document.addEventListener('click', () => setTimeout(refreshToolbar, 0), true);
  window.addEventListener('keyup', () => setTimeout(refreshToolbar, 0));
  // Docks are created by modules that may load after us.
  bus.on('room:joined', () => setTimeout(placeDocks, 0));

  // ------------------------------------------------------------- performance
  const baseTier = perfTier({
    cores: navigator.hardwareConcurrency,
    memory: navigator.deviceMemory,
    saveData: !!navigator.connection?.saveData,
    coarse: coarseQ.matches,
  });
  let tier = baseTier;
  function applyPerf(next) {
    tier = next;
    const s = perfSettings(tier);
    ctx.state.perf = s;
    body.dataset.perf = tier;
    board.setPixelRatioCap?.(s.boardDpr);
    bus.emit('perf:tier', s);
    board.requestRender();
  }
  applyPerf(tier);

  // Frame watchdog: while the board animates (consecutive renders), measure the
  // frame gaps; a slow median lowers the tier (never raises it automatically).
  let lastFrame = 0;
  let gaps = [];
  let lastDowngrade = 0;
  board.addLayer({
    id: 'mobile-perf',
    z: 10000,
    draw() {
      const t = performance.now();
      const gap = t - lastFrame;
      lastFrame = t;
      if (gap > 250 || document.hidden) return; // not an animation: a one-off redraw
      gaps.push(gap);
      if (gaps.length < 60) return;
      const verdict = frameVerdict(gaps, { min: 60 });
      gaps = [];
      if (verdict === 'slow' && tier !== 'low' && t - lastDowngrade > 10000) {
        lastDowngrade = t;
        applyPerf(lowerTier(tier));
        console.info(`[mobile] slow frames: render quality lowered to "${tier}"`);
      }
    },
  });

  // ------------------------------------------------------------------- start
  applyClasses();
  requestAnimationFrame(() => {
    placeDocks();
    layoutSheet();
    refreshToolbar();
  });

  ctx.state.mobile = {
    get snap() {
      return snap;
    },
    setSnap,
    get tier() {
      return tier;
    },
    isTouch,
    isPhone,
  };
}
