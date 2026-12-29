// Map library (F-020), GM client. A personal, cross-room library of maps:
// save any scene (image, grid, walls, optional fog and tokens), browse with
// thumbnails, folders, tags and search, and "Use in this room" to create a new
// scene that only this GM sees until they show it. Five starter maps are
// always there.
//
// Identity: the signed-in account (cookie + X-CSRF-Token from /api/accounts/me),
// else a per-device library keyed by a random token in localStorage
// (X-Library-Device). Library files are fetched with those headers and shown
// as blob: URLs, since only the owner may load them.

import { store } from '../core/store.js';

const DEVICE_KEY = 'rollhaven:maplibrary:device';
const THUMB_W = 320;
const MB = 1024 * 1024;

function deviceToken({ create = true } = {}) {
  try {
    let t = localStorage.getItem(DEVICE_KEY);
    if (!t && create) {
      const bytes = crypto.getRandomValues(new Uint8Array(32));
      t = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      localStorage.setItem(DEVICE_KEY, t);
    }
    return t;
  } catch {
    return null;
  }
}

const fmtBytes = (n) => (n >= MB ? `${(n / MB).toFixed(n >= 10 * MB ? 0 : 1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

export function init(ctx) {
  if (!ctx.isGM()) return;
  const { el, ui, socket, bus } = ctx;
  ui.stylesheet('/css/modules/maplibrary.css');
  const noKeys = ctx.keys?.attr ?? 'data-no-board-keys';

  // ------------------------------------------------------------ http
  let csrf = null;
  async function call(method, path, { json, form } = {}) {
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
    const data = await res.json().catch(() => null);
    if (!res.ok || data?.ok === false) throw Object.assign(new Error(data?.error || `Request failed (${res.status})`), { status: res.status });
    return data;
  }
  async function refreshCsrf() {
    try {
      const me = await fetch('/api/accounts/me', { credentials: 'same-origin' }).then((r) => r.json());
      csrf = me?.csrf ?? null;
    } catch {
      csrf = null;
    }
  }

  // Thumbnails / originals need the owner headers: fetch -> blob: URL (cached per item).
  const blobUrls = new Map();
  async function imageUrl(id, kind) {
    const k = `${id}:${kind}`;
    if (!blobUrls.has(k)) {
      blobUrls.set(k, (async () => {
        const headers = {};
        const dev = deviceToken({ create: false });
        if (dev) headers['X-Library-Device'] = dev;
        const res = await fetch(`/api/maplibrary/items/${encodeURIComponent(id)}/${kind}`, { headers, credentials: 'same-origin' });
        if (!res.ok) throw new Error(`thumbnail ${res.status}`);
        return URL.createObjectURL(await res.blob());
      })().catch((err) => {
        blobUrls.delete(k);
        throw err;
      }));
    }
    return blobUrls.get(k);
  }
  function forget(id) {
    for (const kind of ['thumb', 'image']) {
      const p = blobUrls.get(`${id}:${kind}`);
      blobUrls.delete(`${id}:${kind}`);
      p?.then((u) => URL.revokeObjectURL(u)).catch(() => {});
    }
  }

  // ------------------------------------------------------------ state
  let lib = { owner: null, items: [], starters: [], usage: null, deviceItems: 0 };
  let scenes = { maps: [], viewId: null };
  socket.on('map:library', (l) => {
    scenes = { maps: l.maps ?? [], viewId: l.viewId ?? null };
    renderSection();
    if (!win.hidden && pane === 'save') renderSave();
  });
  const filter = { q: '', folder: '', tag: '' };
  let pane = 'browse'; // 'browse' | 'save'
  let useOpen = null; // item id with the "use" options open
  let editing = null; // item id being edited
  let armedDelete = null;
  let loading = false;
  let starterPoll = null;

  async function load() {
    loading = true;
    renderBrowse();
    try {
      await refreshCsrf();
      lib = await call('GET', '/api/maplibrary');
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    } finally {
      loading = false;
    }
    renderAll();
    clearTimeout(starterPoll);
    if (lib.starters.some((s) => !s.ready) && !win.hidden) starterPoll = setTimeout(load, 4000);
  }

  // ------------------------------------------------------------ side panel section
  const section = ui.section('scenes', { id: 'maplibrary', order: 25, title: 'Map library' });
  const sectionInfo = el('p', { class: 'hint ml-section-hint' });
  section.append(
    sectionInfo,
    el('div', { class: 'ml-section-actions' },
      el('button', { class: 'btn btn-secondary btn-sm', type: 'button', text: 'Open library', onclick: () => open('browse') }),
      el('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: 'Save this scene', title: 'Save the scene you are looking at to your library', onclick: () => open('save') })
    )
  );
  function renderSection() {
    sectionInfo.textContent = 'Your maps across all tables: save a scene once, reuse it anywhere. Starter maps included.';
  }
  renderSection();

  // ------------------------------------------------------------ window
  const title = el('span', { class: 'ml-win-title', text: 'Map library' });
  const meter = el('div', { class: 'ml-meter', role: 'meter', 'aria-label': 'Library storage used' }, el('span', { class: 'ml-meter-fill' }));
  const meterText = el('span', { class: 'ml-meter-text' });
  const tabBrowse = el('button', { class: 'ml-tab', type: 'button', text: 'Browse', onclick: () => switchPane('browse') });
  const tabSave = el('button', { class: 'ml-tab', type: 'button', text: 'Save a scene', onclick: () => switchPane('save') });
  const closeBtn = el('button', { class: 'ml-icon-btn', type: 'button', title: 'Close (Esc)', 'aria-label': 'Close map library', text: '×', onclick: () => close() });
  const head = el('header', { class: 'ml-win-head' }, title, el('nav', { class: 'ml-tabs' }, tabBrowse, tabSave), el('div', { class: 'ml-usage' }, meter, meterText), closeBtn);
  const banner = el('div', { class: 'ml-banner', hidden: true });
  const body = el('div', { class: 'ml-win-body' });
  const win = el('div', { class: 'ml-win', role: 'dialog', 'aria-label': 'Map library', hidden: true, [noKeys]: '' }, head, banner, body);
  document.body.append(win);
  win.addEventListener('pointerdown', () => ui.raise(win), true);
  win.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape' || ev.defaultPrevented) return;
    ev.preventDefault();
    if (useOpen || editing) {
      useOpen = editing = null;
      renderBrowse();
    } else close();
  });
  // Drag by the header.
  head.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0 || ev.target.closest('button, input, select, nav')) return;
    const r = win.getBoundingClientRect();
    const dx = ev.clientX - r.left;
    const dy = ev.clientY - r.top;
    head.setPointerCapture(ev.pointerId);
    const move = (e) => {
      Object.assign(win.style, {
        left: `${Math.min(Math.max(0, e.clientX - dx), window.innerWidth - 80)}px`,
        top: `${Math.min(Math.max(0, e.clientY - dy), window.innerHeight - 40)}px`,
        right: 'auto',
      });
    };
    const up = () => {
      head.removeEventListener('pointermove', move);
      head.removeEventListener('pointerup', up);
      head.removeEventListener('pointercancel', up);
    };
    head.addEventListener('pointermove', move);
    head.addEventListener('pointerup', up);
    head.addEventListener('pointercancel', up);
  });

  function open(which) {
    pane = which;
    win.hidden = false;
    ui.raise(win);
    load();
  }
  function close() {
    win.hidden = true;
    useOpen = editing = null;
    clearTimeout(starterPoll);
  }
  function switchPane(which) {
    pane = which;
    renderAll();
  }

  function renderAll() {
    tabBrowse.setAttribute('aria-pressed', String(pane === 'browse'));
    tabSave.setAttribute('aria-pressed', String(pane === 'save'));
    renderUsage();
    renderBanner();
    if (pane === 'save') renderSave();
    else renderBrowse();
  }

  function renderUsage() {
    const u = lib.usage;
    meter.hidden = meterText.hidden = !u;
    if (!u) return;
    const pct = Math.min(100, (u.bytes / u.quota) * 100);
    meter.firstChild.style.width = `${pct}%`;
    meter.classList.toggle('ml-meter-full', pct > 90);
    meter.setAttribute('aria-valuenow', String(Math.round(pct)));
    meterText.textContent = `${fmtBytes(u.bytes)} of ${fmtBytes(u.quota)} · ${u.items}/${u.maxItems} maps`;
  }

  function renderBanner() {
    ui.clear(banner);
    banner.hidden = true;
    if (lib.owner?.kind === 'device') {
      banner.hidden = false;
      banner.append(
        el('span', { text: 'This library is kept in this browser only. ' }),
        el('a', { href: '/', target: '_blank', rel: 'noopener', text: 'Sign in on the start page' }),
        el('span', { text: ' to keep your maps on every device (they move to your account).' })
      );
    } else if (lib.owner?.kind === 'account' && lib.deviceItems > 0) {
      banner.hidden = false;
      banner.append(
        el('span', { text: `${lib.deviceItems} map${lib.deviceItems === 1 ? '' : 's'} saved in this browser before you signed in. ` }),
        el('button', {
          class: 'btn btn-secondary btn-sm', type: 'button', text: 'Move to my account',
          onclick: async () => {
            try {
              const r = await call('POST', '/api/maplibrary/claim-device', { json: {} });
              ui.toast(`Moved ${r.moved} map${r.moved === 1 ? '' : 's'} to your account`, { type: 'success' });
              load();
            } catch (err) {
              ui.toast(err.message, { type: 'error' });
            }
          },
        })
      );
    }
  }

  // ------------------------------------------------------------ browse
  const all = () => [...lib.items, ...lib.starters];
  function matches(item) {
    if (filter.folder && (item.folder || '') !== filter.folder) return false;
    if (filter.tag && !item.tags.includes(filter.tag)) return false;
    const q = filter.q.trim().toLowerCase();
    if (!q) return true;
    return [item.name, item.folder, item.notes, ...item.tags].some((s) => (s || '').toLowerCase().includes(q));
  }

  let searchInput = null;
  function renderBrowse() {
    if (win.hidden || pane !== 'browse') return;
    const hadFocus = document.activeElement === searchInput;
    const caret = searchInput?.selectionStart;
    ui.clear(body);
    if (loading && !lib.owner && !lib.starters.length) {
      body.append(el('p', { class: 'ml-empty', text: 'Opening your library…' }));
      return;
    }
    const folders = [...new Set(all().map((i) => i.folder || ''))].filter(Boolean).sort();
    const tags = [...new Set(all().flatMap((i) => i.tags))].sort();
    searchInput = el('input', { type: 'search', class: 'ml-search', placeholder: 'Search name, tag, notes…', value: filter.q, 'aria-label': 'Search maps' });
    searchInput.addEventListener('input', () => {
      filter.q = searchInput.value;
      renderBrowse();
    });
    const folderSel = el('select', { class: 'ml-folder', 'aria-label': 'Folder' },
      el('option', { value: '', text: 'All folders' }),
      folders.map((f) => el('option', { value: f, text: f, selected: f === filter.folder }))
    );
    folderSel.addEventListener('change', () => {
      filter.folder = folderSel.value;
      renderBrowse();
    });
    const tagRow = el('div', { class: 'ml-tags', role: 'group', 'aria-label': 'Filter by tag' },
      tags.map((t) => el('button', {
        type: 'button', class: `ml-tag${filter.tag === t ? ' on' : ''}`, text: t, 'aria-pressed': String(filter.tag === t),
        onclick: () => {
          filter.tag = filter.tag === t ? '' : t;
          renderBrowse();
        },
      }))
    );
    body.append(el('div', { class: 'ml-toolbar' }, searchInput, folderSel), tagRow);
    if (hadFocus) {
      searchInput.focus();
      if (caret != null) searchInput.setSelectionRange(caret, caret);
    }

    const mine = lib.items.filter(matches);
    const starters = lib.starters.filter(matches);
    if (lib.owner) {
      body.append(el('h3', { class: 'ml-h', text: 'My maps' }));
      if (!lib.items.length) body.append(el('p', { class: 'ml-empty', text: 'No maps saved yet. Use "Save a scene" to keep one of this table\'s scenes, or start from a starter map below.' }));
      else if (!mine.length) body.append(el('p', { class: 'ml-empty', text: 'No saved maps match.' }));
      else body.append(el('ul', { class: 'ml-grid' }, mine.map(card)));
    }
    body.append(el('h3', { class: 'ml-h', text: 'Starter maps' }));
    if (starters.length) body.append(el('ul', { class: 'ml-grid' }, starters.map(card)));
    else body.append(el('p', { class: 'ml-empty', text: 'No starter maps match.' }));
  }

  function badges(item) {
    const out = [];
    if (item.has?.walls) out.push(`${item.has.walls} walls`);
    if (item.has?.lighting) out.push('vision');
    if (item.has?.fog) out.push('fog');
    if (item.has?.tokens) out.push(`${item.has.tokens} token${item.has.tokens === 1 ? '' : 's'}`);
    return out;
  }

  function card(item) {
    const img = el('img', { class: 'ml-thumb', alt: '', loading: 'lazy', decoding: 'async' });
    const thumbBox = el('div', { class: 'ml-thumb-box' }, img);
    if (item.starter && !item.ready) thumbBox.append(el('span', { class: 'ml-thumb-wait', text: 'Painting…' }));
    else imageUrl(item.id, 'thumb').then((u) => (img.src = u)).catch(() => thumbBox.classList.add('ml-thumb-missing'));
    const dims = item.w && item.h ? `${Math.round(item.w / (item.grid?.size || 70))}×${Math.round(item.h / (item.grid?.size || 70))} squares` : '';
    const meta = [item.folder, dims, item.starter ? null : fmtBytes(item.bytes)].filter(Boolean).join(' · ');
    const node = el('li', { class: `ml-card${item.starter ? ' ml-starter' : ''}` },
      thumbBox,
      el('div', { class: 'ml-card-body' },
        el('strong', { class: 'ml-name', text: item.name, title: item.name }),
        el('span', { class: 'ml-meta', text: meta }),
        item.tags.length ? el('span', { class: 'ml-card-tags' }, item.tags.map((t) => el('span', { class: 'ml-chip', text: t }))) : null,
        badges(item).length ? el('span', { class: 'ml-badges', text: badges(item).join(' · ') }) : null,
        item.notes ? el('p', { class: 'ml-notes', text: item.notes }) : null
      )
    );
    const actions = el('div', { class: 'ml-card-actions' },
      el('button', {
        class: 'btn btn-primary btn-sm', type: 'button', text: 'Use in this room', disabled: item.starter && !item.ready,
        onclick: () => {
          useOpen = useOpen === item.id ? null : item.id;
          editing = null;
          renderBrowse();
        },
      }),
      item.starter ? null : el('button', {
        class: 'btn btn-ghost btn-sm', type: 'button', text: 'Edit',
        onclick: () => {
          editing = editing === item.id ? null : item.id;
          useOpen = null;
          renderBrowse();
        },
      }),
      item.starter ? null : el('button', {
        class: `btn btn-sm ${armedDelete === item.id ? 'btn-danger' : 'btn-ghost'}`, type: 'button',
        text: armedDelete === item.id ? 'Really delete?' : 'Delete',
        onclick: () => removeItem(item),
      })
    );
    node.append(actions);
    if (useOpen === item.id) node.append(useForm(item));
    if (editing === item.id) node.append(editForm(item));
    return node;
  }

  function useForm(item) {
    const name = el('input', { maxlength: 60, value: item.name, 'aria-label': 'Scene name' });
    const walls = el('input', { type: 'checkbox', checked: true });
    const tokens = el('input', { type: 'checkbox', checked: true });
    const fog = el('select', { 'aria-label': 'Fog' },
      item.has?.fog ? el('option', { value: 'preset', text: 'Saved fog' }) : null,
      el('option', { value: 'fogged', text: 'Fogged (reveal as you play)' }),
      el('option', { value: 'clear', text: 'No fog' })
    );
    const go = el('button', { class: 'btn btn-primary btn-sm', type: 'submit', text: 'Create scene' });
    return el('form', {
      class: 'ml-inline-form',
      onsubmit: async (ev) => {
        ev.preventDefault();
        go.disabled = true;
        go.textContent = 'Creating…';
        try {
          const r = await call('POST', `/api/rooms/${ctx.room.code}/maplibrary/use`, {
            json: { id: item.id, name: name.value.trim(), walls: walls.checked, tokens: tokens.checked, fog: fog.value },
          });
          useOpen = null;
          ui.toast(`"${r.map.name}" is ready. Only you can see it; show it from the Scenes tab.`, { type: 'success' });
          for (const w of r.warnings ?? []) ui.toast(w, { type: 'error' });
          load();
        } catch (err) {
          ui.toast(err.message, { type: 'error' });
          go.disabled = false;
          go.textContent = 'Create scene';
        }
      },
    },
      ui.field('Scene name', name),
      item.has?.walls ? el('label', { class: 'check' }, walls, `Walls & doors (${item.has.walls})`) : null,
      item.has?.tokens ? el('label', { class: 'check' }, tokens, `Tokens (${item.has.tokens})`) : null,
      ui.field('Fog', fog),
      el('div', { class: 'ml-form-actions' }, go, el('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: 'Cancel', onclick: () => ((useOpen = null), renderBrowse()) }))
    );
  }

  function folderList() {
    const id = `ml-folders-${Math.random().toString(36).slice(2, 8)}`;
    const list = el('datalist', { id }, [...new Set(lib.items.map((i) => i.folder).filter(Boolean))].map((f) => el('option', { value: f })));
    return { id, list };
  }

  function editForm(item) {
    const fl = folderList();
    const name = el('input', { maxlength: 60, value: item.name, required: true });
    const folder = el('input', { maxlength: 40, value: item.folder, list: fl.id, placeholder: 'No folder' });
    const tags = el('input', { maxlength: 300, value: item.tags.join(', '), placeholder: 'dungeon, night, river' });
    const notes = el('textarea', { maxlength: 2000, rows: 3 }, item.notes);
    return el('form', {
      class: 'ml-inline-form',
      onsubmit: async (ev) => {
        ev.preventDefault();
        try {
          await call('PATCH', `/api/maplibrary/items/${encodeURIComponent(item.id)}`, { json: { name: name.value, folder: folder.value, tags: tags.value, notes: notes.value } });
          editing = null;
          load();
        } catch (err) {
          ui.toast(err.message, { type: 'error' });
        }
      },
    },
      fl.list,
      ui.field('Name', name), ui.field('Folder', folder), ui.field('Tags (comma separated)', tags), ui.field('Notes', notes),
      el('div', { class: 'ml-form-actions' },
        el('button', { class: 'btn btn-primary btn-sm', type: 'submit', text: 'Save' }),
        el('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: 'Cancel', onclick: () => ((editing = null), renderBrowse()) }))
    );
  }

  let armTimer = null;
  async function removeItem(item) {
    if (armedDelete !== item.id) {
      armedDelete = item.id;
      clearTimeout(armTimer);
      armTimer = setTimeout(() => {
        armedDelete = null;
        renderBrowse();
      }, 4000);
      renderBrowse();
      return;
    }
    armedDelete = null;
    try {
      await call('DELETE', `/api/maplibrary/items/${encodeURIComponent(item.id)}`);
      forget(item.id);
      ui.toast(`Deleted "${item.name}" from your library. Scenes already made from it are kept.`, { type: 'success' });
      load();
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    }
  }

  // ------------------------------------------------------------ save
  /** A small thumbnail of a scene image (same-origin /uploads, so the canvas is not tainted). */
  function makeThumb(url) {
    return new Promise((resolve) => {
      const img = new Image();
      img.decoding = 'async';
      img.onload = () => {
        const scale = Math.min(1, THUMB_W / img.naturalWidth);
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
        canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
        const done = (blob) => resolve({ blob, w: img.naturalWidth, h: img.naturalHeight });
        canvas.toBlob((b) => (b && b.type === 'image/webp' ? done(b) : canvas.toBlob(done, 'image/jpeg', 0.82)), 'image/webp', 0.8);
      };
      img.onerror = () => resolve({ blob: null, w: 0, h: 0 });
      img.src = url;
    });
  }

  function renderSave() {
    if (win.hidden || pane !== 'save') return;
    ui.clear(body);
    if (!scenes.maps.length) {
      body.append(el('p', { class: 'ml-empty', text: 'This table has no scenes yet. Upload one in the Scenes tab, or use a starter map.' }));
      return;
    }
    const fl = folderList();
    const sceneSel = el('select', { 'aria-label': 'Scene' }, scenes.maps.map((m) => el('option', { value: m.id, text: m.name, selected: m.id === scenes.viewId })));
    const current = () => scenes.maps.find((m) => m.id === sceneSel.value);
    const name = el('input', { maxlength: 60, value: current()?.name ?? '' });
    sceneSel.addEventListener('change', () => (name.value = current()?.name ?? ''));
    const folder = el('input', { maxlength: 40, list: fl.id, placeholder: 'No folder' });
    const tags = el('input', { maxlength: 300, placeholder: 'dungeon, night, river' });
    const notes = el('textarea', { maxlength: 2000, rows: 3, placeholder: 'Read-aloud text, traps, who lives here…' });
    const walls = el('input', { type: 'checkbox', checked: true });
    const fog = el('input', { type: 'checkbox' });
    const tokens = el('input', { type: 'checkbox' });
    const go = el('button', { class: 'btn btn-primary btn-sm', type: 'submit', text: 'Save to library' });
    body.append(el('form', {
      class: 'ml-save',
      onsubmit: async (ev) => {
        ev.preventDefault();
        const map = current();
        if (!map) return;
        go.disabled = true;
        go.textContent = 'Saving…';
        try {
          const { blob, w, h } = await makeThumb(map.url);
          const form = new FormData();
          form.append('mapId', map.id);
          form.append('name', name.value.trim() || map.name);
          form.append('folder', folder.value);
          form.append('tags', tags.value);
          form.append('notes', notes.value);
          form.append('walls', String(walls.checked));
          form.append('fog', String(fog.checked));
          form.append('tokens', String(tokens.checked));
          form.append('w', String(w));
          form.append('h', String(h));
          if (blob) form.append('thumb', blob, 'thumb');
          const r = await call('POST', `/api/rooms/${ctx.room.code}/maplibrary/save`, { form });
          ui.toast(r.duplicateOf ? `Saved "${r.item.name}". The image was already in your library, so it took no extra space.` : `Saved "${r.item.name}" to your library`, { type: 'success' });
          pane = 'browse';
          load();
        } catch (err) {
          ui.toast(err.message, { type: 'error' });
          go.disabled = false;
          go.textContent = 'Save to library';
        }
      },
    },
      fl.list,
      ui.field('Scene', sceneSel),
      ui.field('Name in the library', name),
      ui.field('Folder', folder),
      ui.field('Tags (comma separated)', tags),
      ui.field('Notes', notes),
      el('fieldset', { class: 'ml-include' },
        el('legend', { text: 'Include' }),
        el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: true, disabled: true }), 'Map image and grid'),
        el('label', { class: 'check' }, walls, 'Walls, doors and vision settings'),
        el('label', { class: 'check' }, fog, 'Fog as it is now (revealed areas)'),
        el('label', { class: 'check' }, tokens, 'Tokens on this scene (as NPCs)')
      ),
      lib.owner?.kind === 'device' ? el('p', { class: 'hint', text: 'Not signed in: this map is saved in this browser only.' }) : null,
      el('div', { class: 'ml-form-actions' }, go)
    ));
  }

  bus.on('room:joined', () => {
    if (!win.hidden) load();
  });
}
