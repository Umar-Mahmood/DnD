import { el, clear } from './dom.js';
import {
  GROUPS, resolveTab, resolveSection, homeOf, visibleFor, splitCount, badgeText, groupBadge, pickGroupTab,
  parseNavState, pushRecent, searchCommands, normalizeShortcut, findShortcutConflicts, shortcutsFor,
} from './nav-logic.js';

/**
 * Shell UI shared by all modules.
 *
 *   const panel = ui.tab('notes', { label: 'Notes', order: 50 });   // side-panel tab (idempotent)
 *   const box   = ui.section('chat', { id: 'dice', order: 20 });     // stacked section inside a tab
 *   ui.action({ id: 'fit', label: 'Fit', onClick })                  // top-bar button
 *   ui.badge('chat', 3)                                              // unread count on a tab (true = dot, 0 = clear)
 *   ui.command({ id: 'x', label: 'Do X', run })                      // extra entry in the Ctrl+K palette
 *   ui.shortcut({ id: 'x', keys: 'Shift+X', label: 'Do X' })          // declare a key (Help, palette, clash check)
 *   ui.toast('Saved', { type: 'success' })
 *
 * Navigation (UX pass): tabs are grouped into four sections (Play / Map / World /
 * Table, see nav-logic.js). The left rail (#tabs) shows the sections; the chip
 * row above the panels shows the tools of the open section. Where a tab lives,
 * which tabs are merged (fog + vision) and which sections move to their own tab
 * is decided by nav-logic.js, so modules keep calling ui.tab/ui.section as before.
 * Ctrl+K (⌘K) opens a command palette over every tab, section and command.
 */
