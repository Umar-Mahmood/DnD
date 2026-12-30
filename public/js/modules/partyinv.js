// Shared party inventory & loot (F-049): the "Party" tab.
//
// Sections: coin purse (deposit/withdraw from your sheet, GM split, exchange),
// party stash (items with SRD rules text), pending loot (GM drops pasted or
// generated loot; players claim; fair-split helper), the party (each
// character's load against SRD carrying capacity, with their inventory to drag
// back), the transaction log (GM undo) and GM settings.
//
// Drag an item from the stash or the loot pile onto a character in the Party
// section, onto a sheet card in the Sheets tab or onto an open sheet window to
// move it to that sheet; drag a sheet's item onto the stash to put it back.
// The server checks every move (permissions, quantities, the sheet's schema),
// so a stale drag fails with a message instead of duplicating anything.
//
// Hooks: ctx.state.chatCards.partyinv renders the claim/loot chat cards.

import {
  COINS, COIN_NAMES, coinValueCp, coinWeight, formatCoins, formatGp, fairSplitItems, STATUS_TEXT, emptyCoins,
} from './partyinv-logic.js';
import { GENERATORS } from './generators-core.js';

const ITEM_MIME = 'application/x-rollhaven-partyitem';
const SHEET_ITEM_MIME = 'application/x-rollhaven-sheetitem';
const SRD_NOTE = 'Rules text: SRD 5.1 by Wizards of the Coast LLC, CC BY 4.0.';

