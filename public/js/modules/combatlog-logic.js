// Combat log (F-050): pure helpers shared by the server, the client and tests.
//
// An encounter record (stored server-side, full):
//   { id, v, title, mapId, startedAt, endedAt, shared, truncated,
//     tokens: { [tokenId]: { name, color, image, size, ownerId, npc, mapId } },
//     events: [{ i, t, r, k, ...fields, seen: [playerId], hpSeen?, srcSeen?, bySeen? }],
//     frames: [{ i, r, turn, turnSeen, t, toks: [{ id, x, y, hp, max, temp, down, cond, seen, hpSeen }] }] }
//
// Visibility snapshot: every event and every token of every frame carries the
// ids of the non-GM viewers who could see it WHEN it happened (`seen`), plus
// narrower lists for HP numbers (`hpSeen`) and for the acting creature
// (`srcSeen` / `bySeen`). viewFor() keeps only what a viewer was allowed to see,
// so a replay never shows more than the table showed live.

export const KINDS = Object.freeze([
  'start', 'end', 'round', 'turn', 'join', 'leave',
  'attack', 'save', 'conc', 'hp', 'down', 'up', 'cond', 'concentration', 'move', 'roll',
]);

/** Filter groups for the log panel. */
export const TYPE_GROUPS = Object.freeze({
  turns: ['start', 'end', 'round', 'turn', 'join', 'leave'],
  attacks: ['attack'],
  saves: ['save', 'conc'],
  hp: ['hp', 'down', 'up'],
  conditions: ['cond', 'concentration'],
  moves: ['move'],
  rolls: ['roll'],
});

export const LIMITS = Object.freeze({
  events: 4000,
  frames: 600,
  tokens: 300,
  text: 80,
  title: 120,
});

const VIEW_LISTS = ['seen', 'hpSeen', 'srcSeen', 'bySeen'];

const has = (list, ids) => Array.isArray(list) && ids.every((id) => list.includes(id));

/**
 * What `viewer` may know of an encounter. viewer:
 *   null           the GM: everything (visibility lists stripped)
 *   'id' | ['id']  one viewer, or several (an item must have been visible to ALL of them,
 *                  e.g. the "players' view" journal export)
 */
export function viewFor(enc, viewer) {
  const gm = viewer === null || viewer === undefined;
  const ids = gm ? [] : [].concat(viewer);
  const used = new Set();
  const events = [];
  for (const e of enc.events ?? []) {
    if (!gm && !has(e.seen, ids)) continue;
    const out = { ...e };
    for (const k of VIEW_LISTS) delete out[k];
    if (!gm) {
      if (out.src && !has(e.srcSeen ?? e.seen, ids)) {
        out.src = null;
        out.srcHidden = true;
      }
      if (out.by && !has(e.bySeen ?? e.seen, ids)) delete out.by;
      if (e.k === 'hp' && !has(e.hpSeen, ids)) {
        delete out.hp;
        delete out.max;
        delete out.temp;
      }
      // NPC save totals and NPC concentration spells are GM knowledge.
      if ((e.k === 'save' || e.k === 'conc') && e.npc) delete out.total;
      if (e.k === 'concentration' && !(e.owner && ids.length === 1 && e.owner === ids[0])) delete out.spell;
      delete out.owner;
      delete out.msg;
    }
    for (const k of ['tok', 'src', 'tgt', 'by']) if (out[k]) used.add(out[k]);
    events.push(out);
  }
  const frames = [];
  for (const f of enc.frames ?? []) {
    const toks = [];
    for (const t of f.toks ?? []) {
      if (!gm && !has(t.seen, ids)) continue;
      const o = { ...t };
      delete o.seen;
      delete o.hpSeen;
      if (!gm && !has(t.hpSeen, ids)) {
        delete o.hp;
        delete o.max;
        delete o.temp;
      }
      used.add(o.id);
      toks.push(o);
    }
    // A hidden creature's turn is not announced: players see "turn: null".
    const turn = f.turn && (gm || has(f.turnSeen, ids)) ? f.turn : null;
    if (turn) used.add(turn);
    frames.push({ i: f.i, r: f.r, t: f.t, turn, toks });
  }
  const tokens = {};
  for (const [id, meta] of Object.entries(enc.tokens ?? {})) if (gm || used.has(id)) tokens[id] = { ...meta };
  return {
    id: enc.id,
    title: enc.title,
    mapId: gm ? enc.mapId : undefined,
    startedAt: enc.startedAt,
    endedAt: enc.endedAt ?? null,
    shared: !!enc.shared,
    truncated: !!enc.truncated,
    tokens,
    events,
    frames,
  };
}