export function createUI({ tabsNav, tabsBody, actionsBar, toastHost, bus, storageKey = 'rollhaven:nav' }) {
  const tabs = new Map(); // id -> { id, label, count, order, group, keywords, roles, button, panel, sections: Map, badge }
  let activeTab = null;
  let role = null;
  let userPicked = false; // once the user picks a tab, late tabs never steal focus

  // ------------------------------------------------------------ remembered state
  const nav = (() => {
    try {
      return parseNavState(localStorage.getItem(storageKey));
    } catch {
      return parseNavState(null);
    }
  })();
  const saveNav = () => {
    try {
      localStorage.setItem(storageKey, JSON.stringify(nav));
    } catch {
      /* private mode */
    }
  };

  // ------------------------------------------------------------ DOM: rail + chips
  tabsNav.classList.add('nav-rail');
  tabsNav.setAttribute('aria-label', 'Tool sections');
  tabsNav.removeAttribute('role');
  const subNav = el('div', { class: 'nav-sub', role: 'tablist', 'aria-label': 'Tools' });
  const subTitle = el('span', { class: 'nav-sub-title' });
  const subWrap = el('div', { class: 'nav-sub-wrap' }, subTitle, subNav);
  tabsBody.parentElement.insertBefore(subWrap, tabsBody);

  const searchBtn = el(
    'button',
    { class: 'tab nav-group nav-search', type: 'button', title: 'Find any tool (Ctrl+K)', 'aria-keyshortcuts': 'Control+K Meta+K', onclick: () => openPalette() },
    el('span', { class: 'nav-icon', 'aria-hidden': 'true', text: '⌕' }),
    el('span', { class: 'nav-label', text: 'Find' }),
    el('kbd', { class: 'nav-kbd', 'aria-hidden': 'true', text: navigator.platform?.startsWith('Mac') ? '⌘K' : 'Ctrl K' })
  );
  const groupNodes = new Map();
  for (const g of GROUPS) {
    const badge = el('span', { class: 'nav-badge', hidden: true });
    const button = el(
      'button',
      {
        class: 'tab nav-group',
        type: 'button',
        title: `${g.label}: ${g.hint}`,
        'aria-pressed': 'false',
        dataset: { group: g.id },
        onclick: () => openGroup(g.id),
      },
      el('span', { class: 'nav-icon', 'aria-hidden': 'true', text: g.icon }),
      el('span', { class: 'nav-label', text: g.label }),
      badge
    );
    groupNodes.set(g.id, { button, badge, hidden: true });
    button.hidden = true;
  }
  tabsNav.append(searchBtn, ...[...groupNodes.values()].map((g) => g.button));

  const shown = (t) => visibleFor(t, role) && !t.hiddenTab;
  const tabsOf = (groupId) => [...tabs.values()].filter((t) => t.group === groupId && shown(t)).sort((a, b) => a.order - b.order);

  function renderRail() {
    for (const g of GROUPS) {
      const node = groupNodes.get(g.id);
      const list = tabsOf(g.id);
      node.button.hidden = !list.length;
      const on = !!activeTab && tabs.get(activeTab)?.group === g.id;
      node.button.classList.toggle('active', on);
      node.button.setAttribute('aria-pressed', String(on));
      const b = badgeText(groupBadge(list.filter((t) => t.id !== activeTab || document.body.classList.contains('panel-collapsed')).map((t) => t.badge)));
      node.badge.hidden = b === null;
      node.badge.textContent = b ?? '';
      node.badge.classList.toggle('dot', b === '');
    }
  }

  function renderChips() {
    const t = activeTab ? tabs.get(activeTab) : null;
    const list = t ? tabsOf(t.group) : [];
    subTitle.textContent = t ? GROUPS.find((g) => g.id === t.group)?.label ?? '' : '';
    // Keep the existing buttons (focus survives), just re-order and toggle.
    for (const x of tabs.values()) x.button.hidden = !list.includes(x);
    for (const x of list) {
      subNav.append(x.button);
      const on = x.id === activeTab;
      x.button.classList.toggle('active', on);
      x.button.setAttribute('aria-selected', String(on));
      x.button.tabIndex = on ? 0 : -1;
    }
  }

  function paintTab(t) {
    t.labelNode.textContent = t.label;
    t.countNode.hidden = t.count === null;
    t.countNode.textContent = t.count === null ? '' : String(t.count);
    const b = badgeText(t.badge);
    t.badgeNode.hidden = b === null;
    t.badgeNode.textContent = b ?? '';
    t.badgeNode.classList.toggle('dot', b === '');
    t.button.title = t.label;
    t.headingNode.textContent = t.label;
  }

  function activate(id, { user = false } = {}) {
    const realId = resolveTab(id);
    const tab = tabs.get(realId);
    if (!tab) return;
    if (user) userPicked = true;
    activeTab = realId;
    for (const t of tabs.values()) t.panel.hidden = t.id !== realId;
    renderChips();
    renderRail();
    if (user || userPicked) {
      nav.tab = realId;
      nav.perGroup[tab.group] = realId;
      saveNav();
    }
    bus.emit('ui:tab', realId);
  }

  function openGroup(groupId) {
    const list = tabsOf(groupId).map((t) => t.id);
    const id = pickGroupTab(list, nav.perGroup[groupId]);
    if (!id) return;
    document.body.classList.remove('panel-collapsed');
    activate(id, { user: true });
    tabs.get(id)?.button.focus({ preventScroll: true });
  }

  /** First tab to open while modules load: the remembered one, else the lowest Play tab. */
  function maybeAutoActivate(t) {
    if (userPicked || !shown(t)) return;
    if (nav.tab && t.id === nav.tab) return activate(t.id);
    const cur = activeTab ? tabs.get(activeTab) : null;
    if (cur && nav.tab && cur.id === nav.tab) return;
    const rank = (x) => (x.group === 'play' ? 0 : 1) * 10000 + x.order;
    if (!cur || !shown(cur) || rank(t) < rank(cur)) activate(t.id);
  }

  function tab(id, { label = id, order = 100, icon = '', group, keywords, roles } = {}) {
    const realId = resolveTab(id);
    let t = tabs.get(realId);
    const aliased = realId !== id;
    if (t) {
      // Later definitions may refine the label (any module may create a tab first).
      // A merged tab keeps its curated label; counts ("Players (3)") show apart.
      if (label !== id && !aliased) {
        const split = splitCount(label);
        if (!homeOf(realId).label) t.label = split.label;
        t.count = split.count;
        paintTab(t);
        renderCommandsLater();
      }
      return t.panel;
    }
    const home = homeOf(realId, { group, order, keywords, roles });
    const split = splitCount(aliased ? realId : label);
    const labelNode = el('span', { class: 'tab-label' });
    const countNode = el('span', { class: 'tab-count', hidden: true });
    const badgeNode = el('span', { class: 'nav-badge', hidden: true });
    const button = el(
      'button',
      { class: 'tab nav-chip', type: 'button', role: 'tab', id: `tab-btn-${realId}`, 'aria-controls': `tab-panel-${realId}`, 'aria-selected': 'false', tabindex: '-1', dataset: { tab: realId }, onclick: () => activate(realId, { user: true }) },
      icon ? el('span', { class: 'tab-icon', 'aria-hidden': 'true', text: icon }) : null,
      labelNode,
      countNode,
      badgeNode
    );
    // F-023: labelled by its chip, focusable (panels scroll), and headed by an h2 so the h3 section titles nest.
    const panel = el('div', { class: `tab-panel tab-${realId}${aliased ? ` tab-${id}` : ''}`, role: 'tabpanel', id: `tab-panel-${realId}`, 'aria-labelledby': `tab-btn-${realId}`, tabindex: '0', hidden: true, dataset: { tab: realId } });
    const headingNode = el('h2', { class: 'sr-only tab-panel-heading' });
    panel.append(headingNode);
    t = {
      id: realId,
      order: home.order,
      group: home.group,
      roles: home.roles,
      keywords: home.keywords,
      label: home.label ?? split.label,
      count: aliased ? null : split.count,
      badge: null,
      hiddenTab: false,
      button,
      panel,
      labelNode,
      countNode,
      badgeNode,
      headingNode,
      sections: new Map(),
    };
    tabs.set(realId, t);
    paintTab(t);
    subNav.append(button);
    tabsBody.append(panel);
    if (aliased) panel.classList.add(`tab-${id}`);
    maybeAutoActivate(t);
    renderChips();
    renderRail();
    renderCommandsLater();
    return panel;
  }

  function section(tabId, { id, order = 100, grow = false, title } = {}) {
    const where = resolveSection(tabId, id, order);
    tab(where.tab === tabId ? tabId : where.tab);
    const t = tabs.get(resolveTab(where.tab));
    if (t.sections.has(id)) return t.sections.get(id).body;
    const body = el('div', { class: 'section-body' });
    const node = el(
      'section',
      { class: `panel-section${grow ? ' grow' : ''}`, dataset: { section: id } },
      title ? el('h3', { class: 'section-title', text: title }) : null,
      body
    );
    t.sections.set(id, { order: where.order, node, body, title: title ?? '' });
    for (const s of [...t.sections.values()].sort((a, b) => a.order - b.order)) t.panel.append(s.node);
    renderCommandsLater();
    return body;
  }

  /** Unread / attention badge on a tab: a number, true (a dot) or 0/null (none). */
  function badge(id, value) {
    const t = tabs.get(resolveTab(id));
    if (!t) return;
    t.badge = value === true ? true : Number(value) > 0 ? Number(value) : null;
    paintTab(t);
    renderRail();
  }

  /** Show only some tabs to a role (called once the seat is known). */
  function setRole(r) {
    role = r ?? null;
    for (const t of tabs.values()) if (!shown(t) && activeTab === t.id) activeTab = null;
    if (!activeTab) {
      const first = [...tabs.values()].filter(shown).sort((a, b) => (a.group === 'play' ? 0 : 1) - (b.group === 'play' ? 0 : 1) || a.order - b.order)[0];
      if (first) activate(first.id);
    }
    renderChips();
    renderRail();
  }

  const actions = [];
  function action({ id, label, title, icon, onClick, order = 100 }) {
    const node = el(
      'button',
      { class: 'btn btn-ghost btn-sm', type: 'button', title: title ?? label, dataset: { action: id }, onclick: onClick },
      icon ? el('span', { 'aria-hidden': 'true', text: icon }) : null,
      label ? el('span', { class: 'action-label', text: label }) : null
    );
    actions.push({ order, node, id, label: label || title || id, title });
    for (const a of [...actions].sort((x, y) => x.order - y.order)) actionsBar.append(a.node);
    renderCommandsLater();
    return node;
  }

  // ------------------------------------------------------------ command palette
  const extraCommands = new Map(); // id -> { id, label, keywords, run, roles, group }
  /** Add an entry to the Ctrl+K palette. `run()` is called when it is picked. */
  function command({ id, label, keywords = '', run, roles = null, context = 'Command', keys = null }) {
    if (!id || typeof run !== 'function') return;
    extraCommands.set(id, { id: `cmd:${id}`, kind: 'action', label, keywords, run, roles, context, keys: normalizeShortcut(keys) ?? keys });
  }

  // ------------------------------------------------------------ keyboard shortcuts
  // A registry of who binds which key, so two modules cannot silently take the
  // same one. Modules keep handling their own keydown; they declare the binding
  // here so Help and the palette can list it and clashes are reported.
  const shortcutMap = new Map(); // id -> { id, keys, label, roles, order, scope, tab, context }
  const reportedClashes = new Set();
  /**
   * Declare a binding. `keys` like "H", "Shift+H", "Ctrl+K"; `scope: 'mouse'`
   * for gestures such as "Alt + click" (listed, not checked). `tab`: the key
   * opens that tab (its palette entry shows the key).
   */
  function shortcut({ id, keys, label, roles = null, order = 100, scope = 'key', tab: tabId = null, context = '' }) {
    if (!id || !keys || !label) return;
    const norm = scope === 'mouse' ? keys : normalizeShortcut(keys) ?? keys;
    shortcutMap.set(id, { id, keys: norm, label, roles, order, scope, tab: tabId ? resolveTab(tabId) : null, context });
    for (const c of findShortcutConflicts([...shortcutMap.values()])) {
      const sig = `${c.keys}:${c.ids.sort().join(',')}`;
      if (reportedClashes.has(sig)) continue;
      reportedClashes.add(sig);
      console.warn(`[ui] keyboard shortcut ${c.keys} is bound more than once: ${c.ids.join(', ')}`);
    }
    renderCommandsLater();
  }
  const shortcutList = () => shortcutsFor([...shortcutMap.values()], role);

  function allCommands() {
    const out = [];
    for (const t of tabs.values()) {
      if (!shown(t)) continue;
      const groupLabel = GROUPS.find((g) => g.id === t.group)?.label ?? '';
      const tabKey = [...shortcutMap.values()].find((k) => k.tab === t.id)?.keys ?? null;
      out.push({ id: `tab:${t.id}`, kind: 'tab', label: t.label, context: groupLabel, keys: tabKey, keywords: t.keywords, group: t.group, order: t.order, badge: t.badge, run: () => activate(t.id, { user: true }) });
      for (const [sid, s] of t.sections) {
        if (!s.title || s.node.hidden) continue;
        out.push({
          id: `sec:${t.id}/${sid}`,
          kind: 'section',
          label: s.title,
          context: `${groupLabel} › ${t.label}`,
          keywords: t.keywords,
          group: t.group,
          run: () => {
            activate(t.id, { user: true });
            s.node.scrollIntoView({ block: 'start', behavior: 'smooth' });
            s.node.classList.remove('nav-flash');
            void s.node.offsetWidth;
            s.node.classList.add('nav-flash');
            setTimeout(() => s.node.classList.remove('nav-flash'), 1600);
            s.node.querySelector('input, select, textarea, button')?.focus({ preventScroll: true });
          },
        });
      }
    }
    for (const a of actions) {
      if (!a.node.isConnected || a.node.hidden || a.node.closest('[hidden]')) continue;
      if (extraCommands.has(a.id)) continue; // the module listed it itself (with a better label)
      out.push({ id: `act:${a.id}`, kind: 'action', label: a.label, context: 'Top bar', keywords: a.title ?? '', run: () => a.node.click() });
    }
    for (const c of extraCommands.values()) if (!c.roles || !role || c.roles.includes(role)) out.push(c);
    return out;
  }
  let commandsDirty = true;
  function renderCommandsLater() {
    commandsDirty = true;
    if (palette?.open) queueMicrotask(() => palette?.open && renderResults());
  }

  let palette = null;
  let results = [];
  let cursor = 0;
  function buildPalette() {
    const input = el('input', {
      class: 'palette-input',
      type: 'text',
      placeholder: 'Find a tool: fog, invite, initiative, monster…',
      'aria-label': 'Find a tool',
      role: 'combobox',
      'aria-expanded': 'true',
      'aria-controls': 'palette-list',
      autocomplete: 'off',
      spellcheck: 'false',
    });
    const list = el('ul', { class: 'palette-list', id: 'palette-list', role: 'listbox', 'aria-label': 'Results' });
    const foot = el('div', { class: 'palette-foot' }, el('span', {}, el('kbd', { text: '↑↓' }), ' move'), el('span', {}, el('kbd', { text: 'Enter' }), ' open'), el('span', {}, el('kbd', { text: 'Esc' }), ' close'));
    const dialog = el('dialog', { class: 'palette', 'aria-label': 'Find a tool', 'data-no-board-keys': '' }, el('div', { class: 'palette-box' }, input, list, foot));
    dialog.addEventListener('click', (ev) => ev.target === dialog && dialog.close());
    dialog.addEventListener('keydown', (ev) => {
      if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        ev.preventDefault();
        cursor = (cursor + (ev.key === 'ArrowDown' ? 1 : -1) + results.length) % Math.max(1, results.length);
        paintCursor();
      } else if (ev.key === 'Enter') {
        ev.preventDefault();
        runAt(cursor);
      }
    });
    input.addEventListener('input', () => {
      cursor = 0;
      renderResults();
    });
    document.body.append(dialog);
    palette = { dialog, input, list, get open() { return dialog.open; } };
  }
  function renderResults() {
    const all = allCommands();
    commandsDirty = false;
    results = searchCommands(all, palette.input.value, { recent: nav.recent, limit: 14 });
    clear(palette.list);
    if (!results.length) palette.list.append(el('li', { class: 'palette-empty', text: 'Nothing found. Try another word.' }));
    results.forEach((c, i) => {
      const b = badgeText(c.badge);
      palette.list.append(
        el(
          'li',
          { class: 'palette-item', role: 'option', id: `palette-opt-${i}`, 'aria-selected': 'false', dataset: { kind: c.kind }, onclick: () => runAt(i), onmousemove: () => i !== cursor && ((cursor = i), paintCursor()) },
          el('span', { class: 'palette-kind', 'aria-hidden': 'true', text: c.kind === 'tab' ? '▣' : c.kind === 'section' ? '§' : '▸' }),
          el('span', { class: 'palette-label', text: c.label }),
          b !== null ? el('span', { class: `nav-badge${b === '' ? ' dot' : ''}`, text: b }) : null,
          el('span', { class: 'palette-context', text: c.context ?? '' }),
          c.keys ? el('kbd', { class: 'palette-keys', text: c.keys }) : null
        )
      );
    });
    paintCursor();
  }
  function paintCursor() {
    [...palette.list.children].forEach((li, i) => li.setAttribute('aria-selected', String(i === cursor)));
    palette.input.setAttribute('aria-activedescendant', results.length ? `palette-opt-${cursor}` : '');
    palette.list.children[cursor]?.scrollIntoView({ block: 'nearest' });
  }
  function runAt(i) {
    const c = results[i];
    if (!c) return;
    nav.recent = pushRecent(nav.recent, c.id);
    saveNav();
    palette.dialog.close();
    document.body.classList.remove('panel-collapsed');
    bus.emit('ui:command', { id: c.id });
    c.run();
  }
  function openPalette(query = '') {
    if (!palette) buildPalette();
    if (palette.open) return palette.input.select();
    palette.input.value = query;
    cursor = 0;
    renderResults();
    palette.dialog.showModal();
    palette.input.focus();
  }
  window.addEventListener(
    'keydown',
    (ev) => {
      if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && !ev.shiftKey && (ev.key === 'k' || ev.key === 'K')) {
        if (document.querySelector('dialog[open]:not(.palette)')) return; // another modal owns the keyboard
        ev.preventDefault();
        ev.stopPropagation();
        if (palette?.open) palette.dialog.close();
        else openPalette();
      }
    },
    { capture: true }
  );

  // Keyboard on the chip row: arrows move between the open section's tools.
  subNav.addEventListener('keydown', (ev) => {
    if (ev.key !== 'ArrowRight' && ev.key !== 'ArrowLeft' && ev.key !== 'Home' && ev.key !== 'End') return;
    const t = activeTab ? tabs.get(activeTab) : null;
    if (!t) return;
    const list = tabsOf(t.group);
    const i = list.indexOf(t);
    const next = ev.key === 'Home' ? 0 : ev.key === 'End' ? list.length - 1 : (i + (ev.key === 'ArrowRight' ? 1 : -1) + list.length) % list.length;
    ev.preventDefault();
    activate(list[next].id, { user: true });
    list[next].button.focus();
  });
  // Collapsing the panel shows badges for the open tab too.
  new MutationObserver(() => renderRail()).observe(document.body, { attributes: true, attributeFilter: ['class'] });

  function toast(message, { type = 'info', ms = 3500 } = {}) {
    const node = el('div', { class: `toast toast-${type}`, role: type === 'error' ? 'alert' : 'status', text: message });
    toastHost.append(node);
    requestAnimationFrame(() => node.classList.add('show'));
    setTimeout(() => {
      node.classList.remove('show');
      setTimeout(() => node.remove(), 300);
    }, ms);
  }

  /** Small helper for consistent form rows: label + control. */
  function field(label, control, hint) {
    return el('label', { class: 'field' }, el('span', { class: 'field-label', text: label }), control, hint ? el('small', { class: 'hint', text: hint }) : null);
  }

  /** Load a module's stylesheet once, e.g. ui.stylesheet('/css/modules/chat.css'). */
  function stylesheet(href) {
    if (document.querySelector(`link[data-module-css="${CSS.escape(href)}"]`)) return;
    document.head.append(el('link', { rel: 'stylesheet', href, dataset: { moduleCss: href } }));
  }

  /**
   * Bring a floating window (sheet, journal entry, stat block...) to the front.
   * All modules share one stacking order, so the window used last is on top
   * whichever module owns it. The range stays between 40 and 800: above board
   * docks and popovers, below dialogs, the audio prompt (900) and toasts (1000).
   */
  let windowZ = 40;
  function raise(node) {
    if (!node) return;
    if (Number(node.style.zIndex) === windowZ && windowZ > 40) return;
    if (windowZ >= 800) {
      const open = [...document.querySelectorAll('[data-floating-window]')].sort((a, b) => Number(a.style.zIndex) - Number(b.style.zIndex));
      windowZ = 40;
      for (const w of open) if (w !== node) w.style.zIndex = String(++windowZ);
    }
    node.setAttribute('data-floating-window', '');
    node.style.zIndex = String(++windowZ);
  }

  shortcut({ id: 'palette', keys: 'Ctrl+K', label: 'Find any tool or panel (⌘K on a Mac)', order: 1 });

  return {
    tab,
    section,
    action,
    toast,
    field,
    stylesheet,
    activate: (id) => activate(id, { user: true }),
    openGroup,
    badge,
    command,
    shortcut,
    /** Declared bindings for the current role, for Help. */
    shortcuts: shortcutList,
    /** Clashing bindings: [{ keys, ids }] (also logged as a console warning). */
    shortcutConflicts: () => findShortcutConflicts([...shortcutMap.values()]),
    openPalette,
    setRole,
    clear,
    raise,
    get activeTab() {
      return activeTab;
    },
    /** Is this tab on screen right now (its panel open and the side panel not collapsed)? */
    isShowing(id) {
      return activeTab === resolveTab(id) && !document.body.classList.contains('panel-collapsed');
    },
  };
}
