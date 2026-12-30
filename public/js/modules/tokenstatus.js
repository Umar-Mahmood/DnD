// Token status: HP bars, SRD conditions and exhaustion drawn over tokens,
// edited from the Tokens tab (selected token) or by right-clicking a token.
// Server events: tokenstatus:state, tokenstatus:updated, tokenstatus:many { statuses }, tokenstatus:removed.
// Relies on the tokens module exposing its live map as ctx.state.tokens.

export const CONDITIONS = [
  { key: 'blinded', label: 'Blinded', abbr: 'Bl', color: '#5d6473', desc: 'Can’t see; fails sight checks. Attacks against it have advantage, its attacks have disadvantage.' },
  { key: 'charmed', label: 'Charmed', abbr: 'Ch', color: '#b8427a', desc: 'Can’t attack the charmer; the charmer has advantage on social checks against it.' },
  { key: 'deafened', label: 'Deafened', abbr: 'De', color: '#6e6a4c', desc: 'Can’t hear; fails hearing checks.' },
  { key: 'frightened', label: 'Frightened', abbr: 'Fr', color: '#7a3fa0', desc: 'Disadvantage on checks and attacks while the source is in sight; can’t move closer to it.' },
  { key: 'grappled', label: 'Grappled', abbr: 'Gr', color: '#8a5a2b', desc: 'Speed becomes 0.' },
  { key: 'incapacitated', label: 'Incapacitated', abbr: 'In', color: '#9a4a1f', desc: 'Can’t take actions or reactions.' },
  { key: 'invisible', label: 'Invisible', abbr: 'Iv', color: '#2f6f8f', desc: 'Can’t be seen without magic. Its attacks have advantage, attacks against it have disadvantage.' },
  { key: 'paralyzed', label: 'Paralyzed', abbr: 'Pa', color: '#7a6a12', desc: 'Incapacitated; can’t move or speak. Fails Str/Dex saves; hits within 5 ft are critical.' },
  { key: 'petrified', label: 'Petrified', abbr: 'Pe', color: '#625e58', desc: 'Turned to stone; incapacitated. Resistance to all damage.' },
  { key: 'poisoned', label: 'Poisoned', abbr: 'Po', color: '#2f6e2f', desc: 'Disadvantage on attack rolls and ability checks.' },
  { key: 'prone', label: 'Prone', abbr: 'Pr', color: '#8b6b3b', desc: 'Can only crawl; disadvantage on attacks. Melee attacks against it have advantage.' },
  { key: 'restrained', label: 'Restrained', abbr: 'Re', color: '#6b4a2b', desc: 'Speed 0; disadvantage on attacks and Dex saves. Attacks against it have advantage.' },
  { key: 'stunned', label: 'Stunned', abbr: 'St', color: '#8a5f12', desc: 'Incapacitated; can’t move. Fails Str/Dex saves. Attacks against it have advantage.' },
  { key: 'unconscious', label: 'Unconscious', abbr: 'Un', color: '#3d4278', desc: 'Incapacitated, prone and unaware; drops what it holds. Hits within 5 ft are critical.' },
];
const BY_KEY = new Map(CONDITIONS.map((c) => [c.key, c]));
const EXHAUSTION = [
  'No exhaustion',
  'Disadvantage on ability checks',
  'Speed halved',
  'Disadvantage on attack rolls and saving throws',
  'Hit point maximum halved',
  'Speed reduced to 0',
  'Death',
];
const VISIBILITY = [
  { value: 'gm', label: 'GM only' },
  { value: 'owner', label: 'Owner & GM' },
  { value: 'all', label: 'Everyone' },
];
const HP_LIMIT = 99999;

/** Parse the quick HP box: "-7" / "7" damage, "+5" heal, "=12" set. Returns null if invalid. */
export function parseQuick(text) {
  const m = /^\s*([+\-=]?)\s*(\d{1,5})\s*$/.exec(String(text ?? '').replace('−', '-'));
  if (!m) return null;
  const n = Number(m[2]);
  if (m[1] === '=') return { set: n };
  return { delta: m[1] === '+' ? n : -n };
}

