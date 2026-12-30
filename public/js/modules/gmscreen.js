// GM screen (F-071): a rearrangeable multi-panel dashboard for the GM, built on
// the SRD rules reference (F-028). World → GM screen (GM only), or popped out as
// a floating window (Ctrl+K "GM screen"). Panels: party overview (HP, AC,
// passive Perception/Insight/Investigation from the sheets), initiative, DCs,
// conditions, cover, travel pace, improvised damage & traps, objects, quick NPC,
// actions, exhaustion, and any rules section pinned from the Rules tab.
// The layout (panels, order, collapsed, columns) is saved per GM on the server
// (gmscreen:layout); party data comes from gmscreen:party and is pushed while
// the screen is on screen (gmscreen:watch).

import { GM_PANELS, cleanLayout, movePanel, DEFAULT_LAYOUT, MAX_PINNED_RULES } from './rulesref-logic.js';
import { loadRules, renderBlocks, tableOf, SRD_NOTE } from './rulesref-view.js';
import { GENERATORS } from './generators-core.js';

const PANEL = new Map(GM_PANELS.map((p) => [p.id, p]));
const CONDITIONS = ['blinded', 'charmed', 'deafened', 'exhaustion', 'frightened', 'grappled', 'incapacitated', 'invisible', 'paralyzed', 'petrified', 'poisoned', 'prone', 'restrained', 'stunned', 'unconscious'];
const ACTIONS = ['attack-action', 'cast-a-spell', 'dash', 'disengage', 'dodge', 'help', 'hide', 'ready', 'search', 'use-an-object', 'opportunity-attacks', 'grappling', 'shoving', 'two-weapon-fighting'];
const WIN_KEY = 'rollhaven:gmscreen:win';
const GROUP_SKILLS = [['perception', 'Perception'], ['insight', 'Insight'], ['investigation', 'Investigation'], ['stealth', 'Stealth'], ['survival', 'Survival'], ['arcana', 'Arcana'], ['history', 'History'], ['religion', 'Religion'], ['nature', 'Nature'], ['athletics', 'Athletics'], ['acrobatics', 'Acrobatics']];

