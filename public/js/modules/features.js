// SRD class features (F-068): buttons for a character's class features on the
// sheet (Character pane, "Class features" box), in the token quick menu
// (right-click / long-press) and on combat attack cards (Sneak Attack, Divine
// Smite, Stunning Strike... on a row you hit). The server decides everything
// (uses, eligibility, dice): see server/modules/features. Rules for the labels
// and numbers come from features-rules.js (shared, pure).
//
// Server events: features:use, features:config, features:get; receives
// features:state { sheetId, state } for sheets this player may edit.
// Chat card type 'feature' (rendered here).

import {
  featuresFor,
  classLevels,
  hasFeature,
  METAMAGIC,
  INVOCATIONS,
  PACT_BOONS,
  metamagicKnown,
  invocationsKnown,
  wildShapeLimits,
  recoveryBudget,
  FONT_COST,
  rageDamage,
} from './features-rules.js';

const SLOT_LABEL = { action: 'Action', bonus: 'Bonus action', reaction: 'Reaction', free: 'Free', passive: 'Passive' };
const SLOT_SHORT = { action: 'A', bonus: 'BA', reaction: 'R', free: '', passive: '' };
const HIT_FEATURES = ['sneak-attack', 'divine-smite', 'stunning-strike', 'colossus-slayer', 'divine-strike', 'dark-ones-blessing'];
const ABIL = ['str', 'dex', 'con', 'int', 'wis', 'cha'];

