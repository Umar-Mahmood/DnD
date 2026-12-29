// Combat log & replay (F-050), client side.
//
// - Combat tab → "Combat log" section: pick an encounter (the live one first),
//   open its log, start the replay; the GM also shares it with players,
//   exports it to the journal, renames, re-posts the summary or deletes it.
// - Log window: summary (damage dealt / taken, MVP, crits, rounds, duration)
//   and the timeline with filters (round, creature, type). Clicking an event
//   centres the board on its creature (live token, else its replay position)
//   and moves an open replay to that moment.
// - Replay: a scrubber over the turn frames. While it is open, an overlay board
//   layer (z 26, added only for the replay, removed after) dims the table and
//   draws the creatures where they stood, with HP bars when the viewer may see
//   them, and the path of the last move. Everything comes already filtered by the
//   server, so the overlay cannot show what the viewer could not see.
// - Chat card type 'combatlog': the end-of-encounter summary.
//
// Server events: combatlog:list, combatlog:event.

import { TYPE_GROUPS, summarize, describe, nameOf, tokensOfEvent, frameIndexFor, formatDuration } from './combatlog-logic.js';

const TYPE_LABELS = { turns: 'Turns', attacks: 'Attacks', saves: 'Saves', hp: 'HP & KOs', conditions: 'Conditions', moves: 'Movement', rolls: 'Rolls' };
const ICONS = { attack: '⚔', save: '✦', conc: '◎', hp: '♥', down: '☠', up: '↑', cond: '◆', concentration: '◎', move: '➜', roll: '⚄', turn: '▸', round: '⟳', start: '⚑', end: '⚑', join: '+', leave: '−' };
const PLAY_MS = 1400;

