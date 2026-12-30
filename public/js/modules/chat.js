// Chat tab: message log (text, emotes, dice rolls, whispers, system) and the
// input box. Slash commands are handled server-side: /roll, /r, /me, /help,
// /w, /gmroll, /broll, /sroll.
//
// Privacy is enforced by the server: this client only ever receives the
// whispers and hidden rolls it may see. The roll-visibility selector is shared
// with the dice tray through ctx.state.rollVisibility.

const MAX_RENDERED = 300;
const WHISPER_RE = /^\/(?:w|whisper|msg|tell)\s+/i;

const VISIBILITY = {
  public: { label: 'Public', icon: '◉', hint: 'Everyone sees your rolls' },
  gm: { label: 'GM', icon: '♔', hint: 'Only you and the GM see your rolls' },
  self: { label: 'Self', icon: '◐', hint: 'Only you see your rolls' },
  blind: { label: 'Blind', icon: '◌', hint: 'Only the GM sees the result — not even you' },
};
const ROLL_BADGE = { gm: 'GM only', self: 'Only you', blind: 'Blind roll' };

export function init(ctx) {
  const { el, ui, socket, bus } = ctx;
  ui.stylesheet('/css/modules/chat.css');
  ui.tab('chat', { label: 'Chat', order: 10, icon: '✉' });

  // ----- log
  const logBody = ui.section('chat', { id: 'log', order: 10, grow: true });
  // F-023: not a live region itself (it would read 100 messages on join, and dice before they land);
  // the a11y module announces new messages once they are revealed.
  const log = el('ol', { class: 'chat-log', role: 'log', 'aria-live': 'off', 'aria-label': 'Chat messages', tabindex: '0' });
  logBody.append(log);

  const nearBottom = () => log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  const scrollToBottom = () => {
    log.scrollTop = log.scrollHeight;
  };

  function renderAuthor(msg) {
    const a = msg.author;
    if (!a) return null;
    return el('span', { class: `chat-author${a.role === 'gm' ? ' is-gm' : ''}${a.id === ctx.me?.id ? ' is-me' : ''}`, text: a.name });
  }

  /** A blind roll as its author sees it: the server sent no dice and no total. */
  function renderHiddenRoll(msg) {
    return el(
      'div',
      { class: 'roll-card is-hidden' },
      el(
        'div',
        { class: 'roll-head' },
        el('span', { class: 'roll-label', text: msg.text || 'Roll' }),
        el('span', { class: 'roll-expr', text: msg.roll?.expression ?? '' })
      ),
      el(
        'div',
        { class: 'roll-body' },
        el('div', { class: 'roll-terms hidden-note', text: 'Rolled in secret. Only the GM sees the result.' }),
        el('div', { class: 'roll-total', 'aria-label': 'Hidden result', text: '?' })
      )
    );
  }

  function renderRoll(msg) {
    if (msg.hidden || !msg.roll?.terms) return renderHiddenRoll(msg);
    const { roll } = msg;
    const terms = roll.terms.map((t, i) => {
      const op = t.sign < 0 ? '−' : i > 0 ? '+' : '';
      if (t.kind === 'const') return el('span', { class: 'term' }, op ? el('span', { class: 'op', text: op }) : null, el('span', { class: 'const', text: String(t.value) }));
      return el(
        'span',
        { class: 'term' },
        op ? el('span', { class: 'op', text: op }) : null,
        el('span', { class: 'notation', text: t.notation }),
        el(
          'span',
          { class: 'dice' },
          t.rolls.map((r) => {
            const cls = ['die', `d${t.sides}`];
            if (!r.kept) cls.push('dropped');
            if (r.exploded) cls.push('exploded');
            if (r.kept && r.value === t.sides && t.sides > 1) cls.push('max');
            if (r.kept && r.value === 1 && t.sides > 1) cls.push('min');
            return el('span', { class: cls.join(' '), title: r.kept ? `d${t.sides}` : 'dropped', text: String(r.value) });
          })
        )
      );
    });
    return el(
      'div',
      { class: `roll-card${roll.crit ? ` crit-${roll.crit}` : ''}` },
      el(
        'div',
        { class: 'roll-head' },
        el('span', { class: 'roll-label', text: msg.text || 'Roll' }),
        el('span', { class: 'roll-expr', text: roll.expression })
      ),
      el('div', { class: 'roll-body' }, el('div', { class: 'roll-terms' }, terms), el('div', { class: 'roll-total', title: roll.text, text: String(roll.total) })),
      roll.crit === 'success' ? el('div', { class: 'crit-banner', text: 'Natural 20!' }) : null,
      roll.crit === 'fail' ? el('div', { class: 'crit-banner', text: 'Natural 1' }) : null
    );
  }

  /** GM-side mirror of the server's canReveal(); the server checks again. */
  function canReveal(msg) {
    if (!ctx.isGM() || msg.kind !== 'roll' || msg.hidden) return false;
    return msg.visibility === 'gm' || msg.visibility === 'blind' || (msg.visibility === 'self' && msg.author?.id === ctx.me?.id);
  }

  async function reveal(msg, button) {
    button.disabled = true;
    try {
      await socket.request('chat:reveal', { id: msg.id });
    } catch (err) {
      button.disabled = false;
      ui.toast(err.message, { type: 'error' });
    }
  }

  function rollBadges(msg) {
    const out = [];
    if (msg.visibility && ROLL_BADGE[msg.visibility]) {
      const v = VISIBILITY[msg.visibility];
      out.push(el('span', { class: `vis-badge vis-${msg.visibility}`, title: v.hint.replace('your rolls', 'this roll') }, el('span', { 'aria-hidden': 'true', text: `${v.icon} ` }), ROLL_BADGE[msg.visibility]));
    }
    if (msg.revealed) {
      out.push(el('span', { class: 'vis-badge vis-revealed', title: `Revealed by ${msg.revealed.by}` }, el('span', { 'aria-hidden': 'true', text: '✧ ' }), 'Revealed'));
    }
    if (canReveal(msg)) {
      const btn = el('button', { class: 'btn btn-ghost btn-sm reveal-btn', type: 'button', title: 'Show this roll to the whole table', text: 'Reveal' });
      btn.addEventListener('click', () => reveal(msg, btn));
      out.push(btn);
    }
    return out;
  }

  function nameList(people) {
    return people.map((p) => (p.role === 'gm' ? `${p.name} (GM)` : p.name)).join(', ');
  }

  function renderWhisper(msg, time) {
    const outgoing = msg.author?.id === ctx.me?.id;
    const others = (msg.to ?? []).filter((p) => p.id !== ctx.me?.id);
    const direction = outgoing
      ? el('span', { class: 'whisper-dir' }, 'to ', el('span', { class: 'whisper-names', text: nameList(msg.to ?? []) }))
      : el('span', { class: 'whisper-dir' }, others.length ? 'to you & ' : 'to you', others.length ? el('span', { class: 'whisper-names', text: nameList(others) }) : null);
    // Reply goes to the author (incoming) or the same people again (outgoing).
    const replyTo = outgoing ? (msg.to ?? []) : [msg.author];
    const reply = el('button', {
      class: 'btn btn-ghost btn-sm whisper-reply',
      type: 'button',
      title: 'Reply privately',
      text: 'Reply',
      onclick: () => startWhisper(replyTo),
    });
    return [
      el('div', { class: 'chat-meta' }, el('span', { class: 'whisper-tag', 'aria-hidden': 'true', text: '❦' }), renderAuthor(msg), direction, time, reply),
      el('div', { class: 'chat-text', text: msg.text }),
    ];
  }

  function renderMessage(msg) {
    const time = el('time', { class: 'chat-time', datetime: new Date(msg.ts).toISOString(), text: formatTime(msg.ts) });
    const vis = msg.visibility ? ` vis-${msg.visibility}` : '';
    const li = el('li', { class: `chat-msg kind-${msg.kind}${vis}${msg.ephemeral ? ' ephemeral' : ''}${msg.revealed ? ' is-revealed' : ''}`, dataset: { id: String(msg.id) } });
    if (msg.visibility === 'whisper') {
      li.setAttribute('aria-label', msg.author?.id === ctx.me?.id ? 'Whisper you sent' : `Whisper from ${msg.author?.name ?? 'someone'}`);
      li.append(...renderWhisper(msg, time));
      return li;
    }
    switch (msg.kind) {
      case 'roll':
        li.append(el('div', { class: 'chat-meta' }, renderAuthor(msg), time, el('span', { class: 'meta-badges' }, rollBadges(msg))), renderRoll(msg));
        break;
      case 'emote':
        li.append(el('div', { class: 'chat-text' }, el('span', { class: 'emote-star', text: '✦ ' }), renderAuthor(msg), ' ', msg.text));
        break;
      case 'system':
        li.append(el('div', { class: 'chat-text', text: msg.text }));
        break;
      case 'card': {
        // Rich cards (F-031 combat): the module owning the type renders them.
        const render = ctx.state.chatCards?.[msg.card?.type];
        let body = null;
        try {
          body = render ? render(msg) : null;
        } catch (err) {
          console.warn('[chat] card render failed', err);
        }
        li.append(el('div', { class: 'chat-meta' }, renderAuthor(msg), time), body ?? el('div', { class: 'chat-text', text: msg.text }));
        break;
      }
      default:
        li.append(el('div', { class: 'chat-meta' }, renderAuthor(msg), time), el('div', { class: 'chat-text', text: msg.text }));
    }
    return li;
  }

  function formatTime(ts) {
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  function append(msg, { animate = true } = {}) {
    const stick = nearBottom() || msg.author?.id === ctx.me?.id;
    const node = renderMessage(msg);
    if (animate) {
      node.classList.add('new');
      node.addEventListener('animationend', () => node.classList.remove('new'), { once: true });
    }
    log.querySelector('.placeholder')?.remove();
    log.append(node);
    while (log.children.length > MAX_RENDERED) log.firstChild.remove();
    if (stick) scrollToBottom();
    bus.emit('chat:message', msg);
    // Unread badge on the Chat tab (and its Play section) while chat is not on screen.
    if (msg.author?.id !== ctx.me?.id && msg.kind !== 'system' && ui.isShowing && !ui.isShowing('chat')) ui.badge?.('chat', ++unread);
  }
  let unread = 0;
  const clearUnread = () => {
    if (!unread || !ui.isShowing?.('chat')) return;
    unread = 0;
    ui.badge?.('chat', 0);
  };
  bus.on('ui:tab', clearUnread);
  document.getElementById('panel-toggle')?.addEventListener('click', () => setTimeout(clearUnread, 0));

  function renderHistory(messages) {
    ui.clear(log);
    if (!messages.length) log.append(el('li', { class: 'chat-msg kind-system placeholder' }, el('div', { class: 'chat-text', text: 'The table is quiet. Say hello, or type /help for commands.' })));
    for (const m of messages) log.append(renderMessage(m));
    scrollToBottom();
  }

  /** A hidden roll became public: replace our copy, or insert it in id order. */
  function onRevealed(msg) {
    const node = renderMessage(msg);
    node.classList.add('reveal-in');
    node.addEventListener('animationend', () => node.classList.remove('reveal-in'), { once: true });
    const existing = log.querySelector(`li[data-id="${CSS.escape(String(msg.id))}"]`);
    if (existing) existing.replaceWith(node);
    else {
      const stick = nearBottom();
      log.querySelector('.placeholder')?.remove();
      const after = [...log.children].find((li) => Number(li.dataset.id) > msg.id);
      log.insertBefore(node, after ?? null);
      if (stick) scrollToBottom();
    }
    bus.emit('chat:revealed', msg);
  }

  socket.on('chat:history', renderHistory);
  socket.on('chat:message', (msg) => append(msg));
  socket.on('chat:revealed', onRevealed);
  // A card changed (e.g. damage applied, a save rolled): replace it in place.
  socket.on('chat:card', (msg) => {
    const existing = log.querySelector(`li[data-id="${CSS.escape(String(msg.id))}"]`);
    if (existing) existing.replaceWith(renderMessage(msg));
    bus.emit('chat:card', msg);
  });
  socket.on('chat:cleared', () => renderHistory([]));

  // ----- input
  const inputBody = ui.section('chat', { id: 'input', order: 30 });

  // Roll visibility: applies to /roll and the dice tray (not to plain text).
  const visKey = `rollhaven:rollvis:${ctx.room?.code ?? ''}`;
  const loadVis = () => {
    try {
      const v = JSON.parse(localStorage.getItem(visKey));
      return VISIBILITY[v] ? v : 'public';
    } catch {
      return 'public';
    }
  };
  ctx.state.rollVisibility = loadVis();
  const visName = `rollvis-${Math.random().toString(36).slice(2, 8)}`;
  const visHint = el('span', { class: 'vis-hint', 'aria-live': 'polite' });
  const visOptions = Object.entries(VISIBILITY).map(([value, v]) => {
    const radio = el('input', { type: 'radio', name: visName, value, class: 'vis-radio', checked: value === ctx.state.rollVisibility });
    radio.addEventListener('change', () => radio.checked && setVisibility(value));
    return el('label', { class: `vis-opt vis-${value}`, title: v.hint }, radio, el('span', { class: 'vis-icon', 'aria-hidden': 'true', text: v.icon }), el('span', { text: v.label }));
  });
  const visBar = el('div', { class: 'vis-bar' }, el('span', { class: 'vis-title', id: `${visName}-label`, text: 'Rolls' }), el('div', { class: 'vis-group', role: 'radiogroup', 'aria-labelledby': `${visName}-label` }, visOptions), visHint);

  function setVisibility(value) {
    ctx.state.rollVisibility = value;
    try {
      localStorage.setItem(visKey, JSON.stringify(value));
    } catch {
      /* storage disabled: the choice lasts for this page only */
    }
    for (const opt of visOptions) opt.querySelector('input').checked = opt.querySelector('input').value === value;
    visHint.textContent = value === 'public' ? '' : VISIBILITY[value].hint;
    inputBody.dataset.vis = value;
    bus.emit('chat:visibility', value);
  }

  const input = el('textarea', {
    class: 'chat-input',
    rows: 1,
    maxlength: 1000,
    placeholder: 'Message the table… (/w name to whisper, /help)',
    'aria-label': 'Chat message',
    'aria-autocomplete': 'list', // F-023: no aria-expanded (not allowed on a textbox); the listbox is announced via aria-activedescendant
  });
  const sendBtn = el('button', { class: 'btn btn-primary', type: 'submit', text: 'Send' });
  const suggest = el('ul', { class: 'whisper-suggest', role: 'listbox', id: `${visName}-suggest`, 'aria-label': 'Whisper to', hidden: true });
  input.setAttribute('aria-controls', suggest.id);
  const form = el('form', { class: 'chat-form' }, el('div', { class: 'chat-input-wrap' }, input, suggest), sendBtn);
  inputBody.append(visBar, form);
  setVisibility(ctx.state.rollVisibility);

  // ----- whisper recipient autocomplete
  let matches = [];
  let active = 0;

  /** The recipient being typed after /w (after the last comma), if any. */
  function whisperContext() {
    const before = input.value.slice(0, input.selectionStart);
    const head = WHISPER_RE.exec(before);
    if (!head || input.selectionStart !== input.selectionEnd) return null;
    const list = before.slice(head[0].length);
    const start = head[0].length + list.lastIndexOf(',') + 1;
    const partial = before.slice(start).replace(/^\s+/, '');
    if (partial.length > 40) return null;
    return { start: before.length - partial.length, end: before.length, partial };
  }

  function candidates() {
    const people = (ctx.players ?? []).filter((p) => p.id !== ctx.me?.id);
    const list = [{ id: 'gm', name: 'gm', label: 'GM', note: 'every Game Master', online: people.some((p) => p.role === 'gm' && p.online) }];
    for (const p of people) list.push({ id: p.id, name: p.name, label: p.name, note: p.role === 'gm' ? 'Game Master' : p.online ? 'online' : 'offline', online: p.online, gm: p.role === 'gm' });
    return list;
  }

  function closeSuggest() {
    matches = [];
    suggest.hidden = true;
    input.removeAttribute('aria-activedescendant');
  }

  function updateSuggest() {
    const c = whisperContext();
    if (!c) return closeSuggest();
    const want = c.partial.toLowerCase();
    matches = candidates()
      .filter((p) => p.name.toLowerCase().startsWith(want) && p.name.toLowerCase() !== want.trimEnd())
      .slice(0, 8);
    if (!matches.length) return closeSuggest();
    active = Math.min(active, matches.length - 1);
    ui.clear(suggest);
    matches.forEach((p, i) => {
      const item = el(
        'li',
        { class: `suggest-item${i === active ? ' active' : ''}${p.online ? ' online' : ''}`, role: 'option', id: `${suggest.id}-${i}`, 'aria-selected': String(i === active) },
        el('span', { class: 'suggest-dot', 'aria-hidden': 'true' }),
        el('span', { class: `suggest-name${p.gm || p.id === 'gm' ? ' is-gm' : ''}`, text: p.label }),
        el('span', { class: 'suggest-note', text: p.note })
      );
      // mousedown, not click: keep focus in the textarea
      item.addEventListener('mousedown', (ev) => {
        ev.preventDefault();
        pick(i);
      });
      suggest.append(item);
    });
    suggest.hidden = false;
    input.setAttribute('aria-activedescendant', `${suggest.id}-${active}`);
  }

  function pick(i) {
    const c = whisperContext();
    const p = matches[i];
    if (!c || !p) return closeSuggest();
    const after = input.value.slice(c.end).replace(/^\s+/, '');
    input.value = `${input.value.slice(0, c.start)}${p.name} ${after}`;
    const caret = c.start + p.name.length + 1;
    input.setSelectionRange(caret, caret);
    active = 0;
    closeSuggest();
    autosize();
  }

  /** Prefill the input with a whisper to these people (used by Reply). */
  function startWhisper(people) {
    // GMs are addressed with the `gm` keyword: it can't be hijacked by a
    // player who picks the same display name.
    const names = [...new Set(people.filter(Boolean).map((p) => (p.role === 'gm' ? 'gm' : p.name)))];
    if (!names.length) return;
    ui.activate('chat');
    input.value = `/w ${names.join(', ')} `;
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    autosize();
  }

  const history = [];
  let historyIndex = -1;

  async function send() {
    const text = input.value.trim();
    if (!text) return;
    sendBtn.disabled = true;
    try {
      await socket.request('chat:send', { text, visibility: ctx.state.rollVisibility });
      closeSuggest();
      history.unshift(text);
      history.length = Math.min(history.length, 30);
      historyIndex = -1;
      input.value = '';
      autosize();
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    } finally {
      sendBtn.disabled = false;
      input.focus();
    }
  }

  function autosize() {
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 140)}px`;
  }

  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    send();
  });
  input.addEventListener('input', () => {
    autosize();
    active = 0;
    updateSuggest();
  });
  input.addEventListener('blur', closeSuggest);
  input.addEventListener('keydown', (ev) => {
    if (matches.length && !ev.isComposing) {
      if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        ev.preventDefault();
        active = (active + (ev.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length;
        return updateSuggest();
      }
      if (ev.key === 'Tab' || (ev.key === 'Enter' && !ev.shiftKey)) {
        ev.preventDefault();
        return pick(active);
      }
      if (ev.key === 'Escape') {
        ev.preventDefault();
        return closeSuggest();
      }
    }
    if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault();
      send();
    } else if (ev.key === 'ArrowUp' && !input.value.includes('\n') && history.length && (input.value === '' || historyIndex >= 0)) {
      ev.preventDefault();
      historyIndex = Math.min(historyIndex + 1, history.length - 1);
      input.value = history[historyIndex];
    } else if (ev.key === 'ArrowDown' && historyIndex >= 0) {
      ev.preventDefault();
      historyIndex -= 1;
      input.value = historyIndex >= 0 ? history[historyIndex] : '';
    }
  });

  // GM: clear chat
  if (ctx.isGM()) {
    const clearBtn = el('button', {
      class: 'btn btn-ghost btn-sm chat-clear',
      type: 'button',
      text: 'Clear chat',
      onclick: async () => {
        if (!confirm('Clear the entire chat history for everyone?')) return;
        try {
          await socket.request('chat:clear');
        } catch (err) {
          ui.toast(err.message, { type: 'error' });
        }
      },
    });
    inputBody.append(clearBtn);
  }

  // Other modules can post through the chat box, e.g. bus.emit('chat:send', '/roll d20')
  bus.on('chat:send', async (text) => {
    try {
      await socket.request('chat:send', { text, visibility: ctx.state.rollVisibility });
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    }
  });
}
