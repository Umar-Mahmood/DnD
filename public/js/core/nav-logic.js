// Side-panel navigation model (pure, no DOM): sections ("groups") of tools,
// where each module's tab lives, merged tabs, moved sections, command search.
// Used by core/ui.js and by tests (test/nav-logic.test.js).
//
// Modules keep calling ui.tab(id, ...) / ui.section(tabId, ...) exactly as
// before; this table decides where the result shows up:
//   - TAB_HOME: group, curated order, label and search keywords per known tab
//     (a module may pass { group } itself for a tab that is not listed here).
//   - TAB_ALIASES: tabs merged into another tab (fog + vision -> "Fog & Vision"),
//     their sections offset so they stack after the host's own sections.
//   - SECTION_ROUTES: single sections moved to another tab (the Players tab's
//     access / backup / storage / pointer sections get their own tabs).

export const GROUPS = Object.freeze([
  { id: 'play', label: 'Play', icon: '⚔', hint: 'Chat, dice, combat, sheets, party' },
  { id: 'map', label: 'Map', icon: '⌖', hint: 'Scenes, tokens, fog & vision, drawing' },
  { id: 'world', label: 'World', icon: '❧', hint: 'Journal, handouts, bestiary, encounters, generators' },
  { id: 'table', label: 'Table', icon: '♜', hint: 'Players, access, backup, settings' },
]);
export const GROUP_IDS = GROUPS.map((g) => g.id);
export const DEFAULT_GROUP = 'world';

/**
 * Known tabs. `roles` limits a tab to some roles (the module may still create
 * it for everyone: e.g. lighting builds its Vision tab for players too).
 */
export const TAB_HOME = Object.freeze({
  chat: { group: 'play', order: 10, label: 'Chat', keywords: 'dice roll message whisper talk' },
  combat: { group: 'play', order: 20, label: 'Combat', keywords: 'initiative turn attack damage save target round log' },
  sheets: { group: 'play', order: 30, label: 'Sheets', keywords: 'character sheet stats skills spells npc' },
  party: { group: 'play', order: 40, label: 'Party', keywords: 'inventory loot gold coins purse stash items' },

  scenes: { group: 'map', order: 10, label: 'Scenes', keywords: 'map upload library starter dungeon prefab pack show players', roles: ['gm'] },
  map: { group: 'map', order: 15, label: 'Grid', keywords: 'grid size snap calibrate current scene', roles: ['gm'] },
  tokens: { group: 'map', order: 20, label: 'Tokens', keywords: 'token place character hp status condition owner assign' },
  layers: { group: 'map', order: 25, label: 'Layers', keywords: 'gm layer hidden tokens objects map layer', roles: ['gm'] },
  visibility: { group: 'map', order: 30, label: 'Fog & Vision', keywords: 'fog of war vision walls doors light darkness reveal hide explored line of sight visibility', roles: ['gm'] },
  measure: { group: 'map', order: 40, label: 'Measure', keywords: 'ruler distance template cone circle line aoe' },
  draw: { group: 'map', order: 45, label: 'Draw', keywords: 'draw pen shapes text notes freehand' },
  atmosphere: { group: 'map', order: 50, label: 'Atmosphere', keywords: 'weather rain snow fog cinematic intro', roles: ['gm'] },
  sound: { group: 'map', order: 55, label: 'Sound', keywords: 'music ambience soundboard volume audio playlist' },

  journal: { group: 'world', order: 10, label: 'Journal', keywords: 'notes wiki entries recap pins' },
  handouts: { group: 'world', order: 20, label: 'Handouts', keywords: 'letter image show players reveal' },
  bestiary: { group: 'world', order: 30, label: 'Bestiary', keywords: 'monsters compendium srd creature stat block homebrew', roles: ['gm'] },
  encounters: { group: 'world', order: 40, label: 'Encounters', keywords: 'encounter builder difficulty xp random deploy', roles: ['gm'] },
  generate: { group: 'world', order: 50, label: 'Generators', keywords: 'random npc name tavern loot treasure generator tables', roles: ['gm'] },

  players: { group: 'table', order: 10, label: 'Players', keywords: 'players online spectators who' },
  access: { group: 'table', order: 20, label: 'Access', keywords: 'join policy approval lock invite kick ban co-gm seats', roles: ['gm'] },
  backup: { group: 'table', order: 30, label: 'Backup', keywords: 'export import restore archive snapshot storage seats', roles: ['gm'] },
  settings: { group: 'table', order: 40, label: 'Settings', keywords: 'pointer colour color weather effects preferences discord webhook integrations' },
});

/** Tabs folded into another tab. Their sections keep their ids; `offset` is added to their order. */
export const TAB_ALIASES = Object.freeze({
  fog: { tab: 'visibility', offset: 100 },
  vision: { tab: 'visibility', offset: 200 },
});

