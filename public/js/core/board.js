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
 *     cache: 'scene',                         // optional (F-040): true or a group name, see "Layer caching"
 *     deps: ['tokens'],                       // optional: also redraw when these layer ids change
 *   });                                       // session = { move(e), end(e), cancel?(), secondTap?(e) }
 *   board.requestRender();                    // something changed: redraw everything
 *   board.requestRender('tokens');            // only the "tokens" layer changed (cheap)
 *
 * Unclaimed left-drag, middle/right drag or Space+drag pans; wheel/pinch zooms.
 * Touch: one finger drags (a layer session only gets move() after an 8 px
 * slop), two fingers pan + pinch-zoom together. A second finger cancels the
 * first finger's session: `cancel()` if the layer provides it (it should undo
 * the drag), else `end()`. Sessions with `secondTap(e)` get a quick tap of a
 * second finger instead (e.g. the ruler drops a waypoint); only when that
 * finger moves does the gesture turn into a pinch.
 *
 * Layer caching (F-040). Consecutive layers with the same `cache` value (true
 * or a group name; core modules use 'scene' for map/grid/drawings/fog and
 * 'tokens' for tokens and their overlays) form a band that is
 * drawn into one offscreen canvas covering the viewport plus a margin. Panning
 * only copies that canvas; zooming stretches it until the wheel/pinch settles,
 * then re-bakes it. A cached band is redrawn only when requestRender() names
 * one of its layers (or a layer in its `deps`), or names nothing at all.
 * A cached layer must therefore (a) draw in world space (or relative to
 * g.getTransform() / g.canvas), (b) cull with board.visibleRect() (which
 * returns the band's area while baking), and (c) call requestRender() or
 * requestRender(itsId) whenever its picture changes. Layers without `cache`
 * are drawn every frame, as before. Nothing redraws while nothing changes.
 */
import { planBands, bandTouched, bandReuse, chooseLevel, mipSizes, tileGrid, intersectRect } from './perf-logic.js';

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
  // A second finger counts as a tap (session.secondTap) when lifted this soon
  // without moving more than SECOND_TAP_SLOP_PX.
  const SECOND_TAP_MS = 450;
  const SECOND_TAP_SLOP_PX = 12;
  // Cached bands cover the viewport plus this many CSS px on every side, so a
  // pan of up to this distance is a plain copy.
  const bandMargin = () => (size.dpr > 1.5 ? 192 : 320);
  // While wheel/pinch zooming, cached bands are stretched; they are re-baked
  // this long after the last scale change.
  const ZOOM_SETTLE_MS = 140;
  // A band that had to be re-baked this many frames in a row (e.g. tokens
  // gliding) is drawn live instead until it is quiet again.
  const LIVE_STREAK = 3;

  // ---------------------------------------------------------- statistics
  const stats = {
    frames: 0, // board renders
    bakes: 0, // cached band redraws
    blits: 0, // cached bands copied unchanged
    scaled: 0, // cached bands stretched while zooming
    live: 0, // layer bands drawn directly
    lastMs: 0, // script time of the last render
    frameMs: [], // last 120 render times
    layerMs: {}, // per-layer draw time (ms, smoothed) while board.profile is on
    lastFrameAt: 0,
  };
  let profile = false;
  let cacheEnabled = true;

  // ------------------------------------------------------------ rendering
  let bands = [];
  let bandsStale = true;
  const bandStates = new Map(); // band key -> { canvas, g, bake, dirty, streak }
  let renderRect = null; // world rect being drawn (band area while baking), for visibleRect()
  let lastScaleChange = 0;
  let settleTimer = 0;

  function replan() {
    bandsStale = false;
    bands = planBands(layers);
    const keep = new Set();
    for (const band of bands) {
      if (!band.cached) continue;
      const key = band.layers.map((l) => l.id).join('|');
      keep.add(key);
      if (!bandStates.has(key)) bandStates.set(key, { canvas: null, g: null, bake: null, dirty: true, touched: false, streak: 0 });
      band.state = bandStates.get(key);
      band.state.dirty = true;
    }
    for (const key of [...bandStates.keys()]) {
      if (keep.has(key)) continue;
      const st = bandStates.get(key);
      if (st.canvas) st.canvas.width = st.canvas.height = 0; // free the backing store now
      bandStates.delete(key);
    }
  }

  function drawLayers(target, list) {
    for (const layer of list) {
      target.save();
      const t0 = profile ? performance.now() : 0;
      try {
        layer.draw?.(target, board);
      } catch (err) {
        console.error(`[board] layer "${layer.id}" failed to draw`, err);
      }
      if (profile) {
        // Read a pixel to flush the canvas, so the timing includes rasterising
        // (which otherwise happens after the frame callback returns).
        target.getImageData(0, 0, 1, 1);
        const d = performance.now() - t0;
        stats.layerMs[layer.id] = (stats.layerMs[layer.id] ?? d) * 0.9 + d * 0.1;
      }
      target.restore();
    }
  }

  const liveTransform = () => g.setTransform(size.dpr * view.scale, 0, 0, size.dpr * view.scale, size.dpr * view.x, size.dpr * view.y);

  function drawLive(list) {
    for (const layer of list) {
      liveTransform();
      drawLayers(g, [layer]);
    }
    stats.live++;
  }

  function bake(st, list, m = bandMargin()) {
    const w = Math.round((size.w + 2 * m) * size.dpr);
    const h = Math.round((size.h + 2 * m) * size.dpr);
    if (!st.canvas) {
      st.canvas = document.createElement('canvas');
      st.g = st.canvas.getContext('2d');
    }
    if (st.canvas.width !== w || st.canvas.height !== h) {
      st.canvas.width = w;
      st.canvas.height = h;
    } else {
      st.g.setTransform(1, 0, 0, 1, 0, 0);
      st.g.clearRect(0, 0, w, h);
    }
    const d = size.dpr;
    renderRect = { x: (-m - view.x) / view.scale, y: (-m - view.y) / view.scale, w: (size.w + 2 * m) / view.scale, h: (size.h + 2 * m) / view.scale };
    for (const layer of list) {
      st.g.setTransform(d * view.scale, 0, 0, d * view.scale, d * (view.x + m), d * (view.y + m));
      drawLayers(st.g, [layer]);
    }
    renderRect = null;
    st.bake = { x: view.x, y: view.y, scale: view.scale, w: size.w, h: size.h, margin: m, dpr: d };
    st.dirty = false;
    stats.bakes++;
  }

  function blit(st) {
    const b = st.bake;
    const k = view.scale / b.scale;
    const d = size.dpr;
    g.setTransform(1, 0, 0, 1, 0, 0);
    const dx = d * (view.x - k * (b.margin + b.x));
    const dy = d * (view.y - k * (b.margin + b.y));
    g.drawImage(st.canvas, dx, dy, st.canvas.width * k, st.canvas.height * k);
    if (k === 1) stats.blits++;
    else stats.scaled++;
  }

  function render() {
    frame = 0;
    const t0 = performance.now();
    if (bandsStale) replan();
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, canvas.width, canvas.height);
    let waitSettle = false;
    for (const band of bands) {
      const st = band.state;
      if (!band.cached || !cacheEnabled) {
        drawLive(band.layers);
        continue;
      }
      // Invalidated in each of the last few frames (an animation, a drag):
      // caching would only add a copy, so draw it live until it calms down.
      st.streak = st.touched ? st.streak + 1 : 0;
      st.touched = false;
      if (st.streak >= LIVE_STREAK) {
        drawLive(band.layers);
        st.dirty = true; // bake again on the first quiet frame
        continue;
      }
      const zooming = isZooming();
      // Mid-gesture a blurrier stretch beats a slow frame; it is re-baked crisp when zooming stops.
      let mode = st.dirty ? 'bake' : bandReuse(st.bake, view, size, { maxRatio: zooming ? 4 : 2 });
      if (!zooming && (mode === 'scaled' || st.bake?.margin === 0)) mode = 'bake';
      if (zooming && mode !== 'blit') waitSettle = true;
      // Mid-gesture, re-bake just the viewport (the cost of one live frame);
      // the next zoom steps stretch it, and the full bake with its pan
      // margin happens once zooming stops.
      if (mode === 'bake') bake(st, band.layers, zooming ? 0 : bandMargin());
      blit(st);
    }
    if (waitSettle && !settleTimer) {
      settleTimer = setTimeout(() => {
        settleTimer = 0;
        schedule();
      }, ZOOM_SETTLE_MS);
    }
    stats.frames++;
    stats.lastMs = performance.now() - t0;
    stats.lastFrameAt = t0;
    stats.frameMs.push(stats.lastMs);
    if (stats.frameMs.length > 120) stats.frameMs.shift();
  }

  /** True while a wheel/pinch zoom is in progress (scale changed within ZOOM_SETTLE_MS). */
  const isZooming = () => performance.now() - lastScaleChange < ZOOM_SETTLE_MS;

  function schedule() {
    if (!frame) frame = requestAnimationFrame(render);
  }

  /** Redraw soon. With layer ids, only cached bands holding (or depending on) those layers are re-baked. */
  function requestRender(...ids) {
    const list = ids.length === 1 && Array.isArray(ids[0]) ? ids[0] : ids.filter((x) => typeof x === 'string');
    // Unknown ids (e.g. requestRender used as an event callback) mean "everything".
    if (!list.length || list.some((id) => !layers.some((l) => l.id === id))) {
      for (const st of bandStates.values()) st.dirty = st.touched = true;
    } else {
      if (bandsStale) replan();
      for (const band of bands) if (band.cached && bandTouched(band, list)) band.state.dirty = band.state.touched = true;
    }
    schedule();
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
    for (const st of bandStates.values()) st.dirty = true;
    render();
  }
  new ResizeObserver(resize).observe(container);

  // ----------------------------------------------------------- transforms
  const toWorld = (sx, sy) => ({ x: (sx - view.x) / view.scale, y: (sy - view.y) / view.scale });
  const toScreen = (wx, wy) => ({ x: wx * view.scale + view.x, y: wy * view.scale + view.y });

  let lastScale = view.scale;
  function viewChanged() {
    if (view.scale !== lastScale) {
      lastScale = view.scale;
      lastScaleChange = performance.now();
    }
    schedule(); // cached bands are re-used (copied or stretched), not invalidated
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
    if (renderRect) return { ...renderRect };
    const a = toWorld(0, 0);
    const b = toWorld(size.w, size.h);
    return { x: a.x, y: a.y, w: b.x - a.x, h: b.y - a.y };
  }

  // --------------------------------------------------------------- images
  // Big images (maps) get a mip chain of halved copies, built off the main
  // thread with createImageBitmap once the image loads, and any level wider
  // or taller than TILE_LIMIT is split into tiles (so 10k+ maps never need
  // one texture bigger than the GPU allows). board.drawImage() then
  // draws only the visible part of the level that matches the on-screen size:
  // a zoomed-out 8k map samples a ~1k copy instead of 64 M pixels.
  const LOD_MIN = 2048; // images with a longer side get a mip chain
  const TILE_LIMIT = 8192; // levels with a longer side are tiled (a common GPU texture limit)
  const TILE = 2048;
  const lods = new Map(); // url -> { levels: [{ w, h, src, tiles }], img }

  async function buildLod(url, img) {
    const W = img.naturalWidth;
    const H = img.naturalHeight;
    const lod = { img, levels: mipSizes(W, H, 512).map((s) => ({ ...s, src: null, tiles: null })), closed: false };
    lod.levels[0].src = img;
    lods.set(url, lod);
    if (typeof createImageBitmap !== 'function') return;
    try {
      let prev = img;
      for (let i = 1; i < lod.levels.length; i++) {
        const L = lod.levels[i];
        // Halve from the previous level: each step is a clean 2:1 filter.
        const bm = await createImageBitmap(prev, { resizeWidth: L.w, resizeHeight: L.h, resizeQuality: 'medium' });
        if (lod.closed || lods.get(url) !== lod) return bm.close();
        L.src = bm;
        prev = bm;
      }
      for (const L of lod.levels) {
        if (Math.max(L.w, L.h) <= TILE_LIMIT) continue;
        const tiles = [];
        for (const t of tileGrid(L.w, L.h, TILE)) {
          tiles.push({ ...t, src: await createImageBitmap(L.src, t.x, t.y, t.w, t.h) });
          if (lod.closed || lods.get(url) !== lod) return tiles.forEach((x) => x.src.close());
        }
        L.tiles = tiles;
      }
    } catch (err) {
      console.warn('[board] could not build image levels', err);
    }
    requestRender(); // sharper/cheaper levels are ready
  }

  function closeLod(url) {
    const lod = lods.get(url);
    if (!lod) return;
    lod.closed = true;
    lods.delete(url);
    for (const L of lod.levels) {
      if (L.src && L.src !== lod.img) L.src.close?.();
      for (const t of L.tiles ?? []) t.src.close?.();
    }
  }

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
        if (Math.max(img.naturalWidth, img.naturalHeight) > LOD_MIN && images.get(url) === entry) buildLod(url, img);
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

  /**
   * Draw an image into world rect (dx, dy, dw, dh) like g.drawImage, but only
   * its visible part, from the mip level / tiles that match the on-screen size.
   * Works for any image; big ones loaded through board.image() get levels.
   * `img` may also be an array of levels, largest first (e.g. a module's own
   * halved copies of a big offscreen canvas).
   */
  function drawImage(target, img, dx, dy, dw, dh) {
    if (!img || !dw || !dh) return;
    let lod;
    if (Array.isArray(img)) {
      if (!img.length) return;
      lod = { img: img[0], levels: img.map((src) => ({ w: src.naturalWidth || src.width, h: src.naturalHeight || src.height, src, tiles: null })) };
      img = img[0];
    } else lod = [...lods.values()].find((l) => l.img === img);
    const t = target.getTransform();
    const devPerWorld = Math.hypot(t.a, t.b) || 1;
    const vis = intersectRect(visibleRect(), { x: dx, y: dy, w: dw, h: dh });
    if (!vis) return;
    if (!lod) {
      const sw = img.naturalWidth || img.width;
      const sh = img.naturalHeight || img.height;
      const kx = sw / dw;
      const ky = sh / dh;
      target.drawImage(img, (vis.x - dx) * kx, (vis.y - dy) * ky, vis.w * kx, vis.h * ky, vis.x, vis.y, vis.w, vis.h);
      return;
    }
    const L = lod.levels[chooseLevel(lod.levels.map((l) => (l.src ? l.w : null)), dw * devPerWorld)];
    const kx = L.w / dw;
    const ky = L.h / dh;
    target.imageSmoothingEnabled = true;
    target.imageSmoothingQuality = 'medium';
    if (!L.tiles) {
      target.drawImage(L.src, (vis.x - dx) * kx, (vis.y - dy) * ky, vis.w * kx, vis.h * ky, vis.x, vis.y, vis.w, vis.h);
      return;
    }
    const seam = 0.75 / devPerWorld; // overlap tiles by under a pixel so no hairline shows between them
    for (const tile of L.tiles) {
      const wr = { x: dx + tile.x / kx, y: dy + tile.y / ky, w: tile.w / kx, h: tile.h / ky };
      const part = intersectRect(vis, wr);
      if (!part) continue;
      target.drawImage(
        tile.src,
        (part.x - wr.x) * kx,
        (part.y - wr.y) * ky,
        part.w * kx,
        part.h * ky,
        part.x,
        part.y,
        part.w + (part.x + part.w < vis.x + vis.w ? seam : 0),
        part.h + (part.y + part.h < vis.y + vis.h ? seam : 0)
      );
    }
  }

  // -------------------------------------------------------------- sprites
  // Shared LRU cache of small pre-rendered canvases (token disks, labels, HP
  // bars...). Layers that draw the same thing for hundreds of items render it
  // once per look and on-screen size, then copy it (F-040).
  const SPRITE_BUDGET = 32 * 1024 * 1024; // bytes
  const sprites = new Map(); // key -> canvas, least recently used first
  let spriteBytes = 0;
  /**
   * The cached canvas for `key`, created as w x h device px and painted by
   * `paint(ctx2d)` on a miss. Put everything that changes the picture
   * (including the on-screen size) into the key.
   */
  function sprite(key, w, h, paint) {
    let c = sprites.get(key);
    if (c) {
      sprites.delete(key);
      sprites.set(key, c);
      return c;
    }
    c = document.createElement('canvas');
    c.width = Math.max(1, Math.ceil(w));
    c.height = Math.max(1, Math.ceil(h));
    paint(c.getContext('2d'));
    sprites.set(key, c);
    spriteBytes += c.width * c.height * 4;
    for (const [k, old] of sprites) {
      if (spriteBytes <= SPRITE_BUDGET || old === c) break;
      sprites.delete(k);
      spriteBytes -= old.width * old.height * 4;
    }
    return c;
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
  let sessionPointer = null; // pointerId driving the active session
  let extra = null; // { id, sx, sy, at }: a second finger that may still be a tap for session.secondTap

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
    extra = null;
  }

  /** Abort the active session: `cancel()` when the layer offers it (undo the drag), else a normal end. */
  function cancelSession(ev) {
    if (!session) return;
    const s = session;
    session = null;
    slop = null;
    extra = null;
    try {
      if (s.cancel) s.cancel();
      else s.end?.(ev ? eventPoint(ev) : lastPoint ?? { x: 0, y: 0, sx: 0, sy: 0, button: 0, event: {} });
    } catch (err) {
      console.error('[board] drag cancel failed', err);
    }
  }

  /** Two fingers down: start pan + pinch-zoom around their midpoint. */
  function startPinch() {
    pan = null;
    const m = midpoint();
    const w = toWorld(m.cx, m.cy);
    pinch = { dist: m.dist, scale: view.scale, wx: w.x, wy: w.y };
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
      // A session that takes second-finger taps (ruler waypoints) keeps
      // running until we know whether this finger taps or moves.
      if (session?.secondTap) {
        extra = { id: ev.pointerId, sx: ev.clientX, sy: ev.clientY, at: performance.now() };
        return;
      }
      // Second finger: two-finger pan + pinch-zoom. A drag the first finger
      // started (token, drawing...) is cancelled, so the gestures never fight.
      cancelSession(ev);
      startPinch();
      return;
    }
    if (pointers.size > 2) return;

    const e = eventPoint(ev);
    if (ev.button === 0 && !spaceDown) {
      for (let i = layers.length - 1; i >= 0; i--) {
        const claimed = layers[i].pointerDown?.(e);
        if (claimed) {
          session = claimed;
          sessionPointer = ev.pointerId;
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
    if (extra && ev.pointerId === extra.id) {
      // The second finger moved: it is a pinch after all.
      if (Math.hypot(ev.clientX - extra.sx, ev.clientY - extra.sy) > SECOND_TAP_SLOP_PX) {
        cancelSession(ev);
        startPinch();
      }
      return;
    }
    if (session && sessionPointer !== null && ev.pointerId !== sessionPointer) return;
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
    if (extra && ev.pointerId === extra.id) {
      const tap = performance.now() - extra.at <= SECOND_TAP_MS;
      extra = null;
      if (tap && session?.secondTap) {
        try {
          session.secondTap(eventPoint(ev));
        } catch (err) {
          console.error('[board] second tap failed', err);
        }
      }
      return;
    }
    if (session && sessionPointer !== null && ev.pointerId !== sessionPointer) return; // a stray extra finger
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
    drawImage,
    sprite,
    /** Drop a cached image (e.g. a superseded fogged player view) so it can be freed. */
    forgetImage(url) {
      images.delete(url);
      closeLod(url);
    },
    requestRender,
    /**
     * True while the user is zooming. Layers that cache per-size sprites can
     * draw directly instead, as every frame has a new size (F-040).
     */
    get zooming() {
      return isZooming();
    },
    /** Render statistics for the perf HUD (read-only; see the stats object above). */
    stats,
    /** Time each layer's draw (stats.layerMs). Off by default: it costs a little. */
    get profile() {
      return profile;
    },
    set profile(on) {
      profile = !!on;
      if (!profile) stats.layerMs = {};
    },
    /** Turn layer caching off/on (perf HUD A/B comparisons). */
    get caching() {
      return cacheEnabled;
    },
    set caching(on) {
      cacheEnabled = !!on;
      requestRender();
    },
    /** Memory held by cached band canvases and sprites, in bytes (perf HUD). */
    cacheBytes() {
      let n = 0;
      for (const st of bandStates.values()) if (st.canvas) n += st.canvas.width * st.canvas.height * 4;
      return { bands: n, sprites: spriteBytes, spriteCount: sprites.size };
    },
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
      bandsStale = true;
      requestRender();
      return () => {
        const i = layers.findIndex((l) => l.id === layer.id);
        if (i >= 0) layers.splice(i, 1);
        bandsStale = true;
        requestRender();
      };
    },
  };

  resize();
  view.x = size.w / 2;
  view.y = size.h / 2;
  return board;
}
