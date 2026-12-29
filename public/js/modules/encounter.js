// Encounter builder (F-016). GM only.
//
// The Encounters tab: the party (auto-detected from players' character sheets,
// editable), a builder (search SRD + homebrew monsters, counts, live 5e
// difficulty meter), a random generator (difficulty / environment / CR band),
// saved encounters, and the encounters currently on the board (reveal in one
// click, XP award split among the party and posted to chat).
//
// "Deploy" places the encounter on the scene the GM is looking at: pick a spot
// on the map (a ghost of the formation follows the cursor) or use the centre
// of the view. Tokens are staged on the GM layer by default and can be added to
// initiative (optionally rolling for them, secretly).
//
// Server: socket encounter:* (see server/modules/encounter), GET /api/compendium/srd.
// Shared math: ./encounter-math.js.

import {
  CR_XP, DIFFICULTIES, formation, groupsLabel, partyThresholds, rateEncounter, splitXp,
} from './encounter-math.js';

const SIZE_CELLS = { Tiny: 0.5, Small: 1, Medium: 1, Large: 2, Huge: 3, Gargantuan: 4 };
const CRS = Object.keys(CR_XP).sort((a, b) => crNum(a) - crNum(b));
const PLACEMENTS = [
  { value: 'gm', label: 'GM layer (staged, hidden)' },
  { value: 'hidden', label: 'Tokens layer, hidden' },
  { value: 'tokens', label: 'Tokens layer, visible' },
];
const INITIATIVE = [
  { value: 'roll', label: 'Initiative + roll' },
  { value: 'add', label: 'Initiative, unrolled' },
  { value: 'none', label: 'No initiative' },
];
const DIFF_LABEL = { trivial: 'Trivial', easy: 'Easy', medium: 'Medium', hard: 'Hard', deadly: 'Deadly' };
const PREFS_KEY = 'rollhaven:encounter';
const MAX_GROUPS = 12;
const MAX_PER_GROUP = 20;
const MAX_PARTY = 12;

function crNum(cr) {
  const s = String(cr);
  if (s.includes('/')) {
    const [a, b] = s.split('/').map(Number);
    return a / b;
  }
  return Number(s);
}
const fmt = (n) => Math.round(n).toLocaleString('en-US');

