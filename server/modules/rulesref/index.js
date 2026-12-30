// SRD rules quick-reference (F-028) and GM screen (F-071).
//
// Rules data: public/js/modules/rulesref-srd.json, cut from the official SRD 5.1
// PDF and audited by scripts/rulesref-srd-build.js (report: srd-rules.audit.json
// next to this file). The browser loads the same file and searches it locally;
// the server uses it for chat commands and cards.
//
// Socket events (client -> server):
//   rulesref:search { q }                 -> { spells, items, monsters }  (spectator-safe; monsters GM only)
//   rulesref:get    { kind, id }          -> { entry }   spell | item | monster as a rules-style entry
//   rulesref:post   { kind, id, visibility } -> { message }  posts a 'rulesref' chat card
//                                            (visibility public | gm | self)
//   gmscreen:layout { layout }            -> { layout }  GM: save this GM's layout (per room, per GM)
//   gmscreen:party  {}                    -> { party, initiative }   GM: PCs + tracker snapshot
//   gmscreen:watch  { on }                -> {}          GM: push 'gmscreen:party' while the screen is open
//   gmscreen:npc    { ancestry? }         -> { npc }     GM: quick NPC through services.generators
//   gmscreen:groupcheck { skill }         -> { message, results }  GM: secret group check: 1d20 + skill
//                                            for every PC, posted to chat for the GM only
// Server -> client: 'gmscreen:layout' { layout } (GMs, on sync), 'gmscreen:party' (watching GMs).
//
// Chat commands: /rule (/rules, /srd), /condition (/cond), /spell (unless
// another module owns it). Flags -gm (you + GM) and -me (only you).
//
// services.rulesref: { sections(), get(id), search(query, opts), card(kind, id, code, player) }

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkRules, buildIndex, search as fuzzySearch, entryText, clipBlocks, parseRuleArgs, cleanLayout, passive,
  RULE_USAGE, CONDITION_USAGE, SPELL_USAGE, GM_PANELS, rulesIndexEntries,
} from '../../../public/js/modules/rulesref-logic.js';

export const order = 178; // after sheets, initiative, spells (165), compendium, generators (170), partyinv (175)

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DATA_FILE = path.join(HERE, '../../../public/js/modules/rulesref-srd.json');
const CARD = 'rulesref';
const NS = 'gmscreen';
const KINDS = new Set(['rule', 'spell', 'item', 'monster']);
const CARD_CHARS = 2400;
const SRD = 'SRD 5.1 · CC BY 4.0';
const PUSH_DELAY = 250;

export function loadRules(file = DATA_FILE) {
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const problems = checkRules(data);
  if (problems.length) throw new Error(`rules data invalid: ${problems.slice(0, 3).join('; ')}`);
  return data;
}

const ordinalLevel = (n) => (n === 0 ? 'cantrip' : `${n}${n === 1 ? 'st' : n === 2 ? 'nd' : n === 3 ? 'rd' : 'th'}-level`);
const mod = (score) => Math.floor(((Number(score) || 10) - 10) / 2);
const signed = (n) => (n >= 0 ? `+${n}` : `−${Math.abs(n)}`);

/** A spell as a rules-style entry. */
export function spellEntry(s) {
  const comps = ['v', 's', 'm'].filter((k) => s.components?.[k]).map((k) => k.toUpperCase()).join(', ');
  const head = s.level === 0 ? `${s.school} cantrip` : `${ordinalLevel(s.level)} ${String(s.school).toLowerCase()}${s.ritual ? ' (ritual)' : ''}`;
  const blocks = [
    { t: 'p', text: head },
    { t: 'p', lead: 'Casting Time:', text: `Casting Time: ${s.castingTime}` },
    { t: 'p', lead: 'Range:', text: `Range: ${s.range}` },
    { t: 'p', lead: 'Components:', text: `Components: ${comps}${s.components?.material ? ` (${s.components.material})` : ''}` },
    { t: 'p', lead: 'Duration:', text: `Duration: ${s.concentration && !/^Concentration/.test(s.duration) ? `Concentration, ${s.duration}` : s.duration}` },
    ...(s.desc ?? []).map((text) => ({ t: 'p', text })),
    ...(s.higher ?? []).map((text, i) => (i === 0 ? { t: 'p', lead: 'At Higher Levels.', text: `At Higher Levels. ${text}` } : { t: 'p', text })),
  ];
  return { id: s.id, kind: 'spell', title: s.name, sub: head, blocks, classes: s.classes ?? [] };
}

