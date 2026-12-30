// The character sheet itself: a self-updating DOM view over one sheet
// document. Built once; every field is bound to the data with a small
// "binder" so remote edits refresh values in place without stealing focus.
// Owned by the `sheets` module (see sheets.js), not loaded on its own.

import {
  ABILITIES,
  SKILLS,
  CLASSES,
  SPECIES,
  BACKGROUNDS,
  ALIGNMENTS,
  DAMAGE_TYPES,
  HIT_DICE,
  CURRENCIES,
  SPELL_LEVELS,
  SRD_ATTRIBUTION,
  CONDITIONS,
  MAX_EXHAUSTION,
  derive,
  fmtMod,
  findClass,
  slotsFor,
  newId,
  classesOf,
  hitDicePools,
  RECHARGES,
  RECHARGE_LABELS,
  LIMITS,
} from './sheets-rules.js';

const LEVEL_NAMES = ['Cantrips', '1st level', '2nd level', '3rd level', '4th level', '5th level', '6th level', '7th level', '8th level', '9th level'];
const PROF_MARK = ['○', '●', '◆']; // none / proficient / expertise
const PROF_TEXT = ['Not proficient', 'Proficient', 'Expertise'];
const ROLL_HINT = 'Click to roll · Shift: advantage · Ctrl: disadvantage';
const EXHAUSTION_EFFECTS = [
  'No exhaustion',
  'Disadvantage on ability checks',
  'Speed halved',
  'Disadvantage on attack rolls and saving throws',
  'Hit point maximum halved',
  'Speed reduced to 0',
  'Death',
];
let uid = 0;

/** Read a value at an op path (list segments are item ids). */
export function getPath(data, path) {
  let cur = data;
  for (const seg of path) {
    if (cur === undefined || cur === null) return undefined;
    cur = Array.isArray(cur) ? cur.find((x) => x.id === seg) : cur[seg];
  }
  return cur;
}

/**
 * api: {
 *   doc(): { id, ownerId, private, data, ... } | null, editable(): bool,
 *   set(path, value), ops(list), roll(spec, event), meta(patch), remove(),
 *   exportJson(), importJson(file), players(), isGM(), toast(msg, opts)
 * }
 */
