// Overland travel & hexcrawl (F-073).
//
// A scene with a grid (hex or square) becomes a hexcrawl: the GM paints a
// terrain per cell, writes GM notes, hidden features and points of interest
// (linked to journal entries), and moves one or more parties across it. Moving
// spends travel time at the SRD travel pace (difficult terrain halves the
// speed), advances the in-world calendar (F-072, or an internal clock when the
// calendar is off), explores the cells around the party, queues forced-march
// CON saves after 8 hours, random encounter checks per watch (encounter
// generator environments, F-016), navigation checks at the start of each day,
// and weather per day (F-054 presets by terrain and season). Camping consumes
// food and water (tracked here or as rations in the party stash, F-049), takes
// a long rest through the calendar and writes the day to the journal.
// Pure rules and geometry: public/js/modules/travel-logic.js.
//
// State (rooms ns "travel"):
//   { settings, clock, scenes: { [mapId]: scene }, prompts: [prompt] }
//   scene  { enabled, milesPerHex, fogSync, cells: { "q,r": cell }, parties: [party] }
//   cell   { t?, notes?, features?: [{ id, text, hidden }], pois?: [{ id, name, icon, entryId, hidden, notes }] }
//   party  { id, name, color, members: null | [playerId], at: key|null, pace, explored: [key], visited: [key],
//            trail: [key], votes: { playerId: pace }, lost, navigatorId, foragerId, headcount, supplies: { food, water },
//            foodless, day: day | null, log: [day] }
//   day    { n, start, date, minutes, miles, route: [{ k, t }], events: [{ text, pub, kind, at }], weather, hot, entryId }
//   prompt { id, mapId, partyId, kind: 'encounter'|'forced'|'nav'|'water', text, dc?, terrain?, watch?, chance?, at }
//   clock  minutes since the journey began (used only while the calendar is off)
//
// Who sees what. GMs: everything. Players and spectators: only the cells that a
// party they travel with has explored (terrain, revealed features and POIs, a
// journal link only when the journal lets them read it), those parties' marker,
// trail, pace, votes and public log. Unexplored cells, GM notes, hidden
// features and POIs, prompts, encounter results, the "lost" flag and other
// parties never leave the server for them (travel-logic.js playerView). With
// "fog sync" on, the scene's fog (F-004) reveals exactly the explored cells, so
// the map picture under unexplored cells is never sent either.
//
// Socket events (client -> server; GM unless noted):
//   travel:get        {}                                      member + spectator -> { travel }
//   travel:scene      { mapId?, enabled?, milesPerHex?, fogSync? }
//   travel:paint      { mapId?, cells: [key], terrain: id | null }
//   travel:explore    { mapId?, partyId, cells: [key], state: 'explored'|'visited'|'unexplored' }
//   travel:cell       { mapId?, key, notes }
//   travel:feature:save { mapId?, key, id?, text, hidden }   travel:feature:remove { mapId?, key, id }
//   travel:poi:save   { mapId?, key, id?, name, icon, entryId, hidden, notes }   travel:poi:remove { mapId?, key, id }
//   travel:party:save { mapId?, id?, name?, color?, members?, at?, pace?, navigatorId?, foragerId?, headcount?, supplies?, lost? }
//   travel:party:remove { mapId?, id }
//   travel:vote       { mapId?, partyId, pace }                party member (not spectators)
//   travel:move       { mapId?, partyId, to: key } | { path: [key] }  -> { steps, minutes, miles, prompts }
//   travel:prompt     { id, action: 'roll' | 'skip' | 'result', total? }
//   travel:forage     { mapId?, partyId, total? }
//   travel:camp       { mapId?, partyId, rest?, hot? }        end the day (supplies, long rest, journal)
//   travel:day:start  { mapId?, partyId }                     weather + navigation check
//   travel:note       { mapId?, partyId, text, pub? }
//   travel:settings   { ...settings }
// Server -> client: travel:state { travel } (per viewer, their scene),
//   travel:cells { mapId, cells: { key: cell | null } } (GMs, paint diffs).
// services.travel: { scene(code, mapId), view(code, player), partyAt(code, mapId, partyId) }.

import crypto from 'node:crypto';
import {
  LIMITS, PACES, PACE_IDS, TERRAINS, TERRAIN_IDS, TRAVEL_HOURS, WATCHES, DEFAULT_SETTINGS, POI_ICONS,
  adjacent, cellLine, cellsInRange, cleanFeature, cleanKey, cleanPoi, cleanSettings, dailyNeeds, encounterChance,
  fogOpsFor, fogRebuild, foodlessLimit, forcedMarchDC, hasCells, parseKey, partiesOf, playerView, seasonKey,
  stepMinutes, tally, terrainRules, waterOutcome, watchAt, watchesCrossed, weatherFor,
} from '../../../public/js/modules/travel-logic.js';
import { dayMinutes, isNight, sunAt, formatDate, dateOf } from '../../../public/js/modules/calendar-logic.js';

export const order = 190; // after calendar (187), journal, fog, weather, encounter, partyinv; all looked up lazily

const NS = 'travel';
const newId = (p) => `${p}${crypto.randomBytes(6).toString('base64url')}`;
const FOG_SOFT_LIMIT = 700; // fog keeps at most 800 operations per map
const TRAIL_MAX = 400;
const COLORS = /^#[0-9a-f]{6}$/i;