/** Sections moved out of the tab their module puts them in: `${tabId}/${sectionId}` -> tab id. */
export const SECTION_ROUTES = Object.freeze({
  'players/access': 'access',
  'players/backup': 'backup',
  'players/storage': 'backup',
  'players/pointer': 'settings',
  'players/weather-prefs': 'settings',
  'players/webhooks': 'settings',
});

/** The tab id a module's tab id really opens (aliases resolved). */
export function resolveTab(id) {
  return TAB_ALIASES[id]?.tab ?? id;
}

/** Where a section goes: { tab, order } (order offset for merged tabs). */
export function resolveSection(tabId, sectionId, order = 100) {
  const routed = SECTION_ROUTES[`${tabId}/${sectionId}`];
  if (routed) return { tab: routed, order };
  const alias = TAB_ALIASES[tabId];
  if (alias) return { tab: alias.tab, order: order + alias.offset };
  return { tab: tabId, order };
}

/** Group, order and label of a tab: the curated table wins, then the module's options. */
export function homeOf(id, opts = {}) {
  const home = TAB_HOME[id];
  const group = home?.group ?? (GROUP_IDS.includes(opts.group) ? opts.group : DEFAULT_GROUP);
  return {
    group,
    order: home?.order ?? 1000 + (Number(opts.order) || 100),
    label: home?.label ?? null,
    keywords: [home?.keywords, opts.keywords].filter(Boolean).join(' '),
    roles: home?.roles ?? opts.roles ?? null,
  };
}

/** Is a tab shown for this role? (null role = not joined yet: show everything) */
export function visibleFor(home, role) {
  if (!home?.roles || !role) return true;
  return home.roles.includes(role);
}

/** "Players (3)" -> { label: 'Players', count: 3 }. Modules put counts in labels; the nav shows them apart. */
export function splitCount(label) {
  const m = /^(.*?)\s*\((\d{1,5})\)\s*$/.exec(String(label ?? ''));
  if (!m || !m[1]) return { label: String(label ?? ''), count: null };
  return { label: m[1], count: Number(m[2]) };
}

/** Badge value -> what to show: a number (1..99+), a dot (true), or nothing (null). */
export function badgeText(v) {
  if (v === true) return '';
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n > 99 ? '99+' : String(Math.floor(n));
}

/** A group's badge: the sum of its tabs' numeric badges, or a dot when only dots are set. */
export function groupBadge(values) {
  let sum = 0;
  let dot = false;
  for (const v of values) {
    if (v === true) dot = true;
    else if (Number.isFinite(Number(v)) && Number(v) > 0) sum += Math.floor(Number(v));
  }
  return sum > 0 ? sum : dot ? true : null;
}

/**
 * Which tab to open when a group button is pressed: the tab last used in that
 * group if it still exists, else the group's first tab.
 */
export function pickGroupTab(groupTabs, remembered) {
  if (!groupTabs.length) return null;
  if (remembered && groupTabs.includes(remembered)) return remembered;
  return groupTabs[0];
}

/** Parse the remembered navigation state (localStorage JSON), dropping anything malformed. */
export function parseNavState(raw) {
  const out = { tab: null, perGroup: {}, recent: [] };
  let v = raw;
  if (typeof raw === 'string') {
    try {
      v = JSON.parse(raw);
    } catch {
      return out;
    }
  }
  if (!v || typeof v !== 'object') return out;
  const okId = (s) => typeof s === 'string' && /^[a-z0-9_:/-]{1,64}$/i.test(s);
  if (okId(v.tab)) out.tab = v.tab;
  if (v.perGroup && typeof v.perGroup === 'object') {
    for (const g of GROUP_IDS) if (okId(v.perGroup[g])) out.perGroup[g] = v.perGroup[g];
  }
  if (Array.isArray(v.recent)) out.recent = v.recent.filter(okId).slice(0, 8);
  return out;
}

/** Most-recent-first list of command ids, capped. */
export function pushRecent(list, id, max = 8) {
  return [id, ...list.filter((x) => x !== id)].slice(0, max);
}