/** Names for a view: unknown or hidden creatures read as "an unseen creature". */
export const nameOf = (view, id) => (id && view.tokens?.[id]?.name) || 'An unseen creature';

/**
 * Totals for an encounter view (already filtered for the reader).
 * Damage counts HP + temp HP lost; undone applications (and their undo) are left out.
 */
export function summarize(view) {
  const per = new Map();
  const row = (id) => {
    if (!id) return null;
    let r = per.get(id);
    if (!r) {
      const meta = view.tokens?.[id] ?? {};
      per.set(id, (r = { id, name: meta.name ?? 'An unseen creature', npc: !!meta.npc, dealt: 0, taken: 0, healed: 0, crits: 0, hits: 0, misses: 0, kos: 0, downs: 0 }));
    }
    return r;
  };
  let rounds = 0;
  let turns = 0;
  for (const e of view.events ?? []) {
    rounds = Math.max(rounds, e.r ?? 0);
    switch (e.k) {
      case 'turn':
        turns++;
        row(e.tok);
        break;
      case 'attack': {
        const s = row(e.src);
        row(e.tgt);
        if (s) {
          if (e.crit) s.crits++;
          if (e.hit === true) s.hits++;
          else if (e.hit === false) s.misses++;
        }
        break;
      }
      case 'hp': {
        if (e.undo || e.undone) break;
        const tgt = row(e.tgt);
        const dmg = Math.max(0, e.dmg ?? 0);
        if (tgt) {
          tgt.taken += dmg;
          tgt.healed += Math.max(0, e.heal ?? 0);
        }
        const src = row(e.src);
        if (src && dmg) src.dealt += dmg;
        break;
      }
      case 'down': {
        if (e.undone) break;
        const tgt = row(e.tgt);
        if (tgt) tgt.downs++;
        const by = e.by && !e.undone ? row(e.by) : null;
        if (by && e.by !== e.tgt) by.kos++;
        break;
      }
      default:
        break;
    }
  }
  const creatures = [...per.values()];
  // MVP: most damage dealt, then knock-outs, then crits. Nobody dealt anything: no MVP.
  let mvp = null;
  for (const c of creatures) {
    if (!c.dealt && !c.kos) continue;
    if (!mvp || c.dealt > mvp.dealt || (c.dealt === mvp.dealt && (c.kos > mvp.kos || (c.kos === mvp.kos && c.crits > mvp.crits)))) mvp = c;
  }
  const end = view.endedAt ?? null;
  return {
    rounds,
    turns,
    durationMs: end && view.startedAt ? Math.max(0, end - view.startedAt) : null,
    creatures: creatures.sort((a, b) => b.dealt - a.dealt || b.taken - a.taken || a.name.localeCompare(b.name)),
    mvp: mvp ? mvp.id : null,
    crits: creatures.reduce((n, c) => n + c.crits, 0),
    kos: creatures.reduce((n, c) => n + c.downs, 0),
    dealt: creatures.reduce((n, c) => n + c.dealt, 0),
  };
}

export function formatDuration(ms) {
  if (ms === null || ms === undefined) return '—';
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h) return `${h} h ${m} min`;
  if (m) return `${m} min ${sec} s`;
  return `${sec} s`;
}

const ABILITY = { str: 'STR', dex: 'DEX', con: 'CON', int: 'INT', wis: 'WIS', cha: 'CHA' };

