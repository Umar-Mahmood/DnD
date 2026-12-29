/**
 * The tabletop canvas: layered rendering with pan & zoom.
 *
 * World coordinates are map-image pixels. Layers draw in world space (the
 * view transform is already applied) and are composited by ascending `z`.
 *
 *   board.addLayer({
 *     id: 'fog', z: 30,
 *     draw(g, board) { ... },                 // g = CanvasRenderingContext2D
 *     pointerDown(e) { return session|null }, // optional: claim a drag; e = { x, y, sx, sy, button, event }
 *   });                                       // session = { move(e), end(e), cancel?() }
 *   board.requestRender();
 *
 * Unclaimed left-drag, middle/right drag or Space+drag pans; wheel/pinch zooms.
 * Touch: one finger drags (a layer session only gets move() after an 8 px
 * slop), two fingers pan + pinch-zoom together. A second finger cancels the
 * first finger's session: `cancel()` if the layer provides it (it should undo
 * the drag), else `end()`.
 */
export function createBoard(container, bus) {
  const canvas = document.createElement('canvas');
  canvas.className = 'board-canvas';
  canvas.setAttribute('aria-label', 'Game map');
  canvas.tabIndex = 0;
  container.prepend(canvas);
  const g = canvas.getContext('2d');

  const view = { x: 0, y: 0, scale: 1 };
  const size = { w: 0, h: 0, dpr: 1 };
  const layers = [];
  const images = new Map();
  let frame = 0;
  let maxDpr = 2.5; // lowered on weak devices via setPixelRatioCap (mobile module)
  const MIN_SCALE = 0.05;
  const MAX_SCALE = 8;
  // A touch drag only reaches a layer session after the finger has moved this
  // far, so a second finger landing (pinch) can still cancel it cleanly.
  const TOUCH_SLOP_PX = 8;

  // ------------------------------------------------------------ rendering
  function render() {
    frame = 0;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, canvas.width, canvas.height);
    for (const layer of layers) {
      g.save();
      g.setTransform(size.dpr * view.scale, 0, 0, size.dpr * view.scale, size.dpr * view.x, size.dpr * view.y);
      try {
        layer.draw?.(g, board);
      } catch (err) {
        console.error(`[board] layer "${layer.id}" failed to draw`, err);
      }
      g.restore();
    }
  }

  function requestRender() {
    if (!frame) frame = requestAnimationFrame(render);
  }

  function resize() {
    const rect = container.getBoundingClientRect();
    size.dpr = Math.min(window.devicePixelRatio || 1, maxDpr);
    size.w = Math.max(1, rect.width);
    size.h = Math.max(1, rect.height);
    canvas.width = Math.round(size.w * size.dpr);
    canvas.height = Math.round(size.h * size.dpr);
    canvas.style.width = `${size.w}px`;
    canvas.style.height = `${size.h}px`;
    render();
  }
  new ResizeObserver(resize).observe(container);

  // ----------------------------------------------------------- transforms
  const toWorld = (sx, sy) => ({ x: (sx - view.x) / view.scale, y: (sy - view.y) / view.scale });
  const toScreen = (wx, wy) => ({ x: wx * view.scale + view.x, y: wy * view.scale + view.y });

  function viewChanged() {
    requestRender();
    bus?.emit('board:view', { ...view });
  }

  function zoomAt(factor, sx = size.w / 2, sy = size.h / 2) {
    const next = Math.min(MAX_SCALE, Math.max(MIN_SCALE, view.scale * factor));
    const w = toWorld(sx, sy);
    view.scale = next;
    view.x = sx - w.x * next;
    view.y = sy - w.y * next;
    viewChanged();
  }

  /** Fit a world rectangle into the viewport with some padding. */
  function fit({ x = 0, y = 0, w, h }, padding = 40) {
    if (!w || !h) return;
    const scale = Math.min((size.w - padding * 2) / w, (size.h - padding * 2) / h);
    view.scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));
    view.x = (size.w - w * view.scale) / 2 - x * view.scale;
    view.y = (size.h - h * view.scale) / 2 - y * view.scale;
    viewChanged();
  }

  function centerOn(wx, wy) {
    view.x = size.w / 2 - wx * view.scale;
    view.y = size.h / 2 - wy * view.scale;
    viewChanged();
  }

  function visibleRect() {
    const a = toWorld(0, 0);
    const b = toWorld(size.w, size.h);
    return { x: a.x, y: a.y, w: b.x - a.x, h: b.y - a.y };
  }

  // --------------------------------------------------------------- images
  /** Cached image loader; returns the image once loaded (null before) and re-renders on load. */
  function image(url) {
    if (!url) return null;
    let entry = images.get(url);
    if (!entry) {
      const img = new Image();
      entry = { img, ready: false, failed: false };
      images.set(url, entry);
      img.onload = () => {
        entry.ready = true;
        bus?.emit('board:image', url);
        requestRender();
      };
      img.onerror = () => {
        entry.failed = true;
      };
      img.src = url;
    }
    return entry.ready ? entry.img : null;
  }

  // ---------------------------------------------------------------- input
  const pointers = new Map(); // pointerId -> {sx, sy}
  let session = null; // active layer drag session
  let pan = null; // { sx, sy, vx, vy }
  let pinch = null; // { dist, scale, wx, wy }: world point held under the fingers' midpoint
  let spaceDown = false;
  let slop = null; // { sx, sy } while a touch session has not moved past TOUCH_SLOP_PX
  let lastPoint = null; // last eventPoint seen by the active session
  let suppressed = false; // cancelGesture(): ignore the current pointers until all are lifted

  function eventPoint(ev) {
    const rect = canvas.getBoundingClientRect();
    const sx = ev.clientX - rect.left;
    const sy = ev.clientY - rect.top;
    const w = toWorld(sx, sy);
    return { x: w.x, y: w.y, sx, sy, button: ev.button, event: ev };
  }

  function endSession(ev) {
    if (session) {
      try {
        session.end?.(eventPoint(ev));
      } catch (err) {
        console.error('[board] drag end failed', err);
      }
    }
    session = null;
    slop = null;
  }

  /** Abort the active session: `cancel()` when the layer offers it (undo the drag), else a normal end. */
  function cancelSession(ev) {
    if (!session) return;
    const s = session;
    session = null;
    slop = null;
    try {
      if (s.cancel) s.cancel();
      else s.end?.(ev ? eventPoint(ev) : lastPoint ?? { x: 0, y: 0, sx: 0, sy: 0, button: 0, event: {} });
    } catch (err) {
      console.error('[board] drag cancel failed', err);
    }
  }

  function midpoint() {
    const [a, b] = [...pointers.values()];
    const rect = canvas.getBoundingClientRect();
    return { cx: (a.sx + b.sx) / 2 - rect.left, cy: (a.sy + b.sy) / 2 - rect.top, dist: Math.hypot(a.sx - b.sx, a.sy - b.sy) || 1 };
  }

  canvas.addEventListener('pointerdown', (ev) => {
    canvas.focus({ preventScroll: true });
    canvas.setPointerCapture(ev.pointerId);
    pointers.set(ev.pointerId, { sx: ev.clientX, sy: ev.clientY });
    if (suppressed) return;

    if (pointers.size === 2) {
      // Second finger: two-finger pan + pinch-zoom. A drag the first finger
      // started (token, drawing...) is cancelled, so the gestures never fight.
      cancelSession(ev);
      pan = null;
      const m = midpoint();
      const w = toWorld(m.cx, m.cy);
      pinch = { dist: m.dist, scale: view.scale, wx: w.x, wy: w.y };
      return;
    }
    if (pointers.size > 2) return;

    const e = eventPoint(ev);
    if (ev.button === 0 && !spaceDown) {
      for (let i = layers.length - 1; i >= 0; i--) {
        const claimed = layers[i].pointerDown?.(e);
        if (claimed) {
          session = claimed;
          lastPoint = e;
          slop = ev.pointerType === 'touch' ? { sx: e.sx, sy: e.sy } : null;
          return;
        }
      }
      bus?.emit('board:click', e); // empty-space click (deselect etc.)
    }
    pan = { sx: e.sx, sy: e.sy, vx: view.x, vy: view.y };
    canvas.classList.add('panning');
  });

  canvas.addEventListener('pointermove', (ev) => {
    if (!pointers.has(ev.pointerId)) return;
    pointers.set(ev.pointerId, { sx: ev.clientX, sy: ev.clientY });
    if (suppressed) return;
    if (pinch && pointers.size >= 2) {
      const m = midpoint();
      view.scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, pinch.scale * (m.dist / pinch.dist)));
      view.x = m.cx - pinch.wx * view.scale;
      view.y = m.cy - pinch.wy * view.scale;
      viewChanged();
      return;
    }
    const e = eventPoint(ev);
    if (session) {
      if (slop) {
        if (Math.hypot(e.sx - slop.sx, e.sy - slop.sy) < TOUCH_SLOP_PX) return;
        slop = null;
      }
      lastPoint = e;
      session.move?.(e);
      return;
    }
    if (pan) {
      view.x = pan.vx + (e.sx - pan.sx);
      view.y = pan.vy + (e.sy - pan.sy);
      viewChanged();
    }
  });

  function pointerUp(ev) {
    if (!pointers.has(ev.pointerId)) return;
    pointers.delete(ev.pointerId);
    if (suppressed) {
      if (!pointers.size) suppressed = false;
      return;
    }
    if (pinch) {
      if (pointers.size < 2) pinch = null;
      // Lifting one of two fingers: keep panning with the one that is left.
      const rest = pointers.size === 1 ? [...pointers.values()][0] : null;
      if (rest) {
        const rect = canvas.getBoundingClientRect();
        pan = { sx: rest.sx - rect.left, sy: rest.sy - rect.top, vx: view.x, vy: view.y };
      } else pan = null;
      return;
    }
    endSession(ev);
    pan = null;
    canvas.classList.remove('panning');
  }
  canvas.addEventListener('pointerup', pointerUp);
  canvas.addEventListener('pointercancel', pointerUp);
  canvas.addEventListener('contextmenu', (ev) => ev.preventDefault());

  canvas.addEventListener(
    'wheel',
    (ev) => {
      ev.preventDefault();
      const rect = canvas.getBoundingClientRect();
      // Trackpad pinch arrives as ctrl+wheel with small deltas.
      const k = ev.ctrlKey ? 0.01 : 0.0015;
      const delta = ev.deltaMode === 1 ? ev.deltaY * 16 : ev.deltaY;
      zoomAt(Math.exp(-delta * k), ev.clientX - rect.left, ev.clientY - rect.top);
    },
    { passive: false }
  );

  window.addEventListener('keydown', (ev) => {
    if (ev.code === 'Space' && document.activeElement === canvas) {
      spaceDown = true;
      canvas.classList.add('grab');
      ev.preventDefault();
    }
  });
  window.addEventListener('keyup', (ev) => {
    if (ev.code === 'Space') {
      spaceDown = false;
      canvas.classList.remove('grab');
    }
  });

  // ------------------------------------------------------------------ api
  const board = {
    canvas,
    view,
    size,
    toWorld,
    toScreen,
    zoomAt,
    fit,
    centerOn,
    visibleRect,
    image,
    /** Drop a cached image (e.g. a superseded fogged player view) so it can be freed. */
    forgetImage(url) {
      images.delete(url);
    },
    requestRender,
    /** World rectangle of the current content (set by the maps module); used by fitContent(). */
    bounds: null,
    fitContent() {
      if (board.bounds) fit(board.bounds);
      else centerOn(0, 0);
    },
    /**
     * Stop the gesture in progress (e.g. a touch long-press opened a menu):
     * the active drag is cancelled (or ended) and the fingers still down are
     * ignored until they are lifted.
     */
    cancelGesture() {
      cancelSession();
      pan = null;
      pinch = null;
      canvas.classList.remove('panning');
      if (pointers.size) suppressed = true;
    },
    /** Cap the canvas pixel ratio (weak devices render fewer pixels). */
    setPixelRatioCap(cap) {
      const next = Math.min(4, Math.max(1, Number(cap) || 2.5));
      if (next === maxDpr) return;
      maxDpr = next;
      resize();
    },
    get pixelRatio() {
      return size.dpr;
    },
    setCursor(cursor) {
      canvas.style.cursor = cursor || '';
    },
    addLayer(layer) {
      if (!layer?.id) throw new Error('layer.id is required');
      if (layers.some((l) => l.id === layer.id)) throw new Error(`Layer "${layer.id}" already exists`);
      layers.push({ z: 0, ...layer });
      layers.sort((a, b) => a.z - b.z);
      requestRender();
      return () => {
        const i = layers.findIndex((l) => l.id === layer.id);
        if (i >= 0) layers.splice(i, 1);
        requestRender();
      };
    },
  };

  resize();
  view.x = size.w / 2;
  view.y = size.h / 2;
  return board;
}
