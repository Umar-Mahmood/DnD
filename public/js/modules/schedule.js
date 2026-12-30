// Session scheduling (F-047): "Next session" in the Players tab plus a
// countdown chip in the table header. The GM proposes dates (players vote
// yes / maybe / no) or sets one directly; everyone RSVPs and can add it to a
// calendar (.ics, Google, Outlook). All times show in this browser's zone.
import { VOTES, RECURS, countdown, tally, googleCalendarUrl, outlookCalendarUrl, LIMITS } from './schedule-logic.js';

const myTz = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const fmtWhen = (ms, tz) =>
  new Date(ms).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZoneName: 'short', ...(tz ? { timeZone: tz } : {}) });
const VOTE_LABEL = { yes: 'Yes', maybe: 'Maybe', no: 'No' };
const RECUR_LABEL = { none: 'Once', weekly: 'Weekly', fortnightly: 'Every 2 weeks' };
const pad = (n) => String(n).padStart(2, '0');
/** ms → value for <input type="datetime-local"> in this browser's zone. */
const toLocalInput = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

export function init(ctx) {
  const { el, ui, socket } = ctx;
  ui.stylesheet('/css/modules/schedule.css');
  const gm = ctx.isGM();
  const spectator = ctx.isSpectator?.() ?? false;
  let state = { session: null, poll: null };

  // ------------------------------------------------------------ header chip
  const chip = el('button', { class: 'sched-chip', type: 'button', hidden: true, onclick: () => {
    ui.activate('players');
    body.closest('.panel-section')?.scrollIntoView({ block: 'nearest' });
  } });
  const roleBadge = document.getElementById('role-badge');
  if (roleBadge) roleBadge.after(chip);
  else document.querySelector('.room-info')?.append(chip);

  function renderChip() {
    const s = state.session;
    const now = Date.now();
    if (!s || now >= s.end) {
      chip.hidden = true;
      return;
    }
    chip.hidden = false;
    const live = now >= s.start;
    chip.classList.toggle('live', live);
    chip.classList.toggle('soon', !live && s.start - now < 3600_000);
    chip.textContent = live ? 'Session in progress' : `Next session ${countdown(s.start, now)}`;
    chip.title = `${s.title}: ${fmtWhen(s.start)}`;
  }
  setInterval(() => {
    renderChip();
    for (const n of body.querySelectorAll('[data-countdown]')) n.textContent = countdown(Number(n.dataset.countdown), Date.now(), Number(n.dataset.end) || null);
  }, 30_000);

  // ------------------------------------------------------------ section
  const body = ui.section('players', { id: 'schedule', order: 11, title: 'Next session' });
  body.classList.add('schedule');

  async function call(event, data, button) {
    if (button) button.disabled = true;
    try {
      return await socket.request(event, data);
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
      return null;
    } finally {
      if (button) button.disabled = false;
    }
  }

  socket.on('schedule:state', (s) => {
    state = s;
    render();
  });

  function voteButtons(current, onVote) {
    return el(
      'div',
      { class: 'sched-votes', role: 'group', 'aria-label': 'Your answer' },
      VOTES.map((v) =>
        el('button', {
          type: 'button',
          class: `btn btn-sm sched-vote sched-${v}${current === v ? ' on' : ''}`,
          'aria-pressed': current === v ? 'true' : 'false',
          text: VOTE_LABEL[v],
          onclick: (ev) => onVote(current === v ? null : v, ev.currentTarget),
        })
      )
    );
  }

  function people(list) {
    if (!list?.length) return null;
    return el(
      'ul',
      { class: 'sched-people' },
      list.map((p) => el('li', { class: `sched-${p.vote}`, title: VOTE_LABEL[p.vote], text: p.name }))
    );
  }

  async function downloadIcs(button) {
    button.disabled = true;
    try {
      const res = await fetch(`/api/rooms/${ctx.room.code}/schedule.ics`, { headers: { 'X-Player-Key': ctx.store.getKey(ctx.room.code) ?? '' } });
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.error || `Download failed (${res.status})`);
      const blob = await res.blob();
      const href = URL.createObjectURL(blob);
      const a = el('a', { href, download: /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? 'session.ics', hidden: true });
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(href), 60_000);
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    } finally {
      button.disabled = false;
    }
  }

  function sessionCard(s) {
    const now = Date.now();
    const t = tally(Object.fromEntries((s.rsvp ?? []).map((p) => [p.id, p.vote])));
    const tableUrl = `${location.origin}/table.html?room=${encodeURIComponent(ctx.room.code)}`;
    const otherTz = s.tz && s.tz !== myTz() ? el('div', { class: 'muted sched-tz', text: `GM's time: ${fmtWhen(s.start, s.tz)} (${s.tz})` }) : null;
    return el(
      'div',
      { class: 'sched-card' },
      el('div', { class: 'sched-title', text: s.title }),
      el('div', { class: 'sched-when' }, el('strong', { text: fmtWhen(s.start) }), ' · ', el('span', { 'data-countdown': String(s.start), 'data-end': String(s.end), text: countdown(s.start, now, s.end) })),
      otherTz,
      el('div', { class: 'muted sched-meta', text: `${RECUR_LABEL[s.recur] ?? ''} · about ${Math.round(s.durationMin / 6) / 10} h${now >= s.start ? ' · in progress' : ''}` }),
      s.note ? el('p', { class: 'sched-note', text: s.note }) : null,
      spectator ? null : el('div', { class: 'sched-rsvp' }, el('span', { class: 'sched-label', text: 'Coming?' }), voteButtons(s.mine, (vote, b) => call('schedule:rsvp', { vote }, b))),
      spectator ? null : el('div', { class: 'muted sched-tally', text: `${t.yes} yes · ${t.maybe} maybe · ${t.no} no` }),
      spectator ? null : people(s.rsvp),
      el(
        'div',
        { class: 'sched-cal' },
        spectator ? null : el('button', { class: 'btn btn-secondary btn-sm', type: 'button', text: '.ics', title: 'Download a calendar file', onclick: (ev) => downloadIcs(ev.currentTarget) }),
        el('a', { class: 'btn btn-ghost btn-sm', href: googleCalendarUrl(s, { roomName: ctx.room.name, url: tableUrl }), target: '_blank', rel: 'noopener noreferrer', text: 'Google' }),
        el('a', { class: 'btn btn-ghost btn-sm', href: outlookCalendarUrl(s, { roomName: ctx.room.name, url: tableUrl }), target: '_blank', rel: 'noopener noreferrer', text: 'Outlook' })
      ),
      gm
        ? el(
            'div',
            { class: 'sched-gm' },
            el('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: 'Change', onclick: () => openForm(s) }),
            s.recur !== 'none'
              ? el('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: 'Skip this one', onclick: (ev) => confirm('Skip this session? The series continues next time.') && call('schedule:cancel', { skip: true }, ev.currentTarget) })
              : null,
            el('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: s.recur !== 'none' ? 'End series' : 'Cancel', onclick: (ev) => confirm('Cancel the next session?') && call('schedule:cancel', {}, ev.currentTarget) })
          )
        : null
    );
  }

  function pollCard(p) {
    return el(
      'div',
      { class: 'sched-card sched-poll' },
      el('div', { class: 'sched-title', text: `${p.title}: when can you play?` }),
      el('div', { class: 'muted sched-meta', text: `${RECUR_LABEL[p.recur] ?? ''} · about ${Math.round(p.durationMin / 6) / 10} h · times in ${myTz()}` }),
      p.note ? el('p', { class: 'sched-note', text: p.note }) : null,
      el(
        'ul',
        { class: 'sched-options' },
        p.options.map((o) => {
          const t = tally(Object.fromEntries(o.votes.map((v) => [v.id, v.vote])));
          return el(
            'li',
            { class: 'sched-option' },
            el('div', { class: 'sched-when' }, el('strong', { text: fmtWhen(o.start) }), el('span', { class: 'muted', text: ` ${t.yes}✓ ${t.maybe}? ${t.no}✗` })),
            voteButtons(p.mine?.[o.id] ?? null, (vote, b) => call('schedule:vote', { optionId: o.id, vote }, b)),
            people(o.votes),
            gm ? el('button', { class: 'btn btn-primary btn-sm', type: 'button', text: 'Lock this date', onclick: (ev) => call('schedule:lock', { optionId: o.id }, ev.currentTarget) }) : null
          );
        })
      ),
      gm ? el('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: 'Close poll', onclick: (ev) => confirm('Close the date poll?') && call('schedule:closePoll', {}, ev.currentTarget) }) : null
    );
  }

  // ------------------------------------------------------------ GM form
  const formBox = el('div', { class: 'sched-formbox' });
  function openForm(edit = null) {
    ui.clear(formBox);
    const defaultStart = () => {
      const d = new Date(Date.now() + 7 * 86400_000);
      d.setHours(19, 0, 0, 0);
      return d.getTime();
    };
    const title = el('input', { class: 'input', maxlength: String(LIMITS.title), value: edit?.title ?? state.session?.title ?? 'Next session', 'aria-label': 'Title' });
    const duration = el(
      'select',
      { class: 'input', 'aria-label': 'Length' },
      [1, 2, 3, 4, 5, 6, 8].map((h) => el('option', { value: String(h * 60), text: `${h} h`, selected: (edit?.durationMin ?? 180) === h * 60 }))
    );
    const recur = el('select', { class: 'input', 'aria-label': 'Repeats' }, RECURS.map((r) => el('option', { value: r, text: RECUR_LABEL[r], selected: (edit?.recur ?? 'none') === r })));
    const note = el('textarea', { class: 'input', rows: '2', maxlength: String(LIMITS.note), placeholder: 'Note (optional)', 'aria-label': 'Note' });
    note.value = edit?.note ?? '';
    const d1 = el('input', { type: 'checkbox', checked: edit?.remind ? !!edit.remind.d1 : true });
    const h1 = el('input', { type: 'checkbox', checked: edit?.remind ? !!edit.remind.h1 : true });
    const ann = el('input', { type: 'checkbox', checked: edit ? edit.announce !== false : true });
    const options = el('div', { class: 'sched-dates' });
    const addDate = (ms) => {
      if (options.children.length >= LIMITS.options) return;
      const input = el('input', { type: 'datetime-local', class: 'input', value: toLocalInput(ms), 'aria-label': 'Date and time' });
      const row = el('div', { class: 'sched-date' }, input, edit ? null : el('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: '✕', 'aria-label': 'Remove date', onclick: () => options.children.length > 1 && row.remove() }));
      options.append(row);
    };
    addDate(edit?.start ?? defaultStart());
    const starts = () => [...options.querySelectorAll('input')].map((i) => new Date(i.value).getTime()).filter(Number.isFinite);
    const common = () => ({
      title: title.value,
      durationMin: Number(duration.value),
      recur: recur.value,
      note: note.value,
      tz: myTz(),
      remind: { d1: d1.checked, h1: h1.checked },
      announce: ann.checked,
    });
    const done = (res) => {
      if (!res) return;
      ui.clear(formBox);
      ui.toast('Saved', { type: 'success' });
      render();
    };
    formBox.append(
      el(
        'div',
        { class: 'sched-form', 'data-no-board-keys': '' },
        el('label', { class: 'sched-field' }, el('span', { text: 'Title' }), title),
        el('div', { class: 'sched-field' }, el('span', { text: edit ? 'When' : 'Date(s)' }), options),
        edit ? null : el('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: '+ another date', onclick: () => addDate(starts().at(-1) + 86400_000 || defaultStart()) }),
        el('div', { class: 'sched-row' }, el('label', { class: 'sched-field' }, el('span', { text: 'Length' }), duration), el('label', { class: 'sched-field' }, el('span', { text: 'Repeats' }), recur)),
        note,
        el('label', { class: 'sched-check' }, d1, el('span', { text: 'Remind 24 h before' })),
        el('label', { class: 'sched-check' }, h1, el('span', { text: 'Remind 1 h before' })),
        el('label', { class: 'sched-check' }, ann, el('span', { text: 'Announce on Discord (if connected)' })),
        el('p', { class: 'muted sched-tz', text: `Times are in your zone (${myTz()}); players see their own.` }),
        el(
          'div',
          { class: 'sched-row' },
          el('button', {
            class: 'btn btn-primary btn-sm',
            type: 'button',
            text: edit ? 'Save' : 'Schedule first date',
            onclick: (ev) => {
              const [start] = starts();
              if (!start) return ui.toast('Pick a date and time', { type: 'error' });
              call('schedule:set', { ...common(), start }, ev.currentTarget).then(done);
            },
          }),
          edit
            ? null
            : el('button', {
                class: 'btn btn-secondary btn-sm',
                type: 'button',
                text: 'Ask players to vote',
                onclick: (ev) => {
                  const list = starts();
                  if (!list.length) return ui.toast('Pick at least one date', { type: 'error' });
                  call('schedule:propose', { ...common(), options: list }, ev.currentTarget).then(done);
                },
              }),
          el('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: 'Close', onclick: () => {
            ui.clear(formBox);
            render();
          } })
        )
      )
    );
  }

  function render() {
    renderChip();
    ui.clear(body);
    const parts = [];
    if (state.session) parts.push(sessionCard(state.session));
    if (state.poll) parts.push(pollCard(state.poll));
    if (!state.session && !state.poll) parts.push(el('p', { class: 'muted sched-empty', text: gm ? 'No session planned yet.' : 'The GM has not planned the next session yet.' }));
    if (gm) {
      if (!formBox.firstChild) parts.push(el('button', { class: 'btn btn-secondary btn-sm', type: 'button', text: state.session || state.poll ? 'Plan another date' : 'Plan a session', onclick: () => {
        openForm();
        render();
      } }));
      parts.push(formBox);
    }
    body.append(...parts.filter(Boolean));
  }
  render();
}
