// In-world calendar, time & moons (F-072), World → Calendar. Everyone sees the
// date chip in the header, today's date, moons and season, a month grid, the
// public events and the campaign timeline; the GM also advances time, edits
// the calendar, manages events (GM-only or shared) and logs sessions.
// (Real-world session planning is the separate `schedule` module.)
//
// Board: layer `calendar-sky` (z 69, uncached, screen space) draws the optional
// daylight tint: night / dawn / dusk grades from sunrise and sunset. It stands
// down when the scene's weather already has a colour grade, on scenes the GM
// marked as indoors, and when the calendar is off.
//
// Shared hook: ctx.state.calendar = { view, now(), date(), format(t, opts), advance(by | minutes) (GM) }.
// Bus out: calendar:changed { view }.
import {
  ADVANCES, DAYLIGHT, DAYLIGHT_LABELS, LIMITS, PRESETS, RECURS, RECUR_LABELS, SKY_STYLES,
  dateOf, dayIndex, dayMinutes, eventsOn, formatDate, formatDuration, formatTime, formatYear, eraOf,
  moonDays, moonPhases, monthLength, skyAt, sunAt, timeline, upcoming, yearName,
} from './calendar-logic.js';

const SVG = 'http://www.w3.org/2000/svg';
const LAYER_Z = 69; // just under weather (70)

/** Small SVG moon: dark disc with the lit part (fraction 0 new, 0.5 full). */
export function moonIcon(fraction, color = '#e8e4d8', size = 16) {
  const r = 7;
  const c = 8;
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('cal-moon-icon');
  const disc = document.createElementNS(SVG, 'circle');
  disc.setAttribute('cx', String(c));
  disc.setAttribute('cy', String(c));
  disc.setAttribute('r', String(r));
  disc.setAttribute('class', 'cal-moon-dark');
  svg.append(disc);
  const f = ((fraction % 1) + 1) % 1;
  if (Math.abs(f - 0.5) < 0.02) disc.setAttribute('fill', color); // full
  else if (f > 0.02 && f < 0.98) {
    const rx = Math.abs(Math.cos(2 * Math.PI * f)) * r;
    const waxing = f < 0.5;
    const crescent = f < 0.25 || f > 0.75;
    const outer = waxing ? 1 : 0;
    const term = waxing ? (crescent ? 0 : 1) : crescent ? 1 : 0;
    const path = document.createElementNS(SVG, 'path');
    path.setAttribute('d', `M${c},${c - r} A${r},${r} 0 0 ${outer} ${c},${c + r} A${rx.toFixed(2)},${r} 0 0 ${term} ${c},${c - r} Z`);
    path.setAttribute('fill', color);
    svg.append(path);
  }
  return svg;
}

const pad2 = (n) => String(n).padStart(2, '0');
const hm = (hours) => `${pad2(Math.floor(hours))}:${pad2(Math.round((hours % 1) * 60) % 60)}`;
const realDate = (ms) => new Date(ms).toLocaleDateString(undefined, { dateStyle: 'medium' });

