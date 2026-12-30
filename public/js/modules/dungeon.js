// Procedural dungeon generator (F-057), GM client.
//
// Scenes tab -> "Dungeon generator" opens a floating window: pick a theme,
// size, density and seed; the preview is rendered in a Web Worker with the same
// pure code the server uses (dungeon-gen.js + dungeon-render.js), so what you
// see is what you get. The room key (dressing, encounters for the party,
// treasure) comes from the server (`dungeon:plan`). Reroll = new seed; the
// seed is shown and can be typed in to get the same dungeon again. "Export PNG"
// renders the full-size image locally; "Create scene" asks the server to build
// the scene (image, grid, walls/doors, vision, fog, journal pins, monsters).

import { SIZES, THEMES, DENSITIES } from './dungeon-gen.js';
import { randomSeed } from './generators-engine.js';

const PREFS = 'rollhaven:dungeon:prefs';
const PREVIEW_MAX = 900; // px on the long side

export function init(ctx) {
  if (!ctx.isGM()) return;
  const { el, ui, socket, api } = ctx;
  ui.stylesheet('/css/modules/dungeon.css');
  const noKeys = ctx.keys?.attr ?? 'data-no-board-keys';

  // ------------------------------------------------------------ worker
  let worker = null;
  let seq = 0;
  const pending = new Map();
  function renderIn(recipe, cellPx) {
    if (!worker) {
      worker = new Worker(new URL('./dungeon-render.js', import.meta.url), { type: 'module' });
      worker.onmessage = (ev) => {
        const p = pending.get(ev.data?.id);
        if (!p) return;
        pending.delete(ev.data.id);
        if (ev.data.error) p.reject(new Error(ev.data.error));
        else p.resolve(ev.data);
      };
      worker.onerror = (ev) => {
        for (const p of pending.values()) p.reject(new Error(ev.message || 'Preview failed'));
        pending.clear();
        worker?.terminate();
        worker = null;
      };
    }
    const id = ++seq;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      worker.postMessage({ id, recipe, cellPx });
    });
  }

  // ------------------------------------------------------------ state
  let prefs = { theme: 'crypt', size: 'medium', density: 'normal', monsters: true, journal: true, light: 'auto' };
  try {
    prefs = { ...prefs, ...JSON.parse(localStorage.getItem(PREFS) || '{}') };
  } catch {
    /* defaults */
  }
  const savePrefs = () => {
    try {
      localStorage.setItem(PREFS, JSON.stringify(prefs));
    } catch {
      /* private mode */
    }
  };

  // Generated scenes have an exact grid: tell grid calibration not to offer detection.
  // map:library (full scene list, GM only) arrives right after the new scene's map:state.
  socket.on('map:library', (lib) => {
    for (const m of lib?.maps ?? []) if (m.dungeon && Date.now() - (m.createdAt ?? 0) < 15 * 60 * 1000) ctx.bus.emit('gridcal:seen', m.id);
  });

  // ------------------------------------------------------------ side panel
  const section = ui.section('scenes', { id: 'dungeon', order: 27, title: 'Dungeon generator' });
  section.append(
    el('p', { class: 'hint dg-hint', text: 'A ready-to-run dungeon in one click: map, walls and doors, vision with remembered fog, numbered room key and monsters.' }),
    el('button', { class: 'btn btn-secondary btn-sm', type: 'button', text: 'Generate a dungeon', onclick: () => open() })
  );

  // ------------------------------------------------------------ window
  const select = (choices, value) => el('select', {}, Object.entries(choices).map(([k, v]) => el('option', { value: k, text: v.label ?? v, selected: k === value })));
  const theme = select(THEMES, prefs.theme);
  const size = select(SIZES, prefs.size);
  const density = select(DENSITIES, prefs.density);
  const seed = el('input', { type: 'text', maxlength: 24, spellcheck: 'false', autocomplete: 'off', value: randomSeed(), 'aria-label': 'Seed', pattern: '[A-Za-z0-9_-]{1,24}' });
  const reroll = el('button', { class: 'btn btn-ghost btn-sm', type: 'button', title: 'New seed (R)', text: '⟳ Reroll', onclick: () => { seed.value = randomSeed(); refresh(); } });
  const level = el('input', { type: 'number', min: 1, max: 20, step: 1, placeholder: 'auto', 'aria-label': 'Party level' });
  const partySize = el('input', { type: 'number', min: 1, max: 8, step: 1, placeholder: 'auto', 'aria-label': 'Party size' });
  const light = el('select', {}, [['auto', 'Lighting: by theme'], ['dark', 'Dark (needs light or darkvision)'], ['bright', 'Lit']].map(([v, t]) => el('option', { value: v, text: t, selected: v === prefs.light })));
  const monsters = el('input', { type: 'checkbox', checked: prefs.monsters !== false });
  const journal = el('input', { type: 'checkbox', checked: prefs.journal !== false });
  const name = el('input', { type: 'text', maxlength: 60, placeholder: 'Scene name (optional)' });

  const canvas = el('canvas', { class: 'dg-canvas', width: 10, height: 10, role: 'img', 'aria-label': 'Dungeon preview' });
  const status = el('div', { class: 'dg-status', role: 'status' });
  const stats = el('div', { class: 'dg-stats' });
  const keyList = el('ol', { class: 'dg-key' });
  const exportBtn = el('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: 'Export PNG', onclick: () => exportPng() });
  const createBtn = el('button', { class: 'btn btn-primary btn-sm', type: 'button', text: 'Create scene', onclick: () => create() });
  const closeBtn = el('button', { class: 'dg-icon-btn', type: 'button', title: 'Close (Esc)', 'aria-label': 'Close dungeon generator', text: '×', onclick: () => close() });

  const form = el('div', { class: 'dg-form' },
    ui.field('Theme', theme),
    ui.field('Size', size),
    ui.field('Density', density),
    el('label', { class: 'field' }, el('span', { class: 'field-label', text: 'Seed' }), el('div', { class: 'dg-seed' }, seed, reroll)),
    el('div', { class: 'dg-row' }, ui.field('Party level', level), ui.field('Party size', partySize)),
    ui.field('Lighting', light),
    el('label', { class: 'check' }, monsters, 'Place SRD monsters (GM layer)'),
    el('label', { class: 'check' }, journal, 'Room key in the journal, with pins'),
    ui.field('Name', name),
    el('div', { class: 'dg-actions' }, createBtn, exportBtn),
    el('p', { class: 'hint', text: 'The new scene is only visible to you until you show it from the Scenes tab. Same seed, same dungeon.' })
  );
  const head = el('header', { class: 'dg-head' }, el('span', { class: 'dg-title', text: 'Dungeon generator' }), closeBtn);
  const body = el('div', { class: 'dg-body' },
    form,
    el('div', { class: 'dg-preview' }, el('div', { class: 'dg-canvas-box' }, canvas, status), stats, keyList)
  );
  const win = el('div', { class: 'dg-win', role: 'dialog', 'aria-label': 'Dungeon generator', hidden: true, [noKeys]: '' }, head, body);
  document.body.append(win);
  win.addEventListener('pointerdown', () => ui.raise(win), true);
  win.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && !ev.defaultPrevented) {
      ev.preventDefault();
      close();
    } else if ((ev.key === 'r' || ev.key === 'R') && !ev.ctrlKey && !ev.metaKey && !ev.altKey && !/^(INPUT|SELECT|TEXTAREA)$/.test(ev.target.tagName)) {
      ev.preventDefault();
      reroll.click();
    }
  });
  dragBy(head, win);

  for (const c of [theme, size, density, light]) c.addEventListener('change', () => { readPrefs(); refresh(); });
  for (const c of [monsters, journal]) c.addEventListener('change', readPrefs);
  let typing = null;
  for (const c of [seed, level, partySize]) c.addEventListener('input', () => { clearTimeout(typing); typing = setTimeout(refresh, 450); });

  function readPrefs() {
    Object.assign(prefs, { theme: theme.value, size: size.value, density: density.value, light: light.value, monsters: monsters.checked, journal: journal.checked });
    savePrefs();
  }

  function open() {
    win.hidden = false;
    ui.raise(win);
    if (!current) refresh();
    seed.focus();
  }
  function close() {
    win.hidden = true;
  }

  // ------------------------------------------------------------ preview
  let current = null; // { recipe, summary, plan, img }
  let ticket = 0;
  const recipeNow = () => ({ seed: seed.value.trim(), theme: theme.value, size: size.value, density: density.value });
  const partyNow = () => ({ level: level.value ? Number(level.value) : undefined, partySize: partySize.value ? Number(partySize.value) : undefined });

  async function refresh() {
    const recipe = recipeNow();
    if (!/^[A-Za-z0-9_-]{1,24}$/.test(recipe.seed)) {
      status.textContent = 'Seed: 1–24 letters, digits, - or _';
      return;
    }
    const mine = ++ticket;
    status.textContent = 'Generating…';
    createBtn.disabled = exportBtn.disabled = true;
    const dims = SIZES[recipe.size];
    const cellPx = Math.max(6, Math.min(24, Math.floor(PREVIEW_MAX / Math.max(dims.cols, dims.rows))));
    try {
      const [img, plan] = await Promise.all([
        renderIn(recipe, cellPx),
        socket.request('dungeon:plan', { recipe, ...partyNow() }),
      ]);
      if (mine !== ticket) return;
      current = { recipe, img, plan };
      draw();
      renderKey();
      status.textContent = '';
      createBtn.disabled = exportBtn.disabled = false;
    } catch (err) {
      if (mine !== ticket) return;
      status.textContent = err.message;
    }
  }

  function draw() {
    const { img, plan } = current;
    canvas.width = img.width;
    canvas.height = img.height;
    const g = canvas.getContext('2d');
    g.putImageData(new ImageData(new Uint8ClampedArray(img.pixels), img.width, img.height), 0, 0);
    // Room numbers (preview only: the scene image has none; the journal pins carry them).
    const C = img.cellPx;
    const r = Math.max(7, C * 0.55);
    g.font = `700 ${Math.round(r * 1.1)}px Cinzel, Georgia, serif`;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    for (const room of plan.rooms) {
      const x = room.cx * C;
      const y = room.cy * C;
      g.beginPath();
      g.arc(x, y, r, 0, Math.PI * 2);
      g.fillStyle = room.encounter ? 'rgba(130, 24, 30, 0.9)' : 'rgba(20, 16, 12, 0.85)';
      g.fill();
      g.lineWidth = Math.max(1.5, C * 0.08);
      g.strokeStyle = '#d4a937';
      g.stroke();
      g.fillStyle = '#f3d77a';
      g.fillText(String(room.n), x, y + 1);
    }
  }

  function renderKey() {
    const { plan } = current;
    const s = plan.summary;
    ui.clear(stats);
    stats.append(
      `${THEMES[s.theme].label} · ${s.cols} × ${s.rows} · ${s.rooms.length} rooms · ${s.doors} doors · ${s.walls} walls · seed `,
      el('code', { text: s.seed }),
      ` · party ${plan.party.size} × level ${plan.party.level}${plan.party.auto && !level.value && !partySize.value ? ' (from sheets)' : ''}`
    );
    ui.clear(keyList);
    for (const r of plan.rooms) {
      const enc = r.encounter
        ? el('div', { class: `dg-enc dg-${r.encounter.difficulty}` }, `${r.encounter.difficulty}: `, r.encounter.groups.map((g) => `${g.count}× ${g.name}`).join(', '), ` (${r.encounter.adjustedXp} XP)`)
        : null;
      keyList.append(el('li', { value: r.n },
        el('strong', { text: r.purpose }),
        el('span', { class: 'dg-exits', text: ` · ${r.exits}` }),
        enc,
        r.loot ? el('div', { class: 'dg-loot', text: `Treasure: ${r.loot.lines[r.loot.lines.length - 1]?.text ?? r.loot.title}` }) : null
      ));
    }
  }

  // ------------------------------------------------------------ export / create
  async function exportPng() {
    if (!current) return;
    exportBtn.disabled = true;
    status.textContent = 'Rendering full size…';
    try {
      const img = await renderIn(current.recipe, undefined);
      const c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      c.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(img.pixels), img.width, img.height), 0, 0);
      const blob = await new Promise((res) => c.toBlob(res, 'image/png'));
      if (!blob) throw new Error('Could not encode the image');
      const a = el('a', { href: URL.createObjectURL(blob), download: `dungeon-${current.recipe.theme}-${current.recipe.seed}.png` });
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
      status.textContent = '';
      ui.toast(`Exported ${img.width} × ${img.height} px (grid ${img.cellPx} px)`, { type: 'success' });
    } catch (err) {
      status.textContent = '';
      ui.toast(err.message, { type: 'error' });
    } finally {
      exportBtn.disabled = false;
    }
  }

  async function create() {
    if (!current) return;
    createBtn.disabled = true;
    createBtn.textContent = 'Building…';
    try {
      const r = await api.post(`/api/rooms/${ctx.room.code}/dungeon/scene`, {
        json: {
          recipe: current.recipe,
          ...partyNow(),
          name: name.value.trim() || undefined,
          monsters: monsters.checked,
          journal: journal.checked,
          light: light.value === 'auto' ? undefined : light.value,
        },
      });
      ui.toast(`"${r.map.name}" is ready: ${r.rooms} rooms, ${r.walls} walls${r.tokens ? `, ${r.tokens} monsters` : ''}. Only you can see it; show it from the Scenes tab.`, { type: 'success', ms: 6000 });
      for (const w of r.warnings ?? []) ui.toast(w, { type: 'error' });
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    } finally {
      createBtn.disabled = false;
      createBtn.textContent = 'Create scene';
    }
  }
}

/** Drag a floating window by its header. */
function dragBy(head, win) {
  head.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0 || ev.target.closest('button, input, select')) return;
    const r = win.getBoundingClientRect();
    const dx = ev.clientX - r.left;
    const dy = ev.clientY - r.top;
    head.setPointerCapture(ev.pointerId);
    const move = (e) => Object.assign(win.style, {
      left: `${Math.min(Math.max(0, e.clientX - dx), window.innerWidth - 80)}px`,
      top: `${Math.min(Math.max(0, e.clientY - dy), window.innerHeight - 40)}px`,
      right: 'auto',
    });
    const up = () => {
      head.removeEventListener('pointermove', move);
      head.removeEventListener('pointerup', up);
      head.removeEventListener('pointercancel', up);
    };
    head.addEventListener('pointermove', move);
    head.addEventListener('pointerup', up);
    head.addEventListener('pointercancel', up);
  });
}
