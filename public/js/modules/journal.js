// Journal & notes (F-017), client side.
//
// A Journal tab lists every entry this player may see (the server filters),
// grouped by folder, with tags, filters and full-text search (server-side, so
// bodies need not be downloaded). Entries open in a floating window: a
// rendered view with @-links, backlinks and map pins, and an editor with
// autosave, a formatting toolbar, @-autocomplete and per-field conflict
// handling ("keep mine" / "use theirs"). Owners pick who sees an entry.
// Pins sit on the board (layer z 30); click one to open its entry, drag your
// own (or any, as GM) to move it.
//
// Text is rendered from journal-format.js's block tree with DOM APIs only.
//
// Shared hook: ctx.state.journal = { list(), get(id), open(id), create(data) }.

import { parse, LIMITS, linkMarkup, normalizeTags, parseQuery, matches } from './journal-format.js';

const AUTOSAVE_MS = 700;
const RETRY_MS = 3000;
const PIN_R = 10; // head radius, screen px
const FIELD_LABEL = { title: 'title', body: 'text', folder: 'folder', tags: 'tags' };

export function init(ctx) {
  const { socket, ui, el, bus, board } = ctx;
  ui.stylesheet('/css/modules/journal.css');

  const CLIENT = `c${Math.random().toString(36).slice(2, 10)}`;
  const entries = new Map(); // id -> summary (as the server sends it to us)
  const loaded = new Map(); // id -> { body, revs, backlinks }
  const fresh = new Set(); // received this session, not opened yet
  let pins = [];
  let pinsMapId = null;
  let scenes = []; // GM: [{ id, name }] from map:library
  let synced = false;

  const store = {
    get(key, fallback) {
      try {
        const v = JSON.parse(localStorage.getItem(`rollhaven:journal:${key}`));
        return v ?? fallback;
      } catch {
        return fallback;
      }
    },
    set(key, value) {
      try {
        localStorage.setItem(`rollhaven:journal:${key}`, JSON.stringify(value));
      } catch {
        /* storage disabled */
      }
    },
  };
  let showLabels = store.get('labels', true);
  const collapsed = new Set(store.get('collapsed', []));

  const request = async (event, data, okMessage) => {
    try {
      const res = await socket.request(event, data);
      if (okMessage) ui.toast(okMessage, { type: 'success' });
      return res;
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
      return null;
    }
  };

  // ---------------------------------------------------------- vocabulary
  function visInfo(e) {
    if (e.vis === 'private') return e.gmOwned ? { label: 'GM secret', cls: 'secret', hint: 'Only GMs can see this' } : { label: 'Private', cls: 'private', hint: 'Only you can see this' };
    if (e.vis === 'all') return e.collab ? { label: 'Party', cls: 'party', hint: 'Everyone sees it and can edit it' } : { label: 'Everyone', cls: 'all', hint: 'Everyone at the table sees it' };
    return { label: e.collab ? 'Selected · edit' : 'Selected', cls: 'selected', hint: 'Only chosen players (and the GM) see it' };
  }
  const badge = (e) => {
    const v = visInfo(e);
    return el('span', { class: `jr-badge jr-vis-${v.cls}`, title: v.hint, text: v.label });
  };
  const folderLabel = (f) => (f ? f.split('/').join(' › ') : 'Unfiled');

  // ============================================================ the panel
  ui.tab('journal', { label: 'Journal', order: 42, icon: '❡' });
  const tools = ui.section('journal', { id: 'journal-tools', order: 10 });
  const listBox = ui.section('journal', { id: 'journal-list', order: 20, grow: true });
  listBox.classList.add('jr-list');
  /** Element.append() would print null as text: drop empty slots. */
  const add = (parent, ...nodes) => {
    parent.append(...nodes.flat().filter((n) => n !== null && n !== undefined && n !== false));
    return parent;
  };

  const search = el('input', { type: 'search', class: 'jr-search', placeholder: 'Search the journal… (#tag)', 'aria-label': 'Search the journal', maxlength: 200 });
  const filterSel = el(
    'select',
    { class: 'jr-filter', 'aria-label': 'Show' },
    el('option', { value: 'all', text: 'All entries' }),
    el('option', { value: 'mine', text: ctx.isGM() ? 'Written by me' : 'My notes' }),
    ctx.isGM() ? el('option', { value: 'secret', text: 'GM secrets' }) : el('option', { value: 'private', text: 'Private notes' }),
    el('option', { value: 'shared', text: 'Shared' }),
    el('option', { value: 'party', text: 'Party notes' }),
    el('option', { value: 'recaps', text: 'Session recaps' })
  );
  const newBtn = el('button', { type: 'button', class: 'btn btn-primary btn-sm', text: ctx.isGM() ? '+ Entry' : '+ Note', title: 'New journal entry', onclick: () => createEntry() });
  const recapBtn = ctx.isGM()
    ? el('button', { type: 'button', class: 'btn btn-secondary btn-sm', text: '✦ Session recap', title: 'Start a dated recap for this session', onclick: () => createRecap() })
    : null;
  const labelsBox = el('input', { type: 'checkbox', checked: showLabels });
  labelsBox.addEventListener('change', () => {
    showLabels = labelsBox.checked;
    store.set('labels', showLabels);
    board.requestRender();
  });
  const tagBar = el('div', { class: 'jr-tagbar' });
  add(
    tools,
    el('div', { class: 'jr-tools' }, search, newBtn),
    el('div', { class: 'jr-tools' }, filterSel, recapBtn, el('label', { class: 'jr-check', title: 'Show pin titles on the map' }, labelsBox, el('span', { text: 'Pin labels' }))),
    tagBar
  );

  // -------------------------------------------------------------- search
  let query = '';
  let results = null; // server results [{ id, snippet }] for `query`, or null while waiting
  let searchTimer = 0;
  let searchSeq = 0;
  search.addEventListener('input', () => {
    query = search.value.trim();
    results = null;
    clearTimeout(searchTimer);
    if (query) searchTimer = setTimeout(runSearch, 220);
    renderList();
  });
  async function runSearch() {
    const seq = ++searchSeq;
    const q = query;
    try {
      const res = await socket.request('journal:search', { q });
      if (seq !== searchSeq || q !== query) return;
      results = res.results ?? [];
    } catch (err) {
      if (seq === searchSeq) results = [];
      ui.toast(err.message, { type: 'error' });
    }
    renderList();
  }
  filterSel.addEventListener('change', renderList);

  function passesFilter(e) {
    switch (filterSel.value) {
      case 'mine':
        return e.mine;
      case 'secret':
        return e.gmOwned && e.vis === 'private';
      case 'private':
        return e.mine && e.vis === 'private';
      case 'shared':
        return e.vis !== 'private';
      case 'party':
        return e.collab && e.vis !== 'private';
      case 'recaps':
        return !!e.recap;
      default:
        return true;
    }
  }

  function toggleTag(tag) {
    const words = search.value.split(/\s+/).filter(Boolean);
    const t = `#${tag}`;
    const next = words.includes(t) ? words.filter((w) => w !== t) : [...words, t];
    search.value = next.join(' ');
    search.dispatchEvent(new Event('input'));
  }

  // ---------------------------------------------------------------- list
  let listFrame = 0;
  const renderListSoon = () => {
    if (!listFrame) listFrame = requestAnimationFrame(() => ((listFrame = 0), renderList()));
  };

  function row(e, snip) {
    const pinCount = pins.filter((p) => p.entryId === e.id).length;
    return el(
      'button',
      {
        type: 'button',
        class: `jr-row${fresh.has(e.id) ? ' jr-fresh' : ''}${win.id === e.id ? ' jr-current' : ''}`,
        onclick: () => openEntry(e.id),
        title: e.title,
      },
      el(
        'span',
        { class: 'jr-row-head' },
        el('span', { class: 'jr-row-title', text: e.title }),
        pinCount ? el('span', { class: 'jr-row-pin', title: `${pinCount} pin(s) on this map`, text: `⚲${pinCount > 1 ? pinCount : ''}` }) : null,
        badge(e)
      ),
      snip || e.excerpt ? el('span', { class: 'jr-row-text', text: snip || e.excerpt }) : null,
      el(
        'span',
        { class: 'jr-row-meta' },
        e.tags.map((t) => el('span', { class: 'jr-tag', text: `#${t}` })),
        !e.mine ? el('span', { class: 'jr-owner', text: e.gmOwned ? 'GM' : e.owner }) : null
      )
    );
  }

  function renderTags(list) {
    ui.clear(tagBar);
    const counts = new Map();
    for (const e of list) for (const t of e.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
    const active = new Set(parseQuery(query).tags);
    const tags = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 24);
    tagBar.hidden = !tags.length;
    for (const [t, n] of tags) {
      tagBar.append(el('button', { type: 'button', class: `jr-tag jr-tag-btn${active.has(t) ? ' on' : ''}`, title: `${n} entr${n === 1 ? 'y' : 'ies'}`, text: `#${t}`, onclick: () => toggleTag(t) }));
    }
  }

  function sortEntries(list) {
    return list.sort((a, b) => {
      if (a.recap && b.recap) return (b.recap.n ?? 0) - (a.recap.n ?? 0);
      return a.title.localeCompare(b.title, undefined, { sensitivity: 'base', numeric: true });
    });
  }

  function renderList() {
    ui.clear(listBox);
    const all = [...entries.values()].filter(passesFilter);
    renderTags(all);
    if (!synced) {
      listBox.append(el('p', { class: 'empty-note', text: 'Opening the journal…' }));
      return;
    }
    if (query) {
      const parsed = parseQuery(query);
      let hits;
      if (results) {
        hits = results.map((r) => ({ e: entries.get(r.id), snip: r.snippet })).filter((h) => h.e && passesFilter(h.e));
      } else {
        // While the server searches bodies: instant matches on what we have.
        hits = all.filter((e) => matches({ ...e, body: '' }, parsed)).map((e) => ({ e, snip: '' }));
      }
      listBox.append(el('p', { class: 'jr-count', text: results ? `${hits.length} result${hits.length === 1 ? '' : 's'}` : 'Searching…' }));
      for (const h of hits) listBox.append(row(h.e, h.snip));
      if (results && !hits.length) listBox.append(el('p', { class: 'empty-note', text: 'Nothing matches.' }));
      return;
    }
    if (!all.length) {
      listBox.append(
        el('p', {
          class: 'empty-note',
          text: entries.size
            ? 'No entries match this filter.'
            : ctx.isGM()
              ? 'The journal is empty. Add NPCs, places and quests, or start a session recap.'
              : 'Nothing here yet. Write yourself a note, or wait for the GM to share lore.',
        })
      );
      return;
    }
    const groups = new Map();
    for (const e of all) {
      if (!groups.has(e.folder)) groups.set(e.folder, []);
      groups.get(e.folder).push(e);
    }
    const names = [...groups.keys()].sort((a, b) => (!a ? 1 : !b ? -1 : a.localeCompare(b, undefined, { sensitivity: 'base' })));
    for (const name of names) {
      const items = sortEntries(groups.get(name));
      const details = el(
        'details',
        { class: 'jr-folder', open: !collapsed.has(name) },
        el('summary', {}, el('span', { class: 'jr-folder-name', text: folderLabel(name) }), el('span', { class: 'jr-folder-count', text: String(items.length) })),
        items.map((e) => row(e))
      );
      details.addEventListener('toggle', () => {
        if (details.open) collapsed.delete(name);
        else collapsed.add(name);
        store.set('collapsed', [...collapsed]);
      });
      listBox.append(details);
    }
  }

  // ============================================================ the window
  const win = {
    id: null,
    mode: 'read',
    history: [],
    node: null,
    draft: null, // editor state while editing
  };

  const winTitle = el('span', { class: 'jr-win-title' });
  const winBadge = el('span', { class: 'jr-win-badges' });
  const backBtn = el('button', { type: 'button', class: 'jr-icon-btn', title: 'Back', 'aria-label': 'Back', text: '‹', onclick: () => goBack() });
  const closeBtn = el('button', { type: 'button', class: 'jr-icon-btn', title: 'Close (Esc)', 'aria-label': 'Close', text: '×', onclick: () => closeWindow() });
  const winHead = el('header', { class: 'jr-win-head' }, backBtn, winTitle, winBadge, closeBtn);
  const winBody = el('div', { class: 'jr-win-body' });
  win.node = el('div', { class: 'jr-win', role: 'dialog', 'aria-label': 'Journal entry', hidden: true, [ctx.keys?.attr ?? 'data-no-board-keys']: '' }, winHead, winBody);
  document.body.append(win.node);
  win.node.addEventListener('pointerdown', () => ui.raise(win.node), true); // shared stacking order with other windows

  // Drag the window by its header (kept inside the viewport).
  winHead.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0 || ev.target.closest('button')) return;
    const r = win.node.getBoundingClientRect();
    const dx = ev.clientX - r.left;
    const dy = ev.clientY - r.top;
    winHead.setPointerCapture(ev.pointerId);
    const move = (e) => {
      const x = Math.min(Math.max(0, e.clientX - dx), window.innerWidth - 80);
      const y = Math.min(Math.max(0, e.clientY - dy), window.innerHeight - 40);
      Object.assign(win.node.style, { left: `${x}px`, top: `${y}px`, right: 'auto' });
    };
    const up = () => {
      winHead.removeEventListener('pointermove', move);
      winHead.removeEventListener('pointerup', up);
      winHead.removeEventListener('pointercancel', up);
    };
    winHead.addEventListener('pointermove', move);
    winHead.addEventListener('pointerup', up);
    winHead.addEventListener('pointercancel', up);
  });
  win.node.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape' || ev.defaultPrevented) return;
    ev.preventDefault();
    if (placing) cancelPlacing();
    else closeWindow();
  });

  async function openEntry(id, { edit = false, push = true, focusTitle = false } = {}) {
    if (!entries.has(id)) {
      ui.toast('That entry is not available', { type: 'error' });
      return;
    }
    if (win.id && win.id !== id && !(await leaveDraft())) return;
    const res = await request('journal:get', { id });
    if (!res) return;
    loaded.set(id, { body: res.entry.body, revs: { ...res.entry.revs }, backlinks: res.backlinks ?? [] });
    entries.set(id, { ...entries.get(id), ...res.entry, body: undefined });
    if (push && win.id && win.id !== id) win.history.push(win.id);
    if (win.id !== id) win.draft = null;
    win.id = id;
    fresh.delete(id);
    win.mode = edit && res.entry.canEdit ? 'edit' : 'read';
    win.node.hidden = false;
    ui.raise(win.node);
    renderWindow({ focusTitle });
    renderList();
  }

  async function goBack() {
    const prev = win.history.pop();
    if (prev && entries.has(prev)) await openEntry(prev, { push: false });
  }

  async function closeWindow() {
    if (!(await leaveDraft())) return;
    win.node.hidden = true;
    win.id = null;
    win.draft = null;
    win.history = [];
    renderList();
  }

  /** Save pending edits before switching away. False if a conflict still needs a decision. */
  async function leaveDraft() {
    const d = win.draft;
    if (!d) return true;
    if (Object.keys(d.conflicts).length) {
      ui.toast('Resolve the edit conflict first (keep yours or use theirs)', { type: 'error' });
      return false;
    }
    if (d.dirty.size) await save();
    return true;
  }

  function renderWindow({ focusTitle = false } = {}) {
    const e = entries.get(win.id);
    if (!e) return;
    winTitle.textContent = e.title;
    add(ui.clear(winBadge), badge(e), e.recap ? el('span', { class: 'jr-badge jr-recap', text: `Session ${e.recap.n}` }) : null);
    backBtn.hidden = !win.history.length;
    ui.clear(winBody);
    if (win.mode === 'edit') buildEditor(e, { focusTitle });
    else buildReader(e);
  }

  // -------------------------------------------------------------- reader
  function buildReader(e) {
    const data = loaded.get(e.id);
    const article = el('article', { class: 'jr-article' });
    renderBody(article, data?.body ?? '');
    if (!data?.body) article.append(el('p', { class: 'jr-muted', text: e.canEdit ? 'Nothing written yet. Press Edit to start.' : 'Nothing written yet.' }));

    const meta = el(
      'div',
      { class: 'jr-meta' },
      e.folder ? el('span', { class: 'jr-meta-folder', text: `❧ ${folderLabel(e.folder)}` }) : null,
      e.tags.map((t) => el('button', { type: 'button', class: 'jr-tag jr-tag-btn', text: `#${t}`, onclick: () => toggleTag(t) })),
      el('span', { class: 'jr-meta-time', text: `${e.mine ? '' : `${e.gmOwned ? 'GM' : e.owner} · `}edited ${relTime(e.updatedAt)}${e.updatedBy ? ` by ${e.updatedBy}` : ''}` })
    );

    const actions = el(
      'div',
      { class: 'jr-actions' },
      e.canEdit ? el('button', { type: 'button', class: 'btn btn-primary btn-sm', text: '✎ Edit', onclick: () => setMode('edit') }) : null,
      ctx.state.map?.active ? el('button', { type: 'button', class: 'btn btn-secondary btn-sm', text: '⚲ Pin to map', title: 'Place a pin on the current scene that opens this entry', onclick: () => startPlacing(e.id) }) : null,
      e.canDelete ? deleteButton(e) : null
    );

    add(winBody, meta, e.canShare ? shareBox(e) : null, article, pinsBox(e), backlinksBox(data), actions);
  }

  function setMode(mode) {
    if (mode === win.mode) return;
    if (mode === 'read' && win.draft) {
      leaveDraft().then((ok) => {
        if (!ok) return;
        win.mode = 'read';
        win.draft = null;
        renderWindow();
      });
      return;
    }
    win.mode = mode;
    renderWindow();
  }

  function backlinksBox(data) {
    const list = data?.backlinks ?? [];
    if (!list.length) return null;
    return el(
      'div',
      { class: 'jr-backlinks' },
      el('span', { class: 'jr-sub', text: 'Linked from' }),
      list.map((b) => el('button', { type: 'button', class: 'jr-link', text: b.title, onclick: () => openEntry(b.id) }))
    );
  }

  function pinsBox(e) {
    const mine = pins.filter((p) => p.entryId === e.id);
    if (!mine.length) return null;
    return el(
      'div',
      { class: 'jr-pins' },
      el('span', { class: 'jr-sub', text: `Pinned on this map (${mine.length})` }),
      mine.map((p, i) =>
        el(
          'span',
          { class: 'jr-pin-item' },
          el('button', { type: 'button', class: 'jr-link', text: `⚲ Pin ${i + 1}`, title: 'Show on the map', onclick: () => focusPin(p) }),
          p.canMove ? el('button', { type: 'button', class: 'jr-icon-btn jr-small', title: 'Remove this pin', 'aria-label': 'Remove pin', text: '×', onclick: () => request('journal:pin:remove', { id: p.id }) }) : null
        )
      )
    );
  }

  function focusPin(p) {
    board.centerOn(p.x, p.y);
    flash = { id: p.id, t: performance.now() };
    board.requestRender();
  }

  function deleteButton(e) {
    let armed = false;
    const btn = el('button', {
      type: 'button',
      class: 'btn btn-danger btn-sm jr-delete',
      text: 'Delete',
      onclick: async () => {
        if (!armed) {
          armed = true;
          btn.textContent = 'Click again to delete';
          setTimeout(() => {
            armed = false;
            if (btn.isConnected) btn.textContent = 'Delete';
          }, 3000);
          return;
        }
        if (await request('journal:remove', { id: e.id }, 'Entry deleted')) forget(e.id);
      },
    });
    return btn;
  }

  // ------------------------------------------------------------ sharing
  function shareBox(e) {
    const v = visInfo(e);
    const others = (ctx.players ?? []).filter((p) => p.role !== 'gm' && p.id !== ctx.me?.id);
    const radios = [
      ['private', e.gmOwned ? 'GM only (secret)' : 'Only me'],
      ['all', 'Everyone at the table'],
      ['players', 'Selected players'],
    ];
    const name = `jr-vis-${e.id}`;
    const picks = el('div', { class: 'jr-picks', hidden: e.vis !== 'players' });
    const chosen = new Set(e.players ?? []);
    for (const p of others) {
      const box = el('input', { type: 'checkbox', checked: chosen.has(p.id) });
      box.addEventListener('change', () => {
        if (box.checked) chosen.add(p.id);
        else chosen.delete(p.id);
        apply({ vis: 'players', players: [...chosen] });
      });
      picks.append(el('label', { class: 'jr-check' }, box, el('span', { text: p.name }), p.online ? null : el('small', { class: 'jr-muted', text: ' (offline)' })));
    }
    if (!others.length) picks.append(el('p', { class: 'jr-muted', text: 'No other players have joined yet.' }));
    const collab = el('input', { type: 'checkbox', checked: !!e.collab, disabled: e.vis === 'private' });
    collab.addEventListener('change', () => apply({ collab: collab.checked }));

    async function apply(patch) {
      const res = await request('journal:share', { id: e.id, vis: e.vis, players: [...chosen], collab: !!e.collab, ...patch });
      if (res) {
        entries.set(e.id, { ...entries.get(e.id), ...res.entry, body: undefined });
        renderWindow();
        renderList();
      }
    }

    return el(
      'details',
      { class: 'jr-share', open: win.shareOpen ?? false, ontoggle: (ev) => (win.shareOpen = ev.currentTarget.open) },
      el('summary', {}, el('span', { text: 'Visible to: ' }), el('strong', { class: `jr-vis-text jr-vis-${v.cls}`, text: v.label })),
      el(
        'div',
        { class: 'jr-share-body' },
        radios.map(([value, label]) => {
          const r = el('input', { type: 'radio', name, value, checked: e.vis === value });
          r.addEventListener('change', () => r.checked && apply({ vis: value }));
          return el('label', { class: 'jr-check' }, r, el('span', { text: label }));
        }),
        picks,
        el('label', { class: 'jr-check', title: 'Everyone who can see it may edit the text (good for party notes)' }, collab, el('span', { text: 'They may edit it too' }))
      )
    );
  }

  // ------------------------------------------------------------- editor
  function buildEditor(e, { focusTitle }) {
    const data = loaded.get(e.id) ?? { body: '', revs: { ...e.revs } };
    let d = win.draft;
    const keep = d && d.id === e.id;
    if (!keep) {
      d = win.draft = { id: e.id, base: { ...(data.revs ?? e.revs) }, dirty: new Set(), conflicts: {}, timer: 0, inflight: false, again: false, preview: false, inputs: {} };
    }
    const prev = keep ? { ...Object.fromEntries(Object.entries(d.inputs).map(([k, n]) => [k, n.value])) } : null;

    const title = el('input', { class: 'jr-in jr-in-title', maxlength: LIMITS.title, value: prev?.title ?? e.title, 'aria-label': 'Title', placeholder: 'Title' });
    const folderList = el('datalist', { id: `jr-folders-${e.id}` }, [...new Set([...entries.values()].map((x) => x.folder).filter(Boolean))].sort().map((f) => el('option', { value: f })));
    const folder = el('input', { class: 'jr-in', maxlength: LIMITS.folder, value: prev?.folder ?? e.folder, list: folderList.id, placeholder: 'Folder (e.g. NPCs/Waterdeep)', 'aria-label': 'Folder' });
    const tags = el('input', { class: 'jr-in', value: prev?.tags ?? e.tags.join(', '), placeholder: 'Tags, comma separated', 'aria-label': 'Tags' });
    const body = el('textarea', { class: 'jr-in jr-text', maxlength: LIMITS.body, spellcheck: true, 'aria-label': 'Text', placeholder: 'Write… Type @ to link an entry, sheet, scene, handout or token.' });
    body.value = prev?.body ?? data.body ?? '';
    d.inputs = { title, folder, tags, body };

    for (const f of ['title', 'folder', 'tags', 'body']) {
      d.inputs[f].addEventListener('input', () => {
        d.dirty.add(f);
        schedule();
        if (f === 'title') winTitle.textContent = title.value || 'Untitled';
        if (f === 'body' && d.preview) renderPreview();
      });
    }
    // Flush when leaving a field.
    for (const n of [title, folder, tags]) n.addEventListener('change', () => save());

    const status = (win.statusNode = el('span', { class: 'jr-status', 'aria-live': 'polite' }));
    const conflictsBox = (win.conflictNode = el('div', { class: 'jr-conflicts' }));
    const preview = el('article', { class: 'jr-article jr-preview', hidden: !d.preview });
    const renderPreview = () => {
      ui.clear(preview);
      renderBody(preview, body.value);
    };
    if (d.preview) renderPreview();
    const previewBtn = el('button', {
      type: 'button',
      class: `jr-tool${d.preview ? ' on' : ''}`,
      text: 'Preview',
      'aria-pressed': String(d.preview),
      onclick: () => {
        d.preview = !d.preview;
        preview.hidden = !d.preview;
        previewBtn.classList.toggle('on', d.preview);
        previewBtn.setAttribute('aria-pressed', String(d.preview));
        if (d.preview) renderPreview();
      },
    });

    const tool = (text, titleText, fn) => el('button', { type: 'button', class: 'jr-tool', text, title: titleText, onmousedown: (ev) => ev.preventDefault(), onclick: fn });
    const toolbar = el(
      'div',
      { class: 'jr-toolbar', role: 'toolbar', 'aria-label': 'Formatting' },
      tool('B', 'Bold (Ctrl+B)', () => wrapSel(body, '**', '**')),
      tool('I', 'Italic (Ctrl+I)', () => wrapSel(body, '*', '*')),
      tool('S', 'Strike', () => wrapSel(body, '~~', '~~')),
      tool('H', 'Heading', () => prefixLines(body, '## ')),
      tool('•', 'Bullet list', () => prefixLines(body, '- ')),
      tool('☐', 'Task list', () => prefixLines(body, '- [ ] ')),
      tool('❝', 'Quote', () => prefixLines(body, '> ')),
      tool('—', 'Divider', () => insertText(body, '\n---\n')),
      tool('@', 'Link to an entry, sheet, scene, handout or token', () => {
        insertText(body, '@');
        suggest.update();
      }),
      el('span', { class: 'jr-spacer' }),
      previewBtn
    );
    body.addEventListener('keydown', (ev) => {
      if (suggest.keydown(ev)) return;
      if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && (ev.key === 'b' || ev.key === 'i')) {
        ev.preventDefault();
        if (ev.key === 'b') wrapSel(body, '**', '**');
        else wrapSel(body, '*', '*');
      }
      if ((ev.ctrlKey || ev.metaKey) && ev.key === 's') {
        ev.preventDefault();
        save();
      }
    });
    const suggest = createSuggest(body, e.id);

    const actions = el(
      'div',
      { class: 'jr-actions' },
      el('button', { type: 'button', class: 'btn btn-primary btn-sm', text: 'Done', onclick: () => setMode('read') }),
      status,
      e.canDelete ? deleteButton(e) : null
    );

    add(
      winBody,
      e.canShare ? shareBox(e) : null,
      conflictsBox,
      el('div', { class: 'jr-form' }, title, el('div', { class: 'jr-row2' }, folder, tags), folderList),
      toolbar,
      el('div', { class: 'jr-text-wrap' }, body, suggest.node),
      preview,
      actions
    );
    renderConflicts();
    setStatus(d.dirty.size ? 'dirty' : 'saved');
    if (focusTitle) {
      title.focus();
      title.select();
    } else if (!keep) body.focus();
  }

  const fieldValue = (d, f) => {
    const n = d.inputs[f];
    if (!n) return undefined;
    if (f === 'tags') return normalizeTags(n.value);
    return n.value;
  };
  const sameValue = (a, b) => (Array.isArray(a) ? Array.isArray(b) && a.join('\u0001') === b.join('\u0001') : a === b);

  function setStatus(state, message) {
    const node = win.statusNode;
    if (!node?.isConnected) return;
    const text = { dirty: 'Unsaved…', saving: 'Saving…', saved: 'Saved', offline: 'Offline — retrying', conflict: 'Conflict — choose below', error: message || 'Not saved' }[state] ?? '';
    node.textContent = text;
    node.dataset.state = state;
  }

  function schedule() {
    const d = win.draft;
    if (!d) return;
    setStatus('dirty');
    clearTimeout(d.timer);
    d.timer = setTimeout(() => save(), AUTOSAVE_MS);
  }

  /** Send the dirty fields. `force` overwrites (the user chose "keep mine"); `only` limits it to one field. */
  async function save({ force = false, only = null } = {}) {
    const d = win.draft;
    if (!d || !d.dirty.size) return;
    if (d.inflight) {
      d.again = true;
      return;
    }
    clearTimeout(d.timer);
    const fields = {};
    const base = {};
    for (const f of d.dirty) {
      if (only && f !== only) continue;
      if (d.conflicts[f] && !force) continue;
      fields[f] = fieldValue(d, f);
      base[f] = d.base[f];
    }
    if (!Object.keys(fields).length) return;
    d.inflight = true;
    setStatus('saving');
    try {
      const res = await socket.request('journal:update', { id: d.id, fields, base, force, client: CLIENT });
      for (const f of Object.keys(fields)) {
        const c = res.conflicts?.[f];
        if (c) {
          d.conflicts[f] = c;
          continue;
        }
        delete d.conflicts[f];
        d.base[f] = res.revs[f];
        const cache = loaded.get(d.id);
        if (cache) {
          if (f === 'body') cache.body = fields.body;
          cache.revs[f] = res.revs[f];
        }
        if (sameValue(fieldValue(d, f), fields[f])) d.dirty.delete(f);
      }
      renderConflicts();
      setStatus(Object.keys(d.conflicts).length ? 'conflict' : d.dirty.size ? 'dirty' : 'saved');
    } catch (err) {
      if (!socket.connected || /did not respond/i.test(err.message)) {
        setStatus('offline');
        d.timer = setTimeout(() => save(), RETRY_MS);
      } else {
        setStatus('error', err.message);
        ui.toast(err.message, { type: 'error' });
        if (/not found/i.test(err.message)) forget(d.id);
      }
    } finally {
      d.inflight = false;
      if (d.again && win.draft === d) {
        d.again = false;
        schedule();
      }
    }
  }

  function renderConflicts() {
    const d = win.draft;
    const node = win.conflictNode;
    if (!d || !node?.isConnected) return;
    ui.clear(node);
    for (const [f, c] of Object.entries(d.conflicts)) {
      node.append(
        el(
          'div',
          { class: 'jr-conflict', role: 'alert' },
          el('span', { text: `${c.by || 'Someone'} changed the ${FIELD_LABEL[f]} while you were editing it.` }),
          el('button', {
            type: 'button',
            class: 'btn btn-sm btn-secondary',
            text: 'Keep mine',
            title: 'Overwrite their version with yours',
            onclick: () => {
              delete d.conflicts[f];
              renderConflicts();
              save({ force: true, only: f });
            },
          }),
          el('button', {
            type: 'button',
            class: 'btn btn-sm btn-ghost',
            text: 'Use theirs',
            title: 'Your version is copied to the clipboard',
            onclick: async () => {
              const mine = d.inputs[f]?.value ?? '';
              try {
                await navigator.clipboard.writeText(mine);
                ui.toast('Your version was copied to the clipboard');
              } catch {
                /* clipboard blocked: nothing else to do */
              }
              setInput(d, f, c.value);
              d.base[f] = c.rev;
              d.dirty.delete(f);
              delete d.conflicts[f];
              renderConflicts();
              setStatus(d.dirty.size ? 'dirty' : 'saved');
            },
          })
        )
      );
    }
  }

  /** Replace an input's value, keeping the caret where it was. */
  function setInput(d, f, value) {
    const n = d.inputs[f];
    if (!n) return;
    const text = f === 'tags' ? (value ?? []).join(', ') : value ?? '';
    if (n.value === text) return;
    const focused = document.activeElement === n;
    const [s, t] = [n.selectionStart, n.selectionEnd];
    n.value = text;
    if (focused) n.setSelectionRange(Math.min(s, text.length), Math.min(t, text.length));
    if (f === 'title') winTitle.textContent = text;
  }

  // Text helpers for the toolbar.
  function fire(t) {
    t.dispatchEvent(new Event('input', { bubbles: true }));
    t.focus();
  }
  function wrapSel(t, before, after) {
    const [s, e] = [t.selectionStart, t.selectionEnd];
    const sel = t.value.slice(s, e) || 'text';
    t.setRangeText(`${before}${sel}${after}`, s, e, 'end');
    t.setSelectionRange(s + before.length, s + before.length + sel.length);
    fire(t);
  }
  function prefixLines(t, prefix) {
    const s = t.value.lastIndexOf('\n', t.selectionStart - 1) + 1;
    let e = t.value.indexOf('\n', Math.max(t.selectionEnd, s));
    if (e < 0) e = t.value.length;
    const lines = t.value.slice(s, e).split('\n').map((l) => (l.startsWith(prefix) ? l.slice(prefix.length) : prefix + l));
    t.setRangeText(lines.join('\n'), s, e, 'end');
    fire(t);
  }
  function insertText(t, text) {
    t.setRangeText(text, t.selectionStart, t.selectionEnd, 'end');
    fire(t);
  }

  // ------------------------------------------------------ @-autocomplete
  function candidates(selfId) {
    const out = [];
    for (const e of entries.values()) if (e.id !== selfId) out.push({ kind: 'entry', id: e.id, label: e.title, hint: 'Entry' });
    for (const s of ctx.state.sheets?.list?.() ?? []) if (s?.id) out.push({ kind: 'sheet', id: s.id, label: s.name || 'Sheet', hint: 'Sheet' });
    const sceneList = ctx.isGM() ? scenes : ctx.state.map?.active ? [ctx.state.map.active] : [];
    for (const m of sceneList) if (m?.id) out.push({ kind: 'scene', id: m.id, label: m.name || 'Scene', hint: 'Scene' });
    for (const h of ctx.state.handouts?.list?.() ?? []) if (h?.id) out.push({ kind: 'handout', id: h.id, label: h.title || 'Handout', hint: 'Handout' });
    const tokens = ctx.state.tokens;
    if (tokens?.values) for (const t of tokens.values()) if (t?.id && t.name) out.push({ kind: 'token', id: t.id, label: t.name, hint: 'Token' });
    return out;
  }

  function createSuggest(textarea, selfId) {
    const node = el('ul', { class: 'jr-suggest', role: 'listbox', hidden: true });
    let items = [];
    let index = 0;
    let at = -1;

    function update() {
      const caret = textarea.selectionStart;
      if (caret !== textarea.selectionEnd) return close();
      const before = textarea.value.slice(Math.max(0, caret - 40), caret);
      const m = /(^|[\s(])@([^\s@[\]()]{0,30})$/.exec(before);
      if (!m) return close();
      at = caret - m[2].length - 1;
      const q = m[2].toLowerCase();
      const all = candidates(selfId);
      const starts = all.filter((c) => c.label.toLowerCase().startsWith(q));
      const has = all.filter((c) => !c.label.toLowerCase().startsWith(q) && c.label.toLowerCase().includes(q));
      items = [...starts, ...has].slice(0, 8);
      if (!items.length) return close();
      index = Math.min(index, items.length - 1);
      render();
    }
    function render() {
      ui.clear(node);
      items.forEach((c, i) =>
        node.append(
          el(
            'li',
            {
              role: 'option',
              class: i === index ? 'on' : '',
              'aria-selected': String(i === index),
              onmousedown: (ev) => {
                ev.preventDefault();
                pick(i);
              },
            },
            el('span', { class: 'jr-sug-label', text: c.label }),
            el('span', { class: `jr-sug-kind jr-kind-${c.kind}`, text: c.hint })
          )
        )
      );
      node.hidden = false;
    }
    function close() {
      node.hidden = true;
      items = [];
      index = 0;
      at = -1;
    }
    function pick(i) {
      const c = items[i];
      if (!c || at < 0) return close();
      const caret = textarea.selectionStart;
      textarea.setRangeText(`${linkMarkup(c.kind, c.id, c.label)} `, at, caret, 'end');
      close();
      fire(textarea);
    }
    function keydown(ev) {
      if (node.hidden) return false;
      if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        ev.preventDefault();
        index = (index + (ev.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
        render();
        return true;
      }
      if (ev.key === 'Enter' || ev.key === 'Tab') {
        ev.preventDefault();
        pick(index);
        return true;
      }
      if (ev.key === 'Escape') {
        ev.preventDefault(); // keeps the window open
        ev.stopPropagation();
        close();
        return true;
      }
      return false;
    }
    textarea.addEventListener('input', update);
    textarea.addEventListener('click', update);
    textarea.addEventListener('blur', () => setTimeout(close, 120));
    return { node, update, keydown };
  }

  // ----------------------------------------------------------- rendering
  function renderBody(parent, text) {
    for (const b of parse(text)) {
      if (b.type === 'h') parent.append(spansTo(el(`h${b.level + 2}`, { class: 'jr-h' }), b.spans));
      else if (b.type === 'hr') parent.append(el('hr', { class: 'jr-hr' }));
      else if (b.type === 'p') parent.append(linesTo(el('p'), b.lines));
      else if (b.type === 'quote') parent.append(linesTo(el('blockquote'), b.lines));
      else if (b.type === 'ul' || b.type === 'ol') {
        const list = el(b.type, b.type === 'ol' && b.start !== 1 ? { start: b.start } : {});
        for (const it of b.items) {
          const li = el('li', it.task === null ? {} : { class: `jr-task${it.task ? ' done' : ''}` });
          if (it.task !== null) li.append(el('span', { class: 'jr-box', 'aria-hidden': 'true', text: it.task ? '☑' : '☐' }));
          list.append(spansTo(li, it.spans));
        }
        parent.append(list);
      }
    }
    return parent;
  }
  function linesTo(parent, lines) {
    lines.forEach((spans, i) => {
      if (i) parent.append(el('br'));
      spansTo(parent, spans);
    });
    return parent;
  }
  function spansTo(parent, spans) {
    for (const s of spans) {
      let node;
      if (s.code !== undefined) node = el('code', { text: s.code });
      else if (s.link) node = linkNode(s.link);
      else node = document.createTextNode(s.text);
      if (s.s) node = el('s', {}, node);
      if (s.i) node = el('em', {}, node);
      if (s.b) node = el('strong', {}, node);
      parent.append(node);
    }
    return parent;
  }

  /** Resolve an @-link against what this client may see; unknown targets render as plain, inert text. */
  function resolveLink(link) {
    switch (link.kind) {
      case 'entry':
        return entries.has(link.id) ? () => openEntry(link.id) : null;
      case 'title': {
        const t = link.label.toLowerCase();
        const hit = [...entries.values()].find((e) => e.title.toLowerCase() === t);
        return hit ? () => openEntry(hit.id) : null;
      }
      case 'sheet':
        return ctx.state.sheets?.summary?.(link.id) && ctx.state.sheets.open ? () => ctx.state.sheets.open(link.id) : null;
      case 'handout':
        return ctx.state.handouts?.get?.(link.id) && ctx.state.handouts.open ? () => ctx.state.handouts.open(link.id) : null;
      case 'scene':
        if (ctx.isGM() && scenes.some((m) => m.id === link.id)) return () => request('scene:view', { id: link.id });
        return ctx.state.map?.active?.id === link.id ? () => board.fitContent() : null;
      case 'token': {
        const tok = ctx.state.tokens?.get?.(link.id);
        return tok ? () => board.centerOn(tok.x, tok.y) : null;
      }
      default:
        return null;
    }
  }
  function linkNode(link) {
    const go = resolveLink(link);
    if (!go) return el('span', { class: `jr-link jr-dead jr-kind-${link.kind}`, title: 'Not available to you', text: link.label });
    return el('button', { type: 'button', class: `jr-link jr-kind-${link.kind}`, title: `Open ${link.kind === 'title' ? 'entry' : link.kind}`, text: link.label, onclick: go });
  }

  function relTime(ts) {
    if (!ts) return '';
    const s = Math.round((Date.now() - ts) / 1000);
    if (s < 45) return 'just now';
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`;
    return new Date(ts).toLocaleDateString();
  }

  // ------------------------------------------------------------- create
  async function createEntry() {
    const res = await request('journal:create', { title: ctx.isGM() ? 'New entry' : 'New note', vis: 'private' });
    if (!res) return;
    upsert(res.entry);
    await openEntry(res.entry.id, { edit: true, focusTitle: true });
  }
  async function createRecap() {
    const res = await request('journal:recap', { date: new Date().toLocaleDateString('en-CA') });
    if (!res) return;
    upsert(res.entry);
    await openEntry(res.entry.id, { edit: true });
  }

  // ======================================================== server events
  function upsert(entry) {
    const { body, ...summary } = entry;
    entries.set(entry.id, { ...entries.get(entry.id), ...summary });
    if (body !== undefined) {
      const cache = loaded.get(entry.id);
      loaded.set(entry.id, { backlinks: cache?.backlinks ?? [], body, revs: { ...entry.revs } });
    }
  }

  function forget(id) {
    entries.delete(id);
    loaded.delete(id);
    fresh.delete(id);
    win.history = win.history.filter((h) => h !== id);
    if (win.id === id) {
      win.draft = null;
      win.id = null;
      win.node.hidden = true;
    }
    if (placing?.entryId === id) cancelPlacing();
    renderListSoon();
  }

  socket.on('journal:state', ({ entries: list = [] } = {}) => {
    const ids = new Set(list.map((e) => e.id));
    for (const id of [...entries.keys()]) if (!ids.has(id)) forget(id);
    for (const e of list) {
      const prev = entries.get(e.id);
      entries.set(e.id, e);
      // Changed while we were away: drop the cached body (re-fetched on open).
      if (prev && loaded.has(e.id) && loaded.get(e.id).revs.body !== e.revs.body && !(win.draft?.id === e.id && win.draft.dirty.has('body'))) loaded.delete(e.id);
    }
    synced = true;
    renderList();
    if (win.id && entries.has(win.id)) {
      if (win.draft?.dirty.size) save(); // reconnected with unsaved edits
      else if (win.mode === 'read') openEntry(win.id, { push: false });
    }
  });

  socket.on('journal:upsert', ({ entry, reason } = {}) => {
    if (!entry?.id) return;
    const isNew = !entries.has(entry.id);
    upsert(entry);
    if (reason === 'received' && isNew && synced) {
      fresh.add(entry.id);
      ui.toast(`Journal: “${entry.title}” was shared with you`);
    }
    if (win.id === entry.id && !win.draft) renderWindow();
    else if (win.id === entry.id) {
      winTitle.textContent = win.draft.inputs.title?.value || entry.title;
      ui.clear(winBadge).append(badge(entries.get(entry.id)));
    }
    renderListSoon();
  });

  socket.on('journal:changed', ({ id, fields = {}, revs, by, client, excerpt: ex, size, updatedAt } = {}) => {
    const e = entries.get(id);
    if (!e) return;
    const patch = { revs, excerpt: ex, size, updatedAt, updatedBy: by };
    for (const f of ['title', 'folder', 'tags']) if (f in fields) patch[f] = fields[f];
    entries.set(id, { ...e, ...patch });
    renderListSoon();
    if (client === CLIENT) return; // our own save, already applied locally
    const cache = loaded.get(id);
    if (cache) {
      if ('body' in fields) cache.body = fields.body;
      cache.revs = { ...cache.revs, ...revs };
    }
    if (win.id !== id) return;
    const d = win.draft;
    if (!d) {
      renderWindow();
      return;
    }
    for (const [f, value] of Object.entries(fields)) {
      if (d.dirty.has(f)) {
        // We are editing this field too: the next save reports the conflict.
        if (d.conflicts[f]) d.conflicts[f] = { value, rev: revs[f], by };
        continue;
      }
      setInput(d, f, value);
      d.base[f] = revs[f];
    }
    renderConflicts();
  });

  socket.on('journal:removed', ({ id } = {}) => {
    if (win.id === id) ui.toast('The journal entry you had open is no longer available');
    forget(id);
  });

  // ================================================================ pins
  socket.on('journal:pins', ({ mapId, pins: list = [] } = {}) => {
    pinsMapId = mapId ?? null;
    pins = list;
    board.requestRender();
    renderListSoon();
    refreshWindowPins();
  });
  socket.on('journal:pin:upsert', ({ pins: list = [] } = {}) => {
    for (const p of list) {
      if (p.mapId !== pinsMapId) continue;
      const i = pins.findIndex((x) => x.id === p.id);
      if (i >= 0) pins[i] = drag?.pin.id === p.id ? pins[i] : p;
      else pins.push(p);
    }
    board.requestRender();
    renderListSoon();
    refreshWindowPins();
  });
  socket.on('journal:pin:removed', ({ ids = [] } = {}) => {
    const gone = new Set(ids);
    pins = pins.filter((p) => !gone.has(p.id));
    board.requestRender();
    renderListSoon();
    refreshWindowPins();
  });
  function refreshWindowPins() {
    if (win.id && !win.node.hidden && win.mode === 'read') {
      const old = winBody.querySelector('.jr-pins');
      const next = pinsBox(entries.get(win.id) ?? { id: win.id });
      if (old && next) old.replaceWith(next);
      else if (old) old.remove();
      else if (next) winBody.querySelector('.jr-article')?.after(next);
    }
  }

  async function reloadPins() {
    try {
      const res = await socket.request('journal:pins:get');
      pinsMapId = res.mapId ?? null;
      pins = res.pins ?? [];
      board.requestRender();
      renderListSoon();
      refreshWindowPins();
    } catch {
      /* the next sync brings them */
    }
  }
  bus.on('map:changed', (state) => {
    if ((state?.active?.id ?? null) !== pinsMapId) reloadPins();
  });
  socket.on('map:library', (lib) => {
    scenes = (lib?.maps ?? []).map((m) => ({ id: m.id, name: m.name }));
  });

  // ---------------------------------------------------------- placement
  let placing = null; // { entryId }
  const banner = el('div', { class: 'jr-place-banner', hidden: true, [ctx.keys?.attr ?? 'data-no-board-keys']: '' });
  document.getElementById('board')?.append(banner);

  function startPlacing(entryId) {
    const e = entries.get(entryId);
    if (!e) return;
    placing = { entryId };
    bus.emit('board:tool', { id: 'journal-pin', active: true });
    ui.clear(banner).append(
      el('span', { text: 'Click the map to pin ' }),
      el('strong', { text: `“${e.title}”` }),
      el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Cancel', onclick: () => cancelPlacing() })
    );
    banner.hidden = false;
    board.setCursor('crosshair');
  }
  function cancelPlacing() {
    if (!placing) return;
    placing = null;
    banner.hidden = true;
    board.setCursor('');
    bus.emit('board:tool', { id: 'journal-pin', active: false });
  }
  bus.on('board:tool', (t) => t && t.id !== 'journal-pin' && t.active && cancelPlacing());
  window.addEventListener(
    'keydown',
    (ev) => {
      if (!placing || ev.key !== 'Escape') return;
      if (!ctx.keys.isBoardShortcutAllowed(ev)) return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      cancelPlacing();
    },
    { capture: true }
  );

  // --------------------------------------------------------- pin layer
  let hover = null;
  let drag = null; // { pin, moved, sx, sy }
  let flash = null; // { id, t }
  const scale = () => board.view.scale || 1;
  const headOf = (p) => ({ x: p.x, y: p.y - (PIN_R * 2.1) / scale() });
  const visiblePins = () => (pinsMapId && pinsMapId === (ctx.state.map?.active?.id ?? null) ? pins : []);

  function hit(x, y) {
    const r = (PIN_R + 4) / scale();
    let best = null;
    for (const p of visiblePins()) {
      const h = headOf(p);
      const d = Math.hypot(x - h.x, y - h.y);
      if (d <= r && (!best || d < best.d)) best = { p, d };
    }
    if (!best) return null;
    // Pins sit above tokens (z 30 vs 20): over a grabbable token only the pin's
    // inner seal claims the click, the rest of the head lets the token be grabbed (QA O7).
    if (best.d > (PIN_R * 0.55) / scale() && ctx.state.tokenAt?.(x, y)) return null;
    return best.p;
  }

  const COLORS = {
    secret: ['#4b3f9e', '#9d93ff'],
    private: ['#2c6b4c', '#7fd3a6'],
    all: ['#8f1d22', '#f3d77a'],
    party: ['#8a5a12', '#f3d77a'],
    selected: ['#5e2a6b', '#e0b4ff'],
  };

  board.addLayer({
    id: 'journal-pins',
    z: 30,
    cache: 'tokens', // F-040: drawn into the board's cached 'tokens' band
    draw(g, b) {
      const list = visiblePins();
      if (!list.length) return;
      const s = 1 / b.view.scale;
      const now = performance.now();
      let animate = false;
      for (const p of list) {
        const e = entries.get(p.entryId) ?? p;
        const [fill, rim] = COLORS[visInfo(e).cls] ?? COLORS.all;
        const r = PIN_R * s;
        const hx = p.x;
        const hy = p.y - r * 2.1;
        const lifted = hover === p.id || drag?.pin.id === p.id;
        g.save();
        // Shadow on the map.
        g.fillStyle = 'rgba(0,0,0,0.35)';
        g.beginPath();
        g.ellipse(p.x, p.y, r * 0.55, r * 0.22, 0, 0, Math.PI * 2);
        g.fill();
        // Teardrop: head circle tapering to the tip at (x, y).
        g.beginPath();
        g.moveTo(p.x, p.y);
        g.bezierCurveTo(hx - r * 0.35, p.y - r * 0.6, hx - r * 1.05, hy + r * 0.55, hx - r, hy);
        g.arc(hx, hy, r, Math.PI, 0);
        g.bezierCurveTo(hx + r * 1.05, hy + r * 0.55, hx + r * 0.35, p.y - r * 0.6, p.x, p.y);
        g.closePath();
        const grad = g.createLinearGradient(hx - r, hy - r, hx + r, hy + r);
        grad.addColorStop(0, rim);
        grad.addColorStop(0.35, fill);
        grad.addColorStop(1, '#120c08');
        g.fillStyle = grad;
        g.fill();
        g.lineWidth = (lifted ? 2.2 : 1.4) * s;
        g.strokeStyle = lifted ? '#f3d77a' : 'rgba(243,215,122,0.75)';
        g.stroke();
        // Parchment seal with a quill mark.
        g.beginPath();
        g.arc(hx, hy, r * 0.48, 0, Math.PI * 2);
        g.fillStyle = '#efe3c4';
        g.fill();
        g.fillStyle = fill;
        g.font = `bold ${r * 0.8}px Georgia, serif`;
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        g.fillText('❡', hx, hy + r * 0.04);
        if (fresh.has(p.entryId)) {
          g.beginPath();
          g.arc(hx + r * 0.8, hy - r * 0.8, r * 0.3, 0, Math.PI * 2);
          g.fillStyle = '#d0434a';
          g.fill();
        }
        // Highlight ring after "Show on the map".
        if (flash?.id === p.id) {
          const age = (now - flash.t) / 1400;
          if (age < 1) {
            g.beginPath();
            g.arc(hx, hy, r * (1.2 + age * 2.5), 0, Math.PI * 2);
            g.strokeStyle = `rgba(243,215,122,${1 - age})`;
            g.lineWidth = 3 * s;
            g.stroke();
            animate = true;
          } else flash = null;
        }
        // Label.
        if (showLabels || lifted) {
          const text = p.title.length > 28 ? `${p.title.slice(0, 27)}…` : p.title;
          g.font = `600 ${11.5 * s}px Inter, system-ui, sans-serif`;
          const w = g.measureText(text).width + 12 * s;
          const lx = hx;
          const ly = hy - r - 11 * s;
          g.fillStyle = 'rgba(18,12,8,0.82)';
          roundRect(g, lx - w / 2, ly - 9 * s, w, 18 * s, 5 * s);
          g.fill();
          g.strokeStyle = 'rgba(201,162,39,0.45)';
          g.lineWidth = 1 * s;
          g.stroke();
          g.fillStyle = '#ece1c8';
          g.textBaseline = 'middle';
          g.fillText(text, lx, ly + 0.5 * s);
        }
        g.restore();
      }
      if (animate) b.requestRender('journal-pins');
    },
    pointerDown(e) {
      const ev = e.event;
      if (ev.altKey || ev.ctrlKey || ev.metaKey || ev.shiftKey) return null;
      if (placing) {
        const entryId = placing.entryId;
        const at = { x: e.x, y: e.y };
        return {
          end() {
            cancelPlacing();
            request('journal:pin:add', { entryId, x: at.x, y: at.y, mapId: pinsMapId ?? undefined }, 'Pinned to the map');
          },
        };
      }
      const p = hit(e.x, e.y);
      if (!p) return null;
      drag = { pin: p, moved: false, sx: e.sx, sy: e.sy, x0: p.x, y0: p.y, dx: e.x - p.x, dy: e.y - p.y };
      return {
        move(m) {
          if (!drag || !drag.pin.canMove) return;
          if (!drag.moved && Math.hypot(m.sx - drag.sx, m.sy - drag.sy) < 5) return;
          drag.moved = true;
          drag.pin.x = m.x - drag.dx;
          drag.pin.y = m.y - drag.dy;
          board.requestRender('journal-pins');
        },
        end() {
          const d = drag;
          drag = null;
          if (!d) return;
          if (d.moved) {
            socket.request('journal:pin:move', { id: d.pin.id, x: d.pin.x, y: d.pin.y }).catch((err) => {
              d.pin.x = d.x0;
              d.pin.y = d.y0;
              board.requestRender();
              ui.toast(err.message, { type: 'error' });
            });
          } else openEntry(d.pin.entryId);
          board.requestRender();
        },
      };
    },
  });

  function roundRect(g, x, y, w, h, r) {
    g.beginPath();
    g.moveTo(x + r, y);
    g.arcTo(x + w, y, x + w, y + h, r);
    g.arcTo(x + w, y + h, x, y + h, r);
    g.arcTo(x, y + h, x, y, r);
    g.arcTo(x, y, x + w, y, r);
    g.closePath();
  }

  // Hover feedback (cursor + label), without claiming anything.
  let hoverCursor = false;
  board.canvas.addEventListener('pointermove', (ev) => {
    if (drag || placing || ev.buttons) return;
    const rect = board.canvas.getBoundingClientRect();
    const w = board.toWorld(ev.clientX - rect.left, ev.clientY - rect.top);
    const p = visiblePins().length ? hit(w.x, w.y) : null;
    const id = p?.id ?? null;
    if (id !== hover) {
      hover = id;
      board.requestRender('journal-pins');
      if (id) {
        board.setCursor('pointer');
        hoverCursor = true;
      } else if (hoverCursor) {
        board.setCursor('');
        hoverCursor = false;
      }
    }
  });

  window.addEventListener('beforeunload', (ev) => {
    if (win.draft?.dirty.size) {
      save();
      ev.preventDefault();
    }
  });

  bus.on('room:presence', () => {
    if (win.id && win.mode === 'read' && !win.node.hidden) {
      const box = winBody.querySelector('.jr-share');
      const e = entries.get(win.id);
      if (box && e?.canShare) box.replaceWith(shareBox(e));
    }
  });

  // Shared with later modules.
  ctx.state.journal = {
    list: () => [...entries.values()],
    get: (id) => entries.get(id) ?? null,
    open: (id) => openEntry(id),
    create: (data) => request('journal:create', data),
  };

  renderList();
}
