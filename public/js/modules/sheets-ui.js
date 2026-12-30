// Small floating-window helper for the Sheets v3 windows (spell browser, cast
// dialog, character builder, level-up, rests). Not a module of its own (not in
// index.json): imported by spells.js and sheets-wizard.js.
//
// Windows follow the house rules: ui.raise (one stacking order; full screen on
// phones), data-no-board-keys (board shortcuts stand down), Esc closes, the
// close button has aria-label="Close" (mobile back gesture), drag by header.

export function floatWindow(ctx, { title, cls = '', width = 720, height = null, onClose = null, label = title }) {
  const { el, ui } = ctx;
  const titleNode = el('span', { class: 'fw-title', text: title });
  const closeBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-icon btn-sm', title: 'Close (Esc)', 'aria-label': 'Close', text: '✕' });
  const head = el('header', { class: 'fw-head' }, titleNode, el('div', { class: 'fw-buttons' }, closeBtn));
  const body = el('div', { class: 'fw-body' });
  const foot = el('footer', { class: 'fw-foot', hidden: true });
  const win = el('div', { class: `fw ${cls}`, role: 'dialog', 'aria-label': label, tabindex: '-1', 'data-no-board-keys': true }, head, body, foot);
  const area = document.querySelector('#board')?.getBoundingClientRect() ?? { left: 0, top: 0, width: innerWidth, height: innerHeight };
  const w = Math.min(width, innerWidth - 24);
  const h = Math.min(height ?? area.height - 40, innerHeight - 24);
  Object.assign(win.style, {
    width: `${Math.max(320, w)}px`,
    height: `${Math.max(280, h)}px`,
    left: `${Math.max(8, area.left + (area.width - w) / 2)}px`,
    top: `${Math.max(8, area.top + 20)}px`,
  });
  document.body.append(win);
  ui.raise(win);
  win.addEventListener('pointerdown', () => ui.raise(win), true);

  head.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0 || ev.target.closest('button, input, select')) return;
    const sx = ev.clientX;
    const sy = ev.clientY;
    const left = win.offsetLeft;
    const top = win.offsetTop;
    head.setPointerCapture(ev.pointerId);
    const move = (e) => {
      win.style.left = `${Math.max(-win.offsetWidth + 120, Math.min(innerWidth - 120, left + e.clientX - sx))}px`;
      win.style.top = `${Math.max(0, Math.min(innerHeight - 48, top + e.clientY - sy))}px`;
    };
    head.addEventListener('pointermove', move);
    head.addEventListener('pointerup', () => head.removeEventListener('pointermove', move), { once: true });
  });

  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    win.remove();
    onClose?.();
  }
  closeBtn.addEventListener('click', close);
  win.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    const t = ev.target;
    if (t.matches?.('input, textarea, select') && t.value) return void t.blur();
    ev.stopPropagation();
    close();
  });
  win.focus({ preventScroll: true });
  return {
    win,
    body,
    foot,
    close,
    get closed() {
      return closed;
    },
    setTitle: (t) => (titleNode.textContent = t),
    focus: () => {
      ui.raise(win);
      win.focus({ preventScroll: true });
    },
  };
}

/** Render SRD paragraphs; a run of "|" lines becomes a table. */
export function paragraphs(el, list) {
  const out = [];
  let rows = null;
  const flush = () => {
    if (!rows) return;
    const cells = rows.filter((r) => !/^\|\s*-/.test(r)).map((r) => r.replace(/^\||\|$/g, '').split('|').map((c) => c.trim()));
    const [headRow, ...bodyRows] = cells;
    out.push(el('table', { class: 'fw-table' }, el('thead', {}, el('tr', {}, headRow.map((c) => el('th', { text: c })))), el('tbody', {}, bodyRows.map((r) => el('tr', {}, r.map((c) => el('td', { text: c })))))));
    rows = null;
  };
  for (const p of list ?? []) {
    if (p.startsWith('|')) (rows ??= []).push(p);
    else {
      flush();
      const m = /^([A-Z][^.]{2,40}\.) (.*)$/s.exec(p);
      // "Bold lead-in." paragraphs (Chain Lightning: "At Higher Levels.") get a strong label.
      out.push(m && /^[A-Z][a-z]+( [A-Za-z]+){0,4}\.$/.test(m[1]) && m[1].split(' ').length <= 5 ? el('p', {}, el('strong', { text: m[1] }), ` ${m[2]}`) : el('p', { text: p }));
    }
  }
  flush();
  return out;
}
