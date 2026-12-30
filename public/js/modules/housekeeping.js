// Housekeeping (F-042), GM only: how much storage this table uses, and a
// "Clean up storage" button that removes files no table references any more
// (older than an hour). Lives in the Players tab, below Campaign backup.

const fmtBytes = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n > 0 ? `${Math.max(1, Math.round(n / 1024))} KB` : '0 KB');
const LABELS = { uploads: 'Maps, tokens & images', handouts: 'Handout images', audio: 'Sounds' };

export function init(ctx) {
  if (!ctx.isGM()) return;
  const { el, ui, socket } = ctx;

  const body = ui.section('players', { id: 'storage', order: 70, title: 'Storage' });
  const summary = el('p', { class: 'muted', text: 'Not loaded yet.', 'aria-live': 'polite' });
  const list = el('ul', { class: 'list' });
  const refresh = el('button', { class: 'btn btn-secondary btn-sm', type: 'button', text: 'Refresh' });
  const clean = el('button', { class: 'btn btn-secondary btn-sm', type: 'button', text: 'Clean up storage', title: 'Delete uploaded files that no table uses any more' });

  function render(usage) {
    ui.clear(list);
    summary.textContent = `This table uses ${fmtBytes(usage.bytes)} in ${usage.files} file${usage.files === 1 ? '' : 's'}.`;
    for (const [dir, d] of Object.entries(usage.dirs ?? {})) {
      list.append(el('li', { text: `${LABELS[dir] ?? dir}: ${fmtBytes(d.bytes)} (${d.files})` }));
    }
  }

  async function run(button, label, fn) {
    const text = button.textContent;
    button.disabled = true;
    button.textContent = label;
    try {
      await fn();
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    } finally {
      button.disabled = false;
      button.textContent = text;
    }
  }

  const load = () => run(refresh, 'Loading…', async () => render((await socket.request('housekeeping:usage')).usage));
  refresh.addEventListener('click', load);
  clean.addEventListener('click', () =>
    run(clean, 'Cleaning…', async () => {
      const res = await socket.request('housekeeping:sweep');
      render(res.usage);
      const r = res.result;
      if (!r.ok) ui.toast('Clean-up was skipped: a module could not report its files.', { type: 'error' });
      else if (r.dryRun) ui.toast('Dry run: nothing was deleted (see the server log).');
      else ui.toast(r.deleted ? `Removed ${r.deleted} unused file(s), ${fmtBytes(r.freedBytes)} freed.` : 'Nothing to clean up.', { type: 'success' });
    })
  );

  body.append(summary, list, el('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '8px' } }, refresh, clean));
  // Load lazily: only when the GM opens the Table › Backup tab (where Storage lives).
  let loaded = false;
  ctx.bus.on('ui:tab', (id) => {
    if ((id === 'players' || id === 'backup') && !loaded) {
      loaded = true;
      load();
    }
  });
}
