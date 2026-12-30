// Handouts (F-012), client side.
//
// GM: a Handouts tab with the handout list and an editor dialog (title, paper
// style, formatted text with a toolbar and live preview, optional image),
// sharing (private / everyone / chosen players, revoke) and "Show to everyone
// now" (full-screen presentation for the whole table).
// Players: a library of handouts shared with them, unread badges, a sealed
// letter reveal when a new handout arrives, and the full-screen presentation.
//
// Text is rendered from handouts-format.js's block tree with DOM APIs only.
// Images are fetched from the authorised route with the player key and shown
// through blob: URLs, so their address is never a public file.

import { parse, excerpt, STYLES, LIMITS } from './handouts-format.js';

const STYLE_INFO = {
  parchment: { label: 'Parchment', hint: 'Aged scroll' },
  letter: { label: 'Letter', hint: 'Sealed missive' },
  arcane: { label: 'Arcane', hint: 'Glowing script' },
  notice: { label: 'Notice', hint: 'Posted bill' },
};
const REVEAL_UNFOLD_MS = 950;
const AUTOSAVE_MS = 600;

export function init(ctx) {
  const { socket, ui, el, bus, store, api } = ctx;
  ui.stylesheet('/css/modules/handouts.css');

  const handouts = new Map(); // id -> handout (as the server sends it to us)
  const code = () => ctx.room?.code;
  const sorted = () =>
    [...handouts.values()].sort((a, b) =>
      ctx.isGM() ? (b.createdAt ?? 0) - (a.createdAt ?? 0) : (b.receivedAt ?? 0) - (a.receivedAt ?? 0)
    );
  const otherPlayers = () => (ctx.players ?? []).filter((p) => p.role !== 'gm');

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

  // ---------------------------------------------------------- seen state
  // Which revision of each handout this browser has read (players only).
  const seenKey = () => `rollhaven:handouts-seen:${code()}`;
  let seen = {};
  const loadSeen = () => {
    try {
      seen = JSON.parse(localStorage.getItem(seenKey()) || '{}') || {};
    } catch {
      seen = {};
    }
  };
  const markSeen = (h) => {
    if (ctx.isGM() || !h) return;
    seen[h.id] = h.rev;
    try {
      localStorage.setItem(seenKey(), JSON.stringify(seen));
    } catch {
      /* storage disabled: badges simply reset on reload */
    }
    renderList();
  };
  const unread = (h) => !ctx.isGM() && seen[h.id] === undefined;
  const updated = (h) => !ctx.isGM() && seen[h.id] !== undefined && seen[h.id] < h.rev;

  // ------------------------------------------------------------- images
  // Authorised fetch -> blob: URL, cached per (handout, image revision).
  const images = new Map(); // `${id}:${rev}` -> Promise<string|null>
  function imageUrl(h) {
    if (!h?.image) return Promise.resolve(null);
    const k = `${h.id}:${h.image.rev}`;
    if (!images.has(k)) {
      const p = (async () => {
        try {
          const res = await fetch(`/api/rooms/${code()}/handouts/${encodeURIComponent(h.id)}/image?r=${h.image.rev}`, {
            headers: { 'X-Player-Key': store.getKey(code()) ?? '' },
            cache: 'no-store',
          });
          if (!res.ok) return null;
          return URL.createObjectURL(await res.blob());
        } catch {
          return null;
        }
      })();
      images.set(k, p);
      p.then((u) => u === null && images.delete(k)); // retry later on failure
    }
    return images.get(k);
  }
  function dropImages(id, keepRev = null) {
    for (const [k, p] of images) {
      const [hid, rev] = k.split(':');
      if (hid !== id || Number(rev) === keepRev) continue;
      images.delete(k);
      p.then((u) => u && URL.revokeObjectURL(u));
    }
  }

  // ------------------------------------------------------------ rendering
  function spansTo(parent, spans) {
    for (const s of spans) {
      let node = document.createTextNode(s.text);
      if (s.s) node = el('s', {}, node);
      if (s.i) node = el('em', {}, node);
      if (s.b) node = el('strong', {}, node);
      parent.append(node);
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

  /** Handout text -> DOM nodes (never innerHTML). */
  function renderBody(text) {
    const frag = document.createDocumentFragment();
    for (const b of parse(text)) {
      if (b.type === 'h') frag.append(spansTo(el(`h${b.level + 2}`, { class: 'ho-h' }), b.spans));
      else if (b.type === 'p') frag.append(linesTo(el('p'), b.lines));
      else if (b.type === 'quote') frag.append(linesTo(el('blockquote'), b.lines));
      else if (b.type === 'center') frag.append(linesTo(el('p', { class: 'ho-center' }), b.lines));
      else if (b.type === 'sign') frag.append(spansTo(el('p', { class: 'ho-sign' }), b.spans));
      else if (b.type === 'hr') frag.append(el('div', { class: 'ho-hr', role: 'separator' }, el('span', { 'aria-hidden': 'true', text: '❦' })));
      else if (b.type === 'ul' || b.type === 'ol') {
        const list = el(b.type, b.type === 'ol' && b.start !== 1 ? { start: String(b.start) } : {});
        for (const item of b.items) list.append(spansTo(el('li'), item));
        frag.append(list);
      }
    }
    return frag;
  }

  /** The parchment card players see. `onZoom(url)` makes the image clickable. */
  function card(h, { onZoom } = {}) {
    const figure = h.image
      ? el('figure', {
          class: 'ho-figure loading',
          // Reserve the picture's space (no layout jump) without stretching small pictures.
          style: h.image.w && h.image.h ? { aspectRatio: `${h.image.w} / ${h.image.h}`, width: `min(100%, ${h.image.w + 14}px)` } : {},
        })
      : null;
    if (figure) {
      imageUrl(h).then((url) => {
        figure.classList.remove('loading');
        if (!url) {
          figure.append(el('span', { class: 'ho-figure-missing', text: 'The picture could not be loaded' }));
          return;
        }
        const img = el('img', { src: url, alt: h.title, draggable: 'false' });
        if (onZoom) {
          img.classList.add('zoomable');
          img.title = 'Click to enlarge';
          img.addEventListener('click', () => onZoom(url, h.title));
        }
        figure.append(img);
      });
    }
    const body = h.body ? el('div', { class: 'ho-body' }, renderBody(h.body)) : null;
    return el(
      'article',
      { class: `ho-card ho-style-${STYLES.includes(h.style) ? h.style : 'parchment'}${figure && !body ? ' image-only' : ''}` },
      el(
        'div',
        { class: 'ho-card-inner' },
        el('h2', { class: 'ho-title', text: h.title }),
        figure,
        body
      )
    );
  }

  // --------------------------------------------------------- the overlay
  // One <dialog> for reading, the sealed reveal and the full-screen show.
  const stage = el('div', { class: 'ho-stage' });
  const zoom = el('div', { class: 'ho-zoom', hidden: true, onclick: () => (zoom.hidden = true) });
  const overlay = el('dialog', { class: 'ho-overlay', 'aria-label': 'Handout' }, el('div', { class: 'ho-motes', 'aria-hidden': 'true' }), stage, zoom);
  document.body.append(overlay);
  let current = null; // { id, mode: 'read' | 'reveal' | 'show' }
  let dismissedShow = null; // a presentation this player closed locally (not re-opened on re-sync)
  const revealQueue = [];

  overlay.addEventListener('cancel', (ev) => {
    ev.preventDefault();
    if (!zoom.hidden) zoom.hidden = true;
    else closeOverlay();
  });
  overlay.addEventListener('click', (ev) => {
    if (ev.target === overlay || ev.target === stage) closeOverlay();
  });

  function showZoom(url, title) {
    ui.clear(zoom);
    zoom.append(el('img', { src: url, alt: title }), el('span', { class: 'ho-zoom-hint', text: 'Click anywhere to close' }));
    zoom.hidden = false;
  }

  function openOverlay() {
    if (!overlay.open) overlay.showModal();
    overlay.classList.remove('closing');
  }

  function closeOverlay() {
    if (!overlay.open) return;
    if (current?.mode === 'show') dismissedShow = current.id;
    current = null;
    overlay.classList.add('closing');
    setTimeout(() => {
      if (current) return; // something else opened meanwhile
      overlay.close();
      overlay.classList.remove('closing');
      ui.clear(stage);
      zoom.hidden = true;
      nextReveal();
    }, 220);
  }

  function readerActions(h, mode) {
    const actions = el('div', { class: 'ho-actions' });
    if (mode === 'show' && ctx.isGM()) {
      actions.append(
        el('button', { class: 'btn btn-primary', type: 'button', text: 'Close for everyone', onclick: () => request('handouts:unshow') }),
        el('button', { class: 'btn btn-ghost', type: 'button', text: 'Close for me', onclick: closeOverlay })
      );
    } else {
      actions.append(el('button', { class: 'btn btn-secondary', type: 'button', text: 'Close', onclick: closeOverlay }));
    }
    if (ctx.isGM() && mode === 'read') {
      actions.prepend(el('button', { class: 'btn btn-ghost', type: 'button', text: 'Edit', onclick: () => (closeOverlay(), openEditor(h.id)) }));
    }
    return actions;
  }

  /** Read a handout (library click, GM preview). */
  function openReader(id, mode = 'read') {
    const h = handouts.get(id);
    if (!h) return;
    current = { id, mode };
    ui.clear(stage);
    stage.dataset.mode = mode;
    const kicker =
      mode === 'show'
        ? el('div', { class: 'ho-kicker' }, el('span', { text: 'Shown to the table' }))
        : ctx.isGM() && mode === 'read'
          ? el('div', { class: 'ho-kicker' }, el('span', { text: 'Preview · as players see it' }))
          : null;
    const c = card(h, { onZoom: showZoom });
    c.classList.add('ho-enter');
    stage.append(el('div', { class: 'ho-sheet' }, kicker, c, readerActions(h, mode)));
    openOverlay();
    markSeen(h);
    stage.querySelector('.ho-actions .btn')?.focus({ preventScroll: true });
    stage.scrollTop = 0; // showModal's autofocus may have scrolled to the buttons
  }

  /** The sealed-letter moment for a newly received handout. */
  function openReveal(id) {
    const h = handouts.get(id);
    if (!h) return nextReveal();
    current = { id, mode: 'reveal' };
    ui.clear(stage);
    stage.dataset.mode = 'reveal';
    const initial = (h.title.match(/[A-Za-z0-9]/)?.[0] ?? '❧').toUpperCase();
    const seal = el(
      'button',
      { class: 'ho-seal', type: 'button', title: 'Break the seal', 'aria-label': `Break the seal and read ${h.title}` },
      el('span', { class: 'ho-seal-glyph', 'aria-hidden': 'true', text: initial })
    );
    const later = el('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: 'Read later', onclick: closeOverlay });
    const breakBtn = el('button', { class: 'btn btn-primary', type: 'button', text: 'Break the seal' });
    const envelope = el(
      'div',
      { class: `ho-envelope ho-style-${h.style}` },
      el('div', { class: 'ho-envelope-fold', 'aria-hidden': 'true' }),
      seal
    );
    const intro = el(
      'div',
      { class: 'ho-reveal' },
      el('div', { class: 'ho-kicker' }, el('span', { text: 'A handout arrives' })),
      el('h2', { class: 'ho-reveal-title', text: h.title }),
      envelope,
      el('div', { class: 'ho-actions' }, breakBtn, later)
    );
    stage.append(intro);
    openOverlay();
    breakBtn.focus({ preventScroll: true });

    let opened = false;
    const open = () => {
      if (opened) return;
      opened = true;
      intro.classList.add('breaking');
      const latest = handouts.get(id);
      if (!latest) return closeOverlay();
      // Timers, not animationend: with reduced motion the animations are off
      // and the end state must still arrive.
      setTimeout(() => {
        if (current?.id !== id || current.mode !== 'reveal') return;
        current.mode = 'read';
        stage.dataset.mode = 'read';
        ui.clear(stage);
        const c = card(latest, { onZoom: showZoom });
        c.classList.add('ho-unfold');
        stage.append(el('div', { class: 'ho-sheet' }, c, readerActions(latest, 'read')));
        stage.querySelector('.ho-actions .btn')?.focus({ preventScroll: true });
        stage.scrollTop = 0;
        markSeen(latest);
      }, reducedMotion() ? 0 : REVEAL_UNFOLD_MS * 0.55);
    };
    seal.addEventListener('click', open);
    breakBtn.addEventListener('click', open);
  }

  const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

  function queueReveal(id) {
    if (!revealQueue.includes(id)) revealQueue.push(id);
    if (!overlay.open) nextReveal();
  }
  function nextReveal() {
    while (revealQueue.length) {
      const id = revealQueue.shift();
      if (handouts.has(id) && unread(handouts.get(id))) return openReveal(id);
    }
  }

  // ------------------------------------------------------------------ tab
  ui.tab('handouts', { label: 'Handouts', order: 45, icon: '❧' });
  const listBox = ui.section('handouts', {
    id: 'list',
    order: 20,
    title: ctx.isGM() ? 'Handouts' : 'Received handouts',
  });
  const filter = el('input', { type: 'search', class: 'ho-filter', placeholder: 'Search handouts…', 'aria-label': 'Search handouts', hidden: true });
  filter.addEventListener('input', () => renderList());
  const list = el('ul', { class: 'ho-list', role: 'list' });

  if (ctx.isGM()) {
    const intro = ui.section('handouts', { id: 'new', order: 10 });
    intro.append(
      el('p', { class: 'hint ho-intro', text: 'Write letters, maps and portraits in private, then hand them to the whole party or to chosen players.' }),
      el('button', { class: 'btn btn-primary btn-block', type: 'button', text: '+ New handout', onclick: createHandout })
    );
  }
  listBox.append(filter, list);

  function statusOf(h) {
    if (!h.share) return null;
    if (h.presenting) return { text: 'On screen', cls: 'live' };
    if (h.share.all) return { text: 'Everyone', cls: 'shared' };
    if (h.share.players.length) {
      const names = h.share.players.map((id) => ctx.players.find((p) => p.id === id)?.name ?? 'someone');
      return { text: names.length > 2 ? `${names.length} players` : names.join(', '), cls: 'some' };
    }
    return { text: 'Private', cls: 'private' };
  }

  function renderList() {
    const items = sorted();
    filter.hidden = items.length < 7;
    const q = filter.hidden ? '' : filter.value.trim().toLowerCase();
    ui.clear(list);
    let count = 0;
    for (const h of items) {
      if (q && !`${h.title} ${h.body}`.toLowerCase().includes(q)) continue;
      count++;
      const st = statusOf(h);
      const flag = unread(h) ? 'New' : updated(h) ? 'Updated' : null;
      const open = () => (ctx.isGM() ? openEditor(h.id) : openReader(h.id));
      const row = el(
        'li',
        { class: `ho-item${flag ? ' unread' : ''}`, dataset: { id: h.id } },
        el(
          'button',
          { class: 'ho-item-main', type: 'button', onclick: open, title: ctx.isGM() ? 'Edit handout' : 'Read handout' },
          el('span', { class: `ho-swatch ho-style-${h.style}`, 'aria-hidden': 'true' }, h.image ? el('span', { class: 'ho-swatch-img', text: '▣' }) : null),
          el(
            'span',
            { class: 'ho-item-text' },
            el('span', { class: 'ho-item-title', text: h.title }),
            el('span', { class: 'ho-item-excerpt', text: excerpt(h.body) || (h.image ? 'A picture' : 'Empty page') })
          ),
          flag ? el('span', { class: 'ho-flag', text: flag }) : null,
          st ? el('span', { class: `ho-pill ${st.cls}`, text: st.text }) : null
        ),
        ctx.isGM()
          ? el(
              'span',
              { class: 'ho-item-tools' },
              el('button', { class: 'btn btn-ghost btn-sm btn-icon', type: 'button', title: 'Preview as players see it', 'aria-label': `Preview ${h.title}`, text: '👁︎', onclick: () => openReader(h.id) }),
              el('button', {
                class: 'btn btn-ghost btn-sm btn-icon',
                type: 'button',
                title: 'Show to everyone now (full screen)',
                'aria-label': `Show ${h.title} to everyone now`,
                text: '▶',
                onclick: () => showNow(h.id),
              })
            )
          : null
      );
      list.append(row);
    }
    if (!items.length) {
      list.append(
        el(
          'li',
          { class: 'ho-empty' },
          el('span', { class: 'ho-empty-glyph', 'aria-hidden': 'true', text: '❧' }),
          el('span', {
            text: ctx.isGM()
              ? 'No handouts yet. Create one and keep it private until the moment is right.'
              : 'Nothing yet. When the GM passes you a letter, a map or a portrait, it will appear here.',
          })
        )
      );
    } else if (!count) {
      list.append(el('li', { class: 'ho-empty' }, el('span', { text: 'No handout matches your search.' })));
    }
    const fresh = items.filter((h) => unread(h) || updated(h)).length;
    ui.badge?.('handouts', fresh); // unread / updated handouts
    bus.emit('handouts:changed', { count: items.length, unread: fresh });
  }

  async function showNow(id) {
    const h = handouts.get(id);
    if (!h) return;
    await request('handouts:show', { id }, `Showing “${h.title}” to everyone`);
  }

  // --------------------------------------------------------------- editor
  let editor = null; // built on first use (GM only)
  let editingId = null;
  let dirty = false;
  let saveTimer = null;

  async function createHandout() {
    const res = await request('handouts:create', { title: 'Untitled handout', body: '', style: 'parchment' });
    if (!res) return;
    handouts.set(res.handout.id, res.handout);
    renderList();
    openEditor(res.handout.id, { focusTitle: true });
  }

  function buildEditor() {
    const title = el('input', { class: 'ho-ed-title', maxlength: String(LIMITS.title), 'aria-label': 'Title', placeholder: 'Title' });
    const status = el('span', { class: 'ho-ed-status', role: 'status' });
    const body = el('textarea', {
      class: 'ho-ed-body',
      rows: '12',
      maxlength: String(LIMITS.body),
      'aria-label': 'Handout text',
      placeholder: 'My dear friend,\n\nThe *Crimson Hand* meets at midnight beneath the old mill…\n\n~ A well-wisher',
    });
    const counter = el('span', { class: 'hint ho-ed-count' });

    const styleBtns = STYLES.map((s) =>
      el(
        'button',
        { class: 'ho-style-btn', type: 'button', role: 'radio', 'aria-checked': 'false', dataset: { style: s }, title: STYLE_INFO[s].hint },
        el('span', { class: `ho-swatch ho-style-${s}`, 'aria-hidden': 'true' }),
        el('span', { text: STYLE_INFO[s].label })
      )
    );
    const stylePick = el('div', { class: 'ho-style-pick', role: 'radiogroup', 'aria-label': 'Paper style' }, styleBtns);
    for (const b of styleBtns) b.addEventListener('click', () => setStyle(b.dataset.style, true));

    // Formatting toolbar
    const wrap = (before, after = before, placeholder = 'text') => () => {
      const { selectionStart: a, selectionEnd: b, value } = body;
      const sel = value.slice(a, b) || placeholder;
      body.setRangeText(`${before}${sel}${after}`, a, b, 'end');
      body.setSelectionRange(a + before.length, a + before.length + sel.length);
      body.focus();
      edited();
    };
    const prefix = (mark) => () => {
      const { selectionStart: a, selectionEnd: b, value } = body;
      const start = value.lastIndexOf('\n', a - 1) + 1;
      let end = value.indexOf('\n', b);
      if (end < 0) end = value.length;
      const lines = value.slice(start, end).split('\n');
      const numbered = mark === '1. ';
      const has = (l) => (numbered ? /^\d{1,3}\. /.test(l) : l.startsWith(mark));
      const strip = (l) => (numbered ? l.replace(/^\d{1,3}\. /, '') : l.slice(mark.length));
      const all = lines.every(has);
      const out = lines.map((l, i) => (all ? strip(l) : `${numbered ? `${i + 1}. ` : mark}${l}`));
      body.setRangeText(out.join('\n'), start, end, 'select');
      body.focus();
      edited();
    };
    const insert = (text) => () => {
      const a = body.selectionStart;
      const pre = a && body.value[a - 1] !== '\n' ? '\n' : '';
      body.setRangeText(`${pre}${text}`, a, body.selectionEnd, 'end');
      body.focus();
      edited();
    };
    const tool = (label, title, fn, cls = '') => el('button', { class: `ho-tool ${cls}`, type: 'button', title, 'aria-label': title, text: label, onclick: fn });
    const toolbar = el(
      'div',
      { class: 'ho-toolbar', role: 'toolbar', 'aria-label': 'Formatting' },
      tool('B', 'Bold (Ctrl+B)', wrap('**'), 'b'),
      tool('I', 'Italic (Ctrl+I)', wrap('*'), 'i'),
      tool('S', 'Strike through', wrap('~~'), 's'),
      el('span', { class: 'ho-tool-sep' }),
      tool('H', 'Heading', prefix('## ')),
      tool('❝', 'Quote', prefix('> ')),
      tool('•', 'Bulleted list', prefix('- ')),
      tool('1.', 'Numbered list', prefix('1. ')),
      tool('⇔', 'Centre lines', prefix('^ ')),
      el('span', { class: 'ho-tool-sep' }),
      tool('❦', 'Ornamental divider', insert('---\n')),
      tool('✒', 'Signature', insert('~ '))
    );
    body.addEventListener('keydown', (ev) => {
      if (!(ev.ctrlKey || ev.metaKey) || ev.altKey) return;
      const k = ev.key.toLowerCase();
      if (k === 'b') wrap('**')();
      else if (k === 'i') wrap('*')();
      else return;
      ev.preventDefault();
    });
    const help = el(
      'details',
      { class: 'ho-help' },
      el('summary', { text: 'Formatting help' }),
      el(
        'ul',
        {},
        ['**bold**  *italic*  ~~struck~~', '# Title   ## Heading', '> a quotation', '- list item   1. numbered', '^ centred line', '---  ornamental divider', '~ Signature'].map((t) =>
          el('li', {}, el('code', { text: t }))
        )
      )
    );

    // Image
    const fileInput = el('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp', hidden: true });
    const imgThumb = el('div', { class: 'ho-ed-thumb' });
    const imgLabel = el('span', { class: 'ho-ed-imglabel', text: 'Drop a picture here or choose one (PNG, JPEG, WebP, 10 MB)' });
    const chooseBtn = el('button', { class: 'btn btn-secondary btn-sm', type: 'button', text: 'Choose picture', onclick: () => fileInput.click() });
    const removeImg = el('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: 'Remove picture', onclick: removeImage });
    const drop = el('div', { class: 'ho-drop' }, imgThumb, el('div', { class: 'ho-drop-text' }, imgLabel, el('div', { class: 'ho-drop-btns' }, chooseBtn, removeImg)), fileInput);
    fileInput.addEventListener('change', () => fileInput.files[0] && uploadImage(fileInput.files[0]));
    drop.addEventListener('dragover', (ev) => {
      if (![...(ev.dataTransfer?.types ?? [])].includes('Files')) return;
      ev.preventDefault();
      drop.classList.add('over');
    });
    drop.addEventListener('dragleave', () => drop.classList.remove('over'));
    drop.addEventListener('drop', (ev) => {
      ev.preventDefault();
      drop.classList.remove('over');
      const f = ev.dataTransfer?.files?.[0];
      if (f) uploadImage(f);
    });

    // Sharing
    const shareMode = (value, label) =>
      el('label', { class: 'ho-share-opt' }, el('input', { type: 'radio', name: 'ho-share', value }), el('span', { text: label }));
    const modes = el('div', { class: 'ho-share-modes', role: 'radiogroup', 'aria-label': 'Who can see it' }, shareMode('private', 'Only me'), shareMode('all', 'Everyone'), shareMode('some', 'Chosen players'));
    const pickList = el('div', { class: 'ho-share-players' });
    const shareNow = el('div', { class: 'ho-share-now' });
    const applyBtn = el('button', { class: 'btn btn-secondary btn-sm', type: 'button', text: 'Share', onclick: applyShare });
    const revokeBtn = el('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: 'Revoke from everyone', onclick: revokeAll });
    const showBtn = el('button', { class: 'btn btn-primary ho-show-btn', type: 'button', onclick: () => showNow(editingId) }, el('span', { 'aria-hidden': 'true', text: '▶ ' }), 'Show to everyone now');
    modes.addEventListener('change', () => {
      renderPicker();
      shareDirty();
    });
    pickList.addEventListener('change', shareDirty);

    // Footer
    const previewBtn = el('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: 'Preview', title: 'See it as the players will', onclick: () => (flush(), openReader(editingId)) });
    const deleteBtn = el('button', { class: 'btn btn-danger btn-sm', type: 'button', text: 'Delete', onclick: confirmDelete });
    const closeBtn = el('button', { class: 'btn btn-ghost btn-icon ho-ed-close', type: 'button', title: 'Close', 'aria-label': 'Close', text: '✕', onclick: closeEditor });
    const preview = el('div', { class: 'ho-ed-preview' });

    const dialog = el(
      'dialog',
      { class: 'dialog ho-editor', 'aria-label': 'Edit handout' },
      el('header', { class: 'ho-ed-head' }, title, status, closeBtn),
      el(
        'div',
        { class: 'ho-ed-grid' },
        el(
          'div',
          { class: 'ho-ed-left' },
          stylePick,
          toolbar,
          body,
          el('div', { class: 'ho-ed-under' }, help, counter),
          drop
        ),
        el(
          'div',
          { class: 'ho-ed-right' },
          el('div', { class: 'ho-ed-label', text: 'What the players will see' }),
          preview
        )
      ),
      el(
        'section',
        { class: 'ho-share' },
        el('div', { class: 'ho-ed-label', text: 'Who can see it' }),
        shareNow,
        modes,
        pickList,
        el('div', { class: 'ho-share-btns' }, applyBtn, revokeBtn, el('span', { class: 'ho-grow' }), showBtn)
      ),
      el('footer', { class: 'ho-ed-foot' }, deleteBtn, el('span', { class: 'ho-grow' }), previewBtn, el('button', { class: 'btn btn-secondary', type: 'button', text: 'Done', onclick: closeEditor }))
    );
    dialog.addEventListener('cancel', (ev) => {
      ev.preventDefault();
      closeEditor();
    });
    title.addEventListener('input', edited);
    body.addEventListener('input', edited);
    document.body.append(dialog);

    return { dialog, title, body, status, counter, styleBtns, imgThumb, imgLabel, removeImg, chooseBtn, modes, pickList, shareNow, applyBtn, revokeBtn, showBtn, deleteBtn, preview, drop };
  }

  let draftStyle = 'parchment';
  function setStyle(style, user = false) {
    draftStyle = style;
    for (const b of editor.styleBtns) b.setAttribute('aria-checked', String(b.dataset.style === style));
    if (user) edited();
  }

  const draft = () => {
    const h = handouts.get(editingId);
    return h ? { ...h, title: editor.title.value.trim() || 'Untitled handout', body: editor.body.value, style: draftStyle } : null;
  };

  let previewQueued = false;
  function renderPreview() {
    if (previewQueued) return;
    previewQueued = true;
    requestAnimationFrame(() => {
      previewQueued = false;
      const d = draft();
      if (!d) return;
      ui.clear(editor.preview);
      editor.preview.append(card(d));
      editor.counter.textContent = `${editor.body.value.length.toLocaleString()} / ${LIMITS.body.toLocaleString()}`;
    });
  }

  function edited() {
    dirty = true;
    editor.status.textContent = 'Unsaved';
    editor.status.dataset.state = 'dirty';
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flush, AUTOSAVE_MS);
    renderPreview();
  }

  async function flush() {
    clearTimeout(saveTimer);
    if (!dirty || !editingId) return;
    dirty = false;
    const id = editingId;
    editor.status.textContent = 'Saving…';
    editor.status.dataset.state = 'saving';
    const title = editor.title.value.trim() || 'Untitled handout';
    const res = await request('handouts:update', { id, title, body: editor.body.value, style: draftStyle });
    if (editingId !== id) return;
    if (res) {
      handouts.set(id, res.handout);
      editor.status.textContent = 'Saved';
      editor.status.dataset.state = 'saved';
      renderList();
    } else {
      dirty = true;
      editor.status.textContent = 'Not saved';
      editor.status.dataset.state = 'error';
    }
  }

  function fillEditor(h, { keepText = false } = {}) {
    if (!keepText) {
      editor.title.value = h.title;
      editor.body.value = h.body;
      setStyle(h.style);
      editor.status.textContent = 'Saved';
      editor.status.dataset.state = 'saved';
    }
    // Image zone
    ui.clear(editor.imgThumb);
    editor.removeImg.hidden = !h.image;
    editor.chooseBtn.textContent = h.image ? 'Replace picture' : 'Choose picture';
    editor.drop.classList.toggle('has-image', !!h.image);
    if (h.image) {
      imageUrl(h).then((u) => {
        if (!u || editingId !== h.id) return;
        ui.clear(editor.imgThumb);
        editor.imgThumb.append(el('img', { src: u, alt: '' }));
      });
    }
    // Sharing
    renderShare(h);
    renderPreview();
  }

  let shareSig = '';
  function renderShare(h) {
    // Keep the GM's unapplied choices when an unrelated update (autosave, image) arrives.
    const sig = `${h.id}|${h.share.all}|${h.share.players.join(',')}|${h.presenting}`;
    if (sig === shareSig && !editor.applyBtn.disabled) return;
    shareSig = sig;
    const st = statusOf(h);
    ui.clear(editor.shareNow);
    editor.shareNow.append(
      el('span', { class: `ho-pill ${st.cls}`, text: st.text }),
      el('span', {
        class: 'hint',
        text: h.presenting
          ? 'It is on everyone’s screen right now.'
          : h.share.all
            ? 'Every player can read it, including players who join later.'
            : h.share.players.length
              ? 'Only the chosen players can read it.'
              : 'Private: no player can see it, not even that it exists.',
      })
    );
    const mode = h.share.all ? 'all' : h.share.players.length ? 'some' : 'private';
    for (const r of editor.modes.querySelectorAll('input')) r.checked = r.value === mode;
    renderPicker(new Set(h.share.players));
    editor.revokeBtn.hidden = mode === 'private';
    editor.applyBtn.disabled = true;
    editor.applyBtn.textContent = 'Share';
  }

  function renderPicker(selected) {
    const keep = selected ?? new Set([...editor.pickList.querySelectorAll('input:checked')].map((i) => i.value));
    const mode = editor.modes.querySelector('input:checked')?.value;
    ui.clear(editor.pickList);
    editor.pickList.hidden = mode !== 'some';
    const ps = otherPlayers();
    if (!ps.length) {
      editor.pickList.append(el('span', { class: 'hint', text: 'No players have joined yet. Share with everyone and they will get it when they arrive.' }));
      return;
    }
    for (const p of ps) {
      editor.pickList.append(
        el(
          'label',
          { class: 'ho-player' },
          el('input', { type: 'checkbox', value: p.id, checked: keep.has(p.id) }),
          el('span', { class: `presence-dot${p.online ? ' on' : ''}`, title: p.online ? 'Online' : 'Offline' }),
          el('span', { text: p.name })
        )
      );
    }
  }

  function wantedShare() {
    const mode = editor.modes.querySelector('input:checked')?.value ?? 'private';
    const ids = mode === 'some' ? [...editor.pickList.querySelectorAll('input:checked')].map((i) => i.value) : [];
    return { all: mode === 'all', playerIds: ids, mode };
  }

  function shareDirty() {
    const h = handouts.get(editingId);
    if (!h) return;
    const w = wantedShare();
    const same = w.all === h.share.all && (w.all || (w.playerIds.length === h.share.players.length && w.playerIds.every((id) => h.share.players.includes(id))));
    editor.applyBtn.disabled = same;
    const n = w.all ? otherPlayers().length : w.playerIds.length;
    editor.applyBtn.textContent = w.mode === 'private' ? 'Make private' : w.all ? 'Share with everyone' : `Share with ${n} player${n === 1 ? '' : 's'}`;
  }

  async function applyShare() {
    await flush();
    const w = wantedShare();
    if (w.mode === 'some' && !w.playerIds.length) return revokeAll();
    const res = await request('handouts:share', { id: editingId, all: w.all, playerIds: w.playerIds });
    if (!res) return;
    handouts.set(res.handout.id, res.handout);
    const st = statusOf(res.handout);
    ui.toast(w.mode === 'private' ? `“${res.handout.title}” is private again` : `“${res.handout.title}” shared: ${st.text}`, { type: 'success' });
    renderShare(res.handout);
    renderList();
  }

  async function revokeAll() {
    const res = await request('handouts:share', { id: editingId, all: false, playerIds: [] });
    if (!res) return;
    handouts.set(res.handout.id, res.handout);
    ui.toast(`“${res.handout.title}” taken back from the players`, { type: 'success' });
    renderShare(res.handout);
    renderList();
  }

  let deleteArmed = null;
  function confirmDelete() {
    const btn = editor.deleteBtn;
    if (!deleteArmed) {
      btn.textContent = 'Click again to delete';
      deleteArmed = setTimeout(() => {
        deleteArmed = null;
        btn.textContent = 'Delete';
      }, 3000);
      return;
    }
    clearTimeout(deleteArmed);
    deleteArmed = null;
    btn.textContent = 'Delete';
    const id = editingId;
    const t = handouts.get(id)?.title;
    dirty = false;
    closeEditor();
    request('handouts:remove', { id }, `Deleted “${t}”`);
  }

  async function uploadImage(file) {
    if (!/^image\/(png|jpeg|webp)$/.test(file.type)) return ui.toast('Only PNG, JPEG and WebP images can be used', { type: 'error' });
    if (file.size > 10 * 1024 * 1024) return ui.toast('That picture is larger than 10 MB', { type: 'error' });
    const id = editingId;
    const form = new FormData();
    // Natural size so readers can reserve the space before the picture loads.
    try {
      const bmp = await createImageBitmap(file);
      form.append('w', String(bmp.width));
      form.append('h', String(bmp.height));
      bmp.close();
    } catch {
      /* size unknown: the card just grows when it loads */
    }
    form.append('file', file);
    editor.drop.classList.add('busy');
    editor.imgLabel.textContent = 'Uploading…';
    try {
      const res = await api.post(`/api/rooms/${code()}/handouts/${encodeURIComponent(id)}/image`, { form });
      handouts.set(id, res.handout);
      if (editingId === id) fillEditor(res.handout, { keepText: true });
      renderList();
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    } finally {
      editor.drop.classList.remove('busy');
      editor.imgLabel.textContent = 'Drop a picture here or choose one (PNG, JPEG, WebP, 10 MB)';
    }
  }

  async function removeImage() {
    const id = editingId;
    try {
      const res = await api.del(`/api/rooms/${code()}/handouts/${encodeURIComponent(id)}/image`);
      handouts.set(id, res.handout);
      dropImages(id);
      if (editingId === id) fillEditor(res.handout, { keepText: true });
      renderList();
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    }
  }

  function openEditor(id, { focusTitle = false } = {}) {
    const h = handouts.get(id);
    if (!h || !ctx.isGM()) return;
    editor ??= buildEditor();
    if (editingId && editingId !== id) flush();
    editingId = id;
    dirty = false;
    shareSig = '';
    fillEditor(h);
    if (!editor.dialog.open) editor.dialog.showModal();
    if (focusTitle) {
      editor.title.focus();
      editor.title.select();
    } else editor.body.focus({ preventScroll: true });
  }

  function closeEditor() {
    flush();
    editingId = null;
    editor?.dialog.close();
  }

  // -------------------------------------------------------------- sockets
  socket.on('handouts:state', ({ handouts: listIn = [] } = {}) => {
    loadSeen();
    const ids = new Set(listIn.map((h) => h.id));
    for (const id of handouts.keys()) if (!ids.has(id)) forget(id);
    handouts.clear();
    for (const h of listIn) handouts.set(h.id, h);
    renderList();
    if (editingId && handouts.has(editingId) && !dirty) fillEditor(handouts.get(editingId));
  });

  socket.on('handouts:upsert', ({ handout: h, reason } = {}) => {
    if (!h?.id) return;
    const prev = handouts.get(h.id);
    handouts.set(h.id, h);
    if (prev?.image?.rev !== h.image?.rev) dropImages(h.id, h.image?.rev ?? null);
    renderList();
    if (ctx.isGM()) {
      if (editingId === h.id) {
        if (!dirty && (editor.title.value !== h.title || editor.body.value !== h.body || draftStyle !== h.style)) fillEditor(h);
        else fillEditor(h, { keepText: true });
      }
      if (current?.id === h.id && current.mode === 'read' && reason === 'updated' && prev?.rev !== h.rev) openReader(h.id, 'read');
      return;
    }
    if (reason === 'received') {
      queueReveal(h.id);
    } else if (reason === 'updated' && prev && prev.rev !== h.rev) {
      if (current?.id === h.id && current.mode !== 'reveal') openReader(h.id, current.mode);
      else ui.toast(`The GM revised “${h.title}”`);
    }
  });

  function forget(id) {
    dropImages(id);
    const i = revealQueue.indexOf(id);
    if (i >= 0) revealQueue.splice(i, 1);
    if (current?.id === id) closeOverlay();
    if (editingId === id) {
      dirty = false;
      closeEditor();
    }
  }

  socket.on('handouts:removed', ({ id } = {}) => {
    const h = handouts.get(id);
    if (!h) return;
    handouts.delete(id);
    if (!ctx.isGM() && current?.id === id) ui.toast(`The GM took back “${h.title}”`);
    forget(id);
    if (!ctx.isGM()) {
      delete seen[id];
      try {
        localStorage.setItem(seenKey(), JSON.stringify(seen));
      } catch {
        /* ignore */
      }
    }
    renderList();
  });

  socket.on('handouts:show', ({ id, resume } = {}) => {
    if (!handouts.has(id)) return;
    // Re-syncs (reconnects, scene changes) resend an ongoing show: don't re-open
    // one this player already closed, or re-animate one that is on screen.
    if (resume && (dismissedShow === id || (current?.id === id && current.mode === 'show'))) return;
    dismissedShow = null;
    // The show replaces any reveal of the same handout.
    const i = revealQueue.indexOf(id);
    if (i >= 0) revealQueue.splice(i, 1);
    if (editor?.dialog.open && editingId === id) closeEditor();
    openReader(id, 'show');
  });

  socket.on('handouts:unshow', ({ id } = {}) => {
    if (dismissedShow === id) dismissedShow = null;
    if (current?.id === id && current.mode === 'show') closeOverlay();
  });

  bus.on('room:presence', () => {
    if (editingId && editor?.dialog.open) renderPicker();
    if (ctx.isGM()) renderList();
  });

  // Keyboard: H opens the Handouts tab (not while typing or with modifiers).
  // Declared in the shared registry so Help / the palette list it and clashes are caught.
  ui.shortcut?.({ id: 'handouts-open', keys: 'H', label: 'Open Handouts', tab: 'handouts', order: 40 });
  window.addEventListener('keydown', (ev) => {
    if (ev.key !== 'h' && ev.key !== 'H') return;
    if (ev.ctrlKey || ev.metaKey || ev.altKey || ev.shiftKey || overlay.open || editor?.dialog.open) return;
    // The shared check: not while typing, in a modal, or inside a sheet/journal window (QA O8).
    if (!ctx.keys.isBoardShortcutAllowed(ev)) return;
    ui.activate?.('handouts');
  });

  // Shared with later modules (journal F-017 etc.).
  ctx.state.handouts = {
    list: () => sorted(),
    get: (id) => handouts.get(id) ?? null,
    open: (id) => openReader(id),
    edit: (id) => openEditor(id),
  };

  renderList();
}
