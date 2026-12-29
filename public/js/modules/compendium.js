// Bestiary (F-011): searchable SRD 5.1 monster compendium + GM homebrew.
//
// GM only. The Bestiary tab lists monsters (search by name/type, filter by
// type, size and CR range). Clicking one opens a classic stat block in a
// floating window over the board; its attack bonuses, damage and dice are
// clickable and roll through the dice service (Shift = advantage / critical,
// Alt = disadvantage). "Add to map" (or dragging a row onto the board) asks the
// server to spawn tokens with HP from the stat block (average or rolled),
// staged on the GM layer by default.
//
// Server: GET /api/compendium/srd; socket compendium:spawn,
// compendium:homebrew:save / :delete; events compendium:homebrew:state / :saved / :removed.

const DRAG_MIME = 'application/x-rollhaven-monster';
const SIZES = ['Tiny', 'Small', 'Medium', 'Large', 'Huge', 'Gargantuan'];
const SIZE_CELLS = { Tiny: 0.5, Small: 1, Medium: 1, Large: 2, Huge: 3, Gargantuan: 4 };
const TYPES = ['aberration', 'beast', 'celestial', 'construct', 'dragon', 'elemental', 'fey', 'fiend', 'giant', 'humanoid', 'monstrosity', 'ooze', 'plant', 'undead'];
const CRS = ['0', '1/8', '1/4', '1/2', ...Array.from({ length: 30 }, (_, i) => String(i + 1))];
const ABILITIES = ['str', 'dex', 'con', 'int', 'wis', 'cha'];
const ABILITY_NAMES = { str: 'Strength', dex: 'Dexterity', con: 'Constitution', int: 'Intelligence', wis: 'Wisdom', cha: 'Charisma' };
const SKILLS = ['Acrobatics', 'Animal Handling', 'Arcana', 'Athletics', 'Deception', 'History', 'Insight', 'Intimidation', 'Investigation', 'Medicine', 'Nature', 'Perception', 'Performance', 'Persuasion', 'Religion', 'Sleight of Hand', 'Stealth', 'Survival'];
const PLACEMENTS = [
  { value: 'gm', label: 'GM layer (staged, hidden)' },
  { value: 'hidden', label: 'Tokens layer, hidden' },
  { value: 'tokens', label: 'Tokens layer, visible' },
];
const MAX_WINDOWS = 4;
const PREFS_KEY = 'rollhaven:compendium';

// ------------------------------------------------------------ pure helpers

export const crValue = (cr) => (String(cr).includes('/') ? Number(String(cr).split('/')[0]) / Number(String(cr).split('/')[1]) : Number(cr));
export const abilityMod = (score) => Math.floor((score - 10) / 2);
export const signed = (n) => (n >= 0 ? `+${n}` : `${n}`);
/** Swarms of Tiny beasts count as beasts when filtering by type. */
export const baseType = (type) => (/^swarm of /i.test(type) ? type.replace(/^swarm of \w+ /i, '').replace(/s$/, '') : type);
export const proficiencyForCr = (cr) => Math.max(2, Math.floor((Math.max(1, crValue(cr)) - 1) / 4) + 2);

/** Filter + order a monster list (same rules as the server's search). */
/** A random entry of a list (null when empty). `rnd` is injectable for tests. */
export function pickRandom(list, rnd = Math.random) {
  if (!list?.length) return null;
  return list[Math.min(list.length - 1, Math.floor(rnd() * list.length))];
}

export function filterMonsters(list, { q = '', type = '', size = '', crMin = '', crMax = '', source = 'all' } = {}) {
  const query = q.trim().toLowerCase();
  const lo = crMin === '' ? -1 : crValue(crMin);
  const hi = crMax === '' ? 99 : crValue(crMax);
  const out = list.filter(
    (m) =>
      (source === 'all' || (source === 'homebrew') === !!m.homebrew) &&
      (!type || baseType(m.type) === type) &&
      (!size || m.size === size) &&
      m.crValue >= lo &&
      m.crValue <= hi &&
      (!query || m.name.toLowerCase().includes(query) || m.type.toLowerCase().includes(query) || (m.subtype ?? '').toLowerCase().includes(query))
  );
  const starts = (m) => m.name.toLowerCase().startsWith(query);
  return out.sort((a, b) => (query && starts(a) !== starts(b) ? (starts(a) ? -1 : 1) : a.name.localeCompare(b.name)));
}

const ROLL_RE = /([+-]\d+) to hit|(\d+) \((\d+d\d+(?: ?[+-] ?\d+)?)\)(?: ([a-z]+) damage)?|\b(\d*d\d+(?: ?[+-] ?\d+)?)\b|\bDC (\d+)(?: (Strength|Dexterity|Constitution|Intelligence|Wisdom|Charisma)\b)?/g;

/**
 * Split stat-block prose into text and rollable pieces:
 *   { t: 'text', text } | { t: 'hit', text, bonus } | { t: 'dmg', text, dice, type } |
 *   { t: 'dice', text, dice } | { t: 'dc', text, dc, ability }
 */
export function segments(text) {
  const out = [];
  const s = String(text ?? '');
  let last = 0;
  for (const m of s.matchAll(ROLL_RE)) {
    if (m.index > last) out.push({ t: 'text', text: s.slice(last, m.index) });
    if (m[1] !== undefined) out.push({ t: 'hit', text: m[0], bonus: Number(m[1]) });
    else if (m[2] !== undefined) {
      // Keep the trailing "slashing damage" words as plain text; they only label the roll.
      const chip = `${m[2]} (${m[3]})`;
      out.push({ t: 'dmg', text: chip, dice: m[3].replace(/\s+/g, ''), type: m[4] ?? '' });
      if (m[0].length > chip.length) out.push({ t: 'text', text: m[0].slice(chip.length) });
    } else if (m[5] !== undefined) {
      const dice = m[5].replace(/\s+/g, '');
      out.push({ t: 'dice', text: m[0], dice: dice.startsWith('d') ? `1${dice}` : dice });
    } else out.push({ t: 'dc', text: m[0], dc: Number(m[6]), ability: m[7] ?? '' });
    last = m.index + m[0].length;
  }
  if (last < s.length) out.push({ t: 'text', text: s.slice(last) });
  return out;
}

