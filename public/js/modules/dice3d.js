// 3D dice (F-014): polyhedral dice tumble across the board for every roll and
// land on the server's result.
//
// How it fits in:
// - It listens to the *common* roll path, not to a UI: every roll in the app
//   (dice tray, /roll, sheets, initiative, ...) becomes a chat 'roll'
//   message, which the chat module re-emits on the bus as 'chat:message'
//   (live messages only, never history). 'chat:revealed' re-animates a roll
//   the GM reveals for viewers who had not seen it, and the 'dice:rolled'
//   socket event covers servers without chat.
// - The server already sends each client only its own view of a roll. On top
//   of that, planRoll() (dice3d-logic.js) gates what is animated and fails
//   closed: a blind roll's author gets sealed dice with no numbers.
// - The animation never decides anything: the result comes from the message,
//   and the physics trajectory is re-oriented to end on it.
// - While dice tumble, the chat card keeps its numbers masked (optional) and
//   shows them the moment the dice land. Screen readers get the text at once.
//
// Per-user settings (this browser): on/off, speed, dice colour (shared with the
// table through the small `dice3d` server module), show others' rolls, hold the
// chat result, motion (follow prefers-reduced-motion, always, reduced).

import { geometry, planRoll, simulateThrow, poseAt, qRotate, hashSeed, vec } from './dice3d-logic.js';

const { add, sub, scale, dot, cross, norm } = vec;

/** Dice colour themes. Ids are shared with other players (validated by shape on the server). */
export const THEMES = {
  gilded: { label: 'Gilded', body: '#d9b24a', ink: '#2a1c08', edge: '#7a5a12' },
  ivory: { label: 'Ivory', body: '#efe6cf', ink: '#3b2a17', edge: '#9a7a45' },
  obsidian: { label: 'Obsidian', body: '#2b2521', ink: '#f3d77a', edge: '#0b0908' },
  crimson: { label: 'Crimson', body: '#a8262e', ink: '#fff0e0', edge: '#561016' },
  arcane: { label: 'Arcane', body: '#5b50cc', ink: '#f4efff', edge: '#2a2370' },
  emerald: { label: 'Emerald', body: '#2f8258', ink: '#ecfff3', edge: '#154a2f' },
  frost: { label: 'Frost', body: '#bfe2f0', ink: '#17344a', edge: '#5f93ad' },
  ember: { label: 'Ember', body: '#e07a2c', ink: '#2a1004', edge: '#7a3a0c' },
};
const SEALED = { body: '#3a3156', ink: '#cbbcff', edge: '#1d1730' };
const DEFAULT_THEME = 'gilded';

const SPEEDS = { slow: 0.7, normal: 1, fast: 1.6 };
const DEFAULTS = { enabled: true, speed: 'normal', theme: DEFAULT_THEME, showOthers: true, holdChat: true, motion: 'auto' };
const PREF_KEY = 'rollhaven:dice3d';

/** Visual size of each die relative to the throw radius (circumradius 1 geometry). */
const SIZE = { d4: 1.3, d6: 1.0, d8: 1.08, d10: 1.08, d100t: 1.08, d12: 1.05, d20: 1.12 };
/** Number size relative to each face's inradius. */
const FONT = { d4: 1.25, d6: 1.15, d8: 1.05, d10: 0.95, d100t: 0.78, d12: 1.05, d20: 1.2 };

const LIGHT = norm([-0.45, 0.55, 1]);
const HALF = norm(add(LIGHT, [0, 0, 1]));
const FADE_MS = 450;
const MAX_ACTIVE_DICE = 36;

function loadPrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(PREF_KEY) ?? 'null');
    const p = { ...DEFAULTS, ...(raw && typeof raw === 'object' ? raw : {}) };
    if (!THEMES[p.theme]) p.theme = DEFAULT_THEME;
    if (!SPEEDS[p.speed]) p.speed = 'normal';
    if (!['auto', 'full', 'reduced'].includes(p.motion)) p.motion = 'auto';
    for (const k of ['enabled', 'showOthers', 'holdChat']) p[k] = p[k] !== false;
    return p;
  } catch {
    return { ...DEFAULTS };
  }
}

