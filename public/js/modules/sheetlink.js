// Sheet <-> token link (F-019).
//
//   - Drag a sheet from the Sheets tab onto the map: a token linked to it is
//     placed there (named and coloured after the sheet, owned by its owner).
//   - Link / unlink the selected token in Tokens -> Character sheet.
//   - While linked, the token's HP bar IS the sheet's HP, and its condition
//     badges and exhaustion ARE the sheet's (mirrored both ways by the server, F-044).
//   - The sheet's AC shows in the token's right-click popover and in Tokens ->
//     Character sheet, when the server sends it (same visibility as the HP bar).
//   - Double-click a linked token to open its sheet.
//   - Quick-roll menu (saves, skills, checks, attacks, initiative) from the
//     right-click popover, the Tokens tab or, when there is no popover, a
//     right-click on the token. Shift = advantage, Ctrl/⌘ = disadvantage,
//     Shift on damage = critical. Initiative goes into the tracker when the
//     token is in combat.
// Server events: sheetlink:link, sheetlink:unlink; receives sheetlink:state { links, ac }.
// Shared hook: ctx.state.sheetLinks = { sheetOf(tokenId), tokensOf(sheetId), acOf(tokenId), openMenu(tokenId), place(sheetId, x, y) }.

const DRAG_TYPE = 'application/x-rollhaven-sheet';
const DBL_SELECT_MS = 700;

import { snapTokenCenter } from './hex-geometry.js';