export function init(ctx) {
  const { el, ui, socket, bus, board } = ctx;
  ui.stylesheet('/css/modules/tokenstatus.css');

  const statuses = new Map(); // tokenId -> view from server
  let selectedId = null;

  const tokens = () => ctx.state.tokens ?? new Map();
  const grid = () => ctx.state.map?.grid ?? { size: 70 };
  const activeMapId = () => ctx.state.map?.active?.id ?? null;
  const radius = (t) => (t.size * grid().size) / 2;
  const isOwner = (t) => !!t?.ownerId && t.ownerId === ctx.me?.id;
  const canEdit = (t) => !!t && (ctx.isGM() || isOwner(t));
  // Without a status the default visibility is "owner", so owners may start tracking HP.
  const canEditHp = (t) => !!t && (ctx.isGM() || (isOwner(t) && (!statuses.has(t.id) || statuses.get(t.id).hasHp)));

  async function send(event, data) {
    try {
      return await socket.request(event, data);
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
      return null;
    }
  }

  // ------------------------------------------------------------- drawing
  board.addLayer({
    id: 'tokenstatus',
    z: 25,
    cache: 'tokens', // F-040: drawn into the board's cached 'tokens' band
    deps: ['tokens'], // follows token positions
    draw(g, b) {
      const map = activeMapId();
      const v = b.visibleRect();
      const pad = 40 / b.view.scale; // bar + badges stick out of the token a little
      for (const t of tokens().values()) {
        if (t.mapId !== map) continue;
        const s = statuses.get(t.id);
        if (!s) continue;
        const r = radius(t) * 1.3 + pad;
        const x = t._vx ?? t.x;
        const y = t._vy ?? t.y;
        if (x + r < v.x || x - r > v.x + v.w || y + r < v.y || y - r > v.y + v.h) continue; // off screen (F-040)
        drawStatusCached(g, b, t, s);
      }
    },
  });

  // HP bars and badges for hundreds of tokens: render each distinct status
  // once per on-screen size into a board sprite and copy it (F-040).
  const SPRITE_MAX = 512;
  function drawStatusCached(g, b, t, s) {
    if (!b.sprite || b.zooming) return drawStatus(g, b, t, s); // every zoom frame is a new size: no point caching
    const m = g.getTransform();
    const dev = Math.hypot(m.a, m.b) || 1; // device px per world unit
    const r = radius(t);
    const px = 1 / b.view.scale;
    // Extent around the token centre (see drawStatus): bar above, badges right/left.
    const w = Math.max(r * 1.7, 34 * px);
    const h = Math.min(Math.max(r * 0.16, 6 * px), 14 * px);
    const br = Math.min(Math.max(r * 0.2, 7 * px), 12 * px);
    const step = br * 2.15;
    const perCol = Math.max(1, Math.floor((r * 2) / step));
    const n = s.conditions.length;
    const cols = Math.ceil(n / perCol);
    const rows = Math.min(n, perCol);
    const pad = 14 / dev; // shadow blur room
    const half = Math.max(w / 2 + px, r * 0.82 + Math.max(0, cols - 1) * step + br, r * 0.82 + br, r) + pad;
    const top = Math.max(r * 0.92 + h + 6 * px, r * 1.1) + pad;
    const bottom = Math.max(r * 1.1, -r * 0.7 + 2 * br + Math.max(0, rows - 1) * step) + pad;
    const sw = 2 * half * dev;
    const sh = (top + bottom) * dev;
    if (sw > SPRITE_MAX || sh > SPRITE_MAX) return drawStatus(g, b, t, s);
    const key = `tokenstatus|${t.size}|${Math.round(r * dev * 4)}|${Math.round(px * dev * 100)}|${s.hp}|${s.max}|${s.temp}|${s.hasHp ? 1 : 0}|${s.down ? 1 : 0}|${s.conditions.join(',')}|${s.exhaustion}`;
    const c = b.sprite(key, sw, sh, (sg) => {
      sg.setTransform(dev, 0, 0, dev, half * dev, top * dev);
      drawStatus(sg, b, { ...t, _vx: 0, _vy: 0 }, s);
    });
    const x = t._vx ?? t.x;
    const y = t._vy ?? t.y;
    g.drawImage(c, x - half, y - top, c.width / dev, c.height / dev);
  }

  function drawStatus(g, b, t, s) {
    const r = radius(t);
    const x = t._vx ?? t.x;
    const y = t._vy ?? t.y;
    const px = 1 / b.view.scale; // one screen pixel in world units

    if (s.down) {
      g.save();
      g.beginPath();
      g.arc(x, y, r * 0.92, 0, Math.PI * 2);
      g.fillStyle = 'rgba(12, 8, 6, 0.62)';
      g.fill();
      drawSkull(g, x, y, r * 1.1);
      g.restore();
    }

    if (s.hasHp && s.max > 0) {
      const w = Math.max(r * 1.7, 34 * px);
      const h = Math.min(Math.max(r * 0.16, 6 * px), 14 * px);
      const bx = x - w / 2;
      const by = y - r * 0.92 - h - 4 * px;
      const frac = Math.max(0, Math.min(1, s.hp / s.max));
      const tempFrac = Math.min(1 - frac, s.temp / s.max);
      g.save();
      roundRect(g, bx - px, by - px, w + 2 * px, h + 2 * px, (h + 2 * px) / 2);
      g.fillStyle = 'rgba(12, 9, 7, 0.88)';
      g.fill();
      g.save();
      roundRect(g, bx, by, w, h, h / 2);
      g.clip();
      g.fillStyle = '#2a1f18';
      g.fillRect(bx, by, w, h);
      const grad = g.createLinearGradient(0, by, 0, by + h);
      // F-023: colour-blind-safe palette when chosen (Table → Settings → Accessibility).
      const [hi, lo] = ctx.state.a11y?.hpColors?.(frac) ?? (frac > 0.5 ? ['#62c48c', '#2f7d52'] : frac > 0.25 ? ['#f0cf5a', '#b0841f'] : ['#e5585f', '#8e1d24']);
      grad.addColorStop(0, hi);
      grad.addColorStop(1, lo);
      g.fillStyle = grad;
      g.fillRect(bx, by, w * frac, h);
      if (s.temp > 0) {
        g.fillStyle = ctx.state.a11y?.tempColor?.() ?? '#7f8df0';
        g.fillRect(bx + w * frac, by, Math.max(w * tempFrac, 2 * px), h);
      }
      g.restore();
      g.lineWidth = px;
      g.strokeStyle = 'rgba(212, 169, 55, 0.55)';
      roundRect(g, bx, by, w, h, h / 2);
      g.stroke();
      // Numbers when the bar is tall enough on screen to read.
      if (h / px >= 10) {
        g.font = `700 ${h * 0.78}px system-ui, sans-serif`;
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        g.lineWidth = 2.5 * px;
        g.strokeStyle = 'rgba(0,0,0,0.85)';
        const label = `${s.hp}/${s.max}${s.temp ? ` +${s.temp}` : ''}`;
        g.strokeText(label, x, by + h / 2 + px * 0.5);
        g.fillStyle = '#fff8e6';
        g.fillText(label, x, by + h / 2 + px * 0.5);
      }
      g.restore();
    }

    // Condition badges down the right edge, exhaustion on the left.
    const br = Math.min(Math.max(r * 0.2, 7 * px), 12 * px);
    const step = br * 2.15;
    const perCol = Math.max(1, Math.floor((r * 2) / step));
    s.conditions.forEach((key, i) => {
      const c = BY_KEY.get(key);
      if (!c) return;
      const col = Math.floor(i / perCol);
      const row = i % perCol;
      badge(g, x + r * 0.82 + col * step, y - r * 0.7 + br + row * step, br, c.color, c.abbr, px);
    });
    if (s.exhaustion > 0) badge(g, x - r * 0.82, y - r * 0.7 + br, br, '#5a1e1e', `E${s.exhaustion}`, px);
  }

  function badge(g, cx, cy, br, color, text, px) {
    g.save();
    g.beginPath();
    g.arc(cx, cy, br, 0, Math.PI * 2);
    g.fillStyle = ctx.state.a11y?.conditionColor?.(color) ?? color;
    g.shadowColor = 'rgba(0,0,0,0.6)';
    g.shadowBlur = 4 * (board.pixelRatio || 1); // shadow sizes are in device px, not world units
    g.fill();
    g.shadowColor = 'transparent';
    g.lineWidth = Math.max(px, br * 0.14);
    g.strokeStyle = '#e2c46a';
    g.stroke();
    g.fillStyle = '#fff8e6';
    g.font = `700 ${br * 0.95}px system-ui, sans-serif`;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(text, cx, cy + br * 0.06);
    g.restore();
  }

  function drawSkull(g, cx, cy, s) {
    const bone = '#e9dcbc';
    g.save();
    g.shadowColor = 'rgba(0,0,0,0.7)';
    g.shadowBlur = s * 0.08;
    g.fillStyle = bone;
    // Cranium and jaw
    g.beginPath();
    g.arc(cx, cy - s * 0.07, s * 0.3, 0, Math.PI * 2);
    g.fill();
    roundRect(g, cx - s * 0.17, cy + s * 0.08, s * 0.34, s * 0.2, s * 0.05);
    g.fill();
    g.shadowColor = 'transparent';
    // Eyes and nose
    g.fillStyle = '#1a120c';
    for (const dx of [-0.12, 0.12]) {
      g.beginPath();
      g.ellipse(cx + dx * s, cy - s * 0.05, s * 0.085, s * 0.095, 0, 0, Math.PI * 2);
      g.fill();
    }
    g.beginPath();
    g.moveTo(cx, cy + s * 0.04);
    g.lineTo(cx - s * 0.04, cy + s * 0.12);
    g.lineTo(cx + s * 0.04, cy + s * 0.12);
    g.closePath();
    g.fill();
    // Teeth
    g.strokeStyle = '#1a120c';
    g.lineWidth = s * 0.022;
    for (const dx of [-0.08, 0, 0.08]) {
      g.beginPath();
      g.moveTo(cx + dx * s, cy + s * 0.17);
      g.lineTo(cx + dx * s, cy + s * 0.27);
      g.stroke();
    }
    g.restore();
  }

  function roundRect(g, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    g.beginPath();
    g.moveTo(x + r, y);
    g.arcTo(x + w, y, x + w, y + h, r);
    g.arcTo(x + w, y + h, x, y + h, r);
    g.arcTo(x, y + h, x, y, r);
    g.arcTo(x, y, x + w, y, r);
    g.closePath();
  }

  // -------------------------------------------------------------- editor
  /**
   * Status editor for one token. Built once and refreshed in place so live
   * updates from others never steal focus from a field being typed in.
   */
  function createEditor(tokenId, { compact = false, onClose } = {}) {
    const title = el('span', { class: 'ts-title' });
    const readout = el('span', { class: 'ts-readout' });
    const barFill = el('span', { class: 'ts-bar-fill' });
    const barTemp = el('span', { class: 'ts-bar-temp' });
    const bar = el('div', { class: 'ts-bar', role: 'meter', 'aria-label': 'Hit points', 'aria-valuemin': '0' }, barFill, barTemp);
    const hiddenNote = el('p', { class: 'hint ts-hidden-note', text: 'Hit points are hidden from you.' });

    const quick = el('input', {
      class: 'ts-quick',
      autocomplete: 'off',
      maxlength: 7,
      placeholder: '−7 · +5 · =12',
      'aria-label': 'Damage or heal amount',
      onkeydown: (ev) => {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          applyQuick(null);
        } else if (ev.key === 'Escape' && onClose) onClose();
      },
    });
    const dmgBtn = el('button', { class: 'btn btn-danger btn-sm', type: 'button', text: 'Damage', onclick: () => applyQuick(-1) });
    const healBtn = el('button', { class: 'btn btn-secondary btn-sm ts-heal', type: 'button', text: 'Heal', onclick: () => applyQuick(1) });

    async function applyQuick(sign) {
      const parsed = parseQuick(quick.value);
      if (!parsed) {
        quick.classList.add('invalid');
        quick.focus();
        return;
      }
      quick.classList.remove('invalid');
      let res;
      if ('set' in parsed) res = await send('tokenstatus:set', { id: tokenId, hp: parsed.set });
      else {
        const amount = Math.abs(parsed.delta);
        const delta = sign === null ? parsed.delta : sign * amount;
        res = await send('tokenstatus:adjust', { id: tokenId, delta });
      }
      if (res) quick.value = '';
    }

    const numberField = (label, key) => {
      const input = el('input', {
        type: 'number',
        min: 0,
        max: HP_LIMIT,
        step: 1,
        class: 'ts-num',
        'aria-label': label,
        onchange: async () => {
          const n = Math.round(Number(input.value));
          if (input.value === '' || !Number.isFinite(n) || n < 0) {
            refresh();
            return;
          }
          await send('tokenstatus:set', { id: tokenId, [key]: Math.min(n, HP_LIMIT) });
        },
        onkeydown: (ev) => {
          if (ev.key === 'Enter') input.blur();
        },
      });
      return { input, node: el('label', { class: 'ts-numfield' }, el('span', { class: 'field-label', text: label }), input) };
    };
    const hpF = numberField('Current', 'hp');
    const maxF = numberField('Max', 'max');
    const tempF = numberField('Temp', 'temp');

    const showSelect = el(
      'select',
      { class: 'ts-show', 'aria-label': 'Who sees the HP bar', onchange: () => send('tokenstatus:set', { id: tokenId, show: showSelect.value }) },
      VISIBILITY.map((v) => el('option', { value: v.value, text: v.label }))
    );

    const hpEdit = el(
      'div',
      { class: 'ts-hp-edit' },
      el('div', { class: 'ts-quick-row' }, quick, dmgBtn, healBtn),
      el('div', { class: 'ts-nums' }, hpF.node, maxF.node, tempF.node),
      ctx.isGM() ? el('label', { class: 'ts-show-row' }, el('span', { class: 'field-label', text: 'HP bar visible to' }), showSelect) : null
    );

    const condButtons = new Map();
    const condGrid = el(
      'div',
      { class: 'ts-conds', role: 'group', 'aria-label': 'Conditions' },
      CONDITIONS.map((c) => {
        const btn = el(
          'button',
          {
            type: 'button',
            class: 'ts-cond',
            dataset: { condition: c.key }, // F-028: rulesref shows the SRD text on hover
            title: `${c.label}: ${c.desc}`,
            'aria-pressed': 'false',
            onclick: () => send('tokenstatus:condition', { id: tokenId, condition: c.key, on: btn.getAttribute('aria-pressed') !== 'true' }),
          },
          el('span', { class: 'ts-badge', style: { background: c.color }, text: c.abbr, 'aria-hidden': 'true' }),
          el('span', { class: 'ts-cond-label', text: c.label })
        );
        condButtons.set(c.key, btn);
        return btn;
      })
    );

    const exhValue = el('span', { class: 'ts-exh-value' });
    const exhDesc = el('small', { class: 'hint ts-exh-desc' });
    const exhMinus = el('button', { class: 'btn btn-ghost btn-sm btn-icon', type: 'button', text: '−', 'aria-label': 'Decrease exhaustion', onclick: () => stepExhaustion(-1) });
    const exhPlus = el('button', { class: 'btn btn-ghost btn-sm btn-icon', type: 'button', text: '+', 'aria-label': 'Increase exhaustion', onclick: () => stepExhaustion(1) });
    function stepExhaustion(d) {
      const cur = statuses.get(tokenId)?.exhaustion ?? 0;
      const next = Math.max(0, Math.min(6, cur + d));
      if (next !== cur) send('tokenstatus:set', { id: tokenId, exhaustion: next });
    }
    const exhRow = el(
      'div',
      { class: 'ts-exh' },
      el('span', { class: 'field-label', text: 'Exhaustion' }),
      el('span', { class: 'ts-stepper' }, exhMinus, exhValue, exhPlus),
      exhDesc
    );

    const clearBtn = ctx.isGM()
      ? el('button', {
          class: 'btn btn-ghost btn-sm ts-clear',
          type: 'button',
          text: 'Clear status',
          onclick: () => send('tokenstatus:clear', { id: tokenId }),
        })
      : null;

    const root = el(
      'div',
      { class: `ts-editor${compact ? ' compact' : ''}` },
      el(
        'div',
        { class: 'ts-head' },
        title,
        readout,
        onClose ? el('button', { class: 'btn btn-ghost btn-sm btn-icon ts-close', type: 'button', text: '✕', 'aria-label': 'Close', onclick: onClose }) : null
      ),
      bar,
      hiddenNote,
      hpEdit,
      el('div', { class: 'ts-sub' }, el('span', { class: 'field-label', text: 'Conditions' })),
      condGrid,
      exhRow,
      clearBtn
    );

    function refresh() {
      const t = tokens().get(tokenId);
      if (!t) return;
      const s = statuses.get(tokenId);
      const editable = canEdit(t);
      const hpEditable = canEditHp(t);
      const seesHp = ctx.isGM() || !s || s.hasHp;
      title.textContent = t.name;

      const hp = s?.hp ?? 0;
      const max = s?.max ?? 0;
      const temp = s?.temp ?? 0;
      root.classList.toggle('is-down', !!s?.down);
      if (seesHp && s?.hasHp && max > 0) {
        readout.textContent = `${hp} / ${max}${temp ? ` (+${temp})` : ''}`;
        const frac = Math.max(0, Math.min(1, hp / max));
        barFill.style.width = `${frac * 100}%`;
        barTemp.style.width = `${Math.min(1 - frac, temp / max) * 100}%`;
        bar.dataset.level = frac > 0.5 ? 'high' : frac > 0.25 ? 'mid' : 'low';
        bar.setAttribute('aria-valuenow', String(hp));
        bar.setAttribute('aria-valuemax', String(max));
        bar.hidden = false;
      } else {
        readout.textContent = s?.down ? 'Down' : seesHp ? 'No HP set' : '';
        bar.hidden = true;
      }
      hiddenNote.hidden = seesHp;
      hpEdit.hidden = !hpEditable;

      for (const [input, val] of [[hpF.input, hp], [maxF.input, max], [tempF.input, temp]]) {
        if (document.activeElement !== input) input.value = String(val);
      }
      if (document.activeElement !== showSelect) showSelect.value = s?.show ?? 'owner';

      const active = new Set(s?.conditions ?? []);
      for (const [key, btn] of condButtons) {
        btn.setAttribute('aria-pressed', String(active.has(key)));
        btn.disabled = !editable;
      }
      const exh = s?.exhaustion ?? 0;
      exhValue.textContent = String(exh);
      exhDesc.textContent = exh ? `Level ${exh}: ${EXHAUSTION[exh]}` : EXHAUSTION[0];
      exhMinus.disabled = !editable || exh <= 0;
      exhPlus.disabled = !editable || exh >= 6;
      exhMinus.hidden = exhPlus.hidden = !editable;
      if (clearBtn) clearBtn.disabled = !s;
    }

    refresh();
    return { root, refresh, tokenId, focusQuick: () => !hpEdit.hidden && quick.focus() };
  }

  // ------------------------------------------------------ panel section
  const section = ui.section('tokens', { id: 'status', order: 15, title: 'Token status' });
  const emptyNote = el('p', { class: 'hint ts-empty', text: 'Select a token to track its hit points and conditions. Right-click a token on the map for quick edits.' });
  section.append(emptyNote);
  let panelEditor = null;

  function renderPanel() {
    const t = selectedId ? tokens().get(selectedId) : null;
    if (!t) {
      panelEditor?.root.remove();
      panelEditor = null;
      emptyNote.hidden = false;
      return;
    }
    emptyNote.hidden = true;
    if (panelEditor?.tokenId !== t.id) {
      panelEditor?.root.remove();
      panelEditor = createEditor(t.id);
      section.append(panelEditor.root);
    } else panelEditor.refresh();
  }

  // ------------------------------------------------- right-click popover
  const boardHost = board.canvas.parentElement;
  let popover = null; // { node, editor }

  function closePopover() {
    if (!popover) return;
    popover.node.remove();
    popover = null;
  }

  function openPopover(t, sx, sy) {
    closePopover();
    const editor = createEditor(t.id, { compact: true, onClose: closePopover });
    const node = el('div', { class: 'ts-popover', role: 'dialog', 'aria-label': `Status of ${t.name}`, 'data-no-board-keys': true }, editor.root);
    boardHost.append(node);
    bus.emit('tokenstatus:popover', { node, tokenId: t.id }); // other modules may add to it (sheetlink: roll menu)
    const hostRect = boardHost.getBoundingClientRect();
    const w = node.offsetWidth;
    const h = node.offsetHeight;
    node.style.left = `${Math.max(8, Math.min(sx + 12, hostRect.width - w - 8))}px`;
    node.style.top = `${Math.max(8, Math.min(sy - 20, hostRect.height - h - 8))}px`;
    popover = { node, editor };
    editor.focusQuick();
  }

  board.canvas.addEventListener('contextmenu', (ev) => {
    const rect = board.canvas.getBoundingClientRect();
    const sx = ev.clientX - rect.left;
    const sy = ev.clientY - rect.top;
    const w = board.toWorld(sx, sy);
    const map = activeMapId();
    const hit = [...tokens().values()]
      .filter((t) => t.mapId === map)
      .sort((a, b) => a.size - b.size) // smallest on top wins
      .find((t) => Math.hypot(w.x - (t._vx ?? t.x), w.y - (t._vy ?? t.y)) <= radius(t));
    if (!hit) {
      closePopover();
      return;
    }
    ev.preventDefault();
    // Read-only popovers are only useful when there is something to read.
    if (!canEdit(hit) && !statuses.has(hit.id)) return;
    openPopover(hit, sx, sy);
  });

  document.addEventListener('pointerdown', (ev) => {
    if (popover && !popover.node.contains(ev.target) && ev.button !== 2) closePopover();
  });
  window.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && popover) closePopover();
  });

  // ---------------------------------------------------------------- sync
  function refreshAll(tokenId) {
    if (!tokenId || panelEditor?.tokenId === tokenId) renderPanel();
    if (popover && (!tokenId || popover.editor.tokenId === tokenId)) {
      if (tokens().has(popover.editor.tokenId)) popover.editor.refresh();
      else closePopover();
    }
    board.requestRender();
  }

  socket.on('tokenstatus:state', ({ statuses: list }) => {
    statuses.clear();
    for (const s of list) statuses.set(s.id, s);
    refreshAll(null);
  });
  socket.on('tokenstatus:updated', (s) => {
    statuses.set(s.id, s);
    refreshAll(s.id);
    bus.emit('tokenstatus:changed', s);
  });
  // Batched: several tokens came into view at once (fog reveal, scene change).
  socket.on('tokenstatus:many', ({ statuses: list = [] } = {}) => {
    for (const s of list) {
      statuses.set(s.id, s);
      bus.emit('tokenstatus:changed', s);
    }
    refreshAll(null);
  });
  socket.on('tokenstatus:removed', ({ id }) => {
    statuses.delete(id);
    refreshAll(id);
    bus.emit('tokenstatus:changed', { id, removed: true });
  });
  // The tokens module handles these first (it loads earlier), so ctx.state.tokens is current.
  socket.on('token:removed', ({ id }) => {
    statuses.delete(id);
    if (selectedId === id) selectedId = null;
    refreshAll(id);
  });
  socket.on('token:updated', (t) => refreshAll(t.id));
  socket.on('tokens:state', () => refreshAll(null));
  bus.on('token:selected', (t) => {
    selectedId = t?.id ?? null;
    renderPanel();
  });
  bus.on('map:changed', () => {
    closePopover();
    board.requestRender();
  });

  /** For other client modules: read a token's status as this player sees it. */
  ctx.state.tokenStatus = { get: (id) => statuses.get(id) ?? null, conditions: CONDITIONS };
}