/** A monster summary as a rules-style entry (full stat blocks live in the Bestiary). */
export function monsterEntry(m) {
  const sub = `${m.size} ${m.type}${m.subtype ? ` (${m.subtype})` : ''}, CR ${m.cr}`;
  const blocks = [
    { t: 'p', text: `${sub}${m.alignment ? `, ${m.alignment}` : ''}` },
    { t: 'p', lead: 'Armor Class', text: `Armor Class ${m.ac}${m.acNote ? ` (${m.acNote})` : ''} · Hit Points ${m.hp}${m.hitDice ? ` (${m.hitDice})` : ''}${m.speed ? ` · Speed ${m.speed}` : ''}` },
  ];
  if (m.abilities) blocks.push({ t: 'table', id: 'abilities', caption: 'Abilities', columns: ['STR', 'DEX', 'CON', 'INT', 'WIS', 'CHA'], rows: [['str', 'dex', 'con', 'int', 'wis', 'cha'].map((k) => `${m.abilities[k]} (${signed(mod(m.abilities[k]))})`)] });
  if (m.senses) blocks.push({ t: 'p', lead: 'Senses', text: `Senses ${m.senses}` });
  for (const t of (m.traits ?? []).slice(0, 6)) blocks.push({ t: 'p', lead: `${t.name}.`, text: `${t.name}. ${t.text}` });
  for (const a of (m.actions ?? []).slice(0, 6)) blocks.push({ t: 'p', lead: `${a.name}.`, text: `${a.name}. ${a.text}` });
  return { id: m.id, kind: 'monster', title: m.name, sub, blocks, homebrew: !!m.homebrew };
}

/** A partyinv SRD item as a rules-style entry. */
export function itemEntry(it) {
  const sub = [it.category, it.rarity, it.weight ? `${it.weight} lb` : null, it.value ? `${it.value} gp` : null].filter(Boolean).join(' · ');
  const blocks = [{ t: 'p', text: sub || 'Item' }, ...String(it.text || '').split('\n').filter(Boolean).map((text) => ({ t: 'p', text }))];
  return { id: it.key, kind: 'item', title: it.name, sub, blocks };
}