export function init(ctx) {
  const { el, ui, socket, bus } = ctx;
  ui.stylesheet('/css/modules/features.css');

  const states = new Map(); // sheetId -> feature state (server)
  const docs = new Map(); // sheetId -> sheet data (live copies from the sheets module)
  const panels = new Set(); // mounted sheet panels: { sheetId, refresh }
  const sheets = () => ctx.state.sheets ?? null;
  const links = () => ctx.state.sheetLinks ?? null;
  const say = (text) => ui.announce?.(text);

  function refreshAll() {
    for (const p of panels) p.refresh();
  }
  socket.on('features:state', ({ sheetId, state }) => {
    states.set(sheetId, state ?? {});
    refreshAll();
  });
  /** Cached sheet data (loads it once; the sheets module keeps the document live). */
  function dataOf(sheetId) {
    if (!sheetId) return null;
    if (!docs.has(sheetId) && sheets()?.canEdit?.(sheetId)) {
      docs.set(sheetId, null);
      sheets()
        .get(sheetId)
        .then((doc) => {
          docs.set(sheetId, doc);
          refreshAll();
        })
        .catch(() => docs.delete(sheetId));
    }
    return docs.get(sheetId)?.data ?? null;
  }
  bus.on('sheet:changed', ({ id }) => {
    if (!docs.has(id)) return;
    sheets()
      ?.get(id)
      .then((doc) => {
        docs.set(id, doc); // the sheets module may replace its copy
        refreshAll();
      })
      .catch(() => {});
  });

  async function use(sheetId, feature, payload = {}, button = null) {
    if (button) button.disabled = true;
    try {
      const res = await socket.request('features:use', { sheetId, feature, ...payload });
      if (res?.error) throw new Error(res.error);
      if (typeof res.total === 'number') say(`${feature.replace(/-/g, ' ')}: ${res.total}`);
      return res;
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
      say(err.message);
      return null;
    } finally {
      if (button) button.disabled = false;
    }
  }
  async function config(sheetId, patch) {
    try {
      const res = await socket.request('features:config', { sheetId, ...patch });
      if (res?.error) throw new Error(res.error);
      states.set(sheetId, res.state);
      refreshAll();
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    }
  }

  // --------------------------------------------------------------- forms
  const btn = (text, onclick, attrs = {}) => el('button', { type: 'button', class: 'btn btn-sm btn-secondary', text, onclick, ...attrs });
  const select = (label, options, value = '') => {
    const s = el('select', { class: 'sh-in ft-select', 'aria-label': label });
    for (const o of options) s.append(el('option', { value: o.value, text: o.label }));
    s.value = value;
    return s;
  };
  const number = (label, min, max, value) => el('input', { type: 'number', class: 'sh-in ft-num', min, max, value, 'aria-label': label, inputmode: 'numeric' });

  /** The small form a 'pick' feature needs; returns a node with its own Use button. */
  function pickForm(sheetId, f, d) {
    const lv = classLevels(d);
    const box = el('div', { class: 'ft-form', role: 'group', 'aria-label': f.name });
    const go = (payload, b) => use(sheetId, f.id, payload, b);
    switch (f.id) {
      case 'lay-on-hands': {
        const amount = number('Hit points to restore', 1, f.resource?.left || 1, Math.min(5, f.resource?.left || 1));
        const kind = select('Lay on Hands', [{ value: 'heal', label: 'Heal' }, { value: 'poison', label: 'Cure poison (5)' }, { value: 'disease', label: 'Cure disease (5)' }]);
        const who = select('Who', [{ value: 'self', label: 'Myself' }, { value: 'target', label: 'My target' }]);
        const b = btn('Lay on Hands', () => {
          const targetId = who.value === 'target' ? myTargets()[0] : undefined;
          if (who.value === 'target' && !targetId) return ui.toast('Target a creature first (X over a token)', { type: 'error' });
          go({ amount: Number(amount.value), cure: kind.value === 'heal' ? undefined : kind.value, targetId }, b);
        });
        box.append(kind, amount, who, b);
        break;
      }
      case 'wild-shape': {
        const lim = wildShapeLimits(lv.levels.druid ?? 0);
        const list = select('Beast', [{ value: '', label: 'Loading beasts…' }]);
        beasts().then((all) => {
          list.textContent = '';
          for (const m of all.filter((x) => x.type === 'beast' && x.crValue <= (lim?.cr ?? 0) && (lim?.fly || !/\bfly\b/i.test(x.speed ?? '')) && (lim?.swim || !/\bswim\b/i.test(x.speed ?? '')))) {
            list.append(el('option', { value: m.id, text: `${m.name} (CR ${m.cr}, ${m.hp} HP)` }));
          }
        });
        const b = btn('Wild Shape', () => list.value && go({ beastId: list.value }, b));
        box.append(list, b);
        break;
      }
      case 'natural-recovery':
      case 'arcane-recovery': {
        const budget = recoveryBudget(lv.levels[f.cls] ?? 1);
        const inputs = [1, 2, 3, 4, 5].filter((l) => d.slots[l]?.used > 0).map((l) => [l, number(`Level ${l} slots`, 0, d.slots[l].used, 0)]);
        if (!inputs.length) box.append(el('span', { class: 'muted', text: 'No spent slots of 1st–5th level.' }));
        for (const [l, inp] of inputs) box.append(el('label', { class: 'ft-mini' }, `L${l} `, inp));
        const b = btn(`Recover (≤ ${budget} levels)`, () => go({ slots: Object.fromEntries(inputs.map(([l, i]) => [l, Number(i.value) || 0])) }, b));
        if (inputs.length) box.append(b);
        break;
      }
      case 'font-of-magic': {
        const kind = select('Conversion', [{ value: 'toSlot', label: 'Points → slot' }, { value: 'toPoints', label: 'Slot → points' }]);
        const level = select('Slot level', [1, 2, 3, 4, 5].map((l) => ({ value: String(l), label: `Level ${l}${FONT_COST[l] ? ` (${FONT_COST[l]} SP)` : ''}` })));
        const b = btn('Convert', () => go({ kind: kind.value, level: Number(level.value) }, b));
        box.append(kind, level, b);
        break;
      }
      case 'step-of-the-wind':
      case 'cunning-action': {
        const opts = f.id === 'cunning-action' ? ['dash', 'disengage', 'hide'] : ['dash', 'disengage'];
        for (const o of opts) {
          const b = btn(o[0].toUpperCase() + o.slice(1), () => go({ choice: o }, b));
          box.append(b);
        }
        break;
      }
      case 'indomitable': {
        const ab = select('Saving throw', ABIL.map((a) => ({ value: a, label: a.toUpperCase() })));
        const b = btn('Reroll save', () => go({ ability: ab.value }, b));
        box.append(ab, b);
        break;
      }
      case 'preserve-life': {
        const b = btn('Heal my targets…', () => {
          const ids = myTargets();
          if (!ids.length) return ui.toast('Target the creatures to heal first', { type: 'error' });
          const raw = prompt(`Hit points for each of ${ids.length} target(s), comma separated (pool ${f.detail})`, ids.map(() => '5').join(','));
          if (!raw) return;
          const nums = raw.split(',').map((n) => Number(n.trim()) || 0);
          go({ heal: ids.map((tokenId, i) => ({ tokenId, amount: nums[i] ?? 0 })) }, b);
        });
        box.append(b);
        break;
      }
      default:
        return null;
    }
    return box;
  }

  let beastCache = null;
  function beasts() {
    beastCache ??= ctx.api
      .get('/api/compendium/srd')
      .then((r) => (r.monsters ?? []).map((m) => ({ id: m.id, name: m.name, type: String(m.type ?? '').toLowerCase(), cr: m.cr, crValue: Number(m.crValue) || 0, hp: m.hp, speed: m.speed })))
      .catch(() => {
        beastCache = null;
        return [];
      });
    return beastCache;
  }
  const myTargets = () => (ctx.state.combatTargets?.() ?? []).slice();

  /** One feature row (sheet panel and token menu). */
  function featureRow(sheetId, f, d, st, { compact = false } = {}) {
    const slot = SLOT_SHORT[f.slot];
    const res = f.resource ? `${f.resource.left}/${f.resource.max}` : '';
    const name = el('span', { class: 'ft-name', text: f.name, title: f.text });
    const meta = el('span', { class: 'ft-meta', text: [f.detail, res && `${res} left`, slot && SLOT_LABEL[f.slot]].filter(Boolean).join(' · ') });
    const row = el('li', { class: `ft-row ft-${f.use}${f.ready ? '' : ' is-spent'}` }, name, meta);
    if (f.use === 'passive' || f.use === 'hit') {
      if (f.use === 'hit' && !compact) row.append(el('span', { class: 'ft-hint muted', text: 'on an attack card you hit with' }));
      return f.use === 'hit' && compact ? null : row;
    }
    if (f.use === 'toggle') {
      const on = !!st.rage?.on;
      const b = btn(on ? 'End rage' : 'Rage', () => use(sheetId, on ? 'rage-end' : 'rage', {}, b), { 'aria-pressed': String(on) });
      b.disabled = !on && !f.ready;
      row.append(b);
      if (!on && hasFeature(d, 'frenzy')) {
        const fb = btn('Frenzy', () => use(sheetId, 'rage', { frenzy: true }, fb), { class: 'btn btn-sm btn-ghost', title: 'Rage in a frenzy (exhaustion afterwards)' });
        fb.disabled = !f.ready;
        row.append(fb);
      }
      return row;
    }
    if (f.use === 'pick') {
      if (compact) {
        row.append(btn('…', () => sheets()?.open(sheetId, { pane: 'main' }), { 'aria-label': `${f.name}: open the sheet`, class: 'btn btn-sm btn-ghost' }));
        return row;
      }
      const form = f.ready ? pickForm(sheetId, f, d) : null;
      if (form) row.append(form);
      else if (!f.ready) row.append(el('span', { class: 'ft-hint muted', text: f.why }));
      return row;
    }
    const b = btn(f.use === 'target' ? `${f.name} → target` : 'Use', () => use(sheetId, f.id, {}, b), { 'aria-label': `Use ${f.name}`, title: f.ready ? f.text : f.why });
    b.disabled = !f.ready;
    row.append(b);
    return row;
  }

  function statusChips(sheetId, st) {
    const chips = [];
    const d = dataOf(sheetId);
    if (st.rage?.on) chips.push(el('span', { class: 'ft-chip is-rage', text: `Raging (+${rageDamage(classLevels(d ?? { level: 1, cls: '' }).levels.barbarian ?? 1)})${st.rage.frenzy ? ' · frenzy' : ''}` }));
    if (st.reckless) chips.push(el('span', { class: 'ft-chip', text: 'Reckless' }));
    if (st.dodge) chips.push(el('span', { class: 'ft-chip', text: 'Dodging' }));
    if (st.sacred) chips.push(el('span', { class: 'ft-chip', text: `Sacred Weapon +${st.sacred.bonus}` }));
    if (st.mark) chips.push(el('span', { class: 'ft-chip', text: st.mark.tokenId ? 'Hunter’s Mark' : 'Hunter’s Mark (move it)' }));
    if (st.wildShape) chips.push(el('span', { class: 'ft-chip', text: `Wild Shape: ${st.wildShape.name}` }));
    if (st.inspiration) {
      const arm = btn(st.inspiration.armed ? 'On next roll ✓' : 'Use on next roll', () => use(sheetId, 'use-inspiration', { mode: st.inspiration.armed ? 'disarm' : 'arm' }), { class: 'btn btn-sm btn-ghost', 'aria-pressed': String(!!st.inspiration.armed) });
      const now = btn('Roll it now', (e) => use(sheetId, 'use-inspiration', { mode: 'now' }, e.currentTarget), { class: 'btn btn-sm btn-ghost' });
      chips.push(el('span', { class: 'ft-chip is-insp', title: `From ${st.inspiration.fromName}` }, `Inspired (${st.inspiration.die}) `, arm, now));
    }
    return chips;
  }

  /** Sorcerer metamagic / warlock invocation pickers. */
  function configBox(sheetId, d, st) {
    const lv = classLevels(d);
    const out = [];
    const mmMax = metamagicKnown(lv.levels.sorcerer ?? 0);
    if (mmMax) {
      const chosen = new Set(st.metamagic ?? []);
      const box = el('fieldset', { class: 'ft-config' }, el('legend', { text: `Metamagic (${chosen.size}/${mmMax})` }));
      for (const m of METAMAGIC) {
        const c = el('input', { type: 'checkbox', checked: chosen.has(m.id), 'aria-label': m.name });
        c.addEventListener('change', () => {
          const next = new Set(chosen);
          if (c.checked) next.add(m.id);
          else next.delete(m.id);
          config(sheetId, { metamagic: [...next] });
        });
        box.append(el('label', { class: 'ft-check', title: m.text }, c, ` ${m.name}`));
      }
      box.append(el('p', { class: 'muted ft-hint', text: 'Apply them in the cast dialog; the points are spent with the slot.' }));
      out.push(box);
    }
    const invMax = invocationsKnown(lv.levels.warlock ?? 0);
    if (invMax) {
      const chosen = new Set(st.invocations ?? []);
      const box = el('fieldset', { class: 'ft-config' }, el('legend', { text: `Eldritch invocations (${chosen.size}/${invMax})` }));
      if ((lv.levels.warlock ?? 0) >= 3) {
        const pact = select('Pact boon', PACT_BOONS.map((p) => ({ value: p, label: p ? `Pact of the ${p[0].toUpperCase()}${p.slice(1)}` : 'No pact boon' })), st.pact ?? '');
        pact.addEventListener('change', () => config(sheetId, { pact: pact.value }));
        box.append(pact);
      }
      for (const inv of INVOCATIONS) {
        if (inv.level && (lv.levels.warlock ?? 0) < inv.level) continue;
        const c = el('input', { type: 'checkbox', checked: chosen.has(inv.id), 'aria-label': inv.name });
        c.addEventListener('change', () => {
          const next = new Set(chosen);
          if (c.checked) next.add(inv.id);
          else next.delete(inv.id);
          config(sheetId, { invocations: [...next] });
        });
        box.append(el('label', { class: 'ft-check', title: inv.text }, c, ` ${inv.name}`));
      }
      out.push(box);
    }
    return out;
  }

  // --------------------------------------------------------------- sheet panel
  (ctx.state.sheetPanels ??= []).push({
    id: 'features',
    render(view) {
      const node = el('div', { class: 'sh-box ft-box', role: 'region', 'aria-label': 'Class features' });
      let sig = '';
      const panel = {
        sheetId: view.sheetId(),
        refresh() {
          const sheetId = view.sheetId();
          const d = view.data();
          if (!node.isConnected && sig) {
            panels.delete(panel);
            return;
          }
          const st = states.get(sheetId) ?? {};
          const list = featuresFor(d, st);
          // Re-render only when something visible changed (keeps focus in forms while typing).
          const next = JSON.stringify([list.map((f) => [f.id, f.ready, f.detail, f.resource?.left]), st, view.editable(), d.slots]);
          if (next === sig) return;
          sig = next;
          const focusedInside = node.contains(document.activeElement);
          node.textContent = '';
          node.hidden = !list.length;
          if (!list.length) return;
          node.append(el('h4', { class: 'sh-box-title', text: 'Class features' }));
          const chips = statusChips(sheetId, st);
          if (chips.length) node.append(el('div', { class: 'ft-chips' }, chips));
          const ul = el('ul', { class: 'ft-list' });
          for (const f of list) {
            const row = featureRow(sheetId, f, d, st);
            if (row) ul.append(row);
          }
          node.append(ul);
          if (view.editable()) node.append(...configBox(sheetId, d, st));
          node.classList.toggle('readonly', !view.editable());
          if (focusedInside) node.querySelector('button, select, input')?.focus({ preventScroll: true });
        },
      };
      panels.add(panel);
      // State is pushed for sheets with feature state; ask once for the rest (owner / GM only).
      if (!states.has(view.sheetId()) && view.editable()) {
        socket
          .request('features:get', { sheetId: view.sheetId() })
          .then((r) => {
            if (r?.state) states.set(view.sheetId(), r.state);
            panel.refresh();
          })
          .catch(() => {});
      }
      return { node, refresh: () => panel.refresh() };
    },
  });

  // --------------------------------------------------------------- token quick menu
  bus.on('tokenstatus:popover', ({ node, tokenId }) => {
    const sheetId = links()?.sheetOf?.(tokenId);
    if (!sheetId || !sheets()?.canEdit?.(sheetId)) return;
    const d = dataOf(sheetId);
    if (!d) return;
    const st = states.get(sheetId) ?? {};
    const rows = featuresFor(d, st)
      .filter((f) => f.use !== 'passive' && f.use !== 'hit')
      .map((f) => featureRow(sheetId, f, d, st, { compact: true }))
      .filter(Boolean);
    const chips = statusChips(sheetId, st);
    if (!rows.length && !chips.length) return;
    node.append(el('div', { class: 'ft-pop', role: 'group', 'aria-label': 'Class features' }, el('div', { class: 'ft-pop-title', text: 'Class features' }), chips.length ? el('div', { class: 'ft-chips' }, chips) : null, el('ul', { class: 'ft-list' }, rows)));
  });

  // --------------------------------------------------------------- combat card rows
  (ctx.state.combatRowActions ??= []).push((msg, t) => {
    const c = msg.card;
    if (c?.kind !== 'attack' || t.hit !== true || !c.source?.tokenId) return null;
    if (c.by !== ctx.me?.id && !ctx.isGM()) return null;
    const sheetId = links()?.sheetOf?.(c.source.tokenId);
    if (!sheetId || !sheets()?.canEdit?.(sheetId)) return null;
    const d = dataOf(sheetId);
    if (!d) return null;
    const used = new Set((t.extra ?? []).map((e) => e.label));
    const out = [];
    for (const id of HIT_FEATURES) {
      if (!hasFeature(d, id)) continue;
      const label = { 'sneak-attack': 'Sneak Attack', 'divine-smite': 'Divine Smite', 'stunning-strike': 'Stunning Strike', 'colossus-slayer': 'Colossus Slayer', 'divine-strike': 'Divine Strike', 'dark-ones-blessing': 'Dark One’s Blessing' }[id];
      if (used.has(label)) continue;
      if (id === 'dark-ones-blessing' && !(t.applied && !t.applied.undone)) continue;
      if (id === 'divine-smite') {
        const slots = [1, 2, 3, 4, 5, 6, 7, 8, 9].filter((l) => d.slots[l]?.max - d.slots[l]?.used > 0).map((l) => ({ value: String(l), label: `L${l}` }));
        if (d.pact?.max > d.pact?.used) slots.push({ value: 'pact', label: `Pact L${d.pact.level}` });
        if (!slots.length) continue;
        const s = select('Smite slot', slots);
        const b = btn('Smite', () => use(sheetId, id, { messageId: msg.id, targetId: t.tokenId, slot: s.value }, b), { title: '2d8 radiant +1d8 per slot level above 1st' });
        out.push(el('span', { class: 'ft-smite' }, s, b));
        continue;
      }
      const b = btn(label, () => use(sheetId, id, { messageId: msg.id, targetId: t.tokenId }, b), { class: 'btn btn-sm btn-ghost', 'aria-label': `${label} on ${t.name}` });
      out.push(b);
    }
    return out.length ? el('span', { class: 'ft-hit' }, out) : null;
  });

  // --------------------------------------------------------------- cast dialog: Metamagic
  ctx.state.castOptions = (sheetId, { spell, data }) => {
    const known = states.get(sheetId)?.metamagic ?? [];
    if (!spell || !known.length || !hasFeature(data, 'metamagic')) return null;
    const pts = (data.resources ?? []).find((r) => r.key === 'sorcery-points');
    const picks = new Set();
    const box = el('fieldset', { class: 'ft-config ft-meta-cast' }, el('legend', { text: `Metamagic${pts ? ` (${pts.max - pts.used} sorcery points)` : ''}` }));
    for (const id of known) {
      const m = METAMAGIC.find((x) => x.id === id);
      if (!m) continue;
      const cost = m.cost === 'level' ? `spell level` : `${m.cost} SP`;
      const c = el('input', { type: 'checkbox', 'aria-label': `${m.name}, ${cost}` });
      c.addEventListener('change', () => (c.checked ? picks.add(id) : picks.delete(id)));
      box.append(el('label', { class: 'ft-check', title: m.text }, c, ` ${m.name} (${cost})`));
    }
    return { node: box, payload: () => (picks.size ? { metamagic: [...picks] } : {}) };
  };
  // Metamagic needs the known options: fetch the state of sheets I own when their cast dialog may open.
  bus.on('sheets:list', (list) => {
    for (const s of list ?? []) if (s.ownerId === ctx.me?.id && !states.has(s.id)) socket.request('features:get', { sheetId: s.id }).then((r) => r?.state && states.set(s.id, r.state)).catch(() => {});
  });

  // --------------------------------------------------------------- chat card
  ctx.state.chatCards ??= {};
  ctx.state.chatCards.feature = (msg) => {
    const c = msg.card;
    return el(
      'div',
      { class: 'feature-card' },
      el('div', { class: 'fc-head' }, el('span', { class: 'fc-icon', 'aria-hidden': 'true', text: '✧' }), el('span', { class: 'fc-title', text: `${c.actor}: ${c.title}` })),
      c.targets?.length ? el('div', { class: 'fc-sub muted', text: `→ ${c.targets.map((t) => t.name).join(', ')}` }) : null,
      (c.lines ?? []).map((l) => el('div', { class: 'fc-line', text: l })),
      (c.rolls ?? []).map((r) => el('div', { class: 'fc-roll', title: r.roll?.text ?? '' }, `${r.label}: `, el('strong', { text: String(r.roll?.total ?? '') })))
    );
  };
}