export function register({ rooms, services, events, validate, UserError, log }) {
  const fail = (m) => {
    throw new UserError(m);
  };
  const rng = () => crypto.randomInt(0, 1e9) / 1e9;

  // ------------------------------------------------------------ state
  function load(code) {
    const s = rooms.getState(code, NS, null);
    if (!s || typeof s !== 'object') return { settings: structuredClone(DEFAULT_SETTINGS), clock: 8 * 60, scenes: {}, prompts: [] };
    s.settings = { ...structuredClone(DEFAULT_SETTINGS), ...(s.settings ?? {}) };
    s.scenes ??= {};
    s.prompts ??= [];
    s.clock ??= 8 * 60;
    return s;
  }
  const save = (code, s) => rooms.setState(code, NS, s);
  const anyGM = (room) => [...room.players.values()].find((p) => rooms.isGM(p)) ?? null;
  const say = (code, text) => services.chat?.system?.(code, text);
  const gridOf = (code, mapId) => services.maps?.gridOf?.(code, mapId) ?? null;

  function mapExists(code, mapId) {
    return !!services.maps?.state?.(code)?.maps?.some((m) => m.id === mapId);
  }
  /** The scene a GM call is about: data.mapId or the GM's own scene. */
  function sceneId(code, data, player) {
    const id = data.mapId === undefined || data.mapId === null ? services.maps?.viewOf?.(code, player) : validate.cleanId(data.mapId, 'scene');
    if (!id || !mapExists(code, id)) throw new UserError('Pick a scene first', 404);
    return id;
  }
  function sceneOf(s, mapId, { create = false } = {}) {
    let sc = s.scenes[mapId];
    if (!sc && create) {
      if (Object.keys(s.scenes).length >= LIMITS.scenes) throw new UserError(`At most ${LIMITS.scenes} hexcrawl scenes`);
      sc = s.scenes[mapId] = { enabled: false, milesPerHex: 6, fogSync: true, cells: {}, parties: [] };
    }
    return sc ?? null;
  }
  function requireScene(s, mapId) {
    const sc = sceneOf(s, mapId);
    if (!sc?.enabled) throw new UserError('Turn on travel for this scene first');
    return sc;
  }
  function requireParty(sc, id) {
    const pid = validate.cleanId(id, 'party');
    const p = sc.parties.find((x) => x.id === pid);
    if (!p) throw new UserError('Party not found', 404);
    return p;
  }
  function cleanKeys(list, max = LIMITS.paint) {
    if (!Array.isArray(list)) throw new UserError('Pick some cells');
    if (list.length > max) throw new UserError(`At most ${max} cells at once`);
    const out = new Set();
    for (const k of list) {
      const c = cleanKey(k);
      if (!c) throw new UserError('Invalid cell');
      out.add(c);
    }
    return [...out];
  }
  const keyArg = (v) => cleanKey(v) ?? fail('Invalid cell');

  // ------------------------------------------------------------ time
  /** { on, cal, now, dayLen } of the in-world clock (calendar or internal). */
  function clock(code, s) {
    const room = rooms.getRoom(code);
    const v = room && services.calendar?.view ? services.calendar.view(code, anyGM(room) ?? { role: 'gm' }) : null;
    if (v?.enabled && v.cal) return { on: true, cal: v.cal, now: v.now, dayLen: dayMinutes(v.cal) };
    return { on: false, cal: null, now: s.clock, dayLen: 1440 };
  }
  function timeInfo(code, s) {
    const c = clock(code, s);
    const m = ((c.now % c.dayLen) + c.dayLen) % c.dayLen;
    const watch = watchAt(m, c.dayLen);
    const night = c.on ? isNight(c.cal, c.now) : WATCHES[watch].night;
    const label = c.on ? formatDate(c.cal, c.now, { time: true }) : `Journey day ${Math.floor(c.now / 1440) + 1}, ${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
    return { calendar: c.on, now: c.now, label, watch: WATCHES[watch].label, night, season: c.on ? seasonKey(sunAt(c.cal, c.now).season) : 'summer' };
  }
  const dateLabel = (code, s) => {
    const c = clock(code, s);
    return c.on ? formatDate(c.cal, c.now) : `Journey day ${Math.floor(c.now / 1440) + 1}`;
  };
  /** Spend time: through the calendar (announcements, events, daylight) or the internal clock. */
  async function passTime(room, s, minutes, label) {
    const c = clock(room.code, s);
    if (c.on) {
      await services.calendar.advance(room.code, minutes, { label });
      return { t0: c.now, t1: c.now + minutes, dayLen: c.dayLen, cal: c.cal };
    }
    s.clock += minutes;
    return { t0: c.now, t1: c.now + minutes, dayLen: 1440, cal: null };
  }

  // ------------------------------------------------------------ views
  const canViewEntry = (code, player) => (id) => !!services.journal?.canView?.(code, id, player);
  function gmView(code, s, mapId) {
    const sc = sceneOf(s, mapId);
    const time = timeInfo(code, s);
    const terrains = Object.fromEntries(TERRAIN_IDS.map((id) => [id, terrainRules(id, s.settings)]));
    if (!sc) return { mapId, enabled: false, gm: true, settings: s.settings, terrains, time, prompts: [] };
    return {
      mapId,
      gm: true,
      ...structuredClone(sc),
      parties: sc.parties.map((p) => ({ ...structuredClone(p), tally: tally(p.votes) })),
      prompts: s.prompts.filter((p) => p.mapId === mapId),
      settings: s.settings,
      terrains,
      time,
    };
  }
  function viewFor(code, s, player) {
    const mapId = services.maps?.viewOf?.(code, player) ?? null;
    if (!mapId) return { mapId: null, enabled: false, gm: rooms.isGM(player) };
    if (rooms.isGM(player)) return gmView(code, s, mapId);
    const sc = sceneOf(s, mapId);
    if (!sc?.enabled) return { mapId, enabled: false, gm: false };
    const time = timeInfo(code, s);
    return { mapId, ...playerView(sc, player, { canViewEntry: canViewEntry(code, player) }), time: { label: time.label, watch: time.watch, night: time.night, calendar: time.calendar } };
  }

  // Per-player last payload, so unchanged player views are not re-sent.
  const sent = new Map(); // code -> Map(playerId -> json)
  events.on('room:deleted', ({ roomCode }) => sent.delete(roomCode));
  function broadcast(code, s = load(code), { force = false } = {}) {
    const room = rooms.getRoom(code);
    if (!room) return;
    let last = sent.get(code);
    if (!last) sent.set(code, (last = new Map()));
    for (const p of room.players.values()) {
      const travel = viewFor(code, s, p);
      const json = JSON.stringify(travel);
      if (!force && !rooms.isGM(p) && last.get(p.id) === json) continue;
      last.set(p.id, json);
      rooms.emitToPlayer(code, p.id, 'travel:state', { travel });
    }
  }
  function gmCells(code, mapId, cells) {
    rooms.emitToGM(code, 'travel:cells', { mapId, cells });
  }

  // ------------------------------------------------------------ fog sync
  const unionExplored = (sc) => {
    const u = new Set();
    for (const p of sc.parties) for (const k of p.explored) u.add(k);
    return u;
  };
  async function fogApply(room, mapId, ops) {
    const gm = anyGM(room);
    if (!gm || !ops.length || !rooms.hasHandler('fog:op')) return;
    for (const op of ops) await rooms.invoke('fog:op', room, gm, { mapId, op });
  }
  /** Reveal (or re-hide) cells in the scene's fog when the explored union changed. */
  async function fogSync(room, mapId, sc, before, after) {
    if (!sc.fogSync || !services.fog) return;
    const grid = gridOf(room.code, mapId);
    if (!hasCells(grid)) return;
    const added = [...after].filter((k) => !before.has(k));
    const removed = [...before].filter((k) => !after.has(k));
    if (!added.length && !removed.length) return;
    try {
      const rec = services.fog.state(room.code, mapId);
      const ops = [...fogOpsFor(grid, added, 'r'), ...fogOpsFor(grid, removed, 'h')];
      if ((rec?.ops?.length ?? 0) + ops.length > FOG_SOFT_LIMIT) await fogReset(room, mapId, sc);
      else await fogApply(room, mapId, ops);
    } catch (err) {
      log?.warn?.('[travel] fog sync failed', err?.message);
      rooms.emitToGM(room.code, 'travel:notice', { text: `Fog sync: ${err.message}` });
    }
  }
  /** Fog on, everything fogged, then exactly the explored cells revealed. */
  async function fogReset(room, mapId, sc) {
    const gm = anyGM(room);
    const grid = gridOf(room.code, mapId);
    if (!gm || !services.fog || !hasCells(grid)) return;
    const ops = fogRebuild(grid, [...unionExplored(sc)]);
    if (ops.length > FOG_SOFT_LIMIT) throw new UserError('Too many separate explored areas for the fog; reveal some by hand');
    if (!services.fog.state(room.code, mapId)?.enabled) await rooms.invoke('fog:enable', room, gm, { mapId, enabled: true });
    await rooms.invoke('fog:reset', room, gm, { mapId });
    await fogApply(room, mapId, ops);
  }

  // ------------------------------------------------------------ exploring
  /** Mark cells explored (and visited) for a party; returns the newly explored keys. */
  function explore(p, keys, { visited = false } = {}) {
    const ex = new Set(p.explored);
    const fresh = [];
    for (const k of keys) {
      if (ex.has(k)) continue;
      if (ex.size >= LIMITS.explored) break;
      ex.add(k);
      fresh.push(k);
    }
    p.explored = [...ex];
    if (visited) {
      const v = new Set(p.visited);
      for (const k of keys) if (ex.has(k)) v.add(k);
      p.visited = [...v].slice(-LIMITS.explored);
    }
    return fresh;
  }
  function surroundings(grid, at, radius) {
    return cellsInRange(grid, parseKey(at), radius).map((c) => `${c.q},${c.r}`).filter((k) => cleanKey(k));
  }

  // ------------------------------------------------------------ party & day helpers
  const terrainAt = (sc, key) => (key && sc.cells[key]?.t) || null;
  /** Character sheets travelling with the party: owned by its members (or by every non-GM seat for "everyone"). */
  function partySheets(code, p) {
    const sheets = services.sheets?.list?.(code) ?? [];
    const room = rooms.getRoom(code);
    const ok = (ownerId) => {
      if (!ownerId) return false;
      const pl = room?.players.get(ownerId);
      if (!pl || rooms.isGM(pl) || rooms.isSpectator?.(pl)) return false;
      return p.members === null || p.members.includes(ownerId);
    };
    return sheets.filter((sh) => ok(sh.ownerId));
  }
  const derived = (sh) => {
    try {
      return services.sheets.derive(sh.data);
    } catch {
      return null;
    }
  };
  const nameOf = (sh) => sh.data?.name || 'Character';
  function headcount(code, p) {
    if (Number.isInteger(p.headcount) && p.headcount > 0) return p.headcount;
    return Math.max(1, partySheets(code, p).length);
  }
  function addEvent(p, text, { pub = true, kind = 'note', at = null } = {}) {
    if (!p.day) return;
    p.day.events.push({ text: String(text).slice(0, LIMITS.eventText), pub, kind, at });
    if (p.day.events.length > LIMITS.dayEvents) p.day.events.splice(0, p.day.events.length - LIMITS.dayEvents);
  }
  function addPrompt(s, prompt) {
    s.prompts.push({ id: newId('tp_'), created: Date.now(), ...prompt });
    if (s.prompts.length > LIMITS.prompts) s.prompts.splice(0, s.prompts.length - LIMITS.prompts);
  }
  /** Best Survival among the party's sheets, or the chosen one. */
  function survivalSheet(code, p, wanted) {
    const list = partySheets(code, p);
    const pick = list.find((sh) => sh.id === wanted);
    if (pick) return pick;
    let best = null;
    let bestMod = -99;
    for (const sh of list) {
      const m = derived(sh)?.skills?.survival ?? -99;
      if (m > bestMod) [best, bestMod] = [sh, m];
    }
    return best;
  }
  const d20 = (mod) => {
    const r = services.dice?.roll?.(`1d20${mod >= 0 ? '+' : ''}${mod}`);
    return r ? r.total : crypto.randomInt(1, 21) + mod;
  };

  async function startDay(room, s, mapId, sc, p) {
    const code = room.code;
    const time = timeInfo(code, s);
    const n = (p.log.at(-1)?.n ?? 0) + 1;
    p.day = { n, start: time.now, date: dateLabel(code, s), minutes: 0, miles: 0, route: [], events: [], weather: null, hot: false, entryId: null };
    p.votes = {};
    const terrain = terrainAt(sc, p.at);
    // Weather for the day (weather module presets by terrain and season).
    if (s.settings.weather && services.weather?.set && terrain) {
      const preset = weatherFor(terrain, time.season, rng);
      try {
        services.weather.set(code, mapId, { preset });
        p.day.weather = preset;
        addEvent(p, `Weather: ${preset}`, { kind: 'weather' });
      } catch (err) {
        log?.warn?.('[travel] weather failed', err?.message);
      }
    }
    p.day.hot = !!(terrain && terrainRules(terrain, s.settings)?.hot) || ['embers', 'sandstorm'].includes(p.day.weather);
    // Navigation check (WIS Survival vs the terrain's DC) at the start of the day.
    const rules = terrain && terrainRules(terrain, s.settings);
    if (s.settings.navigation && rules?.navDC > 0) {
      addPrompt(s, { mapId, partyId: p.id, kind: 'nav', dc: rules.navDC, terrain, text: `Navigation: ${p.name} — Wisdom (Survival) DC ${rules.navDC} (${rules.label})` });
    }
  }

  /** Encounter checks for every watch the journey crossed, in the terrain of each moment. */
  function encounterChecks(s, mapId, p, crossed, terrainAtTime, cal) {
    if (s.settings.encounters === 'off') return [];
    const made = [];
    for (const w of crossed) {
      const terrain = terrainAtTime(w.at);
      if (!terrain) continue;
      const night = cal ? isNight(cal, w.at) : WATCHES[w.index].night;
      const chance = encounterChance(terrain, night, s.settings);
      if (!chance) continue;
      const watch = WATCHES[w.index].label;
      const prompt = { mapId, partyId: p.id, kind: 'encounter', terrain, watch, chance, at: w.at, text: `Random encounter check: ${p.name}, ${watch.toLowerCase()} in ${TERRAINS[terrain].label.toLowerCase()} (${chance}%)` };
      made.push(prompt);
    }
    return made;
  }

  async function rollEncounter(room, s, prompt) {
    const roll = crypto.randomInt(1, 101);
    const p = s.scenes[prompt.mapId]?.parties.find((x) => x.id === prompt.partyId);
    if (roll > prompt.chance) {
      p && addEvent(p, `${prompt.watch}: no encounter (d100 ${roll} vs ${prompt.chance}%)`, { pub: false, kind: 'encounter' });
      return { hit: false, roll };
    }
    let groups = null;
    let error = null;
    const gm = anyGM(room);
    if (gm && rooms.hasHandler('encounter:random')) {
      try {
        const env = TERRAINS[prompt.terrain]?.env;
        const res = await rooms.invoke('encounter:random', room, gm, { difficulty: s.settings.difficulty, environment: env });
        groups = (res.groups ?? []).map((g) => ({ ...g, name: services.compendium?.get?.(room.code, g.monsterId)?.name ?? g.monsterId }));
      } catch (err) {
        error = err.message;
      }
    }
    const what = groups?.length ? groups.map((g) => `${g.count} × ${g.name}`).join(', ') : error ? `(generator: ${error})` : 'the GM decides';
    p && addEvent(p, `${prompt.watch}: random encounter in ${TERRAINS[prompt.terrain]?.label ?? 'the wild'} — ${what} (d100 ${roll})`, { pub: false, kind: 'encounter' });
    rooms.emitToGM(room.code, 'travel:notice', { text: `Random encounter (${prompt.watch.toLowerCase()}): ${what}` });
    return { hit: true, roll, groups, error };
  }

  /** CON saves for the party's sheets; failures gain exhaustion (`levels`). */
  function partySaves(code, s, p, dc, reason, { levels = 1 } = {}) {
    const sheets = partySheets(code, p);
    if (!sheets.length) {
      say(code, `${reason}: each character in ${p.name} makes a DC ${dc} Constitution saving throw.`);
      addEvent(p, `${reason}: DC ${dc} CON saves called for`, { kind: 'save' });
      return { rolled: [] };
    }
    const rolled = [];
    for (const sh of sheets) {
      const mod = derived(sh)?.saves?.con ?? 0;
      const total = d20(mod);
      const okSave = total >= dc;
      let exhaustion = null;
      if (!okSave && s.settings.autoExhaustion) exhaustion = gainExhaustion(code, sh, levels);
      rolled.push({ name: nameOf(sh), total, success: okSave, exhaustion });
    }
    const line = rolled.map((r) => `${r.name} ${r.total} ${r.success ? '✓' : `✗${r.exhaustion !== null ? ` (exhaustion ${r.exhaustion})` : ''}`}`).join(', ');
    say(code, `${reason} — DC ${dc} Constitution saves: ${line}`);
    addEvent(p, `${reason}: DC ${dc} CON — ${line}`, { kind: 'save' });
    return { rolled };
  }
  function gainExhaustion(code, sh, levels) {
    const cur = Number(sh.data?.exhaustion) || 0;
    const next = Math.min(6, cur + levels);
    try {
      services.sheets.update(code, sh.id, [{ op: 'set', path: ['exhaustion'], value: next }], { client: 'travel' });
      return next;
    } catch (err) {
      log?.warn?.('[travel] exhaustion failed', err?.message);
      return null;
    }
  }

  // ------------------------------------------------------------ handlers: scene & painting
  rooms.on('travel:get', { rate: 6, spectator: true }, ({ room, player }) => ({ travel: viewFor(room.code, load(room.code), player) }));

  rooms.on('travel:scene', { gm: true, rate: 4 }, async ({ room, player, data }) => {
    const mapId = sceneId(room.code, data, player);
    const s = load(room.code);
    const sc = sceneOf(s, mapId, { create: true });
    if (data.enabled !== undefined) {
      const on = validate.bool(data.enabled);
      if (on && !hasCells(gridOf(room.code, mapId))) throw new UserError('Travel needs a hex or square grid on this scene (Map → Grid)');
      sc.enabled = on;
    }
    if (data.milesPerHex !== undefined) sc.milesPerHex = validate.clampNumber(data.milesPerHex, 0.5, LIMITS.milesPerHex, { field: 'miles per cell' });
    let resync = false;
    if (data.fogSync !== undefined) {
      const on = validate.bool(data.fogSync);
      resync = on && !sc.fogSync;
      sc.fogSync = on;
    }
    if (sc.enabled && sc.parties.length === 0) {
      sc.parties.push(newParty({ name: 'The party' }));
    }
    save(room.code, s);
    if (sc.enabled && (resync || (data.enabled !== undefined && sc.fogSync))) await fogReset(room, mapId, sc);
    broadcast(room.code, s);
    return { travel: gmView(room.code, s, mapId) };
  });

  function newParty(src = {}) {
    return {
      id: newId('tv_'),
      name: 'The party',
      color: '#f3d77a',
      members: null,
      at: null,
      pace: 'normal',
      explored: [],
      visited: [],
      trail: [],
      votes: {},
      lost: false,
      navigatorId: null,
      foragerId: null,
      headcount: null,
      supplies: { food: 0, water: 0 },
      foodless: 0,
      day: null,
      log: [],
      ...src,
    };
  }

  rooms.on('travel:paint', { gm: true, rate: 20 }, ({ room, player, data }) => {
    const mapId = sceneId(room.code, data, player);
    const s = load(room.code);
    const sc = requireScene(s, mapId);
    const keys = cleanKeys(data.cells);
    const t = data.terrain === null || data.terrain === '' ? null : Object.hasOwn(TERRAINS, data.terrain) ? data.terrain : fail('Unknown terrain');
    const diff = {};
    for (const k of keys) {
      const c = sc.cells[k];
      if (t) {
        if (!c && Object.keys(sc.cells).length >= LIMITS.cells) throw new UserError(`At most ${LIMITS.cells} painted cells per scene`);
        sc.cells[k] = { ...(c ?? {}), t };
      } else if (c) {
        delete c.t;
        if (!c.notes && !c.features?.length && !c.pois?.length) delete sc.cells[k];
      }
      diff[k] = sc.cells[k] ?? null;
    }
    save(room.code, s);
    gmCells(room.code, mapId, diff);
    broadcast(room.code, s); // players only get a new view when an explored cell changed
    return { count: keys.length };
  });

  rooms.on('travel:explore', { gm: true, rate: 10 }, async ({ room, player, data }) => {
    const mapId = sceneId(room.code, data, player);
    const s = load(room.code);
    const sc = requireScene(s, mapId);
    const p = requireParty(sc, data.partyId);
    const keys = cleanKeys(data.cells);
    const before = unionExplored(sc);
    if (data.state === 'unexplored') {
      const drop = new Set(keys);
      p.explored = p.explored.filter((k) => !drop.has(k));
      p.visited = p.visited.filter((k) => !drop.has(k));
    } else if (data.state === 'explored' || data.state === 'visited') {
      explore(p, keys, { visited: data.state === 'visited' });
    } else throw new UserError('Unknown exploration state');
    save(room.code, s);
    await fogSync(room, mapId, sc, before, unionExplored(sc));
    broadcast(room.code, s);
    return { explored: p.explored.length };
  });

  function cellFor(sc, key) {
    const c = sc.cells[key];
    if (c) return c;
    if (Object.keys(sc.cells).length >= LIMITS.cells) throw new UserError(`At most ${LIMITS.cells} cells with data per scene`);
    return (sc.cells[key] = {});
  }
  function tidy(sc, key) {
    const c = sc.cells[key];
    if (c && !c.t && !c.notes && !c.features?.length && !c.pois?.length) delete sc.cells[key];
  }

  rooms.on('travel:cell', { gm: true, rate: 8 }, ({ room, player, data }) => {
    const mapId = sceneId(room.code, data, player);
    const s = load(room.code);
    const sc = requireScene(s, mapId);
    const key = keyArg(data.key);
    const c = cellFor(sc, key);
    c.notes = validate.cleanString(data.notes ?? '', { max: LIMITS.notes, allowEmpty: true, field: 'notes' });
    if (!c.notes) delete c.notes;
    tidy(sc, key);
    save(room.code, s);
    gmCells(room.code, mapId, { [key]: sc.cells[key] ?? null });
    return { cell: sc.cells[key] ?? null };
  });

  rooms.on('travel:feature:save', { gm: true, rate: 8 }, ({ room, player, data }) => {
    const mapId = sceneId(room.code, data, player);
    const s = load(room.code);
    const sc = requireScene(s, mapId);
    const key = keyArg(data.key);
    const c = cellFor(sc, key);
    c.features ??= [];
    const text = validate.cleanString(data.text, { max: LIMITS.featureText, field: 'feature' });
    let f;
    if (data.id) {
      const id = validate.cleanId(data.id, 'feature');
      f = c.features.find((x) => x.id === id) ?? fail('Feature not found');
      Object.assign(f, cleanFeature({ text, hidden: data.hidden }, { id }));
    } else {
      if (c.features.length >= LIMITS.features) throw new UserError(`At most ${LIMITS.features} features per cell`);
      f = cleanFeature({ text, hidden: data.hidden }, { id: newId('tf_') });
      c.features.push(f);
    }
    save(room.code, s);
    gmCells(room.code, mapId, { [key]: c });
    broadcast(room.code, s);
    return { feature: f };
  });

  rooms.on('travel:feature:remove', { gm: true, rate: 8 }, ({ room, player, data }) => {
    const mapId = sceneId(room.code, data, player);
    const s = load(room.code);
    const sc = requireScene(s, mapId);
    const key = keyArg(data.key);
    const c = sc.cells[key];
    const id = validate.cleanId(data.id, 'feature');
    if (!c?.features?.some((f) => f.id === id)) throw new UserError('Feature not found', 404);
    c.features = c.features.filter((f) => f.id !== id);
    if (!c.features.length) delete c.features;
    tidy(sc, key);
    save(room.code, s);
    gmCells(room.code, mapId, { [key]: sc.cells[key] ?? null });
    broadcast(room.code, s);
    return {};
  });

  function cleanEntry(code, v) {
    if (v === null || v === undefined || v === '') return null;
    const id = validate.cleanId(v, 'journal entry');
    if (!services.journal?.get?.(code, id)) throw new UserError('That journal entry no longer exists', 404);
    return id;
  }

  rooms.on('travel:poi:save', { gm: true, rate: 8 }, ({ room, player, data }) => {
    const mapId = sceneId(room.code, data, player);
    const s = load(room.code);
    const sc = requireScene(s, mapId);
    const key = keyArg(data.key);
    const entryId = cleanEntry(room.code, data.entryId);
    if (data.icon !== undefined && !POI_ICONS.includes(data.icon)) throw new UserError('Unknown icon');
    const c = cellFor(sc, key);
    c.pois ??= [];
    let poi;
    if (data.id) {
      const id = validate.cleanId(data.id, 'point of interest');
      const i = c.pois.findIndex((x) => x.id === id);
      if (i < 0) throw new UserError('Point of interest not found', 404);
      poi = c.pois[i] = cleanPoi({ ...c.pois[i], ...data }, { id, entryId: data.entryId === undefined ? c.pois[i].entryId : entryId });
    } else {
      if (c.pois.length >= LIMITS.pois) throw new UserError(`At most ${LIMITS.pois} points of interest per cell`);
      poi = cleanPoi(data, { id: newId('ti_'), entryId });
      c.pois.push(poi);
    }
    save(room.code, s);
    gmCells(room.code, mapId, { [key]: c });
    broadcast(room.code, s);
    return { poi };
  });

  rooms.on('travel:poi:remove', { gm: true, rate: 8 }, ({ room, player, data }) => {
    const mapId = sceneId(room.code, data, player);
    const s = load(room.code);
    const sc = requireScene(s, mapId);
    const key = keyArg(data.key);
    const id = validate.cleanId(data.id, 'point of interest');
    const c = sc.cells[key];
    if (!c?.pois?.some((x) => x.id === id)) throw new UserError('Point of interest not found', 404);
    c.pois = c.pois.filter((x) => x.id !== id);
    if (!c.pois.length) delete c.pois;
    tidy(sc, key);
    save(room.code, s);
    gmCells(room.code, mapId, { [key]: sc.cells[key] ?? null });
    broadcast(room.code, s);
    return {};
  });

  // ------------------------------------------------------------ handlers: parties
  function cleanMembers(room, v) {
    if (v === null) return null;
    if (!Array.isArray(v) || v.length > LIMITS.members) throw new UserError('Pick up to 24 members');
    const out = [];
    for (const id of v) {
      const pid = validate.cleanId(id, 'player');
      const pl = room.players.get(pid);
      if (!pl || rooms.isSpectator?.(pl)) throw new UserError('Unknown player');
      if (!out.includes(pid)) out.push(pid);
    }
    return out;
  }

  rooms.on('travel:party:save', { gm: true, rate: 8 }, async ({ room, player, data }) => {
    const mapId = sceneId(room.code, data, player);
    const s = load(room.code);
    const sc = requireScene(s, mapId);
    let p;
    if (data.id) p = requireParty(sc, data.id);
    else {
      if (sc.parties.length >= LIMITS.parties) throw new UserError(`At most ${LIMITS.parties} parties per scene`);
      p = newParty();
      sc.parties.push(p);
    }
    const before = unionExplored(sc);
    if (data.name !== undefined) p.name = validate.cleanString(data.name, { max: 60, field: 'party name' });
    if (data.color !== undefined) {
      if (typeof data.color !== 'string' || !COLORS.test(data.color)) throw new UserError('Invalid colour');
      p.color = data.color.toLowerCase();
    }
    if (data.members !== undefined) p.members = cleanMembers(room, data.members);
    if (data.pace !== undefined) p.pace = PACE_IDS.includes(data.pace) ? data.pace : fail('Unknown pace');
    if (data.lost !== undefined) p.lost = validate.bool(data.lost);
    for (const k of ['navigatorId', 'foragerId']) {
      if (data[k] === undefined) continue;
      if (data[k] === null || data[k] === '') p[k] = null;
      else {
        const id = validate.cleanId(data[k], 'sheet');
        if (!partySheets(room.code, p).some((sh) => sh.id === id)) throw new UserError('That character does not travel with this party');
        p[k] = id;
      }
    }
    if (data.headcount !== undefined) p.headcount = data.headcount === null || data.headcount === '' ? null : validate.clampInt(data.headcount, 1, 99, { field: 'headcount' });
    if (data.supplies !== undefined) {
      const o = validate.asObject(data.supplies);
      if (o.food !== undefined) p.supplies.food = validate.clampNumber(o.food, 0, LIMITS.supplies, { field: 'food' });
      if (o.water !== undefined) p.supplies.water = validate.clampNumber(o.water, 0, LIMITS.supplies, { field: 'water' });
    }
    if (data.at !== undefined) {
      // Placing the marker (no travel time): explores around it.
      p.at = data.at === null ? null : keyArg(data.at);
      if (p.at) {
        const grid = gridOf(room.code, mapId);
        explore(p, surroundings(grid, p.at, s.settings.revealRadius));
        explore(p, [p.at], { visited: true });
        if (p.trail.at(-1) !== p.at) p.trail.push(p.at);
        p.trail = p.trail.slice(-TRAIL_MAX);
      }
    }
    save(room.code, s);
    await fogSync(room, mapId, sc, before, unionExplored(sc));
    broadcast(room.code, s);
    return { party: structuredClone(p) };
  });

  rooms.on('travel:party:remove', { gm: true, rate: 4 }, async ({ room, player, data }) => {
    const mapId = sceneId(room.code, data, player);
    const s = load(room.code);
    const sc = requireScene(s, mapId);
    const p = requireParty(sc, data.id);
    const before = unionExplored(sc);
    sc.parties = sc.parties.filter((x) => x !== p);
    s.prompts = s.prompts.filter((x) => x.partyId !== p.id);
    save(room.code, s);
    await fogSync(room, mapId, sc, before, unionExplored(sc));
    broadcast(room.code, s);
    return {};
  });

  rooms.on('travel:vote', { rate: 4 }, ({ room, player, data }) => {
    const mapId = data.mapId === undefined ? services.maps?.viewOf?.(room.code, player) : validate.cleanId(data.mapId, 'scene');
    const s = load(room.code);
    const sc = mapId ? sceneOf(s, mapId) : null;
    if (!sc?.enabled) throw new UserError('No journey on this scene');
    const p = sc.parties.find((x) => x.id === data.partyId);
    if (!p || !partiesOf(sc, player).includes(p)) throw new UserError('You do not travel with that party', 403);
    if (data.pace === null) delete p.votes[player.id];
    else if (PACE_IDS.includes(data.pace)) p.votes[player.id] = data.pace;
    else throw new UserError('Unknown pace');
    save(room.code, s);
    broadcast(room.code, s);
    return { votes: tally(p.votes) };
  });

  // ------------------------------------------------------------ handlers: travel
  rooms.on('travel:day:start', { gm: true, rate: 4 }, async ({ room, player, data }) => {
    const mapId = sceneId(room.code, data, player);
    const s = load(room.code);
    const sc = requireScene(s, mapId);
    const p = requireParty(sc, data.partyId);
    if (!p.at) throw new UserError('Place the party on the map first');
    if (p.day) throw new UserError('The day has already begun; make camp to end it');
    await startDay(room, s, mapId, sc, p);
    save(room.code, s);
    broadcast(room.code, s);
    return { day: p.day };
  });

  rooms.on('travel:move', { gm: true, rate: 6 }, async ({ room, player, data }) => {
    const code = room.code;
    const mapId = sceneId(code, data, player);
    let s = load(code);
    let sc = requireScene(s, mapId);
    const p = requireParty(sc, data.partyId);
    if (!p.at) throw new UserError('Place the party on the map first');
    const grid = gridOf(code, mapId);
    if (!hasCells(grid)) throw new UserError('This scene has no grid');
    // The path: explicit list of adjacent cells, or a straight line to `to`.
    let path;
    if (data.path !== undefined) path = cleanKeys(data.path, LIMITS.path);
    else {
      const to = parseKey(keyArg(data.to));
      path = cellLine(grid, parseKey(p.at), to).map((c) => `${c.q},${c.r}`);
      if (path.length > LIMITS.path) throw new UserError(`At most ${LIMITS.path} steps at once`);
    }
    if (!path.length) throw new UserError('Pick a cell to travel to');
    let prev = parseKey(p.at);
    for (const k of path) {
      const c = parseKey(k);
      if (!c || !adjacent(grid, prev, c)) throw new UserError('Each step must go to a neighbouring cell');
      const t = terrainAt(sc, k);
      if (t && terrainRules(t, s.settings)?.impassable) throw new UserError(`${TERRAINS[t].label} cannot be crossed on foot`);
      prev = c;
    }
    if (!p.day) await startDay(room, s, mapId, sc, p);

    // Walk the steps: time per step from the terrain being entered.
    const steps = [];
    let minutes = 0;
    let miles = 0;
    for (const k of path) {
      const t = terrainAt(sc, k);
      const rules = t ? terrainRules(t, s.settings) : null;
      const m = stepMinutes(sc.milesPerHex, p.pace, !!rules?.difficult);
      steps.push({ k, t, from: minutes, to: minutes + m });
      minutes += m;
      miles += sc.milesPerHex;
    }
    const dayBefore = p.day.minutes;
    const before = unionExplored(sc);

    const label = `${p.name} travels ${Math.round(miles * 10) / 10} mi (${PACES[p.pace].label.toLowerCase()} pace)`;
    const { t0, t1, dayLen, cal } = await passTime(room, s, minutes, label);
    // The calendar's advance may have awaited other modules: reload, then re-find the party.
    if (clock(code, s).on) {
      s = load(code);
      sc = requireScene(s, mapId);
    }
    const party = sc.parties.find((x) => x.id === p.id);
    if (!party) throw new UserError('Party not found', 404);
    if (!party.day) await startDay(room, s, mapId, sc, party);

    for (const st of steps) {
      explore(party, surroundings(grid, st.k, s.settings.revealRadius));
      explore(party, [st.k], { visited: true });
      party.trail.push(st.k);
      party.day.route.push({ k: st.k, t: st.t ?? null });
      if (party.day.route.length > 200) party.day.route.splice(0, party.day.route.length - 200);
    }
    party.trail = party.trail.slice(-TRAIL_MAX);
    party.at = path.at(-1);
    party.day.minutes += minutes;
    party.day.miles = Math.round((party.day.miles + miles) * 10) / 10;
    addEvent(party, `${steps.map((st) => (st.t ? TERRAINS[st.t].label : 'unknown terrain')).join(' → ')}: ${Math.round(miles * 10) / 10} mi in ${Math.round(minutes / 6) / 10} h (${PACES[party.pace].label.toLowerCase()})`, { kind: 'move', at: t1 });
    // Points of interest reached become known (not revealed: the GM decides).
    for (const st of steps) {
      for (const poi of sc.cells[st.k]?.pois ?? []) {
        if (poi.hidden) rooms.emitToGM(code, 'travel:notice', { text: `${party.name} reached ${poi.name} (hidden point of interest)` });
      }
    }

    const made = [];
    // Forced march: a CON save at the end of each hour past 8.
    const h0 = dayBefore / 60;
    const h1 = party.day.minutes / 60;
    for (let h = Math.max(TRAVEL_HOURS, Math.floor(h0)) + 1; h <= Math.floor(h1); h++) {
      made.push({ mapId, partyId: party.id, kind: 'forced', dc: forcedMarchDC(h), text: `Forced march: ${party.name}, hour ${h} — Constitution save DC ${forcedMarchDC(h)} for each character` });
    }
    // Random encounters per watch crossed, in the terrain the party was in.
    const crossed = watchesCrossed(t0, t1, dayLen);
    const terrainAtTime = (at) => {
      const off = at - t0;
      const st = steps.find((x) => off > x.from && off <= x.to) ?? steps.at(-1);
      return st?.t ?? null;
    };
    made.push(...encounterChecks(s, mapId, party, crossed, terrainAtTime, cal));
    for (const pr of made) addPrompt(s, pr);
    save(code, s);
    // Auto mode rolls encounter checks immediately.
    const results = [];
    if (s.settings.encounters === 'auto') {
      for (const pr of s.prompts.filter((x) => x.kind === 'encounter' && x.partyId === party.id)) {
        results.push(await rollEncounter(room, s, pr));
        s.prompts = s.prompts.filter((x) => x.id !== pr.id);
      }
      save(code, s);
    }
    await fogSync(room, mapId, sc, before, unionExplored(sc));
    broadcast(code, s);
    return { steps: steps.length, minutes, miles, prompts: made.length, encounters: results };
  });

  rooms.on('travel:prompt', { gm: true, rate: 8 }, async ({ room, data }) => {
    const code = room.code;
    const s = load(code);
    const id = validate.cleanId(data.id, 'prompt');
    const pr = s.prompts.find((x) => x.id === id);
    if (!pr) throw new UserError('That prompt was already handled', 404);
    const sc = s.scenes[pr.mapId];
    const p = sc?.parties.find((x) => x.id === pr.partyId) ?? null;
    s.prompts = s.prompts.filter((x) => x.id !== id);
    let result = {};
    if (data.action === 'skip') {
      p && addEvent(p, `Skipped: ${pr.text}`, { pub: false, kind: pr.kind });
    } else if (data.action === 'roll' || data.action === 'result') {
      if (pr.kind === 'encounter') result = await rollEncounter(room, s, pr);
      else if (pr.kind === 'forced' || pr.kind === 'water') {
        if (p) result = partySaves(code, s, p, pr.dc, pr.kind === 'forced' ? 'Forced march' : 'Short on water', { levels: pr.levels ?? 1 });
      } else if (pr.kind === 'nav' && p) {
        let total;
        let who = 'The navigator';
        if (data.action === 'result') total = validate.clampInt(data.total, -10, 60, { field: 'result' });
        else {
          const sh = survivalSheet(code, p, p.navigatorId);
          const mod = sh ? derived(sh)?.skills?.survival ?? 0 : 0;
          who = sh ? nameOf(sh) : who;
          total = d20(mod);
        }
        const okNav = total >= pr.dc;
        p.lost = !okNav;
        addEvent(p, `Navigation (${who}): ${total} vs DC ${pr.dc} — ${okNav ? 'on course' : 'the party is lost'}`, { pub: false, kind: 'nav' });
        result = { total, success: okNav };
      }
    } else throw new UserError('Unknown action');
    save(code, s);
    broadcast(code, s);
    return result;
  });

  rooms.on('travel:forage', { gm: true, rate: 4 }, ({ room, player, data }) => {
    const code = room.code;
    const mapId = sceneId(code, data, player);
    const s = load(code);
    const sc = requireScene(s, mapId);
    const p = requireParty(sc, data.partyId);
    const t = terrainAt(sc, p.at);
    const rules = t ? terrainRules(t, s.settings) : null;
    if (!rules || !rules.forageDC) throw new UserError('Nothing to forage here');
    const sh = survivalSheet(code, p, p.foragerId);
    const wis = sh ? derived(sh)?.mods?.wis ?? 0 : 0;
    let total;
    if (data.total !== undefined) total = validate.clampInt(data.total, -10, 60, { field: 'result' });
    else total = d20(sh ? derived(sh)?.skills?.survival ?? 0 : 0);
    const okF = total >= rules.forageDC;
    let found = 0;
    if (okF) found = Math.max(1, (services.dice?.roll?.(s.settings.forageYield)?.total ?? 3) + wis);
    if (okF && s.settings.supplies !== 'off') {
      p.supplies.food = Math.min(LIMITS.supplies, p.supplies.food + found);
      p.supplies.water = Math.min(LIMITS.supplies, p.supplies.water + found);
    }
    const who = sh ? nameOf(sh) : 'The forager';
    const text = `Foraging (${who}): ${total} vs DC ${rules.forageDC} — ${okF ? `found ${found} lb of food and ${found} gal of water` : 'nothing found'}`;
    if (p.day) addEvent(p, text, { kind: 'forage' });
    say(code, `${p.name}: ${text}`);
    save(code, s);
    broadcast(code, s);
    return { total, success: okF, found };
  });

  /** Rations in the party stash (F-049): non-hidden items with the SRD key or "ration" in the name. */
  function stashRations(code) {
    const st = services.partyinv?.state?.(code);
    return (st?.items ?? []).filter((i) => !i.hidden && (i.srd === 'rations-1-day' || /ration/i.test(i.name)));
  }

  rooms.on('travel:camp', { gm: true, rate: 3 }, async ({ room, player, data }) => {
    const code = room.code;
    const mapId = sceneId(code, data, player);
    let s = load(code);
    let sc = requireScene(s, mapId);
    let p = requireParty(sc, data.partyId);
    if (!p.day) throw new UserError('No day of travel to end');
    const n = headcount(code, p);
    const hot = data.hot === undefined ? p.day.hot : validate.bool(data.hot);
    const needs = dailyNeeds(n, hot);
    const notes = [];
    // Supplies.
    if (s.settings.supplies !== 'off') {
      let food = 0;
      if (s.settings.supplies === 'partyinv' && services.partyinv?.execute) {
        let left = needs.food;
        const effects = [];
        for (const it of stashRations(code)) {
          if (!left) break;
          const take = Math.min(left, it.qty);
          effects.push({ t: 'item', pile: 'stash', item: structuredClone(it), dq: -take });
          left -= take;
        }
        if (effects.length) {
          try {
            services.partyinv.execute(code, player, effects, { gm: `${p.name} ate ${needs.food - left} day(s) of rations on the road`, pub: `${p.name} ate ${needs.food - left} day(s) of rations on the road` });
            food = needs.food - left;
          } catch (err) {
            notes.push(`Rations: ${err.message}`);
          }
        }
      } else {
        food = Math.min(p.supplies.food, needs.food);
        p.supplies.food = Math.round((p.supplies.food - food) * 100) / 100;
      }
      const water = Math.min(p.supplies.water, needs.water);
      p.supplies.water = Math.round((p.supplies.water - water) * 100) / 100;
      notes.push(`Ate ${food} of ${needs.food} lb of food, drank ${water} of ${needs.water} gal of water${hot ? ' (hot weather)' : ''}`);
      // Food (SRD): days without food beyond 3 + CON mod cost a level of exhaustion each.
      if (food < needs.food) {
        p.foodless += food * 2 >= needs.food ? 0.5 : 1;
        notes.push(`Short on food: ${p.foodless} day(s) without food`);
        if (s.settings.autoExhaustion) {
          for (const sh of partySheets(code, p)) {
            const limit = foodlessLimit(derived(sh)?.mods?.con ?? 0);
            if (p.foodless > limit) {
              const lv = gainExhaustion(code, sh, 1);
              if (lv !== null) notes.push(`${nameOf(sh)}: exhaustion ${lv} (hunger)`);
            }
          }
        }
      } else p.foodless = 0;
      // Water (SRD): half = DC 15 CON save; less = automatic exhaustion (two levels if already exhausted).
      const outcome = waterOutcome(water, needs.water);
      if (outcome === 'save') addPrompt(s, { mapId, partyId: p.id, kind: 'water', dc: 15, text: `Short on water: ${p.name} — DC 15 Constitution save for each character` });
      if (outcome === 'fail') {
        notes.push('Not enough water: each character suffers exhaustion');
        if (s.settings.autoExhaustion) {
          for (const sh of partySheets(code, p)) {
            const lv = gainExhaustion(code, sh, (Number(sh.data?.exhaustion) || 0) > 0 ? 2 : 1);
            if (lv !== null) notes.push(`${nameOf(sh)}: exhaustion ${lv} (thirst)`);
          }
        }
      }
    }
    for (const t of notes) addEvent(p, t, { kind: 'supplies' });
    addEvent(p, `Camp after ${Math.round(p.day.minutes / 6) / 10} h and ${p.day.miles} mi`, { kind: 'camp' });
    const day = p.day;
    p.log.push(day);
    if (p.log.length > LIMITS.days) p.log.splice(0, p.log.length - LIMITS.days);
    p.day = null;
    p.votes = {};
    s.prompts = s.prompts.filter((x) => !(x.partyId === p.id && x.kind === 'nav'));
    save(code, s);

    // Journal entry for the day (public events only).
    if (s.settings.logToJournal && rooms.hasHandler('journal:create')) {
      try {
        const body = journalBody(sc, p, day);
        const res = await rooms.invoke('journal:create', room, player, { title: `${p.name}, day ${day.n}: ${day.date}`.slice(0, 120), body, folder: 'Travel', tags: ['travel'], vis: s.settings.logVis === 'private' ? 'private' : 'all' });
        day.entryId = res?.entry?.id ?? null;
      } catch (err) {
        log?.warn?.('[travel] journal entry failed', err?.message);
      }
    }
    // Long rest through the calendar (or the internal clock).
    const rest = data.rest !== false;
    if (rest) {
      if (clock(code, s).on && rooms.hasHandler('calendar:advance')) {
        save(code, s);
        try {
          await rooms.invoke('calendar:advance', room, player, { by: 'long', applyRest: true });
        } catch (err) {
          log?.warn?.('[travel] rest failed', err?.message);
        }
        const fresh = load(code); // the calendar awaited other modules
        const fp = fresh.scenes[mapId]?.parties.find((x) => x.id === p.id);
        if (fp) {
          const fd = fp.log.find((d) => d.n === day.n);
          if (fd) fd.entryId = day.entryId;
        }
        s = fresh;
        sc = s.scenes[mapId];
        p = fp ?? p;
      } else {
        s.clock += 8 * 60;
        say(code, `${p.name} makes camp and takes a long rest (8 hours).`);
      }
    }
    save(code, s);
    broadcast(code, s);
    return { day: structuredClone(day) };
  });

  function journalBody(sc, p, day) {
    const route = day.route.map((r) => (r.t ? TERRAINS[r.t].label : '?'));
    const lines = [
      `# ${p.name} — day ${day.n}`,
      `*${day.date}*`,
      '',
      `**Distance:** ${day.miles} mi in ${Math.round(day.minutes / 6) / 10} h`,
      route.length ? `**Route:** ${route.join(' → ')}` : '',
      day.weather ? `**Weather:** ${day.weather}` : '',
      '',
      '## Events',
      ...day.events.filter((e) => e.pub).map((e) => `- ${e.text}`),
    ];
    return lines.filter((l, i) => l !== '' || lines[i - 1] !== '').join('\n').slice(0, 20000);
  }

  rooms.on('travel:note', { gm: true, rate: 6 }, ({ room, player, data }) => {
    const mapId = sceneId(room.code, data, player);
    const s = load(room.code);
    const sc = requireScene(s, mapId);
    const p = requireParty(sc, data.partyId);
    if (!p.day) throw new UserError('Start the day first');
    addEvent(p, validate.cleanString(data.text, { max: LIMITS.eventText, field: 'note' }), { pub: data.pub !== false, kind: 'note' });
    save(room.code, s);
    broadcast(room.code, s);
    return {};
  });

  rooms.on('travel:settings', { gm: true, rate: 6 }, ({ room, data }) => {
    const s = load(room.code);
    s.settings = cleanSettings(data, s.settings, { fail });
    save(room.code, s);
    broadcast(room.code, s);
    return { settings: s.settings };
  });

  rooms.onSync(({ socket, room, player }) => {
    sent.get(room.code)?.delete(player.id);
    socket.emit('travel:state', { travel: viewFor(room.code, load(room.code), player) });
  });

  // ------------------------------------------------------------ scenes
  events.on('map:removed', ({ roomCode, mapId }) => {
    const s = rooms.getState(roomCode, NS, null);
    if (!s?.scenes?.[mapId]) return;
    delete s.scenes[mapId];
    s.prompts = (s.prompts ?? []).filter((p) => p.mapId !== mapId);
    save(roomCode, s);
  });
  events.on('map:duplicated', ({ roomCode, fromId, toId }) => {
    const s = rooms.getState(roomCode, NS, null);
    const src = s?.scenes?.[fromId];
    if (!src || s.scenes[toId] || Object.keys(s.scenes).length >= LIMITS.scenes) return;
    // Terrain, notes, features and POIs are copied; parties stay on the original scene.
    s.scenes[toId] = { enabled: src.enabled, milesPerHex: src.milesPerHex, fogSync: src.fogSync, cells: structuredClone(src.cells), parties: [] };
    save(roomCode, s);
  });

  services.travel = {
    scene: (code, mapId) => structuredClone(load(code).scenes[mapId] ?? null),
    view: (code, player) => viewFor(code, load(code), player),
    partyAt: (code, mapId, partyId) => load(code).scenes[mapId]?.parties.find((p) => p.id === partyId)?.at ?? null,
  };

  // ------------------------------------------------------------ backup (F-036)
  services.backup?.register?.(NS, {
    version: 1,
    order: 84, // after maps (10), journal (80) and calendar (82)
    export({ code, rooms: r }) {
      const s = r.getState(code, NS, null);
      if (!s || !Object.keys(s.scenes ?? {}).length) return null;
      return { settings: s.settings, clock: s.clock ?? 0, scenes: Object.entries(s.scenes).map(([mapId, sc]) => ({ mapId, ...sc })) };
    },
    import({ code, rooms: r, warn }, data, ids) {
      const out = { settings: structuredClone(DEFAULT_SETTINGS), clock: 8 * 60, scenes: {}, prompts: [] };
      try {
        out.settings = cleanSettings(data?.settings ?? {}, DEFAULT_SETTINGS, { fail });
      } catch (err) {
        warn(`travel settings reset (${err.message})`);
      }
      out.clock = Number.isSafeInteger(data?.clock) ? Math.max(0, Math.min(1e9, data.clock)) : 8 * 60;
      const keyList = (v, max) => (Array.isArray(v) ? v.slice(0, max).map(cleanKey).filter(Boolean) : []);
      for (const sc of Array.isArray(data?.scenes) ? data.scenes.slice(0, LIMITS.scenes) : []) {
        const mapId = ids.get('map', sc?.mapId);
        if (!mapId) continue;
        const cells = {};
        let n = 0;
        for (const [k, c] of Object.entries(sc.cells && typeof sc.cells === 'object' ? sc.cells : {})) {
          const key = cleanKey(k);
          if (!key || !c || typeof c !== 'object' || n >= LIMITS.cells) continue;
          const cell = {};
          if (Object.hasOwn(TERRAINS, c.t)) cell.t = c.t;
          if (typeof c.notes === 'string' && c.notes.trim()) cell.notes = c.notes.slice(0, LIMITS.notes);
          const feats = (Array.isArray(c.features) ? c.features.slice(0, LIMITS.features) : []).map((f) => cleanFeature(f, { id: newId('tf_') })).filter((f) => f.text);
          if (feats.length) cell.features = feats;
          const pois = (Array.isArray(c.pois) ? c.pois.slice(0, LIMITS.pois) : []).map((x) => cleanPoi(x, { id: newId('ti_'), entryId: ids.get('entry', x?.entryId) ?? null }));
          if (pois.length) cell.pois = pois;
          if (Object.keys(cell).length) {
            cells[key] = cell;
            n++;
          }
        }
        const parties = [];
        for (const p of Array.isArray(sc.parties) ? sc.parties.slice(0, LIMITS.parties) : []) {
          if (!p || typeof p !== 'object') continue;
          const members = Array.isArray(p.members) ? p.members.slice(0, LIMITS.members).map((id) => ids.player(id)).filter(Boolean) : null;
          const supplies = p.supplies && typeof p.supplies === 'object' ? p.supplies : {};
          const num = (v, hi) => (Number.isFinite(v) ? Math.max(0, Math.min(hi, v)) : 0);
          parties.push(newParty({
            name: typeof p.name === 'string' && p.name.trim() ? p.name.trim().slice(0, 60) : 'The party',
            color: typeof p.color === 'string' && COLORS.test(p.color) ? p.color.toLowerCase() : '#f3d77a',
            members: members ? [...new Set(members)] : null,
            at: cleanKey(p.at),
            pace: PACE_IDS.includes(p.pace) ? p.pace : 'normal',
            explored: keyList(p.explored, LIMITS.explored),
            visited: keyList(p.visited, LIMITS.explored),
            trail: keyList(p.trail, TRAIL_MAX),
            lost: p.lost === true,
            headcount: Number.isInteger(p.headcount) && p.headcount > 0 && p.headcount < 100 ? p.headcount : null,
            supplies: { food: num(supplies.food, LIMITS.supplies), water: num(supplies.water, LIMITS.supplies) },
            foodless: num(p.foodless, 1000),
            log: (Array.isArray(p.log) ? p.log.slice(-LIMITS.days) : []).map((d) => ({
              n: Number.isInteger(d?.n) ? d.n : 0,
              start: Number.isSafeInteger(d?.start) ? d.start : 0,
              date: typeof d?.date === 'string' ? d.date.slice(0, 120) : '',
              minutes: num(d?.minutes, 1e6),
              miles: num(d?.miles, 1e6),
              route: (Array.isArray(d?.route) ? d.route.slice(0, 200) : []).map((x) => ({ k: cleanKey(x?.k), t: Object.hasOwn(TERRAINS, x?.t) ? x.t : null })).filter((x) => x.k),
              events: (Array.isArray(d?.events) ? d.events.slice(0, LIMITS.dayEvents) : []).filter((e) => typeof e?.text === 'string').map((e) => ({ text: e.text.slice(0, LIMITS.eventText), pub: e.pub === true, kind: typeof e.kind === 'string' ? e.kind.slice(0, 20) : 'note', at: Number.isSafeInteger(e.at) ? e.at : null })),
              weather: typeof d?.weather === 'string' ? d.weather.slice(0, 30) : null,
              hot: d?.hot === true,
              entryId: ids.get('entry', d?.entryId) ?? null,
            })),
          }));
        }
        const mph = Number(sc.milesPerHex);
        out.scenes[mapId] = { enabled: sc.enabled === true, milesPerHex: Number.isFinite(mph) ? Math.max(0.5, Math.min(LIMITS.milesPerHex, mph)) : 6, fogSync: sc.fogSync !== false, cells, parties };
      }
      r.setState(code, NS, out);
    },
  });
}
