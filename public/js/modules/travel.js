// Overland travel & hexcrawl (F-073), World → Travel.
//
// Everyone: the journey card (date / watch, each party they travel with, pace
// and the SRD effect, hours on the road today against the 8-hour limit, miles,
// weather, supplies), pace voting for party members, and the travel log with
// journal links. Board: explored cells with their terrain colour and icon,
// visible points of interest, party markers and trails. Unexplored cells are
// never sent to players (server-filtered); with fog sync the scene's fog hides
// the picture, otherwise this layer covers them.
// GM: turn a hex/square scene into a hexcrawl, terrain brush, explore brush,
// cell inspector (GM notes, hidden features, points of interest linked to the
// journal), place/move the party (board tools), start day, forage, camp,
// pending prompts (forced march, encounters per watch, navigation, water) with
// Roll now / Skip, and the travel rules (DCs per terrain, encounter chances).
//
// Board layers: travel-terrain z 14 (cache 'scene', under fog 15),
// travel-party z 31 (cache 'tokens'), travel-tool z 89 (pointer input while a
// GM tool is on; joins the board:tool exclusive group). Keys: Shift+O opens
// the tab; Esc ends a travel tool. Screen readers: moves, new days and GM
// prompts go through ctx.ui.announce.
import {
  PACES, PACE_IDS, TERRAINS, TERRAIN_IDS, TRAVEL_HOURS, POI_ICONS, ENCOUNTER_MODES, SUPPLY_MODES, DIFFICULTIES, LIMITS,
  cellAt, cellCenter, cellCorners, cellsInRange, cellKey, hasCells, outline, parseKey,
} from './travel-logic.js';
import { forEachHexInRect, isHex } from './hex-geometry.js';

const TOOLS = {
  paint: 'Paint terrain',
  erase: 'Erase terrain',
  explore: 'Mark explored',
  unexplore: 'Mark unexplored',
  select: 'Inspect a cell',
  place: 'Place the party',
  move: 'Move the party',
};
const PROMPT_LABEL = { encounter: 'Encounter check', forced: 'Forced march', nav: 'Navigation', water: 'Water' };

