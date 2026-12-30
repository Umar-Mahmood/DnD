// Campaign backup (F-036), GM only: download the whole campaign as one .zip,
// restore a backup as a NEW table, hand restored players their seat links,
// and keep server-side snapshots. Lives in the Players tab.

const fmtBytes = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const fmtDate = (t) => new Date(t).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export function init(ctx) {
  if (!ctx.isGM()) return;
  const { el, ui, socket, bus } = ctx;
  ui.stylesheet('/css/modules/backup.css');
  const code = () => ctx.room.code;
  const authHeaders = () => ({ 'X-Player-Key': ctx.store.getKey(code()) ?? '' });

  /** Fetch a zip with the player key and hand it to the browser as a download. */
  async function download(url, fallbackName) {
    const res = await fetch(url, { headers: authHeaders() });
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      throw new Error(body?.error || `Download failed (${res.status})`);
    }
    const blob = await res.blob();
    const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? fallbackName;
    const href = URL.createObjectURL(blob);
    const a = el('a', { href, download: name, hidden: true });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(href), 60_000);
    return blob.size;
  }

  async function busy(button, label, fn) {
    const text = button.textContent;
    button.disabled = true;
    button.textContent = label;
    try {
      return await fn();
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
      return null;
    } finally {
      button.disabled = false;
      button.textContent = text;
    }
  }

  // ------------------------------------------------------------- export
  const body = ui.section('players', { id: 'backup', order: 60, title: 'Campaign backup' });
  body.classList.add('backup');
  const withChat = el('input', { type: 'checkbox', id: 'backup-chat' });
  const exportBtn = el('button', {
    class: 'btn btn-primary btn-sm',
    type: 'button',
    text: 'Download backup',
    onclick: () =>
      busy(exportBtn, 'Packing…', async () => {
        const size = await download(`/api/rooms/${code()}/backup${withChat.checked ? '?chat=1' : ''}`, 'rollhaven-backup.zip');
        ui.toast(`Backup downloaded (${fmtBytes(size)})`, { type: 'success' });
      }),
  });
  body.append(
    el('p', { class: 'muted backup-hint', text: 'Scenes, tokens, fog, walls, drawings, sheets, journal, handouts, sounds, encounters and homebrew in one .zip file.' }),
    el('div', { class: 'backup-row' }, el('label', { class: 'backup-check', for: 'backup-chat' }, withChat, el('span', { text: 'Include chat history' })), exportBtn)
  );

  // ------------------------------------------------------------- import
  const file = el('input', { type: 'file', accept: '.zip,application/zip', class: 'backup-file', 'aria-label': 'Backup file' });
  const importBtn = el('button', { class: 'btn btn-secondary btn-sm', type: 'button', text: 'Restore as new table', disabled: true });
  const result = el('div', { class: 'backup-result', hidden: true, 'aria-live': 'polite' });
  file.addEventListener('change', () => {
    importBtn.disabled = !file.files?.length;
  });
  importBtn.addEventListener('click', () =>
    busy(importBtn, 'Restoring…', async () => {
      const f = file.files?.[0];
      if (!f) return;
      const form = new FormData();
      form.append('file', f, f.name);
      const res = await ctx.api.post(`/api/rooms/${code()}/backup/import`, { form });
      ctx.store.setKey(res.room.code, res.key);
      ctx.store.rememberRoom(res.room, 'gm');
      file.value = '';
      importBtn.disabled = true;
      showResult(res);
    })
  );

  function showResult(res) {
    ui.clear(result);
    result.hidden = false;
    const { warnings = [], seats = [] } = res.report ?? {};
    const parts = [
      el('p', { class: 'backup-ok', text: `Restored “${res.room.name}” as table ${res.room.code}.` }),
      seats.length ? el('p', { class: 'muted', text: `${seats.length} player seat(s) were restored. Open the new table and send each player their seat link (Invite › Seat links, in the top bar).` }) : null,
      warnings.length
        ? el('details', { class: 'backup-warnings' }, el('summary', { text: `${warnings.length} note(s)` }), el('ul', {}, ...warnings.map((w) => el('li', { text: w }))))
        : null,
      el('a', { class: 'btn btn-primary btn-sm', href: `/table.html?room=${encodeURIComponent(res.room.code)}`, text: 'Open the restored table' }),
    ];
    result.append(...parts.filter(Boolean)); // Element.append would print the nulls
  }

  body.append(
    el('h4', { class: 'backup-sub', text: 'Restore a backup' }),
    el('p', { class: 'muted backup-hint', text: 'Creates a new table with fresh ids; this table is not changed. You become its GM.' }),
    el('div', { class: 'backup-row' }, file, importBtn),
    result
  );

  // -------------------------------------------------------------- seats
  const seatsBox = el('div', { class: 'backup-seats', hidden: true });
  body.append(seatsBox);
  function renderSeats(seats) {
    ui.clear(seatsBox);
    seatsBox.hidden = !seats.length;
    if (!seats.length) return;
    const list = el('ul', { class: 'list backup-seat-list' });
    for (const s of seats) {
      const btn = el('button', {
        class: 'btn btn-sm',
        type: 'button',
        text: 'Copy seat link',
        disabled: s.claimed,
        onclick: () =>
          busy(btn, 'Copying…', async () => {
            const { link } = await socket.request('backup:seat:link', { playerId: s.id });
            const url = `${location.origin}${link}`;
            try {
              await navigator.clipboard.writeText(url);
              ui.toast(`Seat link for ${s.name} copied. It works once; send it only to them.`, { type: 'success', ms: 6000 });
            } catch {
              ui.toast(`Seat link for ${s.name}: ${url}`, { ms: 20000 });
            }
          }),
      });
      list.append(el('li', { class: 'row' }, el('span', { class: 'row-main', text: s.name }), s.claimed ? el('span', { class: 'muted', text: 'seated' }) : btn));
    }
    seatsBox.append(el('h4', { class: 'backup-sub', text: 'Restored players' }), el('p', { class: 'muted backup-hint', text: 'Each link signs that player back in as their restored character, with their sheets, tokens and notes.' }), list);
  }
  socket.on('backup:seats', ({ seats }) => renderSeats(seats ?? []));

  // ---------------------------------------------------------- snapshots
  const snapList = el('ul', { class: 'list backup-snaps' });
  const snapInfo = el('p', { class: 'muted backup-hint' });
  const snapBtn = el('button', {
    class: 'btn btn-sm',
    type: 'button',
    text: 'Save snapshot now',
    onclick: () =>
      busy(snapBtn, 'Saving…', async () => {
        await socket.request('backup:snapshot');
        ui.toast('Snapshot saved on the server', { type: 'success' });
        await refreshSnapshots();
      }),
  });
  body.append(el('h4', { class: 'backup-sub', text: 'Server snapshots' }), snapInfo, snapList, el('div', { class: 'backup-row' }, snapBtn));

  async function refreshSnapshots() {
    const { snapshots, auto } = await socket.request('backup:snapshots');
    snapInfo.textContent = auto
      ? `Saved automatically every ${auto.everyHours} h while the table is in use; the last ${auto.keep} are kept.`
      : 'Automatic snapshots are off on this server.';
    ui.clear(snapList);
    if (!snapshots.length) snapList.append(el('li', { class: 'muted', text: 'No snapshots yet.' }));
    for (const s of snapshots) {
      const btn = el('button', {
        class: 'btn btn-ghost btn-sm',
        type: 'button',
        text: 'Download',
        onclick: () => busy(btn, '…', () => download(`/api/rooms/${code()}/backup/snapshots/${encodeURIComponent(s.name)}`, s.name)),
      });
      snapList.append(el('li', { class: 'row' }, el('span', { class: 'row-main', text: fmtDate(s.createdAt) }), el('span', { class: 'muted', text: fmtBytes(s.bytes) }), btn));
    }
  }

  async function refresh() {
    try {
      renderSeats((await socket.request('backup:seats')).seats ?? []);
      await refreshSnapshots();
    } catch {
      /* offline: retried on the next join */
    }
  }
  bus.on('room:joined', refresh);
  refresh();
}
