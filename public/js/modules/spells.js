// SRD spell compendium (Sheets v3): a searchable spell browser, the cast
// dialog (slot / upcast, ritual, attack or save through combat, concentration)
// and the 'spell' chat card. Server side: server/modules/spells.
//
// Hooks: ctx.state.spells = {
//   list() -> Promise<summary[]>, get(id) -> Promise<record>,
//   browse({ sheetId?, spellId? }) open the browser (optionally for a sheet / on a spell),
//   cast(sheetId, rowId)           open the cast dialog for a spell on a sheet,
//   endConcentration(sheetId) }
// Keyboard: B opens the browser (ui.shortcut 'spells-browse'); Ctrl+K "Spell browser".

import { SCHOOLS, SPELL_CLASSES, slotChoices, planCast, levelLabel, ordinal } from './spells-rules.js';
import { abilityMod, spellStatsFor } from './sheets-rules.js';
import { spellRow } from './sheets-build.js';
import { floatWindow, paragraphs } from './sheets-ui.js';

/** Element.append, but flattening arrays and skipping null / false (native append prints them). */
const put = (node, ...kids) => {
  for (const k of kids.flat(Infinity)) if (k !== null && k !== undefined && k !== false) node.append(k);
  return node;
};

const ABL = { str: 'Strength', dex: 'Dexterity', con: 'Constitution', int: 'Intelligence', wis: 'Wisdom', cha: 'Charisma' };
const LEVELS = ['Cantrip', '1st', '2nd', '3rd', '4th', '5th', '6th', '7th', '8th', '9th'];