/** One human-readable line for an event. */
export function describe(view, e) {
  const n = (id) => nameOf(view, id);
  const src = e.src ? n(e.src) : e.srcHidden ? 'An unseen creature' : null;
  switch (e.k) {
    case 'start':
      return 'Combat started';
    case 'end':
      return 'Combat ended';
    case 'round':
      return `Round ${e.round ?? e.r}`;
    case 'turn':
      return `${n(e.tok)}'s turn`;
    case 'join':
      return `${n(e.tok)} joined the fight`;
    case 'leave':
      return `${n(e.tok)} left the fight`;
    case 'attack': {
      const res = e.crit ? 'critical hit' : e.fumble ? 'natural 1, miss' : e.hit ? 'hit' : 'miss';
      const roll = e.total !== undefined && e.total !== null ? ` (${e.total})` : '';
      const dmg = e.dmg ? `, ${e.dmg}${e.dtype ? ` ${e.dtype}` : ''} damage rolled` : '';
      return `${src ?? 'Someone'} → ${n(e.tgt)}: ${e.title || 'Attack'}${roll}, ${res}${dmg}`;
    }
    case 'save': {
      const roll = e.total !== undefined && e.total !== null ? ` ${e.total}` : '';
      return `${n(e.tgt)}: ${ABILITY[e.ability] ?? ''} save DC ${e.dc}${e.title ? ` (${e.title})` : ''},${roll} ${e.success ? 'success' : 'failure'}`;
    }
    case 'conc': {
      const roll = e.total !== undefined && e.total !== null ? ` ${e.total}` : '';
      return `${n(e.tgt)}: concentration check DC ${e.dc ?? '?'},${roll} ${e.success ? 'holds' : 'lost'}`;
    }
    case 'hp': {
      const parts = [];
      if (e.dmg) parts.push(`took ${e.dmg} damage`);
      if (e.heal) parts.push(`healed ${e.heal}`);
      if (e.tempGain) parts.push(`gained ${e.tempGain} temp HP`);
      if (!parts.length) parts.push('HP changed');
      const from = src ? ` from ${src}${e.via ? ` (${e.via})` : ''}` : e.via ? ` (${e.via})` : '';
      const now = e.hp !== undefined ? ` → ${e.hp}${e.max ? `/${e.max}` : ''}${e.temp ? ` +${e.temp}` : ''}` : '';
      const flag = e.undo ? ' [undo]' : e.undone ? ' [undone]' : '';
      return `${n(e.tgt)} ${parts.join(', ')}${from}${now}${flag}`;
    }
    case 'down':
      return `${n(e.tgt)} dropped to 0 HP${e.by && e.by !== e.tgt ? ` (by ${n(e.by)})` : ''}`;
    case 'up':
      return `${n(e.tgt)} is back up`;
    case 'cond':
      return `${n(e.tgt)} ${e.on ? 'is now' : 'is no longer'} ${e.cond}`;
    case 'concentration':
      return `${n(e.tgt)} ${e.on ? 'starts concentrating' : 'stops concentrating'}${e.spell ? ` (${e.spell})` : ''}`;
    case 'move':
      return `${n(e.tgt)} moved ${e.ft ?? 0} ft`;
    case 'roll':
      return `${e.who || 'Someone'} rolled ${e.label ? `${e.label}: ` : ''}${e.expr ?? ''} = ${e.total ?? '?'}`;
    default:
      return e.k;
  }
}

/** Tokens an event is about (for the creature filter and jump-to-token). */
export const tokensOfEvent = (e) => [e.tok, e.src, e.tgt].filter(Boolean);

/** Index of the replay frame that shows the board right after event `i`. */
export function frameIndexFor(frames, i) {
  let idx = 0;
  for (let k = 0; k < frames.length; k++) {
    if (frames[k].i <= i) idx = k;
    else break;
  }
  return idx;
}

// The journal's Markdown has no escapes: drop the characters that would turn
// names into formatting or links.
const mdEscape = (s) => String(s ?? '').replace(/[*`~]/g, '').replace(/@\[/g, '@ [');

/** The log as Markdown for the journal (pass an already filtered view). */
export function toMarkdown(view, { title } = {}) {
  const sum = summarize(view);
  const lines = [];
  lines.push(`# ${mdEscape(title || view.title || 'Combat log')}`);
  const date = view.startedAt ? new Date(view.startedAt).toISOString().slice(0, 16).replace('T', ' ') : '';
  lines.push(`*${date ? `${date} UTC · ` : ''}${sum.rounds} round${sum.rounds === 1 ? '' : 's'} · ${formatDuration(sum.durationMs)}*`);
  lines.push('');
  lines.push('## Summary');
  if (sum.mvp) lines.push(`**MVP:** ${mdEscape(nameOf(view, sum.mvp))}`);
  lines.push(`Crits: ${sum.crits} · Creatures dropped: ${sum.kos} · Damage dealt: ${sum.dealt}`);
  lines.push('');
  for (const c of sum.creatures) {
    lines.push(`- **${mdEscape(c.name)}**: dealt ${c.dealt}, took ${c.taken}${c.healed ? `, healed ${c.healed}` : ''}${c.crits ? `, ${c.crits} crit${c.crits === 1 ? '' : 's'}` : ''}${c.kos ? `, ${c.kos} KO${c.kos === 1 ? '' : 's'}` : ''}`);
  }
  lines.push('');
  lines.push('## Timeline');
  let round = -1;
  for (const e of view.events) {
    if (e.k === 'round' || e.k === 'start') continue;
    if ((e.r ?? 0) !== round) {
      round = e.r ?? 0;
      lines.push('');
      lines.push(`### Round ${round}`);
    }
    lines.push(`- ${mdEscape(describe(view, e))}`);
  }
  if (view.truncated) lines.push('', '*The log reached its size limit; later events were not recorded.*');
  return lines.join('\n');
}