/** Double the dice of a damage formula for a critical hit: "2d6+3" -> "4d6+3". */
export const critical = (dice) => dice.replace(/(\d+)d(\d+)/g, (_, n, s) => `${Number(n) * 2}d${s}`);

/** "Perception +4, Stealth +6" -> { Perception: 4, Stealth: 6 } (throws on unknown skills). */
export function parseSkills(text) {
  const out = {};
  for (const part of String(text ?? '').split(',')) {
    if (!part.trim()) continue;
    const m = /^\s*([A-Za-z ]+?)\s*([+-]\s*\d+)\s*$/.exec(part);
    const skill = m && SKILLS.find((s) => s.toLowerCase() === m[1].toLowerCase());
    if (!skill) throw new Error(`Unknown skill “${part.trim()}”. Use e.g. “Perception +4, Stealth +6”.`);
    out[skill] = Number(m[2].replace(/\s+/g, ''));
  }
  return out;
}

export const typeLine = (m) => `${m.size} ${m.type}${m.subtype ? ` (${m.subtype})` : ''}, ${m.alignment}`;

// ------------------------------------------------------------------ module

export function init(ctx) {
  const { el, ui, socket, bus, board, api } = ctx;
  if (!ctx.isGM()) return; // the bestiary is GM prep material (and homebrew is secret)
  ui.stylesheet('/css/modules/compendium.css');

  // ---------------------------------------------------------------- state
  let srd = null; // { attribution, monsters }
  let loading = null;
  let homebrew = [];
  const prefs = loadPrefs();
  const filters = { q: '', type: '', size: '', crMin: '', crMax: '', source: 'all' };
  const windows = []; // { node, body, monsterId, pinned }

  function loadPrefs() {
    try {
      return { placement: 'gm', hp: 'average', count: 1, gmRolls: true, sheet: true, ...JSON.parse(localStorage.getItem(PREFS_KEY) || '{}') };
    } catch {
      return { placement: 'gm', hp: 'average', count: 1, gmRolls: true, sheet: true };
    }
  }
  const savePrefs = () => {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    } catch {
      /* private mode */
    }
  };

  const allMonsters = () => [...(srd?.monsters ?? []), ...homebrew];
  const findMonster = (id) => homebrew.find((m) => m.id === id) ?? srd?.monsters.find((m) => m.id === id) ?? null;

  function ensureLoaded() {
    if (srd) return Promise.resolve(srd);
    if (!loading) {
      loading = api
        .get('/api/compendium/srd')
        .then((data) => {
          srd = { attribution: data.attribution, monsters: data.monsters.map((m) => ({ ...m, homebrew: false })) };
          attributionNode.textContent = data.attribution;
          renderList();
          return srd;
        })
        .catch((err) => {
          loading = null;
          listNode.replaceChildren(el('p', { class: 'cmp-empty muted', text: `Could not load the bestiary: ${err.message}` }));
          throw err;
        });
    }
    return loading;
  }

  // ------------------------------------------------------------- the tab
  ui.tab('bestiary', { label: 'Bestiary', order: 50, icon: '♞' });
  const body = ui.section('bestiary', { id: 'compendium', order: 10, grow: true });

  const searchInput = el('input', { class: 'cmp-search', type: 'search', placeholder: 'Search monsters…', 'aria-label': 'Search monsters', spellcheck: 'false', autocomplete: 'off' });
  const select = (label, options, key) => {
    const node = el('select', { class: 'cmp-select', 'aria-label': label, title: label }, options.map(([v, t]) => el('option', { value: v, text: t })));
    node.addEventListener('change', () => {
      filters[key] = node.value;
      renderList();
    });
    return node;
  };
  const typeSel = select('Creature type', [['', 'Any type'], ...TYPES.map((t) => [t, t[0].toUpperCase() + t.slice(1)])], 'type');
  const sizeSel = select('Size', [['', 'Any size'], ...SIZES.map((s) => [s, s])], 'size');
  const crMinSel = select('Minimum challenge rating', [['', 'CR min'], ...CRS.map((c) => [c, `CR ${c}`])], 'crMin');
  const crMaxSel = select('Maximum challenge rating', [['', 'CR max'], ...CRS.map((c) => [c, `CR ${c}`])], 'crMax');

  const sourceButtons = [['all', 'All'], ['srd', 'SRD'], ['homebrew', 'Homebrew']].map(([v, t]) =>
    el('button', {
      class: `btn btn-sm cmp-src${v === filters.source ? ' active' : ''}`,
      type: 'button',
      text: t,
      'aria-pressed': String(v === filters.source),
      dataset: { src: v },
      onclick: () => {
        filters.source = v;
        for (const b of sourceButtons) {
          b.classList.toggle('active', b.dataset.src === v);
          b.setAttribute('aria-pressed', String(b.dataset.src === v));
        }
        renderList();
      },
    })
  );
  const resetBtn = el('button', {
    class: 'btn btn-ghost btn-sm', type: 'button', text: 'Reset', title: 'Clear search and filters',
    onclick: () => {
      Object.assign(filters, { q: '', type: '', size: '', crMin: '', crMax: '' });
      searchInput.value = typeSel.value = sizeSel.value = crMinSel.value = crMaxSel.value = '';
      renderList();
    },
  });

  // "Monster of the moment": a random stat block from the current results (filters apply).
  const randomBtn = el('button', {
    class: 'btn btn-ghost btn-sm', type: 'button', text: '⚄', 'aria-label': 'Random monster', title: 'Monster of the moment: open a random monster from the current results',
    onclick: () => {
      const m = pickRandom(filterMonsters(allMonsters(), filters));
      if (m) openMonster(m.id);
      else ui.toast('No monster matches these filters');
    },
  });

  let searchTimer = 0;
  searchInput.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      filters.q = searchInput.value;
      renderList();
    }, 80);
  });
  searchInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      const first = listNode.querySelector('.cmp-row');
      if (first) openMonster(first.dataset.id);
    }
  });

  const countNode = el('span', { class: 'cmp-count muted' });
  const listNode = el('div', { class: 'cmp-list', role: 'list', 'aria-label': 'Monsters' }, el('p', { class: 'cmp-empty muted', text: 'Opening the tome…' }));

  // Placement options (shared by "Add to map", the row buttons and drag & drop).
  const placementSel = el('select', { class: 'cmp-select', 'aria-label': 'Where new monster tokens go' }, PLACEMENTS.map((p) => el('option', { value: p.value, text: p.label })));
  placementSel.value = prefs.placement;
  placementSel.addEventListener('change', () => {
    prefs.placement = placementSel.value;
    savePrefs();
  });
  const hpSel = el('select', { class: 'cmp-select', 'aria-label': 'Hit points for new tokens' }, el('option', { value: 'average', text: 'Average HP' }), el('option', { value: 'roll', text: 'Rolled HP' }));
  hpSel.value = prefs.hp;
  hpSel.addEventListener('change', () => {
    prefs.hp = hpSel.value;
    savePrefs();
  });
  const countInput = el('input', { class: 'cmp-count-input', type: 'number', min: 1, max: 20, step: 1, value: String(prefs.count), 'aria-label': 'How many to place', title: 'How many to place' });
  countInput.addEventListener('change', () => {
    prefs.count = Math.max(1, Math.min(20, Math.trunc(Number(countInput.value) || 1)));
    countInput.value = String(prefs.count);
    savePrefs();
  });

  // F-044: each placed monster gets its own private NPC sheet, linked to the token (rollable attacks).
  const sheetBox = el('input', { type: 'checkbox', checked: prefs.sheet !== false, 'aria-label': 'Create a linked NPC sheet for each monster' });
  sheetBox.addEventListener('change', () => {
    prefs.sheet = sheetBox.checked;
    savePrefs();
  });

  const attributionNode = el('p', { class: 'cmp-attribution' });

  body.append(
    el('div', { class: 'cmp-toolbar' },
      el('div', { class: 'cmp-search-row' }, searchInput, randomBtn, el('button', { class: 'btn btn-secondary btn-sm', type: 'button', text: '+ New', title: 'Create a homebrew monster', onclick: () => openEditor() })),
      el('div', { class: 'cmp-filters' }, typeSel, sizeSel, crMinSel, crMaxSel),
      el('div', { class: 'cmp-filter-row' }, el('div', { class: 'cmp-srcs', role: 'group', 'aria-label': 'Source' }, sourceButtons), countNode, resetBtn)),
    listNode,
    el('div', { class: 'cmp-place' },
      el('div', { class: 'cmp-place-title', text: 'Placing monsters' }),
      el('div', { class: 'cmp-place-row' }, placementSel),
      el('div', { class: 'cmp-place-row' }, hpSel, el('label', { class: 'cmp-count-wrap' }, el('span', { text: '×' }), countInput)),
      el('label', { class: 'cmp-place-row cmp-sheet-opt', title: 'Private to the GM; deleted with its last token' }, sheetBox, el('span', { text: 'Linked NPC sheet (rollable attacks)' })),
      el('small', { class: 'hint', text: 'Drag a monster onto the map, or use ⊕. Tokens get the stat block’s HP (GM-only bar).' })),
    attributionNode
  );

  function renderList() {
    if (!srd) return;
    const results = filterMonsters(allMonsters(), filters);
    countNode.textContent = `${results.length} ${results.length === 1 ? 'creature' : 'creatures'}`;
    if (!results.length) {
      listNode.replaceChildren(el('p', { class: 'cmp-empty muted', text: filters.source === 'homebrew' && !homebrew.length ? 'No homebrew monsters yet. Press “+ New” to create one.' : 'Nothing lurks here. Try a broader search.' }));
      return;
    }
    listNode.replaceChildren(...results.map(row));
  }

  function row(m) {
    const node = el(
      'div',
      { class: `cmp-row${m.homebrew ? ' is-homebrew' : ''}`, role: 'listitem', tabindex: '0', draggable: 'true', dataset: { id: m.id }, title: `${m.name}: drag onto the map to place` },
      el('span', { class: 'cmp-cr', title: `Challenge ${m.cr} (${m.xp.toLocaleString()} XP)`, text: m.cr }),
      el('span', { class: 'cmp-row-main' },
        el('span', { class: 'cmp-row-name', text: m.name }),
        el('span', { class: 'cmp-row-meta', text: `${m.size} ${m.type}${m.homebrew ? ' · homebrew' : ''}` })),
      el('button', {
        class: 'btn btn-ghost btn-icon cmp-row-add', type: 'button', title: `Add ${m.name} to the map`, 'aria-label': `Add ${m.name} to the map`, text: '⊕',
        onclick: (ev) => {
          ev.stopPropagation();
          spawnAtView(m);
        },
      })
    );
    node.addEventListener('click', () => openMonster(m.id));
    node.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        openMonster(m.id);
      }
    });
    node.addEventListener('dragstart', (ev) => {
      ev.dataTransfer.setData(DRAG_MIME, m.id);
      ev.dataTransfer.setData('text/plain', m.name);
      ev.dataTransfer.effectAllowed = 'copy';
      document.body.classList.add('cmp-dragging');
    });
    node.addEventListener('dragend', () => document.body.classList.remove('cmp-dragging'));
    return node;
  }

  bus.on('ui:tab', (id) => {
    if (id === 'bestiary') ensureLoaded().catch(() => {});
  });
  if (ui.activeTab === 'bestiary') ensureLoaded().catch(() => {});

  // ------------------------------------------------------------- homebrew
  socket.on('compendium:homebrew:state', ({ monsters }) => {
    homebrew = (monsters ?? []).map((m) => ({ ...m, homebrew: true }));
    renderList();
    refreshWindows();
  });
  socket.on('compendium:homebrew:saved', ({ monster }) => {
    const m = { ...monster, homebrew: true };
    const i = homebrew.findIndex((x) => x.id === m.id);
    if (i >= 0) homebrew[i] = m;
    else homebrew.unshift(m);
    renderList();
    refreshWindows();
  });
  socket.on('compendium:homebrew:removed', ({ id }) => {
    homebrew = homebrew.filter((m) => m.id !== id);
    for (const w of [...windows]) if (w.monsterId === id) closeWindow(w);
    renderList();
  });

  // ---------------------------------------------------------------- rolls
  async function roll(expression, label) {
    try {
      const visibility = prefs.gmRolls ? 'gm' : ctx.state.rollVisibility ?? 'public';
      await socket.request('dice:roll', { expression, label: label.slice(0, 80), visibility });
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    }
  }

  const d20 = (bonus, ev) => {
    const mod = bonus ? signed(bonus) : '';
    if (ev?.shiftKey) return { expr: `2d20kh1${mod}`, tag: ' (adv.)' };
    if (ev?.altKey) return { expr: `2d20kl1${mod}`, tag: ' (disadv.)' };
    return { expr: `1d20${mod}`, tag: '' };
  };

  function chip(text, title, onRoll, cls = '') {
    return el('button', {
      class: `cmp-roll ${cls}`.trim(), type: 'button', title, text,
      onclick: (ev) => {
        ev.preventDefault();
        onRoll(ev);
      },
    });
  }

  /** Stat-block prose with clickable rolls. */
  function richText(m, entryName, text) {
    const who = `${m.name}: ${entryName}`;
    return segments(text).map((s) => {
      if (s.t === 'text') return s.text;
      if (s.t === 'hit') {
        return chip(s.text, 'Roll to hit (Shift: advantage, Alt: disadvantage)', (ev) => {
          const r = d20(s.bonus, ev);
          roll(r.expr, `${who} – attack${r.tag}`);
        }, 'cmp-roll-hit');
      }
      if (s.t === 'dmg') {
        return chip(s.text, `Roll ${s.type ? `${s.type} ` : ''}damage (Shift: critical hit)`, (ev) => {
          const dice = ev.shiftKey ? critical(s.dice) : s.dice;
          roll(dice, `${who} – ${s.type ? `${s.type} ` : ''}damage${ev.shiftKey ? ' (crit)' : ''}`);
        }, 'cmp-roll-dmg');
      }
      if (s.t === 'dice') return chip(s.text, `Roll ${s.dice}`, () => roll(s.dice, who));
      return el('span', { class: 'cmp-dc', title: s.ability ? `${s.ability} saving throw or check against DC ${s.dc}` : `Difficulty class ${s.dc}`, text: s.text });
    });
  }

  // ---------------------------------------------------------- stat block
  function statBlock(m) {
    const rule = () => el('div', { class: 'sb-rule', 'aria-hidden': 'true' });
    const prop = (label, ...value) => el('div', { class: 'sb-prop' }, el('span', { class: 'sb-prop-label', text: `${label} ` }), ...value);
    const list = (obj, fmt, rollFor) =>
      Object.entries(obj).flatMap(([k, v], i) => [
        i ? ', ' : '',
        chip(`${fmt(k)} ${signed(v)}`, `Roll ${fmt(k)} (Shift: advantage, Alt: disadvantage)`, (ev) => {
          const r = d20(v, ev);
          roll(r.expr, `${m.name}: ${rollFor(k)}${r.tag}`);
        }),
      ]);
    const entries = (items) =>
      items.map((e) => {
        const paras = e.text.split('\n');
        return el('div', { class: 'sb-entry' },
          el('p', {}, el('span', { class: 'sb-entry-name', text: `${e.name}. ` }), ...richText(m, e.name, paras[0])),
          ...paras.slice(1).map((p) => el('p', { class: 'sb-entry-more' }, ...richText(m, e.name, p))));
      });
    const section = (title, items, intro) =>
      items?.length ? [el('h4', { class: 'sb-section', text: title }), intro ? el('p', { class: 'sb-intro', text: intro }) : null, ...entries(items)] : [];

    const dexMod = abilityMod(m.abilities.dex);
    const hpNode = m.hitDice
      ? [String(m.hp), ' (', chip(m.hitDice.replace(/([+-])/g, ' $1 '), 'Roll hit points', () => roll(m.hitDice, `${m.name}: hit points`)), ')']
      : [String(m.hp)];

    return el('article', { class: 'statblock', 'aria-label': `${m.name} stat block` },
      el('header', { class: 'sb-head' },
        el('h3', { class: 'sb-name', text: m.name }),
        el('p', { class: 'sb-type', text: typeLine(m) })),
      rule(),
      prop('Armor Class', `${m.ac}${m.acNote ? ` (${m.acNote})` : ''}`),
      prop('Hit Points', ...hpNode),
      prop('Speed', m.speed),
      prop('Initiative', chip(signed(dexMod), 'Roll initiative (d20 + Dex)', (ev) => {
        const r = d20(dexMod, ev);
        roll(r.expr, `${m.name}: initiative${r.tag}`);
      })),
      rule(),
      el('div', { class: 'sb-abilities' },
        ABILITIES.map((a) => {
          const mod = abilityMod(m.abilities[a]);
          return el('button', {
            class: 'sb-ability', type: 'button', title: `Roll a ${ABILITY_NAMES[a]} check (Shift: advantage, Alt: disadvantage)`,
            onclick: (ev) => {
              const r = d20(mod, ev);
              roll(r.expr, `${m.name}: ${ABILITY_NAMES[a]} check${r.tag}`);
            },
          }, el('span', { class: 'sb-ab-name', text: a.toUpperCase() }), el('span', { class: 'sb-ab-score', text: `${m.abilities[a]} (${signed(mod)})` }));
        })),
      rule(),
      Object.keys(m.saves).length ? prop('Saving Throws', ...list(m.saves, (k) => k[0].toUpperCase() + k.slice(1), (k) => `${ABILITY_NAMES[k]} save`)) : null,
      Object.keys(m.skills).length ? prop('Skills', ...list(m.skills, (k) => k, (k) => k)) : null,
      m.vulnerabilities ? prop('Damage Vulnerabilities', m.vulnerabilities) : null,
      m.resistances ? prop('Damage Resistances', m.resistances) : null,
      m.immunities ? prop('Damage Immunities', m.immunities) : null,
      m.conditionImmunities ? prop('Condition Immunities', m.conditionImmunities) : null,
      prop('Senses', m.senses),
      prop('Languages', m.languages || '—'),
      prop('Challenge', `${m.cr} (${m.xp.toLocaleString()} XP)`),
      m.traits.length ? rule() : null,
      ...entries(m.traits),
      ...section('Actions', m.actions),
      ...section('Reactions', m.reactions),
      ...section('Legendary Actions', m.legendary?.actions, m.legendary?.intro),
      m.homebrew ? el('p', { class: 'sb-source', text: 'Homebrew · this table only' }) : el('p', { class: 'sb-source', title: srd?.attribution ?? '', text: 'Source: System Reference Document 5.1 (CC-BY-4.0)' })
    );
  }

  // ----------------------------------------------------- floating windows
  const host = board.canvas?.parentElement ?? document.getElementById('board');

  function openMonster(id) {
    const m = findMonster(id);
    if (!m) return;
    let w = windows.find((x) => x.monsterId === id);
    if (!w) w = windows.find((x) => !x.pinned) ?? createWindow();
    w.monsterId = id;
    fillWindow(w, m);
    focusWindow(w);
  }

  function createWindow() {
    while (windows.length >= MAX_WINDOWS) closeWindow(windows[0]);
    // Open on the right of the board (the left edge holds the measure/draw tool docks), cascading.
    const offset = windows.length * 26;
    const left = Math.max(12, host.clientWidth - Math.min(400, host.clientWidth - 24) - 64 - offset);
    const title = el('span', { class: 'cmp-win-title' });
    const pinBtn = el('button', { class: 'btn btn-ghost btn-icon btn-sm cmp-win-btn', type: 'button', text: '⚲', title: 'Pin: keep this stat block open and open the next one in a new window', 'aria-pressed': 'false' });
    const rollsBtn = el('button', { class: 'btn btn-ghost btn-sm cmp-win-rolls', type: 'button' });
    const closeBtn = el('button', { class: 'btn btn-ghost btn-icon btn-sm cmp-win-btn', type: 'button', text: '✕', title: 'Close', 'aria-label': 'Close stat block' });
    const bar = el('div', { class: 'cmp-win-bar' }, title, rollsBtn, pinBtn, closeBtn);
    const content = el('div', { class: 'cmp-win-body' });
    const actions = el('div', { class: 'cmp-win-actions' });
    const node = el('div', { class: 'cmp-window', role: 'dialog', 'aria-label': 'Stat block', style: { left: `${left}px`, top: `${12 + offset}px` } }, bar, content, actions);
    const w = { node, title, content, actions, pinBtn, rollsBtn, monsterId: null, pinned: false };

    pinBtn.addEventListener('click', () => {
      w.pinned = !w.pinned;
      pinBtn.classList.toggle('active', w.pinned);
      pinBtn.setAttribute('aria-pressed', String(w.pinned));
    });
    rollsBtn.addEventListener('click', () => {
      prefs.gmRolls = !prefs.gmRolls;
      savePrefs();
      for (const x of windows) showRollsMode(x);
    });
    showRollsMode(w);
    closeBtn.addEventListener('click', () => closeWindow(w));
    node.addEventListener('pointerdown', () => focusWindow(w));
    node.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') closeWindow(w);
    });
    dragBy(bar, node);
    host.append(node);
    windows.push(w);
    return w;
  }

  function showRollsMode(w) {
    w.rollsBtn.textContent = prefs.gmRolls ? '♔ GM rolls' : '◎ Chat rolls';
    w.rollsBtn.title = prefs.gmRolls ? 'Rolls from stat blocks go to the GM only. Click to use the chat roll setting.' : 'Rolls from stat blocks use the chat roll setting. Click to keep them GM-only.';
    w.rollsBtn.classList.toggle('active', prefs.gmRolls);
  }

  function fillWindow(w, m) {
    w.title.textContent = m.name;
    w.content.replaceChildren(statBlock(m));
    w.content.scrollTop = 0;
    const btn = (text, title, onclick, cls = 'btn-ghost') => el('button', { class: `btn btn-sm ${cls}`, type: 'button', text, title, onclick });
    w.actions.replaceChildren(...[
      btn('⊕ Add to map', 'Place tokens at the centre of your view (or drag the monster from the list onto the map)', () => spawnAtView(m), 'btn-primary'),
      m.homebrew
        ? [
            btn('Edit', 'Edit this homebrew monster', () => openEditor(m)),
            btn('Duplicate', 'Make a copy to edit', () => openEditor({ ...m, id: undefined, name: `${m.name} (copy)`.slice(0, 60) })),
            btn('Delete', 'Delete this homebrew monster', () => removeHomebrew(m), 'btn-danger'),
          ]
        : btn('Customize', 'Copy this SRD monster into an editable homebrew version', () => openEditor({ ...m, id: undefined, name: `${m.name} (variant)`.slice(0, 60) })),
    ].flat());
  }

  function refreshWindows() {
    for (const w of windows) {
      const m = findMonster(w.monsterId);
      if (m) fillWindow(w, m);
    }
  }

  function focusWindow(w) {
    for (const x of windows) x.node.classList.toggle('front', x === w);
    ui.raise(w.node); // shared stacking order with sheet and journal windows
  }

  function closeWindow(w) {
    w.node.remove();
    windows.splice(windows.indexOf(w), 1);
  }

  /** Drag a floating window by its title bar, kept inside the board. */
  function dragBy(handle, node) {
    handle.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 || ev.target.closest('button')) return;
      ev.preventDefault();
      handle.setPointerCapture(ev.pointerId);
      const start = { x: ev.clientX, y: ev.clientY, left: node.offsetLeft, top: node.offsetTop };
      const move = (e) => {
        const maxX = host.clientWidth - 80;
        const maxY = host.clientHeight - 40;
        node.style.left = `${Math.max(-node.offsetWidth + 80, Math.min(maxX, start.left + e.clientX - start.x))}px`;
        node.style.top = `${Math.max(0, Math.min(maxY, start.top + e.clientY - start.y))}px`;
      };
      const up = () => {
        handle.removeEventListener('pointermove', move);
        handle.removeEventListener('pointerup', up);
        handle.removeEventListener('pointercancel', up);
      };
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', up);
      handle.addEventListener('pointercancel', up);
    });
  }

  // ------------------------------------------------------------- spawning
  const grid = () => ctx.state.map?.grid ?? { size: 70, snap: true, offsetX: 0, offsetY: 0 };

  /** Snap a token centre like the tokens module does (corners for even footprints, cell centres for odd). */
  function snapCenter(x, y, cells) {
    const g = grid();
    if (!g.snap) return { x, y };
    const r = (cells * g.size) / 2;
    const step = cells < 1 ? g.size * cells : g.size;
    return {
      x: Math.round((x - r - (g.offsetX ?? 0)) / step) * step + (g.offsetX ?? 0) + r,
      y: Math.round((y - r - (g.offsetY ?? 0)) / step) * step + (g.offsetY ?? 0) + r,
    };
  }

  async function spawn(m, x, y) {
    if (!ctx.state.map?.active) ui.toast('Tip: show a map first. The monster is placed on the current scene.', { ms: 4500 });
    const p = snapCenter(x, y, SIZE_CELLS[m.size] ?? 1);
    const layer = prefs.placement === 'gm' ? 'gm' : 'tokens';
    try {
      const res = await socket.request('compendium:spawn', {
        id: m.id, x: p.x, y: p.y, count: prefs.count, hp: prefs.hp, layer, hidden: prefs.placement === 'hidden', cell: grid().size, sheet: prefs.sheet !== false,
      });
      const n = res.tokens.length;
      const where = PLACEMENTS.find((pl) => pl.value === prefs.placement)?.label.toLowerCase() ?? '';
      const hpText = prefs.hp === 'roll' ? ` (HP ${res.tokens.map((t) => t.hp).join(', ')})` : '';
      ui.toast(`Placed ${n > 1 ? `${n}× ` : ''}${m.name} on the ${where}${hpText}`, { type: 'success' });
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    }
  }

  function spawnAtView(m) {
    const r = board.visibleRect();
    spawn(m, r.x + r.w / 2, r.y + r.h / 2);
  }

  // Drag a row from the list onto the board.
  const hasMonster = (ev) => [...(ev.dataTransfer?.types ?? [])].includes(DRAG_MIME);
  host.addEventListener('dragover', (ev) => {
    if (!hasMonster(ev)) return;
    ev.preventDefault();
    ev.dataTransfer.dropEffect = 'copy';
    host.classList.add('cmp-drop-target');
  });
  host.addEventListener('dragleave', (ev) => {
    if (ev.target === host || !host.contains(ev.relatedTarget)) host.classList.remove('cmp-drop-target');
  });
  host.addEventListener('drop', (ev) => {
    host.classList.remove('cmp-drop-target');
    if (!hasMonster(ev)) return;
    ev.preventDefault();
    const m = findMonster(ev.dataTransfer.getData(DRAG_MIME));
    if (!m) return;
    const rect = board.canvas.getBoundingClientRect();
    const w = board.toWorld(ev.clientX - rect.left, ev.clientY - rect.top);
    spawn(m, w.x, w.y);
  });

  // --------------------------------------------------------------- editor
  async function removeHomebrew(m) {
    if (!window.confirm(`Delete the homebrew monster “${m.name}”? Tokens already on the map stay.`)) return;
    try {
      await socket.request('compendium:homebrew:delete', { id: m.id });
      ui.toast(`${m.name} deleted`, { type: 'success' });
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    }
  }

  function entryEditor(label, items, { attackHelper } = {}) {
    const rows = el('div', { class: 'cmp-entries' });
    const addRow = (e = { name: '', text: '' }) => {
      const name = el('input', { class: 'cmp-entry-name', maxlength: 80, placeholder: 'Name', value: e.name, 'aria-label': `${label} name` });
      const text = el('textarea', { class: 'cmp-entry-text', maxlength: 2000, rows: 3, placeholder: 'Description', 'aria-label': `${label} text` });
      text.value = e.text;
      const rowNode = el('div', { class: 'cmp-entry' },
        el('div', { class: 'cmp-entry-head' }, name, el('button', { class: 'btn btn-ghost btn-icon btn-sm', type: 'button', text: '✕', title: `Remove`, 'aria-label': `Remove ${label.toLowerCase()} entry`, onclick: () => rowNode.remove() })),
        text);
      rowNode._read = () => ({ name: name.value, text: text.value });
      rows.append(rowNode);
      return rowNode;
    };
    for (const e of items ?? []) addRow(e);
    const buttons = el('div', { class: 'cmp-entry-btns' },
      el('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: `+ ${label.replace(/s$/, '')}`, onclick: () => addRow().querySelector('input').focus() }),
      attackHelper ? el('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: '+ Attack', title: 'Add a weapon attack with the to-hit bonus worked out from CR and Str/Dex', onclick: () => addRow(attackHelper()).querySelector('input').focus() }) : null);
    return { node: el('fieldset', { class: 'cmp-fieldset' }, el('legend', { text: label }), rows, buttons), read: () => [...rows.children].map((r) => r._read()) };
  }

  function openEditor(monster = null) {
    const m = monster ?? { name: '', size: 'Medium', type: 'humanoid', subtype: '', alignment: 'neutral evil', ac: 12, acNote: '', hp: 11, hitDice: '2d8+2', speed: '30 ft.', abilities: { str: 12, dex: 12, con: 12, int: 10, wis: 10, cha: 10 }, saves: {}, skills: {}, vulnerabilities: '', resistances: '', immunities: '', conditionImmunities: '', senses: '', languages: 'Common', cr: '1/2', traits: [], actions: [], reactions: [], legendary: null };
    const editing = !!m.id;
    const input = (value, attrs = {}) => el('input', { value: value ?? '', ...attrs });
    const num = (value, min, max, label) => el('input', { type: 'number', min, max, step: 1, value: String(value ?? ''), 'aria-label': label });
    const pick = (value, options) => {
      const s = el('select', {}, options.map(([v, t]) => el('option', { value: v, text: t })));
      s.value = value;
      return s;
    };

    const f = {
      name: input(m.name, { maxlength: 60, required: true, placeholder: 'Goblin Boss' }),
      size: pick(m.size, SIZES.map((s) => [s, s])),
      type: pick(baseType(m.type), TYPES.map((t) => [t, t])),
      subtype: input(m.subtype, { maxlength: 60, placeholder: 'goblinoid' }),
      alignment: input(m.alignment, { maxlength: 60 }),
      ac: num(m.ac, 1, 40, 'Armor class'),
      acNote: input(m.acNote, { maxlength: 80, placeholder: 'natural armor' }),
      hp: num(m.hp, 1, 9999, 'Hit points'),
      hitDice: input(m.hitDice, { maxlength: 20, placeholder: '7d10+21', spellcheck: 'false' }),
      speed: input(m.speed, { maxlength: 120 }),
      cr: pick(m.cr, CRS.map((c) => [c, c])),
      vulnerabilities: input(m.vulnerabilities, { maxlength: 200 }),
      resistances: input(m.resistances, { maxlength: 200 }),
      immunities: input(m.immunities, { maxlength: 200 }),
      conditionImmunities: input(m.conditionImmunities, { maxlength: 200 }),
      senses: input(String(m.senses ?? '').replace(/,?\s*passive Perception \d+/i, ''), { maxlength: 200, placeholder: 'darkvision 60 ft. (passive Perception is added for you)' }),
      languages: input(m.languages === '—' ? '' : m.languages, { maxlength: 200 }),
      skills: input(Object.entries(m.skills ?? {}).map(([k, v]) => `${k} ${signed(v)}`).join(', '), { maxlength: 300, placeholder: 'Perception +4, Stealth +6', spellcheck: 'false' }),
    };
    const ab = Object.fromEntries(ABILITIES.map((a) => [a, num(m.abilities[a], 1, 30, ABILITY_NAMES[a])]));
    const sv = Object.fromEntries(ABILITIES.map((a) => [a, num(m.saves?.[a] ?? '', -10, 30, `${ABILITY_NAMES[a]} save`)]));
    for (const a of ABILITIES) sv[a].placeholder = '—';

    // Hit points follow the hit dice unless typed by hand.
    f.hitDice.addEventListener('change', () => {
      const mm = /^(\d{1,3})d(\d{1,3})(?:([+-])(\d+))?$/.exec(f.hitDice.value.replace(/\s+/g, ''));
      if (mm) f.hp.value = String(Math.max(1, Math.floor((Number(mm[1]) * (Number(mm[2]) + 1)) / 2 + (mm[3] === '-' ? -1 : 1) * Number(mm[4] ?? 0))));
    });

    const attackHelper = () => {
      const str = abilityMod(Number(ab.str.value) || 10);
      const dex = abilityMod(Number(ab.dex.value) || 10);
      const mod = Math.max(str, dex);
      const bonus = proficiencyForCr(f.cr.value) + mod;
      const avg = Math.max(1, Math.floor(4.5 + mod));
      return { name: 'Weapon', text: `Melee Weapon Attack: ${signed(bonus)} to hit, reach 5 ft., one target. Hit: ${avg} (1d8 ${mod < 0 ? '-' : '+'} ${Math.abs(mod)}) slashing damage.` };
    };

    const traits = entryEditor('Traits', m.traits);
    const actions = entryEditor('Actions', m.actions, { attackHelper });
    const reactions = entryEditor('Reactions', m.reactions);
    const legendary = entryEditor('Legendary Actions', m.legendary?.actions);
    const errorNode = el('p', { class: 'form-error', hidden: true, role: 'alert' });
    const saveBtn = el('button', { class: 'btn btn-primary', type: 'submit', text: editing ? 'Save changes' : 'Create monster' });

    const field = (label, control, cls = '') => el('label', { class: `field ${cls}`.trim() }, el('span', { class: 'field-label', text: label }), control);
    const dialog = el('dialog', { class: 'dialog cmp-editor', 'aria-label': editing ? `Edit ${m.name}` : 'New homebrew monster' });
    const form = el('form', { class: 'cmp-editor-form', method: 'dialog', novalidate: true },
      el('header', { class: 'cmp-editor-head' }, el('h2', { text: editing ? `Edit ${m.name}` : 'New homebrew monster' }), el('small', { class: 'hint', text: 'Homebrew monsters are saved for this table and only GMs can see them.' })),
      el('div', { class: 'cmp-editor-scroll' },
        el('div', { class: 'cmp-grid cmp-grid-3' }, field('Name', f.name, 'span-3'), field('Size', f.size), field('Type', f.type), field('Tags', f.subtype), field('Alignment', f.alignment, 'span-2'), field('Challenge', f.cr)),
        el('div', { class: 'cmp-grid cmp-grid-3' }, field('Armor class', f.ac), field('Armor note', f.acNote, 'span-2'), field('Hit points', f.hp), field('Hit dice', f.hitDice), field('Speed', f.speed)),
        el('div', { class: 'cmp-ab-grid' }, ABILITIES.map((a) => field(a.toUpperCase(), ab[a]))),
        el('div', { class: 'cmp-ab-grid cmp-saves' }, ABILITIES.map((a) => field(`${a} save`, sv[a]))),
        el('div', { class: 'cmp-grid cmp-grid-2' }, field('Skills', f.skills, 'span-2'), field('Senses', f.senses, 'span-2'), field('Languages', f.languages, 'span-2'),
          field('Vulnerabilities', f.vulnerabilities), field('Resistances', f.resistances), field('Damage immunities', f.immunities), field('Condition immunities', f.conditionImmunities)),
        traits.node, actions.node,
        el('small', { class: 'hint cmp-tip', text: 'Tip: write attacks as “Melee Weapon Attack: +5 to hit, reach 5 ft., one target. Hit: 7 (1d8 + 3) slashing damage.” and dice like “10 (3d6)”; they become clickable rolls.' }),
        reactions.node, legendary.node),
      errorNode,
      el('div', { class: 'cmp-editor-foot' }, el('button', { class: 'btn btn-ghost', type: 'button', text: 'Cancel', onclick: () => dialog.close() }), saveBtn));
    dialog.append(form);

    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      errorNode.hidden = true;
      let skills;
      try {
        skills = parseSkills(f.skills.value);
      } catch (err) {
        errorNode.textContent = err.message;
        errorNode.hidden = false;
        f.skills.focus();
        return;
      }
      const saves = {};
      for (const a of ABILITIES) if (sv[a].value !== '') saves[a] = Number(sv[a].value);
      const payload = {
        id: m.id,
        name: f.name.value, size: f.size.value, type: f.type.value, subtype: f.subtype.value, alignment: f.alignment.value,
        ac: Number(f.ac.value), acNote: f.acNote.value, hp: f.hp.value === '' ? null : Number(f.hp.value), hitDice: f.hitDice.value, speed: f.speed.value,
        abilities: Object.fromEntries(ABILITIES.map((a) => [a, Number(ab[a].value) || 10])),
        saves, skills,
        vulnerabilities: f.vulnerabilities.value, resistances: f.resistances.value, immunities: f.immunities.value, conditionImmunities: f.conditionImmunities.value,
        senses: f.senses.value, languages: f.languages.value, cr: f.cr.value,
        traits: traits.read(), actions: actions.read(), reactions: reactions.read(),
        legendary: { intro: m.legendary?.intro ?? '', actions: legendary.read() },
      };
      saveBtn.disabled = true;
      try {
        const res = await socket.request('compendium:homebrew:save', { monster: payload });
        const saved = { ...res.monster, homebrew: true };
        const i = homebrew.findIndex((x) => x.id === saved.id);
        if (i >= 0) homebrew[i] = saved;
        else homebrew.unshift(saved);
        dialog.close();
        ui.toast(editing ? `${saved.name} saved` : `${saved.name} added to your bestiary`, { type: 'success' });
        renderList();
        openMonster(saved.id);
      } catch (err) {
        errorNode.textContent = err.message;
        errorNode.hidden = false;
      } finally {
        saveBtn.disabled = false;
      }
    });
    dialog.addEventListener('close', () => dialog.remove());
    document.body.append(dialog);
    dialog.showModal();
    f.name.focus();
  }

  // For later modules (encounter builder): open a stat block by id.
  ctx.state.compendium = { open: (id) => ensureLoaded().then(() => openMonster(id)), find: findMonster, load: ensureLoaded };
}
