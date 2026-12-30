// SRD rules quick-reference (F-028): World → Rules.
//
// Fuzzy search over the SRD 5.1 rules sections (conditions, actions, combat,
// checks, adventuring, spellcasting, traps & objects) runs in the browser on
// /js/modules/rulesref-srd.json (cached by the service worker, so it works
// offline). Spells, SRD items and (for the GM) monsters are searched on the
// server through their own modules (rulesref:search), when those exist.
// Any entry can be posted to chat as a card (public, GM, only me) and, for the
// GM, pinned to the GM screen (F-071).
//
// Hooks: ctx.state.chatCards.rulesref renders 'rulesref' chat cards;
// ctx.state.rulesref = { ready, open(idOrQuery), entry(id), conditionText(key) };
// any element with data-condition="<key>" (e.g. the token status condition
// buttons) shows the full SRD condition text on hover/focus.

import { search, entrySnippet, CATEGORIES, parseRuleArgs } from './rulesref-logic.js';
import { loadRules, renderBlocks, SRD_NOTE } from './rulesref-view.js';

const KIND_LABEL = { rule: 'Rule', spell: 'Spell', item: 'Item', monster: 'Monster' };
const VIS_LABEL = { public: 'Everyone', gm: 'Me + GM', self: 'Only me' };