export function init(ctx) {
  const { el, ui, socket, bus } = ctx;
  const gm = ctx.isGM();
  const spectator = !!ctx.isSpectator?.();
  ui.stylesheet('/css/modules/partyinv.css');
  ui.tab('party', { label: 'Party', order: 27, icon: '⚖' });

  let st = { gm, settings: {}, items: [], pending: [], coins: emptyCoins(), pendingCoins: emptyCoins(), log: [], party: [] };
  const expanded = new Set(); // sheet ids whose inventory is shown
  let splitPreview = null; // { shares, totals, sheetIds }

  const purseBody = ui.section('party', { id: 'pinv-purse', order: 10, title: 'Party purse' });
  const stashBody = ui.section('party', { id: 'pinv-stash', order: 20, title: 'Party stash' });
  const lootBody = ui.section('party', { id: 'pinv-loot', order: 30, title: 'Pending loot' });
  const partyBody = ui.section('party', { id: 'pinv-party', order: 40, title: 'The party' });
  const logBody = ui.section('party', { id: 'pinv-log', order: 50, title: 'Transactions' });
  const settingsBody = gm ? ui.section('party', { id: 'pinv-settings', order: 60, title: 'Settings' }) : null;

  const call = async (event, data, okMsg) => {
    try {
      const res = await socket.request(event, data);
      if (okMsg) ui.toast(okMsg, { type: 'success' });
      return res;
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
      return null;
    }
  };
  const may = (perm) => !spectator && (gm || !!st.settings[perm]);
  const mySheets = () => st.party.filter((p) => p.canEdit);
  const num = (v) => (Number.isFinite(v) ? Number(v).toLocaleString('en-US', { maximumFractionDigits: 2 }) : '—');

  // ----------------------------------------------------------- shared bits
  function sheetSelect(list = mySheets(), { all = false } = {}) {
    const sel = el('select', { class: 'pinv-select', 'aria-label': 'Character' });
    for (const p of list) sel.append(el('option', { value: p.sheetId, text: p.name + (all && p.ownerName ? ` (${p.ownerName})` : '') }));
    const mine = list.find((p) => p.mine);
    if (mine) sel.value = mine.sheetId;
    return sel;
  }
  function coinInputs(prefix) {
    const inputs = {};
    const row = el('div', { class: 'pinv-coin-inputs' });
    for (const k of [...COINS].reverse()) {
      inputs[k] = el('input', { type: 'number', min: '0', step: '1', class: `pinv-coin-in coin-${k}`, placeholder: k, 'aria-label': `${prefix} ${COIN_NAMES[k]}` });
      row.append(inputs[k]);
    }
    const read = (signed = false) => {
      const out = emptyCoins();
      for (const k of COINS) {
        const n = Math.trunc(Number(inputs[k].value) || 0);
        out[k] = signed ? n : Math.max(0, n);
      }
      return out;
    };
    const reset = () => Object.values(inputs).forEach((i) => (i.value = ''));
    return { row, read, reset };
  }
  function coinChips(c) {
    const box = el('div', { class: 'pinv-coins' });
    for (const k of [...COINS].reverse()) box.append(el('span', { class: `pinv-coin coin-${k}${c[k] ? '' : ' zero'}`, title: COIN_NAMES[k] }, el('strong', { text: num(c[k]) }), ` ${k}`));
    return box;
  }
  /** Ask for a quantity (resolves null on cancel). */
  function askQty(max, label) {
    if (max <= 1) return Promise.resolve(1);
    return new Promise((resolve) => {
      const input = el('input', { type: 'number', min: '1', max: String(max), value: String(max), class: 'pinv-qty-in', 'aria-label': 'Quantity' });
      const done = (v) => {
        dlg.close();
        dlg.remove();
        resolve(v);
      };
      const dlg = el(
        'dialog',
        { class: 'pinv-dialog', 'data-no-board-keys': true },
        el('form', {
          method: 'dialog',
          onsubmit: (ev) => {
            ev.preventDefault();
            const n = Math.trunc(Number(input.value));
            done(n >= 1 && n <= max ? n : null);
          },
        },
        el('p', { text: label }),
        el('label', { class: 'pinv-inline' }, 'How many? ', input, ` / ${max}`),
        el('div', { class: 'pinv-actions' },
          el('button', { type: 'submit', class: 'btn btn-sm btn-primary', text: 'Move' }),
          el('button', { type: 'button', class: 'btn btn-sm btn-ghost', 'aria-label': 'Close', text: 'Cancel', onclick: () => done(null) })))
      );
      dlg.addEventListener('cancel', () => done(null));
      document.body.append(dlg);
      dlg.showModal();
      input.select();
    });
  }

  // ----------------------------------------------------------- SRD rules window
  let rulesWin = null;
  async function showRules(query, title) {
    const res = await call('partyinv:srd:get', query);
    if (!res) return;
    rulesWin?.remove();
    const it = res.item;
    const close = () => {
      rulesWin?.remove();
      rulesWin = null;
    };
    rulesWin = el(
      'div',
      { class: 'pinv-rules', role: 'dialog', 'aria-label': `${it.name} rules`, tabindex: '-1', 'data-no-board-keys': true, onkeydown: (ev) => ev.key === 'Escape' && close() },
      el('header', { class: 'pinv-rules-head' },
        el('h3', { text: title || it.name }),
        el('button', { type: 'button', class: 'btn btn-ghost btn-icon btn-sm', 'aria-label': 'Close rules', text: '✕', onclick: close })),
      el('p', { class: 'pinv-rules-meta', text: [it.category, it.rarity, it.weight ? `${it.weight} lb` : null, it.value ? `${it.value} gp` : null, it.section && it.section !== it.name ? `see “${it.section}”` : null].filter(Boolean).join(' · ') }),
      el('div', { class: 'pinv-rules-text' }, (it.text || 'No rules text for this item.').split('\n').map((p) => el('p', { text: p }))),
      el('p', { class: 'pinv-attrib', text: SRD_NOTE })
    );
    rulesWin.addEventListener('pointerdown', () => ui.raise(rulesWin), true);
    document.body.append(rulesWin);
    ui.raise(rulesWin);
    rulesWin.focus();
  }

  // ----------------------------------------------------------- moving things
  async function moveToSheet(pile, id, sheetId) {
    const list = pile === 'pending' ? st.pending : st.items;
    const item = list.find((x) => x.id === id);
    const target = st.party.find((p) => p.sheetId === sheetId);
    if (!item) return ui.toast('That item is no longer there', { type: 'error' });
    const qty = await askQty(item.qty, `${item.name} → ${target?.name ?? 'character'}`);
    if (!qty) return;
    await call('partyinv:take', { pile, id, qty, sheetId });
  }
  async function giveFromSheet(sheetId, itemId) {
    const sheet = await ctx.state.sheets?.get(sheetId).catch(() => null);
    const entry = sheet?.data.inventory.find((i) => i.id === itemId);
    if (!entry) return ui.toast('That item is no longer on the sheet', { type: 'error' });
    const qty = await askQty(entry.qty, `${entry.name} → party stash`);
    if (!qty) return;
    await ctx.state.sheets?.flush?.(sheetId);
    await call('partyinv:give', { sheetId, itemId, qty });
  }
  const dragItem = (pile, item) => (ev) => {
    ev.dataTransfer.setData(ITEM_MIME, JSON.stringify({ pile, id: item.id }));
    ev.dataTransfer.setData('text/plain', item.name);
    ev.dataTransfer.effectAllowed = 'move';
  };
  // Drops onto any sheet target in the page: party cards here, sheet cards in
  // the Sheets tab and open sheet windows (both carry data-sheet-id).
  document.addEventListener('dragover', (ev) => {
    const types = ev.dataTransfer?.types ?? [];
    if (types.includes(ITEM_MIME) && ev.target.closest?.('[data-sheet-id]')) {
      ev.preventDefault();
      ev.dataTransfer.dropEffect = 'move';
    } else if (types.includes(SHEET_ITEM_MIME) && ev.target.closest?.('.pinv-stash-drop')) {
      ev.preventDefault();
      ev.dataTransfer.dropEffect = 'move';
    }
  });
  document.addEventListener('drop', (ev) => {
    const types = ev.dataTransfer?.types ?? [];
    if (types.includes(ITEM_MIME)) {
      const target = ev.target.closest?.('[data-sheet-id]');
      if (!target) return;
      ev.preventDefault();
      ev.stopPropagation();
      let src;
      try {
        src = JSON.parse(ev.dataTransfer.getData(ITEM_MIME));
      } catch {
        return;
      }
      moveToSheet(src.pile, src.id, target.dataset.sheetId);
    } else if (types.includes(SHEET_ITEM_MIME) && ev.target.closest?.('.pinv-stash-drop')) {
      ev.preventDefault();
      let src;
      try {
        src = JSON.parse(ev.dataTransfer.getData(SHEET_ITEM_MIME));
      } catch {
        return;
      }
      giveFromSheet(src.sheetId, src.itemId);
    }
  }, true);

  // ----------------------------------------------------------- purse
  const purseCoins = el('div');
  const purseForm = (() => {
    const box = el('div', { class: 'pinv-form' });
    const coins = coinInputs('Coins');
    const sel = el('select', { class: 'pinv-select', 'aria-label': 'Character' });
    const deposit = el('button', { type: 'button', class: 'btn btn-sm', text: 'Put in', title: 'Move these coins from your sheet into the purse' });
    const withdraw = el('button', { type: 'button', class: 'btn btn-sm', text: 'Take out', title: 'Move these coins from the purse to your sheet' });
    const adjust = gm ? el('button', { type: 'button', class: 'btn btn-sm btn-ghost', text: '± Adjust', title: 'GM: add (or remove, with negative numbers) coins directly' }) : null;
    deposit.onclick = async () => (await call('partyinv:coins', { op: 'deposit', sheetId: sel.value, coins: coins.read() })) && coins.reset();
    withdraw.onclick = async () => (await call('partyinv:coins', { op: 'withdraw', sheetId: sel.value, coins: coins.read() })) && coins.reset();
    if (adjust) adjust.onclick = async () => (await call('partyinv:coins', { op: 'adjust', coins: coins.read(true) })) && coins.reset();
    if (gm) Object.values(coins.row.querySelectorAll('input')).forEach((i) => i.removeAttribute('min'));
    box.append(coins.row, el('div', { class: 'pinv-actions' }, sel, deposit, withdraw, adjust));
    return { box, sel, deposit, withdraw };
  })();
  const exchangeForm = (() => {
    const amount = el('input', { type: 'number', min: '1', class: 'pinv-qty-in', 'aria-label': 'Amount to exchange', placeholder: 'n' });
    const from = el('select', { class: 'pinv-select pinv-sm', 'aria-label': 'From coin' }, COINS.map((k) => el('option', { value: k, text: k })));
    const to = el('select', { class: 'pinv-select pinv-sm', 'aria-label': 'To coin' }, COINS.map((k) => el('option', { value: k, text: k })));
    from.value = 'gp';
    to.value = 'sp';
    const go = el('button', { type: 'button', class: 'btn btn-sm btn-ghost', text: 'Exchange', onclick: () => call('partyinv:coins', { op: 'exchange', from: from.value, to: to.value, amount: Number(amount.value) }) });
    const tidy = el('button', { type: 'button', class: 'btn btn-sm btn-ghost', text: 'Fewest coins', title: 'Exchange the purse into the fewest coins (no electrum)', onclick: () => call('partyinv:coins', { op: 'consolidate' }) });
    return el('div', { class: 'pinv-actions pinv-exchange' }, amount, from, '→', to, go, tidy);
  })();
  const splitBox = el('div', { class: 'pinv-split' });

  function renderSplit(pile) {
    const box = el('div', { class: 'pinv-split-box' });
    const source = pile === 'pending' ? st.pendingCoins : st.coins;
    if (!gm || !st.party.length || !coinValueCp(source)) return box;
    const checks = st.party.map((p) => ({ p, cb: el('input', { type: 'checkbox', class: 'pinv-check', checked: p.online || !st.party.some((x) => x.online) }) }));
    const convert = el('input', { type: 'checkbox', class: 'pinv-check', checked: true });
    const preview = el('span', { class: 'pinv-hint' });
    const update = () => {
      const n = checks.filter((c) => c.cb.checked).length;
      preview.textContent = n ? `≈ ${formatGp(Math.floor(coinValueCp(source) / n))} each` : '';
    };
    checks.forEach((c) => c.cb.addEventListener('change', update));
    update();
    box.append(
      el('div', { class: 'pinv-split-who' }, checks.map(({ p, cb }) => el('label', { class: 'pinv-inline' }, cb, p.name))),
      el('div', { class: 'pinv-actions' },
        el('label', { class: 'pinv-inline', title: 'Break leftover coins into smaller ones so everyone gets the same value' }, convert, 'make change'),
        el('button', {
          type: 'button',
          class: 'btn btn-sm btn-primary',
          text: pile === 'pending' ? 'Split loot coins' : 'Split evenly',
          onclick: () => call('partyinv:split', { pile, sheetIds: checks.filter((c) => c.cb.checked).map((c) => c.p.sheetId), convert: convert.checked }),
        }),
        preview)
    );
    return box;
  }

  function renderPurse() {
    ui.clear(purseCoins);
    purseCoins.append(
      coinChips(st.coins),
      el('p', { class: 'pinv-hint', text: `Worth ${formatGp(coinValueCp(st.coins))} · ${num(coinWeight(st.coins))} lb` })
    );
    const mine = mySheets();
    const sel = purseForm.sel;
    const prev = sel.value;
    ui.clear(sel);
    for (const p of mine) sel.append(el('option', { value: p.sheetId, text: p.name }));
    if (mine.some((p) => p.sheetId === prev)) sel.value = prev;
    else if (mine.find((p) => p.mine)) sel.value = mine.find((p) => p.mine).sheetId;
    purseForm.deposit.disabled = !mine.length || !may('add');
    purseForm.withdraw.disabled = !mine.length || !may('take');
    purseForm.box.hidden = spectator || (!gm && !mine.length);
    exchangeForm.hidden = spectator || !(gm || (st.settings.add && st.settings.take));
    ui.clear(splitBox).append(renderSplit('stash'));
  }
  purseBody.append(purseCoins, purseForm.box, exchangeForm, splitBox);

  // ----------------------------------------------------------- items
  function itemRow(pile, item) {
    const li = el('li', { class: `pinv-item${item.hidden ? ' is-hidden' : ''}${item.unid ? ' is-unid' : ''}`, draggable: spectator ? 'false' : 'true', dataset: { id: item.id } });
    li.addEventListener('dragstart', dragItem(pile, item));
    const meta = [item.weight ? `${num(item.weight)} lb` : null, item.value ? `${num(item.value)} gp` : null].filter(Boolean).join(' · ');
    const name = el('span', { class: 'pinv-name' }, item.name);
    const badges = el('span', { class: 'pinv-badges' },
      gm && item.hidden ? el('span', { class: 'pinv-badge hidden', text: 'hidden', title: 'Players cannot see this item' }) : null,
      item.unid ? el('span', { class: 'pinv-badge unid', text: gm ? `unidentified: “${item.alias || 'Unidentified item'}”` : 'unidentified' }) : null,
      (item.tags ?? []).map((t) => el('span', { class: 'pinv-tag', text: t })));
    const tools = el('span', { class: 'pinv-tools' });
    const mine = mySheets();
    const canTake = mine.length && may(pile === 'pending' ? 'claim' : 'take');
    if (canTake) {
      tools.append(el('button', {
        type: 'button',
        class: 'btn btn-sm',
        text: pile === 'pending' ? 'Claim' : 'Take',
        title: `Move to ${mine.find((p) => p.mine)?.name ?? mine[0].name}${mine.length > 1 ? ' (drag onto a character for another)' : ''}`,
        onclick: () => moveToSheet(pile, item.id, (mine.find((p) => p.mine) ?? mine[0]).sheetId),
      }));
    }
    if (pile === 'pending' && may('claim')) tools.append(el('button', { type: 'button', class: 'btn btn-sm btn-ghost', text: '→ Stash', title: 'Into the party stash', onclick: async () => { const q = await askQty(item.qty, `${item.name} → party stash`); if (q) call('partyinv:move', { pile, id: item.id, qty: q, to: 'stash' }); } }));
    if (item.srd) tools.append(el('button', { type: 'button', class: 'btn btn-sm btn-ghost btn-icon', text: 'ℹ', title: 'SRD rules text', 'aria-label': `Rules for ${item.name}`, onclick: () => showRules({ pile, id: item.id }, item.name) }));
    if (gm || (pile === 'stash' && may('add') && !item.unid)) tools.append(el('button', { type: 'button', class: 'btn btn-sm btn-ghost btn-icon', text: '✎', title: 'Edit', 'aria-label': `Edit ${item.name}`, onclick: () => openEditor(pile, item) }));
    if (gm) {
      tools.append(...[
        el('button', { type: 'button', class: 'btn btn-sm btn-ghost btn-icon', text: item.hidden ? '◌' : '◉', title: item.hidden ? 'Reveal to players' : 'Hide from players', 'aria-label': item.hidden ? 'Reveal' : 'Hide', onclick: () => call('partyinv:edit', { pile, id: item.id, patch: { hidden: !item.hidden } }) }),
        item.unid ? el('button', { type: 'button', class: 'btn btn-sm btn-ghost btn-icon', text: '✓', title: 'Identify (players learn the real name)', 'aria-label': 'Identify', onclick: () => call('partyinv:edit', { pile, id: item.id, patch: { unid: false } }) }) : null,
        pile === 'stash' ? el('button', { type: 'button', class: 'btn btn-sm btn-ghost btn-icon', text: '↩', title: 'Back to the loot pile', 'aria-label': 'Back to loot', onclick: () => call('partyinv:move', { pile, id: item.id, to: 'pending' }) }) : null,
        el('button', { type: 'button', class: 'btn btn-sm btn-ghost btn-icon pinv-del', text: '✕', title: 'Discard', 'aria-label': `Discard ${item.name}`, onclick: async () => { const q = await askQty(item.qty, `Discard ${item.name}`); if (q) call('partyinv:remove', { pile, id: item.id, qty: q }); } })
      ].filter(Boolean));
    }
    li.append(
      el('span', { class: 'pinv-qty', text: `${num(item.qty)}×` }),
      el('div', { class: 'pinv-main' }, el('div', { class: 'pinv-line' }, name, badges), meta || item.notes ? el('div', { class: 'pinv-sub' }, meta, item.notes ? el('span', { class: 'pinv-notes', text: (meta ? ' · ' : '') + item.notes }) : null) : null),
      tools
    );
    return li;
  }
  const totals = (list) => list.reduce((a, i) => ({ qty: a.qty + i.qty, lb: a.lb + i.qty * (i.weight || 0), gp: a.gp + i.qty * (i.value || 0) }), { qty: 0, lb: 0, gp: 0 });

  // Add form (stash for everyone allowed; GM can drop into the loot pile too).
  const addForm = (() => {
    const name = el('input', { type: 'text', class: 'pinv-in', placeholder: 'Item name (type to search the SRD)', maxlength: '80', 'aria-label': 'Item name', autocomplete: 'off', list: 'pinv-srd-list' });
    const list = el('datalist', { id: 'pinv-srd-list' });
    const qty = el('input', { type: 'number', min: '1', value: '1', class: 'pinv-qty-in', 'aria-label': 'Quantity' });
    const weight = el('input', { type: 'number', min: '0', step: '0.01', class: 'pinv-num-in', placeholder: 'lb', 'aria-label': 'Weight (lb each)' });
    const value = el('input', { type: 'number', min: '0', step: '0.01', class: 'pinv-num-in', placeholder: 'gp', 'aria-label': 'Value (gp each)' });
    const tags = el('input', { type: 'text', class: 'pinv-in', placeholder: 'tags, comma separated', maxlength: '120', 'aria-label': 'Tags' });
    const notes = el('input', { type: 'text', class: 'pinv-in', placeholder: 'notes', maxlength: '500', 'aria-label': 'Notes' });
    const hidden = el('input', { type: 'checkbox', class: 'pinv-check' });
    const unid = el('input', { type: 'checkbox', class: 'pinv-check' });
    const alias = el('input', { type: 'text', class: 'pinv-in', placeholder: 'placeholder name, e.g. “Red potion”', maxlength: '80', 'aria-label': 'Placeholder name' });
    const pile = el('select', { class: 'pinv-select pinv-sm', 'aria-label': 'Add to' }, el('option', { value: 'stash', text: 'Stash' }), el('option', { value: 'pending', text: 'Loot pile' }));
    let hits = [];
    let timer = 0;
    let srdKey = null;
    name.addEventListener('input', () => {
      srdKey = hits.find((h) => h.name === name.value)?.key ?? null;
      if (srdKey) {
        const h = hits.find((x) => x.key === srdKey);
        if (!weight.value) weight.value = h.weight || '';
        if (!value.value) value.value = h.value || '';
        return;
      }
      clearTimeout(timer);
      timer = setTimeout(async () => {
        if (name.value.trim().length < 2) return;
        const res = await socket.request('partyinv:srd:search', { q: name.value.trim() }).catch(() => null);
        hits = res?.results ?? [];
        ui.clear(list).append(...hits.map((h) => el('option', { value: h.name, label: [h.category, h.rarity].filter(Boolean).join(', ') })));
      }, 200);
    });
    const submit = async (ev) => {
      ev.preventDefault();
      if (!name.value.trim()) return name.focus();
      const item = { name: name.value.trim(), qty: Number(qty.value) || 1, weight: weight.value, value: value.value, tags: tags.value, notes: notes.value, srd: srdKey };
      if (gm) Object.assign(item, { hidden: hidden.checked, unid: unid.checked, alias: alias.value });
      if (await call('partyinv:add', { pile: gm ? pile.value : 'stash', item })) {
        for (const i of [name, weight, value, tags, notes, alias]) i.value = '';
        qty.value = '1';
        srdKey = null;
        hidden.checked = unid.checked = false;
      }
    };
    const form = el('form', { class: 'pinv-form pinv-add', onsubmit: submit },
      el('div', { class: 'pinv-actions' }, name, list),
      el('div', { class: 'pinv-actions' }, qty, weight, value, gm ? pile : null, el('button', { type: 'submit', class: 'btn btn-sm btn-primary', text: 'Add' })),
      el('details', { class: 'pinv-more' }, el('summary', { text: 'More' }), tags, notes,
        gm ? el('div', { class: 'pinv-actions' }, el('label', { class: 'pinv-inline' }, hidden, 'hidden'), el('label', { class: 'pinv-inline' }, unid, 'unidentified'), alias) : null));
    return form;
  })();

  const stashList = el('ul', { class: 'pinv-items pinv-stash-drop' });
  const stashFoot = el('p', { class: 'pinv-hint' });
  stashBody.append(stashList, stashFoot, addForm);
  function renderStash() {
    ui.clear(stashList);
    if (!st.items.length) stashList.append(el('li', { class: 'pinv-empty', text: 'The stash is empty. Drag items here from a character below.' }));
    for (const it of st.items) stashList.append(itemRow('stash', it));
    const t = totals(st.items);
    stashFoot.textContent = st.items.length ? `${num(t.qty)} items · ${num(t.lb)} lb${t.gp ? ` · ${formatGp(t.gp * 100)}` : ''}` : '';
    addForm.hidden = spectator || !may('add');
  }

  // ----------------------------------------------------------- pending loot
  const lootList = el('ul', { class: 'pinv-items' });
  const lootCoins = el('div', { class: 'pinv-loot-coins' });
  const lootTools = el('div', { class: 'pinv-loot-tools' });
  const fairBox = el('div', { class: 'pinv-fair' });
  const dropForm = gm
    ? (() => {
        const text = el('textarea', { class: 'pinv-in pinv-paste', rows: '4', maxlength: '8000', placeholder: 'Paste loot, one per line:\n250 gp, 30 sp\n3x Potion of healing\nSilver ewer (25 gp)', 'aria-label': 'Loot text' });
        const hidden = el('input', { type: 'checkbox', class: 'pinv-check' });
        const band = el('select', { class: 'pinv-select pinv-sm', 'aria-label': 'Challenge' }, GENERATORS.loot.options[0].choices.map(([v, l]) => el('option', { value: v, text: l })));
        const mode = el('select', { class: 'pinv-select pinv-sm', 'aria-label': 'Kind' }, GENERATORS.loot.options[1].choices.map(([v, l]) => el('option', { value: v, text: l })));
        band.value = GENERATORS.loot.defaults.band;
        mode.value = GENERATORS.loot.defaults.mode;
        const drop = el('button', { type: 'button', class: 'btn btn-sm btn-primary', text: 'Drop pasted loot', onclick: async () => (await call('partyinv:loot', { text: text.value, hidden: hidden.checked }, 'Loot dropped')) && (text.value = '') });
        const roll = el('button', {
          type: 'button',
          class: 'btn btn-sm',
          text: 'Generate & drop',
          title: 'Roll treasure with the loot generator and drop it here',
          onclick: () => {
            const seed = Math.random().toString(36).slice(2, 10);
            call('partyinv:loot', { recipe: { type: 'loot', seed, opts: { band: band.value, mode: mode.value } }, hidden: hidden.checked }, 'Loot dropped');
          },
        });
        return el('details', { class: 'pinv-more pinv-drop' }, el('summary', { text: 'Drop loot' }), text,
          el('div', { class: 'pinv-actions' }, drop, el('label', { class: 'pinv-inline', title: 'Players see nothing until you reveal items' }, hidden, 'hidden')),
          el('div', { class: 'pinv-actions' }, band, mode, roll));
      })()
    : null;
  lootBody.append(...[lootCoins, lootList, lootTools, fairBox, dropForm].filter(Boolean)); // append(null) would print "null"

  function renderFair() {
    ui.clear(fairBox);
    if (!splitPreview) return;
    const { shares, totals: tot, sheetIds } = splitPreview;
    const nameOf = (id) => st.pending.find((x) => x.id === id)?.name ?? '?';
    fairBox.append(
      el('h4', { class: 'pinv-sub-title', text: 'Fair split (by value)' }),
      el('ul', { class: 'pinv-fair-list' }, shares.map((share, i) => el('li', {}, el('strong', { text: `${st.party.find((p) => p.sheetId === sheetIds[i])?.name ?? '?'} — ${num(tot[i])} gp: ` }), share.map((x) => `${x.qty}× ${nameOf(x.id)}`).join(', ') || 'nothing'))),
      el('div', { class: 'pinv-actions' },
        gm ? el('button', { type: 'button', class: 'btn btn-sm btn-primary', text: 'Hand out', onclick: async () => { const plan = shares.flatMap((s, i) => s.map((x) => ({ ...x, sheetId: sheetIds[i] }))); if (await call('partyinv:distribute', { plan }, 'Loot handed out')) { splitPreview = null; renderFair(); } } }) : null,
        el('button', { type: 'button', class: 'btn btn-sm btn-ghost', text: 'Close', onclick: () => { splitPreview = null; renderFair(); } })),
      gm ? null : el('p', { class: 'pinv-hint', text: 'A suggestion: each of you can claim your share.' })
    );
  }
  function renderLoot() {
    ui.clear(lootList);
    ui.clear(lootCoins);
    ui.clear(lootTools);
    const hasCoins = coinValueCp(st.pendingCoins) > 0;
    if (hasCoins) {
      lootCoins.append(coinChips(st.pendingCoins));
      if (may('claim')) lootCoins.append(el('button', { type: 'button', class: 'btn btn-sm btn-ghost', text: 'Coins → purse', onclick: () => call('partyinv:coins', { op: 'collect' }) }));
      lootCoins.append(renderSplit('pending'));
    }
    for (const it of st.pending) lootList.append(itemRow('pending', it));
    if (!st.pending.length && !hasCoins) lootList.append(el('li', { class: 'pinv-empty', text: gm ? 'No pending loot. Drop some below.' : 'No loot waiting.' }));
    if (st.pending.length && st.party.length) {
      lootTools.append(el('button', {
        type: 'button',
        class: 'btn btn-sm btn-ghost',
        text: 'Fair split…',
        title: 'Suggest who gets what so everyone gets about the same value',
        onclick: () => {
          const members = st.party.some((p) => p.online) ? st.party.filter((p) => p.online) : st.party;
          const r = fairSplitItems(st.pending.map((x) => ({ id: x.id, qty: x.qty, value: x.value ?? 0 })), members.length);
          splitPreview = { ...r, sheetIds: members.map((p) => p.sheetId) };
          renderFair();
        },
      }));
    }
    lootBody.closest('.panel-section')?.classList.toggle('pinv-has-loot', st.pending.length > 0 || hasCoins);
    if (splitPreview && splitPreview.shares.flat().some((x) => !st.pending.find((p) => p.id === x.id))) splitPreview = null;
    renderFair();
  }

  // ----------------------------------------------------------- party
  function renderParty() {
    ui.clear(partyBody);
    if (!st.party.length) {
      partyBody.append(el('p', { class: 'pinv-empty', text: 'No player characters yet. Players create sheets in the Sheets tab.' }));
      return;
    }
    const ul = el('ul', { class: 'pinv-party' });
    for (const p of st.party) {
      const e = p.enc;
      const pct = Math.min(100, Math.round((e.weight / e.capacity) * 100));
      const open = expanded.has(p.sheetId);
      const inv = el('ul', { class: 'pinv-sheet-items' });
      if (open) fillSheetItems(p, inv);
      const li = el('li', { class: `pinv-member status-${e.status}`, dataset: { sheetId: p.sheetId }, style: { '--member-color': p.color || '#c9a227' } },
        el('div', { class: 'pinv-member-head' },
          el('button', { type: 'button', class: 'btn btn-ghost btn-sm pinv-expand', 'aria-expanded': String(open), text: `${open ? '▾' : '▸'} ${p.name}`, onclick: () => { if (open) expanded.delete(p.sheetId); else expanded.add(p.sheetId); renderParty(); } }),
          el('span', { class: `pinv-online${p.online ? ' on' : ''}`, title: p.online ? 'online' : 'offline' }),
          el('span', { class: 'pinv-load', text: `${num(e.weight)} / ${num(e.capacity)} lb` })),
        el('div', { class: 'pinv-bar', role: 'meter', 'aria-valuemin': '0', 'aria-valuemax': String(e.capacity), 'aria-valuenow': String(e.weight), 'aria-label': `${p.name} load`, title: STATUS_TEXT[e.status] },
          el('span', { style: { width: `${pct}%` } }),
          e.variant ? el('i', { class: 'pinv-mark', style: { left: `${(e.encumberedAt / e.capacity) * 100}%` } }) : null,
          e.variant ? el('i', { class: 'pinv-mark', style: { left: `${(e.heavyAt / e.capacity) * 100}%` } }) : null),
        e.status !== 'ok' ? el('p', { class: 'pinv-status', text: STATUS_TEXT[e.status] }) : null,
        open ? inv : null);
      ul.append(li);
    }
    partyBody.append(ul, el('p', { class: 'pinv-hint', text: `Carrying capacity = STR × 15 lb (SRD 5.1)${st.settings.variant ? '; variant encumbrance on' : ''}${st.settings.coinWeight ? '; coins count (50 = 1 lb)' : ''}. Drag stash items onto a character.` }));
  }
  async function fillSheetItems(p, ul) {
    const sheet = await ctx.state.sheets?.get(p.sheetId).catch(() => null);
    ui.clear(ul);
    if (!sheet) return ul.append(el('li', { class: 'pinv-empty', text: 'Sheet not available.' }));
    const items = sheet.data.inventory.filter((i) => i.qty > 0);
    if (!items.length) ul.append(el('li', { class: 'pinv-empty', text: 'Nothing carried.' }));
    const canGive = p.canEdit && may('add');
    for (const i of items) {
      const li = el('li', { class: 'pinv-sheet-item', draggable: canGive ? 'true' : 'false' },
        el('span', { class: 'pinv-qty', text: `${num(i.qty)}×` }),
        el('span', { class: 'pinv-name', text: i.name + (i.equipped ? ' (equipped)' : '') }),
        el('span', { class: 'pinv-sub', text: i.weight ? `${num(i.weight * i.qty)} lb` : '' }),
        canGive ? el('button', { type: 'button', class: 'btn btn-sm btn-ghost', text: '→ Stash', onclick: () => giveFromSheet(p.sheetId, i.id) }) : null);
      if (canGive) {
        li.addEventListener('dragstart', (ev) => {
          ev.dataTransfer.setData(SHEET_ITEM_MIME, JSON.stringify({ sheetId: p.sheetId, itemId: i.id }));
          ev.dataTransfer.setData('text/plain', i.name);
          ev.dataTransfer.effectAllowed = 'move';
        });
      }
      ul.append(li);
    }
  }
  bus.on('sheet:changed', ({ id } = {}) => {
    if (!expanded.has(id)) return;
    const li = partyBody.querySelector(`.pinv-member[data-sheet-id="${CSS.escape(id)}"] .pinv-sheet-items`);
    const p = st.party.find((x) => x.sheetId === id);
    if (li && p) fillSheetItems(p, li);
  });

  // ----------------------------------------------------------- editor (dialog)
  function openEditor(pile, item) {
    const f = {
      name: el('input', { type: 'text', class: 'pinv-in', value: item.name, maxlength: '80', 'aria-label': 'Name' }),
      weight: el('input', { type: 'number', min: '0', step: '0.01', class: 'pinv-num-in', value: String(item.weight ?? 0), 'aria-label': 'Weight' }),
      value: el('input', { type: 'number', min: '0', step: '0.01', class: 'pinv-num-in', value: String(item.value ?? 0), 'aria-label': 'Value' }),
      tags: el('input', { type: 'text', class: 'pinv-in', value: (item.tags ?? []).join(', '), 'aria-label': 'Tags' }),
      notes: el('textarea', { class: 'pinv-in', rows: '3', maxlength: '500', 'aria-label': 'Notes' }),
    };
    f.notes.value = item.notes ?? '';
    const g = gm ? { hidden: el('input', { type: 'checkbox', class: 'pinv-check', checked: !!item.hidden }), unid: el('input', { type: 'checkbox', class: 'pinv-check', checked: !!item.unid }), alias: el('input', { type: 'text', class: 'pinv-in', value: item.alias ?? '', 'aria-label': 'Placeholder name' }) } : null;
    const dlg = el('dialog', { class: 'pinv-dialog', 'data-no-board-keys': true });
    const close = () => {
      dlg.close();
      dlg.remove();
    };
    dlg.append(el('form', {
      method: 'dialog',
      onsubmit: async (ev) => {
        ev.preventDefault();
        const patch = { name: f.name.value, weight: f.weight.value, value: f.value.value, tags: f.tags.value, notes: f.notes.value };
        if (g) Object.assign(patch, { hidden: g.hidden.checked, unid: g.unid.checked, alias: g.alias.value });
        if (await call('partyinv:edit', { pile, id: item.id, patch })) close();
      },
    },
    el('h3', { text: `Edit ${item.name}` }),
    ui.field('Name', f.name), el('div', { class: 'pinv-actions' }, ui.field('Weight (lb)', f.weight), ui.field('Value (gp)', f.value)),
    ui.field('Tags', f.tags), ui.field('Notes', f.notes),
    g ? el('div', { class: 'pinv-actions' }, el('label', { class: 'pinv-inline' }, g.hidden, 'hidden from players'), el('label', { class: 'pinv-inline' }, g.unid, 'unidentified')) : null,
    g ? ui.field('Placeholder name (unidentified)', g.alias) : null,
    el('div', { class: 'pinv-actions' }, el('button', { type: 'submit', class: 'btn btn-sm btn-primary', text: 'Save' }), el('button', { type: 'button', class: 'btn btn-sm btn-ghost', 'aria-label': 'Close', text: 'Cancel', onclick: close }))));
    dlg.addEventListener('cancel', close);
    document.body.append(dlg);
    dlg.showModal();
  }

  // ----------------------------------------------------------- log + settings
  function renderLog() {
    ui.clear(logBody);
    if (!st.log.length) return logBody.append(el('p', { class: 'pinv-empty', text: 'Nothing has changed hands yet.' }));
    const ul = el('ul', { class: 'pinv-log' });
    for (const e of [...st.log].reverse()) {
      ul.append(el('li', { class: e.undone ? 'undone' : '' },
        el('time', { text: new Date(e.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) }),
        el('span', { class: 'pinv-log-text', text: e.text }),
        gm && e.canUndo ? el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Undo', onclick: () => call('partyinv:undo', { id: e.id }, 'Undone') }) : null));
    }
    logBody.append(ul);
  }
  function renderSettings() {
    if (!settingsBody) return;
    ui.clear(settingsBody);
    const opt = (key, label, hint) => {
      const cb = el('input', { type: 'checkbox', class: 'pinv-check', checked: !!st.settings[key], onchange: () => call('partyinv:settings', { [key]: cb.checked }) });
      return el('label', { class: 'pinv-setting', title: hint }, cb, label);
    };
    settingsBody.append(
      opt('add', 'Players may add items and coins to the stash'),
      opt('take', 'Players may take items and coins from the stash'),
      opt('claim', 'Players may claim pending loot'),
      opt('variant', 'Variant encumbrance (SRD 5.1)', 'Over 5 × STR: speed −10 ft; over 10 × STR: speed −20 ft and disadvantage'),
      opt('coinWeight', 'Coins have weight (50 coins = 1 lb)')
    );
  }

  function render() {
    renderPurse();
    renderStash();
    renderLoot();
    renderParty();
    renderLog();
    renderSettings();
  }
  socket.on('partyinv:state', (s) => {
    if (!s || typeof s !== 'object') return;
    st = s;
    render();
  });
  render();

  // ----------------------------------------------------------- chat cards
  ctx.state.chatCards ??= {};
  ctx.state.chatCards.partyinv = (msg) => {
    const c = msg.card ?? {};
    return el('div', { class: `pinv-card kind-${c.kind ?? 'x'}` },
      el('div', { class: 'pinv-card-title' }, el('span', { class: 'pinv-card-icon', 'aria-hidden': 'true', text: c.kind === 'loot' ? '◈' : '⚖' }), c.title ?? msg.text),
      Array.isArray(c.lines) && c.lines.length ? el('ul', { class: 'pinv-card-lines' }, c.lines.map((l) => el('li', { text: l }))) : null);
  };
}
