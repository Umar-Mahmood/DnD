// Discord embeds for each event kind (F-059), plus batching. Pure.
// Everything that comes from users is markdown-escaped and length-capped;
// payloads always carry allowed_mentions { parse: [] } so a name like
// "@everyone" can never ping a server.
import { formatDuration } from '../../../public/js/modules/combatlog-logic.js';

export const KINDS = ['rolls', 'combat', 'recap', 'schedule', 'handouts', 'calendar'];
export const LIMITS = { title: 256, description: 4096, fieldName: 256, fieldValue: 1024, fields: 25, embeds: 10, total: 5800, footer: 2048 };
const COLORS = { rolls: 0xd9a441, combat: 0xb5473a, recap: 0x6b8f71, schedule: 0x4f7cac, handouts: 0x8b6bb0, calendar: 0x5d8aa8, test: 0x888888 };

/** Escape Discord markdown and neutralise mentions/links in user text. */
export function md(value, max = 200) {
  let s = String(value ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');
  if (s.length > max) s = `${s.slice(0, max - 1)}…`;
  return s.replace(/([\\*_~`|>#[\]()<:-])/g, '\\$1').replace(/@/g, '@\u200b');
}
const cap = (s, max) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** Size of an embed as Discord counts it (title, description, fields, footer, author). */
export function embedSize(e) {
  let n = (e.title?.length ?? 0) + (e.description?.length ?? 0) + (e.footer?.text?.length ?? 0) + (e.author?.name?.length ?? 0);
  for (const f of e.fields ?? []) n += f.name.length + f.value.length;
  return n;
}

/** Clamp an embed to Discord's limits. */
export function clampEmbed(e) {
  const out = { ...e };
  if (out.title) out.title = cap(out.title, LIMITS.title);
  if (out.description) out.description = cap(out.description, LIMITS.description);
  if (out.fields) out.fields = out.fields.slice(0, LIMITS.fields).map((f) => ({ name: cap(f.name || '\u200b', LIMITS.fieldName), value: cap(f.value || '\u200b', LIMITS.fieldValue), inline: !!f.inline }));
  if (out.footer?.text) out.footer = { text: cap(out.footer.text, LIMITS.footer) };
  // A single embed must fit the total budget too.
  while (embedSize(out) > LIMITS.total && out.description?.length > 50) out.description = cap(out.description, Math.floor(out.description.length * 0.8));
  return out;
}

/** Take embeds from the front of `items` that fit one message. Always at least one. */
export function takeBatch(items) {
  const batch = [];
  let size = 0;
  for (const it of items) {
    const n = embedSize(it.embed);
    if (batch.length && (batch.length >= LIMITS.embeds || size + n > LIMITS.total)) break;
    batch.push(it);
    size += n;
  }
  return batch;
}

export const payload = (embeds) => ({ username: 'Rollhaven', allowed_mentions: { parse: [] }, embeds });

const footer = (roomName) => ({ text: `Rollhaven · ${String(roomName ?? '').slice(0, 80)}` });

// ------------------------------------------------------------------ kinds

export function rollEmbed(message, roomName) {
  const r = message.roll ?? {};
  const who = md(message.author?.name ?? 'Someone', 40);
  const label = message.text ? ` · ${md(message.text, 80)}` : '';
  const crit = r.crit === 'success' || r.crit === true ? ' (critical!)' : r.crit === 'fail' ? ' (fumble)' : '';
  const detail = r.text ? `\n${md(r.text, 300)}` : '';
  return clampEmbed({
    color: COLORS.rolls,
    description: `**${who}** rolled \`${String(r.expression ?? '').replace(/`/g, '').slice(0, 120)}\`${label}\n**${Number(r.total) || 0}**${crit}${detail}`,
    footer: footer(roomName),
  });
}

/** `summary` comes from combatlog-logic summarize() over the players' common view. */
export function combatEmbed(title, summary, roomName) {
  const mvp = summary.creatures.find((c) => c.id === summary.mvp);
  const lines = summary.creatures
    .filter((c) => c.dealt || c.taken || c.kos || c.healed)
    .slice(0, 12)
    .map((c) => `${c.id === summary.mvp ? '★ ' : ''}**${md(c.name, 40)}**: dealt ${c.dealt}, took ${c.taken}${c.healed ? `, healed ${c.healed}` : ''}${c.crits ? `, ${c.crits} crit${c.crits > 1 ? 's' : ''}` : ''}`);
  return clampEmbed({
    color: COLORS.combat,
    title: `${md(title, 120)}: combat summary`,
    description: lines.join('\n') || 'The fight is over.',
    fields: [
      { name: 'Rounds', value: String(summary.rounds), inline: true },
      { name: 'Duration', value: formatDuration(summary.durationMs), inline: true },
      { name: 'Damage', value: String(summary.dealt), inline: true },
      { name: 'Crits', value: String(summary.crits), inline: true },
      { name: 'Knock-outs', value: String(summary.kos), inline: true },
      ...(mvp ? [{ name: 'MVP', value: md(mvp.name, 60), inline: true }] : []),
    ],
    footer: footer(roomName),
  });
}

/** Journal Markdown → Discord: internal links lose their target, mentions are defused. */
export function recapText(body) {
  return String(body ?? '')
    .replace(/\[([^\]\n]{1,120})\]\((?:entry|sheet|scene|handout|token):[A-Za-z0-9_-]{1,40}\)/g, '$1')
    .replace(/@/g, '@\u200b')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function recapEmbed(entry, roomName) {
  return clampEmbed({ color: COLORS.recap, title: md(entry.title, 200), description: cap(recapText(entry.body), 3900) || '(empty recap)', footer: footer(roomName) });
}

export function handoutEmbed(title, roomName) {
  return clampEmbed({ color: COLORS.handouts, description: `New handout for the party: **${md(title, 120)}**\nOpen the table to read it.`, footer: footer(roomName) });
}

/** Discord renders <t:unix:F> in each reader's own time zone. */
export const discordTime = (ms, style = 'F') => `<t:${Math.floor(ms / 1000)}:${style}>`;

export function scheduleEmbed({ kind, title, start, durationMin, recur, note, roomName, inText }) {
  const when = start ? `${discordTime(start, 'F')} (${discordTime(start, 'R')})` : '';
  const heads = {
    scheduled: 'Next session scheduled',
    changed: 'Next session moved',
    cancelled: 'Session cancelled',
    skipped: 'Session skipped',
    poll: 'When can you play?',
    reminder: `Reminder: the session starts ${inText ?? 'soon'}`,
  };
  const desc = [`**${md(title, 120)}**`, when, recur && recur !== 'none' ? `Repeats ${recur}` : '', durationMin ? `About ${Math.round(durationMin / 6) / 10} h` : '', note ? md(note, 500) : '']
    .filter(Boolean)
    .join('\n');
  return clampEmbed({ color: COLORS.schedule, title: heads[kind] ?? 'Session', description: desc, footer: footer(roomName) });
}

export function pollEmbed({ title, options, roomName }) {
  return clampEmbed({
    color: COLORS.schedule,
    title: 'When can you play?',
    description: [`**${md(title, 120)}**`, ...options.slice(0, 8).map((o, i) => `${i + 1}. ${discordTime(o.start, 'F')}`), 'Vote yes / maybe / no at the table.'].join('\n'),
    footer: footer(roomName),
  });
}

export const testEmbed = (roomName) => clampEmbed({ color: COLORS.test, description: 'Rollhaven is connected to this channel.', footer: footer(roomName) });
