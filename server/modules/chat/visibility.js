// Message visibility for chat: whispers and private rolls (F-006).
//
// Every chat message has a `visibility`:
//   public   everyone in the room (default)
//   gm       the author and the GM(s)                    (/gmroll)
//   self     the author only                             (/sroll)
//   blind    the GM(s) see the result; the author sees that they rolled, but
//            not the result; nobody else sees anything   (/broll)
//   whisper  the author and the listed recipients only   (/w)
//
// The server decides per recipient what to send (see viewFor). Clients never
// receive content they may not see, neither live nor in history.

import { UserError } from '../../core/errors.js';

export const VISIBILITIES = ['public', 'gm', 'self', 'blind', 'whisper'];
/** Visibilities a client may pick for a roll. */
export const ROLL_VISIBILITIES = new Set(['public', 'gm', 'self', 'blind']);
export const MAX_WHISPER_TARGETS = 10;

const isGM = (p) => p?.role === 'gm';

/**
 * What `viewer` gets to see of `msg`: the full message, a redacted copy
 * (blind roll, for its author) or null (nothing at all).
 */
export function viewFor(msg, viewer) {
  const vis = msg.visibility ?? 'public';
  if (vis === 'public') return msg;
  if (!viewer || viewer.role === 'spectator') return null; // spectators (F-046) only ever see public messages
  const isAuthor = !!msg.author && msg.author.id === viewer.id;
  switch (vis) {
    case 'gm':
      return isAuthor || isGM(viewer) ? msg : null;
    case 'self':
      return isAuthor ? msg : null;
    case 'blind':
      if (isGM(viewer)) return msg;
      return isAuthor ? redactBlind(msg) : null;
    case 'whisper':
      return isAuthor || (msg.to ?? []).some((t) => t.id === viewer.id) ? msg : null;
    default:
      return null; // unknown visibility: fail closed
  }
}

/** A blind roll as its (non-GM) author sees it: no dice, no total. */
function redactBlind(msg) {
  const { roll, ...rest } = msg;
  return { ...rest, hidden: true, ...(roll ? { roll: { expression: roll.expression } } : {}) };
}

/** Can a GM `viewer` publish this hidden roll to the whole table? */
export function canReveal(msg, viewer) {
  if (!isGM(viewer) || msg.kind !== 'roll') return false;
  const vis = msg.visibility ?? 'public';
  if (vis === 'gm' || vis === 'blind') return true;
  return vis === 'self' && msg.author?.id === viewer.id;
}

/**
 * Parse the arguments of `/w`. Recipients come first, separated by commas,
 * then the message:
 *   /w Thalia Moonbrook I saw that       (names may contain spaces)
 *   /w "Borin" psst
 *   /w gm, Thalia the door is trapped
 * `gm` addresses every GM (always: it beats a player named "GM"). Names match case-insensitively; the longest
 * matching name wins, so "Ann Marie hi" prefers "Ann Marie" over "Ann".
 *
 * @param {string} args   text after the command
 * @param {Array<{id,name,role}>} players  everyone in the room
 * @returns {{ targets: Array<{id,name,role}>, text: string }}
 */
export function parseWhisper(args, players) {
  let rest = String(args ?? '').trimStart();
  const targets = new Map();
  const names = [...players].sort((a, b) => b.name.length - a.name.length);

  for (;;) {
    let matched = [];
    let consumed = 0;
    const quoted = /^"([^"]{1,40})"/.exec(rest);
    if (quoted) {
      const want = quoted[1].trim().toLowerCase();
      matched = want === 'gm' ? players.filter(isGM) : players.filter((p) => p.name.toLowerCase() === want);
      // (quotes let you address a player literally named "GM Bob")
      if (!matched.length) throw new UserError(`No one called "${quoted[1].trim()}" is at this table`);
      consumed = quoted[0].length;
    } else {
      const lower = rest.toLowerCase();
      const boundary = (n) => n === lower.length || /[\s,]/.test(lower[n]);
      // The `gm` keyword always means the GM role, so a player who names
      // themselves "GM" cannot intercept whispers meant for the GM.
      const hit = names.find((p) => lower.startsWith(p.name.toLowerCase()) && boundary(p.name.length));
      if (lower.startsWith('gm') && boundary(2)) {
        matched = players.filter(isGM);
        consumed = 2;
      } else if (hit) {
        matched = players.filter((p) => p.name.toLowerCase() === hit.name.toLowerCase());
        consumed = hit.name.length;
      } else {
        const word = /^\S{1,40}/.exec(rest)?.[0];
        if (!word) throw new UserError('Usage: /w <name> <message>  (or /w gm <message>)');
        throw new UserError(`No one called "${word.replace(/,+$/, '')}" is at this table`);
      }
    }
    for (const p of matched) targets.set(p.id, p);
    rest = rest.slice(consumed);
    const comma = /^\s*,\s*/.exec(rest);
    if (!comma) break;
    rest = rest.slice(comma[0].length);
  }

  if (targets.size > MAX_WHISPER_TARGETS) throw new UserError(`You can whisper to at most ${MAX_WHISPER_TARGETS} people at once`);
  return { targets: [...targets.values()], text: rest.trim() };
}