export function createSheetView(ctx, api) {
  const { el } = ctx;
  const n = ++uid;
  const data = () => api.doc().data;
  const editable = () => api.editable();
  const binds = new Set(); // { fn, anchor }
  const bind = (anchor, fn) => binds.add({ fn, anchor });
  let x = derive(data()); // derived numbers, recomputed on refresh
  let mode = 'normal';

  function refresh() {
    x = derive(data());
    root.classList.toggle('readonly', !editable());
    for (const b of binds) {
      if (b.anchor && !b.anchor.isConnected) {
        binds.delete(b);
        continue;
      }
      b.fn();
    }
  }

  // ------------------------------------------------------------ controls
  const focused = (node) => document.activeElement === node;

  /** A text/number/select/textarea bound to `path`. */
  function control(path, { tag = 'input', type = 'text', cls = '', number = false, attrs = {}, options = null, label } = {}) {
    const node = el(tag, { class: `sh-in ${cls}`, type: tag === 'input' ? type : undefined, 'aria-label': label, ...attrs });
    if (options) for (const o of options) node.append(el('option', { value: o.value, text: o.label }));
    const push = () => {
      if (!editable()) return;
      if (number) {
        if (node.value.trim() === '' || !Number.isFinite(Number(node.value))) return;
        api.set(path, Number(node.value));
      } else api.set(path, node.value);
    };
    node.addEventListener(tag === 'select' ? 'change' : 'input', push);
    node.addEventListener('blur', () => {
      const v = getPath(data(), path);
      node.value = v ?? '';
    });
    bind(node, () => {
      const v = getPath(data(), path);
      if (!focused(node) && String(node.value) !== String(v ?? '')) node.value = v ?? '';
      const locked = !editable();
      if (tag === 'select') node.disabled = locked;
      else node.readOnly = locked;
    });
    return node;
  }
  const num = (path, opts = {}) => control(path, { type: 'number', number: true, cls: 'sh-num', ...opts, attrs: { inputmode: 'numeric', ...(opts.attrs ?? {}) } });

  /** A checkbox bound to a boolean at `path`. */
  function check(path, { label, title, cls = '' } = {}) {
    const box = el('input', { type: 'checkbox', class: 'sh-check', title, 'aria-label': label ?? title, onchange: () => editable() && api.set(path, box.checked) });
    bind(box, () => {
      box.checked = !!getPath(data(), path);
      box.disabled = !editable();
    });
    if (!label) return box;
    return el('label', { class: `sh-checkline ${cls}`, title }, box, el('span', { text: label }));
  }

  /** Text node bound to a function. */
  function live(fn, tag = 'span', cls = '') {
    const node = el(tag, { class: cls });
    bind(node, () => {
      const v = String(fn());
      if (node.textContent !== v) node.textContent = v;
    });
    return node;
  }

  const pickMode = (ev) => (ev?.shiftKey ? 'adv' : ev?.ctrlKey || ev?.metaKey ? 'dis' : mode);

  /** A clickable roll button whose text is computed. */
  function rollBtn(textFn, spec, { cls = '', title = ROLL_HINT, label } = {}) {
    const btn = el('button', { type: 'button', class: `sh-roll ${cls}`, title, 'aria-label': label });
    btn.addEventListener('click', (ev) => {
      const s = typeof spec === 'function' ? spec(ev) : spec;
      api.roll({ mode: pickMode(ev), ...s }, ev);
    });
    bind(btn, () => {
      const t = String(textFn());
      if (btn.textContent !== t) btn.textContent = t;
      // F-023: the accessible name contains the visible text ("Strength check +2").
      if (label && btn.getAttribute('aria-label') !== `${label} ${t}`) btn.setAttribute('aria-label', `${label} ${t}`);
      btn.disabled = !editable();
    });
    return btn;
  }

  /** A row of pips: clicking pip i sets the count to i+1 (or i if it was already i+1). */
  function pips(countFn, maxFn, onSet, { cls = '', label = '' } = {}) {
    const box = el('span', { class: `sh-pips ${cls}`, role: 'group', 'aria-label': label });
    bind(box, () => {
      const max = maxFn();
      const count = countFn();
      while (box.children.length > max) box.lastChild.remove();
      while (box.children.length < max) {
        const i = box.children.length;
        box.append(
          el('button', {
            type: 'button',
            class: 'sh-pip',
            onclick: () => editable() && onSet(countFn() === i + 1 ? i : i + 1),
          })
        );
      }
      [...box.children].forEach((p, i) => {
        p.classList.toggle('on', i < count);
        p.disabled = !editable();
        p.title = `${label} ${i + 1}`;
        p.setAttribute('aria-pressed', String(i < count));
      });
    });
    return box;
  }

  /** Two-click confirmation button. */
  function confirmBtn(label, confirmLabel, onConfirm, cls = 'btn btn-sm btn-danger') {
    let armed = null;
    const btn = el('button', { type: 'button', class: cls, text: label });
    btn.addEventListener('click', () => {
      if (armed) {
        clearTimeout(armed);
        armed = null;
        btn.textContent = label;
        onConfirm();
        return;
      }
      btn.textContent = confirmLabel;
      armed = setTimeout(() => {
        armed = null;
        btn.textContent = label;
      }, 3000);
    });
    return btn;
  }

  /** Keyed list rendering: rows are created once per item id and kept in order. */
  function keyedList(container, itemsFn, renderRow, emptyText) {
    const rows = new Map();
    const empty = emptyText ? el(/^(UL|OL)$/.test(container.tagName) ? 'li' : 'p', { class: 'empty-note', text: emptyText }) : null;
    bind(container, () => {
      const items = itemsFn();
      const ids = new Set(items.map((i) => i.id));
      for (const [id, row] of rows) if (!ids.has(id)) (row.remove(), rows.delete(id));
      items.forEach((item, idx) => {
        let row = rows.get(item.id);
        if (!row) rows.set(item.id, (row = renderRow(item.id)));
        if (container.children[idx] !== row) container.insertBefore(row, container.children[idx] ?? null);
      });
      if (empty) {
        if (!items.length && !empty.isConnected) container.append(empty);
        else if (items.length && empty.isConnected) empty.remove();
      }
    });
    return container;
  }

  const datalist = (id, values) => el('datalist', { id }, values.map((v) => el('option', { value: v })));

  // ------------------------------------------------------------- header
  const lastRoll = el('div', { class: 'sh-lastroll', 'aria-live': 'polite', hidden: true });
  function showRoll({ label, roll, hidden }) {
    lastRoll.hidden = false;
    lastRoll.className = `sh-lastroll${roll?.crit ? ` crit-${roll.crit}` : ''}`;
    ctx.ui.clear(lastRoll);
    const what = String(label).replace(/^.*? · /, '');
    lastRoll.append(el('span', { class: 'sh-lastroll-label', text: what }));
    if (hidden) lastRoll.append(el('strong', { text: '?' , title: 'Blind roll: only the GM sees the result' }));
    else lastRoll.append(el('strong', { text: String(roll.total), title: roll.text }));
    lastRoll.classList.remove('pop');
    void lastRoll.offsetWidth;
    lastRoll.classList.add('pop');
  }

  const modeBar = el('div', { class: 'sh-mode', role: 'radiogroup', 'aria-label': 'Roll mode' });
  for (const [value, text, title] of [
    ['dis', 'Dis', 'Roll with disadvantage (or hold Ctrl)'],
    ['normal', 'Normal', 'Normal rolls'],
    ['adv', 'Adv', 'Roll with advantage (or hold Shift)'],
  ]) {
    const b = el('button', { type: 'button', class: `sh-mode-btn mode-${value}`, text, title, role: 'radio', 'aria-checked': 'false' });
    b.addEventListener('click', () => {
      mode = value;
      for (const c of modeBar.children) {
        const on = c === b;
        c.classList.toggle('on', on);
        c.setAttribute('aria-checked', String(on));
      }
    });
    if (value === 'normal') (b.classList.add('on'), b.setAttribute('aria-checked', 'true'));
    modeBar.append(b);
  }

  // -------------------------------------------------------------- hero
  const classList = `sh-${n}-classes`;
  const subList = `sh-${n}-subclasses`;
  const classInput = control(['cls'], { cls: 'sh-cls', attrs: { list: classList, placeholder: 'Class', maxlength: 40 }, label: 'Class' });
  classInput.addEventListener('change', () => applyClassDefaults(classInput.value));
  const subDatalist = datalist(subList, []);
  bind(subDatalist, () => {
    const cls = findClass(data().cls);
    const want = cls ? [cls.subclass] : CLASSES.map((c) => c.subclass);
    if (subDatalist.children.length !== want.length || subDatalist.firstChild?.value !== want[0]) {
      ctx.ui.clear(subDatalist).append(...want.map((v) => el('option', { value: v })));
    }
  });

  function applyClassDefaults(name) {
    const cls = findClass(name);
    if (!cls || !editable()) return;
    const d = data();
    const ops = [];
    const notes = [];
    if (d.cls !== cls.name) ops.push({ op: 'set', path: ['cls'], value: cls.name });
    if (d.hitDie !== cls.hitDie) {
      ops.push({ op: 'set', path: ['hitDie'], value: cls.hitDie });
      notes.push(`${cls.hitDie} hit die`);
    }
    if (cls.spell && !d.spellAbility) {
      ops.push({ op: 'set', path: ['spellAbility'], value: cls.spell });
      notes.push(`${cls.spell.toUpperCase()} spellcasting`);
    }
    if (!ABILITIES.some((a) => d.saves[a.key])) {
      for (const s of cls.saves) ops.push({ op: 'set', path: ['saves', s], value: true });
      notes.push(`${cls.saves.map((s) => s.toUpperCase()).join(' & ')} saves`);
    }
    if (ops.length) api.ops(ops);
    if (notes.length) api.toast(`${cls.name}: ${notes.join(', ')}`, { type: 'success' });
  }

  const hero = el(
    'div',
    { class: 'sh-hero' },
    datalist(classList, CLASSES.map((c) => c.name)),
    subDatalist,
    datalist(`sh-${n}-species`, SPECIES),
    datalist(`sh-${n}-bg`, BACKGROUNDS),
    datalist(`sh-${n}-align`, ALIGNMENTS),
    el(
      'div',
      { class: 'sh-namebar' },
      (() => {
        const color = el('input', { type: 'color', class: 'sh-color', title: 'Sheet colour', 'aria-label': 'Sheet colour' });
        color.addEventListener('change', () => editable() && api.set(['color'], color.value));
        bind(color, () => {
          if (!focused(color)) color.value = data().color;
          color.disabled = !editable();
        });
        return color;
      })(),
      control(['name'], { cls: 'sh-name', attrs: { placeholder: 'Character name', maxlength: 60 }, label: 'Character name' }),
      el(
        'label',
        { class: 'sh-inspiration', title: 'Inspiration' },
        check(['inspiration'], { title: 'Inspiration' }),
        el('span', { text: 'Inspiration' })
      ),
      (() => {
        // Sheets v3: guided level-up (SRD class features, HP, slots, spells).
        const b = el('button', { type: 'button', class: 'btn btn-sm btn-primary sh-levelup', text: 'Level up', title: 'Gain a level: hit points, class features, spells', onclick: () => api.levelUp?.() });
        bind(b, () => (b.hidden = !editable() || !api.levelUp || data().level >= 20 || !data().cls));
        return b;
      })()
    ),
    (() => {
      // Multiclass levels (Sheets v3) and concentration.
      const line = el('div', { class: 'sh-heroline' });
      const multi = el('span', { class: 'sh-multiclass', title: 'Class levels' });
      const conc = el('span', { class: 'sh-conc', role: 'status' });
      const concName = el('span');
      const endConc = el('button', { type: 'button', class: 'btn btn-ghost btn-icon btn-sm', text: '✕', title: 'End concentration', 'aria-label': 'End concentration', onclick: () => api.endConcentration?.() });
      conc.append(el('span', { class: 'sh-conc-label', text: 'Concentrating' }), concName, endConc);
      line.append(multi, conc);
      bind(line, () => {
        const list = classesOf(data());
        multi.textContent = list.length >= 2 ? list.map((c) => `${c.name} ${c.level}${c.subclass ? ` (${c.subclass})` : ''}`).join(' / ') : '';
        multi.hidden = !multi.textContent;
        concName.textContent = data().concentration;
        conc.hidden = !data().concentration;
        endConc.hidden = !editable();
        line.hidden = multi.hidden && conc.hidden;
      });
      return line;
    })(),
    el(
      'div',
      { class: 'sh-identity' },
      idField('Class', classInput),
      idField('Subclass', control(['subclass'], { attrs: { list: subList, maxlength: 60 }, label: 'Subclass' })),
      idField('Level', num(['level'], { attrs: { min: 1, max: 20 }, label: 'Level' }), 'narrow'),
      idField('Species', control(['species'], { attrs: { list: `sh-${n}-species`, maxlength: 40 }, label: 'Species' })),
      idField('Background', control(['background'], { attrs: { list: `sh-${n}-bg`, maxlength: 40 }, label: 'Background' })),
      idField('Alignment', control(['alignment'], { attrs: { list: `sh-${n}-align`, maxlength: 30 }, label: 'Alignment' })),
      idField('XP', num(['xp'], { attrs: { min: 0 }, label: 'Experience points' }), 'narrow')
    )
  );
  function idField(label, input, cls = '') {
    return el('label', { class: `sh-idf ${cls}` }, input, el('span', { class: 'sh-idf-label', text: label }));
  }

  // ------------------------------------------------------------ main tab
  const abilities = el(
    'div',
    { class: 'sh-abilities' },
    ABILITIES.map((a) =>
      el(
        'div',
        { class: 'sh-ability' },
        el('div', { class: 'sh-ability-name', text: a.short, title: a.label }),
        rollBtn(() => fmtMod(x.checks[a.key]), { kind: 'ability', key: a.key }, { cls: 'sh-ability-mod', label: `${a.label} check` }),
        num(['abilities', a.key], { cls: 'sh-ability-score', attrs: { min: 1, max: 30 }, label: `${a.label} score` })
      )
    )
  );

  const saves = el(
    'div',
    { class: 'sh-box' },
    el('h4', { class: 'sh-box-title', text: 'Saving throws' }),
    el(
      'ul',
      { class: 'sh-checks' },
      ABILITIES.map((a) =>
        el(
          'li',
          { class: 'sh-checkrow' },
          check(['saves', a.key], { title: `Proficient in ${a.label} saves` }),
          rollBtn(() => fmtMod(x.saves[a.key]), { kind: 'save', key: a.key }, { label: `${a.label} save` }),
          el('span', { class: 'sh-checkrow-name', text: a.label })
        )
      )
    )
  );

  function profCycle(key, label) {
    const btn = el('button', { type: 'button', class: 'sh-prof' });
    btn.addEventListener('click', () => editable() && api.set(['skills', key], ((data().skills[key] ?? 0) + 1) % 3));
    bind(btn, () => {
      const lvl = data().skills[key] ?? 0;
      btn.textContent = PROF_MARK[lvl];
      btn.dataset.level = String(lvl);
      btn.title = `${label}: ${PROF_TEXT[lvl]} (click to change)`;
      btn.disabled = !editable();
    });
    return btn;
  }

  const skills = el(
    'div',
    { class: 'sh-box sh-skills' },
    el('h4', { class: 'sh-box-title', text: 'Skills' }),
    el(
      'ul',
      { class: 'sh-checks' },
      SKILLS.map((s) =>
        el(
          'li',
          { class: 'sh-checkrow' },
          profCycle(s.key, s.label),
          rollBtn(() => fmtMod(x.skills[s.key]), { kind: 'skill', key: s.key }, { label: `${s.label} check` }),
          el('span', { class: 'sh-checkrow-name', text: s.label }),
          el('span', { class: 'sh-checkrow-abl', text: s.ability.toUpperCase() })
        )
      )
    ),
    el(
      'div',
      { class: 'sh-skills-foot' },
      check(['jack'], { label: 'Jack of All Trades', title: 'Add half your proficiency bonus to ability checks you are not proficient in' }),
      el('span', { class: 'sh-passive', title: 'Passive Wisdom (Perception)' }, 'Passive Perception ', live(() => x.passivePerception, 'strong'))
    )
  );

  const stat = (label, content, cls = '') => el('div', { class: `sh-stat ${cls}` }, content, el('span', { class: 'sh-stat-label', text: label }));

  const stats = el(
    'div',
    { class: 'sh-stats' },
    stat('Armor Class', num(['ac'], { cls: 'sh-stat-in', attrs: { min: 0, max: 99 }, label: 'Armor class' }), 'sh-ac'),
    stat(
      'Initiative',
      el(
        'div',
        { class: 'sh-stat-stack' },
        rollBtn(() => fmtMod(x.init), { kind: 'init' }, { cls: 'sh-stat-roll', label: 'Roll initiative' }),
        el('label', { class: 'sh-mini', title: 'Extra initiative bonus (added to DEX)' }, 'bonus ', num(['initBonus'], { cls: 'sh-tiny', attrs: { min: -20, max: 20 }, label: 'Initiative bonus' }))
      )
    ),
    stat('Speed (ft)', num(['speed'], { cls: 'sh-stat-in', attrs: { min: 0, max: 999, step: 5 }, label: 'Speed' })),
    stat('Proficiency', live(() => fmtMod(x.pb), 'span', 'sh-stat-value'))
  );

  // HP block
  const hpQuick = el('input', { class: 'sh-in sh-hpquick', type: 'text', inputmode: 'numeric', placeholder: '−7 / +5', 'aria-label': 'Damage or healing amount', maxlength: 6 });
  function changeHp(kind) {
    const raw = hpQuick.value.trim().replace('−', '-');
    const m = /^([+-]?)(\d{1,5})$/.exec(raw);
    if (!m || !editable()) {
      hpQuick.classList.add('shake');
      setTimeout(() => hpQuick.classList.remove('shake'), 400);
      return;
    }
    const amount = Number(m[2]);
    const heal = kind ? kind === 'heal' : m[1] === '+';
    const d = data();
    const ops = [];
    if (heal) {
      ops.push({ op: 'set', path: ['hp'], value: Math.min(d.hpMax, Math.max(0, d.hp) + amount) });
      if (d.hp <= 0 && amount > 0) {
        ops.push({ op: 'set', path: ['deathSaves', 'success'], value: 0 }, { op: 'set', path: ['deathSaves', 'failure'], value: 0 });
      }
    } else {
      const fromTemp = Math.min(d.hpTemp, amount);
      if (fromTemp) ops.push({ op: 'set', path: ['hpTemp'], value: d.hpTemp - fromTemp });
      ops.push({ op: 'set', path: ['hp'], value: Math.max(0, d.hp - (amount - fromTemp)) });
    }
    api.ops(ops);
    hpQuick.value = '';
  }
  hpQuick.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') changeHp(null);
  });
  const hpBar = el('div', { class: 'sh-hpbar' }, el('span', { class: 'sh-hpbar-fill' }), el('span', { class: 'sh-hpbar-temp' }));
  bind(hpBar, () => {
    const d = data();
    const max = Math.max(1, d.hpMax);
    const pct = Math.max(0, Math.min(1, d.hp / max));
    hpBar.firstChild.style.width = `${pct * 100}%`;
    hpBar.lastChild.style.width = `${Math.min(1, d.hpTemp / max) * 100}%`;
    hpBar.dataset.tier = d.hp <= 0 ? 'down' : pct <= 0.25 ? 'low' : pct <= 0.5 ? 'mid' : 'ok';
  });

  const hp = el(
    'div',
    { class: 'sh-box sh-hp' },
    el('h4', { class: 'sh-box-title', text: 'Hit points' }),
    el(
      'div',
      { class: 'sh-hp-row' },
      el('label', { class: 'sh-hp-cur' }, num(['hp'], { cls: 'sh-hp-big', attrs: { min: -9999, max: 99999 }, label: 'Current hit points' }), el('span', { text: 'Current' })),
      el('span', { class: 'sh-hp-sep', text: '/' }),
      el('label', { class: 'sh-hp-max' }, num(['hpMax'], { cls: 'sh-hp-mid', attrs: { min: 0, max: 99999 }, label: 'Maximum hit points' }), el('span', { text: 'Max' })),
      el('label', { class: 'sh-hp-temp' }, num(['hpTemp'], { cls: 'sh-hp-mid', attrs: { min: 0, max: 99999 }, label: 'Temporary hit points' }), el('span', { text: 'Temp' }))
    ),
    hpBar,
    el(
      'div',
      { class: 'sh-hp-quick' },
      hpQuick,
      el('button', { type: 'button', class: 'btn btn-sm btn-danger', text: 'Damage', onclick: () => changeHp('damage') }),
      el('button', { type: 'button', class: 'btn btn-sm sh-heal', text: 'Heal', onclick: () => changeHp('heal') })
    )
  );
  bind(hp, () => (hp.querySelector('.sh-hp-quick').hidden = !editable()));

  const hitDice = el(
    'div',
    { class: 'sh-box sh-hd' },
    el('h4', { class: 'sh-box-title', text: 'Hit dice' }),
    el(
      'div',
      { class: 'sh-hd-row' },
      el('span', { class: 'sh-hd-left' }, live(() => x.hitDiceLeft, 'strong'), live(() => ` / ${data().level}`, 'span')),
      (() => {
        const sel = control(['hitDie'], { tag: 'select', cls: 'sh-hd-die', options: HIT_DICE.map((v) => ({ value: v, label: v })), label: 'Hit die' });
        bind(sel, () => (sel.hidden = classesOf(data()).length >= 2));
        return sel;
      })(),
      live(() => (classesOf(data()).length >= 2 ? hitDicePools(data()).map((p) => `${p.die} ${p.total - p.used}/${p.total}`).join(' · ') : ''), 'span', 'sh-hd-pools'),
      rollBtn(() => 'Spend', { kind: 'hitdie' }, { cls: 'sh-roll-wide', title: 'Roll a hit die + CON and heal that much', label: 'Spend a hit die' })
    ),
    el('label', { class: 'sh-mini' }, 'used ', num(['hitDiceUsed'], { cls: 'sh-tiny', attrs: { min: 0, max: 20 }, label: 'Hit dice used' }))
  );

  const death = el(
    'div',
    { class: 'sh-box sh-death' },
    el('h4', { class: 'sh-box-title', text: 'Death saves' }),
    el(
      'div',
      { class: 'sh-death-row' },
      el('span', { class: 'sh-death-label', text: 'Successes' }),
      pips(() => data().deathSaves.success, () => 3, (v) => api.set(['deathSaves', 'success'], v), { cls: 'success', label: 'Success' })
    ),
    el(
      'div',
      { class: 'sh-death-row' },
      el('span', { class: 'sh-death-label', text: 'Failures' }),
      pips(() => data().deathSaves.failure, () => 3, (v) => api.set(['deathSaves', 'failure'], v), { cls: 'failure', label: 'Failure' })
    ),
    rollBtn(() => 'Roll death save', { kind: 'deathsave' }, { cls: 'sh-roll-wide', title: 'd20: 10+ succeeds, 1 counts twice, 20 regains 1 HP' })
  );
  bind(death, () => death.classList.toggle('dying', data().hp <= 0));

  // Conditions & exhaustion (F-044: mirrored with every linked token)
  const condChips = CONDITIONS.map((c) => {
    const chip = el('button', {
      type: 'button',
      class: 'sh-cond',
      text: c.label,
      'aria-pressed': 'false',
      onclick: () => editable() && api.set(['conditions', c.key], !data().conditions?.[c.key]),
    });
    bind(chip, () => {
      chip.setAttribute('aria-pressed', String(!!data().conditions?.[c.key]));
      chip.disabled = !editable();
    });
    return chip;
  });
  const exhLabel = live(() => {
    const e = data().exhaustion ?? 0;
    return e ? `Level ${e}: ${EXHAUSTION_EFFECTS[e]}` : EXHAUSTION_EFFECTS[0];
  }, 'small', 'sh-exh-desc');
  const conditions = el(
    'div',
    { class: 'sh-box sh-conds-box' },
    el('h4', { class: 'sh-box-title', text: 'Conditions' }),
    el('div', { class: 'sh-conds', role: 'group', 'aria-label': 'Conditions' }, condChips),
    el(
      'div',
      { class: 'sh-exh' },
      el('span', { class: 'sh-death-label', text: 'Exhaustion' }),
      pips(() => data().exhaustion ?? 0, () => MAX_EXHAUSTION, (v) => api.set(['exhaustion'], v), { cls: 'failure', label: 'Exhaustion' }),
      exhLabel
    )
  );

  // Attacks
  function attackRow(id) {
    const path = (f) => ['attacks', id, f];
    const details = el(
      'div',
      { class: 'sh-attack-details', hidden: true },
      el('label', { class: 'sh-mini' }, 'Ability ', control(path('ability'), {
        tag: 'select',
        options: [...ABILITIES.map((a) => ({ value: a.key, label: a.short })), { value: 'spell', label: 'Spell' }, { value: 'none', label: '—' }],
        label: 'Attack ability',
      })),
      check(path('prof'), { label: 'Proficient' }),
      el('label', { class: 'sh-mini' }, 'Bonus ', num(path('bonus'), { cls: 'sh-tiny', attrs: { min: -20, max: 20 }, label: 'Magic bonus' })),
      el('label', { class: 'sh-mini' }, 'Damage ', control(path('damage'), { cls: 'sh-dice', attrs: { placeholder: '1d8', maxlength: 40 }, label: 'Damage dice' })),
      check(path('damageMod'), { label: '+ mod', title: 'Add the ability modifier to damage' }),
      el('label', { class: 'sh-mini' }, 'Type ', control(path('damageType'), { cls: 'sh-type', attrs: { list: `sh-${n}-dmg`, maxlength: 20 }, label: 'Damage type' })),
      el('label', { class: 'sh-mini' }, 'Range ', control(path('range'), { cls: 'sh-range', attrs: { placeholder: '5 ft', maxlength: 30 }, label: 'Range' })),
      control(path('notes'), { cls: 'sh-notes-in', attrs: { placeholder: 'Notes (properties, effects)', maxlength: 200 }, label: 'Attack notes' }),
      confirmBtn('Delete', 'Really delete?', () => api.ops([{ op: 'remove', path: ['attacks'], id }]), 'btn btn-sm btn-ghost sh-del')
    );
    const toggle = el('button', { type: 'button', class: 'btn btn-ghost btn-icon btn-sm sh-expand', title: 'Edit attack', 'aria-expanded': 'false', text: '✎' });
    toggle.addEventListener('click', () => {
      details.hidden = !details.hidden;
      toggle.setAttribute('aria-expanded', String(!details.hidden));
    });
    const a = () => getPath(data(), ['attacks', id]) ?? {};
    const row = el(
      'li',
      { class: 'sh-attack' },
      el(
        'div',
        { class: 'sh-attack-main' },
        control(path('name'), { cls: 'sh-attack-name', attrs: { maxlength: 60 }, label: 'Attack name' }),
        rollBtn(() => fmtMod(x.attacks[id]?.toHit ?? 0), { kind: 'attack', key: id }, { cls: 'sh-attack-hit', label: 'Attack roll' }),
        rollBtn(
          () => (x.attacks[id]?.damage ? `${x.attacks[id].damage}${a().damageType ? ` ${a().damageType}` : ''}` : '—'),
          (ev) => ({ kind: 'damage', key: id, crit: ev.shiftKey, mode: 'normal' }),
          { cls: 'sh-attack-dmg', title: 'Roll damage · Shift: critical hit (double dice)', label: 'Damage roll' }
        ),
        live(() => a().range || '', 'span', 'sh-attack-range'),
        toggle
      ),
      details
    );
    bind(toggle, () => {
      toggle.hidden = !editable();
      if (!editable()) details.hidden = true;
    });
    return row;
  }
  const attacksList = keyedList(el('ul', { class: 'sh-attacks' }), () => data().attacks, attackRow, 'No attacks yet.');
  const addAttack = el('button', {
    type: 'button',
    class: 'btn btn-sm btn-secondary',
    text: '+ Attack',
    onclick: () => {
      const id = newId();
      api.ops([{ op: 'add', path: ['attacks'], item: { id, name: 'New attack', damage: '1d6' } }]);
      requestAnimationFrame(() => {
        const row = attacksList.children[data().attacks.findIndex((i) => i.id === id)];
        row?.querySelector('.sh-expand')?.click();
        row?.querySelector('.sh-attack-name')?.select();
      });
    },
  });
  bind(addAttack, () => (addAttack.hidden = !editable()));
  const attacks = el(
    'div',
    { class: 'sh-box sh-attacks-box' },
    el('div', { class: 'sh-box-head' }, el('h4', { class: 'sh-box-title', text: 'Attacks' }), addAttack),
    datalist(`sh-${n}-dmg`, DAMAGE_TYPES),
    attacksList
  );

  // ------------------------------------------------ rests & resources (F-033)
  function resourceRow(id) {
    const path = (f) => ['resources', id, f];
    const r = () => getPath(data(), ['resources', id]) ?? { name: '', max: 0, used: 0, recharge: 'long', die: '' };
    const left = live(() => `${r().max - r().used}`, 'strong', 'sh-res-left');
    const spend = el('button', { type: 'button', class: 'btn btn-sm btn-ghost sh-res-btn', text: '−', title: 'Use one', 'aria-label': 'Use one', onclick: () => r().used < r().max && api.set(path('used'), r().used + 1) });
    const back = el('button', { type: 'button', class: 'btn btn-sm btn-ghost sh-res-btn', text: '+', title: 'Regain one', 'aria-label': 'Regain one', onclick: () => r().used > 0 && api.set(path('used'), r().used - 1) });
    const pipBox = pips(() => r().max - r().used, () => (r().max <= 10 ? r().max : 0), (avail) => api.set(path('used'), r().max - avail), { cls: 'res', label: 'Use' });
    const count = el('span', { class: 'sh-res-count' }, spend, left, live(() => ` / ${r().max}`, 'span'), back);
    bind(count, () => {
      count.hidden = r().max <= 10;
      spend.disabled = back.disabled = !editable();
    });
    const details = el(
      'div',
      { class: 'sh-res-details', hidden: true },
      control(path('name'), { cls: 'sh-res-name-in', attrs: { maxlength: 40 }, label: 'Resource name' }),
      el('label', { class: 'sh-mini' }, 'max ', num(path('max'), { cls: 'sh-tiny', attrs: { min: 0, max: 999 }, label: 'Maximum' })),
      control(path('recharge'), { tag: 'select', options: RECHARGES.map((v) => ({ value: v, label: RECHARGE_LABELS[v] })), label: 'Recharge' }),
      el('label', { class: 'sh-mini' }, 'die ', control(path('die'), { cls: 'sh-tiny', attrs: { maxlength: 6, placeholder: 'd6' }, label: 'Die' })),
      confirmBtn('Delete', 'Really delete?', () => api.ops([{ op: 'remove', path: ['resources'], id }]), 'btn btn-sm btn-ghost sh-del')
    );
    const edit = el('button', { type: 'button', class: 'btn btn-ghost btn-icon btn-sm', text: '✎', title: 'Edit resource', 'aria-label': 'Edit resource', onclick: () => (details.hidden = !details.hidden) });
    bind(edit, () => (edit.hidden = !editable()));
    const rech = live(() => (r().recharge === 'short' ? 'SR' : r().recharge === 'long' ? 'LR' : ''), 'span', 'sh-res-recharge');
    bind(rech, () => (rech.title = RECHARGE_LABELS[r().recharge] ?? ''));
    return el(
      'li',
      { class: 'sh-res' },
      el('div', { class: 'sh-res-main' }, live(() => `${r().name}${r().die ? ` (${r().die})` : ''}`, 'span', 'sh-res-name'), rech, pipBox, count, edit),
      details
    );
  }
  function resourcesBox() {
    const add = el('button', {
      type: 'button',
      class: 'btn btn-sm btn-ghost',
      text: '+ Tracker',
      title: 'Track a limited-use feature (Ki, Rage, a magic item charge...)',
      onclick: () => data().resources.length < LIMITS.resources && api.ops([{ op: 'add', path: ['resources'], item: { name: 'New resource', max: 1, recharge: 'long' } }]),
    });
    const shortBtn = el('button', { type: 'button', class: 'btn btn-sm btn-secondary', text: 'Short rest', title: 'Spend hit dice; short-rest features and Pact Magic come back', onclick: () => api.rest?.('short') });
    const longBtn = el('button', { type: 'button', class: 'btn btn-sm btn-secondary', text: 'Long rest', title: 'Regain HP, half your hit dice, spell slots and features', onclick: () => api.rest?.('long') });
    const buttons = el('div', { class: 'sh-rest-buttons' }, shortBtn, longBtn, add);
    bind(buttons, () => {
      buttons.hidden = !editable();
      shortBtn.hidden = longBtn.hidden = !api.rest;
    });
    return el(
      'div',
      { class: 'sh-box sh-resources' },
      el('h4', { class: 'sh-box-title', text: 'Resources & rests' }),
      keyedList(el('ul', { class: 'sh-res-list' }), () => data().resources, resourceRow, 'No limited-use features tracked.'),
      buttons
    );
  }

  // F-068: boxes from other modules (class features): ctx.state.sheetPanels = [{ id, render(view) -> { node, refresh() } | null }].
  // `view` = { sheetId(), data(), editable(), x() }; refresh() runs with every sheet refresh.
  const panels = [];
  for (const p of ctx.state.sheetPanels ?? []) {
    let made = null;
    try {
      made = p.render({ sheetId: () => api.doc().id, data, editable, x: () => x });
    } catch (err) {
      console.error(`[sheets] panel ${p.id} failed`, err);
    }
    if (!made?.node) continue;
    bind(made.node, () => made.refresh?.());
    panels.push(made.node);
  }

  const mainTab = el(
    'div',
    { class: 'sh-main' },
    el('div', { class: 'sh-col sh-col-left' }, abilities, saves),
    el('div', { class: 'sh-col sh-col-mid' }, stats, hp, el('div', { class: 'sh-pair' }, hitDice, death), resourcesBox(), ...panels, conditions, attacks),
    el('div', { class: 'sh-col sh-col-right' }, skills)
  );

  // ----------------------------------------------------------- spells tab
  const spellHead = el(
    'div',
    { class: 'sh-spellhead' },
    el(
      'label',
      { class: 'sh-stat' },
      control(['spellAbility'], {
        tag: 'select',
        cls: 'sh-spell-abl',
        options: [{ value: '', label: 'None' }, { value: 'int', label: 'INT' }, { value: 'wis', label: 'WIS' }, { value: 'cha', label: 'CHA' }],
        label: 'Spellcasting ability',
      }),
      el('span', { class: 'sh-stat-label', text: 'Spellcasting ability' })
    ),
    stat('Spell save DC', live(() => x.spellDC ?? '—', 'span', 'sh-stat-value')),
    // F-068: multiclass casters use each class's own ability for that class's spells.
    (() => {
      const line = live(
        () =>
          Object.keys(x.spellByClass ?? {}).length >= 2
            ? Object.entries(x.spellByClass).map(([c, s]) => `${c} (${s.ability.toUpperCase()}): DC ${s.dc}, ${fmtMod(s.attack)}`).join(' · ')
            : '',
        'span',
        'sh-spell-perclass'
      );
      bind(line, () => (line.hidden = !line.textContent));
      return line;
    })(),
    stat('Spell attack', rollBtn(() => (x.spellAttack === null ? '—' : fmtMod(x.spellAttack)), { kind: 'spellattack' }, { cls: 'sh-stat-roll', label: 'Spell attack roll' })),
    (() => {
      const b = el('button', {
        type: 'button',
        class: 'btn btn-sm btn-secondary sh-autoslots',
        text: 'Set slots from class & level',
        title: 'Fill slot maximums from the SRD tables for your class and level',
        onclick: () => {
          const d = data();
          if (!findClass(d.cls)?.caster) return api.toast('Pick a spellcasting SRD class first', { type: 'error' });
          const slots = slotsFor(d.cls, d.level);
          api.ops(SPELL_LEVELS.map((l) => ({ op: 'set', path: ['slots', String(l), 'max'], value: slots[l] })));
          api.toast(`Slots set for a level ${d.level} ${findClass(d.cls).name}`, { type: 'success' });
        },
      });
      bind(b, () => (b.hidden = !editable()));
      return b;
    })()
  );

  function slotCell(level) {
    const L = String(level);
    const slot = () => data().slots[L];
    const cell = el(
      'div',
      { class: 'sh-slot' },
      el('span', { class: 'sh-slot-level', text: String(level) }),
      pips(() => slot().max - slot().used, () => slot().max, (avail) => api.set(['slots', L, 'used'], slot().max - avail), { cls: 'slots', label: `Level ${level} slot` }),
      el('label', { class: 'sh-mini', title: 'Slots at this level' }, 'max ', num(['slots', L, 'max'], { cls: 'sh-tiny', attrs: { min: 0, max: 9 }, label: `Level ${level} slots` }))
    );
    bind(cell, () => cell.classList.toggle('empty', slot().max === 0));
    return cell;
  }
  const slotsBox = el(
    'div',
    { class: 'sh-box' },
    el('h4', { class: 'sh-box-title', text: 'Spell slots', title: 'Lit gems are slots still available; click to spend or recover' }),
    el('div', { class: 'sh-slots' }, SPELL_LEVELS.map(slotCell)),
    (() => {
      const b = el('button', {
        type: 'button',
        class: 'btn btn-sm btn-ghost',
        text: 'Recover all slots',
        onclick: () => api.ops(SPELL_LEVELS.map((l) => ({ op: 'set', path: ['slots', String(l), 'used'], value: 0 }))),
      });
      bind(b, () => (b.hidden = !editable()));
      return b;
    })()
  );

  // Warlock Pact Magic (Sheets v3): all slots of one level, back on a short rest.
  const pactBox = el(
    'div',
    { class: 'sh-box sh-pact' },
    el('h4', { class: 'sh-box-title', text: 'Pact Magic', title: 'Warlock slots: all of one level, recovered on a short or long rest' }),
    el(
      'div',
      { class: 'sh-slot' },
      live(() => `${data().pact.level || '—'}`, 'span', 'sh-slot-level'),
      pips(() => data().pact.max - data().pact.used, () => data().pact.max, (avail) => api.set(['pact', 'used'], data().pact.max - avail), { cls: 'slots pact', label: 'Pact slot' }),
      el('label', { class: 'sh-mini' }, 'level ', num(['pact', 'level'], { cls: 'sh-tiny', attrs: { min: 0, max: 5 }, label: 'Pact slot level' })),
      el('label', { class: 'sh-mini' }, 'max ', num(['pact', 'max'], { cls: 'sh-tiny', attrs: { min: 0, max: 4 }, label: 'Pact slots' }))
    )
  );
  bind(pactBox, () => (pactBox.hidden = data().pact.max === 0 && !/warlock/i.test(classesOf(data()).map((c) => c.name).join(' '))));

  function spellRow(id) {
    const path = (f) => ['spells', id, f];
    const s = () => getPath(data(), ['spells', id]) ?? { level: 0 };
    // Sheets v3: Cast opens the cast dialog (slot / upcast, attack or save, concentration).
    const cast = el('button', { type: 'button', class: 'btn btn-sm btn-ghost sh-cast', text: 'Cast', title: 'Cast: spend a slot (choose the level), roll or ask for saves' });
    cast.addEventListener('click', () => {
      if (api.cast) return void api.cast(id);
      const lvl = String(s().level);
      const slot = data().slots[lvl];
      if (!slot || slot.used >= slot.max) return api.toast(`No level ${lvl} slots left`, { type: 'error' });
      api.set(['slots', lvl, 'used'], slot.used + 1);
      api.toast(`${s().name}: spent a level ${lvl} slot`);
    });
    bind(cast, () => {
      cast.hidden = (s().level === 0 && !s().srd && !s().attack && !s().roll) || !editable();
    });
    const info = el('button', { type: 'button', class: 'btn btn-ghost btn-icon btn-sm sh-spell-info', text: 'i', title: 'Spell description', 'aria-label': 'Spell description', onclick: () => api.spellInfo?.(s().srd) });
    bind(info, () => (info.hidden = !s().srd || !api.spellInfo));
    const atk = rollBtn(() => (x.spellAttack === null ? 'Atk' : `Atk ${fmtMod(x.spellAttack)}`), { kind: 'spellattack', key: id }, { cls: 'sh-spell-atk', label: 'Spell attack roll' });
    bind(atk, () => (atk.hidden = !s().attack));
    const rollDice = rollBtn(() => s().roll || '', (ev) => ({ kind: 'spell', key: id, crit: ev.shiftKey, mode: 'normal' }), {
      cls: 'sh-spell-roll',
      title: 'Roll this spell’s dice · Shift: critical hit',
      label: 'Roll spell dice',
    });
    bind(rollDice, () => (rollDice.hidden = !s().roll));
    const details = el(
      'div',
      { class: 'sh-spell-details', hidden: true },
      el('label', { class: 'sh-mini' }, 'Level ', control(path('level'), { tag: 'select', options: LEVEL_NAMES.map((l, i) => ({ value: String(i), label: i ? String(i) : 'Cantrip' })), label: 'Spell level' })),
      el('label', { class: 'sh-mini' }, 'Dice ', control(path('roll'), { cls: 'sh-dice', attrs: { placeholder: '8d6', maxlength: 40 }, label: 'Spell dice' })),
      check(path('attack'), { label: 'Spell attack' }),
      check(path('ritual'), { label: 'Ritual' }),
      check(path('concentration'), { label: 'Concentration' }),
      control(path('notes'), { cls: 'sh-notes-in', attrs: { placeholder: 'Notes (range, components, effect)', maxlength: 300 }, label: 'Spell notes' }),
      confirmBtn('Delete', 'Really delete?', () => api.ops([{ op: 'remove', path: ['spells'], id }]), 'btn btn-sm btn-ghost sh-del')
    );
    const toggle = el('button', { type: 'button', class: 'btn btn-ghost btn-icon btn-sm sh-expand', title: 'Edit spell', 'aria-expanded': 'false', text: '✎' });
    toggle.addEventListener('click', () => {
      details.hidden = !details.hidden;
      toggle.setAttribute('aria-expanded', String(!details.hidden));
    });
    bind(toggle, () => {
      toggle.hidden = !editable();
      if (!editable()) details.hidden = true;
    });
    const tags = el('span', { class: 'sh-spell-tags' });
    bind(tags, () => {
      const t = [s().always ? 'A' : '', s().ritual ? 'R' : '', s().concentration ? 'C' : ''].filter(Boolean).join(' ');
      if (tags.textContent !== t) tags.textContent = t;
      tags.title = [s().always ? `Always prepared${s().source ? ` (${s().source})` : ''}` : '', s().ritual ? 'Ritual' : '', s().concentration ? 'Concentration' : ''].filter(Boolean).join(', ');
    });
    const notes = live(() => s().notes || '', 'span', 'sh-spell-notes');
    return el(
      'li',
      { class: 'sh-spell' },
      el(
        'div',
        { class: 'sh-spell-main' },
        check(path('prepared'), { title: 'Prepared' }),
        control(path('name'), { cls: 'sh-spell-name', attrs: { maxlength: 60 }, label: 'Spell name' }),
        tags,
        notes,
        info,
        atk,
        rollDice,
        cast,
        toggle
      ),
      details
    );
  }

  const spellGroups = el(
    'div',
    { class: 'sh-spellgroups' },
    [0, ...SPELL_LEVELS].map((level) => {
      const list = keyedList(el('ul', { class: 'sh-spells' }), () => data().spells.filter((s) => s.level === level), spellRow);
      const group = el('section', { class: 'sh-spellgroup' }, el('h5', { class: 'sh-spellgroup-title', text: LEVEL_NAMES[level] }), list);
      bind(group, () => {
        group.hidden = !data().spells.some((s) => s.level === level);
      });
      return group;
    })
  );
  const spellsEmpty = el('p', { class: 'empty-note', text: 'No spells yet. Add cantrips and spells you know or have prepared.' });
  bind(spellsEmpty, () => (spellsEmpty.hidden = data().spells.length > 0));

  const newSpellLevel = el('select', { class: 'sh-in sh-newspell-level', 'aria-label': 'Level of the new spell' }, LEVEL_NAMES.map((l, i) => el('option', { value: String(i), text: i ? `Level ${i}` : 'Cantrip' })));
  const newSpellName = el('input', { class: 'sh-in', placeholder: 'Spell name', maxlength: 60, 'aria-label': 'New spell name' });
  const addSpell = () => {
    const name = newSpellName.value.trim() || 'New spell';
    api.ops([{ op: 'add', path: ['spells'], item: { name, level: Number(newSpellLevel.value) } }]);
    newSpellName.value = '';
    newSpellName.focus();
  };
  newSpellName.addEventListener('keydown', (ev) => ev.key === 'Enter' && addSpell());
  const browseBtn = el('button', { type: 'button', class: 'btn btn-sm btn-primary', text: 'Browse SRD spells', title: 'Search the SRD 5.1 spell list and add spells (B)', onclick: () => api.browse?.() });
  const spellAdder = el('div', { class: 'sh-adder' }, browseBtn, newSpellLevel, newSpellName, el('button', { type: 'button', class: 'btn btn-sm btn-secondary', text: '+ Custom', onclick: addSpell }));
  bind(spellAdder, () => {
    spellAdder.hidden = !editable();
    browseBtn.hidden = !api.browse;
  });

  const spellsTab = el('div', { class: 'sh-spellstab' }, spellHead, slotsBox, pactBox, el('div', { class: 'sh-box' }, el('h4', { class: 'sh-box-title', text: 'Spells' }), spellAdder, spellsEmpty, spellGroups));

  // -------------------------------------------------------- inventory tab
  const currency = el(
    'div',
    { class: 'sh-currency' },
    CURRENCIES.map((c) =>
      el('label', { class: `sh-coin coin-${c.key}`, title: c.name }, num(['currency', c.key], { cls: 'sh-coin-in', attrs: { min: 0 }, label: `${c.name} pieces` }), el('span', { text: c.label }))
    )
  );
  function itemRow(id) {
    const path = (f) => ['inventory', id, f];
    return el(
      'li',
      { class: 'sh-item' },
      check(path('equipped'), { title: 'Equipped' }),
      control(path('name'), { cls: 'sh-item-name', attrs: { maxlength: 60 }, label: 'Item name' }),
      el('label', { class: 'sh-mini', title: 'Quantity' }, '×', num(path('qty'), { cls: 'sh-tiny', attrs: { min: 0 }, label: 'Quantity' })),
      el('label', { class: 'sh-mini', title: 'Weight each (lb)' }, num(path('weight'), { cls: 'sh-tiny', attrs: { min: 0, step: 0.25 }, label: 'Weight' }), 'lb'),
      control(path('notes'), { cls: 'sh-item-notes', attrs: { placeholder: 'Notes', maxlength: 200 }, label: 'Item notes' }),
      (() => {
        const b = confirmBtn('✕', '?', () => api.ops([{ op: 'remove', path: ['inventory'], id }]), 'btn btn-ghost btn-icon btn-sm sh-del');
        b.title = 'Remove item (click twice)';
        bind(b, () => (b.hidden = !editable()));
        return b;
      })()
    );
  }
  const newItemName = el('input', { class: 'sh-in', placeholder: 'Item name', maxlength: 60, 'aria-label': 'New item name' });
  const addItem = () => {
    api.ops([{ op: 'add', path: ['inventory'], item: { name: newItemName.value.trim() || 'Item' } }]);
    newItemName.value = '';
    newItemName.focus();
  };
  newItemName.addEventListener('keydown', (ev) => ev.key === 'Enter' && addItem());
  const itemAdder = el('div', { class: 'sh-adder' }, newItemName, el('button', { type: 'button', class: 'btn btn-sm btn-secondary', text: '+ Item', onclick: addItem }));
  bind(itemAdder, () => (itemAdder.hidden = !editable()));
  const weightLine = live(() => `Carrying ${x.weight} lb of ${x.capacity} lb`, 'p', 'sh-weight');
  bind(weightLine, () => weightLine.classList.toggle('over', x.weight > x.capacity));
  const inventoryTab = el(
    'div',
    { class: 'sh-invtab' },
    el('div', { class: 'sh-box' }, el('h4', { class: 'sh-box-title', text: 'Coins' }), currency),
    el(
      'div',
      { class: 'sh-box' },
      el('h4', { class: 'sh-box-title', text: 'Equipment' }),
      itemAdder,
      keyedList(el('ul', { class: 'sh-items' }), () => data().inventory, itemRow, 'Your pack is empty.'),
      weightLine
    )
  );

  // ------------------------------------------------------- features tab
  const area = (path, title, placeholder, rows) =>
    el('label', { class: 'sh-box sh-area' }, el('h4', { class: 'sh-box-title', text: title }), control(path, { tag: 'textarea', cls: 'sh-textarea', attrs: { rows, placeholder, maxlength: path[0] === 'proficiencies' ? 4000 : 12000 }, label: title }));
  // SRD features & traits (Sheets v3: added by the builder and level-up).
  function featureRow(id) {
    const f = () => getPath(data(), ['featureList', id]) ?? { name: '', text: '' };
    const body = live(() => f().text, 'div', 'sh-feature-text');
    const head = el('summary', { class: 'sh-feature-head' }, live(() => f().name, 'strong'), live(() => (f().source ? ` · ${f().source}` : ''), 'span', 'sh-feature-src'));
    const del = confirmBtn('Remove', 'Really remove?', () => api.ops([{ op: 'remove', path: ['featureList'], id }]), 'btn btn-sm btn-ghost sh-del');
    bind(del, () => (del.hidden = !editable()));
    return el('li', { class: 'sh-feature' }, el('details', {}, head, body, del));
  }
  const featureCards = el(
    'div',
    { class: 'sh-box sh-features' },
    el('h4', { class: 'sh-box-title', text: 'Class features & traits (SRD)' }),
    keyedList(el('ul', { class: 'sh-feature-list' }), () => data().featureList, featureRow)
  );
  bind(featureCards, () => (featureCards.hidden = data().featureList.length === 0));
  const featuresTab = el(
    'div',
    { class: 'sh-feattab' },
    featureCards,
    area(['features'], 'Features & traits', 'Class features, species traits, feats…', 12),
    area(['proficiencies'], 'Proficiencies & languages', 'Armor, weapons, tools, languages…', 5),
    area(['notes'], 'Notes', 'Backstory, allies, quests, anything else…', 10)
  );

  // ---------------------------------------------------------- inner tabs
  const panes = [
    { id: 'main', label: 'Character', node: mainTab },
    { id: 'spells', label: 'Spells', node: spellsTab },
    { id: 'inventory', label: 'Inventory', node: inventoryTab },
    { id: 'features', label: 'Features & Notes', node: featuresTab },
  ];
  const tabBar = el('div', { class: 'sh-tabs', role: 'tablist' });
  const body = el('div', { class: 'sh-body' });
  function showPane(id) {
    for (const p of panes) {
      const on = p.id === id;
      p.button.classList.toggle('active', on);
      p.button.setAttribute('aria-selected', String(on));
      p.node.hidden = !on;
    }
  }
  for (const p of panes) {
    p.button = el('button', { type: 'button', class: 'sh-tab', role: 'tab', text: p.label, onclick: () => showPane(p.id) });
    tabBar.append(p.button);
    p.node.classList.add('sh-pane');
    body.append(p.node);
  }
  showPane('main');

  const footer = el('p', { class: 'sh-srd', text: SRD_ATTRIBUTION });

  const root = el('div', { class: 'sh-sheet' }, hero, el('div', { class: 'sh-tabbar' }, tabBar, modeBar, lastRoll), body, footer);

  return {
    node: root,
    refresh,
    showRoll,
    showPane,
    get mode() {
      return mode;
    },
  };
}