export function init(ctx) {
  const { el, ui, socket, bus, board } = ctx;
  ui.stylesheet('/css/modules/calendar.css');
  const gm = ctx.isGM();
  let view = { enabled: false, gm };
  let shownMonth = null; // { year, month } of the month grid
  let selectedDay = null;
  let editing = null; // event being edited (object) or 'new'
  let applyRest = true;

  const call = async (event, data, button) => {
    if (button) button.disabled = true;
    try {
      return await socket.request(event, data);
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
      return null;
    } finally {
      if (button) button.disabled = false;
    }
  };
  const on = () => !!(view.enabled && view.cal);
  const cal = () => view.cal;

  // ------------------------------------------------------------ header chip
  const chip = el('button', { class: 'cal-chip', type: 'button', hidden: true, onclick: () => ui.activate('calendar') });
  const anchor = document.querySelector('.sched-chip') ?? document.getElementById('role-badge');
  if (anchor) anchor.after(chip);
  else document.querySelector('.room-info')?.append(chip);

  function renderChip() {
    if (!on()) {
      chip.hidden = true;
      return;
    }
    chip.hidden = false;
    const c = cal();
    const d = dateOf(c, view.now);
    const sky = skyAt(c, view.now);
    ui.clear(chip);
    chip.append(
      el('span', { class: `cal-chip-sky cal-${sky.phase}`, 'aria-hidden': 'true', text: sky.phase === 'day' ? '☀' : sky.phase === 'night' ? '☾' : '◐' }),
      el('span', { text: `${d.date} ${c.months[d.month].name} ${formatYear(c, d.year)} · ${formatTime(d)}` }),
      ...moonPhases(c, view.now).map((m) => moonIcon(m.fraction, m.color, 12)),
    );
    chip.title = `${formatDate(c, view.now, { time: true })}. ${moonPhases(c, view.now).map((m) => `${m.moon}: ${m.name}`).join(', ')}. Open the calendar.`;
    chip.setAttribute('aria-label', `In-world date: ${formatDate(c, view.now, { time: true })}. Open the calendar.`);
  }

  // ------------------------------------------------------------ tab & sections
  ui.tab('calendar', { label: 'Calendar', order: 15, group: 'world', keywords: 'calendar date time day night moon phase season festival event timeline history rest travel advance' });
  const todayBox = ui.section('calendar', { id: 'today', order: 10, title: 'Today in the world' });
  const monthBox = ui.section('calendar', { id: 'month', order: 20, title: 'Month view' });
  const eventsBox = ui.section('calendar', { id: 'events', order: 30, title: 'Events & festivals' });
  const timelineBox = ui.section('calendar', { id: 'timeline', order: 40, title: 'Campaign timeline' });
  const setupBox = gm ? ui.section('calendar', { id: 'setup', order: 50, title: 'Calendar setup' }) : null;
  for (const b of [todayBox, monthBox, eventsBox, timelineBox, setupBox]) b?.classList.add('calendar');

  // ------------------------------------------------------------ today
  function renderToday() {
    ui.clear(todayBox);
    if (!on()) {
      todayBox.append(el('p', { class: 'cal-empty muted', text: gm ? 'No in-world calendar yet. Pick one under Calendar setup below.' : 'The GM has not set up an in-world calendar.' }));
      return;
    }
    const c = cal();
    const d = dateOf(c, view.now);
    const sun = sunAt(c, view.now);
    const sky = skyAt(c, view.now);
    const era = eraOf(c, d.year);
    const yn = yearName(c, d.year);
    todayBox.append(
      el('div', { class: 'cal-today' },
        el('div', { class: 'cal-date', text: formatDate(c, view.now) }),
        el('div', { class: 'cal-time' }, el('span', { class: 'cal-clock', text: formatTime(d) }), ' ', el('span', { class: `cal-phase cal-${sky.phase}`, text: sky.phase })),
        el('div', { class: 'cal-meta muted', text: [era.name, yn, sun.season && `${sun.season}`, `sunrise ${hm(sun.sunrise)} · sunset ${hm(sun.sunset)}`].filter(Boolean).join(' · ') }),
        el('ul', { class: 'cal-moons', 'aria-label': 'Moons' },
          moonPhases(c, view.now).map((m) => el('li', {}, moonIcon(m.fraction, m.color, 18), el('span', { text: `${m.moon}: ${m.name}` })))),
      ),
    );
    if (!gm) return;
    const quick = el('div', { class: 'cal-quick', role: 'group', 'aria-label': 'Advance time' },
      Object.entries(ADVANCES).map(([id, a]) =>
        el('button', { class: 'btn btn-sm', type: 'button', title: a.title ?? a.label, text: a.label, onclick: (ev) => advance(id, ev.currentTarget) })));
    const rest = el('label', { class: 'cal-check' },
      el('input', { type: 'checkbox', checked: applyRest, onchange: (ev) => { applyRest = ev.target.checked; } }),
      'Rests also rest the party\'s character sheets');
    const amount = el('input', { class: 'input cal-num', type: 'number', min: '1', max: '9999', value: '1', 'aria-label': 'Amount' });
    const unit = el('select', { class: 'input', 'aria-label': 'Unit' }, ['minutes', 'hours', 'days'].map((u) => el('option', { value: u, text: u, selected: u === 'hours' })));
    const custom = el('form', { class: 'cal-row', onsubmit: async (ev) => {
      ev.preventDefault();
      const n = Math.trunc(Number(amount.value));
      if (!n) return;
      const mult = unit.value === 'days' ? dayMinutes(c) : unit.value === 'hours' ? 60 : 1;
      await call('calendar:advance', { minutes: n * mult }, ev.submitter);
    } }, amount, unit, el('button', { class: 'btn btn-sm', type: 'submit', text: 'Advance' }),
    el('button', { class: 'btn btn-sm btn-ghost', type: 'button', text: 'Rewind', onclick: (ev) => {
      const n = Math.trunc(Number(amount.value));
      const mult = unit.value === 'days' ? dayMinutes(c) : unit.value === 'hours' ? 60 : 1;
      if (n) call('calendar:advance', { minutes: -n * mult }, ev.currentTarget);
    } }));
    todayBox.append(quick, rest, custom, dateForm(c, d));
  }

  function dateForm(c, d) {
    const year = el('input', { class: 'input cal-num', type: 'number', value: String(d.year), 'aria-label': 'Year (absolute)' });
    const month = el('select', { class: 'input', 'aria-label': 'Month' }, c.months.map((m, i) => el('option', { value: String(i), text: m.name, selected: i === d.month })));
    const day = el('input', { class: 'input cal-num', type: 'number', min: '1', max: String(LIMITS.monthDays), value: String(d.date), 'aria-label': 'Day' });
    const time = el('input', { class: 'input', type: 'time', value: formatTime(d), 'aria-label': 'Time' });
    const preview = el('span', { class: 'muted cal-small' });
    const upd = () => { preview.textContent = formatYear(c, Number(year.value) || 0); };
    year.addEventListener('input', upd);
    upd();
    return el('details', { class: 'cal-details' },
      el('summary', { text: 'Set date & time' }),
      el('form', { class: 'cal-row', onsubmit: (ev) => {
        ev.preventDefault();
        const [h, m] = (time.value || '0:0').split(':').map(Number);
        call('calendar:set', { year: Number(year.value), month: Number(month.value), day: Number(day.value), hour: h || 0, minute: m || 0 }, ev.submitter);
      } }, year, preview, month, day, time, el('button', { class: 'btn btn-sm', type: 'submit', text: 'Set' })));
  }

  async function advance(by, button) {
    if (!gm || !on()) return;
    const a = ADVANCES[by];
    const res = await call('calendar:advance', { by, applyRest: !!a.rest && applyRest }, button);
    if (res && a.rest && applyRest && res.rested === null) ui.toast('Time advanced. (Character sheets were not rested: party rests are not available or are turned off.)');
    else if (res && res.rested !== null && res.rested !== undefined) ui.toast(`${a.label}: ${res.rested} character sheet${res.rested === 1 ? '' : 's'} rested`);
  }

  // ------------------------------------------------------------ month grid
  function renderMonth() {
    ui.clear(monthBox);
    if (!on()) {
      monthBox.closest('.panel-section')?.classList.add('cal-hidden');
      return;
    }
    monthBox.closest('.panel-section')?.classList.remove('cal-hidden');
    const c = cal();
    const today = dateOf(c, view.now);
    shownMonth ??= { year: today.year, month: today.month };
    const { year, month } = shownMonth;
    const step = (dir) => {
      let m = shownMonth.month + dir;
      let y = shownMonth.year;
      if (m < 0) { m = c.months.length - 1; y--; }
      if (m >= c.months.length) { m = 0; y++; }
      shownMonth = { year: y, month: m };
      renderMonth();
    };
    const first = dayIndex(c, year, month, 1);
    const n = monthLength(c, year, month);
    const wl = c.weekdays.length;
    const lead = ((first + (c.weekdayOffset || 0)) % wl + wl) % wl;
    const moons = moonDays(c, year, month);
    const grid = el('div', { class: 'cal-grid', role: 'grid', 'aria-label': `${c.months[month].name} ${formatYear(c, year)}`, style: { gridTemplateColumns: `repeat(${wl}, 1fr)` } });
    for (const w of c.weekdays) grid.append(el('div', { class: 'cal-wd', role: 'columnheader', title: w, text: w.slice(0, 2) }));
    for (let i = 0; i < lead; i++) grid.append(el('div', { class: 'cal-pad', 'aria-hidden': 'true' }));
    const todayDay = Math.floor(view.now / dayMinutes(c));
    for (let i = 0; i < n; i++) {
      const dayN = first + i;
      const evs = eventsOn(c, view.events, dayN);
      const marks = moons[i].map((idx, k) => (idx === 0 || idx === 4 ? { k, idx } : null)).filter(Boolean);
      const label = `${i + 1} ${c.months[month].name}${evs.length ? `: ${evs.map((e) => e.ev.title).join(', ')}` : ''}${marks.map((m) => `, ${c.moons[m.k].name} ${m.idx === 4 ? 'full' : 'new'}`).join('')}`;
      grid.append(el('button', {
        type: 'button',
        class: `cal-cell${dayN === todayDay ? ' today' : ''}${dayN === selectedDay ? ' sel' : ''}${evs.length ? ' has-ev' : ''}`,
        'aria-label': label,
        title: label,
        onclick: () => { selectedDay = dayN; renderMonth(); },
      },
      el('span', { class: 'cal-n', text: String(i + 1) }),
      el('span', { class: 'cal-dots' },
        evs.slice(0, 3).map((e) => el('span', { class: 'cal-dot', style: { background: e.ev.color } })),
        marks.map((m) => moonIcon(m.idx === 4 ? 0.5 : 0.001, c.moons[m.k].color, 9)))));
    }
    monthBox.append(
      el('div', { class: 'cal-nav' },
        el('button', { class: 'btn btn-sm btn-ghost', type: 'button', 'aria-label': 'Previous month', text: '‹', onclick: () => step(-1) }),
        el('strong', { text: `${c.months[month].name} ${formatYear(c, year)}` }),
        el('button', { class: 'btn btn-sm btn-ghost', type: 'button', 'aria-label': 'Next month', text: '›', onclick: () => step(1) }),
        el('button', { class: 'btn btn-sm btn-ghost', type: 'button', text: 'Today', onclick: () => { shownMonth = { year: today.year, month: today.month }; selectedDay = null; renderMonth(); } })),
      grid,
    );
    if (selectedDay !== null && selectedDay >= first && selectedDay < first + n) {
      const evs = eventsOn(c, view.events, selectedDay);
      const box = el('div', { class: 'cal-daybox' }, el('strong', { text: formatDate(c, selectedDay * dayMinutes(c)) }));
      if (!evs.length) box.append(el('p', { class: 'muted cal-small', text: 'Nothing planned.' }));
      for (const e of evs) box.append(eventRow(e.ev, e.start));
      if (gm) {
        const sd = dateOf(c, selectedDay * dayMinutes(c));
        box.append(el('button', { class: 'btn btn-sm', type: 'button', text: 'Add event on this day', onclick: () => { editing = { year: sd.year, month: sd.month, day: sd.date, recur: 'none', vis: 'gm' }; renderEvents(); eventsBox.scrollIntoView({ block: 'nearest' }); } }));
      }
      monthBox.append(box);
    }
  }

  // ------------------------------------------------------------ events
  function entryLink(entryId) {
    if (!entryId) return null;
    const title = ctx.state.journal?.get?.(entryId)?.title ?? 'Journal entry';
    return el('button', { class: 'btn-link cal-entry', type: 'button', text: title, title: 'Open the journal entry', onclick: () => ctx.state.journal?.open?.(entryId) });
  }

  function eventRow(ev, start) {
    const c = cal();
    const when = start !== undefined ? formatDate(c, start * dayMinutes(c)) : '';
    return el('li', { class: 'cal-ev' },
      el('span', { class: 'cal-dot', style: { background: ev.color } }),
      el('div', { class: 'cal-ev-body' },
        el('div', {}, el('strong', { text: ev.title }), ev.vis === 'gm' ? el('span', { class: 'cal-tag', text: 'GM only' }) : null, ev.recur !== 'none' ? el('span', { class: 'cal-tag', text: ev.recur === 'interval' ? `every ${ev.every} days` : RECUR_LABELS[ev.recur].toLowerCase() }) : null),
        el('div', { class: 'muted cal-small', text: [when, ev.time !== null && ev.time !== undefined ? `${pad2(Math.floor(ev.time / 60))}:${pad2(ev.time % 60)}` : '', ev.duration > 1 ? `${ev.duration} days` : ''].filter(Boolean).join(' · ') }),
        ev.notes ? el('div', { class: 'cal-notes', text: ev.notes }) : null,
        entryLink(ev.entryId)),
      gm ? el('div', { class: 'cal-ev-actions' },
        el('button', { class: 'btn btn-sm btn-ghost', type: 'button', text: 'Edit', 'aria-label': `Edit ${ev.title}`, onclick: () => { editing = structuredClone(ev); renderEvents(); } }),
        el('button', { class: 'btn btn-sm btn-ghost', type: 'button', text: 'Delete', 'aria-label': `Delete ${ev.title}`, onclick: (e) => { if (confirm(`Delete "${ev.title}"?`)) call('calendar:event:remove', { id: ev.id }, e.currentTarget); } })) : null);
  }

  function renderEvents() {
    ui.clear(eventsBox);
    if (!on()) {
      eventsBox.closest('.panel-section')?.classList.add('cal-hidden');
      return;
    }
    eventsBox.closest('.panel-section')?.classList.remove('cal-hidden');
    const c = cal();
    const day = Math.floor(view.now / dayMinutes(c));
    const today = eventsOn(c, view.events, day);
    const next = upcoming(c, view.events, day, { horizon: 2000, limit: 8 });
    if (today.length) eventsBox.append(el('h4', { class: 'cal-sub', text: 'Today' }), el('ul', { class: 'cal-list' }, today.map((e) => eventRow(e.ev, e.start))));
    eventsBox.append(el('h4', { class: 'cal-sub', text: 'Coming up' }));
    eventsBox.append(next.length ? el('ul', { class: 'cal-list' }, next.map((e) => eventRow(e.ev, e.start))) : el('p', { class: 'muted cal-small', text: 'No upcoming events.' }));
    if (!gm) return;
    if (editing) eventsBox.append(eventForm(c, editing));
    else {
      const d = dateOf(c, view.now);
      eventsBox.append(el('button', { class: 'btn btn-sm', type: 'button', text: 'New event', onclick: () => { editing = { year: d.year, month: d.month, day: d.date, recur: 'none', vis: 'gm' }; renderEvents(); } }));
      if (view.events.length) {
        eventsBox.append(el('details', { class: 'cal-details' }, el('summary', { text: `All events (${view.events.length})` }),
          el('ul', { class: 'cal-list' }, [...view.events].sort((a, b) => a.year - b.year || a.month - b.month || a.day - b.day).map((ev) => eventRow(ev, dayIndex(c, ev.year, ev.month, ev.day))))));
      }
    }
  }

  function eventForm(c, ev) {
    const f = (label, control) => el('label', { class: 'cal-field' }, label, control);
    const title = el('input', { class: 'input', maxlength: String(LIMITS.title), value: ev.title ?? '', required: true });
    const year = el('input', { class: 'input cal-num', type: 'number', value: String(ev.year) });
    const month = el('select', { class: 'input' }, c.months.map((m, i) => el('option', { value: String(i), text: m.name, selected: i === ev.month })));
    const day = el('input', { class: 'input cal-num', type: 'number', min: '1', value: String(ev.day) });
    const time = el('input', { class: 'input', type: 'time', value: ev.time !== null && ev.time !== undefined ? `${pad2(Math.floor(ev.time / 60))}:${pad2(ev.time % 60)}` : '' });
    const duration = el('input', { class: 'input cal-num', type: 'number', min: '1', max: String(LIMITS.eventSpan), value: String(ev.duration ?? 1) });
    const recur = el('select', { class: 'input' }, RECURS.map((r) => el('option', { value: r, text: RECUR_LABELS[r], selected: r === (ev.recur ?? 'none') })));
    const every = el('input', { class: 'input cal-num', type: 'number', min: '1', max: String(LIMITS.every), value: String(ev.every ?? 1), title: 'Every N (years / months / weeks / days)' });
    const vis = el('select', { class: 'input' }, el('option', { value: 'gm', text: 'GM only (secret)', selected: ev.vis !== 'all' }), el('option', { value: 'all', text: 'Shared with players', selected: ev.vis === 'all' }));
    const color = el('input', { class: 'input cal-color', type: 'color', value: ev.color ?? '#c9a227' });
    const entries = ctx.state.journal?.list?.() ?? [];
    const entry = el('select', { class: 'input' }, el('option', { value: '', text: 'No journal link' }), entries.map((e) => el('option', { value: e.id, text: e.title, selected: e.id === ev.entryId })));
    const notes = el('textarea', { class: 'input', rows: '2', maxlength: String(LIMITS.notes) });
    notes.value = ev.notes ?? '';
    return el('form', { class: 'cal-form', 'aria-label': ev.id ? 'Edit event' : 'New event', onsubmit: async (e) => {
      e.preventDefault();
      const [h, m] = time.value ? time.value.split(':').map(Number) : [null, null];
      const res = await call('calendar:event:save', {
        ...(ev.id ? { id: ev.id } : {}),
        title: title.value, year: Number(year.value), month: Number(month.value), day: Number(day.value),
        time: h === null ? null : h * 60 + m, duration: Number(duration.value), recur: recur.value, every: Number(every.value),
        vis: vis.value, color: color.value, entryId: entry.value || null, notes: notes.value,
      }, e.submitter);
      if (res) { editing = null; renderEvents(); }
    } },
    f('Title', title),
    el('div', { class: 'cal-row' }, f('Year', year), f('Month', month), f('Day', day), f('Time (optional)', time)),
    el('div', { class: 'cal-row' }, f('Repeats', recur), f('Every', every), f('Days long', duration)),
    el('div', { class: 'cal-row' }, f('Who sees it', vis), f('Colour', color)),
    f('Journal entry', entry),
    f('Notes', notes),
    el('div', { class: 'cal-row' }, el('button', { class: 'btn btn-sm btn-primary', type: 'submit', text: 'Save event' }), el('button', { class: 'btn btn-sm btn-ghost', type: 'button', text: 'Cancel', onclick: () => { editing = null; renderEvents(); } })));
  }

  // ------------------------------------------------------------ timeline
  function renderTimeline() {
    ui.clear(timelineBox);
    if (!on()) {
      timelineBox.closest('.panel-section')?.classList.add('cal-hidden');
      return;
    }
    timelineBox.closest('.panel-section')?.classList.remove('cal-hidden');
    const c = cal();
    if (gm) {
      const title = el('input', { class: 'input', maxlength: String(LIMITS.title), placeholder: 'Session title (optional)', 'aria-label': 'Timeline entry title' });
      const recap = el('input', { type: 'checkbox', checked: true });
      timelineBox.append(el('form', { class: 'cal-form', onsubmit: (e) => { e.preventDefault(); call('calendar:log:add', { kind: 'session', title: title.value, recap: recap.checked }, e.submitter); title.value = ''; } },
        title,
        el('label', { class: 'cal-check' }, recap, 'Also start a recap entry in the journal'),
        el('div', { class: 'cal-row' },
          el('button', { class: 'btn btn-sm', type: 'submit', text: 'Log this session' }),
          el('button', { class: 'btn btn-sm btn-ghost', type: 'button', text: 'Add a note', onclick: (e) => { if (title.value.trim()) { call('calendar:log:add', { kind: 'note', title: title.value }, e.currentTarget); title.value = ''; } else title.focus(); } }))));
    }
    const items = timeline(c, view, view.now);
    if (!items.length) {
      timelineBox.append(el('p', { class: 'muted cal-small', text: gm ? 'Log each session here to pair real play dates with in-world dates.' : 'Nothing on the timeline yet.' }));
      return;
    }
    timelineBox.append(el('ol', { class: 'cal-timeline' }, items.slice(0, 200).map((it) => el('li', { class: `cal-tl cal-tl-${it.kind}` },
      el('div', { class: 'cal-tl-when' }, el('strong', { text: formatDate(c, it.at, { weekday: false }) }), it.real ? el('span', { class: 'muted cal-small', text: ` · played ${realDate(it.real)}` }) : null),
      el('div', {}, el('span', { text: it.title }), it.vis === 'gm' ? el('span', { class: 'cal-tag', text: 'GM only' }) : null, it.kind === 'event' ? el('span', { class: 'cal-tag', text: 'event' }) : null),
      entryLink(it.entryId),
      gm && it.kind !== 'event' ? el('div', { class: 'cal-ev-actions' },
        linkPicker(it),
        el('button', { class: 'btn btn-sm btn-ghost', type: 'button', text: it.vis === 'gm' ? 'Share' : 'Hide', onclick: (e) => call('calendar:log:update', { id: it.id, vis: it.vis === 'gm' ? 'all' : 'gm' }, e.currentTarget) }),
        el('button', { class: 'btn btn-sm btn-ghost', type: 'button', text: 'Remove', 'aria-label': `Remove ${it.title}`, onclick: (e) => call('calendar:log:remove', { id: it.id }, e.currentTarget) })) : null))));
  }

  function linkPicker(it) {
    const entries = ctx.state.journal?.list?.() ?? [];
    const sel = el('select', { class: 'input cal-link', 'aria-label': `Journal link for ${it.title}` },
      el('option', { value: '', text: 'No journal link' }), entries.map((e) => el('option', { value: e.id, text: e.title, selected: e.id === it.entryId })));
    sel.addEventListener('change', () => call('calendar:log:update', { id: it.id, entryId: sel.value || null }));
    return sel;
  }

  // ------------------------------------------------------------ setup (GM)
  function renderSetup() {
    if (!setupBox) return;
    ui.clear(setupBox);
    const preset = el('select', { class: 'input', 'aria-label': 'Calendar preset' }, Object.entries(PRESETS).map(([id, p]) => el('option', { value: id, text: p.label })));
    const year = el('input', { class: 'input cal-num', type: 'number', placeholder: 'year', 'aria-label': 'Starting year (absolute)' });
    const startForm = el('form', { class: 'cal-row', onsubmit: (e) => {
      e.preventDefault();
      if (on() && !confirm('Replace the current calendar with this preset? Events are kept where they still fit.')) return;
      call('calendar:setup', { preset: preset.value, year: year.value === '' ? null : Number(year.value) }, e.submitter);
    } }, preset, year, el('button', { class: 'btn btn-sm btn-primary', type: 'submit', text: on() ? 'Use preset' : 'Start calendar' }));
    if (!view.cal) {
      setupBox.append(el('p', { class: 'cal-small muted', text: 'Pick a calendar to start. You can rename months, add moons and change everything afterwards.' }), startForm);
      return;
    }
    const s = view.settings ?? {};
    const mapId = ctx.state.map?.active?.id ?? null;
    const check = (key, label) => el('label', { class: 'cal-check' }, el('input', { type: 'checkbox', checked: !!s[key], onchange: (e) => call('calendar:settings', { [key]: e.target.checked }) }), label);
    const daylight = el('select', { class: 'input', 'aria-label': 'Daylight' }, DAYLIGHT.map((d) => el('option', { value: d, text: DAYLIGHT_LABELS[d], selected: d === s.daylight })));
    daylight.addEventListener('change', () => call('calendar:settings', { daylight: daylight.value }));
    setupBox.append(
      el('label', { class: 'cal-check' }, el('input', { type: 'checkbox', checked: !!view.enabled, onchange: (e) => call('calendar:settings', { enabled: e.target.checked }) }), 'Calendar on (players see the date chip)'),
      el('label', { class: 'cal-field' }, 'Day & night on the map', daylight),
      mapId ? el('label', { class: 'cal-check' }, el('input', { type: 'checkbox', checked: (s.indoor ?? []).includes(mapId), onchange: (e) => call('calendar:settings', { indoor: { mapId, on: e.target.checked } }) }), 'This scene is indoors (no daylight)') : null,
      check('announce', 'Announce time changes in chat'),
      check('restSheets', 'Rests may rest the party\'s character sheets'),
      check('newDayWebhook', 'Post each new in-game day to Discord (needs the Calendar event in Settings → Discord)'),
      el('h4', { class: 'cal-sub', text: 'Presets' }), startForm,
      editor(view.cal),
    );
  }

  /** Line-based calendar editor: one item per line, fields separated by commas. */
  function editor(c) {
    const ta = (value, rows, label) => {
      const t = el('textarea', { class: 'input cal-ta', rows: String(rows), 'aria-label': label, spellcheck: 'false' });
      t.value = value;
      return t;
    };
    const name = el('input', { class: 'input', value: c.name, maxlength: String(LIMITS.name), 'aria-label': 'Calendar name' });
    const hours = el('input', { class: 'input cal-num', type: 'number', min: '4', max: '48', value: String(c.hoursPerDay), 'aria-label': 'Hours per day' });
    const months = ta(c.months.map((m) => `${m.name}, ${m.days}`).join('\n'), 6, 'Months');
    const weekdays = ta(c.weekdays.join('\n'), 3, 'Weekdays');
    const wdOff = el('input', { class: 'input cal-num', type: 'number', min: '0', value: String(c.weekdayOffset), 'aria-label': 'Weekday of day 1 of year 1 (0 = first weekday)' });
    const L = c.leap ?? {};
    const leap = ['every', 'except', 'unless', 'offset', 'month', 'days'].map((k) => el('input', { class: 'input cal-num', type: 'number', value: c.leap ? String(k === 'month' ? L.month + 1 : L[k]) : k === 'days' ? '0' : k === 'every' ? '4' : k === 'month' ? '1' : '0', 'aria-label': `Leap ${k}`, title: k, dataset: { k } }));
    const eras = ta(c.eras.map((e) => `${e.name}, ${e.abbr}, ${e.start}`).join('\n'), 2, 'Eras');
    const preEra = el('input', { class: 'input', value: c.preEra, maxlength: '12', 'aria-label': 'Before the first era' });
    const yearCycle = ta((c.yearCycle?.names ?? []).join('\n'), 2, 'Year name cycle');
    const cycStart = el('input', { class: 'input cal-num', type: 'number', value: String(c.yearCycle?.start ?? 1), 'aria-label': 'Year of the first cycle name' });
    const yearNames = ta(c.yearNames.map((y) => `${y.year}, ${y.name}`).join('\n'), 2, 'Named years');
    const seasons = ta(c.seasons.map((s) => `${s.name}, ${s.month + 1}, ${s.day}, ${hm(s.sunrise)}, ${hm(s.sunset)}`).join('\n'), 4, 'Seasons');
    const moons = ta(c.moons.map((m) => `${m.name}, ${m.cycle}, ${m.offset}, ${m.color}`).join('\n'), 3, 'Moons');
    const lines = (t) => t.value.split('\n').map((l) => l.trim()).filter(Boolean);
    const parts = (l) => l.split(',').map((p) => p.trim());
    const hours2 = (v) => {
      const m = /^(\d{1,2})(?::(\d{2}))?$/.exec(v ?? '');
      return m ? Number(m[1]) + (Number(m[2] ?? 0) / 60) : Number(v);
    };
    const f = (label, control, hint) => el('label', { class: 'cal-field' }, label, control, hint ? el('span', { class: 'muted cal-small', text: hint }) : null);
    return el('details', { class: 'cal-details' }, el('summary', { text: 'Edit this calendar' }),
      el('form', { class: 'cal-form', onsubmit: async (e) => {
        e.preventDefault();
        const lv = Object.fromEntries(leap.map((i) => [i.dataset.k, Number(i.value) || 0]));
        const def = {
          name: name.value, hoursPerDay: Number(hours.value),
          months: lines(months).map((l) => { const [n, d] = parts(l); return { name: n, days: Number(d) }; }),
          weekdays: lines(weekdays), weekdayOffset: Number(wdOff.value),
          leap: lv.days > 0 ? { ...lv, month: lv.month - 1 } : null,
          eras: lines(eras).map((l) => { const [n, a, s] = parts(l); return { name: n, abbr: a, start: Number(s) }; }),
          preEra: preEra.value,
          yearCycle: lines(yearCycle).length ? { names: lines(yearCycle), start: Number(cycStart.value) } : null,
          yearNames: lines(yearNames).map((l) => { const [y, ...n] = parts(l); return { year: Number(y), name: n.join(', ') }; }),
          seasons: lines(seasons).map((l) => { const [n, m, d, sr, ss] = parts(l); return { name: n, month: Number(m) - 1, day: Number(d), sunrise: hours2(sr), sunset: hours2(ss) }; }),
          moons: lines(moons).map((l) => { const [n, cy, off, col] = parts(l); return { name: n, cycle: Number(cy), offset: Number(off), color: col }; }),
        };
        if (await call('calendar:define', { calendar: def }, e.submitter)) ui.toast('Calendar saved');
      } },
      el('div', { class: 'cal-row' }, f('Name', name), f('Hours per day', hours)),
      f('Months', months, 'One per line: name, days'),
      el('div', { class: 'cal-row' }, f('Weekdays', weekdays, 'One per line'), f('Weekday of day 1, year 1', wdOff, '0 = the first weekday')),
      el('fieldset', { class: 'cal-fieldset' }, el('legend', { text: 'Leap years' }),
        el('div', { class: 'cal-row' }, leap.map((i) => f(i.dataset.k, i))),
        el('span', { class: 'muted cal-small', text: 'A leap year every N years, except every M, unless every K; offset shifts the cycle; adds "days" to month number "month". Days 0 = no leap years.' })),
      el('div', { class: 'cal-row' }, f('Eras', eras, `One per line: name, abbreviation, first year (max ${LIMITS.eras})`), f('Before the first era', preEra)),
      el('div', { class: 'cal-row' }, f('Year name cycle', yearCycle, 'One name per line'), f('Cycle starts in year', cycStart)),
      f('Named years', yearNames, 'One per line: year, name'),
      f('Seasons', seasons, 'One per line: name, month number, day, sunrise, sunset (e.g. Spring, 3, 20, 6:00, 18:10)'),
      f('Moons', moons, `Up to ${LIMITS.moons}, one per line: name, cycle in days, offset (a day of a new moon), colour`),
      el('button', { class: 'btn btn-sm btn-primary', type: 'submit', text: 'Save calendar' })));
  }

  // ------------------------------------------------------------ daylight tint
  const indoorHere = () => (view.settings?.indoor ?? []).includes(ctx.state.map?.active?.id);
  const weatherGraded = () => {
    const w = ctx.state.weather?.current;
    return !!(w?.weather && w.mapId === ctx.state.map?.active?.id && w.weather.tint && w.weather.tint !== 'none' && w.weather.tintStrength > 0);
  };
  let skyLayers = [];
  function computeSky() {
    const next = on() && view.settings?.daylight && view.settings.daylight !== 'off' && !indoorHere() && !weatherGraded() ? skyAt(cal(), view.now).layers : [];
    if (JSON.stringify(next) !== JSON.stringify(skyLayers)) {
      skyLayers = next;
      board.requestRender('calendar-sky');
    }
  }
  function mapClip() {
    const b = board.bounds;
    const { w: sw, h: sh } = board.size;
    if (!b || !b.w || !b.h) return null;
    const a = board.toScreen(b.x ?? 0, b.y ?? 0);
    const s = board.view.scale;
    const x = Math.max(0, a.x);
    const y = Math.max(0, a.y);
    const r = Math.min(sw, a.x + b.w * s);
    const bt = Math.min(sh, a.y + b.h * s);
    return r > x && bt > y ? { x, y, w: r - x, h: bt - y } : null;
  }
  board.addLayer({
    id: 'calendar-sky',
    z: LAYER_Z,
    draw(g, b) {
      if (!skyLayers.length) return;
      const clip = mapClip();
      if (!clip) return;
      const dpr = b.pixelRatio || 1;
      g.save();
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      for (const l of skyLayers) {
        const st = SKY_STYLES[l.tint];
        if (!st) continue;
        g.globalCompositeOperation = st.blend;
        g.globalAlpha = Math.min(0.9, l.strength);
        g.fillStyle = st.color;
        g.fillRect(clip.x, clip.y, clip.w, clip.h);
      }
      g.restore();
    },
  });
  bus.on('map:changed', () => {
    computeSky();
    renderSetup();
  });
  socket.on('weather:state', () => setTimeout(computeSky, 0)); // weather updates its state first

  // ------------------------------------------------------------ state
  function renderAll() {
    renderChip();
    renderToday();
    renderMonth();
    renderEvents();
    renderTimeline();
    renderSetup();
    computeSky();
  }
  socket.on('calendar:state', ({ calendar }) => {
    const prevCal = view.cal ? JSON.stringify(view.cal) : null;
    view = calendar ?? { enabled: false, gm };
    if (prevCal !== (view.cal ? JSON.stringify(view.cal) : null)) shownMonth = null; // new definition: back to today
    renderAll();
    bus.emit('calendar:changed', { view });
  });
  socket.on('calendar:notice', ({ text }) => ui.toast(text));
  // Journal titles in links and pickers: re-render after the journal's own handler ran.
  let jrTimer = 0;
  const journalChanged = () => {
    clearTimeout(jrTimer);
    jrTimer = setTimeout(() => { if (on() && editing === null) { renderEvents(); renderTimeline(); } }, 50);
  };
  for (const ev of ['journal:state', 'journal:upsert', 'journal:removed']) socket.on(ev, journalChanged);

  ctx.state.calendar = {
    get view() { return view; },
    now: () => (on() ? view.now : null),
    date: () => (on() ? dateOf(cal(), view.now) : null),
    format: (t, opts) => (on() ? formatDate(cal(), t ?? view.now, opts) : null),
    duration: (minutes) => (on() ? formatDuration(cal(), minutes) : null),
    advance: (by) => (typeof by === 'number' ? call('calendar:advance', { minutes: by }) : advance(by)),
  };

  // ------------------------------------------------------------ palette
  ui.command?.({ id: 'calendar-open', label: 'Calendar: today in the world', keywords: 'date time moon season in-world calendar', context: 'Calendar', run: () => ui.activate('calendar') });
  if (gm) {
    for (const [id, label] of [['1h', 'Calendar: advance 1 hour'], ['long', 'Calendar: long rest (+8 hours)'], ['short', 'Calendar: short rest (+1 hour)'], ['day', 'Calendar: advance 1 day'], ['travel', 'Calendar: travel day'], ['dawn', 'Calendar: skip to next dawn']]) {
      ui.command?.({ id: `calendar-advance-${id}`, label, keywords: 'time advance pass rest travel day night calendar', context: 'Calendar', roles: ['gm'], run: () => (on() ? advance(id) : ui.toast('Set up the calendar first')) });
    }
  }
  renderAll();
}
