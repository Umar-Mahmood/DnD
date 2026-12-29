/**
 * DOM helpers. User-provided text is ALWAYS inserted as text nodes /
 * textContent — never via innerHTML.
 *
 *   el('button', { class: 'btn', onclick: fn, title: 'Roll' }, 'Roll d20')
 */
export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key === 'style' && typeof value === 'object') Object.assign(node.style, value);
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
    else if (key in node && typeof value !== 'string') node[key] = value; // e.g. checked, value, disabled
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  append(node, children);
  return node;
}

function append(node, children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

export function clear(node) {
  while (node.firstChild) node.firstChild.remove();
  return node;
}

export function formatTime(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/** True when the keyboard focus is in a text field (so shortcuts should not fire). */
export function isTyping() {
  const a = document.activeElement;
  return !!a && (a.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(a.tagName));
}

/** Containers marked with this attribute keep board shortcuts out (floating windows, popovers, the side panel). */
export const NO_BOARD_KEYS = 'data-no-board-keys';

/**
 * May a board-wide keyboard shortcut (Delete a token, M/T/D tools, fog keys...)
 * act on this key event? No while typing in a field, while a modal <dialog> is
 * open, or while the event comes from (or the focus is inside) an element
 * marked `data-no-board-keys`. Every module's window-level key handler for
 * board shortcuts calls this first (also available as ctx.keys.isBoardShortcutAllowed).
 */
export function isBoardShortcutAllowed(ev) {
  if (isTyping()) return false;
  const inside = (n) => n instanceof Element && !!n.closest(`[${NO_BOARD_KEYS}]`);
  if (inside(ev?.target) || inside(document.activeElement)) return false;
  if (ev?.target?.isContentEditable) return false;
  return !document.querySelector('dialog[open]');
}