function savePrefs(p) {
  try {
    localStorage.setItem(PREF_KEY, JSON.stringify(p));
  } catch {
    /* storage disabled: settings last for this page only */
  }
}

const hexRgb = (hex) => {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};

function paletteFor(theme) {
  return { body: hexRgb(theme.body), edge: theme.edge, ink: theme.ink };
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const easeOut = (t) => 1 - (1 - t) ** 3;

export function init(ctx) {
  const { el, ui, socket, bus } = ctx;
  ui.stylesheet('/css/modules/dice3d.css');

  let prefs = loadPrefs();
  const themeOf = new Map(); // playerId -> theme id
  const seenFull = new Set(); // message ids this viewer has seen with full results

  const reducedQuery = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  const reduced = () => prefs.motion === 'reduced' || (prefs.motion === 'auto' && !!reducedQuery?.matches);

  // ------------------------------------------------------------- overlay
  const host = document.getElementById('board');
  const canvas = el('canvas', { class: 'dice3d-canvas', 'aria-hidden': 'true', hidden: true });
  host?.append(canvas);
  const g = canvas.getContext('2d');
  let W = 0;
  let H = 0;
  let dpr = 1;
  function resize() {
    if (!host) return;
    const rect = host.getBoundingClientRect();
    dpr = Math.min(window.devicePixelRatio || 1, ctx.state.perf?.diceDpr ?? 2); // weak devices: fewer pixels
    W = Math.max(0, rect.width);
    H = Math.max(0, rect.height);
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    canvas.style.width = `${W}px`;
    canvas.style.height = `${H}px`;
  }
  bus.on('perf:tier', () => resize());
  if (host) {
    new ResizeObserver(resize).observe(host);
    resize();
  }

  const css = getComputedStyle(document.documentElement);
  const FONT_DISPLAY = css.getPropertyValue('--font-display').trim() || 'Georgia, serif';
  const FONT_BODY = css.getPropertyValue('--font-body').trim() || 'system-ui, sans-serif';

  // ------------------------------------------------------------- state
  /** Active rolls being drawn. */
  const rolls = [];
  let raf = 0;
  let lastFrame = 0;
  let costEma = 0; // ms spent drawing per frame (moving average)
  let gapEma = 16; // ms between frames (moving average)
  let lite = false; // fewer details when frames get expensive
  let slowFrames = 0;
  let staticUntil = 0; // after a sustained slowdown, play rolls without tumbling for a while

  // ------------------------------------------------------------- projection
  // World: X right, Y up, Z out of the table. A perspective camera hovers over
  // the middle of the board, so dice near the edges show their sides.
  let cam = [0, 0, 1];
  function project(P) {
    const f = cam[2] / (cam[2] - P[2]);
    return [cam[0] + (P[0] - cam[0]) * f, H - (cam[1] + (P[1] - cam[1]) * f)];
  }

  // ------------------------------------------------------------- rolls
  function themeFor(msg, plan) {
    if (plan.mode === 'sealed') return SEALED;
    const id = msg.author?.id === ctx.me?.id ? prefs.theme : themeOf.get(msg.author?.id);
    return THEMES[id] ?? THEMES[DEFAULT_THEME];
  }

  function chatItem(id) {
    if (id == null) return null;
    return document.querySelector(`.chat-log li[data-id="${CSS.escape(String(id))}"]`);
  }

  function release(roll) {
    if (roll.released) return;
    roll.released = true;
    clearTimeout(roll.safety);
    const li = roll.li;
    if (!li) return;
    li.classList.remove('dice3d-pending');
    li.classList.add('dice3d-landed');
    li.addEventListener('animationend', () => li.classList.remove('dice3d-landed'), { once: true });
  }

  function activeDice() {
    return rolls.reduce((n, r) => n + r.plan.dice.length, 0);
  }

  /** Jump a roll to its landed state (too many dice on screen, slow frames, hidden tab). */
  function finishNow(roll, now) {
    if (now >= roll.landAt) return;
    roll.start = now - roll.simMs;
    roll.landAt = now;
    roll.endAt = now + roll.holdMs + FADE_MS;
    roll.skipFx = true;
  }

  function startRoll(msg, plan, { preview = false } = {}) {
    if (!host || W < 80 || H < 80) return;
    const now = performance.now();
    const count = plan.dice.length;
    const R = clamp(Math.min(W, H) * 0.055, 20, 44) * (count > 10 ? 0.72 : count > 5 ? 0.85 : 1);

    // Make room: settle the oldest rolls at once if the table gets crowded.
    while (rolls.length && activeDice() + count > MAX_ACTIVE_DICE) {
      const old = rolls.shift();
      release(old);
    }

    // Spread concurrent throws a little so they do not land on top of each other.
    const k = rolls.filter((r) => now < r.endAt).length;
    const offset = k ? [((k % 3) - 1) * W * 0.22, (k % 2 ? -1 : 1) * H * 0.12] : [0, 0];
    const seed = hashSeed(msg.id ?? '', msg.ts ?? now, msg.author?.id ?? '', preview ? Math.random() : '');
    const sim = simulateThrow({
      dice: plan.dice.map((d) => ({ kind: d.kind, value: d.value })),
      width: W,
      height: H,
      radius: R,
      seed,
      target: { x: clamp(W / 2 + offset[0], R * 3, W - R * 3), y: clamp(H / 2 + offset[1], R * 3, H - R * 3) },
    });

    const still = reduced() || now < staticUntil;
    const speed = SPEEDS[prefs.speed] ?? 1;
    const simMs = (sim.duration * 1000) / speed;
    const holdMs = plan.crit ? 2600 : plan.mode === 'sealed' ? 1900 : 1600;
    const roll = {
      id: msg.id ?? null,
      msg,
      plan,
      sim,
      R,
      speed,
      palette: paletteFor(themeFor(msg, plan)),
      sealed: plan.mode === 'sealed',
      preview,
      still,
      simMs,
      holdMs,
      start: still ? now - simMs : now,
      landAt: still ? now : now + simMs,
      endAt: (still ? now : now + simMs) + holdMs + FADE_MS,
      landed: false,
      released: false,
      li: null,
      safety: 0,
      particles: [],
      skipFx: false,
      shakeAt: 0,
    };

    // Keep the chat result masked until the dice land.
    if (prefs.holdChat && !still && plan.mode === 'full') {
      roll.li = chatItem(roll.id);
      if (roll.li) {
        roll.li.classList.add('dice3d-pending');
        roll.safety = setTimeout(() => release(roll), simMs + 1500);
      }
    }
    rolls.push(roll);
    canvas.hidden = false;
    if (!raf) {
      lastFrame = now;
      raf = requestAnimationFrame(frame);
    }
  }

  function onLand(roll, now) {
    roll.landed = true;
    release(roll);
    if (roll.still || roll.skipFx || lite) return;
    const crit = roll.plan.crit;
    const i = roll.plan.dice.findIndex((d) => d.crit);
    if (!crit || i < 0) return;
    const pose = poseAt(roll.sim, roll.sim.dice[i], roll.sim.duration);
    const [sx, sy] = project(pose.p);
    const n = 46;
    for (let p = 0; p < n; p++) {
      const a = (p / n) * Math.PI * 2 + Math.random() * 0.3;
      const v = (crit === 'success' ? 160 : 90) + Math.random() * 220;
      roll.particles.push({
        x: sx,
        y: sy,
        vx: Math.cos(a) * v,
        vy: Math.sin(a) * v - (crit === 'success' ? 80 : 0),
        life: 0,
        max: 0.7 + Math.random() * 0.7,
        size: 1.5 + Math.random() * 2.5,
        color: crit === 'success' ? (p % 3 ? '#f3d77a' : '#fff6d0') : p % 2 ? '#d0434a' : '#5e1216',
      });
    }
    if (crit === 'fail') roll.shakeAt = now;
  }

  // ------------------------------------------------------------- drawing
  function shade(pal, n, alpha, dim) {
    const diff = Math.max(0, dot(n, LIGHT));
    const spec = Math.max(0, dot(n, HALF)) ** 28 * (lite ? 0 : 0.55);
    const k = 0.55 + 0.6 * diff;
    let [r, gr, b] = pal.body;
    if (dim) {
      const grey = (r + gr + b) / 3;
      [r, gr, b] = [grey * 0.6 + r * 0.4, grey * 0.6 + gr * 0.4, grey * 0.6 + b * 0.4];
    }
    const c = (v) => Math.round(clamp(v * k + spec * 255, 0, 255));
    return `rgba(${c(r)},${c(gr)},${c(b)},${alpha})`;
  }

  /** Text transform for a point on a face: x along `right`, y down the face (−up). */
  function faceTransform(centre, up, n, unit) {
    const right = cross(up, n);
    const s0 = project(centre);
    const sR = project(add(centre, scale(right, unit)));
    const sD = project(sub(centre, scale(up, unit)));
    g.setTransform(dpr * (sR[0] - s0[0]), dpr * (sR[1] - s0[1]), dpr * (sD[0] - s0[0]), dpr * (sD[1] - s0[1]), dpr * s0[0], dpr * s0[1]);
  }

  function drawLabel(text, fontPx, underline) {
    g.font = `700 ${fontPx}px ${FONT_BODY}`;
    g.fillText(text, 0, 0);
    if (underline) {
      const w = g.measureText(text).width * 0.8;
      g.fillRect(-w / 2, fontPx * 0.46, w, fontPx * 0.08);
    }
  }

  function drawDie(roll, die, simDie, pose, alpha, landed, now) {
    const geo = geometry(die.kind);
    const size = roll.R * SIZE[die.kind];
    let P = pose.p;
    if (die.crit === 'fail' && roll.shakeAt) {
      const age = (now - roll.shakeAt) / 1000;
      if (age < 0.45) P = add(P, [Math.sin(age * 70) * 5 * (1 - age / 0.45), 0, 0]);
    }
    const q = pose.q;
    const pal = roll.palette;
    const dim = landed && !die.kept;
    const a = dim ? alpha * 0.5 : alpha;
    const pts = geo.verts.map((v) => project(add(P, scale(qRotate(q, v), size))));
    const eye = [cam[0], cam[1], cam[2]];
    const showLabels = !roll.sealed;

    // Glow under a crit die once it lands.
    if (landed && die.crit && !roll.still) {
      const [sx, sy] = project(P);
      const pulse = 0.65 + 0.35 * Math.sin(now / 180);
      const grad = g.createRadialGradient(sx, sy, size * 0.3, sx, sy, size * 2.2);
      const col = die.crit === 'success' ? '243,215,122' : '208,67,74';
      grad.addColorStop(0, `rgba(${col},${0.55 * pulse * alpha})`);
      grad.addColorStop(1, `rgba(${col},0)`);
      g.fillStyle = grad;
      g.beginPath();
      g.arc(sx, sy, size * 2.2, 0, Math.PI * 2);
      g.fill();
    }

    g.lineJoin = 'round';
    for (const f of geo.faces) {
      const n = qRotate(q, f.normal);
      const c = add(P, scale(qRotate(q, f.centroid), size));
      const facing = dot(n, norm(sub(eye, c)));
      if (facing <= 0) continue;
      g.beginPath();
      f.idx.forEach((m, j) => (j ? g.lineTo(pts[m][0], pts[m][1]) : g.moveTo(pts[m][0], pts[m][1])));
      g.closePath();
      g.fillStyle = shade(pal, n, a, dim);
      g.fill();
      g.strokeStyle = pal.edge;
      g.globalAlpha = a * 0.85;
      g.lineWidth = 1.1;
      g.stroke();
      g.globalAlpha = 1;

      const min = lite ? 0.55 : 0.18;
      if (facing < min) continue;
      const textAlpha = a * clamp((facing - min) / 0.25, 0, 1);
      g.save();
      g.fillStyle = pal.ink;
      g.globalAlpha = textAlpha;
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      const unit = size * 0.01; // 1 font px = 1/100 of a local unit
      if (!showLabels) {
        if (facing > 0.5) {
          faceTransform(c, qRotate(q, f.up), n, unit);
          drawLabel('?', (f.inradius * 1.1) / 0.01, false);
        }
      } else if (geo.vertexValues) {
        // d4: each corner's value near that corner, pointing at it.
        for (const m of f.idx) {
          const corner = qRotate(q, geo.verts[m]);
          const towards = norm(sub(corner, qRotate(q, f.centroid)));
          const at = add(c, scale(towards, size * f.inradius * 0.95));
          faceTransform(at, towards, n, unit);
          drawLabel(String(geo.vertexValues[m]), (f.inradius * FONT.d4) / 0.01, false);
        }
      } else {
        faceTransform(c, qRotate(q, f.up), n, unit);
        const label = f.label;
        drawLabel(label, (f.inradius * FONT[die.kind]) / 0.01, geo.sides >= 8 && (label === '6' || label === '9'));
      }
      g.restore();
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
  }

  function roundRect(x, y, w, h, r) {
    g.beginPath();
    g.moveTo(x + r, y);
    g.arcTo(x + w, y, x + w, y + h, r);
    g.arcTo(x + w, y + h, x, y + h, r);
    g.arcTo(x, y + h, x, y, r);
    g.arcTo(x, y, x + w, y, r);
    g.closePath();
  }

  /**
   * Highest y the plate may use: below the initiative round banner when it is
   * shown and overlaps horizontally (QA O5), so it never covers "End turn".
   */
  function plateTop(x, w) {
    const banner = document.querySelector('.init-banner:not([hidden])');
    if (!banner) return 8;
    const b = banner.getBoundingClientRect();
    const c = canvas.getBoundingClientRect();
    if (!b.height || b.right < c.left + x || b.left > c.left + x + w) return 8;
    return Math.max(8, b.bottom - c.top + 8);
  }

  /** The result plate above the dice once they land. */
  function drawPlate(roll, centre, alpha, now) {
    const { plan, msg } = roll;
    const age = (now - roll.landAt) / 1000;
    const pop = roll.still ? 1 : easeOut(clamp(age / 0.25, 0, 1));
    const who = roll.preview ? 'Preview' : (msg.author?.name ?? 'Roll');
    const what = msg.text || msg.roll?.expression || '';
    const total = roll.sealed ? '?' : String(plan.total ?? '');
    const sub1 = roll.sealed ? 'Blind roll · only the GM sees it' : plan.crit === 'success' ? 'Natural 20!' : plan.crit === 'fail' ? 'Natural 1' : what;
    const title = roll.sealed ? `${who} · ${what}` : who + (plan.crit && what ? ` · ${what}` : '');

    g.save();
    g.globalAlpha = alpha * pop;
    g.font = `700 ${Math.round(roll.R * 0.95)}px ${FONT_DISPLAY}`;
    const tw = g.measureText(total).width;
    g.font = `600 12px ${FONT_BODY}`;
    const w = Math.max(tw + 40, Math.min(280, Math.max(g.measureText(title).width, g.measureText(sub1).width) + 28), 96);
    const h = roll.R * 0.95 + 46;
    const x = clamp(centre[0] - w / 2, 8, W - w - 8);
    const y = clamp(centre[1] - roll.R * 2.4 - h, plateTop(x, w), H - h - 8);
    const s = 0.85 + 0.15 * pop;
    g.translate(x + w / 2, y + h / 2);
    g.scale(s, s);
    g.translate(-(x + w / 2), -(y + h / 2));

    const accent = roll.sealed ? '#9d8cf0' : plan.crit === 'success' ? '#f3d77a' : plan.crit === 'fail' ? '#d0434a' : '#d4a937';
    roundRect(x, y, w, h, 10);
    g.fillStyle = 'rgba(20,15,11,0.88)';
    g.fill();
    g.lineWidth = plan.crit ? 2 : 1;
    g.strokeStyle = accent;
    g.stroke();

    g.textAlign = 'center';
    g.textBaseline = 'top';
    g.fillStyle = '#b3a588';
    g.font = `600 12px ${FONT_BODY}`;
    g.fillText(clipText(title, w - 16), x + w / 2, y + 7);
    g.fillStyle = plan.crit ? accent : '#f3d77a';
    g.font = `700 ${Math.round(roll.R * 0.95)}px ${FONT_DISPLAY}`;
    g.fillText(total, x + w / 2, y + 22);
    g.fillStyle = plan.crit || roll.sealed ? accent : '#b3a588';
    g.font = `${plan.crit ? 700 : 500} 11px ${FONT_BODY}`;
    if (sub1 && sub1 !== title) g.fillText(clipText(plan.crit ? sub1.toUpperCase() : sub1, w - 16), x + w / 2, y + h - 17);
    g.restore();
  }

  function clipText(text, max) {
    if (g.measureText(text).width <= max) return text;
    let t = text;
    while (t.length > 1 && g.measureText(`${t}…`).width > max) t = t.slice(0, -1);
    return `${t}…`;
  }

  function frame(now) {
    raf = 0;
    const t0 = performance.now();
    const dt = Math.min(0.05, (now - lastFrame) / 1000);
    lastFrame = now;

    for (let i = rolls.length - 1; i >= 0; i--) {
      if (now >= rolls[i].endAt) {
        release(rolls[i]);
        rolls.splice(i, 1);
      }
    }
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    if (!rolls.length) {
      canvas.hidden = true;
      return;
    }
    cam = [W / 2, H / 2, Math.max(W, H) * 1.5];

    // Gather every die with its pose; draw low dice first.
    const items = [];
    let veil = 0;
    for (const roll of rolls) {
      const fadeIn = roll.still ? clamp((now - roll.landAt) / 200, 0, 1) : clamp((now - roll.start) / 120, 0, 1);
      const fadeOut = clamp((roll.endAt - now) / FADE_MS, 0, 1);
      roll.alpha = Math.min(fadeIn, fadeOut);
      veil = Math.max(veil, roll.alpha);
      const landed = now >= roll.landAt;
      if (landed && !roll.landed) onLand(roll, now);
      const t = landed ? roll.sim.duration : ((now - roll.start) / 1000) * roll.speed;
      roll.plan.dice.forEach((die, i) => {
        const simDie = roll.sim.dice[i];
        items.push({ roll, die, simDie, pose: poseAt(roll.sim, simDie, t), landed });
      });
    }
    items.sort((a, b) => a.pose.p[2] - b.pose.p[2]);

    // A light veil keeps dice readable on bright maps.
    g.fillStyle = `rgba(8,6,5,${0.16 * veil})`;
    g.fillRect(0, 0, W, H);

    if (!lite) {
      for (const it of items) {
        const size = it.roll.R * SIZE[it.die.kind];
        const h = Math.max(0, it.pose.p[2] - it.roll.R);
        const [sx, sy] = project([it.pose.p[0] + h * 0.35, it.pose.p[1] - h * 0.45, 0]);
        const r = size * (0.95 + h / (it.roll.R * 8));
        g.fillStyle = `rgba(0,0,0,${0.38 * it.roll.alpha * clamp(1 - h / (it.roll.R * 6), 0.25, 1)})`;
        g.beginPath();
        g.ellipse(sx, sy, r, r * 0.82, 0, 0, Math.PI * 2);
        g.fill();
      }
    }
    for (const it of items) drawDie(it.roll, it.die, it.simDie, it.pose, it.roll.alpha, it.landed, now);

    for (const roll of rolls) {
      // Sparks / embers for crits.
      if (roll.particles.length) {
        for (let i = roll.particles.length - 1; i >= 0; i--) {
          const p = roll.particles[i];
          p.life += dt;
          if (p.life > p.max) {
            roll.particles.splice(i, 1);
            continue;
          }
          p.vx *= 0.94;
          p.vy = p.vy * 0.94 + 220 * dt;
          p.x += p.vx * dt;
          p.y += p.vy * dt;
          g.globalAlpha = roll.alpha * (1 - p.life / p.max);
          g.fillStyle = p.color;
          g.beginPath();
          g.arc(p.x, p.y, p.size, 0, Math.PI * 2);
          g.fill();
        }
        g.globalAlpha = 1;
      }
      if (now >= roll.landAt) {
        // Centre of the cluster on screen.
        let cx = 0;
        let cy = 0;
        let top = Infinity;
        for (const d of roll.sim.dice) {
          const [sx, sy] = project(poseAt(roll.sim, d, roll.sim.duration).p);
          cx += sx;
          cy += sy;
          top = Math.min(top, sy);
        }
        const n = roll.sim.dice.length;
        drawPlate(roll, [cx / n, Math.min(cy / n, top + roll.R * 1.2)], roll.alpha, now);
      }
    }

    // Keep frames cheap: drop details, then stop tumbling, when drawing is slow.
    const cost = performance.now() - t0;
    costEma = costEma * 0.9 + cost * 0.1;
    // The browser may also be slow to paint (software rendering): watch frame gaps too.
    gapEma = gapEma * 0.9 + clamp(dt * 1000, 0, 100) * 0.1;
    if (!lite && (costEma > 9 || gapEma > 34)) lite = true;
    else if (lite && costEma < 4 && gapEma < 20) lite = false;
    slowFrames = costEma > 14 ? slowFrames + 1 : 0;
    if (slowFrames > 20) {
      for (const r of rolls) finishNow(r, now);
      staticUntil = now + 15000;
      slowFrames = 0;
    }
    raf = requestAnimationFrame(frame);
  }

  // ------------------------------------------------------------- events
  function onRoll(msg) {
    if (!msg || msg.kind !== 'roll') return;
    if (msg.id != null && !msg.hidden && Array.isArray(msg.roll?.terms)) {
      seenFull.add(msg.id);
      if (seenFull.size > 500) seenFull.delete(seenFull.values().next().value);
    }
    if (!prefs.enabled || document.hidden) return;
    const plan = planRoll(msg, { meId: ctx.me?.id ?? null, showOthers: prefs.showOthers });
    if (plan.mode === 'none') return;
    startRoll(msg, plan);
  }

  bus.on('chat:message', onRoll);
  // A GM revealed a hidden roll: animate it for those who had not seen its result.
  bus.on('chat:revealed', (msg) => {
    if (msg?.id != null && seenFull.has(msg.id)) return;
    onRoll(msg);
  });
  // Servers without the chat module announce rolls directly.
  socket.on('dice:rolled', (ev) => onRoll({ kind: 'roll', author: ev?.author, text: ev?.label ?? '', roll: ev?.roll, ts: ev?.ts }));

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) return;
    const now = performance.now();
    for (const r of rolls) {
      finishNow(r, now);
      release(r);
    }
  });

  socket.on('dice3d:themes', (map) => {
    themeOf.clear();
    for (const [id, theme] of Object.entries(map ?? {})) themeOf.set(id, theme);
    if (ctx.me && themeOf.get(ctx.me.id) !== prefs.theme) shareTheme();
  });
  socket.on('dice3d:theme', ({ playerId, theme } = {}) => {
    if (playerId) themeOf.set(playerId, theme);
  });

  function shareTheme() {
    socket.request('dice3d:theme', { theme: prefs.theme }).catch(() => {
      /* older server without dice3d: colours stay local */
    });
  }

  // ------------------------------------------------------------- settings UI
  const body = ui.section('chat', { id: 'dice3d', order: 25 });

  function setPref(key, value) {
    prefs = { ...prefs, [key]: value };
    savePrefs(prefs);
    refresh();
  }

  const check = (key, label, hint) => {
    const input = el('input', { type: 'checkbox', onchange: (ev) => setPref(key, ev.target.checked) });
    return { input, node: el('label', { class: 'd3-check', title: hint ?? '' }, input, el('span', { text: label })) };
  };

  const enabled = check('enabled', 'Animate dice rolls');
  const showOthers = check('showOthers', 'Show other players’ rolls', 'Your own rolls always animate');
  const holdChat = check('holdChat', 'Show chat results when the dice land', 'The chat card keeps its numbers hidden while the dice tumble');

  const select = (key, options, label) => {
    const s = el(
      'select',
      { class: 'd3-select', 'aria-label': label, onchange: (ev) => setPref(key, ev.target.value) },
      options.map(([value, text]) => el('option', { value, text }))
    );
    return { input: s, node: el('label', { class: 'd3-field' }, el('span', { class: 'd3-field-label', text: label }), s) };
  };
  const speed = select(
    'speed',
    [
      ['slow', 'Slow'],
      ['normal', 'Normal'],
      ['fast', 'Fast'],
    ],
    'Speed'
  );
  const motion = select(
    'motion',
    [
      ['auto', 'Follow system setting'],
      ['full', 'Always tumble'],
      ['reduced', 'Reduced (no tumbling)'],
    ],
    'Motion'
  );

  const swatches = Object.entries(THEMES).map(([id, t]) => {
    const radio = el('input', {
      type: 'radio',
      name: 'dice3d-theme',
      value: id,
      'aria-label': `${t.label} dice`,
      onchange: () => {
        setPref('theme', id);
        if (ctx.me) themeOf.set(ctx.me.id, id);
        shareTheme();
        preview();
      },
    });
    const chip = el('span', { class: 'd3-chip', 'aria-hidden': 'true' });
    chip.style.background = `linear-gradient(150deg, ${t.body}, ${t.edge})`;
    chip.style.color = t.ink;
    chip.textContent = '20';
    return { id, radio, node: el('label', { class: 'd3-swatch', title: t.label }, radio, chip) };
  });

  function preview() {
    if (!prefs.enabled) return;
    const d20 = 1 + Math.floor(Math.random() * 20);
    const d6 = 1 + Math.floor(Math.random() * 6);
    const msg = { kind: 'roll', author: ctx.me, text: '', roll: { expression: '1d20+1d6', total: d20 + d6, crit: d20 === 20 ? 'success' : d20 === 1 ? 'fail' : null, terms: [{ kind: 'dice', sides: 20, rolls: [{ value: d20, kept: true }] }, { kind: 'dice', sides: 6, rolls: [{ value: d6, kept: true }] }] } };
    startRoll(msg, planRoll(msg, { meId: ctx.me?.id }), { preview: true });
  }

  const motionNote = el('p', { class: 'hint d3-note' });
  const settings = el(
    'details',
    { class: 'd3-settings' },
    el('summary', {}, el('span', { class: 'd3-summary-icon', 'aria-hidden': 'true', text: '⬢' }), el('span', { text: '3D dice' })),
    el(
      'div',
      { class: 'd3-body' },
      enabled.node,
      el('div', { class: 'd3-row' }, speed.node, motion.node),
      el('div', { class: 'd3-field' }, el('span', { class: 'd3-field-label', text: 'Your dice' }), el('div', { class: 'd3-swatches', role: 'radiogroup', 'aria-label': 'Dice colour' }, swatches.map((s) => s.node))),
      showOthers.node,
      holdChat.node,
      motionNote,
      el('button', { class: 'btn btn-secondary btn-sm', type: 'button', text: 'Preview a throw', onclick: preview })
    )
  );
  body.append(settings);

  function refresh() {
    enabled.input.checked = prefs.enabled;
    showOthers.input.checked = prefs.showOthers;
    holdChat.input.checked = prefs.holdChat;
    speed.input.value = prefs.speed;
    motion.input.value = prefs.motion;
    for (const s of swatches) s.radio.checked = s.id === prefs.theme;
    settings.classList.toggle('is-off', !prefs.enabled);
    motionNote.textContent = reduced() ? 'Reduced motion: dice appear already landed, without tumbling.' : '';
    motionNote.hidden = !reduced();
    if (!prefs.enabled) {
      const now = performance.now();
      for (const r of rolls) {
        r.endAt = Math.min(r.endAt, now);
        release(r);
      }
    }
  }
  reducedQuery?.addEventListener?.('change', refresh);
  refresh();
}