export function init(ctx) {
  const { el, ui, socket, bus } = ctx;
  const gm = ctx.isGM();
  const spectator = !!ctx.isSpectator?.();
  ui.stylesheet('/css/modules/rulesref.css');

  let rules = null;
  const ready = loadRules().then((r) => (rules = r));
  ready.catch((err) => console.warn('[rulesref]', err));

  // ----------------------------------------------------------- chat cards
  ctx.state.chatCards ??= {};
  ctx.state.chatCards.rulesref = (msg) => {
    const c = msg.card ?? {};
    const body = el('div', { class: 'rr-card-body' }, renderBlocks(el, c.blocks));
    return el('div', { class: `rr-card kind-${c.kind ?? 'rule'}${c.cat ? ` cat-${c.cat}` : ''}` },
      el('div', { class: 'rr-card-head' },
        el('span', { class: 'rr-card-kind', text: KIND_LABEL[c.kind] ?? 'Rule' }),
        el('span', { class: 'rr-card-title', text: c.title ?? msg.text })),
      body,
      el('div', { class: 'rr-card-foot' },
        c.kind === 'rule' && c.id
          ? el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: c.truncated ? 'Read the rest' : 'Open in Rules', onclick: () => open(c.id) })
          : c.truncated ? el('span', { class: 'rr-more', text: '…' }) : null,
        el('span', { class: 'rr-src', text: c.src ?? 'SRD 5.1 · CC BY 4.0' })));
  };

  if (spectator) {
    ctx.state.rulesref = { ready, open: () => {}, entry: (id) => rules?.byId.get(id) ?? null, conditionText };
    installConditionTips();
    return;
  }

  // ----------------------------------------------------------- panel
  ui.tab('rules', { label: 'Rules', order: 60, icon: '§', group: 'world', keywords: 'srd rules reference conditions grapple cover actions spells lookup help 5e' });
  const box = ui.section('rules', { id: 'reference', order: 10, title: 'SRD rules reference' });

  const input = el('input', {
    type: 'search', class: 'input rr-search', placeholder: 'Search rules, conditions, spells…', 'aria-label': 'Search the SRD rules', autocomplete: 'off',
    oninput: () => schedule(), onkeydown: onSearchKey,
  });
  let cat = '';
  const catBar = el('div', { class: 'rr-cats', role: 'group', 'aria-label': 'Category' },
    [{ id: '', label: 'All' }, ...CATEGORIES].map((c) => {
      const b = el('button', { type: 'button', class: 'rr-cat', text: c.label, 'aria-pressed': String(c.id === ''), dataset: { cat: c.id }, onclick: () => setCat(c.id) });
      return b;
    }));
  const results = el('ul', { class: 'rr-results', role: 'listbox', 'aria-label': 'Results' });
  const status = el('p', { class: 'hint rr-status', role: 'status', 'aria-live': 'polite' });
  const detail = el('article', { class: 'rr-detail', hidden: true, tabindex: '-1', 'aria-live': 'polite' });
  box.append(el('div', { class: 'rr-panel' }, input, catBar, status, results, detail, el('p', { class: 'rr-attrib', text: SRD_NOTE })));

  function setCat(id) {
    cat = id;
    for (const b of catBar.children) b.setAttribute('aria-pressed', String(b.dataset.cat === id));
    render();
  }

  let timer = null;
  let remote = { q: '', spells: [], items: [], monsters: [] };
  let remoteSeq = 0;
  function schedule() {
    render();
    clearTimeout(timer);
    const q = input.value.trim();
    if (q.length < 2) {
      remote = { q: '', spells: [], items: [], monsters: [] };
      return;
    }
    timer = setTimeout(async () => {
      const seq = ++remoteSeq;
      try {
        const res = await socket.request('rulesref:search', { q });
        if (seq !== remoteSeq) return;
        remote = { q, spells: res.spells ?? [], items: res.items ?? [], monsters: res.monsters ?? [] };
        render();
      } catch {
        /* other compendiums are optional */
      }
    }, 220);
  }

  function row(kind, id, title, sub) {
    return el('li', { role: 'option', tabindex: '-1', class: `rr-row kind-${kind}`, dataset: { kind, id }, onclick: () => show(kind, id), onkeydown: (ev) => ev.key === 'Enter' && show(kind, id) },
      el('span', { class: 'rr-row-title', text: title }),
      kind !== 'rule' ? el('span', { class: 'rr-row-kind', text: KIND_LABEL[kind] }) : null,
      sub ? el('span', { class: 'rr-row-sub', text: sub }) : null);
  }

  function render() {
    if (!rules) {
      status.textContent = 'Loading the rules…';
      return;
    }
    ui.clear(results);
    detail.hidden = true;
    results.hidden = false;
    const q = input.value.trim();
    const catFilter = cat ? (e) => e.cat === cat : null;
    if (!q) {
      // Browse: every section of the category, grouped.
      const cats = cat ? CATEGORIES.filter((c) => c.id === cat) : CATEGORIES;
      for (const c of cats) {
        results.append(el('li', { class: 'rr-group', role: 'presentation', text: c.label }));
        for (const s of rules.sections.filter((x) => x.cat === c.id)) results.append(row('rule', s.id, s.title));
      }
      status.textContent = `${rules.sections.length} SRD rules sections. Type to search; spells and items too.`;
      return;
    }
    const hits = search(rules.index, q, { limit: 25, filter: catFilter });
    // Title/alias matches first, then spells/items/monsters by name, then rules that only mention the words.
    const strong = hits.filter((h) => h.score >= 100);
    const weak = hits.filter((h) => h.score < 100);
    for (const h of strong) results.append(row('rule', h.entry.id, h.entry.title, entrySnippet(h.entry, 90)));
    let extra = 0;
    if (!cat && remote.q === q) {
      const others = [...remote.spells, ...remote.items, ...remote.monsters];
      if (others.length) results.append(el('li', { class: 'rr-group', role: 'presentation', text: 'In the compendiums' }));
      for (const o of others) results.append(row(o.kind, o.id, o.title, o.sub));
      extra = others.length;
    }
    if (weak.length) {
      if (strong.length || extra) results.append(el('li', { class: 'rr-group', role: 'presentation', text: 'Mentioned in the rules' }));
      for (const h of weak) results.append(row('rule', h.entry.id, h.entry.title, entrySnippet(h.entry, 90)));
    }
    status.textContent = hits.length + extra ? `${hits.length + extra} result${hits.length + extra === 1 ? '' : 's'}` : `Nothing matches “${q}”.`;
  }

  function onSearchKey(ev) {
    if (ev.key === 'Enter') {
      const first = results.querySelector('.rr-row');
      if (first) show(first.dataset.kind, first.dataset.id);
    } else if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      results.querySelector('.rr-row')?.focus();
    }
  }
  results.addEventListener('keydown', (ev) => {
    if (!['ArrowDown', 'ArrowUp'].includes(ev.key)) return;
    ev.preventDefault();
    const rows = [...results.querySelectorAll('.rr-row')];
    const i = rows.indexOf(document.activeElement);
    const next = rows[i + (ev.key === 'ArrowDown' ? 1 : -1)];
    if (next) next.focus();
    else if (ev.key === 'ArrowUp') input.focus();
  });

  async function fetchEntry(kind, id) {
    if (kind === 'rule') {
      await ready;
      const s = rules.byId.get(id);
      return s ? { ...s, kind: 'rule', src: 'SRD 5.1 · CC BY 4.0' } : null;
    }
    const res = await socket.request('rulesref:get', { kind, id });
    return res.entry;
  }

  let current = null;
  async function show(kind, id) {
    let entry;
    try {
      entry = await fetchEntry(kind, id);
    } catch (err) {
      return ui.toast(err.message, { type: 'error' });
    }
    if (!entry) return ui.toast('That entry is not available', { type: 'error' });
    current = { kind, id };
    results.hidden = true;
    status.textContent = '';
    ui.clear(detail);
    const vis = el('select', { class: 'input input-sm rr-vis', 'aria-label': 'Who sees the card' },
      Object.entries(VIS_LABEL).map(([v, label]) => el('option', { value: v, text: label })));
    vis.value = gm ? 'gm' : 'public';
    const pinned = gm && kind === 'rule' && ctx.state.gmscreen?.isPinned?.(id);
    detail.append(
      el('header', { class: 'rr-detail-head' },
        el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: '← Back', 'aria-label': 'Back to results', onclick: back }),
        el('h4', { class: 'rr-detail-title', text: entry.title })),
      entry.sub && kind !== 'spell' && kind !== 'monster' ? el('p', { class: 'rr-sub', text: entry.sub }) : null,
      el('div', { class: 'rr-detail-body' }, renderBlocks(el, entry.blocks)),
      el('div', { class: 'rr-detail-actions' },
        el('button', { type: 'button', class: 'btn btn-secondary btn-sm', text: 'Post to chat', onclick: () => post(kind, id, vis.value) }),
        vis,
        gm && kind === 'rule' && ctx.state.gmscreen
          ? el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: pinned ? 'Pinned to GM screen' : 'Pin to GM screen', disabled: !!pinned, onclick: (ev) => {
            ctx.state.gmscreen.pin(id);
            ev.currentTarget.textContent = 'Pinned to GM screen';
            ev.currentTarget.disabled = true;
          } })
          : null),
      el('p', { class: 'rr-src', text: `${entry.src ?? 'SRD 5.1 · CC BY 4.0'}${entry.page ? ` · SRD p. ${entry.page}` : ''}` }));
    detail.hidden = false;
    detail.focus({ preventScroll: true });
  }
  function back() {
    current = null;
    render();
    input.focus();
  }

  async function post(kind, id, visibility) {
    try {
      await socket.request('rulesref:post', { kind, id, visibility }, { queue: true });
      ui.toast('Posted to chat', { type: 'success' });
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    }
  }

  /** Open the Rules tab on a section id, or search for text. */
  async function open(idOrQuery = '') {
    ui.activate('rules');
    await ready.catch(() => {});
    if (rules?.byId.has(idOrQuery)) {
      input.value = '';
      return show('rule', idOrQuery);
    }
    input.value = idOrQuery;
    schedule();
    input.focus();
  }

  ready.then(() => {
    if (!current) render();
    // Palette: search the rules from Ctrl+K, and jump straight to conditions and actions.
    for (const s of rules.sections.filter((x) => x.cat === 'conditions' || x.cat === 'actions')) {
      ui.command({ id: `rulesref-${s.id}`, label: `Rule: ${s.title}`, keywords: `srd rules ${s.aliases.join(' ')}`, context: 'Rules', run: () => open(s.id) });
    }
  }, () => {
    status.textContent = 'The rules could not be loaded. Check your connection and reopen the tab.';
  });
  ui.command({ id: 'rulesref-search', label: 'Search the SRD rules', keywords: 'rules srd reference lookup condition spell grapple cover', context: 'Rules', run: () => open('') });

  // Typing "/rule" in chat is handled by the server; this lets other modules open the panel.
  bus.on('rulesref:open', (q) => open(typeof q === 'string' ? q : ''));

  // ----------------------------------------------------------- condition tooltips
  function conditionText(key) {
    const s = rules?.byId.get(String(key));
    return s && s.cat === 'conditions' ? s : null;
  }

  function installConditionTips() {
    let tip = null;
    let target = null;
    let showTimer = null;
    const hide = () => {
      clearTimeout(showTimer);
      tip?.remove();
      tip = null;
      if (target?.dataset.rrTitle !== undefined) {
        target.setAttribute('title', target.dataset.rrTitle);
        delete target.dataset.rrTitle;
      }
      target = null;
    };
    const keyOf = (node) => node.dataset.condition || null;
    function showFor(node) {
      const s = conditionText(keyOf(node));
      if (!s) return;
      tip = el('div', { class: 'rr-tip', role: 'tooltip', id: 'rr-condition-tip' },
        el('strong', { class: 'rr-tip-title', text: s.title }),
        renderBlocks(el, s.blocks.filter((b) => b.t !== 'h')),
        el('span', { class: 'rr-src', text: 'SRD 5.1 · CC BY 4.0' }));
      document.body.append(tip);
      const r = node.getBoundingClientRect();
      const w = tip.offsetWidth;
      const h = tip.offsetHeight;
      const left = Math.max(8, Math.min(window.innerWidth - w - 8, r.left + r.width / 2 - w / 2));
      const top = r.top - h - 8 > 8 ? r.top - h - 8 : Math.min(window.innerHeight - h - 8, r.bottom + 8);
      tip.style.left = `${left}px`;
      tip.style.top = `${top}px`;
      node.setAttribute('aria-describedby', 'rr-condition-tip');
    }
    const enter = (ev) => {
      const node = ev.target.closest?.('[data-condition]');
      if (!node || node === target) return;
      hide();
      target = node;
      // The native title would double up with ours.
      if (node.hasAttribute('title')) {
        node.dataset.rrTitle = node.getAttribute('title');
        node.removeAttribute('title');
      }
      showTimer = setTimeout(() => showFor(node), ev.type === 'focusin' ? 0 : 350);
    };
    const leave = (ev) => {
      if (!target) return;
      const to = ev.relatedTarget;
      if (to && target.contains(to)) return;
      target.removeAttribute('aria-describedby');
      hide();
    };
    document.addEventListener('mouseover', enter);
    document.addEventListener('mouseout', leave);
    document.addEventListener('focusin', enter);
    document.addEventListener('focusout', leave);
    document.addEventListener('keydown', (ev) => ev.key === 'Escape' && tip && hide());
    document.addEventListener('pointerdown', () => tip && hide(), true);
  }
  installConditionTips();

  ctx.state.rulesref = { ready, open, entry: (id) => rules?.byId.get(id) ?? null, conditionText, parseArgs: parseRuleArgs };
}