export function init(ctx) {
  const { el, ui, socket, bus, board } = ctx;
  ui.stylesheet('/css/modules/sheetlink.css');

  const links = new Map(); // tokenId -> sheetId (only links this player may know about)
  const acs = new Map(); // tokenId -> AC (only where this player may see it)
  const tokens = () => ctx.state.tokens ?? new Map();
  const sheets = () => ctx.state.sheets ?? null;
  const rules = () => sheets()?.rules ?? null;
  const grid = () => ctx.state.map?.grid ?? { size: 70, snap: true, offsetX: 0, offsetY: 0 };
  const activeMapId = () => ctx.state.map?.active?.id ?? null;
  const radius = (t) => (t.size * grid().size) / 2;
  const controls = (t) => !!t && (ctx.isGM() || (!!t.ownerId && t.ownerId === ctx.me?.id));
  const summaryOf = (tokenId) => {
    const id = links.get(tokenId);
    return id ? (sheets()?.summary(id) ?? null) : null;
  };
  const canRoll = (tokenId) => {
    const id = links.get(tokenId);
    return !!id && !!sheets()?.summary(id) && !!sheets()?.canEdit(id);
  };
  const boardHost = board.canvas.parentElement;
  let selectedId = null;
  let initiative = { active: false, entries: [] };
  let menu = null; // quick-roll menu: { tokenId, sheetId, node, body, mode }
  let lastSelect = { id: null, at: 0 }; // last token the tokens layer selected (for double-click)
  const fmt = (n) => (rules()?.fmtMod ? rules().fmtMod(n) : n >= 0 ? `+${n}` : String(n));

  const fail = (err) => ui.toast(err.message, { type: 'error' });

  // --------------------------------------------------------------- state
  socket.on('sheetlink:state', ({ links: next, ac }) => {
    links.clear();
    acs.clear();
    for (const [tokenId, sheetId] of Object.entries(next ?? {})) links.set(tokenId, sheetId);
    for (const [tokenId, value] of Object.entries(ac ?? {})) if (Number.isFinite(value)) acs.set(tokenId, value);
    changed();
    bus.emit('sheetlink:changed', {});
  });
  socket.on('token:removed', ({ id }) => {
    acs.delete(id);
    if (!links.delete(id)) return;
    if (menu?.tokenId === id) closeMenu();
    changed();
  });
  socket.on('initiative:state', (s) => (initiative = s ?? { active: false, entries: [] }));
  bus.on('sheets:list', () => renderPanelSoon());
  bus.on('sheet:changed', ({ id }) => {
    if (menu && links.get(menu.tokenId) === id) renderMenu();
    if (selectedId && links.get(selectedId) === id) renderPanelSoon();
  });
  bus.on('token:selected', (t) => {
    selectedId = t?.id ?? null;
    if (t) lastSelect = { id: t.id, at: performance.now() };
    renderPanel();
  });
  bus.on('map:changed', () => {
    closeMenu();
    board.requestRender();
  });

  function changed() {
    board.requestRender();
    renderPanelSoon();
    if (menu && !links.has(menu.tokenId)) closeMenu();
  }

  ctx.state.sheetLinks = {
    sheetOf: (tokenId) => links.get(tokenId) ?? null,
    tokensOf: (sheetId) => [...links].filter(([, s]) => s === sheetId).map(([t]) => t),
    acOf: (tokenId) => acs.get(tokenId) ?? null,
    openMenu: (tokenId) => openMenu(tokenId),
    place: (sheetId, x, y) => placeLinked(sheetId, x, y), // Sheets v3 builder: "place a linked token"
  };

  // ---------------------------------------------------------- requests
  async function linkToken(tokenId, sheetId) {
    try {
      await socket.request('sheetlink:link', { tokenId, sheetId });
      return true;
    } catch (err) {
      fail(err);
      return false;
    }
  }
  async function unlinkToken(tokenId) {
    try {
      await socket.request('sheetlink:unlink', { tokenId });
    } catch (err) {
      fail(err);
    }
  }

  // ------------------------------------------------- linked-token marker
  // A small parchment seal on the token rim: "this token has a sheet".
  board.addLayer({
    id: 'sheetlink',
    z: 26,
    cache: 'tokens', // F-040: drawn into the board's cached 'tokens' band
    deps: ['tokens'], // follows token positions
    draw(g, b) {
      const map = activeMapId();
      const minPx = 22; // hide the seal on tiny on-screen tokens
      for (const [tokenId] of links) {
        const t = tokens().get(tokenId);
        if (!t || t.mapId !== map || !summaryOf(tokenId)) continue;
        const r = radius(t);
        if (r * b.view.scale < minPx) continue;
        const s = Math.min(r * 0.26, 11 / b.view.scale);
        const x = (t._vx ?? t.x) - r * 0.68;
        const y = (t._vy ?? t.y) + r * 0.62;
        g.save();
        g.beginPath();
        g.arc(x, y, s, 0, Math.PI * 2);
        g.fillStyle = '#efe3c4';
        g.fill();
        g.lineWidth = Math.max(s * 0.18, 1 / b.view.scale);
        g.strokeStyle = '#9a7520';
        g.stroke();
        g.fillStyle = '#3b2a17';
        g.font = `700 ${s * 1.25}px Georgia, serif`;
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        g.fillText('❦', x, y + s * 0.06);
        g.restore();
      }
    },
  });

  // ------------------------------------------- hit testing on the board
  function tokenAt(clientX, clientY) {
    const rect = board.canvas.getBoundingClientRect();
    const w = board.toWorld(clientX - rect.left, clientY - rect.top);
    const map = activeMapId();
    return (
      [...tokens().values()]
        .filter((t) => t.mapId === map)
        .sort((a, b) => a.size - b.size)
        .find((t) => Math.hypot(w.x - (t._vx ?? t.x), w.y - (t._vy ?? t.y)) <= radius(t)) ?? null
    );
  }

  // Double-click a linked token: open its sheet. Only when the tokens layer
  // just selected that token (so an active ruler/fog/draw tool, which claims
  // the clicks first, never opens sheets by accident).
  board.canvas.addEventListener('dblclick', (ev) => {
    const t = tokenAt(ev.clientX, ev.clientY);
    if (!t || lastSelect.id !== t.id || performance.now() - lastSelect.at > DBL_SELECT_MS) return;
    const sheetId = links.get(t.id);
    if (!sheetId || !sheets()?.summary(sheetId)) return;
    ev.preventDefault();
    sheets().open(sheetId);
  });

  // Right-click fallback: the tokenstatus popover (which gets our buttons)
  // opens first; when it did not (nothing for it to show), open the roll menu.
  board.canvas.addEventListener('contextmenu', (ev) => {
    const t = tokenAt(ev.clientX, ev.clientY);
    if (!t || !canRoll(t.id)) return;
    if (boardHost.querySelector('.ts-popover')) return;
    ev.preventDefault();
    openMenu(t.id, { clientX: ev.clientX, clientY: ev.clientY });
  });

  // Buttons inside the tokenstatus right-click popover.
  bus.on('tokenstatus:popover', ({ node, tokenId }) => {
    const sheetId = links.get(tokenId);
    const s = sheetId ? sheets()?.summary(sheetId) : null;
    if (!s) return;
    const rect = node.getBoundingClientRect();
    node.append(
      el(
        'div',
        { class: 'sl-popbar' },
        el('span', { class: 'sl-popbar-name', title: 'Linked character sheet' }, el('span', { class: 'sl-seal', 'aria-hidden': 'true', text: '❦' }), s.name),
        acs.has(tokenId) ? el('span', { class: 'sl-ac', title: 'Armor Class (from the sheet)', text: `AC ${acs.get(tokenId)}` }) : null,
        el('button', { type: 'button', class: 'btn btn-secondary btn-sm', text: 'Sheet', onclick: () => sheets().open(sheetId) }),
        canRoll(tokenId)
          ? el('button', {
              type: 'button',
              class: 'btn btn-primary btn-sm',
              text: '🎲 Rolls',
              onclick: () => {
                const r = node.getBoundingClientRect();
                node.remove(); // the popover closes itself on the next outside click anyway
                openMenu(tokenId, { clientX: r.left || rect.left, clientY: r.top || rect.top });
              },
            })
          : null
      )
    );
  });

  // --------------------------------------------- drag a sheet onto the map
  const hasSheet = (ev) => [...(ev.dataTransfer?.types ?? [])].includes(DRAG_TYPE);
  boardHost.addEventListener('dragover', (ev) => {
    if (!hasSheet(ev)) return;
    ev.preventDefault();
    ev.dataTransfer.dropEffect = 'copy';
    boardHost.classList.add('sl-drop');
  });
  boardHost.addEventListener('dragleave', (ev) => {
    if (!boardHost.contains(ev.relatedTarget)) boardHost.classList.remove('sl-drop');
  });
  boardHost.addEventListener('drop', async (ev) => {
    if (!hasSheet(ev)) return;
    ev.preventDefault();
    boardHost.classList.remove('sl-drop');
    const sheetId = ev.dataTransfer.getData(DRAG_TYPE);
    const rect = board.canvas.getBoundingClientRect();
    const w = board.toWorld(ev.clientX - rect.left, ev.clientY - rect.top);
    await placeLinked(sheetId, w.x, w.y);
  });
  window.addEventListener('dragend', () => boardHost.classList.remove('sl-drop'));

  function snapPoint(size, x, y) {
    const g = grid();
    if (!g.snap) return { x, y };
    return snapTokenCenter(x, y, size, g); // square / hex / gridless (F-035)
  }

  /** Place a new token for a sheet and link it. */
  async function placeLinked(sheetId, x, y) {
    const s = sheets()?.summary(sheetId);
    if (!s) return void ui.toast('That character sheet is not available', { type: 'error' });
    if (!sheets().canEdit(sheetId)) return void ui.toast('You can only place characters you control', { type: 'error' });
    if (!activeMapId()) return void ui.toast('There is no map on the table yet', { type: 'error' });
    const pos = snapPoint(1, x, y);
    const payload = { name: (s.name || 'Character').slice(0, 32), color: s.color || '#8b1e1e', size: 1, image: null, x: pos.x, y: pos.y };
    if (ctx.isGM()) payload.ownerId = s.ownerId ?? null; // a player's sheet makes a token that player controls
    Object.assign(payload, ctx.state.tokenDefaults?.() ?? {}); // e.g. the GM's active layer
    let token;
    try {
      ({ token } = await socket.request('token:add', payload));
    } catch (err) {
      return void fail(err);
    }
    if (await linkToken(token.id, sheetId)) ui.toast(`${s.name} is on the map, linked to the sheet`, { type: 'success' });
  }

  // -------------------------------------------------- Tokens tab section
  const section = ui.section('tokens', { id: 'sheetlink', order: 16, title: 'Character sheet' });
  const panel = el('div', { class: 'sl-panel' });
  section.append(panel);
  let panelTimer = 0;
  function renderPanelSoon() {
    if (panelTimer) return;
    panelTimer = requestAnimationFrame(() => {
      panelTimer = 0;
      renderPanel();
    });
  }

  function renderPanel() {
    ui.clear(panel);
    const t = selectedId ? tokens().get(selectedId) : null;
    if (!t) {
      panel.append(
        el('p', {
          class: 'hint sl-hint',
          text: 'Select a token to link it to a character sheet, or drag a sheet from the Sheets tab onto the map. Double-click a linked token to open its sheet.',
        })
      );
      return;
    }
    const sheetId = links.get(t.id);
    const s = sheetId ? sheets()?.summary(sheetId) : null;
    if (s) {
      panel.append(
        el(
          'div',
          { class: 'sl-linked', style: { '--sheet-color': s.color } },
          el('span', { class: 'sl-seal', 'aria-hidden': 'true', text: '❦' }),
          el(
            'span',
            { class: 'sl-linked-main' },
            el('strong', { class: 'sl-linked-name', text: s.name || 'Unnamed' }),
            el('small', { class: 'sl-linked-sub', text: `${acs.has(t.id) ? `AC ${acs.get(t.id)} · ` : ''}HP ${s.hp}/${s.hpMax}${s.hpTemp ? ` +${s.hpTemp}` : ''} · Init ${fmt(s.init)}` })
          )
        ),
        el(
          'div',
          { class: 'sl-actions' },
          el('button', { type: 'button', class: 'btn btn-secondary btn-sm', text: 'Open sheet', onclick: () => sheets().open(sheetId) }),
          canRoll(t.id) ? el('button', { type: 'button', class: 'btn btn-primary btn-sm', text: '🎲 Quick rolls', onclick: () => openMenu(t.id) }) : null,
          controls(t) || sheets().canEdit(sheetId)
            ? el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Unlink', title: 'Keep the token, stop syncing it with the sheet', onclick: () => unlinkToken(t.id) })
            : null
        ),
        el('p', { class: 'hint sl-hint', text: 'HP, conditions and exhaustion on the token and on the sheet stay in sync. Initiative uses the sheet’s bonus.' })
      );
      return;
    }
    if (!controls(t)) {
      panel.append(el('p', { class: 'hint sl-hint', text: `${t.name} is not linked to a sheet you can see.` }));
      return;
    }
    const options = (sheets()?.list() ?? []).filter((x) => sheets().canEdit(x.id)).sort((a, b) => a.name.localeCompare(b.name));
    if (!options.length) {
      panel.append(el('p', { class: 'hint sl-hint', text: 'Create a character sheet in the Sheets tab to link it to this token.' }));
      return;
    }
    const select = el(
      'select',
      { class: 'sl-select', 'aria-label': `Character sheet for ${t.name}` },
      el('option', { value: '', text: 'Choose a sheet…' }),
      options.map((x) => el('option', { value: x.id, text: `${x.name}${x.ownerName ? ` (${x.ownerName})` : x.ownerId ? '' : ' (NPC)'}` }))
    );
    const btn = el('button', {
      type: 'button',
      class: 'btn btn-primary btn-sm',
      text: 'Link',
      onclick: async () => {
        if (!select.value) return select.focus();
        btn.disabled = true;
        await linkToken(t.id, select.value);
        btn.disabled = false;
      },
    });
    panel.append(
      el('div', { class: 'sl-linkrow' }, select, btn),
      el('p', { class: 'hint sl-hint', text: 'Linking copies the sheet’s HP onto the token; after that they stay in sync.' })
    );
  }
  renderPanel();

  // ---------------------------------------------------- quick-roll menu
  function closeMenu() {
    if (!menu) return;
    menu.node.remove();
    menu = null;
  }

  async function openMenu(tokenId, at = null) {
    const sheetId = links.get(tokenId);
    const t = tokens().get(tokenId);
    if (!sheetId || !t || !canRoll(tokenId)) return;
    closeMenu();
    const body = el('div', { class: 'sl-menu-body' }, el('p', { class: 'hint', text: 'Loading the sheet…' }));
    const node = el('div', {
      class: 'sl-menu',
      role: 'dialog',
      'aria-label': `Quick rolls for ${t.name}`,
      tabindex: '-1',
      'data-no-board-keys': true,
      onkeydown: (ev) => {
        if (ev.key === 'Escape') {
          ev.stopPropagation();
          closeMenu();
          board.canvas.focus({ preventScroll: true });
        }
      },
    }, body);
    menu = { tokenId, sheetId, node, body, mode: 'normal' };
    boardHost.append(node);
    position(node, t, at);
    node.focus({ preventScroll: true });
    try {
      await sheets().get(sheetId);
    } catch (err) {
      closeMenu();
      return void fail(err);
    }
    if (menu?.node === node) {
      await renderMenu();
      if (menu?.node === node) position(node, t, at); // again, now that it has its full height
    }
  }

  function position(node, t, at) {
    const host = boardHost.getBoundingClientRect();
    let sx;
    let sy;
    if (at) {
      sx = at.clientX - host.left;
      sy = at.clientY - host.top;
    } else {
      const p = board.toScreen(t._vx ?? t.x, t._vy ?? t.y);
      sx = p.x + radius(t) * board.view.scale;
      sy = p.y - 40;
    }
    const w = node.offsetWidth;
    const h = node.offsetHeight;
    node.style.left = `${Math.max(8, Math.min(sx + 12, host.width - w - 8))}px`;
    node.style.top = `${Math.max(8, Math.min(sy - 20, host.height - h - 8))}px`;
  }

  document.addEventListener(
    'pointerdown',
    (ev) => {
      if (menu && !menu.node.contains(ev.target)) closeMenu();
    },
    true
  );

  /** Shift = advantage, Ctrl/⌘ = disadvantage, otherwise the menu's switch. */
  const modeOf = (ev) => (ev.shiftKey ? 'adv' : ev.ctrlKey || ev.metaKey ? 'dis' : (menu?.mode ?? 'normal'));

  async function rollSheet(spec, ev) {
    if (!menu) return;
    const { sheetId } = menu;
    const d20 = !['damage', 'spell', 'hitdie'].includes(spec.kind);
    const full = { ...spec, ...(d20 ? { mode: modeOf(ev) } : { crit: !!ev.shiftKey }) };
    await sheets().roll(sheetId, full);
  }

  async function rollInitiative(ev) {
    if (!menu) return;
    const entry = initiative.active ? initiative.entries.find((e) => e.tokenId === menu.tokenId) : null;
    if (!entry) return rollSheet({ kind: 'init' }, ev); // not in combat: just a roll in chat
    try {
      const res = await socket.request('initiative:roll', { id: entry.id });
      const total = res.rolls?.[0]?.total;
      if (total !== undefined) ui.toast(`Initiative ${total}`, { type: 'success' });
    } catch (err) {
      fail(err);
    }
  }

  function renderMenu() {
    if (!menu) return Promise.resolve();
    const R = rules();
    // ctx.state.sheets.get() resolves from its cache once loaded, which stays live.
    return sheets()
      .get(menu.sheetId)
      .then((sheet) => {
        if (!menu || !R || !sheet) return;
        const data = sheet.data;
        const x = R.derive(data);
        const { body } = menu;
        ui.clear(body);

        const rollBtn = (label, bonus, spec, title) =>
          el(
            'button',
            { type: 'button', class: 'sl-roll', title: title ?? `${label} (Shift: advantage, Ctrl: disadvantage)`, onclick: (ev) => rollSheet(spec, ev) },
            el('span', { class: 'sl-roll-label', text: label }),
            bonus === null ? null : el('span', { class: 'sl-roll-bonus', text: fmt(bonus) })
          );
        const group = (title, ...children) => el('section', { class: 'sl-group' }, el('h4', { class: 'sl-group-title', text: title }), ...children);

        const modeSwitch = el(
          'div',
          { class: 'sl-mode', role: 'group', 'aria-label': 'Roll mode' },
          [
            ['dis', 'Dis'],
            ['normal', 'Normal'],
            ['adv', 'Adv'],
          ].map(([m, label]) =>
            el('button', {
              type: 'button',
              class: 'sl-mode-btn',
              'aria-pressed': String(menu.mode === m),
              text: label,
              onclick: () => {
                menu.mode = m;
                renderMenu();
              },
            })
          )
        );

        body.append(
          el(
            'header',
            { class: 'sl-menu-head', style: { '--sheet-color': data.color } },
            el('span', { class: 'sl-seal', 'aria-hidden': 'true', text: '❦' }),
            el('span', { class: 'sl-menu-title' }, el('strong', { text: data.name || 'Unnamed' }), el('small', { text: `AC ${data.ac} · HP ${data.hp}/${data.hpMax}${data.hpTemp ? ` +${data.hpTemp}` : ''}` })),
            el('button', { type: 'button', class: 'btn btn-ghost btn-sm btn-icon', title: 'Open sheet', 'aria-label': 'Open sheet', text: '⤢', onclick: () => sheets().open(menu.sheetId) }),
            el('button', { type: 'button', class: 'btn btn-ghost btn-sm btn-icon', title: 'Close (Esc)', 'aria-label': 'Close', text: '✕', onclick: closeMenu })
          ),
          modeSwitch
        );

        const top = [
          el(
            'button',
            { type: 'button', class: 'sl-roll sl-roll-init', title: 'Initiative (goes into the tracker when this token is in combat)', onclick: (ev) => rollInitiative(ev) },
            el('span', { class: 'sl-roll-label', text: 'Initiative' }),
            el('span', { class: 'sl-roll-bonus', text: fmt(x.init) })
          ),
        ];
        if (data.hp <= 0 && data.hpMax > 0) top.push(rollBtn('Death save', null, { kind: 'deathsave' }));
        body.append(el('div', { class: 'sl-grid sl-grid-top' }, top));

        if (data.attacks.length) {
          body.append(
            group(
              'Attacks',
              el(
                'div',
                { class: 'sl-attacks' },
                data.attacks.map((a) => {
                  const ax = x.attacks[a.id];
                  return el(
                    'div',
                    { class: 'sl-attack' },
                    rollBtn(a.name, ax.toHit, { kind: 'attack', key: a.id }, `${a.name}: attack roll (Shift: advantage, Ctrl: disadvantage)`),
                    ax.damage
                      ? el(
                          'button',
                          {
                            type: 'button',
                            class: 'sl-roll sl-roll-dmg',
                            title: `${a.name}: damage (Shift: critical)`,
                            onclick: (ev) => rollSheet({ kind: 'damage', key: a.id }, ev),
                          },
                          el('span', { class: 'sl-roll-label', text: ax.damage }),
                          a.damageType ? el('span', { class: 'sl-roll-bonus', text: a.damageType }) : null
                        )
                      : null
                  );
                })
              )
            )
          );
        }
        body.append(group('Saving throws', el('div', { class: 'sl-grid' }, R.ABILITIES.map((ab) => rollBtn(ab.short, x.saves[ab.key], { kind: 'save', key: ab.key }, `${ab.label} save`)))));
        body.append(group('Ability checks', el('div', { class: 'sl-grid' }, R.ABILITIES.map((ab) => rollBtn(ab.short, x.checks[ab.key], { kind: 'ability', key: ab.key }, `${ab.label} check`)))));
        body.append(
          group(
            'Skills',
            el(
              'div',
              { class: 'sl-grid sl-grid-skills' },
              R.SKILLS.map((sk) => {
                const b = rollBtn(sk.label, x.skills[sk.key], { kind: 'skill', key: sk.key });
                if (data.skills[sk.key]) b.classList.add('is-prof');
                return b;
              })
            )
          )
        );
        if (x.spellAttack !== null) body.append(group('Spellcasting', el('div', { class: 'sl-grid' }, rollBtn('Spell attack', x.spellAttack, { kind: 'spellattack' }))));
        body.append(el('p', { class: 'hint sl-menu-hint', text: 'Shift: advantage (critical on damage) · Ctrl/⌘: disadvantage' }));
      })
      .catch(fail);
  }
}