export function init(ctx) {
  if (!ctx.isGM()) return;
  const { el, ui, socket, bus } = ctx;
  ui.stylesheet('/css/modules/rulesref.css');

  let rules = null;
  let layout = cleanLayout(DEFAULT_LAYOUT);
  let party = null;
  const ready = loadRules().then((r) => {
    rules = r;
    layout = cleanLayout(layout, { ruleIds: new Set(r.byId.keys()) });
    renderAll();
  });
  ready.catch(() => {});

  // ----------------------------------------------------------- hosts
  ui.tab('gmscreen', { label: 'GM screen', order: 62, icon: '▤', group: 'world', roles: ['gm'], keywords: 'gm screen dashboard dc table conditions cover travel pace party passive perception insight investigation ac hp initiative npc name improvised damage' });
  const sec = ui.section('gmscreen', { id: 'screen', order: 10, title: 'GM screen' });
  const dockBody = el('div', { class: 'gms-grid gms-docked' });
  const dockNote = el('p', { class: 'hint', hidden: true, text: 'The GM screen is popped out. ', },
    el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Dock it here', onclick: () => closeWindow() }));
  sec.append(el('div', { class: 'gms-toolbar' },
    el('button', { type: 'button', class: 'btn btn-secondary btn-sm', text: 'Pop out', title: 'Open the GM screen as a wide floating window', onclick: () => openWindow() }),
    addMenu(),
    el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Reset', title: 'Back to the default panels', onclick: () => setLayout(cleanLayout(DEFAULT_LAYOUT)) })),
  dockNote, dockBody, el('p', { class: 'rr-attrib', text: SRD_NOTE }));

  let win = null;
  let winBody = null;
  let colsSelect = null;
  function openWindow() {
    if (win) return ui.raise(win);
    const saved = readWin();
    colsSelect = el('select', { class: 'input input-sm', 'aria-label': 'Columns', onchange: () => setLayout({ ...layout, columns: Number(colsSelect.value) }) },
      [1, 2, 3, 4].map((n) => el('option', { value: String(n), text: `${n} col${n > 1 ? 's' : ''}` })));
    colsSelect.value = String(layout.columns);
    winBody = el('div', { class: 'gms-grid' });
    const head = el('header', { class: 'gms-win-head' },
      el('h3', { text: 'GM screen' }),
      colsSelect,
      addMenu(),
      el('button', { type: 'button', class: 'btn btn-ghost btn-icon btn-sm', 'aria-label': 'Close GM screen', text: '✕', onclick: () => closeWindow() }));
    win = el('section', {
      class: 'gms-window', role: 'dialog', 'aria-label': 'GM screen', tabindex: '-1', 'data-no-board-keys': true,
      onkeydown: (ev) => ev.key === 'Escape' && !ev.defaultPrevented && ev.target === win && closeWindow(),
    }, head, winBody, el('p', { class: 'rr-attrib', text: SRD_NOTE }));
    if (saved) Object.assign(win.style, { left: `${saved.x}px`, top: `${saved.y}px`, width: `${saved.w}px`, height: `${saved.h}px` });
    win.addEventListener('pointerdown', () => ui.raise(win), true);
    dragBy(head, win);
    new ResizeObserver(() => win && saveWin()).observe(win);
    document.body.append(win);
    ui.raise(win);
    win.focus();
    renderAll();
    watch();
  }
  function closeWindow() {
    win?.remove();
    win = null;
    winBody = null;
    renderAll();
    watch();
  }
  function readWin() {
    try {
      const w = JSON.parse(localStorage.getItem(WIN_KEY) ?? 'null');
      if (!w) return null;
      const x = Math.max(0, Math.min(window.innerWidth - 200, w.x));
      const y = Math.max(0, Math.min(window.innerHeight - 100, w.y));
      return { x, y, w: Math.max(320, Math.min(window.innerWidth, w.w)), h: Math.max(240, Math.min(window.innerHeight, w.h)) };
    } catch {
      return null;
    }
  }
  function saveWin() {
    if (!win || window.innerWidth < 720) return;
    const r = win.getBoundingClientRect();
    localStorage.setItem(WIN_KEY, JSON.stringify({ x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }));
  }
  function dragBy(handle, node) {
    handle.addEventListener('pointerdown', (ev) => {
      if (ev.target.closest('button, select, input') || window.innerWidth < 720) return;
      const r = node.getBoundingClientRect();
      const dx = ev.clientX - r.left;
      const dy = ev.clientY - r.top;
      handle.setPointerCapture(ev.pointerId);
      const move = (e) => {
        node.style.left = `${Math.max(0, Math.min(window.innerWidth - 120, e.clientX - dx))}px`;
        node.style.top = `${Math.max(0, Math.min(window.innerHeight - 40, e.clientY - dy))}px`;
      };
      const up = () => {
        handle.removeEventListener('pointermove', move);
        handle.removeEventListener('pointerup', up);
        saveWin();
      };
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', up);
    });
  }

  // ----------------------------------------------------------- layout
  let saveTimer = null;
  function setLayout(next, { save = true } = {}) {
    layout = cleanLayout(next, rules ? { ruleIds: new Set(rules.byId.keys()) } : {});
    if (colsSelect) colsSelect.value = String(layout.columns);
    renderAll();
    if (!save) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      socket.request('gmscreen:layout', { layout }).catch((err) => ui.toast(err.message, { type: 'error' }));
    }, 400);
  }
  socket.on('gmscreen:layout', ({ layout: l }) => {
    if (saveTimer) return; // our own pending edit wins
    setLayout(l, { save: false });
  });

  function addMenu() {
    const select = el('select', { class: 'input input-sm gms-add', 'aria-label': 'Add a panel', onchange: () => {
      const id = select.value;
      select.value = '';
      if (id) setLayout({ ...layout, panels: [...layout.panels, id] });
    } });
    const fill = () => {
      ui.clear(select);
      select.append(el('option', { value: '', text: '＋ Add panel…' }));
      for (const p of GM_PANELS) if (!layout.panels.includes(p.id)) select.append(el('option', { value: p.id, text: p.label }));
      select.append(el('option', { value: '', disabled: true, text: 'Pin rules from the Rules tab (World → Rules)' }));
    };
    select.addEventListener('focus', fill);
    select.addEventListener('pointerdown', fill);
    fill();
    return select;
  }

  // ----------------------------------------------------------- render
  const panelNodes = new Map(); // id -> body node (current host), for live updates
  function renderAll() {
    const docked = !win;
    dockNote.hidden = docked;
    ui.clear(dockBody);
    dockBody.hidden = !docked;
    if (winBody) {
      ui.clear(winBody);
      winBody.style.setProperty('--gms-cols', String(layout.columns));
    }
    const host = docked ? dockBody : winBody;
    panelNodes.clear();
    if (!layout.panels.length) host.append(el('p', { class: 'hint', text: 'No panels. Add some with “＋ Add panel”.' }));
    layout.panels.forEach((id, i) => host.append(panel(id, i)));
  }

  function panelInfo(id) {
    if (id.startsWith('rule:')) {
      const s = rules?.byId.get(id.slice(5));
      return { id, label: s?.title ?? 'Rule', icon: '§' };
    }
    return PANEL.get(id) ?? { id, label: id, icon: '·' };
  }

  let dragId = null;
  function panel(id, index) {
    const info = panelInfo(id);
    const collapsed = layout.collapsed.includes(id);
    const body = el('div', { class: 'gms-panel-body', id: `gms-body-${id.replace(':', '-')}`, hidden: collapsed });
    const card = el('section', { class: `gms-panel gms-${id.replace(':', '-')}`, 'aria-label': info.label, dataset: { panel: id } },
      el('header', { class: 'gms-panel-head', draggable: 'true' },
        el('span', { class: 'gms-grip', 'aria-hidden': 'true', text: '⋮⋮' }),
        el('button', { type: 'button', class: 'gms-title', 'aria-expanded': String(!collapsed), 'aria-controls': body.id, onclick: () => toggle(id) },
          el('span', { class: 'gms-icon', 'aria-hidden': 'true', text: info.icon }), info.label),
        el('button', { type: 'button', class: 'btn btn-ghost btn-icon btn-sm', 'aria-label': `Move ${info.label} earlier`, title: 'Move up', disabled: index === 0, text: '↑', onclick: () => setLayout(movePanel(layout, id, { delta: -1 })) }),
        el('button', { type: 'button', class: 'btn btn-ghost btn-icon btn-sm', 'aria-label': `Move ${info.label} later`, title: 'Move down', disabled: index === layout.panels.length - 1, text: '↓', onclick: () => setLayout(movePanel(layout, id, { delta: 1 })) }),
        el('button', { type: 'button', class: 'btn btn-ghost btn-icon btn-sm', 'aria-label': `Remove ${info.label}`, title: 'Remove from the GM screen', text: '✕', onclick: () => setLayout({ ...layout, panels: layout.panels.filter((p) => p !== id) }) })),
      body);
    const head = card.firstChild;
    head.addEventListener('dragstart', (ev) => {
      dragId = id;
      ev.dataTransfer.effectAllowed = 'move';
      ev.dataTransfer.setData('text/plain', id);
      card.classList.add('is-dragging');
    });
    head.addEventListener('dragend', () => {
      dragId = null;
      card.classList.remove('is-dragging');
    });
    card.addEventListener('dragover', (ev) => {
      if (!dragId || dragId === id) return;
      ev.preventDefault();
      card.classList.add('is-drop');
    });
    card.addEventListener('dragleave', () => card.classList.remove('is-drop'));
    card.addEventListener('drop', (ev) => {
      ev.preventDefault();
      card.classList.remove('is-drop');
      if (dragId && dragId !== id) setLayout(movePanel(layout, dragId, { to: layout.panels.indexOf(id) }));
    });
    panelNodes.set(id, body);
    if (!collapsed) fillPanel(id, body);
    return card;
  }

  function toggle(id) {
    const collapsed = layout.collapsed.includes(id) ? layout.collapsed.filter((x) => x !== id) : [...layout.collapsed, id];
    setLayout({ ...layout, collapsed });
  }

  function fillPanel(id, body) {
    if (!rules && id !== 'party' && id !== 'initiative' && id !== 'npc') {
      body.append(el('p', { class: 'hint', text: 'Loading the SRD rules…' }));
      return;
    }
    const sec = (sid) => rules?.byId.get(sid);
    const table = (sid, tid) => {
      const t = tableOf(sec(sid), tid);
      return t ? renderBlocks(el, [t], { tableClass: 'rr-table gms-table' })[0] : '';
    };
    switch (id) {
      case 'party': return fillParty(body);
      case 'initiative': return fillInitiative(body);
      case 'npc': return fillNpc(body);
      case 'dc': return body.append(table('ability-checks', 'dc'), el('p', { class: 'gms-note', text: 'Passive score = 10 + all modifiers to the check (+5 advantage, −5 disadvantage).' }));
      case 'conditions': return fillConditions(body);
      case 'cover': return body.append(...renderBlocks(el, sec('cover').blocks.filter((b) => /^A target with/.test(b.text ?? ''))));
      case 'travel': return body.append(table('travel-pace', 'travel'), ...renderBlocks(el, sec('travel-pace').blocks.filter((b) => b.lead === 'Forced March.' || /^For each additional hour/.test(b.text ?? ''))));
      case 'damage': return fillDamage(body);
      case 'objects': return body.append(table('objects', 'object-ac'), table('objects', 'object-hp'), ...renderBlocks(el, sec('objects').blocks.filter((b) => b.lead === 'Objects and Damage Types.')));
      case 'exhaustion': return body.append(table('exhaustion', 'exhaustion'), ...renderBlocks(el, sec('exhaustion').blocks.filter((b) => b.t === 'p').slice(1)));
      case 'actions': return fillList(body, ACTIONS);
      case 'vision': return body.append(el('div', { class: 'gms-rule' }, renderBlocks(el, [...sec('vision-and-light').blocks, ...sec('darkvision').blocks])));
      case 'concentration': return body.append(el('div', { class: 'gms-rule' }, renderBlocks(el, sec('concentration').blocks)));
      default:
        if (id.startsWith('rule:')) {
          const s = sec(id.slice(5));
          return body.append(el('div', { class: 'gms-rule' }, s ? renderBlocks(el, s.blocks) : el('p', { class: 'hint', text: 'This rule is not available.' })));
        }
    }
  }

  /** Expandable list of rules sections (titles; click shows the text). */
  function fillList(body, ids, { tips = false } = {}) {
    const list = el('div', { class: `gms-chips${tips ? ' gms-conds' : ''}` });
    const text = el('div', { class: 'gms-expand', 'aria-live': 'polite' });
    let open = null;
    for (const sid of ids) {
      const s = rules.byId.get(sid);
      if (!s) continue;
      const b = el('button', { type: 'button', class: 'gms-chip', 'aria-pressed': 'false', text: s.title.replace(/ \((action|spells)\)$/, ''), dataset: tips ? { condition: sid } : {}, onclick: () => {
        for (const x of list.children) x.setAttribute('aria-pressed', 'false');
        ui.clear(text);
        if (open === sid) {
          open = null;
          return;
        }
        open = sid;
        b.setAttribute('aria-pressed', 'true');
        text.append(el('h5', { class: 'rr-h', text: s.title }), ...renderBlocks(el, s.blocks),
          el('div', { class: 'gms-row-actions' },
            el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Whisper to me + GM', onclick: () => postRule(sid, 'gm') }),
            el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Post to everyone', onclick: () => postRule(sid, 'public') })));
      } });
      list.append(b);
    }
    body.append(list, text);
  }
  function fillConditions(body) {
    fillList(body, CONDITIONS, { tips: true });
  }
  async function postRule(id, visibility) {
    try {
      await socket.request('rulesref:post', { kind: 'rule', id, visibility }, { queue: true });
      ui.toast('Posted to chat', { type: 'success' });
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    }
  }

  function fillDamage(body) {
    const sev = tableOf(rules.byId.get('traps'), 'damage-severity');
    const dcs = tableOf(rules.byId.get('traps'), 'trap-dcs');
    const roll = (expr, label) => bus.emit('chat:send', `/gmroll ${expr} # ${label}`);
    if (sev) {
      body.append(el('div', { class: 'rr-table-wrap' },
        el('table', { class: 'rr-table gms-table' },
          el('caption', { text: `${sev.caption} (click to roll, GM only)` }),
          el('thead', {}, el('tr', {}, sev.columns.map((c) => el('th', { scope: 'col', text: c })))),
          el('tbody', {}, sev.rows.map((r) => el('tr', {}, r.map((c, i) => (i === 0
            ? el('th', { scope: 'row', text: c })
            : el('td', {}, el('button', { type: 'button', class: 'gms-roll', text: c, 'aria-label': `Roll ${c} (${sev.columns[i]}, levels ${r[0]})`, onclick: () => roll(c, `${sev.columns[i]} damage, ${r[0]}`) }))))))))));
    }
    if (dcs) body.append(...renderBlocks(el, [dcs], { tableClass: 'rr-table gms-table' }));
    const fall = rules.byId.get('falling')?.blocks.find((b) => b.t === 'p');
    if (fall) body.append(el('p', { class: 'rr-p gms-note' }, el('strong', { text: 'Falling. ' }), fall.text));
    const feet = el('input', { type: 'number', class: 'input input-sm gms-feet', min: '10', max: '1000', step: '10', value: '30', 'aria-label': 'Fall height in feet' });
    body.append(el('div', { class: 'gms-row-actions' }, feet, el('span', { text: 'ft' }),
      el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Roll fall damage', onclick: () => {
        const n = Math.max(1, Math.min(20, Math.floor((Number(feet.value) || 0) / 10)));
        roll(`${n}d6`, `falling ${Number(feet.value) || 0} ft (bludgeoning)`);
      } })));
  }

  // ----------------------------------------------------------- party + initiative
  const hpClass = (hp, max) => (hp === null || !max ? '' : hp <= 0 ? 'is-down' : hp / max <= 0.25 ? 'is-low' : hp / max <= 0.5 ? 'is-hurt' : 'is-ok');
  function fillParty(body) {
    if (!party) {
      body.append(el('p', { class: 'hint', text: 'Loading the party…' }));
      refreshParty();
      return;
    }
    if (!party.sheets) return body.append(el('p', { class: 'hint', text: 'Character sheets are not available on this server.' }));
    if (!party.party.length) return body.append(el('p', { class: 'hint', text: 'No player characters yet. Players create theirs under Play → Sheets.' }));
    const best = (k) => Math.max(...party.party.map((p) => p[k] ?? -99));
    const rows = party.party.map((p) => el('tr', { class: p.online ? '' : 'is-offline' },
      el('th', { scope: 'row' },
        el('button', { type: 'button', class: 'gms-link', text: p.name, title: `${p.cls || ''}${p.player ? ` · ${p.player}` : ''}`, onclick: () => ctx.state.sheets?.open?.(p.sheetId) }),
        p.conditions.length || p.exhaustion
          ? el('span', { class: 'gms-conds-mini' }, [...p.conditions.map((c) => el('span', { class: 'gms-cond-tag', dataset: { condition: c }, tabindex: '0', text: c.slice(0, 3) })),
            p.exhaustion ? el('span', { class: 'gms-cond-tag', dataset: { condition: 'exhaustion' }, tabindex: '0', text: `E${p.exhaustion}` }) : null])
          : null),
      el('td', { class: `gms-hp ${hpClass(p.hp, p.hpMax)}` }, p.hp === null ? '—' : `${p.hp}/${p.hpMax}${p.hpTemp ? ` +${p.hpTemp}` : ''}`),
      el('td', { text: p.ac ?? '—' }),
      ...['perception', 'insight', 'investigation'].map((k) => el('td', { class: p[k] !== null && p[k] === best(k) ? 'is-best' : '', text: p[k] ?? '—' })),
      el('td', { text: p.spellDC ?? '—' })));
    body.append(el('div', { class: 'rr-table-wrap' },
      el('table', { class: 'rr-table gms-table gms-party' },
        el('caption', { class: 'sr-only', text: 'Party overview' }),
        el('thead', {}, el('tr', {}, ['Character', 'HP', 'AC', 'P. Perc', 'P. Ins', 'P. Inv', 'Save DC'].map((c, i) => el('th', { scope: 'col', title: ['', 'Hit points', 'Armor Class', 'Passive Wisdom (Perception)', 'Passive Wisdom (Insight)', 'Passive Intelligence (Investigation)', 'Spell save DC'][i] || null, text: c })))),
        el('tbody', {}, rows))));
    // One-click secret group check (only the GM sees the rolls).
    const skill = el('select', { class: 'input input-sm gms-add', 'aria-label': 'Skill for a secret group check' },
      GROUP_SKILLS.map(([k, label]) => el('option', { value: k, text: label })));
    body.append(el('div', { class: 'gms-row-actions' }, skill,
      el('button', { type: 'button', class: 'btn btn-secondary btn-sm', text: 'Secret group check', title: 'Every PC rolls 1d20 + the skill; the result is whispered to you', onclick: async () => {
        try {
          const label = skill.selectedOptions[0]?.textContent ?? skill.value;
          const res = await socket.request('gmscreen:groupcheck', { skill: skill.value, label });
          ui.toast(`${label}: ${res.results.map((r) => `${r.name} ${r.total}`).join(', ')}`, { type: 'success' });
        } catch (err) {
          ui.toast(err.message, { type: 'error' });
        }
      } })));
  }
  function fillInitiative(body) {
    const it = party?.initiative;
    if (!party) {
      body.append(el('p', { class: 'hint', text: 'Loading…' }));
      refreshParty();
      return;
    }
    if (!party.tracker) return body.append(el('p', { class: 'hint', text: 'The initiative tracker is not available.' }));
    if (!it?.active && !it?.entries?.length) {
      return body.append(el('p', { class: 'hint', text: 'No combat running. ' }, el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Open the tracker', onclick: () => ui.activate('combat') })));
    }
    body.append(
      el('p', { class: 'gms-note', text: it.active ? `Round ${it.round || '—'}` : 'Combat set up, not started' }),
      el('ol', { class: 'gms-init' }, it.entries.map((e) => el('li', { class: `${e.id === it.turnId ? 'is-turn' : ''}${e.hidden ? ' is-hidden' : ''}` },
        el('span', { class: 'gms-init-n', text: e.init ?? '—' }),
        el('span', { class: 'gms-init-name', text: `${e.name}${e.hidden ? ' (hidden)' : ''}` }),
        e.hp !== null ? el('span', { class: `gms-hp ${hpClass(e.hp, e.max)}`, text: `${e.hp}/${e.max}` }) : null))),
      el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Open the tracker', onclick: () => ui.activate('combat') }));
  }
  let partySeq = 0;
  async function refreshParty() {
    const seq = ++partySeq;
    try {
      const res = await socket.request('gmscreen:party', {});
      if (seq === partySeq) setParty(res);
    } catch {
      /* offline: keep the last data */
    }
  }
  function setParty(res) {
    party = res;
    for (const id of ['party', 'initiative']) {
      const body = panelNodes.get(id);
      if (body && !body.hidden) {
        ui.clear(body);
        fillPanel(id, body);
      }
    }
  }
  socket.on('gmscreen:party', setParty);

  // Live pushes only while the screen is visible somewhere.
  let watching = false;
  function watch() {
    const on = !!win || ui.isShowing('gmscreen');
    if (on === watching) return;
    watching = on;
    socket.request('gmscreen:watch', { on }).catch(() => {});
    if (on) refreshParty();
  }
  bus.on('ui:tab', () => setTimeout(watch, 0));
  bus.on('connection:restored', () => {
    watching = false;
    watch();
  });
  setTimeout(watch, 0);

  // ----------------------------------------------------------- quick NPC
  const npcHistory = [];
  function fillNpc(body) {
    const choices = GENERATORS.npc?.options?.find((o) => o.key === 'ancestry')?.choices ?? [['', 'Any ancestry']];
    const anc = el('select', { class: 'input input-sm', 'aria-label': 'Ancestry' }, choices.map(([v, label]) => el('option', { value: v, text: label })));
    const out = el('div', { class: 'gms-npc', 'aria-live': 'polite' });
    const draw = () => {
      ui.clear(out);
      npcHistory.forEach((n, i) => out.append(el('div', { class: `gms-npc-row${i === 0 ? ' is-latest' : ''}` },
        el('strong', { text: n.name }),
        el('span', { text: [n.ancestry, n.role].filter(Boolean).join(' · ') }),
        i === 0 && n.trait ? el('span', { class: 'gms-note', text: n.trait }) : null,
        el('button', { type: 'button', class: 'btn btn-ghost btn-icon btn-sm', 'aria-label': `Copy ${n.name}`, title: 'Copy the name', text: '⧉', onclick: () => navigator.clipboard?.writeText(n.name).then(() => ui.toast('Copied'), () => {}) }))));
    };
    const go = async () => {
      try {
        const { npc } = await socket.request('gmscreen:npc', { ancestry: anc.value });
        npcHistory.unshift(npc);
        npcHistory.length = Math.min(npcHistory.length, 5);
        draw();
      } catch (err) {
        ui.toast(err.message, { type: 'error' });
      }
    };
    body.append(el('div', { class: 'gms-row-actions' }, anc, el('button', { type: 'button', class: 'btn btn-secondary btn-sm', text: 'New NPC', onclick: go })), out);
    draw();
  }

  // ----------------------------------------------------------- pins from the Rules tab
  ctx.state.gmscreen = {
    isPinned: (sectionId) => layout.panels.includes(`rule:${sectionId}`),
    pin(sectionId) {
      const id = `rule:${sectionId}`;
      if (layout.panels.includes(id)) return;
      if (layout.panels.filter((p) => p.startsWith('rule:')).length >= MAX_PINNED_RULES) return ui.toast(`At most ${MAX_PINNED_RULES} pinned rules`, { type: 'error' });
      setLayout({ ...layout, panels: [id, ...layout.panels] });
      ui.toast('Pinned to the GM screen', { type: 'success' });
    },
    open: () => openWindow(),
  };

  ui.command({ id: 'gmscreen-open', label: 'GM screen (pop out)', keywords: 'gm screen dashboard dc conditions cover travel party passive', context: 'GM screen', roles: ['gm'], run: () => (window.innerWidth < 720 ? ui.activate('gmscreen') : openWindow()) });
  renderAll();
}