export function register({ rooms, services, events, validate, UserError, log }) {
  const data = loadRules();
  const sections = data.sections;
  const byId = new Map(sections.map((s) => [s.id, s]));
  const ruleIds = new Set(byId.keys());
  const rulesIndex = buildIndex(rulesIndexEntries(sections));
  const isGM = (p) => p?.role === 'gm';

  // ------------------------------------------------------------ other compendiums (degrade gracefully)
  let spellIndex = null;
  let spellSource = null;
  function spells() {
    const all = services.spells?.all?.();
    if (!Array.isArray(all) || !all.length) return null;
    if (spellSource !== all) {
      spellSource = all;
      spellIndex = buildIndex(all.map((s) => ({ id: s.id, title: s.name, aliases: [s.school, ...(s.classes ?? [])].filter(Boolean), kind: 'spell', level: s.level, school: s.school })));
    }
    return spellIndex;
  }
  function searchSpells(q, limit = 8) {
    const idx = spells();
    return idx ? fuzzySearch(idx, q, { limit }).filter((r) => r.score >= 100).map(({ entry: e }) => ({ kind: 'spell', id: e.id, title: e.title, sub: e.level === 0 ? `${e.school} cantrip` : `${ordinalLevel(e.level)} ${String(e.school).toLowerCase()}` })) : [];
  }
  function searchMonsters(code, q, limit = 8) {
    const list = services.compendium?.search?.(code, {});
    if (!Array.isArray(list)) return [];
    const idx = buildIndex(list.map((m) => ({ id: m.id, title: m.name, aliases: [m.type, m.subtype].filter(Boolean), m })));
    return fuzzySearch(idx, q, { limit })
      .filter((r) => r.score >= 100)
      .map(({ entry: e }) => ({ kind: 'monster', id: e.id, title: e.title, sub: `${e.m.size} ${e.m.type}, CR ${e.m.cr}${e.m.homebrew ? ' · homebrew' : ''}` }));
  }
  async function searchItems(room, player, q, limit = 8) {
    if (!rooms.hasHandler('partyinv:srd:search') || q.length < 2) return [];
    try {
      const res = await rooms.invoke('partyinv:srd:search', room, player, { q });
      return (res?.results ?? []).slice(0, limit).map((it) => ({ kind: 'item', id: it.key, title: it.name, sub: [it.category, it.rarity].filter(Boolean).join(' · ') }));
    } catch {
      return [];
    }
  }
  async function itemByKey(room, player, key) {
    if (!rooms.hasHandler('partyinv:srd:get')) return null;
    try {
      return (await rooms.invoke('partyinv:srd:get', room, player, { key })).item ?? null;
    } catch {
      return null;
    }
  }

  /** A rules-style entry of any kind, or null. Monsters only for GMs. */
  async function entryOf(room, player, kind, id) {
    if (kind === 'rule') {
      const s = byId.get(id);
      return s ? { ...s, kind: 'rule' } : null;
    }
    if (kind === 'spell') {
      const s = services.spells?.get?.(id);
      return s ? spellEntry(s) : null;
    }
    if (kind === 'monster') {
      if (!isGM(player)) return null;
      const m = services.compendium?.get?.(room.code, id);
      return m ? monsterEntry(m) : null;
    }
    if (kind === 'item') {
      const it = await itemByKey(room, player, id);
      return it ? itemEntry(it) : null;
    }
    return null;
  }

  // ------------------------------------------------------------ chat cards
  services.chat?.registerCard?.(CARD, (message) => message); // public SRD text; chat applies the visibility

  function cardOf(entry) {
    const { blocks, truncated } = clipBlocks(entry.blocks, CARD_CHARS);
    return { type: CARD, kind: entry.kind, id: entry.id, title: entry.title, sub: entry.sub ?? null, cat: entry.cat ?? null, blocks, truncated, src: entry.homebrew ? 'Homebrew' : SRD };
  }
  function postCard(room, player, entry, visibility) {
    if (!services.chat?.post) throw new UserError('Chat is not available', 503);
    const vis = ['public', 'gm', 'self'].includes(visibility) ? visibility : 'public';
    const text = `${entry.title}: ${entryText(entry, { maxChars: 300 }).text}`.slice(0, 400);
    const message = services.chat.post(room.code, { kind: 'card', author: player, text, visibility: vis, card: cardOf(entry) });
    return services.chat.viewFor ? services.chat.viewFor(message, player) : message;
  }

  /** Best rules match for a chat command, with alternatives. */
  async function bestMatch(room, player, query, scope) {
    const hits = [];
    if (scope !== 'spell') {
      for (const r of fuzzySearch(rulesIndex, query, { limit: 5, filter: scope === 'condition' ? (e) => e.cat === 'conditions' : null })) hits.push({ kind: 'rule', id: r.entry.id, title: r.entry.title, score: r.score });
    }
    if (scope === 'spell' || scope === 'any') {
      const idx = spells();
      if (idx) for (const r of fuzzySearch(idx, query, { limit: 3 })) hits.push({ kind: 'spell', id: r.entry.id, title: r.entry.title, score: r.score - (scope === 'any' ? 5 : 0) });
    }
    if (scope === 'any') {
      // Items only on a strong name match (their search is a plain substring one).
      for (const it of await searchItems(room, player, query, 2)) {
        const exact = it.title.toLowerCase() === query.toLowerCase();
        hits.push({ ...it, score: exact ? 990 : 300 });
      }
    }
    hits.sort((a, b) => b.score - a.score);
    return hits;
  }

  async function runCommand({ room, player, args }, scope, usage) {
    const { query, visibility } = parseRuleArgs(args);
    if (!query) throw new UserError(`Usage: ${usage}`);
    const hits = await bestMatch(room, player, query, scope);
    if (!hits.length) {
      const what = scope === 'condition' ? 'condition' : scope === 'spell' ? 'SRD spell' : 'rule';
      throw new UserError(`No ${what} matches “${query.slice(0, 40)}”${scope === 'spell' && !services.spells ? ' (spells are not available)' : ''}`);
    }
    const entry = await entryOf(room, player, hits[0].kind, hits[0].id);
    if (!entry) throw new UserError('That entry is not available', 404);
    return { message: postCard(room, player, entry, visibility), also: hits.slice(1, 4).map((h) => h.title) };
  }

  const commands = (services.chatCommands ??= new Map());
  const ruleCmd = { usage: RULE_USAGE, run: (c) => runCommand(c, 'any', RULE_USAGE) };
  const condCmd = { usage: CONDITION_USAGE, run: (c) => runCommand(c, 'condition', CONDITION_USAGE) };
  commands.set('rule', ruleCmd);
  for (const alias of ['rules', 'srd']) if (!commands.has(alias)) commands.set(alias, { ...ruleCmd, usage: null });
  commands.set('condition', condCmd);
  if (!commands.has('cond')) commands.set('cond', { ...condCmd, usage: null });
  if (!commands.has('spell')) commands.set('spell', { usage: SPELL_USAGE, run: (c) => runCommand(c, 'spell', SPELL_USAGE) });

  // ------------------------------------------------------------ rules handlers
  const kindArg = (v) => {
    if (!KINDS.has(v)) throw new UserError('Unknown entry kind');
    return v;
  };
  const idArg = (v) => validate.cleanString(v, { max: 80, field: 'entry id' });

  rooms.on('rulesref:search', { rate: 8, spectator: true }, async ({ room, player, data }) => {
    const q = validate.cleanString(data.q ?? '', { max: 80, allowEmpty: true, field: 'search' }).trim();
    if (q.length < 2) return { spells: [], items: [], monsters: [] };
    const [items] = await Promise.all([searchItems(room, player, q)]);
    return { spells: searchSpells(q), items, monsters: isGM(player) ? searchMonsters(room.code, q) : [] };
  });

  rooms.on('rulesref:get', { rate: 15, spectator: true }, async ({ room, player, data }) => {
    const entry = await entryOf(room, player, kindArg(data.kind), idArg(data.id));
    if (!entry) throw new UserError('Not found', 404);
    return { entry: { ...entry, src: entry.homebrew ? 'Homebrew' : SRD } };
  });

  rooms.on('rulesref:post', { rate: 3 }, async ({ room, player, data }) => {
    const entry = await entryOf(room, player, kindArg(data.kind), idArg(data.id));
    if (!entry) throw new UserError('Not found', 404);
    const visibility = ['public', 'gm', 'self'].includes(data.visibility) ? data.visibility : 'public';
    return { message: postCard(room, player, entry, visibility) };
  });

  // ------------------------------------------------------------ GM screen: layouts
  const layouts = (code) => rooms.getState(code, NS, null)?.layouts ?? {};
  const layoutOf = (code, playerId) => cleanLayout(layouts(code)[playerId], { ruleIds });

  rooms.on('gmscreen:layout', { gm: true, rate: 4 }, ({ room, player, data }) => {
    const layout = cleanLayout(validate.asObject(data.layout ?? {}, 'layout'), { ruleIds });
    rooms.mutate(room.code, NS, { layouts: {} }, (s) => {
      s.layouts ??= {};
      s.layouts[player.id] = layout;
    });
    // The same GM on another device follows along.
    for (const p of rooms.getRoom(room.code)?.players.values() ?? []) if (p.id === player.id) rooms.emitToPlayer(room.code, p.id, 'gmscreen:layout', { layout });
    return { layout };
  });

  rooms.onSync(({ socket, room, player }) => {
    if (isGM(player)) socket.emit('gmscreen:layout', { layout: layoutOf(room.code, player.id) });
  });

  // ------------------------------------------------------------ GM screen: party overview
  function partyOf(code) {
    const room = rooms.getRoom(code);
    const sheets = services.sheets?.list?.(code) ?? [];
    const derive = services.sheets?.derive;
    const party = [];
    for (const sh of sheets) {
      if (!sh.ownerId) continue; // NPC / GM sheets
      const owner = room?.players.get(sh.ownerId) ?? null;
      if (owner && isGM(owner)) continue;
      const d = sh.data ?? {};
      let x = null;
      try {
        x = derive ? derive(d) : null;
      } catch {
        x = null;
      }
      const skill = (k) => (x?.skills?.[k] ?? null);
      party.push({
        sheetId: sh.id,
        name: d.name || 'Unnamed',
        player: sh.ownerName ?? owner?.name ?? null,
        cls: [d.cls, d.level ? `${d.level}` : null].filter(Boolean).join(' '),
        hp: Number.isFinite(d.hp) ? d.hp : null,
        hpMax: Number.isFinite(d.hpMax) ? d.hpMax : null,
        hpTemp: Number(d.hpTemp) || 0,
        ac: Number.isFinite(d.ac) ? d.ac : null,
        perception: skill('perception') === null ? null : passive(skill('perception')),
        insight: skill('insight') === null ? null : passive(skill('insight')),
        investigation: skill('investigation') === null ? null : passive(skill('investigation')),
        spellDC: x?.spellDC ?? null,
        skills: x?.skills ?? null,
        conditions: Object.entries(d.conditions ?? {}).filter(([, on]) => on === true).map(([k]) => k),
        exhaustion: Number(d.exhaustion) || 0,
        online: owner ? rooms.presence(code).some((p) => p.id === owner.id && p.online) : false,
      });
    }
    party.sort((a, b) => a.name.localeCompare(b.name));
    let initiative = null;
    try {
      const st = services.initiative?.state?.(code);
      if (st) {
        initiative = {
          active: !!st.active,
          round: st.round ?? 0,
          turnId: st.turnId ?? null,
          entries: (st.entries ?? []).map((e) => {
            const hp = services.tokenstatus?.get?.(code, e.tokenId);
            return { id: e.id, name: e.name, init: e.init ?? null, hidden: !!e.hidden, hp: hp?.hp ?? null, max: hp?.max ?? null };
          }),
        };
      }
    } catch {
      initiative = null;
    }
    return { party, initiative, sheets: !!services.sheets, tracker: !!services.initiative };
  }

  const publicParty = (p) => {
    const { skills: _s, ...rest } = p;
    return rest;
  };
  const partyView = (code) => {
    const v = partyOf(code);
    return { ...v, party: v.party.map(publicParty) };
  };
  rooms.on('gmscreen:party', { gm: true, rate: 6 }, ({ room }) => partyView(room.code));

  // One-click secret group check: every PC rolls 1d20 + their skill modifier; only the GM sees it.
  rooms.on('gmscreen:groupcheck', { gm: true, rate: 2 }, ({ room, player, data }) => {
    const skill = validate.cleanString(data.skill, { max: 20, field: 'skill' });
    if (!services.dice?.roll) throw new UserError('Dice are not available', 503);
    if (!services.chat?.post) throw new UserError('Chat is not available', 503);
    const pcs = partyOf(room.code).party.filter((p) => p.skills && Number.isFinite(p.skills[skill]));
    if (!pcs.length) throw new UserError('No player character has that skill on their sheet');
    const label = validate.cleanString(data.label ?? skill, { max: 30, allowEmpty: true }) || skill;
    const results = pcs.map((p) => {
      const bonus = p.skills[skill];
      const roll = services.dice.roll(`1d20${bonus >= 0 ? '+' : ''}${bonus}`);
      return { name: p.name, total: roll.total, bonus };
    }).sort((a, b) => b.total - a.total);
    const text = `Secret group check — ${label}: ${results.map((r) => `${r.name} ${r.total}`).join(', ')}`;
    const message = services.chat.post(room.code, { kind: 'text', author: player, text: text.slice(0, 1000), visibility: 'gm' });
    return { message, results };
  });

  // Watching GMs get pushes, batched, while their screen is open.
  const watchers = new Map(); // code -> Set(playerId)
  const timers = new Map();
  rooms.on('gmscreen:watch', { gm: true, rate: 4 }, ({ room, player, data }) => {
    const on = validate.bool(data.on);
    const set = watchers.get(room.code) ?? new Set();
    if (on) set.add(player.id);
    else set.delete(player.id);
    if (set.size) watchers.set(room.code, set);
    else watchers.delete(room.code);
    return {};
  });
  function schedule(code) {
    if (!watchers.has(code) || timers.has(code)) return;
    timers.set(code, setTimeout(() => {
      timers.delete(code);
      const set = watchers.get(code);
      if (!set?.size) return;
      const payload = partyView(code);
      for (const id of set) rooms.emitToPlayer(code, id, 'gmscreen:party', payload);
    }, PUSH_DELAY).unref?.() ?? null);
  }
  for (const ev of ['sheet:updated', 'sheet:created', 'sheet:removed', 'sheet:meta', 'initiative:changed', 'tokenstatus:changed']) {
    events.on(ev, (e) => e?.roomCode && schedule(e.roomCode));
  }
  rooms.onLeave(({ room, player }) => {
    const set = watchers.get(room.code);
    if (set?.delete(player.id) && !set.size) watchers.delete(room.code);
  });
  events.on('room:deleted', ({ roomCode }) => {
    watchers.delete(roomCode);
    clearTimeout(timers.get(roomCode));
    timers.delete(roomCode);
  });

  // ------------------------------------------------------------ GM screen: quick NPC
  rooms.on('gmscreen:npc', { gm: true, rate: 6 }, ({ data }) => {
    const gen = services.generators?.generate;
    if (!gen) throw new UserError('Generators are not available', 503);
    const ancestry = typeof data.ancestry === 'string' ? data.ancestry.slice(0, 30) : '';
    let r;
    try {
      r = gen({ type: 'npc', opts: { ancestry } });
    } catch {
      throw new UserError('Could not generate an NPC');
    }
    const line = (k) => r.lines.find((l) => l.key === k)?.text ?? '';
    return { npc: { name: line('name') || r.title, ancestry: line('ancestry'), role: line('role'), trait: line('trait'), voice: line('voice'), seed: r.seed } };
  });

  // ------------------------------------------------------------ services
  services.rulesref = {
    sections: () => sections,
    get: (id) => byId.get(id) ?? null,
    search: (query, opts) => fuzzySearch(rulesIndex, query, opts).map((r) => ({ id: r.entry.id, title: r.entry.title, cat: r.entry.cat, score: r.score })),
    panels: GM_PANELS,
    attribution: data.attribution,
  };

  // ------------------------------------------------------------ backup (GM screen layouts)
  services.backup?.register?.(NS, {
    version: 1,
    order: 92,
    export({ code, rooms: r }) {
      const all = r.getState(code, NS, null)?.layouts ?? {};
      const out = Object.entries(all).map(([playerId, layout]) => ({ playerId, layout }));
      return out.length ? { layouts: out } : null;
    },
    import({ code, rooms: r }, d, ids) {
      const layouts = {};
      for (const item of Array.isArray(d?.layouts) ? d.layouts.slice(0, 50) : []) {
        const pid = typeof item?.playerId === 'string' ? ids.player(item.playerId) : null;
        if (pid) layouts[pid] = cleanLayout(item.layout, { ruleIds });
      }
      if (Object.keys(layouts).length) r.setState(code, NS, { layouts });
    },
  });

  log?.info?.(`[rulesref] ${sections.length} SRD rules sections`);
}
