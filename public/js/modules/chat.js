// Chat tab: message log (text, emotes, dice rolls, system) and the input box.
// Slash commands are handled server-side: /roll, /r, /me, /help.

const MAX_RENDERED = 300;

export function init(ctx) {
  const { el, ui, socket, bus } = ctx;
  ui.stylesheet('/css/modules/chat.css');
  ui.tab('chat', { label: 'Chat', order: 10, icon: '✉' });

  // ----- log
  const logBody = ui.section('chat', { id: 'log', order: 10, grow: true });
  const log = el('ol', { class: 'chat-log', 'aria-live': 'polite', 'aria-label': 'Chat messages' });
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

  function renderRoll(msg) {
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

  function renderMessage(msg) {
    const time = el('time', { class: 'chat-time', datetime: new Date(msg.ts).toISOString(), text: formatTime(msg.ts) });
    const li = el('li', { class: `chat-msg kind-${msg.kind}${msg.ephemeral ? ' ephemeral' : ''}`, dataset: { id: String(msg.id) } });
    switch (msg.kind) {
      case 'roll':
        li.append(el('div', { class: 'chat-meta' }, renderAuthor(msg), time), renderRoll(msg));
        break;
      case 'emote':
        li.append(el('div', { class: 'chat-text' }, el('span', { class: 'emote-star', text: '✦ ' }), renderAuthor(msg), ' ', msg.text));
        break;
      case 'system':
        li.append(el('div', { class: 'chat-text', text: msg.text }));
        break;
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
  }

  function renderHistory(messages) {
    ui.clear(log);
    if (!messages.length) log.append(el('li', { class: 'chat-msg kind-system placeholder' }, el('div', { class: 'chat-text', text: 'The table is quiet. Say hello, or type /help for commands.' })));
    for (const m of messages) log.append(renderMessage(m));
    scrollToBottom();
  }

  socket.on('chat:history', renderHistory);
  socket.on('chat:message', (msg) => append(msg));
  socket.on('chat:cleared', () => renderHistory([]));

  // ----- input
  const inputBody = ui.section('chat', { id: 'input', order: 30 });
  const input = el('textarea', { class: 'chat-input', rows: 1, maxlength: 1000, placeholder: 'Message the table… (/help for commands)', 'aria-label': 'Chat message' });
  const sendBtn = el('button', { class: 'btn btn-primary', type: 'submit', text: 'Send' });
  const form = el('form', { class: 'chat-form' }, input, sendBtn);
  inputBody.append(form);

  const history = [];
  let historyIndex = -1;

  async function send() {
    const text = input.value.trim();
    if (!text) return;
    sendBtn.disabled = true;
    try {
      await socket.request('chat:send', { text });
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
  input.addEventListener('input', autosize);
  input.addEventListener('keydown', (ev) => {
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
      await socket.request('chat:send', { text });
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    }
  });
}
