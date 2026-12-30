// Macros & quick-roll bar (F-022), client side: the hotbar dock on the board
// (keys 1–0), the Play → Macros tab (library, editor with a live syntax
// check, import / export, language help), the prompt dialog for ?{…}, and a
// sheet box (ctx.state.sheetPanels) whose attacks and spells drag onto the
// bar. The language and every action run on the server (server/modules/macros);
// the shared parser (macros-lang.js) only checks syntax and lists prompts here.
//
// Keyboard: 1–9, 0 run hotbar slots when no board tool is active (draw, walls,
// measure, fog... keep their digits); Enter runs a focused slot, Delete clears it.
// Every drag has a keyboard / touch alternative (the "Pin to" menus).

import { checkMacro, promptsOf, LIMITS } from './macros-lang.js';

const SLOTS = 10;
const PREF_KEY = 'rollhaven:macros';
const DRAG_TYPE = 'application/x-rollhaven-slot';
const keyOf = (i) => (i === 9 ? '0' : String(i + 1));

export function init(ctx) {
  const { el, ui, socket, bus, board } = ctx;
  if (ctx.me?.role === 'spectator') return;
  ui.stylesheet('/css/modules/macros.css');

  let macros = [];
  let hotbar = Array(SLOTS).fill(null);
  let selectedToken = null;
  let running = false;
  const prefs = (() => {
    try {
      return { collapsed: false, ...JSON.parse(localStorage.getItem(PREF_KEY) ?? '{}') };
    } catch {
      return { collapsed: false };
    }
  })();
  const savePrefs = () => {
    try {
      localStorage.setItem(PREF_KEY, JSON.stringify(prefs));
    } catch {
      /* private mode */
    }
  };
  const fail = (err) => {
    const msg = err?.message ?? String(err);
    ui.toast(msg, { type: 'error' });
    ui.announce?.(msg, { urgent: true });
  };
  const byId = (id) => macros.find((m) => m.id === id) ?? null;

  socket.on('macros:state', (s) => {
    macros = Array.isArray(s?.macros) ? s.macros : [];
    hotbar = Array.isArray(s?.hotbar) ? s.hotbar.slice(0, SLOTS) : Array(SLOTS).fill(null);
    renderBar();
    renderLibrary();
  });
  bus.on('token:selected', (t) => (selectedToken = t?.id ?? null));

  // ---------------------------------------------------------------- running
  const slotLabel = (s) => (!s ? '' : s.type === 'macro' ? (byId(s.id)?.name ?? 'Macro') : s.label || (s.type === 'attack' ? 'Attack' : 'Spell'));
  const myToken = () => {
    const t = selectedToken ? ctx.state.tokens?.get?.(selectedToken) : null;
    return t && (ctx.isGM() || t.ownerId === ctx.me?.id) ? t.id : undefined;
  };

  async function execute(payload, name, source) {
    if (running) return;
    let answers = {};
    const prompts = source ? promptsOf(source) : [];
    if (prompts.length) {
      answers = await askPrompts(name, prompts);
      if (!answers) return; // cancelled
    }
    running = true;
    bar.classList.add('is-busy');
    try {
      const res = await socket.request('macros:run', { ...payload, answers, tokenId: myToken(), visibility: ctx.state.rollVisibility });
      if (!res.ran) fail(new Error(`${name}: ${res.error}`));
      else ui.announce?.(`${name}: ${res.actions.length} ${res.actions.length === 1 ? 'action' : 'actions'} done`);
      return res;
    } catch (err) {
      fail(err);
    } finally {
      running = false;
      bar.classList.remove('is-busy');
    }
  }
  function runSlot(i) {
    const s = hotbar[i];
    if (!s) return ui.toast(`Hotbar slot ${keyOf(i)} is empty: drag a macro, attack or spell onto it`);
    const m = s.type === 'macro' ? byId(s.id) : null;
    return execute({ slot: i }, slotLabel(s), m?.source ?? null);
  }
  const runMacro = (m) => execute({ id: m.id }, m.name, m.source);

  const setSlot = (index, slot) => socket.request('macros:slot', { index, slot }).then((r) => {
    hotbar = r.hotbar;
    renderBar();
    ui.announce?.(slot ? `Slot ${keyOf(index)}: ${slotLabel(slot)}` : `Slot ${keyOf(index)} cleared`);
  }, fail);

  // ---------------------------------------------------------------- prompt dialog
  function askPrompts(title, prompts) {
    return new Promise((resolve) => {
      const fields = prompts.map((p, i) => {
        const id = `mc-prompt-${i}`;
        const input = p.options
          ? el('select', { id, class: 'input' }, p.options.map((o) => el('option', { value: o, text: o })))
          : el('input', { id, class: 'input', type: 'text', value: p.default, maxlength: String(LIMITS.answerChars), autocomplete: 'off' });
        return { p, input, row: el('label', { class: 'mc-prompt-row', for: id }, el('span', { text: p.label }), input) };
      });
      const dlg = el(
        'dialog',
        { class: 'mc-dialog', 'aria-label': `${title}: questions` },
        el(
          'form',
          { method: 'dialog' },
          el('h2', { class: 'mc-dialog-title', text: title }),
          fields.map((f) => f.row),
          el('div', { class: 'mc-dialog-actions' }, el('button', { type: 'button', class: 'btn btn-ghost', value: 'cancel', text: 'Cancel', onclick: () => dlg.close('cancel') }), el('button', { type: 'submit', class: 'btn btn-primary', value: 'run', text: 'Roll' }))
        )
      );
      dlg.addEventListener('close', () => {
        const run = dlg.returnValue === 'run';
        dlg.remove();
        resolve(run ? Object.fromEntries(fields.map((f) => [f.p.label, f.input.value])) : null);
      });
      document.body.append(dlg);
      dlg.showModal();
      fields[0]?.input.focus();
      fields[0]?.input.select?.();
    });
  }

  // ---------------------------------------------------------------- hotbar dock
  const host = board.canvas?.parentElement ?? document.getElementById('board') ?? document.body;
  const slotsBox = el('ol', { class: 'mc-slots', role: 'list' });
  const editBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm mc-bar-edit', 'aria-pressed': 'false', title: 'Edit the bar: clear slots', 'aria-label': 'Edit hotbar', text: '✎' });
  const foldBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm mc-bar-fold', 'aria-expanded': 'true', 'aria-label': 'Hide hotbar', title: 'Hide / show the quick-roll bar', text: '⚡' });
  const bar = el('nav', { class: 'mc-bar', 'aria-label': 'Quick-roll bar (keys 1 to 0)', 'data-no-board-keys': '' }, foldBtn, slotsBox, editBtn);
  host.append(bar);
  let editing = false;
  editBtn.addEventListener('click', () => {
    editing = !editing;
    editBtn.setAttribute('aria-pressed', String(editing));
    bar.classList.toggle('is-editing', editing);
    renderBar();
  });
  foldBtn.addEventListener('click', () => {
    prefs.collapsed = !prefs.collapsed;
    savePrefs();
    renderBar();
  });

  function readDrag(ev) {
    try {
      return JSON.parse(ev.dataTransfer.getData(DRAG_TYPE) || 'null');
    } catch {
      return null;
    }
  }
  function slotNode(i) {
    const s = hotbar[i];
    const label = slotLabel(s);
    const btn = el(
      'button',
      {
        type: 'button',
        class: `mc-slot${s ? ` is-${s.type}` : ' is-empty'}`,
        draggable: s ? 'true' : null,
        'aria-label': s ? `Slot ${keyOf(i)}: ${label}` : `Slot ${keyOf(i)}: empty`,
        title: s ? `${label} (key ${keyOf(i)}${editing ? '' : ' · Delete clears'})` : 'Empty: drag a macro, attack or spell here, or use “Pin to” in the Macros tab',
        dataset: { slot: String(i) },
      },
      el('kbd', { class: 'mc-slot-key', text: keyOf(i), 'aria-hidden': 'true' }),
      el('span', { class: 'mc-slot-name', text: s ? label : '+' })
    );
    btn.addEventListener('click', () => (editing && s ? setSlot(i, null) : runSlot(i)));
    btn.addEventListener('keydown', (ev) => {
      if ((ev.key === 'Delete' || ev.key === 'Backspace') && s) {
        ev.preventDefault();
        ev.stopPropagation();
        setSlot(i, null);
      }
    });
    btn.addEventListener('dragstart', (ev) => {
      ev.dataTransfer.setData(DRAG_TYPE, JSON.stringify({ ...s, fromSlot: i }));
      ev.dataTransfer.effectAllowed = 'move';
    });
    btn.addEventListener('dragover', (ev) => {
      if (![...ev.dataTransfer.types].includes(DRAG_TYPE)) return;
      ev.preventDefault();
      btn.classList.add('is-over');
    });
    btn.addEventListener('dragleave', () => btn.classList.remove('is-over'));
    btn.addEventListener('drop', async (ev) => {
      btn.classList.remove('is-over');
      const data = readDrag(ev);
      if (!data) return;
      ev.preventDefault();
      const { fromSlot, ...slot } = data;
      const prev = hotbar[i];
      await setSlot(i, slot);
      if (Number.isInteger(fromSlot) && fromSlot !== i) await setSlot(fromSlot, prev); // dragging between slots swaps them
    });
    if (editing && s) btn.append(el('span', { class: 'mc-slot-x', 'aria-hidden': 'true', text: '×' }));
    return el('li', {}, btn);
  }
  function renderBar() {
    bar.classList.toggle('is-collapsed', !!prefs.collapsed);
    foldBtn.setAttribute('aria-expanded', String(!prefs.collapsed));
    foldBtn.setAttribute('aria-label', prefs.collapsed ? 'Show hotbar' : 'Hide hotbar');
    slotsBox.hidden = !!prefs.collapsed;
    editBtn.hidden = !!prefs.collapsed;
    ui.clear(slotsBox);
    for (let i = 0; i < SLOTS; i++) slotsBox.append(slotNode(i));
  }

  // Keys 1–0: only when no board tool has claimed the digits (draw 1–7, walls 1–6,
  // measure templates 1–5, the A quick-attack menu 1–9 ...). Bubble phase, so those
  // capture-phase handlers run first.
  const activeTools = new Set();
  bus.on('board:tool', (t) => {
    if (!t?.id || t.id === 'mobile-pan') return;
    if (t.active) activeTools.add(t.id);
    else activeTools.delete(t.id);
  });
  const toolActive = () =>
    activeTools.size > 0 ||
    board.canvas?.classList.contains('measure-tool') ||
    !!document.querySelector('.measure-tool-btn[aria-pressed="true"], .fog-tool[aria-pressed="true"]:not([data-tool="none"])');
  ui.shortcut?.({ id: 'macros-hotbar', keys: '1–0', label: 'Run quick-roll bar slots 1–10 (when no board tool is active)', tab: 'macros', order: 46 });
  window.addEventListener('keydown', (ev) => {
    if (ev.defaultPrevented || ev.repeat || ev.ctrlKey || ev.metaKey || ev.altKey || ev.shiftKey) return;
    if (!/^[0-9]$/.test(ev.key)) return;
    if (!ctx.keys.isBoardShortcutAllowed(ev) || toolActive()) return;
    ev.preventDefault();
    runSlot(ev.key === '0' ? 9 : Number(ev.key) - 1);
  });

  // ---------------------------------------------------------------- Macros tab
  ui.tab('macros', { label: 'Macros', order: 35, group: 'play', icon: '⚡', keywords: 'macro hotbar quick roll bar shortcut automation script attack button' });
  const libBox = ui.section('macros', { id: 'library', order: 10, title: 'Macro library' });
  const editBox = ui.section('macros', { id: 'editor', order: 20, title: 'Macro editor' });
  const helpBox = ui.section('macros', { id: 'help', order: 30, title: 'Macro language' });

  const pinSelect = (onPick, label) => {
    const sel = el('select', { class: 'input mc-pin', 'aria-label': label }, el('option', { value: '', text: 'Pin to…' }), Array.from({ length: SLOTS }, (_, i) => el('option', { value: String(i), text: `Slot ${keyOf(i)}${hotbar[i] ? ` (${slotLabel(hotbar[i])})` : ''}` })));
    sel.addEventListener('change', () => {
      if (sel.value !== '') onPick(Number(sel.value));
      sel.value = '';
    });
    return sel;
  };

  function macroRow(m) {
    const row = el(
      'li',
      { class: 'mc-row', draggable: 'true' },
      el('div', { class: 'mc-row-main' }, el('span', { class: 'mc-row-name', text: m.name }), m.shared ? el('span', { class: 'mc-tag', text: m.mine ? 'shared' : `by ${m.ownerName ?? '?'}` }) : null),
      el(
        'div',
        { class: 'mc-row-actions' },
        el('button', { type: 'button', class: 'btn btn-sm btn-primary', text: 'Run', 'aria-label': `Run ${m.name}`, onclick: () => runMacro(m) }),
        pinSelect((i) => setSlot(i, { type: 'macro', id: m.id }), `Pin ${m.name} to a hotbar slot`),
        m.editable ? el('button', { type: 'button', class: 'btn btn-sm btn-ghost', text: 'Edit', 'aria-label': `Edit ${m.name}`, onclick: () => openEditor(m) }) : el('button', { type: 'button', class: 'btn btn-sm btn-ghost', text: 'Copy', 'aria-label': `Copy ${m.name} into a new macro`, onclick: () => openEditor({ name: `${m.name} (copy)`.slice(0, 40), source: m.source }) }),
        m.editable ? el('button', { type: 'button', class: 'btn btn-sm btn-ghost', text: 'Delete', 'aria-label': `Delete ${m.name}`, onclick: () => removeMacro(m) }) : null
      )
    );
    row.addEventListener('dragstart', (ev) => {
      ev.dataTransfer.setData(DRAG_TYPE, JSON.stringify({ type: 'macro', id: m.id }));
      ev.dataTransfer.effectAllowed = 'copy';
    });
    return row;
  }
  function removeMacro(m) {
    if (!window.confirm(`Delete the macro “${m.name}”?`)) return;
    socket.request('macros:remove', { id: m.id }).then(() => ui.toast(`Deleted ${m.name}`), fail);
  }

  const fileInput = el('input', { type: 'file', accept: 'application/json,.json', hidden: true, 'aria-label': 'Import macros from a JSON file' });
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (!file) return;
    try {
      if (file.size > 512 * 1024) throw new Error('That file is too large for a macro export');
      const json = JSON.parse(await file.text());
      const list = Array.isArray(json) ? json : json?.macros;
      if (!Array.isArray(list)) throw new Error('No macros in that file');
      const res = await socket.request('macros:import', { macros: list.map((m) => ({ name: m?.name, source: m?.source, shared: !!m?.shared })) });
      ui.toast(`Imported ${res.added} macro${res.added === 1 ? '' : 's'}${res.skipped.length ? `, skipped ${res.skipped.length} (${res.skipped[0].name}: ${res.skipped[0].error})` : ''}`, { type: res.skipped.length ? 'warn' : 'info' });
    } catch (err) {
      fail(err);
    }
  });
  function exportMine() {
    const mine = macros.filter((m) => m.mine).map((m) => ({ name: m.name, source: m.source, shared: m.shared }));
    if (!mine.length) return ui.toast('You have no macros to export yet');
    const blob = new Blob([JSON.stringify({ format: 'rollhaven-macros', version: 1, macros: mine }, null, 2)], { type: 'application/json' });
    const a = el('a', { href: URL.createObjectURL(blob), download: 'rollhaven-macros.json' });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  function renderLibrary() {
    ui.clear(libBox);
    const mine = macros.filter((m) => m.mine);
    const shared = macros.filter((m) => !m.mine);
    libBox.append(
      el(
        'div',
        { class: 'mc-lib-actions' },
        el('button', { type: 'button', class: 'btn btn-sm btn-secondary', text: '+ New macro', onclick: () => openEditor(null) }),
        el('button', { type: 'button', class: 'btn btn-sm btn-ghost', text: 'Import…', onclick: () => fileInput.click() }),
        el('button', { type: 'button', class: 'btn btn-sm btn-ghost', text: 'Export mine', onclick: exportMine }),
        fileInput
      ),
      el('h4', { class: 'mc-sub', text: `My macros (${mine.length})` }),
      mine.length ? el('ul', { class: 'mc-list' }, mine.map(macroRow)) : el('p', { class: 'hint', text: 'No macros yet. Make one, then drag it onto the bar at the bottom of the map (or use “Pin to”).' }),
      el('h4', { class: 'mc-sub', text: `Shared with the table (${shared.length})` }),
      shared.length ? el('ul', { class: 'mc-list' }, shared.map(macroRow)) : el('p', { class: 'hint', text: ctx.isGM() ? 'Tick “Share with the table” in the editor to give every player a macro.' : 'Macros the GM or other players share show up here.' })
    );
  }

  // Editor
  let editing_ = null; // macro being edited (null = new)
  const nameIn = el('input', { class: 'input', id: 'mc-name', type: 'text', maxlength: '40', autocomplete: 'off', placeholder: 'Longsword attack' });
  const srcIn = el('textarea', {
    class: 'input mc-source',
    id: 'mc-source',
    rows: '7',
    spellcheck: 'false',
    maxlength: String(LIMITS.sourceChars),
    placeholder: '/r 1d20+@str_mod+@prof # Longsword\nif roll >= @target.ac then /r 1d8+@str_mod # Damage',
    'aria-describedby': 'mc-status',
  });
  const sharedIn = el('input', { type: 'checkbox', id: 'mc-shared' });
  const status = el('p', { class: 'mc-status', id: 'mc-status', role: 'status' });
  const saveBtn = el('button', { type: 'button', class: 'btn btn-sm btn-primary', text: 'Save' });
  const testBtn = el('button', { type: 'button', class: 'btn btn-sm btn-secondary', text: 'Test run', title: 'Run what is in the editor now (it really rolls)' });
  const cancelBtn = el('button', { type: 'button', class: 'btn btn-sm btn-ghost', text: 'Clear' });
  editBox.append(
    el('label', { class: 'mc-field', for: 'mc-name' }, el('span', { text: 'Name' }), nameIn),
    el('label', { class: 'mc-field', for: 'mc-source' }, el('span', { text: 'Macro' }), srcIn),
    status,
    el('label', { class: 'mc-check', for: 'mc-shared' }, sharedIn, el('span', { text: 'Share with the table (everyone can run it as themselves)' })),
    el('div', { class: 'mc-lib-actions' }, saveBtn, testBtn, cancelBtn)
  );
  let checkTimer = 0;
  function liveCheck() {
    clearTimeout(checkTimer);
    checkTimer = setTimeout(() => {
      const src = srcIn.value;
      if (!src.trim()) {
        status.textContent = '';
        status.dataset.state = '';
        return;
      }
      const err = checkMacro(src);
      const prompts = err ? [] : promptsOf(src);
      status.dataset.state = err ? 'error' : 'ok';
      status.textContent = err ? err.message : `Looks good${prompts.length ? ` · asks: ${prompts.map((p) => p.label).join(', ')}` : ''}`;
    }, 200);
  }
  srcIn.addEventListener('input', liveCheck);
  function openEditor(m) {
    editing_ = m?.id ? m : null;
    nameIn.value = m?.name ?? '';
    srcIn.value = m?.source ?? '';
    sharedIn.checked = !!m?.shared;
    sharedIn.disabled = !!(m?.id && !m.mine && !ctx.isGM());
    saveBtn.textContent = editing_ ? 'Save changes' : 'Save';
    liveCheck();
    ui.activate('macros');
    setTimeout(() => (m ? srcIn : nameIn).focus(), 0);
  }
  saveBtn.addEventListener('click', () => {
    const err = checkMacro(srcIn.value);
    if (err) return fail(new Error(err.message));
    socket
      .request('macros:save', { id: editing_?.id, name: nameIn.value, source: srcIn.value, shared: sharedIn.checked })
      .then(({ macro }) => {
        ui.toast(`Saved ${macro.name}`);
        editing_ = macro;
        saveBtn.textContent = 'Save changes';
      }, fail);
  });
  testBtn.addEventListener('click', () => {
    const err = checkMacro(srcIn.value);
    if (err) return fail(new Error(err.message));
    execute({ source: srcIn.value }, nameIn.value.trim() || 'Test', srcIn.value);
  });
  cancelBtn.addEventListener('click', () => openEditor(null));

  // Help
  const ex = (code, text) => el('li', {}, el('code', { text: code }), ' ', text);
  helpBox.append(
    el('p', { class: 'hint', text: 'One command per line. Macros run on the server as you, with the same rules as clicking: no scripts, at most 8 rolls or messages per run.' }),
    el(
      'ul',
      { class: 'mc-help' },
      ex('/r 1d20+@str_mod+@prof # Attack', 'roll (also /gmroll, /broll, /sroll, /w gm …, /me …, plain text)'),
      ex('@sheet.attacks["Longsword"]', 'attack with a sheet attack (a combat card when you have targets)'),
      ex('/attack Longsword adv', 'combat attack from your token at your targets'),
      ex('/save DEX 15 2d6 fire half', 'saving throw for your targets'),
      ex('/check stealth · /st dex', 'skill or ability check · saving throw from your sheet'),
      ex('/cast Fire Bolt · /cast Cure Wounds level 2', 'cast from your sheet'),
      ex('?{Bonus|0} · ?{Mode|1d20|2d20kh1}', 'ask when run (a text box, or a choice)'),
      ex('[[1d6+2]]', 'inline roll: its total goes into the line'),
      ex('let dmg = [[2d6]] + @str_mod', 'a variable, used as $dmg'),
      ex('if roll >= @target.ac then /r 1d8 else /me misses', 'conditions: roll, nat, crit, hit are the last roll'),
      ex('if nat == 20 … else if … else … end', 'block form over several lines'),
      ex('/macro Other', 'run another macro'),
      ex('@prof @level @ac @hp @spell_dc @spell_atk @str … @cha_mod @dex_save @stealth', 'sheet values (your sheet, or the selected token’s)'),
      ex('@target.name @target.ac', 'your first target (its AC only if you know it, else “?”)'),
      ex('\\@ \\[ \\? \\$', 'a literal @ [ ? $')
    )
  );

  // ---------------------------------------------------------------- sheet box: drag attacks / spells
  (ctx.state.sheetPanels ??= []).push({
    id: 'macros',
    render(view) {
      const list = el('ul', { class: 'mc-sheet-list' });
      const node = el('div', { class: 'sh-box mc-sheet-box' }, el('div', { class: 'sh-box-head' }, el('h4', { class: 'sh-box-title', text: 'Quick-roll bar' })), el('p', { class: 'hint mc-sheet-hint', text: 'Drag onto the bar on the map, or pin to a slot.' }), list);
      const chip = (type, row) => {
        const slot = { type, sheetId: view.sheetId(), ref: row.id, label: String(row.name ?? '').slice(0, 40) };
        const li = el(
          'li',
          { class: 'mc-chip', draggable: 'true' },
          el('span', { class: 'mc-chip-name', text: `${type === 'spell' ? '✦ ' : '⚔ '}${row.name}` }),
          pinSelect((i) => setSlot(i, slot), `Pin ${row.name} to a hotbar slot`)
        );
        li.addEventListener('dragstart', (ev) => {
          ev.dataTransfer.setData(DRAG_TYPE, JSON.stringify(slot));
          ev.dataTransfer.effectAllowed = 'copy';
        });
        return li;
      };
      let sig = '';
      return {
        node,
        refresh() {
          const d = view.data();
          const editable = view.editable();
          node.hidden = !editable;
          const attacks = d?.attacks ?? [];
          const spells = (d?.spells ?? []).filter((s) => s.srd || s.attack || s.roll || s.level > 0);
          const next = JSON.stringify([editable, attacks.map((a) => [a.id, a.name]), spells.map((s) => [s.id, s.name]), hotbar.map(slotLabel)]);
          if (next === sig) return;
          sig = next;
          ui.clear(list);
          list.append(...attacks.map((a) => chip('attack', a)), ...spells.map((s) => chip('spell', s)));
          if (!attacks.length && !spells.length) list.append(el('li', { class: 'hint', text: 'Add attacks or spells to pin them.' }));
        },
      };
    },
  });

  renderBar();
  renderLibrary();
}
