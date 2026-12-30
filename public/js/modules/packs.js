// Prefabs & content packs (F-051), GM client.
//
// - "Select area": drag a box on the board; everything inside it (tokens with
//   HP/conditions/vision/NPC sheets, walls & doors, drawings, templates,
//   journal pins) is saved as a prefab in your library (account, else this
//   browser: same device token as the map library).
// - Prefab library window: sketches, counts, source attribution; Stamp shows
//   a ghost that follows the pointer: R / Shift+R turn it 90° (60° on hex scenes), Alt places
//   off-grid, click places (Shift+click keeps stamping), Esc cancels. The last
//   stamp can be undone.
// - Content packs: export a curated .rhpack (licence + attribution), import a
//   pack with a preview (licence, SRD notice, items, conflicts) and choose
//   rename / skip / replace per item; the built-in "Roadside Encounters".

import { store } from '../core/store.js';
import { isHex } from './hex-geometry.js';
import { LICENSES, KINDS, KIND_INFO, transformPrefab, placement, countsLabel, packFileName } from './packs-logic.js';

const DEVICE_KEY = 'rollhaven:maplibrary:device'; // shared with the map library: one guest library per browser
const MB = 1024 * 1024;
const fmtBytes = (n) => (n >= MB ? `${(n / MB).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

function deviceToken() {
  try {
    let t = localStorage.getItem(DEVICE_KEY);
    if (!t) {
      const bytes = crypto.getRandomValues(new Uint8Array(32));
      t = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      localStorage.setItem(DEVICE_KEY, t);
    }
    return t;
  } catch {
    return null;
  }
}

export function init(ctx) {
  if (!ctx.isGM()) return;
  const { el, ui, socket, bus, board } = ctx;
  ui.stylesheet('/css/modules/packs.css');
  const noKeys = ctx.keys?.attr ?? 'data-no-board-keys';
  const btn = (text, attrs = {}) => el('button', { type: 'button', class: 'btn btn-secondary btn-sm', text, ...attrs });

  // ------------------------------------------------------------ http
  let csrf = null;
  async function refreshCsrf() {
    try {
      csrf = (await fetch('/api/accounts/me', { credentials: 'same-origin' }).then((r) => r.json()))?.csrf ?? null;
    } catch {
      csrf = null;
    }
  }
  async function call(method, path, { json, form, raw = false } = {}) {
    const headers = {};
    const key = store.getKey(ctx.room.code);
    if (key && path.startsWith('/api/rooms/')) headers['X-Player-Key'] = key;
    const dev = deviceToken();
    if (dev) headers['X-Library-Device'] = dev;
    if (csrf && method !== 'GET') headers['X-CSRF-Token'] = csrf;
    let body;
    if (form) body = form;
    else if (json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(json);
    }
    let res;
    try {
      res = await fetch(path, { method, headers, body, credentials: 'same-origin' });
    } catch {
      throw new Error('Network error');
    }
    if (raw && res.ok) return res;
    const data = await res.json().catch(() => null);
    if (!res.ok || data?.ok === false) throw new Error(data?.error || `Request failed (${res.status})`);
    return data;
  }
  const roomPath = (p) => `/api/rooms/${ctx.room.code}/packs${p}`;
  const grid = () => ctx.state.map?.grid ?? { size: 70, offsetX: 0, offsetY: 0 };
  const download = (blob, name) => {
    const a = el('a', { href: URL.createObjectURL(blob), download: name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  };

  // ------------------------------------------------------------ side panel
  const section = ui.section('scenes', { id: 'packs', order: 27, title: 'Prefabs & packs' });
  section.append(
    el('p', { class: 'hint pk-hint', text: 'Save part of a scene as a reusable prefab, stamp it anywhere, and share content as packs.' }),
    el('div', { class: 'pk-actions' },
      btn('Select area', { title: 'Drag a box over the scene to save it as a prefab', onclick: () => setSelecting(!selecting) }),
      btn('Prefabs', { onclick: () => open('prefabs') }),
      btn('Content packs', { onclick: () => open('packs') }))
  );

  // ------------------------------------------------------------ window
  const tabs = {};
  const title = el('span', { class: 'pk-title', text: 'Prefabs & packs' });
  for (const [id, label] of [['prefabs', 'Prefabs'], ['packs', 'Content packs']]) tabs[id] = el('button', { type: 'button', class: 'pk-tab', text: label, onclick: () => show(id) });
  const closeBtn = el('button', { type: 'button', class: 'pk-icon', text: '×', 'aria-label': 'Close', onclick: () => close() });
  const head = el('header', { class: 'pk-head' }, title, el('nav', { class: 'pk-tabs' }, tabs.prefabs, tabs.packs), closeBtn);
  const body = el('div', { class: 'pk-body' });
  const win = el('div', { class: 'pk-win', role: 'dialog', 'aria-label': 'Prefabs and content packs', hidden: true, [noKeys]: '' }, head, body);
  document.body.append(win);
  win.addEventListener('pointerdown', () => ui.raise(win), true);
  win.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && !ev.defaultPrevented) {
      ev.preventDefault();
      close();
    }
  });
  head.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0 || ev.target.closest('button')) return;
    const r = win.getBoundingClientRect();
    const dx = ev.clientX - r.left;
    const dy = ev.clientY - r.top;
    head.setPointerCapture(ev.pointerId);
    const move = (e) => Object.assign(win.style, { left: `${Math.max(0, e.clientX - dx)}px`, top: `${Math.max(0, e.clientY - dy)}px`, right: 'auto' });
    const up = () => head.removeEventListener('pointermove', move);
    head.addEventListener('pointermove', move);
    head.addEventListener('pointerup', up, { once: true });
  });
  let pane = 'prefabs';
  let packView = 'home'; // home | export | preview | report
  function open(which) {
    win.hidden = false;
    ui.raise(win);
    show(which);
  }
  function close() {
    win.hidden = true;
  }
  async function show(which) {
    pane = which;
    for (const [id, b] of Object.entries(tabs)) b.setAttribute('aria-pressed', String(id === which));
    if (which === 'prefabs') await loadLibrary();
    else {
      packView = 'home';
      renderPacks();
    }
  }

  // ------------------------------------------------------------ library
  let lib = { owner: null, items: [], usage: null, deviceItems: 0 };
  const filter = { q: '' };
  async function loadLibrary() {
    await refreshCsrf();
    try {
      lib = await call('GET', '/api/packs/prefabs');
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    }
    if (pane === 'prefabs') renderLibrary();
  }

  /** Draw a prefab sketch into a canvas, fitted. */
  function drawSketch(canvas, sk) {
    const g = canvas.getContext('2d');
    const w = canvas.width;
    const h = canvas.height;
    g.clearRect(0, 0, w, h);
    const bw = sk.bounds.x2 - sk.bounds.x1 || 1;
    const bh = sk.bounds.y2 - sk.bounds.y1 || 1;
    const k = Math.min((w - 12) / bw, (h - 12) / bh);
    g.save();
    g.translate(w / 2 - ((sk.bounds.x1 + sk.bounds.x2) / 2) * k, h / 2 - ((sk.bounds.y1 + sk.bounds.y2) / 2) * k);
    g.scale(k, k);
    paintSketch(g, sk, 1 / k, 1);
    g.restore();
  }

  /** Shared painter for thumbnails and the stamp ghost (`px` = one screen pixel in world units). */
  function paintSketch(g, sk, px, alpha) {
    g.globalAlpha = alpha;
    for (const d of sk.drawings) {
      g.strokeStyle = g.fillStyle = d.color;
      g.lineWidth = Math.max(px, d.width);
      const p = d.pts;
      g.beginPath();
      if (d.kind === 'rect') g.rect(Math.min(p[0], p[2]), Math.min(p[1], p[3]), Math.abs(p[2] - p[0]), Math.abs(p[3] - p[1]));
      else if (d.kind === 'ellipse') g.ellipse((p[0] + p[2]) / 2, (p[1] + p[3]) / 2, Math.abs(p[2] - p[0]) / 2 || 1, Math.abs(p[3] - p[1]) / 2 || 1, 0, 0, Math.PI * 2);
      else if (d.kind === 'text') {
        g.font = `${d.size ?? 20}px system-ui, sans-serif`;
        g.fillText(d.text ?? '', p[0], p[1] + (d.size ?? 20));
        continue;
      } else {
        g.moveTo(p[0], p[1]);
        for (let i = 2; i < p.length; i += 2) g.lineTo(p[i], p[i + 1]);
      }
      if (d.fill) g.fill();
      else g.stroke();
    }
    for (const t of sk.templates) {
      g.fillStyle = t.color;
      g.globalAlpha = alpha * 0.35;
      g.beginPath();
      g.arc(t.x, t.y, ((t.size ?? 5) / 5) * (sk.cell ?? 70), 0, Math.PI * 2);
      g.fill();
      g.globalAlpha = alpha;
    }
    g.lineCap = 'round';
    for (const w of sk.walls) {
      g.strokeStyle = w.t === 'door' || w.t === 'secret' ? '#e0a040' : w.t === 'window' ? '#7fb3e0' : '#f3d77a';
      g.lineWidth = 4 * px;
      g.beginPath();
      g.moveTo(w.x1, w.y1);
      g.lineTo(w.x2, w.y2);
      g.stroke();
    }
    for (const t of sk.tokens) {
      const r = ((t.size ?? 1) * (sk.cell ?? 70)) / 2;
      g.beginPath();
      g.arc(t.x, t.y, r * 0.9, 0, Math.PI * 2);
      g.fillStyle = t.color;
      g.fill();
      g.lineWidth = 2 * px;
      g.strokeStyle = t.layer === 'gm' ? '#6f7de0' : '#f3d77a';
      g.stroke();
    }
    for (const p of sk.pins) {
      g.fillStyle = '#d0434a';
      g.beginPath();
      g.arc(p.x, p.y, 6 * px, 0, Math.PI * 2);
      g.fill();
    }
    g.globalAlpha = 1;
  }

  let editing = null;
  let armed = null;
  function renderLibrary() {
    ui.clear(body);
    const owner = lib.owner;
    if (owner?.kind === 'device') body.append(el('p', { class: 'pk-banner', text: 'Not signed in: prefabs are kept in this browser. Sign in to keep them on every device.' }));
    if (owner?.kind === 'account' && lib.deviceItems > 0) {
      body.append(el('p', { class: 'pk-banner' }, `${lib.deviceItems} prefab(s) were saved in this browser before you signed in. `,
        btn('Move to my account', { onclick: async () => {
          try {
            await call('POST', '/api/packs/claim-device', { json: {} });
            loadLibrary();
          } catch (err) {
            ui.toast(err.message, { type: 'error' });
          }
        } })));
    }
    const search = el('input', { type: 'search', class: 'pk-search', placeholder: 'Search prefabs, folders, tags…', value: filter.q });
    search.addEventListener('input', () => {
      filter.q = search.value;
      renderList();
    });
    const usage = lib.usage ? el('span', { class: 'pk-usage', text: `${lib.usage.items}/${lib.usage.maxItems} prefabs · ${fmtBytes(lib.usage.bytes)} of ${fmtBytes(lib.usage.quota)}` }) : null;
    const listHost = el('ul', { class: 'pk-grid' });
    body.append(el('div', { class: 'pk-toolbar' }, search, btn('Select area…', { onclick: () => setSelecting(true) }), usage), listHost);
    function renderList() {
      ui.clear(listHost);
      const q = filter.q.trim().toLowerCase();
      const items = lib.items.filter((i) => !q || `${i.name} ${i.folder} ${i.tags.join(' ')}`.toLowerCase().includes(q));
      if (!items.length) {
        listHost.append(el('li', { class: 'pk-empty', text: lib.items.length ? 'No prefab matches.' : 'No prefabs yet. Use "Select area" on a scene, or import the Roadside Encounters starter pack.' }));
        return;
      }
      for (const it of items) listHost.append(card(it));
    }
    renderList();
    search.focus();
  }

  function card(it) {
    const canvas = el('canvas', { class: 'pk-sketch', width: 240, height: 150 });
    drawSketch(canvas, it.sketch);
    const li = el('li', { class: 'pk-card' }, canvas,
      el('div', { class: 'pk-card-body' },
        el('strong', { class: 'pk-name', text: it.name, title: it.name }),
        el('span', { class: 'pk-meta', text: [it.folder, countsLabel(it.counts)].filter(Boolean).join(' · ') }),
        it.tags.length ? el('span', { class: 'pk-meta', text: it.tags.map((t) => `#${t}`).join(' ') }) : null,
        it.source ? el('span', { class: 'pk-source', text: `From "${it.source.title}" by ${it.source.author} (${it.source.license})` }) : null,
        it.notes ? el('p', { class: 'pk-notes', text: it.notes }) : null));
    if (editing === it.id) {
      const name = el('input', { type: 'text', value: it.name, maxlength: 60 });
      const folder = el('input', { type: 'text', value: it.folder, maxlength: 40 });
      const tags = el('input', { type: 'text', value: it.tags.join(', ') });
      const notes = el('textarea', { rows: 3, maxlength: 2000 }, it.notes);
      li.append(el('form', { class: 'pk-form', onsubmit: async (ev) => {
        ev.preventDefault();
        try {
          await call('PATCH', `/api/packs/prefabs/${it.id}`, { json: { name: name.value, folder: folder.value, tags: tags.value, notes: notes.value } });
          editing = null;
          loadLibrary();
        } catch (err) {
          ui.toast(err.message, { type: 'error' });
        }
      } }, ui.field('Name', name), ui.field('Folder', folder), ui.field('Tags', tags, 'Comma separated'), ui.field('Notes', notes),
      el('div', { class: 'pk-row' }, el('button', { type: 'submit', class: 'btn btn-primary btn-sm', text: 'Save' }), btn('Cancel', { onclick: () => { editing = null; renderLibrary(); } }))));
    } else {
      li.append(el('div', { class: 'pk-row pk-card-actions' },
        el('button', { type: 'button', class: 'btn btn-primary btn-sm', text: 'Stamp', title: 'Place it on the scene you are looking at', onclick: () => startStamp(it) }),
        btn('Edit', { onclick: () => { editing = it.id; renderLibrary(); } }),
        btn(armed === it.id ? 'Really delete?' : 'Delete', { class: `btn btn-sm ${armed === it.id ? 'btn-danger' : 'btn-ghost'}`, onclick: async () => {
          if (armed !== it.id) {
            armed = it.id;
            renderLibrary();
            setTimeout(() => { if (armed === it.id) { armed = null; if (pane === 'prefabs' && !win.hidden) renderLibrary(); } }, 4000);
            return;
          }
          armed = null;
          try {
            await call('DELETE', `/api/packs/prefabs/${it.id}`);
            loadLibrary();
          } catch (err) {
            ui.toast(err.message, { type: 'error' });
          }
        } })));
    }
    return li;
  }

  // ------------------------------------------------------------ select area
  let selecting = false;
  let selRect = null; // { x1, y1, x2, y2 } in world px while dragging / saving
  const pickBanner = el('div', { class: 'pk-banner-float', hidden: true, [noKeys]: '' });
  document.getElementById('board')?.append(pickBanner);
  function setSelecting(on) {
    if (on === selecting) return;
    selecting = on;
    if (on) {
      if (stamping) stopStamp();
      bus.emit('board:tool', { id: 'packs-select', active: true });
      ui.clear(pickBanner).append(el('span', { text: 'Drag a box over what you want to save as a prefab. ' }), btn('Cancel', { onclick: () => setSelecting(false) }));
      pickBanner.hidden = false;
      board.setCursor?.('crosshair');
    } else {
      pickBanner.hidden = true;
      selRect = null;
      board.setCursor?.('');
      bus.emit('board:tool', { id: 'packs-select', active: false });
    }
    board.requestRender('packs-select');
  }
  bus.on('board:tool', (t) => {
    if (!t?.active) return;
    if (t.id !== 'packs-select') setSelecting(false);
    if (t.id !== 'packs-stamp') stopStamp();
  });
  const normRect = (r) => ({ x: Math.min(r.x1, r.x2), y: Math.min(r.y1, r.y2), w: Math.abs(r.x2 - r.x1), h: Math.abs(r.y2 - r.y1) });

  board.addLayer({
    id: 'packs-select',
    z: 86,
    pointerDown(e) {
      if (!selecting || e.button !== 0) return null;
      selRect = { x1: e.x, y1: e.y, x2: e.x, y2: e.y };
      return {
        move(m) {
          selRect.x2 = m.x;
          selRect.y2 = m.y;
          board.requestRender('packs-select');
        },
        end() {
          const r = normRect(selRect);
          const minPx = 8 / (board.view.scale || 1);
          if (r.w < minPx || r.h < minPx) {
            selRect = null;
            board.requestRender('packs-select');
            return;
          }
          openSave(r);
        },
        cancel() {
          selRect = null;
          board.requestRender('packs-select');
        },
      };
    },
    draw(g, b) {
      if (!selRect) return;
      const r = normRect(selRect);
      const s = b.view.scale || 1;
      g.save();
      g.fillStyle = 'rgba(212, 169, 55, 0.12)';
      g.fillRect(r.x, r.y, r.w, r.h);
      g.setLineDash([8 / s, 5 / s]);
      g.lineWidth = 2 / s;
      g.strokeStyle = '#f3d77a';
      g.strokeRect(r.x, r.y, r.w, r.h);
      g.restore();
    },
  });

  // Save dialog for a selection: counts update as the include boxes change.
  const saveBox = el('div', { class: 'pk-save', hidden: true, role: 'dialog', 'aria-label': 'Save prefab', [noKeys]: '' });
  document.body.append(saveBox);
  saveBox.addEventListener('pointerdown', () => ui.raise(saveBox), true);
  saveBox.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      closeSave();
    }
  });
  function closeSave() {
    saveBox.hidden = true;
    setSelecting(false);
  }
  async function openSave(rect) {
    await refreshCsrf();
    const include = { tokens: true, walls: true, drawings: true, templates: true, pins: true };
    const name = el('input', { type: 'text', maxlength: 60, placeholder: 'e.g. Goblin ambush camp', required: true });
    const folder = el('input', { type: 'text', maxlength: 40 });
    const tags = el('input', { type: 'text', placeholder: 'goblins, forest' });
    const notes = el('textarea', { rows: 2, maxlength: 2000 });
    const counts = el('p', { class: 'pk-meta', text: 'Counting…' });
    const sketch = el('canvas', { class: 'pk-sketch', width: 260, height: 150 });
    const boxes = el('fieldset', { class: 'pk-include' }, el('legend', { text: 'Include' }));
    const refresh = async () => {
      try {
        const res = await call('POST', roomPath('/prefabs/preview'), { json: { rect, include } });
        counts.textContent = countsLabel(res.counts);
        drawSketch(sketch, res.sketch);
      } catch (err) {
        counts.textContent = err.message;
      }
    };
    for (const [k, label] of [['tokens', 'Tokens (HP, conditions, vision, NPC sheets)'], ['walls', 'Walls & doors'], ['drawings', 'Drawings'], ['templates', 'Templates'], ['pins', 'Journal pins (with their entries)']]) {
      const cb = el('input', { type: 'checkbox', checked: true, onchange: () => { include[k] = cb.checked; refresh(); } });
      boxes.append(el('label', { class: 'pk-check' }, cb, ` ${label}`));
    }
    ui.clear(saveBox).append(
      el('h3', { class: 'pk-title', text: 'Save as prefab' }), sketch, counts, boxes,
      el('form', { class: 'pk-form', onsubmit: async (ev) => {
        ev.preventDefault();
        try {
          const res = await call('POST', roomPath('/prefabs'), { json: { rect, include, name: name.value, folder: folder.value, tags: tags.value, notes: notes.value } });
          ui.toast(`Saved prefab "${res.item.name}" (${countsLabel(res.item.counts)})`, { type: 'success' });
          for (const w of res.warnings ?? []) ui.toast(w, { type: 'error', ms: 5000 });
          closeSave();
          if (!win.hidden && pane === 'prefabs') loadLibrary();
        } catch (err) {
          ui.toast(err.message, { type: 'error' });
        }
      } }, ui.field('Name', name), ui.field('Folder', folder), ui.field('Tags', tags, 'Comma separated'), ui.field('Notes', notes),
      el('div', { class: 'pk-row' }, el('button', { type: 'submit', class: 'btn btn-primary btn-sm', text: 'Save prefab' }), btn('Cancel', { onclick: () => closeSave() })))
    );
    saveBox.hidden = false;
    ui.raise(saveBox);
    name.focus();
    refresh();
  }

  // ------------------------------------------------------------ stamp
  let stamping = null; // library item
  let rot = 0;
  let hover = null;
  let altKey = false;
  const stampBanner = el('div', { class: 'pk-banner-float', hidden: true, [noKeys]: '' });
  document.getElementById('board')?.append(stampBanner);
  function renderStampBanner() {
    if (!stamping) return;
    ui.clear(stampBanner).append(
      el('span', { text: 'Stamping ' }), el('strong', { text: stamping.name }),
      el('span', { class: 'pk-meta', text: ` · ${rot * rotDeg()}° · click to place (Shift: keep going, Alt: off-grid) ` }),
      btn('⟲', { title: 'Turn left (Shift+R)', 'aria-label': 'Turn left', onclick: () => turn(-1) }),
      btn('⟳', { title: 'Turn right (R)', 'aria-label': 'Turn right', onclick: () => turn(1) }),
      btn('Cancel', { onclick: () => stopStamp() })
    );
  }
  function startStamp(item) {
    setSelecting(false);
    close(); // the board must be free to click; the window reopens from the side panel
    board.canvas.focus({ preventScroll: true }); // R / Esc must reach the board (the window's button had focus)
    stamping = item;
    rot = 0;
    bus.emit('board:tool', { id: 'packs-stamp', active: true });
    stampBanner.hidden = false;
    renderStampBanner();
    board.setCursor?.('copy');
    if (!ctx.state.map?.active) ui.toast('Tip: open a scene first; prefabs land on the scene you are looking at.', { ms: 4000 });
    board.requestRender('packs-stamp');
  }
  function stopStamp() {
    if (!stamping) return;
    stamping = null;
    hover = null;
    stampBanner.hidden = true;
    board.setCursor?.('');
    bus.emit('board:tool', { id: 'packs-stamp', active: false });
    board.requestRender('packs-stamp');
  }
  // Hex scenes turn in 60° steps (F-035), the rest in quarter turns.
  const rotDeg = () => (isHex(grid()) ? 60 : 90);
  function turn(d) {
    const n = 360 / rotDeg();
    rot = (((rot + d) % n) + n) % n;
    renderStampBanner();
    board.requestRender('packs-stamp');
  }
  window.addEventListener('keydown', (ev) => {
    if (!stamping && !selecting) return;
    if (!ctx.keys.isBoardShortcutAllowed(ev)) return;
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      stopStamp();
      setSelecting(false);
    } else if (stamping && (ev.key === 'r' || ev.key === 'R') && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      turn(ev.shiftKey ? -1 : 1);
    }
  }, { capture: true });
  board.canvas.addEventListener('pointermove', (ev) => {
    if (!stamping) return;
    const r = board.canvas.getBoundingClientRect();
    hover = board.toWorld(ev.clientX - r.left, ev.clientY - r.top);
    altKey = ev.altKey;
    board.requestRender('packs-stamp');
  });
  board.canvas.addEventListener('pointerleave', (ev) => {
    if (!stamping || ev.pointerType === 'touch') return; // touch keeps the ghost where it was tapped
    hover = null;
    board.requestRender('packs-stamp');
  });

  let lastStamp = null; // { created, name }
  async function placeAt(p, { keep = false, offGrid = false } = {}) {
    const item = stamping;
    if (!keep) stopStamp();
    try {
      const res = await call('POST', roomPath(`/prefabs/${item.id}/stamp`), { json: { x: p.x, y: p.y, rot, snap: !offGrid } });
      lastStamp = { created: res.created, mapId: res.mapId, name: item.name };
      const n = Object.values(res.created).reduce((a, l) => a + l.length, 0);
      ui.toast(`Stamped "${item.name}" (${n} objects). Use "Undo stamp" in the Scenes tab to remove it.`, { type: 'success', ms: 5000 });
      for (const w of res.warnings.slice(0, 3)) ui.toast(w, { type: 'error', ms: 6000 });
      renderUndo();
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    }
  }

  // Undo the last stamp with the owning modules' own remove events (sockets are rate limited, so pace them).
  const undoRow = el('div', { class: 'pk-actions', hidden: true });
  section.append(undoRow);
  function renderUndo() {
    ui.clear(undoRow);
    undoRow.hidden = !lastStamp;
    if (lastStamp) undoRow.append(btn(`Undo stamp: ${lastStamp.name}`, { onclick: () => undoStamp() }));
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function paced(event, data) {
    for (let i = 0; i < 6; i++) {
      try {
        return await socket.request(event, data);
      } catch (err) {
        if (!/too fast|slow down/i.test(err.message)) throw err;
        await sleep(400 + i * 300);
      }
    }
    return null;
  }
  async function undoStamp() {
    const s = lastStamp;
    if (!s) return;
    lastStamp = null;
    renderUndo();
    const c = s.created;
    const errors = [];
    const run = async (fn) => {
      try {
        await fn();
      } catch (err) {
        errors.push(err.message);
      }
    };
    for (const id of c.pins) await run(() => paced('journal:pin:remove', { id }));
    for (const id of c.entries) await run(() => paced('journal:remove', { id }));
    for (const id of c.tokens) await run(() => paced('token:remove', { id }));
    for (const id of c.sheets) await paced('sheets:remove', { id }).catch(() => null); // auto NPC sheets already went with their token
    for (const id of c.templates) await run(() => paced('measure:template:remove', { id }));
    for (let i = 0; i < c.drawings.length; i += 100) await run(() => paced('draw:remove', { ids: c.drawings.slice(i, i + 100) }));
    for (let i = 0; i < c.walls.length; i += 500) await run(() => paced('lighting:walls:remove', { mapId: s.mapId, ids: c.walls.slice(i, i + 500) }));
    ui.toast(errors.length ? `Stamp partly undone (${errors[0]})` : `Removed "${s.name}"`, { type: errors.length ? 'error' : 'success' });
  }

  board.addLayer({
    id: 'packs-stamp',
    z: 94, // tool overlays: wall tool 88, encounter deploy 95, cinematic 96
    pointerDown(e) {
      if (!stamping || e.button !== 0) return null;
      e.event.preventDefault?.();
      if (e.event.pointerType === 'touch' && (!hover || Math.hypot(hover.x - e.x, hover.y - e.y) * (board.view.scale || 1) > 30)) {
        // Touch has no hover: the first tap shows the ghost there, a second tap on it places it.
        hover = { x: e.x, y: e.y };
        board.requestRender('packs-stamp');
        return {};
      }
      placeAt({ x: e.x, y: e.y }, { keep: e.event.shiftKey, offGrid: e.event.altKey });
      return {};
    },
    draw(g, b) {
      if (!stamping || !hover) return;
      const s = b.view.scale || 1;
      const place = placement(stamping.sketch, { x: hover.x, y: hover.y, rot, grid: grid(), snap: !altKey });
      const t = transformPrefab(stamping.sketch, place);
      const sk = { ...t, cell: (stamping.sketch.cell ?? 70) * place.scale, pins: t.pins, drawings: t.drawings };
      g.save();
      paintSketch(g, sk, 1 / s, 0.55);
      g.strokeStyle = '#f3d77a';
      g.lineWidth = 1.5 / s;
      g.setLineDash([5 / s, 4 / s]);
      g.beginPath();
      g.arc(place.x, place.y, 8 / s, 0, Math.PI * 2);
      g.moveTo(place.x - 14 / s, place.y);
      g.lineTo(place.x + 14 / s, place.y);
      g.moveTo(place.x, place.y - 14 / s);
      g.lineTo(place.x, place.y + 14 / s);
      g.stroke();
      g.restore();
    },
  });

  // ------------------------------------------------------------ packs pane
  let sources = null;
  let pending = null; // { file | starter, preview, choices }
  const exportState = { meta: { title: '', version: '1.0.0', author: ctx.me?.name ?? '', license: 'CC-BY-4.0', attribution: '', description: '', srd: false }, select: {} };

  function renderPacks() {
    if (pane !== 'packs' || win.hidden) return;
    ui.clear(body);
    if (packView === 'export') return renderExport();
    if (packView === 'preview') return renderPreview();
    if (packView === 'report') return renderReport();
    const file = el('input', { type: 'file', accept: '.rhpack,.rollhaven-pack,.zip,application/zip', class: 'pk-file' });
    file.addEventListener('change', () => file.files[0] && inspect({ file: file.files[0] }));
    body.append(
      el('section', { class: 'pk-panel' },
        el('h3', { class: 'pk-h', text: 'Import a pack' }),
        el('p', { class: 'hint', text: 'Choose a .rhpack file. You will see its licence and everything inside before anything is added.' }),
        file),
      el('section', { class: 'pk-panel' },
        el('h3', { class: 'pk-h', text: 'Export a pack' }),
        el('p', { class: 'hint', text: 'Bundle homebrew monsters, encounters, journal entries, handouts and generator favourites from this table, plus prefabs and maps from your library.' }),
        el('button', { type: 'button', class: 'btn btn-primary btn-sm', text: 'Create a pack…', onclick: () => { packView = 'export'; loadSources(); } })),
      el('section', { class: 'pk-panel' },
        el('h3', { class: 'pk-h', text: 'Starter packs' }),
        el('div', { class: 'pk-starter' },
          el('strong', { text: 'Roadside Encounters' }), el('span', { class: 'pk-meta', text: ' v1.0.0 · by the Rollhaven team · CC BY 4.0 · SRD 5.1 monsters' }),
          el('p', { class: 'pk-notes', text: 'Goblin ambush camp, bandit toll bridge, wolf den and an overturned merchant wagon as prefabs, matching encounters, a homebrew Bramble Hound, GM notes, a wanted poster and the King\'s Road map.' }),
          el('div', { class: 'pk-row' },
            el('button', { type: 'button', class: 'btn btn-primary btn-sm', text: 'Preview & import', onclick: () => inspect({ starter: 'roadside' }) }),
            btn('Download .rhpack', { onclick: async () => {
              try {
                const res = await call('GET', '/api/packs/starters/roadside/download', { raw: true });
                download(await res.blob(), packFileName('Roadside Encounters', '1.0.0'));
              } catch (err) {
                ui.toast(err.message, { type: 'error' });
              }
            } }))))
    );
  }

  async function loadSources() {
    await refreshCsrf();
    try {
      sources = await call('GET', roomPath('/sources'));
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
      packView = 'home';
    }
    renderPacks();
  }

  function renderExport() {
    const m = exportState.meta;
    const input = (k, attrs = {}) => {
      const i = el('input', { type: 'text', value: m[k] ?? '', ...attrs });
      i.addEventListener('input', () => (m[k] = i.value));
      return i;
    };
    const area = (k, rows) => {
      const t = el('textarea', { rows }, m[k] ?? '');
      t.addEventListener('input', () => (m[k] = t.value));
      return t;
    };
    const lic = el('select', {}, ...LICENSES.map((l) => el('option', { value: l.id, text: l.label, selected: l.id === m.license })));
    lic.addEventListener('change', () => (m.license = lic.value));
    const srd = el('input', { type: 'checkbox', checked: m.srd, onchange: () => (m.srd = srd.checked) });
    const lists = el('div', { class: 'pk-kinds' });
    for (const kind of [...KINDS].reverse()) {
      const items = sources?.kinds?.[kind] ?? [];
      const sel = (exportState.select[kind] ??= new Set());
      const fs = el('fieldset', { class: 'pk-kind' }, el('legend', { text: `${KIND_INFO[kind].label} (${KIND_INFO[kind].dest === 'library' ? 'your library' : 'this table'})` }));
      if (!items.length) fs.append(el('p', { class: 'pk-empty', text: kind === 'prefabs' && !sources?.owner ? 'No library on this device.' : 'Nothing here yet.' }));
      for (const it of items) {
        const cb = el('input', { type: 'checkbox', checked: sel.has(it.id), onchange: () => (cb.checked ? sel.add(it.id) : sel.delete(it.id)) });
        fs.append(el('label', { class: 'pk-check' }, cb, ` ${it.name}`, it.info ? el('span', { class: 'pk-meta', text: ` — ${it.info}` }) : null));
      }
      lists.append(fs);
    }
    body.append(
      el('div', { class: 'pk-row' }, btn('← Back', { onclick: () => { packView = 'home'; renderPacks(); } }), el('h3', { class: 'pk-h', text: 'Create a pack' })),
      el('div', { class: 'pk-form pk-two' },
        ui.field('Title', input('title', { maxlength: 80, placeholder: 'Swamp adventures' })),
        ui.field('Version', input('version', { maxlength: 20 })),
        ui.field('Author', input('author', { maxlength: 80 })),
        ui.field('Licence', lic),
        ui.field('Attribution', area('attribution', 2), 'How others should credit you (shown on import).'),
        ui.field('Description', area('description', 2)),
        el('label', { class: 'pk-check' }, srd, ' Contains SRD 5.1 material (adds the SRD attribution; set automatically for SRD monsters)')),
      el('p', { class: 'hint', text: 'Encounters bring their homebrew monsters along. Player notes, fog presets, player names and keys are never included.' }),
      lists,
      el('div', { class: 'pk-row' }, el('button', { type: 'button', class: 'btn btn-primary btn-sm', text: 'Download pack', onclick: () => doExport() }))
    );
  }

  async function doExport() {
    const select = Object.fromEntries(Object.entries(exportState.select).map(([k, s]) => [k, [...s]]).filter(([, l]) => l.length));
    if (!exportState.meta.title.trim()) return ui.toast('Give the pack a title', { type: 'error' });
    if (!Object.keys(select).length) return ui.toast('Choose at least one thing to put in the pack', { type: 'error' });
    try {
      const res = await call('POST', roomPath('/export'), { json: { meta: exportState.meta, select }, raw: true });
      download(await res.blob(), packFileName(exportState.meta.title, exportState.meta.version));
      ui.toast('Pack exported', { type: 'success' });
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    }
  }

  async function inspect(src) {
    await refreshCsrf();
    const form = new FormData();
    if (src.file) form.append('file', src.file);
    else form.append('starter', src.starter);
    try {
      const preview = await call('POST', roomPath('/inspect'), { form });
      const choices = {};
      for (const [kind, k] of Object.entries(preview.kinds)) {
        choices[kind] = {};
        for (const it of k.items) choices[kind][it.key] = { on: k.available, resolve: 'rename' };
      }
      pending = { src, preview, choices };
      packView = 'preview';
      renderPacks();
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    }
  }

  function renderPreview() {
    const { preview, choices } = pending;
    const m = preview.manifest;
    body.append(
      el('div', { class: 'pk-row' }, btn('← Back', { onclick: () => { pending = null; packView = 'home'; renderPacks(); } }), el('h3', { class: 'pk-h', text: `${m.title} v${m.version}` })),
      el('div', { class: 'pk-licence' },
        el('p', {}, el('strong', { text: 'Author: ' }), m.author),
        el('p', {}, el('strong', { text: 'Licence: ' }), m.licenseUrl ? el('a', { href: m.licenseUrl, target: '_blank', rel: 'noopener noreferrer', text: m.licenseLabel }) : m.licenseLabel),
        m.attribution ? el('p', {}, el('strong', { text: 'Attribution: ' }), m.attribution) : null,
        m.description ? el('p', { class: 'pk-notes', text: m.description }) : null,
        m.srd ? el('p', { class: 'pk-srd', text: m.srdAttribution }) : null,
        m.license === 'personal' ? el('p', { class: 'pk-warn', text: 'Personal use only: do not share this content further.' }) : null)
    );
    for (const w of preview.warnings.slice(0, 8)) body.append(el('p', { class: 'pk-warn', text: w }));
    const all = el('select', {}, ...['rename', 'skip', 'replace'].map((r) => el('option', { value: r, text: `Same name: ${r} all` })));
    all.addEventListener('change', () => {
      for (const k of Object.values(choices)) for (const c of Object.values(k)) c.resolve = all.value;
      ui.clear(body);
      renderPreview();
    });
    body.append(el('div', { class: 'pk-row' }, all));
    for (const kind of KINDS) {
      const k = preview.kinds[kind];
      if (!k) continue;
      const fs = el('fieldset', { class: 'pk-kind' }, el('legend', { text: `${KIND_INFO[kind].label} → ${k.dest === 'library' ? 'your library' : 'this table'}` }));
      if (!k.available) fs.append(el('p', { class: 'pk-warn', text: k.dest === 'library' ? 'No library available: sign in or allow this browser\'s storage.' : 'Not available on this server.' }));
      for (const it of k.items) {
        const c = choices[kind][it.key];
        const cb = el('input', { type: 'checkbox', checked: c.on, disabled: !k.available, onchange: () => (c.on = cb.checked) });
        const row = el('div', { class: 'pk-item' }, el('label', { class: 'pk-check' }, cb, ` ${it.name}`, it.info ? el('span', { class: 'pk-meta', text: ` — ${it.info}` }) : null));
        if (it.conflict) {
          const sel = el('select', { class: 'pk-resolve', 'aria-label': `If "${it.name}" exists` }, ...[['rename', 'Keep both (rename)'], ['skip', 'Skip (keep mine)'], ['replace', 'Replace mine']].map(([v, t]) => el('option', { value: v, text: t, selected: c.resolve === v })));
          sel.addEventListener('change', () => (c.resolve = sel.value));
          row.append(el('span', { class: 'pk-conflict', text: 'exists' }), sel);
        }
        fs.append(row);
      }
      body.append(fs);
    }
    body.append(el('div', { class: 'pk-row' }, el('button', { type: 'button', class: 'btn btn-primary btn-sm', text: 'Import selected', onclick: () => doImport() })));
  }

  async function doImport() {
    const { src, choices } = pending;
    const plan = { select: {}, resolve: {} };
    for (const [kind, items] of Object.entries(choices)) {
      plan.select[kind] = Object.entries(items).filter(([, c]) => c.on).map(([key]) => key);
      plan.resolve[kind] = Object.fromEntries(Object.entries(items).map(([key, c]) => [key, c.resolve]));
    }
    const form = new FormData();
    if (src.file) form.append('file', src.file);
    else form.append('starter', src.starter);
    form.append('plan', JSON.stringify(plan));
    try {
      await refreshCsrf();
      const res = await call('POST', roomPath('/import'), { form });
      pending = { ...pending, result: res };
      packView = 'report';
      renderPacks();
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    }
  }

  function renderReport() {
    const { result } = pending;
    const lines = [];
    for (const kind of KINDS) {
      const r = result.report[kind];
      if (!r) continue;
      const parts = Object.entries(r).filter(([, n]) => n).map(([k, n]) => `${n} ${k}`);
      if (parts.length) lines.push(el('li', { text: `${KIND_INFO[kind].label}: ${parts.join(', ')}` }));
    }
    body.append(
      el('h3', { class: 'pk-h', text: `Imported "${result.manifest.title}"` }),
      el('ul', { class: 'pk-report' }, ...lines),
      ...result.warnings.slice(0, 12).map((w) => el('p', { class: 'pk-warn', text: w })),
      el('p', { class: 'pk-srd', text: `Credit: ${result.manifest.attribution || result.manifest.author}` }),
      el('div', { class: 'pk-row' }, btn('Open prefabs', { onclick: () => show('prefabs') }), btn('Done', { onclick: () => { pending = null; packView = 'home'; renderPacks(); } }))
    );
  }

  bus.on('map:changed', () => stamping && board.requestRender('packs-stamp'));
}
