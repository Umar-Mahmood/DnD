// Dice tray: quick-roll buttons, advantage/disadvantage, modifier and a
// custom expression box. All rolls happen on the server ('dice:roll') and
// show up in chat, for everyone or privately per the roll-visibility selector.

const DICE = [4, 6, 8, 10, 12, 20, 100];

export function init(ctx) {
  const { el, ui, socket, bus } = ctx;
  ui.stylesheet('/css/modules/dice.css');
  const body = ui.section('chat', { id: 'dice', order: 20 });

  let mode = 'normal'; // normal | adv | dis
  const modInput = el('input', { class: 'dice-mod', type: 'number', min: -99, max: 99, step: 1, value: '0', 'aria-label': 'Modifier', title: 'Modifier' });
  const exprInput = el('input', { class: 'dice-expr', maxlength: 120, placeholder: 'e.g. 2d20kh1+5, 4d6dl1, 8d6', 'aria-label': 'Dice expression', spellcheck: 'false' });

  async function roll(expression, label = '') {
    try {
      // Visibility comes from the selector in the chat box (chat module).
      await socket.request('dice:roll', { expression, label, visibility: ctx.state.rollVisibility ?? 'public' });
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    }
  }

  function modifier() {
    const n = Math.trunc(Number(modInput.value) || 0);
    return n === 0 ? '' : n > 0 ? `+${n}` : `${n}`;
  }

  function quick(sides) {
    let expr = `1d${sides}`;
    let label = `d${sides}`;
    if (sides === 20 && mode !== 'normal') {
      expr = mode === 'adv' ? '2d20kh1' : '2d20kl1';
      label = mode === 'adv' ? 'd20 with advantage' : 'd20 with disadvantage';
    }
    roll(expr + modifier(), label);
  }

  const modeButtons = ['normal', 'adv', 'dis'].map((m) =>
    el('button', {
      class: `btn btn-sm mode-btn${m === mode ? ' active' : ''}`,
      type: 'button',
      dataset: { mode: m },
      text: { normal: 'Normal', adv: 'Adv.', dis: 'Disadv.' }[m],
      title: { normal: 'Roll one d20', adv: 'd20 with advantage (2d20, keep highest)', dis: 'd20 with disadvantage (2d20, keep lowest)' }[m],
      'aria-pressed': String(m === mode),
      onclick: () => {
        mode = m;
        for (const b of modeButtons) {
          const on = b.dataset.mode === m;
          b.classList.toggle('active', on);
          b.setAttribute('aria-pressed', String(on));
        }
      },
    })
  );

  const tray = el(
    'div',
    { class: 'dice-tray' },
    DICE.map((s) =>
      el('button', { class: `die-btn die-${s}`, type: 'button', title: `Roll d${s}`, onclick: () => quick(s) }, el('span', { class: 'die-shape', 'aria-hidden': 'true' }), el('span', { class: 'die-label', text: s === 100 ? 'd%' : `d${s}` }))
    )
  );

  // Shows where tray rolls go when they are not public.
  const VIS_TAG = { gm: '♔ GM', self: '◐ Self', blind: '◌ Blind' };
  const visTag = el('span', { class: 'dice-vis', title: 'Roll visibility (change it below, above the chat box)' });
  const showVis = (v) => {
    visTag.textContent = VIS_TAG[v] ?? '';
    visTag.hidden = !VIS_TAG[v];
    body.dataset.vis = v ?? 'public';
  };
  showVis(ctx.state.rollVisibility);
  bus.on('chat:visibility', showVis);

  const customForm = el(
    'form',
    {
      class: 'dice-custom',
      onsubmit: (ev) => {
        ev.preventDefault();
        const expr = exprInput.value.trim();
        if (!expr) return exprInput.focus();
        roll(expr);
      },
    },
    exprInput,
    visTag,
    el('button', { class: 'btn btn-secondary btn-sm', type: 'submit', text: 'Roll' })
  );

  body.append(
    el('div', { class: 'dice-row' }, el('div', { class: 'mode-group', role: 'group', 'aria-label': 'd20 mode' }, modeButtons), el('label', { class: 'mod-wrap' }, el('span', { text: 'Mod' }), modInput)),
    tray,
    customForm
  );
}
