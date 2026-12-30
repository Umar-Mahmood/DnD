// Ping & laser pointer (F-003).
//
//   Alt+click            ripple at that point, in your colour, for everyone
//   Alt+drag             fading laser trail that follows the cursor
//   Shift+Alt+click (GM) ping and glide everyone's camera to it
//   Long-press (touch)   ping
//
// Server events: ping:show, ping:laser, ping:colors. Your own pings/laser are
// drawn locally right away; the server relays them to everyone else.

const PALETTE = ['#f3d77a', '#e5534b', '#4fb3e8', '#5fd08a', '#c77dff', '#ff9f43', '#ff6fb5', '#3fd6c6', '#a3e635', '#f8f4e8'];
const PING_MS = 1900;
const FOCUS_PING_MS = 2800;
const LASER_LIFE_MS = 750;
const LASER_SEND_MS = 50;
const LASER_IDLE_MS = 2500; // a trail that stops updating (e.g. disconnect) is treated as ended
const DRAG_THRESHOLD_PX = 6;
const LONG_PRESS_MS = 550;
const LONG_PRESS_SLOP_PX = 10;
const FOCUS_PAN_MS = 750;
const PING_RATE = 5; // mirrors the server limit so we don't draw pings nobody else will see

/** Same hash as the server's defaultColor(). */
function defaultColor(id) {
  let h = 0;
  for (const ch of String(id)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length];
}

const easeOutCubic = (t) => 1 - (1 - t) ** 3;
const easeInOutCubic = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
const easeOutBack = (t) => 1 + 2.7 * (t - 1) ** 3 + 1.7 * (t - 1) ** 2;
const clamp01 = (t) => Math.max(0, Math.min(1, t));