export function init(ctx) {
  const { el, ui, socket, bus } = ctx;
  ui.stylesheet('/css/modules/spells.css');

  let listP = null;
  let attribution = '';
  const records = new Map();
  let combat = { settings: {}, targets: [] };
  socket.on('combat:state', (s) => (combat = s ?? combat));

  function list() {
    listP ??= socket.request('spells:list', {}).then((r) => {
      attribution = r.attribution;
      return r.spells;
    });
    listP.catch(() => (listP = null));
    return listP;
  }
  async function get(id) {
    if (records.has(id)) return records.get(id);
    const { spell } = await socket.request('spells:get', { id });
    records.set(id, spell);
    return spell;
  }
  const sheets = () => ctx.state.sheets;
  const editableSheets = () => (sheets()?.list() ?? []).filter((s) => sheets().canEdit(s.id)).sort((a, b) => a.name.localeCompare(b.name));

  // ------------------------------------------------------------ browser
  let browser = null;
  async function browse({ sheetId = null, spellId = null } = {}) {
    if (browser && !browser.w.closed) {
      browser.w.focus();
      if (sheetId) browser.setSheet(sheetId);
      if (spellId) browser.show(spellId);
      return;
    }
    let all;
    try {
      all = await list();
    } catch (err) {
      return void ui.toast(err.message, { type: 'error' });
    }
    let offList = null;
    const w = floatWindow(ctx, { title: 'Spells (SRD 5.1)', cls: 'spw', width: 980, label: 'Spell browser', onClose: () => offList?.() });
    const q = el('input', { type: 'search', class: 'sh-in spw-q', placeholder: 'Search spells (name or text)…', 'aria-label': 'Search spells' });
    const level = el('select', { class: 'sh-in', 'aria-label': 'Spell level' }, el('option', { value: '', text: 'Any level' }), LEVELS.map((l, i) => el('option', { value: String(i), text: i ? `${l} level` : 'Cantrip' })));
    const cls = el('select', { class: 'sh-in', 'aria-label': 'Class list' }, el('option', { value: '', text: 'Any class' }), SPELL_CLASSES.map((c) => el('option', { value: c, text: c })));
    const school = el('select', { class: 'sh-in', 'aria-label': 'School' }, el('option', { value: '', text: 'Any school' }), SCHOOLS.map((c) => el('option', { value: c, text: c })));
    const ritual = el('input', { type: 'checkbox', class: 'sh-check' });
    const conc = el('input', { type: 'checkbox', class: 'sh-check' });
    const sheetSel = el('select', { class: 'sh-in spw-sheet', 'aria-label': 'Add spells to' });
    const fillSheets = () => {
      const cur = sheetSel.value;
      put(ui.clear(sheetSel), el('option', { value: '', text: 'Add to: (pick a sheet)' }), editableSheets().map((s) => el('option', { value: s.id, text: `Add to: ${s.name}` })));
      sheetSel.value = editableSheets().some((s) => s.id === cur) ? cur : '';
    };
    fillSheets();
    const count = el('span', { class: 'spw-count' });
    const results = el('ul', { class: 'spw-list', role: 'listbox', 'aria-label': 'Spells' });
    const detail = el('div', { class: 'spw-detail', 'aria-live': 'polite' }, el('p', { class: 'empty-note', text: 'Pick a spell to read it.' }));
    const filters = el(
      'div',
      { class: 'spw-filters' },
      q,
      level,
      cls,
      school,
      el('label', { class: 'sh-checkline' }, ritual, el('span', { text: 'Ritual' })),
      el('label', { class: 'sh-checkline' }, conc, el('span', { text: 'Concentration' })),
      sheetSel
    );
    put(w.body, filters, el('div', { class: 'spw-split' }, el('div', { class: 'spw-left' }, count, results), detail), el('p', { class: 'sh-srd', text: attribution }));

    let current = null;
    const textIndex = new Map(); // id -> lowercased description, filled as records load
    const onSheet = (sheetId) => {
      const doc = sheetId ? docCache.get(sheetId) : null;
      return new Set((doc?.data.spells ?? []).map((s) => s.srd).filter(Boolean));
    };
    const docCache = new Map();
    async function loadDoc(id) {
      if (!id) return;
      try {
        docCache.set(id, await sheets().get(id));
      } catch {
        /* gone */
      }
    }
    function render() {
      const needle = q.value.trim().toLowerCase();
      const have = onSheet(sheetSel.value);
      const shown = all.filter(
        (s) =>
          (!needle || s.name.toLowerCase().includes(needle) || textIndex.get(s.id)?.includes(needle)) &&
          (level.value === '' || s.level === Number(level.value)) &&
          (!cls.value || s.classes.includes(cls.value)) &&
          (!school.value || s.school === school.value) &&
          (!ritual.checked || s.ritual) &&
          (!conc.checked || s.concentration)
      );
      count.textContent = `${shown.length} of ${all.length} spells`;
      put(ui.clear(results), 
        shown.slice(0, 400).map((s) => {
          const add = el('button', { type: 'button', class: 'btn btn-sm btn-secondary spw-add', text: have.has(s.id) ? '✓' : '+', title: have.has(s.id) ? 'On the sheet' : 'Add to the sheet', disabled: !sheetSel.value || have.has(s.id), 'aria-label': `Add ${s.name}` });
          add.addEventListener('click', (ev) => {
            ev.stopPropagation();
            addToSheet(sheetSel.value, s);
          });
          const li = el(
            'li',
            { class: `spw-row${current === s.id ? ' active' : ''}`, role: 'option', tabindex: '0', 'aria-selected': String(current === s.id), dataset: { id: s.id } },
            el('span', { class: 'spw-lvl', text: s.level ? String(s.level) : 'C', title: levelLabel(s.level) }),
            el('span', { class: 'spw-name' }, s.name, s.ritual ? el('span', { class: 'spw-tag', text: 'R', title: 'Ritual' }) : null, s.concentration ? el('span', { class: 'spw-tag', text: 'C', title: 'Concentration' }) : null),
            el('span', { class: 'spw-sub', text: `${s.school} · ${s.castingTime.replace(/, which.*$/, '')}` }),
            add
          );
          li.addEventListener('click', () => show(s.id));
          li.addEventListener('keydown', (ev) => ev.key === 'Enter' && show(s.id));
          return li;
        })
      );
    }
    async function addToSheet(sheetId, s) {
      if (!sheetId) return ui.toast('Pick a sheet to add spells to', { type: 'error' });
      const doc = docCache.get(sheetId) ?? (await sheets().get(sheetId));
      if (doc.data.spells.some((x) => x.srd === s.id)) return ui.toast(`${s.name} is already on ${doc.data.name}`);
      sheets().update(sheetId, [{ op: 'add', path: ['spells'], item: spellRow(s, { prepared: true }) }]);
      ui.toast(`${s.name} added to ${doc.data.name}`, { type: 'success' });
      setTimeout(render, 50);
    }
    async function show(id) {
      current = id;
      for (const li of results.children) {
        li.classList.toggle('active', li.dataset.id === id);
        li.setAttribute('aria-selected', String(li.dataset.id === id));
      }
      let s;
      try {
        s = await get(id);
      } catch (err) {
        return void ui.toast(err.message, { type: 'error' });
      }
      textIndex.set(id, [...s.desc, ...s.higher].join(' ').toLowerCase());
      const comp = ['v', 's', 'm'].filter((k) => s.components[k]).map((k) => k.toUpperCase()).join(', ') + (s.components.m ? ` (${s.components.material})` : '');
      const meta = [
        ['Casting time', s.castingTime],
        ['Range', s.range],
        ['Components', comp],
        ['Duration', s.duration],
        ['Classes', s.classes.join(', ')],
      ];
      const mech = [
        s.attack ? `${s.attack === 'ranged' ? 'Ranged' : 'Melee'} spell attack` : '',
        s.save ? `${ABL[s.save.ability]} save${s.save.onSuccess === 'half' ? ' (half on success)' : ''}` : '',
        s.damage.length ? `Damage: ${s.damage.map((d) => `${Object.values(d.dice)[0]} ${d.type}`).join(' + ')}` : '',
        s.heal ? `Healing: ${Object.values(s.heal.dice)[0]}${s.heal.mod ? ' + mod' : ''}` : '',
        s.area ? `Area: ${s.area.size}-ft ${s.area.type}` : '',
      ].filter(Boolean);
      const sheetId = sheetSel.value;
      const have = onSheet(sheetId).has(id);
      const addBtn = el('button', { type: 'button', class: 'btn btn-sm btn-primary', text: have ? 'On the sheet' : 'Add to sheet', disabled: !sheetId || have, onclick: () => addToSheet(sheetId, s).then(() => show(id)) });
      put(ui.clear(detail), 
        el('h3', { class: 'spw-title', text: s.name }),
        el('p', { class: 'spw-kind', text: `${s.level ? `${ordinal(s.level)}-level ${s.school.toLowerCase()}` : `${s.school} cantrip`}${s.ritual ? ' (ritual)' : ''}` }),
        el('dl', { class: 'spw-meta' }, meta.map(([k, v]) => [el('dt', { text: k }), el('dd', { text: v })])),
        mech.length ? el('p', { class: 'spw-mech' }, mech.map((m) => el('span', { class: 'spw-chip', text: m }))) : null,
        el('div', { class: 'spw-desc' }, paragraphs(el, s.desc), s.higher.length ? paragraphs(el, s.higher.map((p) => (/^At Higher Levels/.test(p) ? p : `At Higher Levels. ${p}`))) : null),
        el('div', { class: 'spw-actions' }, addBtn)
      );
    }
    let t = 0;
    q.addEventListener('input', () => {
      clearTimeout(t);
      t = setTimeout(render, 80);
    });
    for (const c of [level, cls, school, ritual, conc]) c.addEventListener('change', render);
    sheetSel.addEventListener('change', async () => {
      await loadDoc(sheetSel.value);
      // Default the class filter to the sheet's class.
      const s = sheets()?.summary(sheetSel.value);
      const c = SPELL_CLASSES.find((x) => x.toLowerCase() === String(s?.cls ?? '').toLowerCase());
      if (c && !cls.value) cls.value = c;
      render();
      if (current) show(current);
    });
    offList = bus.on('sheets:list', () => !w.closed && fillSheets());
    browser = {
      w,
      setSheet: async (id) => {
        fillSheets();
        sheetSel.value = id;
        sheetSel.dispatchEvent(new Event('change'));
      },
      show,
    };
    if (sheetId) await browser.setSheet(sheetId);
    else render();
    if (spellId) show(spellId);
    q.focus();
  }

  // -------------------------------------------------------- cast dialog
  async function cast(sheetId, rowId) {
    let doc;
    try {
      doc = await sheets().get(sheetId);
    } catch (err) {
      return void ui.toast(err.message, { type: 'error' });
    }
    await sheets().flush?.(sheetId);
    const d = doc.data;
    const row = d.spells.find((s) => s.id === rowId);
    if (!row) return;
    let spell = null;
    try {
      const all = await list();
      const sum = all.find((s) => s.id === row.srd) ?? all.find((s) => s.name.toLowerCase() === row.name.toLowerCase());
      if (sum) spell = await get(sum.id);
    } catch {
      /* custom spell */
    }
    const level = spell?.level ?? row.level;
    const choices = slotChoices(d, level);
    const x = sheets().derive(d);
    const w = floatWindow(ctx, { title: `Cast ${spell?.name ?? row.name}`, cls: 'spw-cast', width: 460, height: 560, label: 'Cast a spell' });
    const ritualBox = el('input', { type: 'checkbox', class: 'sh-check' });
    const slotList = el('div', { class: 'spc-slots', role: 'radiogroup', 'aria-label': 'Spell slot' });
    let slot = (choices.find((c) => c.left > 0 && c.level === level) ?? choices.find((c) => c.left > 0))?.key ?? null;
    const preview = el('div', { class: 'spc-preview' });
    const warn = el('p', { class: 'spc-warn', hidden: true });
    const mode = el('select', { class: 'sh-in', 'aria-label': 'Roll mode' }, el('option', { value: 'normal', text: 'Normal' }), el('option', { value: 'adv', text: 'Advantage' }), el('option', { value: 'dis', text: 'Disadvantage' }));
    const useCombat = el('input', { type: 'checkbox', class: 'sh-check' });
    const tokenIds = ctx.state.sheetLinks?.tokensOf(sheetId) ?? [];
    const myTargets = () => combat.targets?.find((t) => t.by === ctx.me?.id)?.ids ?? [];
    const combatLine = el('label', { class: 'sh-checkline' }, useCombat, el('span', {}));

    function planNow() {
      try {
        const st = spellStatsFor(d, { source: row?.source ?? '', classes: spell?.classes ?? null }, x); // F-068: per-class ability
        return planCast(d, spell, row, { slot, ritual: ritualBox.checked, spellMod: st?.mod ?? 0, spellAttack: st?.attack ?? 0, spellDC: st?.dc ?? 10, charLevel: d.level });
      } catch (err) {
        return { error: err.message };
      }
    }
    function paint() {
      ui.clear(slotList);
      if (level === 0) put(slotList, el('p', { class: 'hint', text: 'Cantrip: no slot needed.' }));
      else if (!choices.length) put(slotList, el('p', { class: 'spc-warn', text: `No ${ordinal(level)}-level or higher slots on this sheet.` }));
      for (const c of choices) {
        const r = el('input', { type: 'radio', name: `spc-${rowId}`, value: c.key, checked: slot === c.key, disabled: c.left <= 0 || ritualBox.checked });
        r.addEventListener('change', () => {
          slot = c.key;
          paint();
        });
        put(slotList, el('label', { class: `spc-slot${c.left <= 0 ? ' empty' : ''}` }, r, el('span', { text: c.label }), el('small', { text: `${c.left} left${c.level > level ? ' · upcast' : ''}` })));
      }
      const plan = planNow();
      ui.clear(preview);
      if (plan.error) put(preview, el('p', { class: 'spc-warn', text: plan.error }));
      else {
        const bits = [
          plan.slotLabel,
          plan.attack ? `Spell attack ${plan.attack.toHit >= 0 ? '+' : ''}${plan.attack.toHit}` : '',
          plan.save ? `DC ${plan.save.dc} ${ABL[plan.save.ability]} save${plan.save.half ? ', half on success' : ''}` : '',
          plan.damage ? `Damage ${plan.damage} ${plan.damageType}` : '',
          plan.heal ? `Healing ${plan.heal}` : '',
          plan.concentration ? 'Concentration' : '',
        ].filter(Boolean);
        put(preview, el('ul', { class: 'spc-bits' }, bits.map((b) => el('li', { text: b }))));
      }
      warn.hidden = !(spell?.concentration ?? row.concentration) || !d.concentration;
      warn.textContent = `Casting this ends your concentration on ${d.concentration}.`;
      const canCombat = !!(plan.attack || plan.save) && combat.settings?.enabled !== false && (plan.attack ? tokenIds.length > 0 && myTargets().length > 0 : myTargets().length > 0);
      combatLine.hidden = !(plan.attack || plan.save);
      useCombat.disabled = !canCombat;
      if (!canCombat) useCombat.checked = false;
      combatLine.lastChild.textContent = canCombat
        ? `Roll against my ${myTargets().length} target${myTargets().length === 1 ? '' : 's'} (combat card)`
        : plan.attack && !tokenIds.length
          ? 'Combat targets: place a token linked to this sheet first'
          : 'Combat targets: target tokens first (X on the map)';
      castBtn.disabled = !!plan.error;
    }
    useCombat.checked = true;
    ritualBox.addEventListener('change', paint);
    const castBtn = el('button', { type: 'button', class: 'btn btn-primary', text: 'Cast' });
    // F-068: extra cast options from other modules (sorcerer Metamagic): { node, payload() } | null.
    const extra = ctx.state.castOptions?.(sheetId, { spell, row, data: d }) ?? null;
    castBtn.addEventListener('click', async () => {
      castBtn.disabled = true;
      try {
        await sheets().flush?.(sheetId);
        const res = await socket.request('spells:cast', {
          sheetId,
          rowId,
          slot: level === 0 || ritualBox.checked ? null : slot,
          ritual: ritualBox.checked,
          combat: useCombat.checked && !useCombat.disabled,
          tokenId: tokenIds[0] ?? undefined,
          targetIds: useCombat.checked ? myTargets() : undefined,
          mode: mode.value,
          visibility: ctx.state.rollVisibility ?? 'public',
          ...(extra?.payload?.() ?? {}),
        });
        ui.toast(`${spell?.name ?? row.name} cast${res.slotLabel && level ? ` · ${res.slotLabel}` : ''}`, { type: 'success' });
        w.close();
      } catch (err) {
        ui.toast(err.message, { type: 'error' });
        castBtn.disabled = false;
      }
    });
    put(w.body, 
      el('p', { class: 'spc-kind', text: spell ? `${levelLabel(spell.level)} ${spell.school.toLowerCase()} · ${spell.castingTime} · ${spell.range} · ${spell.duration}` : row.notes || levelLabel(row.level) }),
      level > 0 ? el('h4', { class: 'sh-box-title', text: 'Slot' }) : null,
      slotList,
      (spell?.ritual ?? row.ritual) && level > 0 ? el('label', { class: 'sh-checkline' }, ritualBox, el('span', { text: 'Cast as a ritual (no slot, takes 10 minutes longer)' })) : null,
      el('h4', { class: 'sh-box-title', text: 'Effect' }),
      preview,
      warn,
      combatLine,
      spell?.attack || row.attack ? el('label', { class: 'sh-mini spc-mode' }, 'Attack roll ', mode) : null,
      extra?.node ?? null,
      spell && spell.level > 0 && spell.higher.length ? el('details', { class: 'spc-higher' }, el('summary', { text: 'At higher levels' }), paragraphs(el, spell.higher)) : null
    );
    w.foot.hidden = false;
    put(w.foot, el('button', { type: 'button', class: 'btn btn-ghost', text: 'Cancel', onclick: () => w.close() }), castBtn);
    paint();
    castBtn.focus();
  }

  async function endConcentration(sheetId) {
    try {
      await sheets().flush?.(sheetId);
      await socket.request('spells:concentration', { sheetId, spell: null });
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    }
  }

  // ------------------------------------------------------- chat card
  const rollText = (r) => el('span', { class: 'spk-roll', title: r.text ?? '', text: String(r.total) });
  ctx.state.chatCards ??= {};
  ctx.state.chatCards.spell = (msg) => {
    const c = msg.card;
    const lines = [];
    if (c.attack) lines.push(el('div', { class: 'spk-line' }, 'Spell attack ', rollText(c.attack.roll), c.attack.roll.crit === 'success' ? el('strong', { class: 'spk-crit', text: ' critical!' }) : null, c.attack.note ? el('span', { class: 'hint', text: ` (${c.attack.note})` }) : null));
    if (c.save) lines.push(el('div', { class: 'spk-line', text: `DC ${c.save.dc} ${ABL[c.save.ability] ?? c.save.ability} save${c.save.half ? ' · half on a success' : ''}` }));
    if (c.damage) lines.push(el('div', { class: 'spk-line' }, 'Damage ', rollText(c.damage), ` ${c.damageType}`));
    if (c.heal) lines.push(el('div', { class: 'spk-line' }, 'Healing ', rollText(c.heal)));
    if (c.combat) lines.push(el('div', { class: 'spk-line hint', text: 'Targets and rolls on the combat card.' }));
    for (const f of c.features ?? []) lines.push(el('div', { class: 'spk-line hint', text: f })); // F-068 metamagic / invocations
    const tags = [c.slot && c.spell.level ? c.slot : '', c.concentration ? 'Concentration' : '', c.ritual ? 'Ritual' : ''].filter(Boolean);
    return el(
      'div',
      { class: 'spk' },
      el(
        'div',
        { class: 'spk-head' },
        el('strong', { text: c.caster }),
        ' casts ',
        el('button', { type: 'button', class: 'spk-name', text: c.spell.name, title: 'Read the spell', onclick: () => c.spell.id && browse({ spellId: c.spell.id }) }),
        c.castLevel > c.spell.level && c.spell.level ? ` at ${ordinal(c.castLevel)} level` : ''
      ),
      tags.length ? el('div', { class: 'spk-tags' }, tags.map((t) => el('span', { class: 'spw-chip', text: t }))) : null,
      c.dropped ? el('div', { class: 'spk-line hint', text: `Ends concentration on ${c.dropped}.` }) : null,
      ...lines,
      c.summary ? el('details', { class: 'spk-more' }, el('summary', { text: [c.castingTime, c.range, c.duration].filter(Boolean).join(' · ') || 'Details' }), el('p', { text: c.summary })) : null
    );
  };

  // ----------------------------------------------------- registration
  ui.command?.({ id: 'spells-browse', label: 'Spell browser (SRD spells)', keywords: 'spells compendium magic cast fireball cantrip', run: () => browse(), keys: 'B' });
  ui.shortcut?.({ id: 'spells-browse', keys: 'B', label: 'Open the spell browser', order: 45 });
  window.addEventListener(
    'keydown',
    (ev) => {
      if (!ctx.keys.isBoardShortcutAllowed(ev)) return;
      if (ev.key !== 'b' && ev.key !== 'B') return;
      if (ev.ctrlKey || ev.metaKey || ev.altKey || ev.shiftKey) return;
      ev.preventDefault();
      browse();
    },
    { capture: true }
  );

  ctx.state.spells = { list, get, browse, cast, endConcentration, abilityMod };
}
