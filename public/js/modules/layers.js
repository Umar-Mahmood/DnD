// Layers & hidden tokens (F-007).
//
// Everyone: draw order by layer (Map < Objects < Tokens < GM), locked layers are
// click-through, and tokens revealed to a player fade in with a golden shimmer.
// GM: a Layers tab (active layer for new tokens, locks, per-token layer/hide/
// reveal, list of concealed tokens) and concealed tokens drawn translucent with
// a dashed rim and a badge.
//
// Players never receive GM-layer or hidden tokens: the server filters them.
// This module only shapes how tokens look and behave on the board via the
// tokens module's hooks (ctx.state.tokenView, ctx.state.tokenDefaults).

const LAYERS = [
  { id: 'map', label: 'Map', icon: '▦', hint: 'Under everything: doors, furniture, terrain' },
  { id: 'objects', label: 'Objects', icon: '◇', hint: 'Loot, traps, markers' },
  { id: 'tokens', label: 'Tokens', icon: '◉', hint: 'Creatures and characters' },
  { id: 'gm', label: 'GM', icon: '◐', hint: 'Only you see these: stage ambushes and notes' },
];
const RANK = { map: 0, objects: 1, tokens: 2, gm: 3 };
const LABEL = Object.fromEntries(LAYERS.map((l) => [l.id, l.label]));
const REVEAL_MS = 1100;
const GM_ALPHA = 0.45;