const norm = (s) => String(s ?? '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '');

/**
 * Score one command against a query (higher is better, 0 = no match).
 * label prefix > word prefix > substring > context/keywords > in-order letters.
 */
export function scoreCommand(cmd, query) {
  const q = norm(query).trim();
  if (!q) return 1;
  const label = norm(cmd.label);
  const words = label.split(/[^a-z0-9]+/).filter(Boolean);
  const terms = q.split(/\s+/).filter(Boolean);
  const hay = `${label} ${norm(cmd.context)} ${norm(cmd.keywords)}`;
  let score = 0;
  if (label === q) score = 1000;
  else if (label.startsWith(q)) score = 800;
  else if (words.some((w) => w.startsWith(q))) score = 600;
  else if (label.includes(q)) score = 450;
  else if (terms.every((t) => hay.includes(t))) score = 250 + (terms.every((t) => norm(cmd.keywords).split(/\s+/).some((k) => k.startsWith(t))) ? 50 : 0);
  else {
    // letters of the query in order inside the label ("fv" -> "Fog & Vision")
    let i = 0;
    for (const ch of label) if (ch === q[i]) i++;
    if (i === q.length && q.length >= 2) score = 120;
  }
  if (!score) return 0;
  if (cmd.kind === 'tab') score += 30;
  else if (cmd.kind === 'action') score += 20;
  return score - Math.min(40, label.length / 4);
}

/**
 * Search commands. Empty query: recent ones first, then tabs in group order.
 * Returns at most `limit` commands.
 */
export function searchCommands(commands, query, { recent = [], limit = 12 } = {}) {
  const q = String(query ?? '').trim();
  if (!q) {
    const rank = (c) => {
      const r = recent.indexOf(c.id);
      return r >= 0 ? r : 100 + (c.kind === 'tab' ? 0 : 500) + GROUP_IDS.indexOf(c.group) * 50 + (c.order ?? 0) / 100;
    };
    return commands.filter((c) => c.kind === 'tab' || recent.includes(c.id)).sort((a, b) => rank(a) - rank(b)).slice(0, limit);
  }
  return commands
    .map((c) => ({ c, s: scoreCommand(c, q) + (recent.includes(c.id) ? 15 - recent.indexOf(c.id) : 0) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || String(a.c.label).localeCompare(String(b.c.label)))
    .slice(0, limit)
    .map((x) => x.c);
}

// ------------------------------------------------------------------ keyboard shortcuts
const MOD_ORDER = ['Ctrl', 'Alt', 'Shift', 'Meta'];
const MOD_NAMES = { ctrl: 'Ctrl', control: 'Ctrl', alt: 'Alt', option: 'Alt', shift: 'Shift', meta: 'Meta', cmd: 'Meta', '⌘': 'Meta' };

/**
 * Canonical form of a key combo: modifiers in a fixed order, one-letter keys
 * upper-case ("shift+h" → "Shift+H", "ctrl + k" → "Ctrl+K"). Returns null for
 * an empty or modifier-only combo. Free text such as "Alt + click" is kept as
 * written (it is listed in Help, but is not a key binding to check).
 */
export function normalizeShortcut(keys) {
  const parts = String(keys ?? '').split('+').map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return null;
  const mods = new Set();
  let key = null;
  for (const p of parts) {
    const mod = MOD_NAMES[p.toLowerCase()];
    if (mod) mods.add(mod);
    else if (key === null) key = p.length === 1 ? p.toUpperCase() : p[0].toUpperCase() + p.slice(1);
    else return null; // two non-modifier keys: not a combo
  }
  if (!key) return null;
  return [...MOD_ORDER.filter((m) => mods.has(m)), key].join('+');
}

/** Combo of a keydown event in the same canonical form ("Shift+H"). */
export function shortcutOfEvent(ev) {
  const key = ev?.key;
  if (!key || ['Control', 'Alt', 'Shift', 'Meta'].includes(key)) return null;
  const mods = [ev.ctrlKey && 'Ctrl', ev.altKey && 'Alt', ev.shiftKey && 'Shift', ev.metaKey && 'Meta'].filter(Boolean);
  return normalizeShortcut([...mods, key.length === 1 ? key.toUpperCase() : key].join('+'));
}

/** Do two role lists overlap? null / empty means "everyone". */
function rolesOverlap(a, b) {
  if (!a?.length || !b?.length) return true;
  return a.some((r) => b.includes(r));
}

/**
 * Bindings that clash: the same canonical combo registered by two different
 * ids for roles that overlap. Returns [{ keys, ids: [...] }].
 */
export function findShortcutConflicts(shortcuts) {
  const byKeys = new Map();
  for (const s of shortcuts) {
    const k = normalizeShortcut(s.keys);
    if (!k || s.scope === 'mouse') continue;
    if (!byKeys.has(k)) byKeys.set(k, []);
    byKeys.get(k).push(s);
  }
  const out = [];
  for (const [keys, list] of byKeys) {
    const ids = new Set();
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        if (list[i].id !== list[j].id && rolesOverlap(list[i].roles, list[j].roles)) {
          ids.add(list[i].id);
          ids.add(list[j].id);
        }
      }
    }
    if (ids.size) out.push({ keys, ids: [...ids] });
  }
  return out;
}

/** Bindings for one role, sorted for display (keys order, then label). */
export function shortcutsFor(shortcuts, role) {
  return shortcuts
    .filter((s) => !s.roles?.length || !role || s.roles.includes(role))
    .sort((a, b) => (a.order ?? 100) - (b.order ?? 100) || String(a.label).localeCompare(String(b.label)));
}
