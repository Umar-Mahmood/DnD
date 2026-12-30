// Character sheets (F-008): a Sheets tab listing every sheet you may see, and
// floating sheet windows (drag, resize, maximise; full screen on phones).
//
// Edits are applied locally at once (optimistic) and saved automatically as
// small operations, batched every ~350 ms. Remote edits arrive as
// `sheets:changed` with a revision number; a gap triggers a full reload.
// Click any modifier, attack or spell dice to roll it on the server; the
// result goes to chat with a label, using the chat's roll-visibility choice.
//
// Hooks for other modules (F-019 sheet <-> token link, F-031, F-033):
//   ctx.state.sheets.list()            summaries you may see
//   ctx.state.sheets.summary(id)       one summary (name, cls, level, hp, hpMax, ac, init, ownerId, private...)
//   ctx.state.sheets.get(id)           Promise<full sheet> (cached once loaded; stays live)
//   ctx.state.sheets.open(id, { pane }) open the sheet window
//   ctx.state.sheets.update(id, ops)   apply + autosave ops (see sheets-rules.js)
//   ctx.state.sheets.roll(id, { kind, key, mode, crit })
//   ctx.state.sheets.canEdit(id), .derive(data), .rules (the shared rules module)
//   ctx.state.sheets.build({ ownerId? }) character builder wizard; .levelUp(id); .rest(id, 'short'|'long')
// Bus events: 'sheets:list' (summaries changed), 'sheet:changed' { id } (a loaded sheet changed).

import * as rules from './sheets-rules.js';
import { createSheetView } from './sheets-view.js';
import { createWizards } from './sheets-wizard.js';

const { applyOp, derive, exportSheet, SheetError } = rules;
const SAVE_DELAY = 350;
const MAX_IMPORT_BYTES = 300_000;
const POS_KEY = 'rollhaven:sheets:window';