export function init(ctx) {
  const { el, ui, socket, bus, board } = ctx;
  ui.stylesheet('/css/modules/layers.css');

  const isGM = ctx.isGM();
  const tokens = () => ctx.state.tokens ?? new Map();
  const activeMapId = () => ctx.state.map?.active?.id ?? null;
  const layerOf = (t) => (t.layer in RANK ? t.layer : 'tokens');
  const concealed = (t) => t.hidden === true || t.layer === 'gm';
  const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

  let locked = { map: false, objects: false, tokens: false, gm: false };
  const revealAt = new Map(); // tokenId -> performance.now() of the reveal cue
  let selectedId = null;
  let render = () => {}; // the GM panel replaces this below

  const storeKey = `rollhaven:layer:${ctx.room.code}`;
  let activeLayer = (() => {
    try {
      const v = JSON.parse(localStorage.getItem(storeKey));
      return v in RANK ? v : 'tokens';
    } catch {
      return 'tokens';
    }
  })();

  // ------------------------------------------------------------ token hooks
  const revealProgress = (id) => {
    const t0 = revealAt.get(id);
    if (t0 === undefined) return 1;
    const p = (performance.now() - t0) / REVEAL_MS;
    if (p >= 1) {
      revealAt.delete(id);
      return 1;
    }
    return Math.max(0, p);
  };
  const ease = (p) => 1 - (1 - p) ** 3;

  ctx.state.tokenView = {
    rank: (t) => RANK[layerOf(t)],
    locked: (t) => !!locked[layerOf(t)],
    alpha(t) {
      const base = isGM && concealed(t) ? GM_ALPHA : 1;
      return base * ease(revealProgress(t.id));
    },
    animating: (t) => revealAt.has(t.id),
  };
  if (isGM) ctx.state.tokenDefaults = () => ({ layer: activeLayer });

  function cueReveal(ids) {
    if (reducedMotion()) return;
    const now = performance.now();
    for (const id of ids) revealAt.set(id, now);
    board.requestRender();
  }

  socket.on('layers:revealed', ({ ids }) => {
    if (Array.isArray(ids)) cueReveal(ids.filter((id) => typeof id === 'string'));
  });
  socket.on('layers:state', (s) => {
    locked = { ...locked, ...(s?.locked ?? {}) };
    board.requestRender();
    render();
  });

  // ----------------------------------------------------------- board overlay
  board.addLayer({
    id: 'layers',
    z: 21, // just above tokens (20), below HP bars (25)
    cache: 'tokens', // F-040: drawn into the board's cached 'tokens' band
    deps: ['tokens'], // follows token positions
    draw(g, b) {
      const grid = ctx.state.map?.grid?.size ?? 70;
      const px = 1 / b.view.scale;
      let again = false;
      for (const t of tokens().values()) {
        if (t.mapId !== activeMapId()) continue;
        const r = (t.size * grid) / 2;
        const x = t._vx ?? t.x;
        const y = t._vy ?? t.y;

        if (isGM && concealed(t)) drawConcealed(g, x, y, r, px, t);

        if (revealAt.has(t.id)) {
          const p = revealProgress(t.id);
          if (p < 1) {
            again = true;
            drawShimmer(g, x, y, r, px, p);
          }
        }
      }
      if (again) b.requestRender('layers');
    },
  });

  function drawConcealed(g, x, y, r, px, t) {
    g.save();
    g.setLineDash([6 * px, 4 * px]);
    g.lineWidth = 2 * px;
    g.strokeStyle = t.layer === 'gm' ? 'rgba(160,170,255,0.9)' : 'rgba(243,215,122,0.85)';
    g.beginPath();
    g.arc(x, y, r * 0.9 + 3 * px, 0, Math.PI * 2);
    g.stroke();
    g.setLineDash([]);
    // Badge at the top-right of the token.
    const br = 8 * px;
    const bx = x + r * 0.68;
    const by = y - r * 0.68;
    g.beginPath();
    g.arc(bx, by, br, 0, Math.PI * 2);
    g.fillStyle = t.layer === 'gm' ? '#2c2f5c' : '#3a2c12';
    g.fill();
    g.lineWidth = 1.5 * px;
    g.strokeStyle = t.layer === 'gm' ? '#a9b1ff' : '#f3d77a';
    g.stroke();
    g.fillStyle = '#ece1c8';
    g.font = `700 ${10 * px}px system-ui, sans-serif`;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(t.layer === 'gm' ? 'G' : 'H', bx, by + 0.5 * px);
    g.restore();
  }

  function drawShimmer(g, x, y, r, px, p) {
    const fade = 1 - p;
    g.save();
    // Expanding golden ring.
    g.beginPath();
    g.arc(x, y, r * (0.9 + p * 0.9), 0, Math.PI * 2);
    g.lineWidth = (3 + 4 * fade) * px;
    g.strokeStyle = `rgba(243,215,122,${0.8 * fade})`;
    g.shadowColor = 'rgba(243,215,122,0.8)';
    g.shadowBlur = 16 * px;
    g.stroke();
    // Motes spiralling outwards.
    g.shadowBlur = 0;
    for (let i = 0; i < 10; i++) {
      const a = (i / 10) * Math.PI * 2 + p * 2.4;
      const d = r * (0.5 + p * 1.1);
      g.beginPath();
      g.arc(x + Math.cos(a) * d, y + Math.sin(a) * d, (2.5 * fade + 0.5) * px, 0, Math.PI * 2);
      g.fillStyle = `rgba(255,236,170,${fade})`;
      g.fill();
    }
    g.restore();
  }

  // Forget cues for tokens that left.
  socket.on('token:removed', ({ id }) => revealAt.delete(id));

  if (!isGM) return; // everything below is the GM's panel

  // ------------------------------------------------------------------- GM UI
  ui.tab('layers', { label: 'Layers', order: 25, icon: '☰' });
  const layersBody = ui.section('layers', { id: 'stack', order: 10, title: 'Layers' });
  const selBody = ui.section('layers', { id: 'selected', order: 20, title: 'Selected token' });
  const hiddenBody = ui.section('layers', { id: 'concealed', order: 30, title: 'Hidden from players' });

  const stack = el('ul', { class: 'list layer-stack', role: 'radiogroup', 'aria-label': 'Active layer for new tokens' });
  layersBody.append(
    stack,
    el('p', { class: 'hint', text: 'New tokens go on the active layer. Locked layers can’t be dragged and clicks pass through them; pick their tokens from the lists instead.' })
  );
  const selWrap = el('div', { class: 'layer-selected' });
  selBody.append(selWrap);
  const hiddenList = el('ul', { class: 'list layer-hidden-list' });
  const revealAllBtn = el('button', { class: 'btn btn-primary btn-sm', type: 'button', text: 'Reveal all', onclick: () => reveal(onMap().filter(concealed)) });
  hiddenBody.append(hiddenList, el('div', { class: 'layer-actions' }, revealAllBtn));

  const onMap = () => [...tokens().values()].filter((t) => t.mapId === activeMapId());

  async function call(event, data) {
    try {
      return await socket.request(event, data);
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
      return null;
    }
  }

  async function setLayer(list, layer) {
    if (!list.length) return;
    const res = await call('layers:set', { ids: list.map((t) => t.id), layer });
    if (res && layer === 'gm') ui.toast(list.length === 1 ? `${list[0].name} moved to the GM layer` : `${list.length} tokens moved to the GM layer`);
  }

  async function setHidden(list, hidden) {
    if (!list.length) return;
    const res = await call('layers:hide', { ids: list.map((t) => t.id), hidden });
    if (res && !hidden) cueReveal(list.map((t) => t.id));
  }

  async function reveal(list) {
    if (!list.length) return;
    const res = await call('layers:reveal', { ids: list.map((t) => t.id) });
    if (res) {
      cueReveal(list.map((t) => t.id));
      ui.toast(list.length === 1 ? `${list[0].name} revealed` : `${list.length} tokens revealed`, { type: 'success' });
    }
  }

  function setActive(layer) {
    activeLayer = layer;
    try {
      localStorage.setItem(storeKey, JSON.stringify(layer));
    } catch {
      /* private mode: not remembered */
    }
    render();
  }

  render = () => {
    renderStack();
    renderSelected();
    renderHidden();
  };

  function renderStack() {
    ui.clear(stack);
    const counts = Object.fromEntries(LAYERS.map((l) => [l.id, 0]));
    for (const t of onMap()) counts[layerOf(t)]++;
    for (const l of LAYERS) {
      const active = l.id === activeLayer;
      const isLocked = !!locked[l.id];
      stack.append(
        el(
          'li',
          // F-023: the radio is the button inside the row (a radio must not contain the lock button).
          { class: `row layer-row layer-${l.id}${active ? ' active' : ''}${isLocked ? ' locked' : ''}`, role: 'none', onclick: (ev) => !ev.target.closest('button') && setActive(l.id) },
          el(
            'button',
            {
              type: 'button',
              class: 'layer-pick',
              role: 'radio',
              tabindex: active ? '0' : '-1',
              'aria-checked': active ? 'true' : 'false',
              title: `Place new tokens on the ${l.label} layer`,
              onclick: () => setActive(l.id),
              onkeydown: (ev) => {
                const i = LAYERS.findIndex((x) => x.id === activeLayer);
                if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
                  ev.preventDefault();
                  const next = LAYERS[(i + (ev.key === 'ArrowDown' ? 1 : LAYERS.length - 1)) % LAYERS.length];
                  setActive(next.id);
                  stack.querySelector('[aria-checked="true"]')?.focus();
                }
              },
            },
            el('span', { class: 'layer-icon', 'aria-hidden': 'true', text: l.icon }),
            el('span', { class: 'row-main' }, el('span', { class: 'layer-name', text: l.label }), el('small', { class: 'layer-hint', text: l.hint })),
            el('span', { class: 'layer-count', title: 'Tokens on this map', text: String(counts[l.id]) })
          ),
          el('button', {
            class: `btn btn-ghost btn-sm btn-icon layer-lock${isLocked ? ' is-on' : ''}`,
            type: 'button',
            title: isLocked ? `Unlock the ${l.label} layer` : `Lock the ${l.label} layer`,
            'aria-label': isLocked ? `Unlock the ${l.label} layer` : `Lock the ${l.label} layer`,
            'aria-pressed': isLocked ? 'true' : 'false',
            text: isLocked ? '🔒︎' : '🔓︎',
            onclick: () => call('layers:lock', { layer: l.id, locked: !isLocked }),
          })
        )
      );
    }
  }

  function renderSelected() {
    ui.clear(selWrap);
    const t = selectedId ? tokens().get(selectedId) : null;
    if (!t) {
      selWrap.append(el('p', { class: 'empty-note', text: 'Select a token on the map or in a list to change its layer or hide it.' }));
      return;
    }
    const current = layerOf(t);
    selWrap.append(
      el(
        'div',
        { class: 'layer-sel-head' },
        t.image ? el('img', { class: 'token-swatch', src: t.image, alt: '' }) : el('span', { class: 'token-swatch', style: { background: t.color } }),
        el('span', { class: 'layer-sel-name', text: t.name }),
        concealed(t) ? el('span', { class: `layer-badge ${t.layer === 'gm' ? 'is-gm' : 'is-hidden'}`, text: t.layer === 'gm' ? 'GM layer' : 'Hidden' }) : el('span', { class: 'layer-badge is-visible', text: 'Visible' })
      ),
      el(
        'div',
        { class: 'layer-seg', role: 'group', 'aria-label': 'Move to layer' },
        LAYERS.map((l) =>
          el('button', {
            class: `btn btn-sm${l.id === current ? ' is-on' : ''}`,
            type: 'button',
            'aria-pressed': l.id === current ? 'true' : 'false',
            title: `Move to the ${l.label} layer`,
            text: l.label,
            onclick: () => l.id !== current && setLayer([t], l.id),
          })
        )
      ),
      el(
        'div',
        { class: 'layer-actions' },
        el('label', { class: 'layer-toggle' }, el('input', { type: 'checkbox', checked: t.hidden === true, onchange: (ev) => setHidden([t], ev.target.checked) }), ' Hidden from players'),
        concealed(t) ? el('button', { class: 'btn btn-primary btn-sm', type: 'button', text: '✦ Reveal', title: 'Un-hide (and lift off the GM layer) with a reveal effect', onclick: () => reveal([t]) }) : null
      )
    );
  }

  function renderHidden() {
    ui.clear(hiddenList);
    const list = onMap()
      .filter(concealed)
      .sort((a, b) => a.name.localeCompare(b.name));
    revealAllBtn.disabled = !list.length;
    if (!list.length) {
      hiddenList.append(el('li', { class: 'empty-note', text: 'Nothing hidden on this map.' }));
      return;
    }
    for (const t of list) {
      hiddenList.append(
        el(
          'li',
          {
            class: `row layer-hidden-row${t.id === selectedId ? ' active' : ''}`,
            onclick: (ev) => {
              if (ev.target.closest('button')) return;
              selectToken(t.id);
              board.centerOn(t.x, t.y);
            },
          },
          t.image ? el('img', { class: 'token-swatch', src: t.image, alt: '' }) : el('span', { class: 'token-swatch', style: { background: t.color } }),
          el('span', { class: 'row-main' }, el('span', { class: 'token-name', text: t.name }), el('small', { class: 'layer-hint', text: `${LABEL[layerOf(t)]} layer${t.hidden ? ' · hidden' : ''}` })),
          el('span', { class: 'row-actions' }, el('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: 'Reveal', 'aria-label': `Reveal ${t.name}`, onclick: () => reveal([t]) }))
        )
      );
    }
  }

  // Selection follows the tokens module (map clicks, its list); rows in our hidden
  // list select locally so locked-layer tokens stay reachable.
  function selectToken(id) {
    selectedId = id;
    render();
  }

  bus.on('token:selected', (t) => selectToken(t?.id ?? null));
  for (const ev of ['tokens:state', 'token:added', 'token:updated', 'token:removed']) {
    socket.on(ev, (d) => {
      if (ev === 'token:removed' && d?.id === selectedId) selectedId = null;
      render();
    });
  }
  bus.on('map:changed', render);
  render();
}
