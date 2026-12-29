import { el, clear } from './dom.js';

/**
 * Shell UI shared by all modules.
 *
 *   const panel = ui.tab('notes', { label: 'Notes', order: 50 });   // side-panel tab (idempotent)
 *   const box   = ui.section('chat', { id: 'dice', order: 20 });     // stacked section inside a tab
 *   ui.action({ id: 'fit', label: 'Fit', onClick })                  // top-bar button
 *   ui.toast('Saved', { type: 'success' })
 */
export function createUI({ tabsNav, tabsBody, actionsBar, toastHost, bus }) {
  const tabs = new Map(); // id -> { id, label, order, button, panel, sections: Map }
  let activeTab = null;

  function sortChildren(parent, items) {
    for (const item of [...items].sort((a, b) => a.order - b.order)) parent.append(item.node);
  }

  function activate(id) {
    const tab = tabs.get(id);
    if (!tab) return;
    activeTab = id;
    for (const t of tabs.values()) {
      const on = t.id === id;
      t.button.classList.toggle('active', on);
      t.button.setAttribute('aria-selected', String(on));
      t.panel.hidden = !on;
    }
    bus.emit('ui:tab', id);
  }

  function tab(id, { label = id, order = 100, icon = '' } = {}) {
    let t = tabs.get(id);
    if (t) {
      // Later definitions may refine label/order (any module may create a tab first).
      if (label !== id) t.labelNode.textContent = label;
      return t.panel;
    }
    const labelNode = el('span', { class: 'tab-label', text: label });
    const button = el(
      'button',
      { class: 'tab', type: 'button', role: 'tab', 'aria-selected': 'false', onclick: () => activate(id) },
      icon ? el('span', { class: 'tab-icon', 'aria-hidden': 'true', text: icon }) : null,
      labelNode
    );
    const panel = el('div', { class: `tab-panel tab-${id}`, role: 'tabpanel', hidden: true });
    t = { id, order, button, panel, labelNode, sections: new Map() };
    tabs.set(id, t);
    sortChildren(tabsNav, [...tabs.values()].map((x) => ({ order: x.order, node: x.button })));
    tabsBody.append(panel);
    if (!activeTab || order < tabs.get(activeTab).order) activate(id);
    return panel;
  }

  function section(tabId, { id, order = 100, grow = false, title } = {}) {
    tab(tabId);
    const t = tabs.get(tabId);
    if (t.sections.has(id)) return t.sections.get(id).body;
    const body = el('div', { class: 'section-body' });
    const node = el(
      'section',
      { class: `panel-section${grow ? ' grow' : ''}`, dataset: { section: id } },
      title ? el('h3', { class: 'section-title', text: title }) : null,
      body
    );
    t.sections.set(id, { order, node, body });
    sortChildren(t.panel, [...t.sections.values()]);
    return body;
  }

  const actions = [];
  function action({ id, label, title, icon, onClick, order = 100 }) {
    const node = el(
      'button',
      { class: 'btn btn-ghost btn-sm', type: 'button', title: title ?? label, dataset: { action: id }, onclick: onClick },
      icon ? el('span', { 'aria-hidden': 'true', text: icon }) : null,
      label ? el('span', { class: 'action-label', text: label }) : null
    );
    actions.push({ order, node });
    sortChildren(actionsBar, actions);
    return node;
  }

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

  return { tab, section, action, toast, field, stylesheet, activate, clear, raise, get activeTab() { return activeTab; } };
}