export function init(ctx) {
  const { el, ui, socket, bus } = ctx;
  ui.stylesheet('/css/modules/sheets.css');

  const clientId = rules.newId();
  const summaries = new Map(); // id -> summary
  const docs = new Map(); // id -> full sheet { ...summary, data } (loaded on demand)
  const loading = new Map(); // id -> Promise
  const pending = new Map(); // id -> { ops: [], timer, inflight: Promise|null }
  const windows = new Map(); // id -> { win, view, status }

  const isMine = (s) => !!s?.ownerId && s.ownerId === ctx.me?.id;
  const canEdit = (id) => {
    const s = docs.get(id) ?? summaries.get(id);
    return !!s && (ctx.isGM() || isMine(s));
  };

  // ----------------------------------------------------------- loading
  function get(id) {
    if (docs.has(id)) return Promise.resolve(docs.get(id));
    if (loading.has(id)) return loading.get(id);
    const p = socket
      .request('sheets:get', { id })
      .then(({ sheet }) => {
        docs.set(id, sheet);
        return sheet;
      })
      .finally(() => loading.delete(id));
    loading.set(id, p);
    return p;
  }

  async function reload(id) {
    if (loading.has(id)) return loading.get(id);
    try {
      const { sheet } = await socket.request('sheets:get', { id });
      // Keep local edits that have not been sent yet.
      const queued = pending.get(id)?.ops ?? [];
      for (const op of queued) {
        try {
          applyOp(sheet.data, op);
        } catch {
          /* stale op: drop it silently */
        }
      }
      docs.set(id, sheet);
      changed(id);
    } catch (err) {
      if (/no longer exists|private/i.test(err.message)) dropSheet(id);
    }
  }

  function changed(id) {
    windows.get(id)?.refresh();
    bus.emit('sheet:changed', { id });
  }

  // ------------------------------------------------------------ saving
  /** Apply ops locally and queue them for the server. */
  function update(id, ops) {
    const doc = docs.get(id);
    if (!doc || !canEdit(id)) return false;
    const queue = pending.get(id) ?? { ops: [], timer: null, inflight: null };
    pending.set(id, queue);
    try {
      for (const op of ops) {
        const clean = applyOp(doc.data, op);
        if (clean.skipped) continue;
        // Later sets of the same field replace earlier ones in the queue.
        if (clean.op === 'set') {
          const key = clean.path.join('\u0000');
          const at = queue.ops.findIndex((o) => o.op === 'set' && o.path.join('\u0000') === key);
          if (at >= 0) queue.ops.splice(at, 1);
        }
        queue.ops.push(clean);
      }
    } catch (err) {
      if (err instanceof SheetError) ui.toast(err.message, { type: 'error' });
      else throw err;
    }
    mergeSummary(id, doc.data);
    changed(id);
    setStatus(id, 'dirty');
    clearTimeout(queue.timer);
    queue.timer = setTimeout(() => flush(id), SAVE_DELAY);
    return true;
  }

  /** Send queued ops now. Resolves when the server has them (or failed). */
  async function flush(id) {
    const queue = pending.get(id);
    if (!queue) return;
    clearTimeout(queue.timer);
    if (queue.inflight) await queue.inflight;
    if (!queue.ops.length) return;
    const ops = queue.ops.splice(0, rules.LIMITS.opsPerUpdate);
    setStatus(id, 'saving');
    queue.inflight = socket
      .request('sheets:update', { id, ops, client: clientId })
      .then(() => setStatus(id, queue.ops.length ? 'dirty' : 'saved'))
      .catch((err) => {
        if (/did not respond/i.test(err.message)) {
          // Probably offline: put the ops back and retry later.
          queue.ops.unshift(...ops);
          setStatus(id, 'offline');
          queue.timer = setTimeout(() => flush(id), 3000);
          return;
        }
        ui.toast(`Sheet not saved: ${err.message}`, { type: 'error' });
        setStatus(id, 'error');
        reload(id);
      })
      .finally(() => {
        queue.inflight = null;
      });
    await queue.inflight;
    if (queue.ops.length && !queue.timer) queue.timer = setTimeout(() => flush(id), SAVE_DELAY);
  }

  function mergeSummary(id, data) {
    const s = summaries.get(id);
    if (!s) return;
    Object.assign(s, rules.summarize(data));
    renderListSoon();
  }

  // ------------------------------------------------------------- rolls
  async function roll(id, spec) {
    if (!canEdit(id)) return null;
    await flush(id); // the server rolls from its copy: make sure it is current
    try {
      const res = await socket.request('sheets:roll', { id, ...spec, visibility: ctx.state.rollVisibility ?? 'public' });
      windows.get(id)?.view.showRoll(res);
      if (res.roll?.crit === 'success' && (spec.kind === 'attack' || spec.kind === 'spellattack')) {
        ui.toast('Natural 20! Shift+click the damage to roll a critical hit.', { type: 'success' });
      }
      return res;
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
      return null;
    }
  }

  // ------------------------------------------------------ socket events
  socket.on('sheets:list', ({ sheets }) => {
    const seen = new Set();
    for (const s of sheets) {
      summaries.set(s.id, s);
      seen.add(s.id);
      const doc = docs.get(s.id);
      if (doc && doc.rev !== s.rev) reload(s.id); // changed while we were away
    }
    for (const id of [...summaries.keys()]) if (!seen.has(id)) dropSheet(id);
    renderList();
  });

  socket.on('sheets:upsert', ({ sheet }) => {
    const prev = summaries.get(sheet.id);
    summaries.set(sheet.id, { ...prev, ...sheet });
    const doc = docs.get(sheet.id);
    if (doc) Object.assign(doc, { ownerId: sheet.ownerId, ownerName: sheet.ownerName, private: sheet.private });
    windows.get(sheet.id)?.refresh();
    renderListSoon();
  });

  socket.on('sheets:changed', ({ id, rev, ops }) => {
    const doc = docs.get(id);
    if (!doc || rev <= doc.rev) return;
    if (rev !== doc.rev + 1) return void reload(id);
    // Skip fields with unsent local edits: ours will reach the server later and win.
    const queued = new Set((pending.get(id)?.ops ?? []).filter((o) => o.op === 'set').map((o) => o.path.join('\u0000')));
    for (const op of ops) {
      if (op.op === 'set' && queued.has(op.path.join('\u0000'))) continue;
      try {
        applyOp(doc.data, op);
      } catch {
        return void reload(id);
      }
    }
    doc.rev = rev;
    changed(id);
  });

  socket.on('sheets:replaced', ({ sheet }) => {
    if (!docs.has(sheet.id)) return;
    pending.get(sheet.id) && (pending.get(sheet.id).ops.length = 0);
    docs.set(sheet.id, sheet);
    changed(sheet.id);
  });

  socket.on('sheets:removed', ({ id }) => dropSheet(id));

  function dropSheet(id) {
    summaries.delete(id);
    docs.delete(id);
    const q = pending.get(id);
    if (q) clearTimeout(q.timer);
    pending.delete(id);
    windows.get(id)?.close(true);
    renderListSoon();
  }

  // ------------------------------------------------------------ actions
  async function create(extra = {}) {
    try {
      const { sheet } = await socket.request('sheets:create', extra);
      docs.set(sheet.id, sheet);
      summaries.set(sheet.id, { ...sheet, data: undefined });
      renderList();
      await open(sheet.id);
      return sheet;
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
      return null;
    }
  }

  function exportJson(id) {
    const doc = docs.get(id);
    if (!doc) return;
    const blob = new Blob([JSON.stringify(exportSheet(doc.data), null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = el('a', { href: url, download: `${(doc.data.name || 'character').replace(/[^\w\- ]+/g, '').trim() || 'character'}.json` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /** Ask for a JSON file; resolves with the parsed object or null. */
  function pickJson() {
    return new Promise((resolve) => {
      const input = el('input', { type: 'file', accept: '.json,application/json', hidden: true });
      input.addEventListener('change', async () => {
        const file = input.files?.[0];
        input.remove();
        if (!file) return resolve(null);
        if (file.size > MAX_IMPORT_BYTES) {
          ui.toast('That file is too large for a character sheet', { type: 'error' });
          return resolve(null);
        }
        try {
          resolve(JSON.parse(await file.text()));
        } catch {
          ui.toast('That file is not valid JSON', { type: 'error' });
          resolve(null);
        }
      });
      document.body.append(input);
      input.click();
    });
  }

  async function importNew() {
    const json = await pickJson();
    if (!json) return;
    const sheet = await create({ data: json });
    if (sheet) ui.toast(`Imported ${sheet.data.name}`, { type: 'success' });
  }

  async function importInto(id) {
    const json = await pickJson();
    if (!json) return;
    await flush(id);
    try {
      const { sheet } = await socket.request('sheets:replace', { id, data: json });
      docs.set(id, sheet);
      changed(id);
      ui.toast(`Sheet replaced from file`, { type: 'success' });
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    }
  }

  async function setMeta(id, patch) {
    try {
      await socket.request('sheets:meta', { id, ...patch });
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    }
  }

  async function remove(id) {
    try {
      await socket.request('sheets:remove', { id });
      dropSheet(id);
      ui.toast('Sheet deleted');
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    }
  }

  // ------------------------------------------------------------ windows
  const loadPos = () => {
    try {
      return JSON.parse(localStorage.getItem(POS_KEY)) ?? null;
    } catch {
      return null;
    }
  };
  const savePos = (r) => {
    try {
      localStorage.setItem(POS_KEY, JSON.stringify(r));
    } catch {
      /* storage full or disabled */
    }
  };

  function setStatus(id, state) {
    const w = windows.get(id);
    if (!w) return;
    const text = { dirty: 'Unsaved…', saving: 'Saving…', saved: 'Saved', offline: 'Offline — retrying', error: 'Not saved' }[state] ?? '';
    w.status.textContent = text;
    w.status.dataset.state = state;
  }

  async function open(id, { pane } = {}) {
    const existing = windows.get(id);
    if (existing) {
      existing.focus();
      if (pane) existing.view.showPane(pane);
      return existing;
    }
    let doc;
    try {
      doc = await get(id);
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
      return null;
    }
    if (windows.has(id)) return windows.get(id);

    const view = createSheetView(ctx, {
      doc: () => docs.get(id) ?? doc,
      editable: () => canEdit(id),
      set: (path, value) => update(id, [{ op: 'set', path, value }]),
      ops: (ops) => update(id, ops),
      roll: (spec) => roll(id, spec),
      toast: ui.toast,
      // Sheets v3 (spells module + builder dialogs); absent hooks hide their buttons.
      cast: ctx.state.spells ? (rowId) => ctx.state.spells.cast(id, rowId) : null,
      browse: ctx.state.spells ? () => ctx.state.spells.browse({ sheetId: id }) : null,
      spellInfo: ctx.state.spells ? (srd) => ctx.state.spells.browse({ spellId: srd }) : null,
      endConcentration: ctx.state.spells ? () => ctx.state.spells.endConcentration(id) : () => update(id, [{ op: 'set', path: ['concentration'], value: '' }]),
      levelUp: () => wizards.openLevelUp(id),
      rest: (kind) => wizards.openRest(id, kind),
    });

    const title = el('span', { class: 'shw-title' });
    const sub = el('span', { class: 'shw-sub' });
    const status = el('span', { class: 'shw-status', 'aria-live': 'polite' });
    const badge = el('span', { class: 'shw-badge' });

    const privateBox = el('input', { type: 'checkbox', class: 'sh-check' });
    privateBox.addEventListener('change', () => setMeta(id, { private: privateBox.checked }));
    const ownerSelect = el('select', { class: 'sh-in shw-owner', 'aria-label': 'Owner' });
    ownerSelect.addEventListener('change', () => setMeta(id, { ownerId: ownerSelect.value || null }));

    const menu = el(
      'div',
      { class: 'shw-menu', hidden: true },
      el('label', { class: 'sh-checkline', title: 'Private sheets are only visible to their owner and the GM' }, privateBox, el('span', { text: 'Private (owner & GM only)' })),
      el('label', { class: 'shw-owner-field' }, el('span', { text: 'Owner' }), ownerSelect),
      el('button', { type: 'button', class: 'btn btn-sm btn-ghost', text: 'Export JSON', onclick: () => exportJson(id) }),
      el('button', { type: 'button', class: 'btn btn-sm btn-ghost shw-edit-only', text: 'Import JSON over this sheet…', onclick: () => importInto(id) }),
      (() => {
        let armed = null;
        const b = el('button', { type: 'button', class: 'btn btn-sm btn-danger shw-edit-only', text: 'Delete sheet' });
        b.addEventListener('click', () => {
          if (armed) {
            clearTimeout(armed);
            return remove(id);
          }
          b.textContent = 'Click again to delete';
          armed = setTimeout(() => {
            armed = null;
            b.textContent = 'Delete sheet';
          }, 3000);
        });
        return b;
      })()
    );
    const menuBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-icon btn-sm', title: 'Sheet options', 'aria-label': 'Sheet options', 'aria-haspopup': 'true', text: '⋮' });
    menuBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      menu.hidden = !menu.hidden;
    });
    const maxBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-icon btn-sm', title: 'Maximise', 'aria-label': 'Maximise', text: '⤢' });
    const closeBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-icon btn-sm', title: 'Close (Esc)', 'aria-label': 'Close sheet', text: '✕' });

    const head = el(
      'header',
      { class: 'shw-head' },
      el('span', { class: 'shw-dot' }),
      el('div', { class: 'shw-titles' }, title, sub),
      badge,
      status,
      el('div', { class: 'shw-buttons' }, menuBtn, maxBtn, closeBtn),
      menu
    );
    const win = el('div', { class: 'shw', role: 'dialog', 'aria-label': 'Character sheet', tabindex: '-1', 'data-no-board-keys': true, dataset: { sheetId: id } }, head, el('div', { class: 'shw-scroll' }, view.node));

    // Default: over the board, so the side panel (chat, where rolls land) stays visible.
    const pos = loadPos();
    const offset = windows.size * 28;
    const area = document.querySelector('#board')?.getBoundingClientRect() ?? { left: 0, top: 0, width: innerWidth, height: innerHeight };
    const w = Math.min(pos?.w ?? Math.min(940, area.width - 24), innerWidth - 24);
    const h = Math.min(pos?.h ?? Math.round(area.height - 24), innerHeight - 24);
    const x0 = pos?.x ?? area.left + (area.width - w) / 2;
    const y0 = pos?.y ?? area.top + 12;
    Object.assign(win.style, {
      width: `${Math.max(340, w)}px`,
      height: `${Math.max(260, h)}px`,
      left: `${Math.max(8, Math.min(innerWidth - w - 8, x0 + offset))}px`,
      top: `${Math.max(8, Math.min(innerHeight - 80, y0 + offset))}px`,
    });
    document.body.append(win);
    ui.raise(win);

    const focus = () => ui.raise(win); // one stacking order with journal and stat-block windows
    win.addEventListener('pointerdown', focus, true);
    // Clicking a sheet button must not leave keyboard focus on it: board
    // shortcuts (Delete removes the selected token, M measures...) only stand
    // down while a text field has focus.
    win.addEventListener('mousedown', (ev) => {
      if (ev.target.closest('.sh-roll, .sh-pip, .sh-prof, .sh-mode-btn, .sh-tab')) ev.preventDefault();
    });

    // Drag by the header.
    head.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 || ev.target.closest('button, input, select, label, .shw-menu') || win.classList.contains('max')) return;
      const startX = ev.clientX;
      const startY = ev.clientY;
      const left = win.offsetLeft;
      const top = win.offsetTop;
      head.setPointerCapture(ev.pointerId);
      win.classList.add('dragging');
      const move = (e) => {
        win.style.left = `${Math.max(-win.offsetWidth + 120, Math.min(innerWidth - 120, left + e.clientX - startX))}px`;
        win.style.top = `${Math.max(0, Math.min(innerHeight - 48, top + e.clientY - startY))}px`;
      };
      const up = () => {
        head.removeEventListener('pointermove', move);
        win.classList.remove('dragging');
        remember();
      };
      head.addEventListener('pointermove', move);
      head.addEventListener('pointerup', up, { once: true });
      head.addEventListener('pointercancel', up, { once: true });
    });
    head.addEventListener('dblclick', (ev) => {
      if (!ev.target.closest('button, input, select, .shw-menu')) toggleMax();
    });
    const remember = () => {
      if (!win.classList.contains('max')) savePos({ x: win.offsetLeft, y: win.offsetTop, w: win.offsetWidth, h: win.offsetHeight });
    };
    const resizeObs = new ResizeObserver(() => remember());
    resizeObs.observe(win);

    function toggleMax() {
      win.classList.toggle('max');
      maxBtn.title = win.classList.contains('max') ? 'Restore' : 'Maximise';
    }
    maxBtn.addEventListener('click', toggleMax);

    const closeMenu = (ev) => {
      if (!menu.hidden && !menu.contains(ev.target) && ev.target !== menuBtn) menu.hidden = true;
    };
    document.addEventListener('pointerdown', closeMenu, true);

    async function close(silent = false) {
      if (!silent) await flush(id);
      resizeObs.disconnect();
      document.removeEventListener('pointerdown', closeMenu, true);
      win.remove();
      windows.delete(id);
    }
    closeBtn.addEventListener('click', () => close());
    win.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Escape') return;
      if (!menu.hidden) return void (menu.hidden = true);
      const t = ev.target;
      if (t.matches?.('input, textarea, select')) return void t.blur();
      close();
    });

    function refreshChrome() {
      const d = docs.get(id) ?? doc;
      const data = d.data;
      title.textContent = data.name || 'Unnamed';
      const cls = [data.species, data.cls].filter(Boolean).join(' ');
      sub.textContent = `Level ${data.level}${cls ? ` ${cls}` : ''}${d.ownerName ? ` · ${d.ownerName}` : d.ownerId ? '' : ' · GM'}`;
      win.style.setProperty('--sheet-color', data.color);
      const editable = canEdit(id);
      badge.textContent = !editable ? 'View only' : d.private ? 'Private' : '';
      badge.hidden = !badge.textContent;
      badge.dataset.kind = editable ? 'private' : 'view';
      privateBox.checked = !!d.private;
      privateBox.disabled = !editable;
      for (const b of menu.querySelectorAll('.shw-edit-only')) b.hidden = !editable;
      const ownerField = menu.querySelector('.shw-owner-field');
      ownerField.hidden = !ctx.isGM();
      if (ctx.isGM()) {
        const opts = [{ value: '', label: 'GM (NPC)' }, ...ctx.players.filter((p) => p.role !== 'gm').map((p) => ({ value: p.id, label: p.name }))];
        if (d.ownerId && !opts.some((o) => o.value === d.ownerId)) opts.push({ value: d.ownerId, label: d.ownerName ?? 'Unknown player' });
        const sig = opts.map((o) => `${o.value}:${o.label}`).join('|');
        if (ownerSelect.dataset.sig !== sig) {
          ui.clear(ownerSelect).append(...opts.map((o) => el('option', { value: o.value, text: o.label })));
          ownerSelect.dataset.sig = sig;
        }
        if (document.activeElement !== ownerSelect) ownerSelect.value = d.ownerId ?? '';
      }
    }

    const entry = {
      win,
      view,
      status,
      focus: () => {
        focus();
        win.focus({ preventScroll: true });
      },
      refresh: () => {
        view.refresh();
        refreshChrome();
      },
      close,
    };
    windows.set(id, entry);
    entry.refresh();
    if (pane) view.showPane(pane);
    win.focus({ preventScroll: true });
    renderListSoon();
    return entry;
  }

  bus.on('room:presence', () => {
    for (const w of windows.values()) w.refresh();
    renderListSoon();
  });

  // --------------------------------------------------------- panel list
  ui.tab('sheets', { label: 'Sheets', order: 25, icon: '❦' });
  const toolbar = ui.section('sheets', { id: 'sheets-actions', order: 10 });
  const listBox = el('div', { class: 'sheets-scroll' });
  ui.section('sheets', { id: 'sheets-list', order: 20, grow: true }).append(listBox);

  // Sheets v3: builder wizard, level-up, rests (sheets-wizard.js).
  const wizards = createWizards(ctx, {
    sheets: { get, flush },
    onCreated: async (sheet, { placeToken }) => {
      docs.set(sheet.id, sheet);
      summaries.set(sheet.id, { ...sheet, data: undefined });
      renderList();
      await open(sheet.id);
      if (placeToken && ctx.state.sheetLinks?.place) {
        const r = ctx.board?.visibleRect?.();
        if (r) await ctx.state.sheetLinks.place(sheet.id, r.x + r.w / 2, r.y + r.h / 2);
      }
    },
  });
  const partyRestBtn = (kind) => {
    let armed = null;
    const label = kind === 'short' ? 'Party short rest' : 'Party long rest';
    const b = el('button', { type: 'button', class: 'btn btn-ghost btn-sm sheets-gm-only', text: label, title: `Every player character takes a ${kind} rest (click twice)` });
    b.addEventListener('click', () => {
      if (armed) {
        clearTimeout(armed);
        armed = null;
        b.textContent = label;
        return void wizards.partyRest(kind);
      }
      b.textContent = 'Click again';
      armed = setTimeout(() => ((armed = null), (b.textContent = label)), 3000);
    });
    return b;
  };
  const gmRow = el('div', { class: 'sheets-toolbar sheets-gm-row' }, partyRestBtn('short'), partyRestBtn('long'));
  const syncGmRow = () => (gmRow.hidden = !ctx.isGM());
  toolbar.append(
    el(
      'div',
      { class: 'sheets-toolbar' },
      el('button', { type: 'button', class: 'btn btn-primary btn-sm', text: 'Build a character', title: 'Step-by-step SRD character builder', onclick: () => wizards.openBuilder() }),
      el('button', { type: 'button', class: 'btn btn-secondary btn-sm', text: '+ Blank sheet', onclick: () => create({}) }),
      el('button', { type: 'button', class: 'btn btn-secondary btn-sm', text: 'Import JSON', title: 'Create a sheet from an exported JSON file', onclick: importNew }),
      ctx.state.spells ? el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Spells', title: 'SRD spell browser (B)', onclick: () => ctx.state.spells.browse() }) : null
    ),
    gmRow,
    el('p', { class: 'hint sheets-hint', text: ctx.isGM() ? 'Your new sheets are NPCs; hand one to a player from its ⋮ menu.' : 'Click a sheet to open it. Click any bonus on a sheet to roll it.' })
  );
  syncGmRow();
  ui.command?.({ id: 'sheets-build', label: 'Build a character (SRD wizard)', keywords: 'new character builder wizard create pc', run: () => wizards.openBuilder() });
  ui.command?.({ id: 'sheets-party-long-rest', label: 'Party long rest', keywords: 'rest sleep recover slots hp', roles: ['gm'], run: () => wizards.partyRest('long') });
  ui.command?.({ id: 'sheets-party-short-rest', label: 'Party short rest', keywords: 'rest hit dice', roles: ['gm'], run: () => wizards.partyRest('short') });
  bus.on('room:joined', () => {
    syncGmRow();
    const hint = toolbar.querySelector('.sheets-hint');
    if (hint) hint.textContent = ctx.isGM() ? 'Your new sheets are NPCs; hand one to a player from its ⋮ menu.' : 'Click a sheet to open it. Click any bonus on a sheet to roll it.';
  });

  let listTimer = null;
  function renderListSoon() {
    if (listTimer) return;
    listTimer = requestAnimationFrame(() => {
      listTimer = null;
      renderList();
    });
  }

  function card(s) {
    const pct = s.hpMax > 0 ? Math.max(0, Math.min(1, s.hp / s.hpMax)) : 0;
    const tier = s.hp <= 0 ? 'down' : pct <= 0.25 ? 'low' : pct <= 0.5 ? 'mid' : 'ok';
    const line = [s.species, s.cls].filter(Boolean).join(' ');
    return el(
      'li',
      {},
      el(
        'button',
        {
          type: 'button',
          class: `sheet-card${windows.has(s.id) ? ' open' : ''}`,
          style: { '--sheet-color': s.color },
          title: `Open ${s.name}`,
          onclick: () => open(s.id),
          // F-019: drag a sheet onto the map to place a linked token (sheetlink module).
          draggable: 'true',
          dataset: { sheetId: s.id },
          ondragstart: (ev) => {
            ev.dataTransfer.setData('application/x-rollhaven-sheet', s.id);
            ev.dataTransfer.setData('text/plain', s.name || 'Character');
            ev.dataTransfer.effectAllowed = 'copy';
          },
        },
        el('span', { class: 'sheet-card-ac', title: 'Armor class' }, el('strong', { text: String(s.ac) }), el('small', { text: 'AC' })),
        el(
          'span',
          { class: 'sheet-card-main' },
          el('span', { class: 'sheet-card-name' }, s.name || 'Unnamed', s.private ? el('span', { class: 'sheet-card-lock', title: 'Private: owner & GM only', text: 'private' }) : null),
          el('span', { class: 'sheet-card-sub', text: `Lv ${s.level}${line ? ` ${line}` : ''}${s.ownerName ? ` · ${s.ownerName}` : s.ownerId ? '' : ' · GM'}` }),
          el(
            'span',
            { class: 'sheet-card-hp', dataset: { tier }, title: `${s.hp} / ${s.hpMax} HP${s.hpTemp ? ` (+${s.hpTemp} temp)` : ''}` },
            el('span', { class: 'sheet-card-hpfill', style: { width: `${pct * 100}%` } })
          )
        ),
        el('span', { class: 'sheet-card-hptext' }, el('strong', { text: String(s.hp) }), el('small', { text: `/${s.hpMax}` }))
      )
    );
  }

  function renderList() {
    bus.emit('sheets:list', [...summaries.values()]);
    ui.clear(listBox);
    const all = [...summaries.values()].sort((a, b) => a.name.localeCompare(b.name));
    if (!all.length) {
      listBox.append(el('p', { class: 'empty-note', text: 'No character sheets yet. Create one, or import a JSON export.' }));
      return;
    }
    const mine = all.filter(isMine);
    const npcs = all.filter((s) => !s.ownerId);
    const others = all.filter((s) => s.ownerId && !isMine(s));
    const group = (title, items) =>
      items.length ? el('div', { class: 'sheets-group' }, el('h4', { class: 'sheets-group-title', text: title }), el('ul', { class: 'list sheets-list' }, items.map(card))) : null;
    const groups = [
      group(ctx.isGM() ? 'Your sheets' : 'Your characters', mine),
      group(ctx.isGM() ? 'Player characters' : 'The party', others),
      group(ctx.isGM() ? 'NPCs' : 'Other characters', npcs),
    ];
    listBox.append(...groups.filter(Boolean));
  }
  renderList();

  // ------------------------------------------------------- shared hooks
  ctx.state.sheets = {
    list: () => [...summaries.values()],
    summary: (id) => summaries.get(id) ?? null,
    get,
    open,
    update,
    flush,
    roll,
    canEdit,
    derive,
    rules,
    build: (opts) => wizards.openBuilder(opts),
    levelUp: (id) => wizards.openLevelUp(id),
    rest: (id, kind) => wizards.openRest(id, kind),
  };
}