function rgba(hex, a) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${clamp01(a)})`;
}

export function init(ctx) {
  const { el, ui, socket, board, bus } = ctx;
  ui.stylesheet('/css/modules/ping.css');

  let colors = {}; // playerId -> colour (from the server)
  const pings = []; // { x, y, color, name, focus, t, dur }
  const trails = new Map(); // playerId | 'me' -> { color, points: [{x,y,t}], ended, last }
  let charge = null; // touch long-press progress { x, y, t }
  let pan = null; // focus camera glide { from, to, t }

  const colorOf = (id) => colors[id] ?? defaultColor(id);
  const safe = (c) => ctx.state.a11y?.safeColor?.(c) ?? c; // F-023: colour-blind-safe option (Settings → Accessibility)
  const myColor = () => colorOf(ctx.me?.id ?? '');
  const nameOf = (id) => ctx.players.find((p) => p.id === id)?.name ?? '';
  const now = () => performance.now();

  // ------------------------------------------------------------- local rate
  let bucket = { tokens: PING_RATE, at: now() };
  let lastWarn = 0;
  function takeToken() {
    const t = now();
    bucket.tokens = Math.min(PING_RATE, bucket.tokens + ((t - bucket.at) / 1000) * PING_RATE);
    bucket.at = t;
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }

  // ------------------------------------------------------------------ pings
  function addPing({ x, y, color, name, focus }) {
    pings.push({ x, y, color: safe(color), name, focus: !!focus, t: now(), dur: focus ? FOCUS_PING_MS : PING_MS });
    if (pings.length > 40) pings.shift();
    board.requestRender('ping');
  }

  function sendPing(x, y, focus) {
    if (!takeToken()) {
      if (now() - lastWarn > 2000) {
        lastWarn = now();
        ui.toast('Easy there — too many pings', { type: 'info', ms: 1800 });
      }
      return;
    }
    addPing({ x, y, color: myColor(), name: ctx.me?.name, focus });
    socket.request('ping:send', { x, y, focus: !!focus }).catch((err) => ui.toast(err.message, { type: 'error' }));
  }

  /** Glide the camera so (x, y) ends up in the centre of the viewport. */
  function focusOn(x, y) {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return board.centerOn(x, y);
    const from = board.toWorld(board.size.w / 2, board.size.h / 2);
    const start = !pan;
    pan = { from, to: { x, y }, t: now() };
    if (start) requestAnimationFrame(stepPan);
  }

  /** Camera glide runs in its own frame loop so the view never changes mid-render. */
  function stepPan() {
    if (!pan) return;
    const k = easeInOutCubic(clamp01((now() - pan.t) / FOCUS_PAN_MS));
    board.centerOn(pan.from.x + (pan.to.x - pan.from.x) * k, pan.from.y + (pan.to.y - pan.from.y) * k);
    if (k >= 1) pan = null;
    else requestAnimationFrame(stepPan);
  }

  // ------------------------------------------------------------------ laser
  function trailFor(key, color) {
    let tr = trails.get(key);
    if (!tr || tr.ended) {
      tr = { color: safe(color), points: [], ended: false, last: now() };
      trails.set(key, tr);
    }
    tr.color = safe(color);
    return tr;
  }

  function startLaser(start) {
    const tr = trailFor('me', myColor());
    tr.points.push({ x: start.x, y: start.y, t: now() });
    let buffer = [[start.x, start.y]];
    let lastSent = 0;
    const flush = (end = false) => {
      if (!buffer.length && !end) return;
      socket.send('ping:laser', { points: buffer, end });
      buffer = [];
      lastSent = now();
    };
    return {
      add(p) {
        const t = now();
        tr.points.push({ x: p.x, y: p.y, t });
        tr.last = t;
        buffer.push([p.x, p.y]);
        if (t - lastSent >= LASER_SEND_MS || buffer.length >= 30) flush();
        board.requestRender('ping');
      },
      end() {
        flush(true);
        tr.ended = true;
        board.requestRender('ping');
      },
    };
  }

  function receiveLaser({ by, color, points, end }) {
    const tr = trailFor(by, color);
    const t = now();
    // Spread the batch over the send interval so the fade stays smooth.
    const n = points.length;
    points.forEach(([x, y], i) => tr.points.push({ x, y, t: t - ((n - 1 - i) * LASER_SEND_MS) / Math.max(1, n) }));
    tr.last = t;
    if (end) tr.ended = true;
    board.requestRender('ping');
  }

  // ------------------------------------------------------------ mouse input
  board.addLayer({
    id: 'ping',
    z: 90,
    pointerDown(e) {
      if (!e.event.altKey) return null;
      e.event.preventDefault();
      const focus = e.event.shiftKey && ctx.isGM();
      const start = { x: e.x, y: e.y, sx: e.sx, sy: e.sy };
      let laser = null;
      board.setCursor('crosshair');
      return {
        move(ev) {
          if (!laser) {
            if (Math.hypot(ev.sx - start.sx, ev.sy - start.sy) < DRAG_THRESHOLD_PX) return;
            laser = startLaser(start);
          }
          laser.add(ev);
        },
        end() {
          board.setCursor('');
          if (laser) laser.end();
          else sendPing(start.x, start.y, focus);
        },
      };
    },
    draw(g, b) {
      const t = now();
      let animating = false;
      animating = drawTrails(g, b, t) || animating;
      animating = drawPings(g, b, t) || animating;
      if (charge) {
        drawCharge(g, b, t);
        animating = true;
      }
      if (animating) b.requestRender('ping');
    },
  });

  // Crosshair hint while Alt is held over the board.
  const canvas = board.canvas;
  let hovering = false;
  canvas.addEventListener('pointerenter', () => (hovering = true));
  canvas.addEventListener('pointerleave', () => (hovering = false));
  window.addEventListener('keydown', (ev) => {
    if (ev.key === 'Alt' && hovering) {
      canvas.classList.add('ping-ready');
      ev.preventDefault(); // keeps Firefox/Windows from focusing the menu bar
    }
  });
  const clearReady = () => canvas.classList.remove('ping-ready');
  window.addEventListener('keyup', (ev) => {
    if (ev.key === 'Alt') {
      clearReady();
      ev.preventDefault();
    }
  });
  window.addEventListener('blur', clearReady);

  // ------------------------------------------------- touch: long-press ping
  const touches = new Map();
  let press = null; // { id, sx, sy, timer }
  function cancelPress() {
    if (press) clearTimeout(press.timer);
    press = null;
    if (charge) {
      charge = null;
      board.requestRender('ping');
    }
  }
  // A long-press on a token opens its menu (mobile module) instead of pinging.
  bus.on('board:longpress', cancelPress);
  canvas.addEventListener('pointerdown', (ev) => {
    if (ev.pointerType !== 'touch') return;
    touches.set(ev.pointerId, true);
    if (touches.size > 1) return cancelPress(); // pinch, not a press
    const rect = canvas.getBoundingClientRect();
    const sx = ev.clientX - rect.left;
    const sy = ev.clientY - rect.top;
    const w = board.toWorld(sx, sy);
    press = {
      id: ev.pointerId,
      cx: ev.clientX,
      cy: ev.clientY,
      timer: setTimeout(() => {
        // Ping where the finger is now in world space (the board may have panned a hair).
        const r = canvas.getBoundingClientRect();
        const p = board.toWorld(press.cx - r.left, press.cy - r.top);
        cancelPress();
        navigator.vibrate?.(15);
        sendPing(p.x, p.y, false);
      }, LONG_PRESS_MS),
    };
    charge = { x: w.x, y: w.y, t: now() };
    board.requestRender('ping');
  });
  canvas.addEventListener('pointermove', (ev) => {
    if (!press || ev.pointerId !== press.id) return;
    if (Math.hypot(ev.clientX - press.cx, ev.clientY - press.cy) > LONG_PRESS_SLOP_PX) cancelPress();
  });
  const touchUp = (ev) => {
    touches.delete(ev.pointerId);
    if (press && ev.pointerId === press.id) cancelPress();
  };
  canvas.addEventListener('pointerup', touchUp);
  canvas.addEventListener('pointercancel', touchUp);

  // ---------------------------------------------------------------- drawing
  function drawTrails(g, b, t) {
    const s = b.view.scale;
    let alive = false;
    for (const [key, tr] of trails) {
      while (tr.points.length && t - tr.points[0].t > LASER_LIFE_MS) tr.points.shift();
      if (!tr.ended && t - tr.last > LASER_IDLE_MS) tr.ended = true;
      if (tr.ended && !tr.points.length) {
        trails.delete(key);
        continue;
      }
      alive = true;
      const pts = tr.points;
      if (!pts.length) continue;

      g.save();
      g.lineCap = 'round';
      g.lineJoin = 'round';
      // Smooth the polyline with quadratic curves through segment midpoints;
      // each piece is stroked on its own so alpha/width can taper with age.
      for (let pass = 0; pass < 2; pass++) {
        for (let i = 1; i < pts.length; i++) {
          const a = pts[i - 1];
          const c = pts[i];
          const life = 1 - clamp01((t - c.t) / LASER_LIFE_MS);
          const prevMid = i > 1 ? { x: (pts[i - 2].x + a.x) / 2, y: (pts[i - 2].y + a.y) / 2 } : a;
          const mid = { x: (a.x + c.x) / 2, y: (a.y + c.y) / 2 };
          g.beginPath();
          g.moveTo(prevMid.x, prevMid.y);
          g.quadraticCurveTo(a.x, a.y, mid.x, mid.y);
          if (i === pts.length - 1) g.lineTo(c.x, c.y);
          if (pass === 0) {
            g.strokeStyle = rgba(tr.color, life * 0.28);
            g.lineWidth = (4 + 10 * life) / s;
          } else {
            g.strokeStyle = rgba(tr.color, life * 0.95);
            g.lineWidth = (1.5 + 3 * life) / s;
          }
          g.stroke();
        }
      }
      // Glowing head while the pointer is still down.
      if (!tr.ended) {
        const head = pts[pts.length - 1];
        const pulse = 1 + 0.15 * Math.sin(t / 90);
        const grad = g.createRadialGradient(head.x, head.y, 0, head.x, head.y, (16 * pulse) / s);
        grad.addColorStop(0, rgba(tr.color, 0.75));
        grad.addColorStop(1, rgba(tr.color, 0));
        g.fillStyle = grad;
        g.beginPath();
        g.arc(head.x, head.y, (16 * pulse) / s, 0, Math.PI * 2);
        g.fill();
        g.fillStyle = '#fffdf5';
        g.beginPath();
        g.arc(head.x, head.y, 3 / s, 0, Math.PI * 2);
        g.fill();
        const who = key === 'me' ? '' : nameOf(key);
        if (who) label(g, s, head.x, head.y - 20 / s, who, tr.color, 0.9);
      }
      g.restore();
    }
    return alive;
  }

  function drawPings(g, b, t) {
    const s = b.view.scale;
    const view = b.visibleRect();
    for (let i = pings.length - 1; i >= 0; i--) {
      const p = pings[i];
      const age = (t - p.t) / p.dur;
      if (age >= 1) {
        pings.splice(i, 1);
        continue;
      }
      const margin = 28 / s;
      const inside = p.x >= view.x && p.x <= view.x + view.w && p.y >= view.y && p.y <= view.y + view.h;
      if (!inside) {
        drawEdgeArrow(g, s, p, age, view, margin);
        continue;
      }
      drawRipple(g, s, p, age, t);
    }
    return pings.length > 0;
  }

  function drawRipple(g, s, p, age, t) {
    const fade = age < 0.7 ? 1 : 1 - (age - 0.7) / 0.3;
    const maxR = p.focus ? 110 : 70;
    g.save();

    // Soft glow pool.
    const glowR = (maxR * 0.7) / s;
    const grad = g.createRadialGradient(p.x, p.y, 0, p.x, p.y, glowR);
    grad.addColorStop(0, rgba(p.color, 0.35 * fade));
    grad.addColorStop(1, rgba(p.color, 0));
    g.fillStyle = grad;
    g.beginPath();
    g.arc(p.x, p.y, glowR, 0, Math.PI * 2);
    g.fill();

    // Staggered expanding rings.
    const rings = p.focus ? 4 : 3;
    for (let r = 0; r < rings; r++) {
      const k = clamp01((age - r * 0.14) / 0.6);
      if (k <= 0 || k >= 1) continue;
      const e = easeOutCubic(k);
      g.beginPath();
      g.arc(p.x, p.y, (8 + e * maxR) / s, 0, Math.PI * 2);
      g.strokeStyle = rgba(p.color, (1 - k) * 0.95);
      g.lineWidth = ((p.focus ? 4 : 3) * (1 - k * 0.6)) / s;
      g.stroke();
    }

    // Focus pings get a slowly rotating dashed reticle.
    if (p.focus) {
      g.save();
      g.translate(p.x, p.y);
      g.rotate(t / 900);
      g.setLineDash([10 / s, 8 / s]);
      g.beginPath();
      g.arc(0, 0, 34 / s, 0, Math.PI * 2);
      g.strokeStyle = rgba(p.color, 0.85 * fade);
      g.lineWidth = 2 / s;
      g.stroke();
      g.restore();
    }

    // Centre pin that pops in.
    const pop = easeOutBack(clamp01(age / 0.18));
    g.shadowColor = rgba(p.color, 0.9 * fade);
    g.shadowBlur = 12;
    g.beginPath();
    g.arc(p.x, p.y, (6 * pop) / s, 0, Math.PI * 2);
    g.fillStyle = rgba(p.color, fade);
    g.fill();
    g.shadowBlur = 0;
    g.beginPath();
    g.arc(p.x, p.y, (2.2 * pop) / s, 0, Math.PI * 2);
    g.fillStyle = `rgba(255,253,245,${fade})`;
    g.fill();

    if (p.name) {
      const rise = easeOutCubic(clamp01(age / 0.25));
      label(g, s, p.x, p.y - (18 + 10 * rise) / s, p.focus ? `${p.name} · look here` : p.name, p.color, fade * rise);
    }
    g.restore();
  }

  /** Off-screen ping: a pulsing chevron on the viewport edge pointing at it. */
  function drawEdgeArrow(g, s, p, age, view, margin) {
    const cx = view.x + view.w / 2;
    const cy = view.y + view.h / 2;
    const ax = Math.min(view.x + view.w - margin, Math.max(view.x + margin, p.x));
    const ay = Math.min(view.y + view.h - margin, Math.max(view.y + margin, p.y));
    const angle = Math.atan2(p.y - cy, p.x - cx);
    const fade = age < 0.75 ? 1 : 1 - (age - 0.75) / 0.25;
    const pulse = 1 + 0.18 * Math.sin(age * Math.PI * 8);
    g.save();
    g.translate(ax, ay);
    g.rotate(angle);
    g.scale(pulse / s, pulse / s);
    g.shadowColor = rgba(p.color, 0.9);
    g.shadowBlur = 10;
    g.beginPath();
    g.moveTo(14, 0);
    g.lineTo(-8, -11);
    g.lineTo(-3, 0);
    g.lineTo(-8, 11);
    g.closePath();
    g.fillStyle = rgba(p.color, fade);
    g.fill();
    g.restore();
    if (p.name) {
      const lx = ax - Math.cos(angle) * (30 / s);
      const ly = ay - Math.sin(angle) * (30 / s);
      label(g, s, lx, ly, p.name, p.color, fade);
    }
  }

  function drawCharge(g, b, t) {
    const s = b.view.scale;
    const k = clamp01((t - charge.t) / LONG_PRESS_MS);
    if (k < 0.15) return; // don't flash on quick taps
    const col = myColor();
    g.save();
    g.beginPath();
    g.arc(charge.x, charge.y, 26 / s, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * k);
    g.strokeStyle = rgba(col, 0.9);
    g.lineWidth = 3 / s;
    g.lineCap = 'round';
    g.stroke();
    g.restore();
  }

  /** Name tag in screen-constant size, centred at (x, y). Text is drawn on canvas, never as HTML. */
  function label(g, s, x, y, text, color, alpha) {
    if (alpha <= 0.02) return;
    g.save();
    g.translate(x, y);
    g.scale(1 / s, 1 / s);
    g.font = '600 12px Inter, system-ui, sans-serif';
    const w = Math.min(g.measureText(text).width, 180);
    const h = 20;
    g.globalAlpha = clamp01(alpha);
    g.fillStyle = 'rgba(15,12,10,0.82)';
    g.strokeStyle = rgba(color, 0.9);
    g.lineWidth = 1;
    g.beginPath();
    g.roundRect(-w / 2 - 8, -h / 2, w + 16, h, 10);
    g.fill();
    g.stroke();
    g.fillStyle = '#ece1c8';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(text, 0, 1, 180);
    g.restore();
  }

  // ------------------------------------------------------------ server feed
  socket.on('ping:show', (p) => {
    addPing(p);
    if (p.focus) focusOn(p.x, p.y);
  });
  socket.on('ping:laser', receiveLaser);
  socket.on('ping:colors', (map) => {
    colors = map && typeof map === 'object' ? map : {};
    renderSwatches();
  });

  // -------------------------------------------------------------- side panel
  const body = ui.section('players', { id: 'pointer', order: 30, title: 'Pointer' });
  const swatches = el('div', { class: 'ping-swatches', role: 'radiogroup', 'aria-label': 'Your pointer colour' });
  const kbd = (k) => el('kbd', { text: k });
  const help = el(
    'ul',
    { class: 'ping-help hint' },
    el('li', {}, kbd('Alt'), ' + click — ping a spot'),
    el('li', {}, kbd('Alt'), ' + drag — laser pointer'),
    el('li', {}, 'Long-press — ping (touch)'),
    el('li', { class: 'gm-only' }, kbd('Shift'), ' + ', kbd('Alt'), ' + click — ping & move everyone’s view')
  );
  body.append(swatches, help);

  function renderSwatches() {
    ui.clear(swatches);
    const mine = myColor();
    for (const c of PALETTE) {
      const selected = c === mine;
      swatches.append(
        el('button', {
          type: 'button',
          class: `ping-swatch${selected ? ' selected' : ''}`,
          style: { background: c, color: c },
          role: 'radio',
          'aria-checked': selected ? 'true' : 'false',
          'aria-label': `Pointer colour ${c}`,
          title: 'Use this pointer colour',
          onclick: () => chooseColor(c),
        })
      );
    }
  }

  async function chooseColor(c) {
    if (!ctx.me) return;
    colors = { ...colors, [ctx.me.id]: c };
    renderSwatches();
    try {
      await socket.request('ping:color', { color: c });
      addPing({ ...board.toWorld(board.size.w / 2, board.size.h / 2), color: c, name: '' }); // little preview
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    }
  }

  renderSwatches();
  bus.on('room:joined', renderSwatches);
}
