// Discord webhooks (F-059), GM only: Players → Discord. Paste a webhook URL
// (the server keeps it encrypted and only ever shows a masked form), pick what
// gets posted, send a test, post a session recap.

const EVENTS = [
  ['schedule', 'Session announcements & reminders'],
  ['recap', 'Session recaps (when you click Post)'],
  ['combat', 'Combat summaries (what all players saw)'],
  ['handouts', 'Handouts shared with everyone (title only)'],
  ['calendar', 'In-world calendar: a post for each new in-game day (also tick it in Calendar settings)'],
  ['rolls', 'Public rolls (never GM, blind, self or whispered rolls)'],
];
const fmt = (t) => new Date(t).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export function init(ctx) {
  if (!ctx.isGM()) return;
  const { el, ui, socket } = ctx;
  ui.stylesheet('/css/modules/webhooks.css');
  const body = ui.section('players', { id: 'webhooks', order: 55, title: 'Discord' });
  body.classList.add('webhooks');
  let state = { configured: false, events: {}, enabled: false };

  async function call(event, data, button) {
    if (button) button.disabled = true;
    try {
      const res = await socket.request(event, data);
      if (res.webhook) render((state = res.webhook));
      return res;
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
      return null;
    } finally {
      if (button) button.disabled = false;
    }
  }

  socket.on('webhooks:state', (s) => render((state = s)));
  socket.on('webhooks:notice', ({ text, type }) => ui.toast(text, { type: type ?? 'info' }));

  function urlForm(replace) {
    const input = el('input', { type: 'url', class: 'input', placeholder: 'https://discord.com/api/webhooks/…', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Discord webhook URL' });
    const save = el('button', { class: 'btn btn-primary btn-sm', type: 'submit', text: replace ? 'Replace' : 'Connect' });
    const form = el('form', { class: 'webhooks-row' }, input, save);
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const res = await call('webhooks:set', { url: input.value }, save);
      input.value = ''; // never keep the secret in the page
      if (res) ui.toast('Discord connected. Send a test to check it.', { type: 'success' });
    });
    return form;
  }

  function render(s) {
    ui.clear(body);
    const parts = [];
    if (!s.configured) {
      parts.push(
        el('p', { class: 'muted webhooks-hint', text: 'Post reminders, recaps and highlights to a Discord channel. In Discord: Channel settings → Integrations → Webhooks → New Webhook → Copy Webhook URL.' }),
        urlForm(false)
      );
    } else {
      const status = s.enabled
        ? el('span', { class: 'tag tag-live', text: 'On' })
        : el('span', { class: 'tag webhooks-off', text: s.disabledReason ? 'Turned off' : 'Paused' });
      parts.push(
        el('div', { class: 'webhooks-row' }, el('code', { class: 'webhooks-mask', title: 'Saved encrypted on the server; the token is never shown again', text: s.masked }), status),
        s.disabledReason ? el('p', { class: 'webhooks-warn', text: `Stopped: ${s.disabledReason}.` }) : null,
        !s.readable ? el('p', { class: 'webhooks-warn', text: 'The saved URL cannot be read any more (server secret changed). Paste it again.' }) : null,
        el(
          'p',
          { class: 'muted webhooks-meta' },
          [s.lastOkAt ? `Last delivered ${fmt(s.lastOkAt)}` : 'Nothing delivered yet', s.lastError && !s.disabledReason ? `last problem: ${s.lastError}` : '', s.pending ? `${s.pending} waiting` : '']
            .filter(Boolean)
            .join(' · ')
        ),
        el(
          'div',
          { class: 'webhooks-row' },
          el('button', { class: 'btn btn-secondary btn-sm', type: 'button', text: s.enabled ? 'Pause' : 'Turn on', onclick: (ev) => call('webhooks:update', { enabled: !s.enabled }, ev.currentTarget) }),
          el('button', { class: 'btn btn-secondary btn-sm', type: 'button', text: 'Send test', onclick: (ev) => call('webhooks:test', {}, ev.currentTarget).then((r) => r && ui.toast('Test queued…')) }),
          el('button', {
            class: 'btn btn-ghost btn-sm',
            type: 'button',
            text: 'Remove',
            onclick: (ev) => confirm('Disconnect this Discord webhook? The URL is deleted from the server.') && call('webhooks:remove', {}, ev.currentTarget),
          })
        ),
        el('details', { class: 'webhooks-replace' }, el('summary', { text: 'Use a different webhook' }), urlForm(true))
      );
    }

    // What to post (may be chosen before a URL is saved).
    const list = el('fieldset', { class: 'webhooks-events' }, el('legend', { text: 'Post to Discord' }));
    for (const [k, label] of EVENTS) {
      const box = el('input', { type: 'checkbox', checked: !!s.events?.[k] });
      box.addEventListener('change', () => call('webhooks:update', { events: { [k]: box.checked } }, box));
      list.append(el('label', { class: 'webhooks-check' }, box, el('span', { text: label })));
    }
    parts.push(list);

    if (s.configured) parts.push(recapBox());
    body.append(...parts.filter(Boolean));
  }

  function recapBox() {
    const select = el('select', { class: 'input', 'aria-label': 'Recap to post' }, el('option', { value: '', text: 'Loading recaps…' }));
    const btn = el('button', { class: 'btn btn-secondary btn-sm', type: 'button', text: 'Post recap', disabled: true });
    btn.addEventListener('click', async () => {
      if (!select.value) return;
      const res = await call('webhooks:post', { kind: 'recap', entryId: select.value }, btn);
      if (res) ui.toast('Recap queued for Discord', { type: 'success' });
    });
    const box = el('div', { class: 'webhooks-recap' }, el('h4', { text: 'Session recap' }), el('div', { class: 'webhooks-row' }, select, btn));
    socket
      .request('webhooks:recaps', {})
      .then(({ recaps }) => {
        ui.clear(select);
        if (!recaps.length) select.append(el('option', { value: '', text: 'No recaps yet (Journal → New recap)' }));
        for (const r of recaps) select.append(el('option', { value: r.id, text: r.title }));
        btn.disabled = !recaps.length;
      })
      .catch(() => {});
    return box;
  }

  render(state);
  socket.request('webhooks:get', {}).then((r) => render((state = r.webhook))).catch(() => {});
}