export function init(ctx) {
  const { el, ui, socket, bus, board } = ctx;
  ui.stylesheet('/css/modules/travel.css');
  const gm = ctx.isGM();
  const announce = (text, opts) => ui.announce?.(text, opts);
  // Native append prints null/arrays; skip and flatten them.
  const put = (node, ...kids) => {
    for (const k of kids.flat(Infinity)) if (k !== null && k !== undefined && k !== false) node.append(k);
    return node;
  };
  let view = { enabled: false, gm };
  let selParty = null;
  let tool = null;
  let brush = 'grassland';
  let brushSize = 0;
  let selCell = null;
  let lastAnnounced = null;

  const call = async (event, data, button) => {
    if (button) button.disabled = true;
    try {
      return await socket.request(event, data);
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
      announce(err.message, { urgent: true });
      return null;
    } finally {
      if (button) button.disabled = false;
    }
  };
  const grid = () => ctx.state.map?.grid;
  const onScene = () => !!(view.enabled && view.mapId && view.mapId === ctx.state.map?.active?.id && hasCells(grid()));
  const parties = () => view.parties ?? [];
  const party = () => parties().find((p) => p.id === selParty) ?? parties()[0] ?? null;
  const terrainOf = (id) => (view.terrains?.[id] ?? (TERRAINS[id] ? { id, ...TERRAINS[id] } : null));
  const hours = (min) => Math.round((min / 60) * 10) / 10;

  // ------------------------------------------------------------ tab & sections
  ui.tab('travel', { label: 'Travel', order: 18, icon: '⇢', group: 'world', keywords: 'travel hexcrawl overland journey pace hex terrain explore wilderness forage camp navigation lost forced march random encounter watch rations' });
  const journeyBox = ui.section('travel', { id: 'journey', order: 10, title: 'Journey' });
  const promptBox = gm ? ui.section('travel', { id: 'prompts', order: 15, title: 'Travel prompts' }) : null;
  const controlBox = gm ? ui.section('travel', { id: 'controls', order: 20, title: 'Travel controls' }) : null;
  const brushBox = gm ? ui.section('travel', { id: 'brush', order: 30, title: 'Hexcrawl painting' }) : null;
  const cellBox = gm ? ui.section('travel', { id: 'cell', order: 40, title: 'Cell details' }) : null;
  const logBox = ui.section('travel', { id: 'log', order: 50, title: 'Travel log' });
  const rulesBox = gm ? ui.section('travel', { id: 'rules', order: 60, title: 'Travel rules' }) : null;
  for (const b of [journeyBox, promptBox, controlBox, brushBox, cellBox, logBox, rulesBox]) b?.classList.add('travel');

  ui.shortcut?.({ id: 'travel-open', keys: 'Shift+O', label: 'Open Travel (overland hexcrawl)', tab: 'travel', order: 48 });
  ui.command?.({ id: 'travel-open', label: 'Travel: journey & hexcrawl', keywords: 'overland hex travel pace explore', keys: 'Shift+O', run: () => ui.activate('travel') });
  if (gm) {
    ui.command?.({ id: 'travel-brush', label: 'Travel: terrain brush', keywords: 'hexcrawl paint terrain forest hills', roles: ['gm'], run: () => setTool('paint') });
    ui.command?.({ id: 'travel-move', label: 'Travel: move the party', keywords: 'hexcrawl party travel move', roles: ['gm'], run: () => setTool('move') });
  }

  // ------------------------------------------------------------ journey (everyone)
  function paceRow(p) {
    const pace = PACES[p.pace] ?? PACES.normal;
    if (gm) {
      return el('div', { class: 'tv-row', role: 'group', 'aria-label': `Pace of ${p.name}` },
        PACE_IDS.map((id) => el('button', {
          class: `btn btn-sm${p.pace === id ? ' btn-primary' : ''}`, type: 'button', 'aria-pressed': String(p.pace === id),
          text: `${PACES[id].label}${p.tally?.[id] ? ` (${p.tally[id]})` : ''}`,
          title: `${PACES[id].mph} mi/h, ${PACES[id].perDay} mi/day. ${PACES[id].effect}`,
          onclick: (e) => call('travel:party:save', { mapId: view.mapId, id: p.id, pace: id }, e.currentTarget),
        })));
    }
    const box = el('div', {},
      el('p', { class: 'tv-small', text: `Pace: ${pace.label} (${pace.mph} mi/h, ${pace.perDay} mi/day). ${pace.effect === '—' ? '' : pace.effect}` }));
    if (p.member) {
      put(box, el('div', { class: 'tv-row', role: 'group', 'aria-label': 'Vote for a pace' },
        el('span', { class: 'tv-small', text: 'Vote:' }),
        PACE_IDS.map((id) => el('button', {
          class: `btn btn-sm${p.myVote === id ? ' btn-primary' : ''}`, type: 'button', 'aria-pressed': String(p.myVote === id),
          text: `${PACES[id].label} (${p.votes?.[id] ?? 0})`,
          onclick: async (e) => {
            const res = await call('travel:vote', { mapId: view.mapId, partyId: p.id, pace: p.myVote === id ? null : id }, e.currentTarget);
            if (res) announce(p.myVote === id ? 'Vote withdrawn' : `You voted for a ${PACES[id].label.toLowerCase()} pace`);
          },
        }))));
    }
    return box;
  }

  function partyCard(p) {
    const day = p.day;
    const used = day ? hours(day.minutes) : 0;
    const pct = Math.min(100, (used / TRAVEL_HOURS) * 100);
    const at = p.at ? view.cells?.[p.at] : null;
    const here = at?.t ? terrainOf(at.t)?.label : 'unknown terrain';
    const card = el('div', { class: 'tv-party', style: { borderLeftColor: p.color } },
      el('div', { class: 'tv-party-head' },
        el('strong', { text: p.name }),
        gm && p.lost ? el('span', { class: 'tv-tag tv-warn', text: 'lost (GM only)' }) : null,
        el('span', { class: 'tv-small muted', text: p.at ? `in ${here}` : 'not on the map yet' })),
      paceRow(p),
      day
        ? el('div', { class: 'tv-day' },
          el('div', { class: 'tv-small', text: `Day ${day.n}: ${used} h on the road, ${day.miles} mi${day.weather ? `, ${day.weather}` : ''}${day.hot ? ', hot' : ''}` }),
          el('div', { class: `tv-bar${used > TRAVEL_HOURS ? ' tv-over' : ''}`, role: 'meter', 'aria-valuemin': '0', 'aria-valuemax': String(TRAVEL_HOURS), 'aria-valuenow': String(used), 'aria-label': 'Hours travelled today (forced march after 8)' },
            el('span', { style: { width: `${pct}%` } })),
          used > TRAVEL_HOURS ? el('div', { class: 'tv-small tv-warn', text: 'Forced march: CON saves each extra hour' }) : null)
        : el('div', { class: 'tv-small muted', text: 'Camped.' }),
      p.supplies && (gm ? view.settings?.supplies !== 'off' : true)
        ? el('div', { class: 'tv-small', text: `Supplies: ${p.supplies.food} lb food, ${p.supplies.water} gal water` })
        : null);
    return card;
  }

  function renderJourney() {
    ui.clear(journeyBox);
    if (!view.enabled) {
      put(journeyBox, el('p', { class: 'muted tv-small', text: gm ? 'Travel is off on this scene. Turn it on under Travel controls (needs a hex or square grid).' : 'No overland journey on this scene.' }));
      return;
    }
    if (view.time) {
      put(journeyBox, el('div', { class: 'tv-time' },
        el('span', { class: 'tv-date', text: view.time.label }),
        el('span', { class: `tv-tag${view.time.night ? ' tv-night' : ''}`, text: view.time.watch })));
    }
    const list = parties();
    if (!list.length) put(journeyBox, el('p', { class: 'muted tv-small', text: 'No party travels here.' }));
    for (const p of list) put(journeyBox, partyCard(p));
  }

  // ------------------------------------------------------------ prompts (GM)
  function renderPrompts() {
    if (!promptBox) return;
    ui.clear(promptBox);
    const list = view.prompts ?? [];
    ui.badge?.('travel', list.length);
    if (!list.length) {
      put(promptBox, el('p', { class: 'muted tv-small', text: 'Nothing to resolve.' }));
      return;
    }
    const ul = el('ul', { class: 'tv-prompts' });
    for (const pr of list) {
      const result = pr.kind === 'nav' ? el('input', { class: 'tv-num', type: 'number', 'aria-label': 'Check result', placeholder: 'result' }) : null;
      ul.append(el('li', { class: `tv-prompt tv-${pr.kind}` },
        el('div', {}, el('strong', { text: PROMPT_LABEL[pr.kind] ?? pr.kind }), ' ', el('span', { text: pr.text })),
        el('div', { class: 'tv-row' },
          el('button', { class: 'btn btn-sm btn-primary', type: 'button', text: 'Roll now', onclick: (e) => resolve(pr, 'roll', null, e.currentTarget) }),
          result,
          result ? el('button', { class: 'btn btn-sm', type: 'button', text: 'Use result', onclick: (e) => resolve(pr, 'result', Number(result.value), e.currentTarget) }) : null,
          el('button', { class: 'btn btn-sm', type: 'button', text: 'Skip', onclick: (e) => resolve(pr, 'skip', null, e.currentTarget) }))));
    }
    put(promptBox, ul);
  }
  async function resolve(pr, action, total, button) {
    const res = await call('travel:prompt', { id: pr.id, action, total }, button);
    if (!res) return;
    let msg = action === 'skip' ? 'Skipped' : 'Done';
    if (pr.kind === 'encounter' && action !== 'skip') {
      msg = res.hit ? `Encounter! ${(res.groups ?? []).map((g) => `${g.count} × ${g.name}`).join(', ') || res.error || 'GM decides'}` : `No encounter (rolled ${res.roll})`;
    } else if (pr.kind === 'nav' && action !== 'skip') msg = res.success ? `Navigation ${res.total}: on course` : `Navigation ${res.total}: the party is lost`;
    else if (res.rolled) msg = `Saves: ${res.rolled.map((r) => `${r.name} ${r.total}${r.success ? '' : ' failed'}`).join(', ') || 'asked in chat'}`;
    ui.toast(msg);
    announce(msg);
  }

  // ------------------------------------------------------------ controls (GM)
  function renderControls() {
    if (!controlBox) return;
    ui.clear(controlBox);
    if (!view.mapId) {
      put(controlBox, el('p', { class: 'muted tv-small', text: 'Show a scene first.' }));
      return;
    }
    const mph = el('input', { class: 'tv-num', type: 'number', min: '0.5', max: String(LIMITS.milesPerHex), step: '0.5', value: String(view.milesPerHex ?? 6), 'aria-label': 'Miles per cell' });
    const fog = el('input', { type: 'checkbox', checked: view.fogSync !== false });
    put(controlBox, 
      el('div', { class: 'tv-row' },
        el('button', {
          class: `btn btn-sm${view.enabled ? '' : ' btn-primary'}`, type: 'button', text: view.enabled ? 'Turn travel off' : 'Make this scene a hexcrawl',
          onclick: (e) => {
            if (!view.enabled && fog.checked && !confirm('Fog sync covers the whole scene in fog and reveals only explored cells. Continue?')) return;
            call('travel:scene', { mapId: view.mapId, enabled: !view.enabled, milesPerHex: Number(mph.value) || 6, fogSync: fog.checked }, e.currentTarget);
          },
        }),
        el('label', { class: 'tv-field' }, el('span', { text: 'Miles per cell' }), mph),
        el('label', { class: 'tv-check' }, fog, el('span', { text: 'Fog hides unexplored cells' }))),
      view.enabled ? el('button', { class: 'btn btn-sm', type: 'button', text: 'Save scene settings', onclick: (e) => call('travel:scene', { mapId: view.mapId, milesPerHex: Number(mph.value) || 6, fogSync: fog.checked }, e.currentTarget) }) : null,
    );
    if (!view.enabled) return;
    const p = party();
    const select = el('select', { 'aria-label': 'Party', onchange: (e) => { selParty = e.target.value; renderAll(); } },
      parties().map((x) => el('option', { value: x.id, selected: x.id === p?.id, text: x.name })));
    put(controlBox, el('div', { class: 'tv-row' }, select,
      el('button', { class: 'btn btn-sm', type: 'button', text: 'New party', onclick: (e) => call('travel:party:save', { mapId: view.mapId, name: `Party ${parties().length + 1}`, color: '#7ac0f3' }, e.currentTarget) })));
    if (!p) return;
    const name = el('input', { value: p.name, 'aria-label': 'Party name', maxlength: '60' });
    const color = el('input', { type: 'color', value: p.color, 'aria-label': 'Party colour', class: 'tv-color' });
    const players = (Array.isArray(ctx.players) ? ctx.players : [...(ctx.players?.values?.() ?? [])]).filter((x) => x.role !== 'gm' && x.role !== 'spectator');
    const everyone = el('input', { type: 'checkbox', checked: p.members === null });
    const memberBoxes = players.map((pl) => ({ id: pl.id, box: el('input', { type: 'checkbox', checked: p.members === null || p.members.includes(pl.id) }), name: pl.name }));
    const head = el('input', { class: 'tv-num', type: 'number', min: '1', max: '99', value: p.headcount ?? '', placeholder: 'auto', 'aria-label': 'Headcount (food and water)' });
    const food = el('input', { class: 'tv-num', type: 'number', min: '0', step: '0.5', value: String(p.supplies?.food ?? 0), 'aria-label': 'Food (lb)' });
    const water = el('input', { class: 'tv-num', type: 'number', min: '0', step: '0.5', value: String(p.supplies?.water ?? 0), 'aria-label': 'Water (gal)' });
    const note = el('input', { placeholder: 'Add a note to today…', 'aria-label': 'Note for today', maxlength: String(LIMITS.eventText) });
    const notePub = el('input', { type: 'checkbox', checked: true });
    const tbtn = (id) => el('button', { class: `btn btn-sm${tool === id ? ' btn-primary' : ''}`, type: 'button', 'aria-pressed': String(tool === id), text: TOOLS[id], onclick: () => setTool(tool === id ? null : id) });
    put(controlBox, 
      el('div', { class: 'tv-row' }, tbtn('place'), tbtn('move'),
        el('button', { class: 'btn btn-sm', type: 'button', text: 'Start day', disabled: !!p.day, onclick: (e) => call('travel:day:start', { mapId: view.mapId, partyId: p.id }, e.currentTarget) }),
        el('button', { class: 'btn btn-sm', type: 'button', text: 'Forage', onclick: async (e) => {
          const r = await call('travel:forage', { mapId: view.mapId, partyId: p.id }, e.currentTarget);
          if (r) announce(r.success ? `Foraging ${r.total}: found ${r.found}` : `Foraging ${r.total}: nothing found`);
        } }),
        el('button', { class: 'btn btn-sm', type: 'button', text: 'Make camp (long rest)', disabled: !p.day, onclick: (e) => call('travel:camp', { mapId: view.mapId, partyId: p.id, rest: true }, e.currentTarget) }),
        el('button', { class: 'btn btn-sm', type: 'button', text: 'End day, no rest', disabled: !p.day, onclick: (e) => call('travel:camp', { mapId: view.mapId, partyId: p.id, rest: false }, e.currentTarget) }),
        p.lost ? el('button', { class: 'btn btn-sm', type: 'button', text: 'Back on course', onclick: (e) => call('travel:party:save', { mapId: view.mapId, id: p.id, lost: false }, e.currentTarget) }) : null),
      tool === 'move' || tool === 'place' ? el('p', { class: 'tv-small', text: tool === 'move' ? 'Click a cell: the party walks there in a straight line (time, exploration and checks are applied). Esc ends.' : 'Click a cell to put the party there (no travel time). Esc ends.' }) : null,
      el('div', { class: 'tv-row' }, note, el('label', { class: 'tv-check' }, notePub, el('span', { text: 'players see it' })),
        el('button', { class: 'btn btn-sm', type: 'button', text: 'Add', disabled: !p.day, onclick: async (e) => {
          if (!note.value.trim()) return;
          if (await call('travel:note', { mapId: view.mapId, partyId: p.id, text: note.value, pub: notePub.checked }, e.currentTarget)) note.value = '';
        } })),
      el('details', { class: 'tv-details' }, el('summary', { text: 'Party settings' }),
        el('div', { class: 'tv-row' }, el('label', { class: 'tv-field' }, el('span', { text: 'Name' }), name), el('label', { class: 'tv-field' }, el('span', { text: 'Colour' }), color)),
        el('fieldset', { class: 'tv-fieldset' }, el('legend', { text: 'Members (who sees this party and its map)' }),
          el('label', { class: 'tv-check' }, everyone, el('span', { text: 'Everyone (and spectators)' })),
          memberBoxes.map((m) => el('label', { class: 'tv-check' }, m.box, el('span', { text: m.name })))),
        el('div', { class: 'tv-row' },
          el('label', { class: 'tv-field' }, el('span', { text: 'Headcount' }), head),
          el('label', { class: 'tv-field' }, el('span', { text: 'Food (lb)' }), food),
          el('label', { class: 'tv-field' }, el('span', { text: 'Water (gal)' }), water)),
        el('div', { class: 'tv-row' },
          el('button', { class: 'btn btn-sm btn-primary', type: 'button', text: 'Save party', onclick: (e) => call('travel:party:save', {
            mapId: view.mapId, id: p.id, name: name.value, color: color.value,
            members: everyone.checked ? null : memberBoxes.filter((m) => m.box.checked).map((m) => m.id),
            headcount: head.value === '' ? null : Number(head.value), supplies: { food: Number(food.value) || 0, water: Number(water.value) || 0 },
          }, e.currentTarget) }),
          el('button', { class: 'btn btn-sm btn-danger', type: 'button', text: 'Remove party', onclick: (e) => confirm(`Remove ${p.name}?`) && call('travel:party:remove', { mapId: view.mapId, id: p.id }, e.currentTarget) }))),
    );
  }

  // ------------------------------------------------------------ brush (GM)
  function renderBrush() {
    if (!brushBox) return;
    ui.clear(brushBox);
    if (!view.enabled) {
      put(brushBox, el('p', { class: 'muted tv-small', text: 'Turn travel on for this scene first.' }));
      return;
    }
    const tbtn = (id) => el('button', { class: `btn btn-sm${tool === id ? ' btn-primary' : ''}`, type: 'button', 'aria-pressed': String(tool === id), text: TOOLS[id], onclick: () => setTool(tool === id ? null : id) });
    put(brushBox, 
      el('div', { class: 'tv-terrains', role: 'group', 'aria-label': 'Terrain' },
        TERRAIN_IDS.map((id) => {
          const t = terrainOf(id);
          return el('button', {
            class: `tv-terrain${brush === id ? ' on' : ''}`, type: 'button', 'aria-pressed': String(brush === id),
            title: `${t.label}${t.difficult ? ' (difficult)' : ''}${t.impassable ? ' (impassable on foot)' : ''}`,
            onclick: () => { brush = id; setTool('paint'); },
          }, el('span', { class: 'tv-swatch', style: { background: t.color }, 'aria-hidden': 'true', text: t.icon }), el('span', { text: t.label }));
        })),
      el('div', { class: 'tv-row' }, tbtn('paint'), tbtn('erase'), tbtn('explore'), tbtn('unexplore'), tbtn('select'),
        el('label', { class: 'tv-field' }, el('span', { text: 'Brush size' }),
          el('select', { 'aria-label': 'Brush size', onchange: (e) => { brushSize = Number(e.target.value); } },
            [0, 1, 2].map((n) => el('option', { value: String(n), selected: n === brushSize, text: n ? `${n * 2 + 1} wide` : '1 cell' }))))),
      el('p', { class: 'tv-small muted', text: 'Drag on the map to paint. Explore brushes act on the party picked under Travel controls. Esc ends the tool.' }),
    );
  }

  // ------------------------------------------------------------ cell inspector (GM)
  function renderCell() {
    if (!cellBox) return;
    ui.clear(cellBox);
    if (!view.enabled || !selCell) {
      put(cellBox, el('p', { class: 'muted tv-small', text: 'Use “Inspect a cell” and click the map to edit a cell’s notes, hidden features and points of interest.' }));
      return;
    }
    const c = view.cells?.[selCell] ?? {};
    const mapId = view.mapId;
    const explored = parties().filter((p) => p.explored?.includes(selCell)).map((p) => p.name);
    put(cellBox, el('p', { class: 'tv-small' }, el('strong', { text: `Cell ${selCell}` }), ` · ${c.t ? terrainOf(c.t).label : 'no terrain'} · ${explored.length ? `explored by ${explored.join(', ')}` : 'unexplored'}`));
    const notes = el('textarea', { rows: 3, 'aria-label': 'GM notes', maxlength: String(LIMITS.notes), value: c.notes ?? '' });
    put(cellBox, el('label', { class: 'tv-field' }, el('span', { text: 'GM notes (never shown to players)' }), notes),
      el('button', { class: 'btn btn-sm', type: 'button', text: 'Save notes', onclick: (e) => call('travel:cell', { mapId, key: selCell, notes: notes.value }, e.currentTarget) }));

    put(cellBox, el('h4', { class: 'tv-sub', text: 'Features' }));
    for (const f of c.features ?? []) {
      put(cellBox, el('div', { class: 'tv-row tv-item' },
        el('span', { class: 'tv-grow', text: f.text }),
        el('button', { class: 'btn btn-sm', type: 'button', text: f.hidden ? 'Reveal' : 'Hide', 'aria-label': `${f.hidden ? 'Reveal' : 'Hide'} feature ${f.text}`, onclick: (e) => call('travel:feature:save', { mapId, key: selCell, id: f.id, text: f.text, hidden: !f.hidden }, e.currentTarget) }),
        el('button', { class: 'btn btn-sm', type: 'button', text: '×', 'aria-label': `Remove feature ${f.text}`, onclick: (e) => call('travel:feature:remove', { mapId, key: selCell, id: f.id }, e.currentTarget) })));
    }
    const ft = el('input', { placeholder: 'Hidden feature (e.g. an overgrown shrine)', 'aria-label': 'New feature', maxlength: String(LIMITS.featureText) });
    put(cellBox, el('div', { class: 'tv-row' }, ft, el('button', { class: 'btn btn-sm', type: 'button', text: 'Add hidden', onclick: async (e) => {
      if (ft.value.trim() && (await call('travel:feature:save', { mapId, key: selCell, text: ft.value, hidden: true }, e.currentTarget))) ft.value = '';
    } })));

    put(cellBox, el('h4', { class: 'tv-sub', text: 'Points of interest' }));
    const entries = ctx.state.journal?.list?.() ?? [];
    const entrySelect = (cur) => el('select', { 'aria-label': 'Journal entry' }, el('option', { value: '', text: '— no journal link —' }), entries.map((e) => el('option', { value: e.id, selected: e.id === cur, text: e.title })));
    for (const poi of c.pois ?? []) {
      const link = entrySelect(poi.entryId);
      put(cellBox, el('div', { class: 'tv-row tv-item' },
        el('span', { class: 'tv-grow', text: `${poi.icon} ${poi.name}${poi.hidden ? ' (hidden)' : ''}` }),
        link,
        el('button', { class: 'btn btn-sm', type: 'button', text: 'Link', onclick: (e) => call('travel:poi:save', { mapId, key: selCell, id: poi.id, entryId: link.value || null }, e.currentTarget) }),
        el('button', { class: 'btn btn-sm', type: 'button', text: poi.hidden ? 'Reveal' : 'Hide', onclick: (e) => call('travel:poi:save', { mapId, key: selCell, id: poi.id, hidden: !poi.hidden }, e.currentTarget) }),
        el('button', { class: 'btn btn-sm', type: 'button', text: '×', 'aria-label': `Remove ${poi.name}`, onclick: (e) => call('travel:poi:remove', { mapId, key: selCell, id: poi.id }, e.currentTarget) })));
    }
    const pn = el('input', { placeholder: 'Name', 'aria-label': 'Point of interest name', maxlength: String(LIMITS.poiName) });
    const pi = el('select', { 'aria-label': 'Icon' }, POI_ICONS.map((i) => el('option', { value: i, text: i })));
    const pe = entrySelect(null);
    put(cellBox, el('div', { class: 'tv-row' }, pi, pn, pe, el('button', { class: 'btn btn-sm', type: 'button', text: 'Add (hidden)', onclick: async (e) => {
      if (!pn.value.trim()) return;
      if (await call('travel:poi:save', { mapId, key: selCell, name: pn.value, icon: pi.value, entryId: pe.value || null, hidden: true }, e.currentTarget)) pn.value = '';
    } })));
  }

  // ------------------------------------------------------------ log (everyone)
  function renderLog() {
    ui.clear(logBox);
    const list = parties();
    let any = false;
    for (const p of list) {
      const days = [...(p.log ?? [])].reverse();
      const today = p.day && gm ? [{ ...p.day, today: true }] : [];
      if (!days.length && !today.length) continue;
      any = true;
      put(logBox, el('h4', { class: 'tv-sub', text: p.name }));
      const ul = el('ul', { class: 'tv-log' });
      for (const d of [...today, ...days]) {
        ul.append(el('li', {},
          el('div', {}, el('strong', { text: `${d.today ? 'Today, ' : ''}Day ${d.n}` }), ` · ${d.date} · ${d.miles} mi`,
            d.entryId ? el('button', { class: 'btn btn-sm btn-link', type: 'button', text: 'Journal', onclick: () => ctx.state.journal?.open?.(d.entryId) }) : null),
          el('ul', { class: 'tv-events' }, (d.events ?? []).map((ev) => el('li', { class: gm && ev.pub === false ? 'tv-gmonly' : '', text: `${gm && ev.pub === false ? '[GM] ' : ''}${ev.text}` })))));
      }
      put(logBox, ul);
    }
    if (!any) put(logBox, el('p', { class: 'muted tv-small', text: 'No days on the road yet.' }));
  }

  // ------------------------------------------------------------ rules (GM)
  function renderRules() {
    if (!rulesBox) return;
    ui.clear(rulesBox);
    const st = view.settings;
    if (!st) return;
    const set = (patch, btn) => call('travel:settings', patch, btn);
    const sel = (label, key, opts) => el('label', { class: 'tv-field' }, el('span', { text: label }),
      el('select', { onchange: (e) => set({ [key]: e.target.value }) }, opts.map(([v, t]) => el('option', { value: v, selected: st[key] === v, text: t }))));
    const chk = (label, key) => el('label', { class: 'tv-check' }, el('input', { type: 'checkbox', checked: !!st[key], onchange: (e) => set({ [key]: e.target.checked }) }), el('span', { text: label }));
    const night = el('input', { class: 'tv-num', type: 'number', min: '0', max: '4', step: '0.25', value: String(st.nightFactor), 'aria-label': 'Night encounter factor', onchange: (e) => set({ nightFactor: Number(e.target.value) }) });
    const yieldIn = el('input', { class: 'tv-num', value: st.forageYield, 'aria-label': 'Forage yield dice', onchange: (e) => set({ forageYield: e.target.value }) });
    put(rulesBox, 
      el('div', { class: 'tv-row' },
        sel('Random encounters', 'encounters', ENCOUNTER_MODES.map((m) => [m, { off: 'Off', prompt: 'Ask me each watch', auto: 'Roll automatically' }[m]])),
        sel('Difficulty', 'difficulty', DIFFICULTIES.map((d) => [d, d[0].toUpperCase() + d.slice(1)])),
        el('label', { class: 'tv-field' }, el('span', { text: 'Night factor' }), night)),
      el('div', { class: 'tv-row' },
        sel('Food & water', 'supplies', SUPPLY_MODES.map((m) => [m, { off: 'Not tracked', track: 'Tracked here', partyinv: 'Rations from the party stash' }[m]])),
        el('label', { class: 'tv-field' }, el('span', { text: 'Forage yield (+WIS)' }), yieldIn),
        sel('Reveal radius', 'revealRadius', [0, 1, 2, 3].map((n) => [n, String(n)]))),
      chk('Navigation checks at the start of each day', 'navigation'),
      chk('Weather per day (by terrain and season)', 'weather'),
      chk('Apply exhaustion to failed saves (forced march, hunger, thirst)', 'autoExhaustion'),
      chk('Write each day to the journal', 'logToJournal'),
      sel('Journal entries are', 'logVis', [['all', 'Shared with everyone'], ['private', 'GM only']]),
    );
    // Per-terrain DCs and chances.
    const table = el('table', { class: 'tv-table' },
      el('caption', { class: 'tv-small', text: 'Per terrain: navigation (WIS Survival) DC, foraging DC, encounter % per watch, difficult terrain. Defaults use the SRD typical DCs.' }),
      el('thead', {}, el('tr', {}, ['Terrain', 'Nav DC', 'Forage DC', 'Enc %', 'Difficult'].map((h) => el('th', { scope: 'col', text: h })))),
      el('tbody', {}, TERRAIN_IDS.map((id) => {
        const t = terrainOf(id);
        const num = (k, max) => el('input', { class: 'tv-num', type: 'number', min: '0', max: String(max), value: String(t[k]), 'aria-label': `${t.label} ${k}`, onchange: (e) => set({ terrains: { [id]: { [k]: Number(e.target.value) } } }) });
        return el('tr', {}, el('th', { scope: 'row', text: t.label }), el('td', {}, num('navDC', 30)), el('td', {}, num('forageDC', 30)), el('td', {}, num('chance', 100)),
          el('td', {}, el('input', { type: 'checkbox', checked: !!t.difficult, 'aria-label': `${t.label} difficult`, onchange: (e) => set({ terrains: { [id]: { difficult: e.target.checked } } }) })));
      })));
    put(rulesBox, table, el('button', { class: 'btn btn-sm', type: 'button', text: 'Reset terrain table', onclick: (e) => set({ terrains: Object.fromEntries(TERRAIN_IDS.map((id) => [id, null])) }, e.currentTarget) }));
  }

  function renderAll() {
    renderJourney();
    renderPrompts();
    renderControls();
    renderBrush();
    renderCell();
    renderLog();
    renderRules();
  }

  // ------------------------------------------------------------ tools
  function setTool(id) {
    if (id && !gm) return;
    if (id && !onScene()) {
      ui.toast('Turn travel on for this scene first', { type: 'error' });
      id = null;
    }
    tool = id;
    bus.emit('board:tool', { id: 'travel', active: !!id });
    document.body.classList.toggle('tv-tool-on', !!id);
    if (id) announce(`${TOOLS[id]} tool on. Escape ends it.`);
    renderControls();
    renderBrush();
    board.requestRender('travel-tool');
  }
  bus.on('board:tool', (t) => t && t.id !== 'travel' && t.active && tool && setTool(null));

  // Paint strokes: cells collected while dragging, sent in batches.
  let pending = new Set();
  let flushTimer = null;
  function flush() {
    clearTimeout(flushTimer);
    flushTimer = null;
    if (!pending.size) return;
    const cells = [...pending].slice(0, LIMITS.paint);
    pending = new Set([...pending].slice(LIMITS.paint));
    const p = party();
    if (tool === 'paint' || tool === 'erase') call('travel:paint', { mapId: view.mapId, cells, terrain: tool === 'paint' ? brush : null });
    else if (p) call('travel:explore', { mapId: view.mapId, partyId: p.id, cells, state: tool === 'explore' ? 'explored' : 'unexplored' });
    if (pending.size) flushTimer = setTimeout(flush, 150);
  }
  function brushAt(x, y) {
    const g = grid();
    const c = cellAt(g, x, y);
    for (const n of cellsInRange(g, c, brushSize)) {
      const k = cellKey(n);
      if (pending.has(k)) continue;
      pending.add(k);
      if (tool === 'paint') view.cells[k] = { ...(view.cells[k] ?? {}), t: brush }; // optimistic
    }
    board.requestRender('travel-terrain');
    if (!flushTimer) flushTimer = setTimeout(flush, 150);
  }

  board.addLayer({
    id: 'travel-tool',
    z: 89,
    draw() {},
    pointerDown(e) {
      if (!tool || !gm || !onScene()) return null;
      const ev = e.event;
      if (ev.altKey || ev.ctrlKey || ev.metaKey || (ev.button !== undefined && ev.button !== 0)) return null;
      const key = cellKey(cellAt(grid(), e.x, e.y));
      const p = party();
      if (tool === 'select') {
        selCell = key;
        renderCell();
        board.requestRender('travel-party');
        ui.activate('travel');
        return {};
      }
      if (tool === 'place' || tool === 'move') {
        if (!p) return {};
        if (tool === 'place') call('travel:party:save', { mapId: view.mapId, id: p.id, at: key });
        else {
          call('travel:move', { mapId: view.mapId, partyId: p.id, to: key }).then((r) => {
            if (!r) return;
            const msg = `${p.name} travelled ${r.miles} mi in ${hours(r.minutes)} h${r.prompts ? `; ${r.prompts} prompt${r.prompts === 1 ? '' : 's'} to resolve` : ''}`;
            ui.toast(msg);
            announce(msg);
          });
        }
        return {};
      }
      brushAt(e.x, e.y);
      return {
        move(m) {
          brushAt(m.x, m.y);
        },
        end() {
          flush();
        },
        cancel() {
          pending.clear();
          clearTimeout(flushTimer);
          flushTimer = null;
          refresh();
        },
      };
    },
  });

  window.addEventListener('keydown', (ev) => {
    if (!ctx.keys.isBoardShortcutAllowed(ev)) return;
    if (ev.key === 'Escape' && tool) {
      setTool(null);
      ev.preventDefault();
      ev.stopImmediatePropagation();
      return;
    }
    if (ev.shiftKey && !ev.ctrlKey && !ev.metaKey && !ev.altKey && (ev.key === 'O' || ev.key === 'o')) {
      ui.activate('travel');
      ev.preventDefault();
      ev.stopImmediatePropagation();
    }
  }, { capture: true });

  // ------------------------------------------------------------ drawing
  function cellPath(g, gr, c) {
    const pts = cellCorners(gr, c);
    g.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) g.lineTo(pts[i].x, pts[i].y);
    g.closePath();
  }
  let exploredCache = { key: '', loops: [] };
  function exploredLoops(gr, p) {
    const key = `${p.id}|${p.explored.length}|${gr.type}|${gr.size}|${gr.offsetX}|${gr.offsetY}`;
    if (exploredCache.key !== key) exploredCache = { key, loops: outline(gr, p.explored) };
    return exploredCache.loops;
  }

  board.addLayer({
    id: 'travel-terrain',
    z: 14,
    cache: 'scene',
    draw(g, b) {
      if (!onScene()) return;
      const gr = grid();
      const size = Number(gr.size) || 70;
      const r = b.visibleRect();
      const pad = size;
      const inView = (p) => p.x > r.x - pad && p.x < r.x + r.w + pad && p.y > r.y - pad && p.y < r.y + r.h + pad;
      // Players without fog sync: cover what they have not explored (cosmetic; the data is never sent).
      if (!gm && !view.fogSync) {
        const known = new Set(view.explored ?? []);
        g.fillStyle = '#0d0f15';
        g.beginPath();
        let n = 0;
        const add = (q, rr) => {
          if (n++ > 30000 || known.has(`${q},${rr}`)) return;
          cellPath(g, gr, { q, r: rr });
        };
        if (isHex(gr)) forEachHexInRect(gr, r, add);
        else {
          const ox = Number(gr.offsetX) || 0;
          const oy = Number(gr.offsetY) || 0;
          for (let q = Math.floor((r.x - ox) / size) - 1; q <= Math.ceil((r.x + r.w - ox) / size); q++) {
            for (let rr = Math.floor((r.y - oy) / size) - 1; rr <= Math.ceil((r.y + r.h - oy) / size); rr++) add(q, rr);
          }
        }
        g.fill();
      }
      g.save();
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      for (const [k, c] of Object.entries(view.cells ?? {})) {
        const cell = parseKey(k);
        if (!cell) continue;
        const ctr = cellCenter(gr, cell);
        if (!inView(ctr)) continue;
        const t = c.t ? terrainOf(c.t) : null;
        if (t) {
          g.beginPath();
          cellPath(g, gr, cell);
          g.globalAlpha = 0.32;
          g.fillStyle = t.color;
          g.fill();
          g.globalAlpha = 0.85;
          g.fillStyle = '#1b1b1b';
          g.font = `${Math.round(size * 0.32)}px serif`;
          g.fillText(t.icon, ctr.x, ctr.y + size * 0.12);
        }
        const pois = (c.pois ?? []).filter((x) => gm || !x.hidden);
        if (pois.length) {
          g.globalAlpha = 1;
          g.font = `bold ${Math.round(size * 0.3)}px serif`;
          g.fillStyle = pois.every((x) => x.hidden) ? '#9a8fb8' : '#f3d77a';
          g.strokeStyle = '#000';
          g.lineWidth = size * 0.04;
          g.strokeText(pois[0].icon, ctr.x, ctr.y - size * 0.22);
          g.fillText(pois[0].icon, ctr.x, ctr.y - size * 0.22);
        }
        if (gm && (c.notes || c.features?.some((f) => f.hidden))) {
          g.globalAlpha = 0.9;
          g.fillStyle = '#c86df0';
          g.beginPath();
          g.arc(ctr.x + size * 0.28, ctr.y - size * 0.2, size * 0.05, 0, Math.PI * 2);
          g.fill();
        }
      }
      g.restore();
      // GM: outline what the selected party has explored.
      const p = party();
      if (gm && p?.explored?.length) {
        g.save();
        g.strokeStyle = p.color;
        g.lineWidth = Math.max(1.5, size * 0.04);
        g.setLineDash([size * 0.15, size * 0.1]);
        g.beginPath();
        for (const l of exploredLoops(gr, p)) {
          g.moveTo(l.pts[0].x, l.pts[0].y);
          for (let i = 1; i < l.pts.length; i++) g.lineTo(l.pts[i].x, l.pts[i].y);
          g.closePath();
        }
        g.stroke();
        g.restore();
      }
    },
  });

  board.addLayer({
    id: 'travel-party',
    z: 31,
    cache: 'tokens',
    draw(g) {
      if (!onScene()) return;
      const gr = grid();
      const size = Number(gr.size) || 70;
      for (const p of parties()) {
        const trail = (p.trail ?? []).slice(-80).map(parseKey).filter(Boolean).map((c) => cellCenter(gr, c));
        if (trail.length > 1) {
          g.save();
          g.strokeStyle = p.color;
          g.globalAlpha = 0.7;
          g.lineWidth = size * 0.06;
          g.setLineDash([size * 0.12, size * 0.1]);
          g.beginPath();
          g.moveTo(trail[0].x, trail[0].y);
          for (const pt of trail.slice(1)) g.lineTo(pt.x, pt.y);
          g.stroke();
          g.restore();
        }
        const at = parseKey(p.at);
        if (!at) continue;
        const c = cellCenter(gr, at);
        g.save();
        g.beginPath();
        g.arc(c.x, c.y, size * 0.26, 0, Math.PI * 2);
        g.fillStyle = p.color;
        g.shadowColor = 'rgba(0,0,0,0.6)';
        g.shadowBlur = size * 0.1;
        g.fill();
        g.shadowBlur = 0;
        g.lineWidth = size * 0.05;
        g.strokeStyle = '#fff';
        g.stroke();
        g.fillStyle = '#111';
        g.font = `bold ${Math.round(size * 0.26)}px sans-serif`;
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        g.fillText((p.name.trim()[0] ?? 'P').toUpperCase(), c.x, c.y + 1);
        g.restore();
      }
      if (gm && selCell && parseKey(selCell)) {
        g.save();
        g.beginPath();
        cellPath(g, gr, parseKey(selCell));
        g.strokeStyle = '#ffffff';
        g.lineWidth = Math.max(2, size * 0.05);
        g.stroke();
        g.restore();
      }
    },
  });

  // ------------------------------------------------------------ sync
  function describeChanges(prev, next) {
    if (!prev?.enabled || !next?.enabled || prev.mapId !== next.mapId) return;
    for (const p of next.parties ?? []) {
      const before = (prev.parties ?? []).find((x) => x.id === p.id);
      if (!before) continue;
      if (before.at !== p.at && p.at) {
        const t = next.cells?.[p.at]?.t;
        announce(`${p.name} is now in ${t ? terrainOf(t)?.label ?? 'unknown terrain' : 'unknown terrain'}. ${p.day ? `${hours(p.day.minutes)} hours on the road today.` : ''}`);
      }
      if (p.day && (!before.day || before.day.n !== p.day.n)) announce(`${p.name}: day ${p.day.n} of the journey begins${p.day.weather ? `, weather ${p.day.weather}` : ''}.`);
      if (!p.day && before.day) announce(`${p.name} makes camp.`);
    }
    if (gm) {
      const n = (next.prompts ?? []).length - (prev.prompts ?? []).length;
      if (n > 0) announce(`${n} new travel prompt${n === 1 ? '' : 's'} to resolve.`);
    }
  }
  function apply(travel) {
    if (!travel) return;
    const prev = view;
    view = { cells: {}, ...travel };
    if (gm && !parties().some((p) => p.id === selParty)) selParty = parties()[0]?.id ?? null;
    if (tool && !onScene()) setTool(null);
    const sig = JSON.stringify([view.mapId, (view.parties ?? []).map((p) => [p.at, p.day?.n ?? null]), (view.prompts ?? []).length]);
    if (sig !== lastAnnounced) describeChanges(prev, view);
    lastAnnounced = sig;
    renderAll();
    board.requestRender();
  }
  socket.on('travel:state', ({ travel }) => apply(travel));
  socket.on('travel:cells', ({ mapId, cells }) => {
    if (!gm || mapId !== view.mapId) return;
    for (const [k, c] of Object.entries(cells ?? {})) {
      if (c) view.cells[k] = c;
      else delete view.cells[k];
    }
    if (selCell && Object.hasOwn(cells, selCell)) renderCell();
    board.requestRender('travel-terrain');
  });
  socket.on('travel:notice', ({ text }) => {
    if (!gm) return;
    ui.toast(text);
    announce(text);
  });
  let refreshTimer = null;
  function refresh() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(async () => {
      try {
        apply((await socket.request('travel:get', {})).travel);
      } catch {
        /* offline: the resync after reconnect brings it */
      }
    }, 250);
  }
  bus.on('map:changed', refresh); // a GM preview does not re-run onSync
  bus.on('calendar:changed', refresh);
  renderAll();
}