export function init(ctx) {
  const { el, ui, socket, bus, board } = ctx;
  ui.stylesheet('/css/modules/combatlog.css');
  const noKeys = ctx.keys?.attr ?? 'data-no-board-keys';
  const isGM = ctx.isGM();
  const fail = (err) => ui.toast(err.message, { type: 'error' });

  let list = []; // encounter metadata
  let selectedId = null;
  let enc = null; // the opened encounter view (from combatlog:get)
  const filters = { round: '', creature: '', type: '' };

  // ------------------------------------------------------------ section
  const body = ui.section('combat', { id: 'combatlog', order: 30, title: 'Combat log' });
  const picker = el('select', { class: 'input cl-picker', 'aria-label': 'Encounter' });
  picker.addEventListener('change', () => {
    selectedId = picker.value || null;
    renderSection();
  });
  const info = el('p', { class: 'hint cl-info' });
  const actions = el('div', { class: 'cl-actions' });
  body.append(picker, info, actions);

  function renderSection() {
    ui.clear(picker);
    ui.clear(actions);
    if (!list.length) {
      picker.hidden = true;
      info.textContent = isGM
        ? 'Every fight run with the initiative tracker is recorded here: timeline, summary and a turn-by-turn replay.'
        : 'Fights appear here while they run, and afterwards when the GM shares them.';
      return;
    }
    picker.hidden = false;
    if (!list.some((e) => e.id === selectedId)) selectedId = list[0].id;
    for (const e of list) {
      const when = new Date(e.startedAt).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
      picker.append(el('option', { value: e.id, selected: e.id === selectedId, text: `${e.live ? '● ' : ''}${e.title} · ${when}${isGM && e.shared ? ' · shared' : ''}` }));
    }
    const cur = list.find((e) => e.id === selectedId);
    info.textContent = `${cur.live ? 'In progress · ' : ''}${cur.rounds} round${cur.rounds === 1 ? '' : 's'} · ${cur.events} events`;
    const btn = (text, title, fn, cls = 'btn-secondary') => el('button', { class: `btn btn-sm ${cls}`, type: 'button', text, title, onclick: fn });
    actions.append(btn('Log', 'Open the timeline and summary', () => openLog(cur.id)), btn('Replay', 'Scrub through the fight turn by turn on the board', () => openReplay(cur.id)));
    if (isGM) {
      const share = el('input', { type: 'checkbox', checked: cur.shared });
      share.addEventListener('change', () => socket.request('combatlog:share', { id: cur.id, shared: share.checked }).catch((err) => { share.checked = !share.checked; fail(err); }));
      actions.append(
        el('label', { class: 'cl-share', title: 'Players (and spectators) may open the log and replay, each seeing only what they saw at the table' }, share, ' Share with players'),
        btn('Journal', 'Export the full log (GM only) to a private journal entry', () => exportLog(cur.id, 'gm'), 'btn-ghost'),
        btn('Journal (players)', "Export only what every player saw, as a journal entry everyone can read", () => exportLog(cur.id, 'players'), 'btn-ghost'),
        btn('Rename', 'Rename this encounter', () => rename(cur), 'btn-ghost')
      );
      if (!cur.live) {
        actions.append(
          btn('Summary', 'Post the summary card to chat again', () => socket.request('combatlog:summary', { id: cur.id }).catch(fail), 'btn-ghost'),
          btn('Delete', 'Delete this log', () => remove(cur), 'btn-ghost')
        );
      }
    }
  }

  async function exportLog(id, audience) {
    try {
      await socket.request('combatlog:export', { id, audience });
      ui.toast(audience === 'players' ? 'Exported to the journal (shared with everyone)' : 'Exported to the journal (private)');
    } catch (err) {
      fail(err);
    }
  }
  async function rename(cur) {
    const title = window.prompt('Encounter name', cur.title);
    if (title === null || !title.trim()) return;
    socket.request('combatlog:rename', { id: cur.id, title: title.trim() }).catch(fail);
  }
  async function remove(cur) {
    if (!window.confirm(`Delete the log of "${cur.title}"? This cannot be undone.`)) return;
    socket.request('combatlog:remove', { id: cur.id }).catch(fail);
  }

  socket.on('combatlog:list', ({ encounters } = {}) => {
    list = Array.isArray(encounters) ? encounters : [];
    renderSection();
    // The opened encounter was deleted, or is no longer shared with me.
    if (enc && !list.some((e) => e.id === enc.id)) {
      closeLog();
      closeReplay();
      enc = null;
    } else if (enc) {
      const m = list.find((e) => e.id === enc.id);
      if (m && !m.live && enc.live) load(enc.id).catch(() => {}); // the fight ended: fetch the final record
    }
  });

  // ------------------------------------------------------------ data
  async function load(id) {
    const res = await socket.request('combatlog:get', { id });
    enc = res.encounter;
    renderLog();
    if (replay.on) setFrame(Math.min(replay.idx, enc.frames.length - 1));
    return enc;
  }

  let renderQueued = false;
  function queueRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => {
      renderQueued = false;
      renderLog();
    });
  }
  socket.on('combatlog:event', ({ id, event, tokens } = {}) => {
    if (!enc || enc.id !== id || !event) return;
    Object.assign(enc.tokens, tokens ?? {});
    const at = enc.events.findIndex((e) => e.i === event.i);
    if (at >= 0) enc.events[at] = event;
    else enc.events.push(event);
    enc.summary = summarize(enc);
    if (!win.hidden) queueRender();
  });

  // ------------------------------------------------------------ log window
  const winTitle = el('span', { class: 'cl-win-title', text: 'Combat log' });
  const closeBtn = el('button', { class: 'cl-icon-btn', type: 'button', title: 'Close (Esc)', 'aria-label': 'Close combat log', text: '×', onclick: () => closeLog() });
  const head = el('header', { class: 'cl-win-head' }, winTitle, closeBtn);
  const summaryBox = el('div', { class: 'cl-summary' });
  const fRound = el('select', { class: 'input', 'aria-label': 'Round' });
  const fCreature = el('select', { class: 'input', 'aria-label': 'Creature' });
  const fType = el('select', { class: 'input', 'aria-label': 'Event type' });
  for (const [sel, key] of [[fRound, 'round'], [fCreature, 'creature'], [fType, 'type']]) {
    sel.addEventListener('change', () => {
      filters[key] = sel.value;
      renderLog();
    });
  }
  const filterBar = el('div', { class: 'cl-filters' }, fRound, fCreature, fType);
  const timeline = el('ol', { class: 'cl-timeline', 'aria-label': 'Combat timeline' });
  const win = el('div', { class: 'cl-win', role: 'dialog', 'aria-label': 'Combat log', hidden: true, [noKeys]: '' }, head, el('div', { class: 'cl-win-body' }, summaryBox, filterBar, timeline));
  document.body.append(win);
  win.addEventListener('pointerdown', () => ui.raise(win), true);
  win.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape' || ev.defaultPrevented) return;
    ev.preventDefault();
    closeLog();
  });
  head.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0 || ev.target.closest('button')) return;
    const r = win.getBoundingClientRect();
    const dx = ev.clientX - r.left;
    const dy = ev.clientY - r.top;
    head.setPointerCapture(ev.pointerId);
    const move = (e) =>
      Object.assign(win.style, { left: `${Math.min(Math.max(0, e.clientX - dx), innerWidth - 80)}px`, top: `${Math.min(Math.max(0, e.clientY - dy), innerHeight - 40)}px`, right: 'auto' });
    const up = () => {
      head.removeEventListener('pointermove', move);
      head.removeEventListener('pointerup', up);
    };
    head.addEventListener('pointermove', move);
    head.addEventListener('pointerup', up);
  });

  async function openLog(id) {
    try {
      if (!enc || enc.id !== id) {
        Object.assign(filters, { round: '', creature: '', type: '' });
        await load(id);
      } else await load(id);
      win.hidden = false;
      ui.raise(win);
      closeBtn.focus();
    } catch (err) {
      fail(err);
    }
  }
  function closeLog() {
    win.hidden = true;
  }

  function options(sel, items, value) {
    ui.clear(sel);
    for (const [v, label] of items) sel.append(el('option', { value: v, selected: v === value, text: label }));
  }

  function summaryNode(sum, view) {
    const n = (id) => (view ? nameOf(view, id) : sum.creatures.find((c) => c.id === id)?.name ?? 'An unseen creature');
    const stats = el(
      'div',
      { class: 'cl-stats' },
      stat('Rounds', sum.rounds),
      stat('Duration', formatDuration(sum.durationMs)),
      stat('Crits', sum.crits),
      stat('Dropped', sum.kos),
      sum.mvp ? stat('MVP', n(sum.mvp), 'is-mvp') : null
    );
    const rows = sum.creatures.filter((c) => c.dealt || c.taken || c.healed || c.crits || c.downs);
    const table = rows.length
      ? el(
          'table',
          { class: 'cl-table' },
          el('thead', {}, el('tr', {}, ...['Creature', 'Dealt', 'Taken', 'Healed', 'Crits', 'KOs'].map((h) => el('th', { scope: 'col', text: h })))),
          el(
            'tbody',
            {},
            ...rows.map((c) =>
              el(
                'tr',
                { class: c.id === sum.mvp ? 'is-mvp' : '' },
                el('th', { scope: 'row', text: `${c.id === sum.mvp ? '★ ' : ''}${c.name}` }),
                ...[c.dealt, c.taken, c.healed, c.crits, c.kos].map((v) => el('td', { text: String(v) }))
              )
            )
          )
        )
      : el('p', { class: 'hint', text: 'No damage recorded.' });
    return el('div', {}, stats, table);
  }
  const stat = (label, value, cls = '') => el('div', { class: `cl-stat ${cls}` }, el('span', { class: 'cl-stat-v', text: String(value) }), el('span', { class: 'cl-stat-l', text: label }));

  function filtered() {
    const group = filters.type ? TYPE_GROUPS[filters.type] : null;
    return enc.events.filter(
      (e) =>
        (!filters.round || String(e.r) === filters.round) &&
        (!filters.creature || tokensOfEvent(e).includes(filters.creature)) &&
        (!group || group.includes(e.k))
    );
  }

  function renderLog() {
    if (!enc) return;
    winTitle.textContent = `${enc.title}${enc.live ? ' · live' : ''}`;
    const sum = enc.summary ?? summarize(enc);
    ui.clear(summaryBox);
    summaryBox.append(summaryNode(sum, enc));
    const rounds = [...new Set(enc.events.map((e) => e.r ?? 0))].sort((a, b) => a - b);
    options(fRound, [['', 'All rounds'], ...rounds.map((r) => [String(r), r ? `Round ${r}` : 'Before round 1'])], filters.round);
    const creatures = Object.entries(enc.tokens).sort((a, b) => a[1].name.localeCompare(b[1].name));
    options(fCreature, [['', 'All creatures'], ...creatures.map(([id, t]) => [id, t.name])], filters.creature);
    options(fType, [['', 'All events'], ...Object.keys(TYPE_GROUPS).map((k) => [k, TYPE_LABELS[k]])], filters.type);
    ui.clear(timeline);
    let round = null;
    const items = filtered();
    if (!items.length) timeline.append(el('li', { class: 'cl-empty', text: 'Nothing matches these filters.' }));
    for (const e of items) {
      if (e.r !== round) {
        round = e.r;
        timeline.append(el('li', { class: 'cl-round', text: round ? `Round ${round}` : 'Before round 1' }));
      }
      const toks = tokensOfEvent(e).filter((id) => enc.tokens[id]);
      const li = el(
        'li',
        { class: `cl-ev k-${e.k}${e.undone || e.undo ? ' is-undone' : ''}${e.crit ? ' is-crit' : ''}` },
        el('span', { class: 'cl-ev-icon', 'aria-hidden': 'true', text: ICONS[e.k] ?? '·' }),
        el('span', { class: 'cl-ev-text', text: describe(enc, e) }),
        el('time', { class: 'cl-ev-time', text: new Date(e.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) })
      );
      if (toks.length) {
        const jump = el('button', { class: 'cl-jump', type: 'button', title: `Show ${nameOf(enc, toks.at(-1))} on the board`, 'aria-label': `Show ${nameOf(enc, toks.at(-1))} on the board`, text: '⌖' });
        jump.addEventListener('click', () => jumpTo(e, toks.at(-1)));
        li.append(jump);
      }
      timeline.append(li);
    }
  }

  const activeMapId = () => ctx.state.map?.active?.id ?? null;
  function jumpTo(e, tokenId) {
    if (replay.on) setFrame(frameIndexFor(enc.frames, e.i));
    const pos = replay.on ? replayPos(tokenId) : null;
    const live = ctx.state.tokens?.get(tokenId);
    if (pos) board.centerOn(pos.x, pos.y);
    else if (live && live.mapId === activeMapId()) board.centerOn(live.x, live.y);
    else {
      // Gone from the board (or on another scene): show where it stood then.
      const f = enc.frames[frameIndexFor(enc.frames, e.i)];
      const t = f?.toks.find((x) => x.id === tokenId);
      if (t && (t.mapId ?? null) === activeMapId()) board.centerOn(t.x, t.y);
      else ui.toast(`${nameOf(enc, tokenId)} is not on this scene`);
    }
  }

  // ------------------------------------------------------------ replay
  const replay = { on: false, idx: 0, timer: null, removeLayer: null };
  const rLabel = el('span', { class: 'cl-replay-label', 'aria-live': 'polite' });
  const rSlider = el('input', { type: 'range', class: 'cl-replay-slider', min: 0, max: 0, value: 0, 'aria-label': 'Replay position' });
  const rPrev = el('button', { class: 'cl-icon-btn', type: 'button', title: 'Previous turn', 'aria-label': 'Previous turn', text: '⏮' });
  const rPlay = el('button', { class: 'cl-icon-btn', type: 'button', title: 'Play', 'aria-label': 'Play replay', text: '▶' });
  const rNext = el('button', { class: 'cl-icon-btn', type: 'button', title: 'Next turn', 'aria-label': 'Next turn', text: '⏭' });
  const rLog = el('button', { class: 'btn btn-sm btn-ghost', type: 'button', text: 'Log', title: 'Open the timeline' });
  const rClose = el('button', { class: 'cl-icon-btn', type: 'button', title: 'Leave the replay (Esc)', 'aria-label': 'Close replay', text: '×' });
  const rNote = el('span', { class: 'cl-replay-note' });
  const bar = el('div', { class: 'cl-replay', role: 'group', 'aria-label': 'Combat replay', hidden: true, [noKeys]: '' }, el('span', { class: 'cl-replay-badge', text: 'Replay' }), rPrev, rPlay, rNext, rSlider, rLabel, rNote, rLog, rClose);
  document.getElementById('board')?.append(bar);
  rSlider.addEventListener('input', () => setFrame(Number(rSlider.value)));
  rPrev.addEventListener('click', () => setFrame(replay.idx - 1));
  rNext.addEventListener('click', () => setFrame(replay.idx + 1));
  rPlay.addEventListener('click', () => (replay.timer ? stop() : play()));
  rLog.addEventListener('click', () => enc && openLog(enc.id));
  rClose.addEventListener('click', () => closeReplay());
  bar.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      closeReplay();
    } else if (ev.key === 'ArrowLeft' && ev.target !== rSlider) setFrame(replay.idx - 1);
    else if (ev.key === 'ArrowRight' && ev.target !== rSlider) setFrame(replay.idx + 1);
  });

  async function openReplay(id) {
    try {
      if (!enc || enc.id !== id || enc.live) await load(id);
      if (!enc.frames.length) return ui.toast('Nothing to replay yet');
      replay.on = true;
      bar.hidden = false;
      document.body.classList.add('cl-replaying');
      if (!replay.removeLayer) replay.removeLayer = board.addLayer({ id: 'combatlog-replay', z: 26, draw: drawReplay });
      setFrame(enc.live ? enc.frames.length - 1 : 0);
      rPlay.focus();
    } catch (err) {
      fail(err);
    }
  }
  function closeReplay() {
    stop();
    replay.on = false;
    bar.hidden = true;
    document.body.classList.remove('cl-replaying');
    replay.removeLayer?.();
    replay.removeLayer = null;
    board.requestRender();
  }
  function play() {
    if (!enc) return;
    if (replay.idx >= enc.frames.length - 1) setFrame(0);
    rPlay.textContent = '⏸';
    rPlay.setAttribute('aria-label', 'Pause replay');
    replay.timer = setInterval(() => {
      if (replay.idx >= enc.frames.length - 1) return stop();
      setFrame(replay.idx + 1);
    }, PLAY_MS);
  }
  function stop() {
    clearInterval(replay.timer);
    replay.timer = null;
    rPlay.textContent = '▶';
    rPlay.setAttribute('aria-label', 'Play replay');
  }
  function setFrame(idx) {
    if (!enc?.frames.length) return;
    replay.idx = Math.max(0, Math.min(enc.frames.length - 1, idx));
    const f = enc.frames[replay.idx];
    rSlider.max = String(enc.frames.length - 1);
    rSlider.value = String(replay.idx);
    const who = f.turn ? `${nameOf(enc, f.turn)}'s turn` : replay.idx === 0 ? 'Start' : replay.idx === enc.frames.length - 1 && !enc.live ? 'End' : 'Turn';
    rLabel.textContent = `${f.r ? `Round ${f.r} · ` : ''}${who}`;
    const here = f.toks.filter((t) => (t.mapId ?? null) === activeMapId()).length;
    rNote.textContent = f.toks.length && !here ? 'This fight took place on another scene' : '';
    board.requestRender();
  }
  function replayPos(tokenId) {
    const f = enc?.frames[replay.idx];
    const t = f?.toks.find((x) => x.id === tokenId && (x.mapId ?? null) === activeMapId());
    return t ? { x: t.x, y: t.y } : null;
  }
  bus.on('map:changed', () => replay.on && setFrame(replay.idx));

  function drawReplay(g, b) {
    if (!replay.on || !enc) return;
    const f = enc.frames[replay.idx];
    if (!f) return;
    const r = b.visibleRect();
    g.save();
    g.fillStyle = 'rgba(10, 8, 6, 0.62)'; // dim the live table underneath
    g.fillRect(r.x, r.y, r.w, r.h);
    const size = ctx.state.map?.grid?.size || 70;
    const px = 1 / b.view.scale;
    const mapId = activeMapId();
    const prev = enc.frames[replay.idx - 1];
    // The moves of the turn that led here (from the log), as dashed trails.
    const moves = prev ? enc.events.filter((e) => e.k === 'move' && e.i > prev.i && e.i <= f.i) : [];
    g.setLineDash([8 * px, 6 * px]);
    g.lineWidth = 3 * px;
    for (const m of moves) {
      const meta = enc.tokens[m.tgt];
      if (!meta || (f.toks.find((t) => t.id === m.tgt)?.mapId ?? null) !== mapId) continue;
      g.strokeStyle = meta.color || '#d4a937';
      g.beginPath();
      g.moveTo(m.from.x, m.from.y);
      g.lineTo(m.to.x, m.to.y);
      g.stroke();
    }
    g.setLineDash([]);
    for (const t of f.toks) {
      if ((t.mapId ?? null) !== mapId) continue;
      const meta = enc.tokens[t.id] ?? { name: '?', color: '#8b1e1e', size: 1 };
      const rad = ((meta.size || 1) * size) / 2;
      const active = f.turn === t.id;
      g.globalAlpha = t.down ? 0.55 : 1;
      g.beginPath();
      g.arc(t.x, t.y, rad * 0.92, 0, Math.PI * 2);
      g.fillStyle = meta.color || '#8b1e1e';
      g.fill();
      const img = meta.image ? board.image(meta.image) : null;
      if (img) {
        g.save();
        g.clip();
        g.drawImage(img, t.x - rad * 0.92, t.y - rad * 0.92, rad * 1.84, rad * 1.84);
        g.restore();
      } else {
        g.fillStyle = 'rgba(255,255,255,0.92)';
        g.font = `600 ${Math.max(10, rad * 0.7)}px system-ui, sans-serif`;
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        g.fillText((meta.name || '?').slice(0, 2).toUpperCase(), t.x, t.y);
      }
      g.lineWidth = (active ? 4 : 2) * px;
      g.strokeStyle = active ? '#f3d77a' : 'rgba(0,0,0,0.6)';
      g.beginPath();
      g.arc(t.x, t.y, rad * 0.92, 0, Math.PI * 2);
      g.stroke();
      if (t.down) {
        g.strokeStyle = '#d0434a';
        g.lineWidth = 4 * px;
        g.beginPath();
        g.moveTo(t.x - rad * 0.5, t.y - rad * 0.5);
        g.lineTo(t.x + rad * 0.5, t.y + rad * 0.5);
        g.moveTo(t.x + rad * 0.5, t.y - rad * 0.5);
        g.lineTo(t.x - rad * 0.5, t.y + rad * 0.5);
        g.stroke();
      }
      g.globalAlpha = 1;
      // HP bar: only when this viewer could see the numbers then.
      if (t.max > 0 && t.hp !== undefined) {
        const w = rad * 1.6;
        const h = Math.max(5 * px, rad * 0.14);
        const x = t.x - w / 2;
        const y = t.y - rad - h - 3 * px;
        const ratio = Math.max(0, Math.min(1, t.hp / t.max));
        g.fillStyle = 'rgba(0,0,0,0.75)';
        g.fillRect(x, y, w, h);
        g.fillStyle = ratio > 0.5 ? '#3f9b6a' : ratio > 0.25 ? '#d4a937' : '#d0434a';
        g.fillRect(x, y, w * ratio, h);
        if (t.temp) {
          g.fillStyle = '#6f7de0';
          g.fillRect(x, y - 2 * px, Math.min(w, (w * t.temp) / t.max), 2 * px);
        }
        g.fillStyle = '#fff';
        g.font = `600 ${11 * px}px system-ui, sans-serif`;
        g.textAlign = 'center';
        g.textBaseline = 'bottom';
        g.fillText(`${t.hp}/${t.max}${t.temp ? ` +${t.temp}` : ''}`, t.x, y - 3 * px);
      }
      // Name label.
      g.font = `600 ${12 * px}px system-ui, sans-serif`;
      g.textAlign = 'center';
      g.textBaseline = 'top';
      const label = meta.name || '';
      const lw = g.measureText(label).width + 10 * px;
      g.fillStyle = 'rgba(15,12,10,0.8)';
      g.fillRect(t.x - lw / 2, t.y + rad * 0.95, lw, 17 * px);
      g.fillStyle = '#ece1c8';
      g.fillText(label, t.x, t.y + rad * 0.95 + 2 * px);
      if (t.cond?.length) {
        g.font = `${10 * px}px system-ui, sans-serif`;
        g.fillStyle = '#f3d77a';
        g.fillText(t.cond.join(', '), t.x, t.y + rad * 0.95 + 19 * px);
      }
    }
    g.restore();
  }

  // ------------------------------------------------------------ chat card
  ctx.state.chatCards ??= {};
  ctx.state.chatCards.combatlog = (msg) => {
    const c = msg.card;
    if (!c?.summary) return null;
    const open = el('button', { class: 'btn btn-sm btn-secondary', type: 'button', text: 'Log', onclick: () => openLog(c.encounterId) });
    const rp = el('button', { class: 'btn btn-sm btn-ghost', type: 'button', text: 'Replay', onclick: () => openReplay(c.encounterId) });
    // Players can open it only once the GM shares it.
    const avail = isGM || list.some((e) => e.id === c.encounterId);
    return el(
      'div',
      { class: 'combatlog-card' },
      el('div', { class: 'cc-head' }, el('span', { class: 'cc-icon', 'aria-hidden': 'true', text: '⚑' }), el('span', { class: 'cc-title', text: `${c.title}: summary` })),
      summaryNode(c.summary, null),
      avail ? el('div', { class: 'cl-actions' }, open, rp) : el('p', { class: 'hint', text: 'The GM can share the full log and replay.' })
    );
  };

  renderSection();
}
