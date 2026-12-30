// Initiative tracker: turn order, rounds, "whose turn is it" on the map.
// Server events: initiative:state (GM gets the full view, players a filtered one).
// Mirrors token positions from the tokens events (read-only) to highlight the
// active combatant on the board and pan the camera to it.

const FOLLOW_KEY = 'rollhaven:initiative:follow';

export function init(ctx) {
  const { el, ui, socket, bus, board } = ctx;
  ui.stylesheet('/css/modules/initiative.css');

  const isGM = ctx.isGM();
  let combat = { active: false, round: 0, turnId: null, entries: [] };
  const tokens = new Map(); // read-only mirror: id -> { id, name, color, image, x, y, size, ownerId, mapId }
  const picked = new Set(); // GM: token ids ticked in the "add combatants" picker
  const prefs = {
    get: () => {
      try {
        return localStorage.getItem(FOLLOW_KEY) !== 'off';
      } catch {
        return true;
      }
    },
    set: (on) => {
      try {
        localStorage.setItem(FOLLOW_KEY, on ? 'on' : 'off');
      } catch {
        /* storage disabled: the choice lasts for this page only */
      }
    },
  };
  let follow = prefs.get();
  let lastTurnKey = null;

  const activeMapId = () => ctx.state.map?.active?.id ?? null;
  const gridSize = () => ctx.state.map?.grid?.size ?? 70;
  const playerName = (id) => ctx.players.find((p) => p.id === id)?.name ?? null;
  const mine = (e) => !!e?.ownerId && e.ownerId === ctx.me?.id;
  const canControl = (e) => isGM || mine(e);
  const current = () => combat.entries.find((e) => e.id === combat.turnId) ?? null;
  const inCombat = (tokenId) => combat.entries.some((e) => e.tokenId === tokenId);
  // Live token data wins over the snapshot (renames, art changes).
  const display = (e) => {
    const t = tokens.get(e.tokenId);
    return { name: t?.name ?? e.name, color: t?.color ?? e.color, image: t?.image ?? e.image };
  };

  async function call(event, data) {
    try {
      return await socket.request(event, data);
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
      return null;
    }
  }

  // -------------------------------------------------------- token mirror
  socket.on('tokens:state', ({ tokens: list }) => {
    tokens.clear();
    for (const t of list) tokens.set(t.id, { ...t });
    refresh();
  });
  socket.on('token:added', (t) => {
    tokens.set(t.id, { ...t });
    renderPicker();
  });
  socket.on('token:updated', (t) => {
    tokens.set(t.id, { ...tokens.get(t.id), ...t });
    refresh();
  });
  socket.on('token:moved', ({ id, x, y }) => {
    const t = tokens.get(id);
    if (!t) return;
    t.x = x;
    t.y = y;
    if (current()?.tokenId === id) board.requestRender('initiative');
  });
  socket.on('token:removed', ({ id }) => {
    tokens.delete(id);
    picked.delete(id);
    // The server prunes the entry on its next change; hide it right away.
    combat.entries = combat.entries.filter((e) => e.tokenId !== id);
    refresh();
  });
  bus.on('map:changed', () => refresh());
  bus.on('room:presence', () => renderList());

  // GM: clicking a token on the map ticks it in the picker.
  bus.on('token:selected', (t) => {
    if (!isGM || !t || inCombat(t.id)) return;
    picked.add(t.id);
    renderPicker();
  });

  socket.on('initiative:state', (s) => {
    combat = s;
    for (const e of combat.entries) picked.delete(e.tokenId);
    refresh();
    maybeFollow();
  });

  function refresh() {
    renderList();
    renderPicker();
    renderBanner();
    board.requestRender();
  }

  function maybeFollow() {
    const turnKey = combat.active && combat.turnId ? `${combat.round}:${combat.turnId}` : null;
    if (turnKey === lastTurnKey) return;
    const first = lastTurnKey === null;
    lastTurnKey = turnKey;
    if (!turnKey || first || !follow) return; // never yank the camera on page load
    const t = tokens.get(current()?.tokenId);
    if (t && t.mapId === activeMapId()) board.centerOn(t.x, t.y);
  }

  // ------------------------------------------------------- board highlight
  board.addLayer({
    id: 'initiative',
    z: 15, // just under tokens (20): a halo around the active combatant
    cache: 'tokens', // F-040: drawn into the board's cached 'tokens' band
    deps: ['tokens'], // follows token positions
    draw(g, b) {
      if (!combat.active) return;
      const e = current();
      const t = e && tokens.get(e.tokenId);
      if (!t || t.mapId !== activeMapId()) return;
      const r = ((t.size ?? 1) * gridSize()) / 2;
      const s = b.view.scale;
      g.save();
      const glow = g.createRadialGradient(t.x, t.y, r * 0.6, t.x, t.y, r * 1.35);
      glow.addColorStop(0, 'rgba(243,215,122,0.45)');
      glow.addColorStop(1, 'rgba(243,215,122,0)');
      g.fillStyle = glow;
      g.beginPath();
      g.arc(t.x, t.y, r * 1.35, 0, Math.PI * 2);
      g.fill();
      g.beginPath();
      g.arc(t.x, t.y, r * 0.9 + 7 / s, 0, Math.PI * 2);
      g.lineWidth = 3 / s;
      g.setLineDash([10 / s, 6 / s]);
      g.strokeStyle = '#f3d77a';
      g.stroke();
      g.restore();
    },
  });

  // ------------------------------------------------------- turn banner
  const bannerName = el('span', { class: 'init-banner-name' });
  const bannerRound = el('span', { class: 'init-banner-round' });
  const bannerBtn = el('button', { class: 'btn btn-primary btn-sm', type: 'button', text: 'End turn', onclick: () => call('initiative:next') });
  const banner = el('div', { class: 'init-banner', role: 'status', 'aria-live': 'polite', hidden: true }, bannerRound, bannerName, bannerBtn);
  document.getElementById('board')?.append(banner);

  function renderBanner() {
    // Players on another scene than the fight get no banner (QA O4).
    banner.hidden = !combat.active || !!combat.elsewhere;
    if (banner.hidden) return;
    const e = current();
    bannerRound.textContent = `Round ${combat.round}`;
    if (!combat.turnId) bannerName.textContent = combat.hiddenTurn ? 'Enemy turn' : 'Rolling initiative…';
    else if (!e) bannerName.textContent = 'Turn in progress';
    else bannerName.textContent = mine(e) ? 'Your turn!' : `${display(e).name}'s turn`;
    banner.classList.toggle('is-mine', !!e && mine(e));
    bannerBtn.hidden = !(e && (mine(e) || isGM));
    bannerBtn.textContent = isGM && !mine(e) ? 'Next turn' : 'End turn';
  }

  // ------------------------------------------------------------- panel
  ui.tab('combat', { label: 'Combat', order: 15, icon: '⚔' });
  const trackerBody = ui.section('combat', { id: 'tracker', order: 10, title: 'Initiative' });

  const status = el('div', { class: 'init-status' });
  const controls = el('div', { class: 'init-controls' });
  const list = el('ol', { class: 'list init-list', 'aria-label': 'Initiative order' });
  const followBox = el('input', {
    type: 'checkbox',
    checked: follow,
    onchange: () => {
      follow = followBox.checked;
      prefs.set(follow);
    },
  });
  trackerBody.append(
    status,
    controls,
    list,
    el('label', { class: 'init-follow' }, followBox, ' Camera follows the active turn'),
    el('p', {
      class: 'hint init-help',
      text: isGM
        ? 'Drag rows (or Alt+↑/↓) to break ties. Players roll with the d20 button or /init in chat.'
        : 'Roll with the d20 button or type /init (e.g. /init +2) in chat.',
    })
  );

  function renderStatus() {
    ui.clear(status);
    if (!combat.active) {
      status.append(el('span', { class: 'init-idle', text: 'No combat in progress.' }));
      return;
    }
    status.append(
      el('span', { class: 'init-round' }, el('span', { class: 'init-round-label', text: 'Round' }), el('strong', { text: String(combat.round) })),
      el('span', { class: 'init-phase', text: combat.turnId || combat.hiddenTurn ? `${combat.entries.length} combatants` : 'Rolling initiative' })
    );
  }

  function renderControls() {
    ui.clear(controls);
    if (!combat.active) return;
    const e = current();
    if (isGM) {
      controls.append(
        el('button', { class: 'btn btn-sm', type: 'button', title: 'Previous turn', disabled: !combat.turnId, text: '◀ Prev', onclick: () => call('initiative:prev') }),
        el('button', {
          class: 'btn btn-primary btn-sm',
          type: 'button',
          disabled: !combat.entries.length,
          text: combat.turnId ? 'Next ▶' : 'Begin ▶',
          onclick: () => call('initiative:next'),
        }),
        el('button', {
          class: 'btn btn-secondary btn-sm',
          type: 'button',
          title: 'Roll for every GM-controlled combatant without initiative (secret)',
          disabled: !combat.entries.some((x) => x.init === null && (!x.ownerId || ctx.players.find((p) => p.id === x.ownerId)?.role === 'gm')),
          text: 'Roll NPCs',
          onclick: () => call('initiative:roll', {}),
        }),
        el('button', {
          class: 'btn btn-danger btn-sm',
          type: 'button',
          text: 'End combat',
          onclick: () => confirm('End combat and clear the initiative order?') && call('initiative:end'),
        })
      );
    } else {
      const own = combat.entries.filter(mine);
      if (own.length)
        controls.append(
          el('button', {
            class: 'btn btn-secondary btn-sm',
            type: 'button',
            text: own.some((x) => x.init === null) ? 'Roll initiative' : 'Re-roll initiative',
            onclick: () => call('initiative:roll', {}),
          })
        );
      if (e && mine(e)) controls.append(el('button', { class: 'btn btn-primary btn-sm', type: 'button', text: 'End my turn', onclick: () => call('initiative:next') }));
    }
  }

  // Keep focus in a number field across re-renders triggered by others.
  function focusKey() {
    const a = document.activeElement;
    return a && list.contains(a) && a.dataset.key ? a.dataset.key : null;
  }

  let dragId = null;

  function renderList() {
    renderStatus();
    renderControls();
    const keep = focusKey();
    ui.clear(list);
    if (!combat.active) return;
    if (!combat.entries.length) {
      list.append(el('li', { class: 'empty-note', text: isGM ? 'Add tokens below to fill the order.' : 'Waiting for the GM to add combatants.' }));
      return;
    }
    combat.entries.forEach((e, index) => list.append(renderRow(e, index)));
    if (keep) list.querySelector(`[data-key="${CSS.escape(keep)}"]`)?.focus();
  }

  function renderRow(e, index) {
    const d = display(e);
    const active = e.id === combat.turnId;
    const controllable = canControl(e);
    const owner = e.ownerId ? playerName(e.ownerId) : null;

    const initCell = controllable
      ? el('input', {
          class: 'init-value',
          type: 'number',
          min: -50,
          max: 100,
          step: 1,
          value: e.init ?? '',
          placeholder: '—',
          title: 'Initiative',
          'aria-label': `Initiative for ${d.name}`,
          dataset: { key: `${e.id}:init` },
          onchange: (ev) => call('initiative:set', { id: e.id, init: ev.target.value === '' ? null : Number(ev.target.value) }),
        })
      : el('span', { class: `init-value readonly${e.init === null ? ' unset' : ''}`, title: 'Initiative', text: e.init ?? '—' });

    const modCell =
      controllable && 'mod' in e
        ? el('input', {
            class: 'init-mod',
            type: 'number',
            min: -20,
            max: 30,
            step: 1,
            value: e.mod,
            title: 'Initiative bonus (DEX) — added to rolls and used to break ties',
            'aria-label': `Initiative bonus for ${d.name}`,
            dataset: { key: `${e.id}:mod` },
            onchange: (ev) => ev.target.value !== '' && call('initiative:set', { id: e.id, mod: Number(ev.target.value) }),
          })
        : null;

    const row = el(
      'li',
      {
        class: ['row', 'init-row', active && 'active', e.hidden && 'is-hidden', mine(e) && 'is-mine'].filter(Boolean).join(' '),
        dataset: { id: e.id },
        tabindex: 0,
        'aria-current': active ? 'true' : null,
        draggable: isGM ? 'true' : null,
        onclick: (ev) => {
          if (ev.target.closest('button, input')) return;
          const t = tokens.get(e.tokenId);
          if (t && t.mapId === activeMapId()) board.centerOn(t.x, t.y);
        },
        onkeydown: (ev) => {
          if (!isGM || !ev.altKey || (ev.key !== 'ArrowUp' && ev.key !== 'ArrowDown')) return;
          ev.preventDefault();
          const to = index + (ev.key === 'ArrowUp' ? -1 : 1);
          if (to < 0 || to >= combat.entries.length) return;
          call('initiative:move', { id: e.id, index: to }).then(() => list.querySelector(`[data-id="${CSS.escape(e.id)}"]`)?.focus());
        },
        ondragstart: (ev) => {
          dragId = e.id;
          ev.dataTransfer.effectAllowed = 'move';
          ev.dataTransfer.setData('text/plain', e.id);
          row.classList.add('dragging');
        },
        ondragend: () => {
          dragId = null;
          row.classList.remove('dragging');
          for (const n of list.querySelectorAll('.drop-before, .drop-after')) n.classList.remove('drop-before', 'drop-after');
        },
        ondragover: (ev) => {
          if (!dragId || dragId === e.id) return;
          ev.preventDefault();
          const after = ev.offsetY > row.offsetHeight / 2;
          row.classList.toggle('drop-after', after);
          row.classList.toggle('drop-before', !after);
        },
        ondragleave: () => row.classList.remove('drop-before', 'drop-after'),
        ondrop: (ev) => {
          ev.preventDefault();
          row.classList.remove('drop-before', 'drop-after');
          if (!dragId || dragId === e.id) return;
          const from = combat.entries.findIndex((x) => x.id === dragId);
          let to = index + (ev.offsetY > row.offsetHeight / 2 ? 1 : 0);
          if (from < to) to -= 1;
          if (from !== to) call('initiative:move', { id: dragId, index: to });
        },
      },
      el('span', { class: 'init-marker', 'aria-hidden': 'true', text: active ? '▶' : '' }),
      d.image ? el('img', { class: 'init-swatch', src: d.image, alt: '' }) : el('span', { class: 'init-swatch', style: { background: d.color } }),
      el(
        'span',
        { class: 'row-main init-main' },
        el('span', { class: 'init-name', text: d.name }),
        el(
          'small',
          { class: 'init-sub' },
          owner ? owner : isGM ? 'GM' : '',
          e.hidden ? el('span', { class: 'init-tag', text: 'Hidden' }) : null
        )
      ),
      modCell,
      initCell,
      controllable || isGM
        ? el(
            'span',
            { class: 'row-actions' },
            controllable
              ? el('button', {
                  class: 'btn btn-ghost btn-sm btn-icon init-roll',
                  type: 'button',
                  title: isGM && !mine(e) ? 'Roll initiative (secret)' : 'Roll initiative',
                  'aria-label': `Roll d20 initiative for ${d.name}`, // F-023: the name includes the visible text "d20"
                  text: 'd20',
                  onclick: () => call('initiative:roll', { id: e.id }),
                })
              : null,
            isGM
              ? el('button', {
                  class: `btn btn-ghost btn-sm btn-icon${e.hidden ? ' is-on' : ''}`,
                  type: 'button',
                  title: e.hidden ? 'Hidden from players — click to reveal' : 'Visible to players — click to hide',
                  'aria-label': `${e.hidden ? 'Reveal' : 'Hide'} ${d.name}`,
                  'aria-pressed': String(!!e.hidden),
                  text: e.hidden ? '◌' : '◉',
                  onclick: () => call('initiative:set', { id: e.id, hidden: !e.hidden }),
                })
              : null,
            isGM
              ? el('button', {
                  class: 'btn btn-danger btn-sm btn-icon',
                  type: 'button',
                  title: 'Remove from combat',
                  'aria-label': `Remove ${d.name} from combat`,
                  text: '✕',
                  onclick: () => call('initiative:remove', { id: e.id }),
                })
              : null
          )
        : null
    );
    return row;
  }

  // ----------------------------------------------------- GM: add combatants
  const pickerBody = isGM ? ui.section('combat', { id: 'add', order: 20, title: 'Combatants' }) : null;
  const picker = el('ul', { class: 'list init-picker', 'aria-label': 'Tokens on this map' });
  const pickerAll = el('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: 'Select all' });
  const pickerGo = el('button', { class: 'btn btn-primary btn-sm', type: 'button' });
  if (pickerBody) {
    pickerAll.addEventListener('click', () => {
      const avail = available();
      const all = avail.every((t) => picked.has(t.id));
      for (const t of avail) all ? picked.delete(t.id) : picked.add(t.id);
      renderPicker();
    });
    pickerGo.addEventListener('click', async () => {
      const tokenIds = available()
        .filter((t) => picked.has(t.id))
        .map((t) => t.id);
      const res = await call(combat.active ? 'initiative:add' : 'initiative:start', { tokenIds });
      if (res) {
        picked.clear();
        renderPicker();
      }
    });
    pickerBody.append(
      el('p', { class: 'hint init-picker-hint', text: 'Tick tokens here or click them on the map.' }),
      picker,
      el('div', { class: 'init-picker-actions' }, pickerAll, pickerGo)
    );
  }

  function available() {
    return [...tokens.values()].filter((t) => t.mapId === activeMapId() && !inCombat(t.id)).sort((a, b) => a.name.localeCompare(b.name));
  }

  function renderPicker() {
    if (!pickerBody) return;
    ui.clear(picker);
    const avail = available();
    for (const id of [...picked]) if (!avail.some((t) => t.id === id)) picked.delete(id);
    if (!avail.length) {
      picker.append(el('li', { class: 'empty-note', text: combat.active ? 'Every token on this map is in combat.' : 'No tokens on this map.' }));
    }
    for (const t of avail) {
      const box = el('input', {
        type: 'checkbox',
        checked: picked.has(t.id),
        onchange: () => {
          box.checked ? picked.add(t.id) : picked.delete(t.id);
          renderPicker();
        },
      });
      picker.append(
        el(
          'li',
          {},
          el(
            'label',
            { class: `row init-pick${picked.has(t.id) ? ' active' : ''}` },
            box,
            t.image ? el('img', { class: 'init-swatch', src: t.image, alt: '' }) : el('span', { class: 'init-swatch', style: { background: t.color } }),
            el('span', { class: 'row-main', text: t.name }),
            el('small', { class: 'init-sub', text: t.ownerId ? (playerName(t.ownerId) ?? '') : 'GM' })
          )
        )
      );
    }
    const n = avail.filter((t) => picked.has(t.id)).length;
    pickerAll.hidden = !avail.length;
    pickerAll.textContent = avail.length && avail.every((t) => picked.has(t.id)) ? 'Select none' : 'Select all';
    pickerGo.textContent = combat.active ? `Add to combat (${n})` : n ? `Start combat (${n})` : 'Start combat';
    pickerGo.disabled = combat.active && !n;
  }

  refresh();
}