export function init(ctx) {
  const { el, ui, socket, bus, board, api } = ctx;
  if (!ctx.isGM()) return; // encounters are GM prep: nothing here exists for players
  ui.stylesheet('/css/modules/encounter.css');
  const noKeys = ctx.keys?.attr ?? 'data-no-board-keys';

  // ---------------------------------------------------------------- state
  let srd = null;
  let loading = null;
  let homebrew = [];
  let data = { encounters: [], party: { auto: [], custom: null, members: [], levels: [] }, deployments: [], environments: [] };
  const prefs = loadPrefs();
  const draftKey = `${PREFS_KEY}:draft:${ctx.room?.code ?? ''}`;
  let draft = loadDraft();
  let editingParty = null; // [{ name, level }] while the party editor is open
  let deployFor = null; // { id?, groups?, name } while the deploy options are open
  let awardFor = null; // deployment id while the award form is open

  function loadPrefs() {
    const base = { placement: 'gm', hp: 'average', initiative: 'roll', sheets: true, difficulty: 'medium', environment: '', crMin: '', crMax: '', include: 'defeated', post: 'chat' };
    try {
      return { ...base, ...JSON.parse(localStorage.getItem(PREFS_KEY) || '{}') };
    } catch {
      return base;
    }
  }
  const store = (key, value) => {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      /* private mode */
    }
  };
  const savePrefs = () => store(PREFS_KEY, prefs);
  function emptyDraft() {
    return { id: null, name: '', notes: '', environment: '', groups: [] };
  }
  function loadDraft() {
    try {
      const d = JSON.parse(localStorage.getItem(draftKey) || 'null');
      if (d && Array.isArray(d.groups)) return { ...emptyDraft(), ...d };
    } catch {
      /* ignore */
    }
    return emptyDraft();
  }
  const saveDraft = () => store(draftKey, draft);

  const allMonsters = () => [...(srd?.monsters ?? []), ...homebrew];
  const monsterOf = (id) => homebrew.find((m) => m.id === id) ?? srd?.byId.get(id) ?? null;
  const detail = (groups) =>
    groups.map((g) => {
      const m = monsterOf(g.monsterId);
      return { ...g, name: m?.name ?? g.monsterId, xp: m?.xp ?? 0, cr: m?.cr ?? '?', size: m?.size ?? 'Medium' };
    });
  const rate = (groups) => rateEncounter(detail(groups), data.party.levels);

  function ensureLoaded() {
    if (srd) return Promise.resolve(srd);
    loading ??= api
      .get('/api/compendium/srd')
      .then((res) => {
        const monsters = res.monsters.map((m) => ({ id: m.id, name: m.name, cr: m.cr, crValue: m.crValue, xp: m.xp, size: m.size, type: m.type }));
        srd = { monsters, byId: new Map(monsters.map((m) => [m.id, m])) };
        renderAll();
        return srd;
      })
      .catch((err) => {
        loading = null;
        ui.toast(`Could not load the bestiary: ${err.message}`, { type: 'error' });
        throw err;
      });
    return loading;
  }

  // -------------------------------------------------------------- the tab
  ui.tab('encounters', { label: 'Encounters', order: 52, icon: '☠' });
  const partyBody = ui.section('encounters', { id: 'enc-party', order: 10, title: 'Party' });
  const builderBody = ui.section('encounters', { id: 'enc-builder', order: 20, title: 'Encounter' });
  const randomBody = ui.section('encounters', { id: 'enc-random', order: 30, title: 'Random encounter' });
  const boardBody = ui.section('encounters', { id: 'enc-board', order: 40, title: 'On the board' });
  const savedBody = ui.section('encounters', { id: 'enc-saved', order: 50, title: 'Saved encounters' });

  const btn = (text, attrs = {}, cls = 'btn-ghost') => el('button', { type: 'button', class: `btn btn-sm ${cls}`, text, ...attrs });
  const select = (label, options, value, onchange, cls = 'enc-select') => {
    const node = el('select', { class: cls, 'aria-label': label, title: label }, options.map(([v, t]) => el('option', { value: v, text: t })));
    node.value = value;
    node.addEventListener('change', () => onchange(node.value));
    return node;
  };
  const envOptions = (anyLabel) => [['', anyLabel], ...data.environments.map((e) => [e.id, e.label])];
  const badge = (difficulty) => el('span', { class: `enc-badge enc-d-${difficulty ?? 'none'}`, text: difficulty ? DIFF_LABEL[difficulty] : 'No party' });

  // ------------------------------------------------------------ the party
  function renderParty() {
    if (editingParty) return renderPartyEditor();
    const p = data.party;
    const t = partyThresholds(p.levels);
    ui.clear(partyBody).append(
      el('div', { class: 'enc-party-head' },
        el('span', { class: 'enc-party-sum', text: p.members.length ? `${p.members.length} ${p.members.length === 1 ? 'character' : 'characters'}` : 'No characters yet' }),
        el('span', { class: `enc-tag${p.custom ? ' custom' : ''}`, text: p.custom ? 'Custom' : 'From sheets', title: p.custom ? 'A custom party set by you' : 'Characters on sheets owned by players (their level)' }),
        btn('Edit', { title: 'Edit the party for difficulty and XP', onclick: () => {
          editingParty = p.members.map((m) => ({ ...m }));
          if (!editingParty.length) editingParty.push({ name: '', level: 1 });
          renderParty();
        } })),
      p.members.length
        ? el('ul', { class: 'enc-members' }, p.members.map((m) => el('li', {}, el('span', { class: 'enc-lvl', text: m.level, title: `Level ${m.level}` }), el('span', { class: 'enc-member-name', text: m.name }))))
        : el('p', { class: 'enc-empty', text: 'Players’ character sheets appear here with their level. Or press Edit to set a party by hand.' }),
      el('div', { class: 'enc-thresholds', 'aria-label': 'Party XP thresholds' },
        DIFFICULTIES.map((d) => el('span', { class: `enc-th enc-d-${d}`, title: `${DIFF_LABEL[d]} threshold (adjusted XP)` }, el('b', { text: DIFF_LABEL[d] }), ` ${fmt(t[d])}`)))
    );
  }

  function renderPartyEditor() {
    const rows = editingParty.map((m, i) => {
      const name = el('input', { class: 'enc-input', type: 'text', maxlength: 40, value: m.name, placeholder: `Hero ${i + 1}`, 'aria-label': 'Character name' });
      name.addEventListener('input', () => (m.name = name.value));
      const level = select('Level', Array.from({ length: 20 }, (_, k) => [String(k + 1), `Lv ${k + 1}`]), String(m.level), (v) => (m.level = Number(v)), 'enc-select enc-level');
      return el('div', { class: 'enc-edit-row' }, name, level,
        btn('✕', { title: 'Remove', 'aria-label': 'Remove character', class: 'btn btn-sm btn-ghost btn-icon', onclick: () => {
          editingParty.splice(i, 1);
          renderParty();
        } }));
    });
    ui.clear(partyBody).append(
      el('div', { class: 'enc-edit' }, rows),
      el('div', { class: 'enc-actions' },
        btn('+ Character', { disabled: editingParty.length >= MAX_PARTY, onclick: () => {
          editingParty.push({ name: '', level: editingParty.at(-1)?.level ?? 1 });
          renderParty();
        } }),
        el('span', { class: 'enc-spacer' }),
        btn('Use sheets', { title: 'Go back to the characters from players’ sheets', onclick: () => saveParty(null) }),
        btn('Cancel', { onclick: () => {
          editingParty = null;
          renderParty();
        } }),
        btn('Save', { onclick: () => saveParty(editingParty) }, 'btn-primary'))
    );
  }

  async function saveParty(members) {
    try {
      const res = await socket.request('encounter:party', { members: members && members.map((m) => ({ name: m.name.trim(), level: m.level })) });
      data.party = res.party;
      editingParty = null;
      renderAll();
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    }
  }

  // ---------------------------------------------------------- the builder
  const nameInput = el('input', { class: 'enc-input enc-name', type: 'text', maxlength: 60, placeholder: 'Encounter name', 'aria-label': 'Encounter name' });
  nameInput.addEventListener('input', () => {
    draft.name = nameInput.value;
    saveDraft();
  });
  const notesInput = el('textarea', { class: 'enc-input enc-notes', rows: 2, maxlength: 1000, placeholder: 'GM notes (tactics, treasure…)', 'aria-label': 'GM notes' });
  notesInput.addEventListener('input', () => {
    draft.notes = notesInput.value;
    saveDraft();
  });
  const envHost = el('span', { class: 'enc-env-host' });
  const searchInput = el('input', { class: 'enc-input enc-search', type: 'search', placeholder: 'Add a monster…', 'aria-label': 'Search monsters to add', autocomplete: 'off', spellcheck: 'false' });
  const results = el('div', { class: 'enc-results', role: 'listbox', 'aria-label': 'Matching monsters', hidden: true });
  const groupsNode = el('div', { class: 'enc-groups', role: 'list', 'aria-label': 'Monsters in this encounter' });
  const meterNode = el('div', { class: 'enc-meter-box' });
  const builderActions = el('div', { class: 'enc-actions' });
  const deployBox = el('div', { class: 'enc-deploy', hidden: true });
  const editingTag = el('span', { class: 'enc-editing' });

  builderBody.append(
    el('div', { class: 'enc-row' }, nameInput, editingTag),
    el('div', { class: 'enc-search-wrap' }, searchInput, results),
    groupsNode,
    meterNode,
    el('details', { class: 'enc-more' }, el('summary', { text: 'Environment & notes' }), el('div', { class: 'enc-row' }, envHost), notesInput),
    builderActions,
    deployBox
  );

  let searchTimer = 0;
  searchInput.addEventListener('focus', () => ensureLoaded().catch(() => {}));
  searchInput.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(renderResults, 60);
  });
  searchInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      results.querySelector('.enc-result')?.click();
    } else if (ev.key === 'Escape') {
      searchInput.value = '';
      results.hidden = true;
    } else if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      results.querySelector('.enc-result')?.focus();
    }
  });
  results.addEventListener('keydown', (ev) => {
    const items = [...results.querySelectorAll('.enc-result')];
    const i = items.indexOf(document.activeElement);
    if (ev.key === 'ArrowDown' && i < items.length - 1) items[i + 1].focus();
    else if (ev.key === 'ArrowUp') (i > 0 ? items[i - 1] : searchInput).focus();
    else if (ev.key === 'Escape') searchInput.focus();
    else return;
    ev.preventDefault();
  });
  document.addEventListener('pointerdown', (ev) => {
    if (!ev.target.closest?.('.enc-search-wrap')) results.hidden = true;
  });

  function renderResults() {
    const q = searchInput.value.trim().toLowerCase();
    if (!q || !srd) {
      results.hidden = true;
      return;
    }
    const crMatch = /^cr\s*(\S+)$/.exec(q);
    const found = allMonsters()
      .filter((m) => (crMatch ? m.cr === crMatch[1] : m.name.toLowerCase().includes(q) || m.type.toLowerCase().includes(q)))
      .sort((a, b) => (a.name.toLowerCase().startsWith(q) === b.name.toLowerCase().startsWith(q) ? a.name.localeCompare(b.name) : a.name.toLowerCase().startsWith(q) ? -1 : 1))
      .slice(0, 8);
    ui.clear(results).append(
      ...(found.length
        ? found.map((m) =>
            el('button', { type: 'button', class: `enc-result${m.homebrew ? ' is-homebrew' : ''}`, role: 'option', onclick: () => {
              addMonster(m.id);
              searchInput.value = '';
              results.hidden = true;
              searchInput.focus();
            } },
              el('span', { class: 'enc-cr', text: m.cr }),
              el('span', { class: 'enc-result-name', text: m.name }),
              el('span', { class: 'enc-result-xp', text: `${fmt(m.xp)} XP` })))
        : [el('p', { class: 'enc-empty', text: 'Nothing lurks by that name.' })])
    );
    results.hidden = false;
  }

  function addMonster(id, count = 1) {
    const g = draft.groups.find((x) => x.monsterId === id);
    if (g) g.count = Math.min(MAX_PER_GROUP, g.count + count);
    else if (draft.groups.length >= MAX_GROUPS) return ui.toast(`At most ${MAX_GROUPS} kinds of monster per encounter`, { type: 'error' });
    else draft.groups.push({ monsterId: id, count });
    saveDraft();
    renderBuilder();
  }

  function renderBuilder() {
    if (document.activeElement !== nameInput) nameInput.value = draft.name;
    if (document.activeElement !== notesInput) notesInput.value = draft.notes;
    editingTag.textContent = draft.id ? (data.encounters.some((e) => e.id === draft.id) ? 'editing saved' : 'saved copy deleted') : '';
    ui.clear(envHost).append(select('Environment', envOptions('Any environment'), draft.environment, (v) => {
      draft.environment = v;
      saveDraft();
    }));

    const groups = detail(draft.groups);
    ui.clear(groupsNode).append(
      ...(groups.length
        ? groups.map((g, i) => {
            const set = (n) => {
              const c = Math.max(0, Math.min(MAX_PER_GROUP, n));
              if (!c) draft.groups.splice(i, 1);
              else draft.groups[i].count = c;
              saveDraft();
              renderBuilder();
            };
            const count = el('input', { class: 'enc-count', type: 'number', min: 1, max: MAX_PER_GROUP, value: String(g.count), 'aria-label': `How many ${g.name}` });
            count.addEventListener('change', () => set(Math.trunc(Number(count.value)) || 1));
            return el('div', { class: 'enc-group', role: 'listitem' },
              el('span', { class: 'enc-cr', text: g.cr, title: `Challenge ${g.cr}` }),
              el('span', { class: 'enc-group-main' },
                el('span', { class: 'enc-group-name', text: g.name }),
                el('span', { class: 'enc-group-meta', text: `${fmt(g.xp)} XP each · ${g.size}` })),
              el('span', { class: 'enc-stepper' },
                btn('−', { class: 'btn btn-sm btn-ghost btn-icon', 'aria-label': `One fewer ${g.name}`, onclick: () => set(g.count - 1) }),
                count,
                btn('+', { class: 'btn btn-sm btn-ghost btn-icon', 'aria-label': `One more ${g.name}`, onclick: () => set(g.count + 1) })),
              btn('✕', { class: 'btn btn-sm btn-ghost btn-icon enc-remove', title: 'Remove', 'aria-label': `Remove ${g.name}`, onclick: () => set(0) }));
          })
        : [el('p', { class: 'enc-empty', text: srd || !draft.groups.length ? 'No monsters yet. Search above, or roll a random encounter.' : 'Opening the tome…' })])
    );
    meterNode.replaceChildren(meter(rate(draft.groups)));

    const has = draft.groups.length > 0;
    ui.clear(builderActions).append(
      btn('New', { title: 'Start a new, empty encounter', onclick: () => {
        if (has && !window.confirm('Clear this encounter? Unsaved changes are lost.')) return;
        draft = emptyDraft();
        saveDraft();
        closeDeploy();
        renderBuilder();
      } }),
      draft.id ? btn('Save as new', { disabled: !has, onclick: () => saveEncounter(true) }) : null,
      el('span', { class: 'enc-spacer' }),
      btn(draft.id ? 'Save' : 'Save…', { disabled: !has, title: 'Save to this table’s encounters', onclick: () => saveEncounter(false) }, 'btn-secondary'),
      btn('Deploy…', { disabled: !has, title: 'Place this encounter on your current scene', onclick: () => openDeploy({ groups: draft.groups.map((g) => ({ ...g })), name: draft.name.trim() }) }, 'btn-primary')
    );
    if (!has && deployFor && !deployFor.id) closeDeploy();
  }

  /** The difficulty meter: adjusted XP on a scale up to 1.5x deadly, with threshold ticks. */
  function meter(r) {
    const t = r.thresholds;
    const max = Math.max(t.deadly * 1.5, r.adjustedXp * 1.05, 1);
    const pct = (v) => `${Math.min(100, (v / max) * 100).toFixed(2)}%`;
    const noParty = !r.partySize;
    return el('div', { class: `enc-meter enc-d-${r.difficulty ?? 'none'}` },
      el('div', { class: 'enc-meter-top' },
        badge(r.count ? r.difficulty : null),
        el('span', { class: 'enc-meter-xp', title: 'Adjusted XP decides the difficulty' }, el('b', { text: fmt(r.adjustedXp) }), ' adjusted XP')),
      el('div', { class: 'enc-bar', role: 'meter', 'aria-valuemin': '0', 'aria-valuemax': String(Math.round(max)), 'aria-valuenow': String(r.adjustedXp), 'aria-label': 'Encounter difficulty' },
        el('div', { class: 'enc-bar-fill', style: { width: noParty ? '0%' : pct(r.adjustedXp) } }),
        ...(noParty ? [] : DIFFICULTIES.map((d) => el('span', { class: `enc-tick enc-d-${d}`, style: { left: pct(t[d]) }, title: `${DIFF_LABEL[d]}: ${fmt(t[d])}` })))),
      el('div', { class: 'enc-meter-sub muted' },
        r.count
          ? `${r.count} ${r.count === 1 ? 'monster' : 'monsters'} · ${fmt(r.baseXp)} XP × ${r.multiplier}${r.partySize ? ` · ${fmt(r.perCharacter)} XP each` : ''}`
          : 'Add monsters to see the difficulty',
        noParty ? el('span', { class: 'enc-warn', text: ' · set up the party for a rating' }) : null));
  }

  async function saveEncounter(asNew) {
    let name = draft.name.trim();
    if (!name) {
      name = (window.prompt('Name this encounter', groupsLabel(detail(draft.groups)).slice(0, 60)) ?? '').trim();
      if (!name) return;
      draft.name = name;
    }
    try {
      const res = await socket.request('encounter:save', {
        encounter: { id: asNew ? null : draft.id, name, notes: draft.notes, environment: draft.environment, groups: draft.groups },
      });
      draft = { ...draft, id: res.encounter.id, name: res.encounter.name, groups: res.encounter.groups };
      saveDraft();
      renderBuilder();
      ui.toast(`Saved “${res.encounter.name}”`, { type: 'success' });
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    }
  }

  function loadEncounter(e) {
    if (draft.groups.length && draft.id !== e.id && !window.confirm('Replace the encounter you are building?')) return;
    draft = { id: e.id, name: e.name, notes: e.notes ?? '', environment: e.environment ?? '', groups: e.groups.map((g) => ({ ...g })) };
    saveDraft();
    closeDeploy();
    renderBuilder();
    builderBody.closest('.panel-section')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  // ------------------------------------------------------------ deploying
  function openDeploy(target) {
    deployFor = target;
    const go = (where) => (where === 'pick' ? startPicking() : deployAt(viewCentre()));
    ui.clear(deployBox).append(
      el('div', { class: 'enc-deploy-title', text: `Deploy ${target.name || groupsLabel(detail(target.groups ?? []))}` }),
      select('Where the tokens go', PLACEMENTS.map((p) => [p.value, p.label]), prefs.placement, (v) => {
        prefs.placement = v;
        savePrefs();
      }),
      el('div', { class: 'enc-row' },
        select('Hit points', [['average', 'Average HP'], ['roll', 'Rolled HP']], prefs.hp, (v) => {
          prefs.hp = v;
          savePrefs();
        }),
        select('Initiative', INITIATIVE.map((o) => [o.value, o.label]), prefs.initiative, (v) => {
          prefs.initiative = v;
          savePrefs();
        })),
      el('label', { class: 'enc-sheet-opt', title: 'One private NPC sheet per monster, linked to its token (rollable attacks); deleted with the token' },
        el('input', { type: 'checkbox', checked: prefs.sheets !== false, onchange: (ev) => {
          prefs.sheets = ev.target.checked;
          savePrefs();
        } }),
        el('span', { text: 'Linked NPC sheets' })),
      el('div', { class: 'enc-actions' },
        btn('Cancel', { onclick: closeDeploy }),
        el('span', { class: 'enc-spacer' }),
        btn('View centre', { title: 'Place around the centre of your view', onclick: () => go('centre') }, 'btn-secondary'),
        btn('Pick spot…', { title: 'Click the map where the encounter should be', onclick: () => go('pick') }, 'btn-primary')),
      el('small', { class: 'hint', text: 'Placed on the scene you are viewing. Monsters roll initiative secretly with their DEX modifier.' })
    );
    // Show the box under the section that asked for it.
    (target.id ? savedBody : builderBody).append(deployBox);
    deployBox.hidden = false;
    deployBox.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
  function closeDeploy() {
    deployFor = null;
    deployBox.hidden = true;
    cancelPicking();
  }

  const viewCentre = () => {
    const r = board.visibleRect();
    return { x: r.x + r.w / 2, y: r.y + r.h / 2 };
  };
  const grid = () => ctx.state.map?.grid ?? { size: 70, snap: true, offsetX: 0, offsetY: 0 };

  async function deployAt(p) {
    const target = deployFor;
    if (!target) return;
    cancelPicking();
    if (!ctx.state.map?.active) ui.toast('Tip: show a map first. The encounter is placed on the current scene.', { ms: 4500 });
    try {
      const res = await socket.request('encounter:deploy', {
        ...(target.id ? { id: target.id } : { groups: target.groups, name: target.name || undefined }),
        x: p.x, y: p.y, placement: prefs.placement, hp: prefs.hp, initiative: prefs.initiative, cell: grid().size, sheets: prefs.sheets !== false,
      });
      closeDeploy();
      const n = res.deployment.tokens.length;
      const init = res.initiative ? ` · ${res.initiative.started ? 'combat started' : 'added to initiative'}` : '';
      ui.toast(`${res.deployment.name}: ${n} ${n === 1 ? 'monster' : 'monsters'} placed${init}`, { type: 'success' });
      if (res.warning) ui.toast(res.warning, { type: 'error', ms: 6000 });
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    }
  }

  // Picking a spot: a banner, a crosshair and a ghost of the formation.
  let picking = false;
  let hover = null;
  const banner = el('div', { class: 'enc-pick-banner', hidden: true, [noKeys]: '' });
  document.getElementById('board')?.append(banner);

  function startPicking() {
    if (!deployFor) return;
    picking = true;
    bus.emit('board:tool', { id: 'encounter-deploy', active: true });
    ui.clear(banner).append(
      el('span', { text: 'Click the map to deploy ' }),
      el('strong', { text: deployFor.name || groupsLabel(detail(deployFor.groups ?? [])) }),
      btn('Cancel', { onclick: () => cancelPicking() })
    );
    banner.hidden = false;
    board.setCursor?.('crosshair');
    board.requestRender();
  }
  function cancelPicking() {
    if (!picking) return;
    picking = false;
    hover = null;
    banner.hidden = true;
    board.setCursor?.('');
    bus.emit('board:tool', { id: 'encounter-deploy', active: false });
    board.requestRender();
  }
  bus.on('board:tool', (t) => t && t.id !== 'encounter-deploy' && t.active && cancelPicking());
  window.addEventListener('keydown', (ev) => {
    if (!picking || ev.key !== 'Escape' || !ctx.keys.isBoardShortcutAllowed(ev)) return;
    ev.preventDefault();
    ev.stopImmediatePropagation();
    cancelPicking();
  }, { capture: true });
  board.canvas?.addEventListener('pointermove', (ev) => {
    if (!picking) return;
    const rect = board.canvas.getBoundingClientRect();
    hover = board.toWorld(ev.clientX - rect.left, ev.clientY - rect.top);
    board.requestRender();
  });
  board.canvas?.addEventListener('pointerleave', () => {
    if (!picking) return;
    hover = null;
    board.requestRender();
  });

  function deployGroups() {
    if (!deployFor) return [];
    const groups = deployFor.id ? data.encounters.find((e) => e.id === deployFor.id)?.groups ?? [] : deployFor.groups;
    return detail(groups);
  }

  board.addLayer({
    id: 'encounter-deploy',
    z: 95,
    pointerDown(e) {
      if (!picking) return null;
      e.event.preventDefault?.();
      deployAt({ x: e.x, y: e.y });
      return {};
    },
    draw(g, b) {
      if (!picking || !hover) return;
      const groups = deployGroups();
      const cell = grid().size || 70;
      const blocks = formation(groups.map((x) => ({ cells: SIZE_CELLS[x.size] ?? 1, count: x.count })), hover.x, hover.y, cell, grid());
      const s = b.view.scale || 1;
      g.save();
      blocks.forEach((blk, i) => {
        // One ghost token per creature, laid out like the compendium's spawn block.
        const r = (blk.cells * cell) / 2;
        for (let k = 0; k < blk.count; k++) {
          const c = k % blk.cols;
          const row = Math.floor(k / blk.cols);
          const x = blk.x + (c - Math.floor((blk.cols - 1) / 2)) * blk.step;
          const y = blk.y + (row - Math.floor((blk.rows - 1) / 2)) * blk.step;
          g.beginPath();
          g.arc(x, y, Math.max(4, r * 0.9), 0, Math.PI * 2);
          g.fillStyle = 'rgba(163, 36, 43, 0.28)';
          g.fill();
          g.lineWidth = 2 / s;
          g.strokeStyle = 'rgba(243, 215, 122, 0.85)';
          g.setLineDash([6 / s, 4 / s]);
          g.stroke();
        }
        g.setLineDash([]);
        g.font = `600 ${12 / s}px system-ui, sans-serif`;
        g.fillStyle = 'rgba(243, 215, 122, 0.95)';
        g.textAlign = 'center';
        g.fillText(groups[i].count > 1 ? `${groups[i].count}× ${groups[i].name}` : groups[i].name, blk.rect.x + blk.rect.w / 2, blk.rect.y - 6 / s);
      });
      g.restore();
    },
  });

  // ------------------------------------------------------------- random
  const randomDiff = select('Difficulty', DIFFICULTIES.map((d) => [d, DIFF_LABEL[d]]), prefs.difficulty, (v) => {
    prefs.difficulty = v;
    savePrefs();
  });
  const randomEnvHost = el('span', { class: 'enc-env-host' });
  const crSel = (label, key, anyLabel) => select(label, [['', anyLabel], ...CRS.map((c) => [c, `CR ${c}`])], prefs[key], (v) => {
    prefs[key] = v;
    savePrefs();
  });
  randomBody.append(
    el('div', { class: 'enc-row' }, randomDiff, randomEnvHost),
    el('div', { class: 'enc-row' }, crSel('Lowest challenge rating', 'crMin', 'CR min'), crSel('Highest challenge rating', 'crMax', 'CR max'),
      btn('⚄ Roll', { title: 'Generate an encounter for the party', onclick: rollRandom }, 'btn-secondary')),
    el('small', { class: 'hint', text: 'Builds a balanced band for the current party from the SRD (any environment also uses your homebrew).' })
  );
  function renderRandom() {
    ui.clear(randomEnvHost).append(select('Environment', envOptions('Any environment'), prefs.environment, (v) => {
      prefs.environment = v;
      savePrefs();
    }));
  }

  async function rollRandom() {
    if (!data.party.members.length) return ui.toast('Set up the party first: players’ sheets, or Edit in Party.', { type: 'error' });
    if (draft.groups.length && !window.confirm('Replace the encounter you are building with a random one?')) return;
    try {
      await ensureLoaded();
      const res = await socket.request('encounter:random', { difficulty: prefs.difficulty, environment: prefs.environment, crMin: prefs.crMin, crMax: prefs.crMax });
      const env = data.environments.find((e) => e.id === prefs.environment)?.label;
      draft = { ...emptyDraft(), environment: prefs.environment, name: `${DIFF_LABEL[prefs.difficulty]} ${env ? `${env.toLowerCase()} ` : ''}encounter`, groups: res.groups };
      saveDraft();
      closeDeploy();
      renderBuilder();
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    }
  }

  // ------------------------------------------------------------ saved list
  function renderSaved() {
    const keep = deployFor?.id ? deployBox : null;
    ui.clear(savedBody);
    if (!data.encounters.length) {
      savedBody.append(el('p', { class: 'enc-empty', text: 'Saved encounters for this table appear here, ready to reuse.' }));
      return;
    }
    savedBody.append(el('div', { class: 'enc-saved', role: 'list' }, data.encounters.map((e) => {
      const r = rate(e.groups);
      const env = data.environments.find((x) => x.id === e.environment)?.label;
      return el('div', { class: `enc-card${draft.id === e.id ? ' current' : ''}`, role: 'listitem' },
        el('div', { class: 'enc-card-head' }, el('span', { class: 'enc-card-name', text: e.name }), badge(r.difficulty)),
        el('div', { class: 'enc-card-meta', text: `${groupsLabel(detail(e.groups))}` }),
        el('div', { class: 'enc-card-meta muted', text: `${fmt(r.baseXp)} XP · ${fmt(r.adjustedXp)} adjusted${env ? ` · ${env}` : ''}` }),
        e.notes ? el('div', { class: 'enc-card-notes', text: e.notes }) : null,
        el('div', { class: 'enc-actions' },
          btn('Load', { title: 'Open in the builder', onclick: () => loadEncounter(e) }),
          btn('Delete', { onclick: () => removeEncounter(e) }, 'btn-ghost enc-danger'),
          el('span', { class: 'enc-spacer' }),
          btn('Deploy…', { onclick: () => openDeploy({ id: e.id, name: e.name }) }, 'btn-primary')));
    })));
    if (keep) savedBody.append(keep);
  }

  async function removeEncounter(e) {
    if (!window.confirm(`Delete the encounter “${e.name}”? Tokens already on the map stay.`)) return;
    try {
      await socket.request('encounter:delete', { id: e.id });
      if (deployFor?.id === e.id) closeDeploy();
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    }
  }

  // ----------------------------------------------------- on the board
  const tokens = () => ctx.state.tokens ?? new Map();
  function statusOf(tokenId) {
    const t = tokens().get(tokenId);
    if (!t) return 'gone';
    const s = ctx.state.tokenStatus?.get?.(tokenId);
    return s && Number(s.max) > 0 && Number(s.hp) <= 0 ? 'down' : 'up';
  }

  function renderBoard() {
    ui.clear(boardBody);
    if (!data.deployments.length) {
      boardBody.append(el('p', { class: 'enc-empty', text: 'Deployed encounters show up here: reveal them, then award XP when the dust settles.' }));
      return;
    }
    boardBody.append(el('div', { class: 'enc-deployed', role: 'list' }, data.deployments.map((d) => {
      const states = d.tokens.map((t) => statusOf(t.tokenId));
      const down = states.filter((s) => s !== 'up').length;
      const onMap = states.filter((s) => s !== 'gone').length;
      const rows = [
        el('div', { class: 'enc-card-head' },
          el('span', { class: 'enc-card-name', text: d.name }),
          el('span', { class: `enc-tag${d.revealed ? ' revealed' : ' staged'}`, text: d.revealed ? 'Revealed' : 'Hidden' }),
          d.awarded ? el('span', { class: 'enc-tag awarded', text: 'XP awarded' }) : null),
        el('div', { class: 'enc-card-meta', text: `${groupsLabel(groupTokens(d.tokens))} · ${down}/${d.tokens.length} defeated` }),
        el('div', { class: 'enc-pips', 'aria-hidden': 'true' }, states.map((s) => el('span', { class: `enc-pip ${s}` }))),
        el('div', { class: 'enc-actions' },
          btn('⌖', { class: 'btn btn-sm btn-ghost btn-icon', title: 'Centre the view on these tokens', 'aria-label': `Find ${d.name} on the map`, disabled: !onMap, onclick: () => focusDeployment(d) }),
          btn('✕', { class: 'btn btn-sm btn-ghost btn-icon', title: 'Dismiss: forget this deployment (tokens stay on the map)', 'aria-label': `Dismiss ${d.name}`, onclick: () => dismiss(d) }),
          el('span', { class: 'enc-spacer' }),
          btn('Reveal', { title: 'Show every token of this encounter to the players', disabled: !onMap, onclick: () => reveal(d) }, d.revealed ? 'btn-ghost' : 'btn-secondary'),
          btn('Award XP…', { onclick: () => {
            awardFor = awardFor === d.id ? null : d.id;
            renderBoard();
          } }, 'btn-primary')),
      ];
      if (awardFor === d.id) rows.push(awardForm(d, states));
      return el('div', { class: 'enc-card', role: 'listitem' }, rows);
    })));
  }

  const groupTokens = (list) => {
    const by = new Map();
    for (const t of list) {
      const name = monsterOf(t.monsterId)?.name ?? t.name.replace(/\s+\d+$/, '');
      by.set(name, (by.get(name) ?? 0) + 1);
    }
    return [...by].map(([name, count]) => ({ name, count }));
  };

  function awardForm(d, states) {
    const members = data.party.members.map((m) => ({ name: m.name, on: true }));
    const preview = el('div', { class: 'enc-award-preview' });
    const update = () => {
      const counted = d.tokens.filter((_, i) => prefs.include === 'all' || states[i] !== 'up');
      const total = counted.reduce((n, t) => n + t.xp, 0);
      const chosen = members.filter((m) => m.on);
      const { each, remainder } = splitXp(total, chosen.length);
      preview.textContent = counted.length
        ? `${fmt(total)} XP from ${counted.length} ${counted.length === 1 ? 'monster' : 'monsters'} → ${fmt(each)} XP each for ${chosen.length}${remainder ? ` (${remainder} left over)` : ''}`
        : 'Nothing defeated yet. Award all, or finish the fight first.';
    };
    const box = el('div', { class: 'enc-award', [noKeys]: '' },
      el('div', { class: 'enc-row' },
        select('Which monsters count', [['defeated', 'Defeated monsters'], ['all', 'All monsters']], prefs.include, (v) => {
          prefs.include = v;
          savePrefs();
          update();
        }),
        select('Where to post', [['chat', 'Post to chat'], ['gm', 'GM-only note'], ['none', 'Don’t post']], prefs.post, (v) => {
          prefs.post = v;
          savePrefs();
        })),
      members.length
        ? el('div', { class: 'enc-award-members', role: 'group', 'aria-label': 'Characters who share the XP' },
            members.map((m) => {
              const cb = el('input', { type: 'checkbox', checked: true });
              cb.addEventListener('change', () => {
                m.on = cb.checked;
                update();
              });
              return el('label', { class: 'enc-check' }, cb, el('span', { text: m.name }));
            }))
        : el('p', { class: 'enc-warn', text: 'No party yet: set it up under Party.' }),
      preview,
      el('div', { class: 'enc-actions' },
        btn('Cancel', { onclick: () => {
          awardFor = null;
          renderBoard();
        } }),
        el('span', { class: 'enc-spacer' }),
        btn('Award', { onclick: async () => {
          const chosen = members.filter((m) => m.on).map((m) => m.name);
          if (!chosen.length) return ui.toast('Pick at least one character', { type: 'error' });
          try {
            const res = await socket.request('encounter:award', { id: d.id, include: prefs.include, post: prefs.post, members: chosen });
            awardFor = null;
            ui.toast(`${fmt(res.award.total)} XP: ${fmt(res.award.each)} each`, { type: 'success' });
            renderBoard();
          } catch (err) {
            ui.toast(err.message, { type: 'error' });
          }
        } }, 'btn-primary')));
    update();
    return box;
  }

  async function reveal(d) {
    try {
      const res = await socket.request('encounter:reveal', { id: d.id });
      ui.toast(`${d.name}: ${res.revealed} ${res.revealed === 1 ? 'token' : 'tokens'} revealed`, { type: 'success' });
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    }
  }

  async function dismiss(d) {
    try {
      await socket.request('encounter:dismiss', { id: d.id });
      if (awardFor === d.id) awardFor = null;
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    }
  }

  function focusDeployment(d) {
    const pts = d.tokens.map((t) => tokens().get(t.tokenId)).filter(Boolean);
    if (!pts.length) return ui.toast('Those tokens are not on the scene you are viewing', { type: 'error' });
    const x = pts.reduce((n, t) => n + t.x, 0) / pts.length;
    const y = pts.reduce((n, t) => n + t.y, 0) / pts.length;
    board.centerOn(x, y);
  }

  // Live "defeated" pips follow token HP and removals.
  let boardTimer = 0;
  const renderBoardSoon = () => {
    if (boardTimer || !data.deployments.length) return;
    boardTimer = requestAnimationFrame(() => {
      boardTimer = 0;
      if (!boardBody.querySelector('.enc-award')) renderBoard(); // don't reset an open award form
    });
  };
  bus.on('tokenstatus:changed', renderBoardSoon);
  for (const ev of ['token:added', 'token:removed', 'tokens:state']) socket.on(ev, renderBoardSoon);

  // --------------------------------------------------------------- sync
  function renderAll() {
    renderParty();
    renderBuilder();
    renderRandom();
    renderSaved();
    renderBoard();
  }

  socket.on('encounter:state', (state) => {
    data = {
      encounters: state.encounters ?? [],
      party: state.party ?? data.party,
      deployments: state.deployments ?? [],
      environments: state.environments ?? data.environments,
    };
    if (deployFor?.id && !data.encounters.some((e) => e.id === deployFor.id)) closeDeploy();
    if (awardFor && !data.deployments.some((d) => d.id === awardFor)) awardFor = null;
    renderAll();
  });

  socket.on('compendium:homebrew:state', ({ monsters }) => {
    homebrew = (monsters ?? []).map((m) => ({ id: m.id, name: m.name, cr: m.cr, crValue: m.crValue, xp: m.xp, size: m.size, type: m.type, homebrew: true }));
    renderAll();
  });
  socket.on('compendium:homebrew:saved', ({ monster: m }) => {
    homebrew = [{ id: m.id, name: m.name, cr: m.cr, crValue: m.crValue, xp: m.xp, size: m.size, type: m.type, homebrew: true }, ...homebrew.filter((x) => x.id !== m.id)];
    renderAll();
  });
  socket.on('compendium:homebrew:removed', ({ id }) => {
    homebrew = homebrew.filter((m) => m.id !== id);
    renderAll();
  });

  bus.on('ui:tab', (id) => {
    if (id === 'encounters') ensureLoaded().catch(() => {});
  });
  if (ui.activeTab === 'encounters' || draft.groups.length) ensureLoaded().catch(() => {});
  renderAll();
}
