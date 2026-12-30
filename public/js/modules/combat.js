// Combat automation (F-031): targeting, attack rolls vs AC, saving-throw
// effects from AoE templates, one-click damage with resist/vuln/immune,
// concentration checks and undo. Rules live on the server (server/modules/combat);
// this module is UI only.
//
// Targeting: X over a token toggles it as a target; X elsewhere toggles the
// target tool (click tokens to toggle, Esc leaves); Shift+X clears targets.
// Quick attack (UX pass): right-click / long-press a token, or press A over it,
// for a menu with the acting token's attacks: one click targets that token
// (or keeps the current targets if it is one of them) and rolls. In the menu,
// 1–9 pick an attack, Enter rolls the focused one, Esc closes.
// Targets are drawn as reticles for everyone who can see both the targeter's
// token and the target (the server filters). A template you place targets the
// creatures inside it (Combat tab option).
//
// Results are chat cards (chat kind 'card', type 'combat') rendered here
// through ctx.state.chatCards. Server events: combat:state, combat:prompt, chat:card.
//
// F-067 condition effects: cards show "why" lines (the server already redacted
// reasons this viewer may not know), the token popover lists what a creature's
// conditions do (speed, can't act, HP max) and lets its controller name who
// frightened / charmed it; GM settings pick Automatic / Suggest only / Off.

import { ABILITIES, MULTIPLIERS, abilityShort, tokenInTemplate } from './combat-rules.js';
import { canAct, condSet, describeReasons, exhaustionEffects, speedFor } from './conditions-rules.js';

const MULT_BUTTONS = [
  { mult: 0, label: '0', title: 'Immune: no damage' },
  { mult: 0.5, label: '½', title: 'Resistant: half damage' },
  { mult: 1, label: 'Apply', title: 'Apply the full damage' },
  { mult: 2, label: '×2', title: 'Vulnerable: double damage' },
];
const PALETTE = ['#e0533f', '#3f8fe0', '#43b06b', '#b86fe0', '#e0a23f', '#3fc7c7', '#e05f9c', '#9ad04a'];

export function init(ctx) {
  const { el, ui, socket, bus, board } = ctx;
  ui.stylesheet('/css/modules/combat.css');

  let st = { settings: { enabled: true, playersApply: true, concentration: true }, concentration: {}, targets: [], undo: 0 };
  let attackerId = null; // the token I act with (last selected token I control)
  let options = null; // combat:options of the attacker
  let targetMode = false;
  let hoverWorld = null;
  let mode = 'normal';
  let pingColors = {};
  let followTemplateId = null;
  const templates = new Map(); // measure templates I know of (for "creatures in area")
  let measureSettings = {};
  const prefKey = `rollhaven:combat:${ctx.room?.code ?? ''}`;
  const prefs = (() => {
    try {
      return { autoTemplate: true, secret: false, override: false, ...JSON.parse(localStorage.getItem(prefKey) ?? '{}') };
    } catch {
      return { autoTemplate: true, secret: false, override: false };
    }
  })();
  const savePrefs = () => {
    try {
      localStorage.setItem(prefKey, JSON.stringify(prefs));
    } catch {
      /* private mode */
    }
  };

  const tokens = () => ctx.state.tokens ?? new Map();
  const activeMapId = () => ctx.state.map?.active?.id ?? null;
  const grid = () => ctx.state.map?.grid ?? { size: 70, offsetX: 0, offsetY: 0 };
  const radius = (t) => ((t.size ?? 1) * grid().size) / 2;
  const canControl = (t) => !!t && (ctx.isGM() || t.ownerId === ctx.me?.id);
  const myEntry = () => st.targets.find((t) => t.by === ctx.me?.id) ?? null;
  const myTargets = () => myEntry()?.ids ?? [];
  const colorOf = (pid) => pingColors[pid] ?? PALETTE[[...String(pid)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % PALETTE.length];
  const fail = (err) => ui.toast(err.message, { type: 'error' });
  const enabled = () => !!st.settings.enabled;

  // ----------------------------------------------------------------- targets
  async function setTargets(ids) {
    const list = [...new Set(ids)].filter((id) => tokens().has(id)).slice(0, 30);
    // Optimistic: draw at once, the server's combat:state follows.
    const others = st.targets.filter((t) => t.by !== ctx.me?.id);
    st = { ...st, targets: list.length ? [...others, { by: ctx.me?.id, name: ctx.me?.name, sourceId: attackerId, ids: list }] : others };
    board.requestRender();
    renderPanel();
    try {
      await socket.request('combat:target', { tokenIds: list, sourceId: attackerId });
    } catch (err) {
      fail(err);
    }
  }
  const toggleTarget = (id) => setTargets(myTargets().includes(id) ? myTargets().filter((x) => x !== id) : [...myTargets(), id]);

  function setTargetMode(on) {
    if (targetMode === on) return;
    targetMode = on;
    board.canvas?.classList.toggle('combat-targeting', on);
    targetBtn.setAttribute('aria-pressed', String(on));
    bus.emit('board:tool', { id: 'combat-target', active: on });
    board.requestRender();
  }
  bus.on('board:tool', (t) => t && t.id !== 'combat-target' && t.active && setTargetMode(false));

  // ------------------------------------------- Target from the token menu
  // The touch (and right-click) equivalent of hovering a token + X: a
  // "Target" button in the token's long-press menu (the tokenstatus popover),
  // or a one-button menu when that popover has nothing to show.
  const boardHost = board.canvas?.parentElement ?? document.body;
  function targetButton(tokenId, after) {
    const btn = el('button', { type: 'button', class: 'btn btn-sm cb-target-btn', 'data-token-id': tokenId });
    const paint = () => {
      const on = myTargets().includes(tokenId);
      btn.textContent = on ? '⌖ Untarget' : '⌖ Target';
      btn.title = on ? 'Stop targeting this token' : 'Target this token (X)';
      btn.setAttribute('aria-pressed', String(on));
      btn.classList.toggle('btn-primary', on);
      btn.classList.toggle('btn-secondary', !on);
    };
    btn.addEventListener('click', async () => {
      await toggleTarget(tokenId);
      paint();
      after?.();
    });
    paint();
    return btn;
  }
  // ------------------------------------------------- quick attack (UX pass)
  /** The token I act with: the last one I selected, else (players) my only token on this scene. */
  function actingToken() {
    const cur = attackerId ? tokens().get(attackerId) : null;
    if (cur && cur.mapId === activeMapId() && canControl(cur)) return cur;
    if (ctx.isGM()) return null;
    const mine = [...tokens().values()].filter((t) => t.mapId === activeMapId() && t.ownerId === ctx.me?.id);
    if (mine.length !== 1) return null;
    setAttacker(mine[0].id);
    return mine[0];
  }
  /** One click: target `tokenId` (or keep the targets it is part of) and roll `attackId`. */
  async function quickAttack(tokenId, attackId) {
    const ids = myTargets().includes(tokenId) ? myTargets() : [tokenId];
    if (ids.join() !== myTargets().join()) await setTargets(ids);
    await attack({ attackId });
  }
  /** "Attack with Aria: [Longsword +5] [Shortbow +4]" for the token menus. Null when there is nothing to offer. */
  function attackBar(tokenId, after) {
    if (!enabled()) return null;
    const me = actingToken();
    if (!me || me.id === tokenId) return null;
    const box = el('div', { class: 'cb-quick', role: 'group', 'aria-label': `Attack with ${me.name}` });
    const fill = () => {
      ui.clear(box);
      if (attackerId !== me.id) return;
      const list = options?.attacks ?? [];
      box.append(el('div', { class: 'cb-quick-who muted', text: `Attack with ${me.name}` }));
      if (!options) return void box.append(el('span', { class: 'hint', text: 'Loading attacks…' }));
      if (!list.length) return void box.append(el('span', { class: 'hint', text: 'Link a character sheet to this token for one-click attacks.' }));
      list.slice(0, 9).forEach((a, i) => {
        const b = el(
          'button',
          {
            type: 'button',
            class: 'btn btn-sm btn-primary cb-quick-btn',
            dataset: { attackId: a.id, n: String(i + 1) },
            title: `${a.name}: roll to hit ${a.toHit >= 0 ? '+' : ''}${a.toHit}${a.damage ? `, ${a.damage}${a.damageType ? ` ${a.damageType}` : ''}` : ''} (${i + 1})`,
            onclick: async () => {
              b.disabled = true;
              await quickAttack(tokenId, a.id);
              after?.();
            },
          },
          el('kbd', { class: 'cb-quick-key', text: String(i + 1) }),
          el('span', { text: `${a.name} ${a.toHit >= 0 ? '+' : ''}${a.toHit}` })
        );
        box.append(b);
      });
    };
    fill();
    if (!options) loadOptions().then(fill);
    return box;
  }
  /** Digits 1–9 in a token menu roll the matching quick attack. */
  function quickKeys(e, root) {
    if (!/^[1-9]$/.test(e.key) || e.ctrlKey || e.metaKey || e.altKey) return false;
    const btn = root.querySelector(`.cb-quick-btn[data-n="${e.key}"]`);
    if (!btn) return false;
    e.preventDefault();
    e.stopPropagation();
    btn.click();
    return true;
  }

  bus.on('tokenstatus:popover', ({ node, tokenId }) => {
    if (!enabled() || !tokens().has(tokenId)) return;
    const quick = attackBar(tokenId, () => node.closest('.ts-popover')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    // Attacks go first: they are what a player opens this menu for during a fight.
    if (quick) {
      node.prepend(el('div', { class: 'cb-popquick' }, quick));
      node.addEventListener('keydown', (e) => quickKeys(e, node));
      setTimeout(() => quick.querySelector('.cb-quick-btn')?.focus({ preventScroll: true }), 0);
    }
    node.append(el('div', { class: 'cb-popbar' }, targetButton(tokenId), myTargets().length ? el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Clear targets', onclick: () => setTargets([]) }) : null));
    const effects = conditionEffectsBox(tokenId);
    if (effects) node.append(effects);
  });

  // ------------------------------------------------- condition effects (F-067)
  /** What a token's conditions do, plus fear / charm source pickers for its controller. Null when nothing applies. */
  function conditionEffectsBox(tokenId) {
    if (st.settings.conditions === 'off') return null;
    const t = tokens().get(tokenId);
    const status = ctx.state.tokenStatus?.get?.(tokenId);
    if (!t || !status) return null;
    const conds = condSet(status.conditions);
    const exh = status.exhaustion ?? 0;
    const version = st.settings.exhaustionRules ?? '5.1';
    const lines = [];
    const act = canAct(conds, exh);
    if (!act.actions) lines.push(`Can’t take actions or reactions: ${act.reasons.join(', ')}`);
    const sp = speedFor(60, conds, exh, version);
    if (sp.speed === 0) lines.push(`Speed 0: ${sp.reasons.join(', ')}`);
    else if (sp.reasons.length) lines.push(`Speed: ${sp.reasons.join(', ')}`);
    const ex = exhaustionEffects(exh, version);
    if (ex.hpMaxHalved && !ex.dead) lines.push(`Hit point maximum halved (Exhaustion ${ex.level})`);
    if (ex.d20Penalty) lines.push(`d20 tests ${ex.d20Penalty} (Exhaustion ${ex.level})`);
    else if (ex.level && !ex.dead) lines.push(`Exhaustion ${ex.level}: disadvantage on ability checks${ex.attackDis ? ', attack rolls and saving throws' : ''}`);
    const pickers = [];
    if (canControl(t)) {
      for (const cond of ['frightened', 'charmed']) if (conds.has(cond)) pickers.push(sourcePicker(t, cond));
    }
    if (!lines.length && !pickers.length) return null;
    return el(
      'div',
      { class: 'cb-effects', role: 'group', 'aria-label': 'Condition effects' },
      lines.map((text) => el('div', { class: 'cb-effect-line', text })),
      pickers
    );
  }

  function sourcePicker(t, cond) {
    const cur = st.effects?.[t.id]?.[cond] ?? null;
    const select = el('select', { 'aria-label': cond === 'frightened' ? `${t.name} is frightened of` : `${t.name} is charmed by` });
    select.append(el('option', { value: '', text: cur && cur.known && !cur.sourceId ? 'a creature you can’t see' : '(not set)' }));
    for (const o of tokens().values()) {
      if (o.id === t.id || o.mapId !== t.mapId) continue;
      select.append(el('option', { value: o.id, text: o.name || 'Token' }));
    }
    select.value = cur?.sourceId ?? '';
    select.addEventListener('change', () => act('combat:conditionSource', { tokenId: t.id, condition: cond, sourceId: select.value || null }));
    const row = el('label', { class: 'cb-effect-source' }, el('span', { text: cond === 'frightened' ? 'Frightened of ' : 'Charmed by ' }), select);
    if (cond !== 'frightened' || !ctx.isGM()) return row;
    const sight = el(
      'select',
      { 'aria-label': 'Is the source of fear in sight?' },
      el('option', { value: '', text: 'in sight: auto' }),
      el('option', { value: 'yes', text: 'in sight' }),
      el('option', { value: 'no', text: 'out of sight' })
    );
    sight.value = cur?.inSight === true ? 'yes' : cur?.inSight === false ? 'no' : '';
    sight.addEventListener('change', () => act('combat:conditionSource', { tokenId: t.id, condition: cond, inSight: sight.value === '' ? null : sight.value === 'yes' }));
    return el('div', { class: 'cb-effect-source' }, row, sight);
  }

  let targetMenu = null;
  function closeTargetMenu() {
    targetMenu?.remove();
    targetMenu = null;
  }
  function openTargetMenu(t, clientX, clientY) {
    closeTargetMenu();
    const hostRect = boardHost.getBoundingClientRect();
    const quick = attackBar(t.id, closeTargetMenu);
    targetMenu = el(
      'div',
      {
        class: 'cb-target-menu',
        role: 'dialog',
        'aria-label': `Actions for ${t.name}`,
        'data-no-board-keys': '',
        onkeydown: (e) => {
          if (quickKeys(e, targetMenu)) return;
          if (e.key === 'Escape') {
            e.stopPropagation();
            closeTargetMenu();
            board.canvas.focus({ preventScroll: true });
          }
        },
      },
      el('div', { class: 'cb-target-name', text: t.name }),
      quick,
      targetButton(t.id, closeTargetMenu),
      myTargets().length ? el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Clear targets', onclick: () => (setTargets([]), closeTargetMenu()) }) : null
    );
    boardHost.append(targetMenu);
    const mw = targetMenu.offsetWidth;
    const mh = targetMenu.offsetHeight;
    targetMenu.style.left = `${Math.max(8, Math.min(clientX - hostRect.left + 12, hostRect.width - mw - 8))}px`;
    targetMenu.style.top = `${Math.max(8, Math.min(clientY - hostRect.top - 20, hostRect.height - mh - 8))}px`;
    (targetMenu.querySelector('.cb-quick-btn') ?? targetMenu.querySelector('.cb-target-btn'))?.focus({ preventScroll: true });
    // Attacks may still be loading: focus the first one when it arrives.
    if (quick && !quick.querySelector('.cb-quick-btn')) {
      const menu = targetMenu;
      new MutationObserver((_, obs) => {
        const b = menu.querySelector('.cb-quick-btn');
        if (b && targetMenu === menu) {
          b.focus({ preventScroll: true });
          obs.disconnect();
        }
      }).observe(quick, { childList: true });
    }
  }
  // Runs after tokenstatus' and sheetlink's handlers (combat loads later):
  // only when neither opened anything for this token.
  board.canvas?.addEventListener('contextmenu', (ev) => {
    closeTargetMenu();
    if (!enabled()) return;
    if (boardHost.querySelector('.ts-popover, .sl-menu')) return;
    const rect = board.canvas.getBoundingClientRect();
    const w = board.toWorld(ev.clientX - rect.left, ev.clientY - rect.top);
    const t = ctx.state.tokenAt?.(w.x, w.y);
    if (!t) return;
    ev.preventDefault(); // we opened something: no long-press ping
    openTargetMenu(t, ev.clientX, ev.clientY);
  });
  document.addEventListener('pointerdown', (ev) => {
    if (targetMenu && !targetMenu.contains(ev.target) && ev.button !== 2) closeTargetMenu();
  });

  board.canvas?.addEventListener('pointermove', (ev) => {
    const rect = board.canvas.getBoundingClientRect();
    hoverWorld = board.toWorld(ev.clientX - rect.left, ev.clientY - rect.top);
  });
  board.canvas?.addEventListener('pointerleave', () => {
    hoverWorld = null;
  });

  window.addEventListener(
    'keydown',
    (ev) => {
      if (!ctx.keys.isBoardShortcutAllowed(ev)) return;
      if (ev.key === 'Escape' && targetMode) {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        setTargetMode(false);
        return;
      }
      if ((ev.key === 'a' || ev.key === 'A') && !ev.shiftKey && !ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.repeat && enabled()) {
        // Quick attack: over a token, or on my first target.
        const hover = hoverWorld ? ctx.state.tokenAt?.(hoverWorld.x, hoverWorld.y) : null;
        const t = hover ?? (myTargets().length ? tokens().get(myTargets()[0]) : null);
        if (!t || t.mapId !== activeMapId()) return ui.toast('Point at a token and press A to attack it');
        ev.preventDefault();
        ev.stopImmediatePropagation();
        const rect = board.canvas.getBoundingClientRect();
        const s = board.toScreen(t._vx ?? t.x, t._vy ?? t.y);
        openTargetMenu(t, rect.left + s.x, rect.top + s.y);
        return;
      }
      if ((ev.key !== 'x' && ev.key !== 'X') || ev.ctrlKey || ev.metaKey || ev.altKey || ev.repeat) return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      if (ev.shiftKey) {
        setTargets([]);
        return;
      }
      const t = hoverWorld ? ctx.state.tokenAt?.(hoverWorld.x, hoverWorld.y) : null;
      if (t) toggleTarget(t.id);
      else setTargetMode(!targetMode);
    },
    { capture: true }
  );

  // ----------------------------------------------------------------- board
  function reticle(g, x, y, r, color, px, strong) {
    g.save();
    g.strokeStyle = color;
    g.lineWidth = (strong ? 3 : 2) * px;
    g.setLineDash(strong ? [] : [6 * px, 4 * px]);
    g.beginPath();
    g.arc(x, y, r * 1.12, 0, Math.PI * 2);
    g.stroke();
    g.setLineDash([]);
    const a = r * 1.12;
    const b = a + Math.max(8 * px, r * 0.28);
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      g.beginPath();
      g.moveTo(x + dx * a, y + dy * a);
      g.lineTo(x + dx * b, y + dy * b);
      g.stroke();
    }
    g.restore();
  }

  board.addLayer({
    id: 'combat-targets',
    z: 24,
    cache: 'tokens', // F-040: drawn into the board's cached 'tokens' band
    deps: ['tokens'], // follows token positions
    draw(g, b) {
      const map = activeMapId();
      const px = 1 / b.view.scale;
      const all = tokens();
      for (const [tokenId] of Object.entries(st.concentration)) {
        const t = all.get(tokenId);
        if (!t || t.mapId !== map) continue;
        const r = radius(t);
        const x = (t._vx ?? t.x) - r * 0.72;
        const y = (t._vy ?? t.y) - r * 0.72;
        const s = Math.max(7 * px, r * 0.22);
        g.save();
        g.beginPath();
        g.arc(x, y, s, 0, Math.PI * 2);
        g.fillStyle = '#6f7de0';
        g.fill();
        g.lineWidth = 1.5 * px;
        g.strokeStyle = '#efe3c4';
        g.stroke();
        g.fillStyle = '#fff';
        g.font = `bold ${s * 1.3}px sans-serif`;
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        g.fillText('C', x, y + s * 0.05);
        g.restore();
      }
      for (const entry of st.targets) {
        const mine = entry.by === ctx.me?.id;
        const color = mine ? '#e0533f' : colorOf(entry.by);
        const src = entry.sourceId ? all.get(entry.sourceId) : null;
        for (const id of entry.ids) {
          const t = all.get(id);
          if (!t || t.mapId !== map) continue;
          const x = t._vx ?? t.x;
          const y = t._vy ?? t.y;
          if (mine && src && src.mapId === map && src.id !== t.id) {
            g.save();
            g.strokeStyle = 'rgba(224, 83, 63, 0.55)';
            g.lineWidth = 1.5 * px;
            g.setLineDash([4 * px, 6 * px]);
            g.beginPath();
            g.moveTo(src._vx ?? src.x, src._vy ?? src.y);
            g.lineTo(x, y);
            g.stroke();
            g.restore();
          }
          reticle(g, x, y, radius(t), color, px, mine);
        }
      }
    },
    pointerDown(e) {
      if (!targetMode || e.event.altKey) return null;
      const t = ctx.state.tokenAt?.(e.x, e.y);
      if (!t) return null; // empty space: pan as usual
      toggleTarget(t.id);
      return {};
    },
  });

  // ----------------------------------------------------------------- server state
  socket.on('combat:state', (s) => {
    st = { ...st, ...s };
    board.requestRender();
    renderPanel();
  });
  socket.on('ping:colors', (map) => {
    pingColors = map && typeof map === 'object' ? map : {};
  });
  bus.on('map:changed', () => board.requestRender());

  // Templates: "creatures in my new template" auto-targeting and the save form's area picker.
  socket.on('measure:state', ({ settings, templates: list }) => {
    measureSettings = settings && typeof settings === 'object' ? settings : {};
    templates.clear();
    for (const t of list ?? []) templates.set(t.id, t);
    renderAreaOptions();
  });
  let followTimer = null;
  function onTemplate(t, added) {
    templates.set(t.id, t);
    renderAreaOptions();
    if (!enabled() || t.ownerId !== ctx.me?.id || !prefs.autoTemplate) return;
    if (added) followTemplateId = t.id;
    if (t.id !== followTemplateId) return;
    clearTimeout(followTimer);
    followTimer = setTimeout(() => {
      const ids = tokensInTemplate(t);
      setTargets(ids);
      if (added) ui.toast(ids.length ? `${ids.length} creature${ids.length === 1 ? '' : 's'} in the area targeted` : 'No creatures in the area');
      areaSelect.value = t.id;
    }, added ? 0 : 200);
  }
  socket.on('measure:template:added', (t) => onTemplate(t, true));
  socket.on('measure:template:updated', (t) => onTemplate(t, false));
  socket.on('measure:template:removed', ({ id }) => {
    templates.delete(id);
    if (followTemplateId === id) followTemplateId = null;
    renderAreaOptions();
  });

  function tokensInTemplate(t) {
    const fps = measureSettings[t.mapId ?? '_']?.feetPerSquare ?? 5;
    return [...tokens().values()]
      .filter((tok) => tok.mapId === t.mapId && ['tokens', 'gm', undefined].includes(tok.layer) && tokenInTemplate(t, tok, grid(), fps))
      .map((tok) => tok.id);
  }

  // ----------------------------------------------------------------- attacker
  function setAttacker(id) {
    attackerId = id;
    options = null;
    loadOptions();
    if (myTargets().length) setTargets(myTargets()); // re-send with the new source
    renderPanel();
  }
  bus.on('token:selected', (t) => {
    if (!t || !canControl(t) || t.id === attackerId) return;
    setAttacker(t.id);
  });

  let optionsLoading = null;
  function loadOptions() {
    if (optionsLoading?.id === attackerId) return optionsLoading.p;
    const p = fetchOptions().finally(() => {
      if (optionsLoading?.p === p) optionsLoading = null;
    });
    optionsLoading = { id: attackerId, p };
    return p;
  }
  async function fetchOptions() {
    const id = attackerId;
    if (!id) return;
    try {
      const res = await socket.request('combat:options', { tokenId: id });
      if (id === attackerId) {
        options = res;
        renderPanel();
      }
    } catch {
      options = { linked: false, attacks: [], spells: [] };
      renderPanel();
    }
  }

  // ----------------------------------------------------------------- panel
  const body = ui.section('combat', { id: 'automation', order: 15, title: 'Attack & damage' });
  body.classList.add('combat-panel');

  const targetBtn = el('button', { class: 'btn btn-sm btn-secondary', type: 'button', 'aria-pressed': 'false', title: 'Target tool (X): click tokens to target them', onclick: () => setTargetMode(!targetMode) }, '⌖ Target (X)');
  const modeBar = el('div', { class: 'combat-mode', role: 'radiogroup', 'aria-label': 'Roll mode' });
  for (const [value, label] of [['dis', 'Disadv.'], ['normal', 'Normal'], ['adv', 'Advantage']]) {
    modeBar.append(
      el('button', {
        class: 'btn btn-sm btn-ghost',
        type: 'button',
        role: 'radio',
        dataset: { mode: value },
        'aria-checked': String(mode === value),
        onclick: () => {
          mode = value;
          for (const b of modeBar.children) b.setAttribute('aria-checked', String(b.dataset.mode === mode));
        },
        text: label,
      })
    );
  }

  const top = el('div', { class: 'combat-top' });
  const attackList = el('div', { class: 'combat-attacks' });
  const concBox = el('div', { class: 'combat-conc' });
  const undoBtn = el('button', { class: 'btn btn-sm btn-ghost', type: 'button', onclick: undo }, '↶ Undo last damage');
  const offNote = el('p', { class: 'hint', hidden: true, text: 'Combat automation is turned off for this campaign.' });

  // Custom attack
  const cName = el('input', { type: 'text', maxlength: '60', placeholder: 'Attack', 'aria-label': 'Attack name' });
  const cHit = el('input', { type: 'number', min: '-20', max: '30', value: '5', 'aria-label': 'To hit bonus' });
  const cDmg = el('input', { type: 'text', maxlength: '60', placeholder: '1d8+3', 'aria-label': 'Damage dice' });
  const cType = el('input', { type: 'text', maxlength: '20', placeholder: 'slashing', 'aria-label': 'Damage type' });
  const custom = el(
    'details',
    { class: 'combat-custom' },
    el('summary', { text: 'Custom attack' }),
    el('div', { class: 'combat-grid' }, ui.field('Name', cName), ui.field('To hit', cHit), ui.field('Damage', cDmg), ui.field('Type', cType)),
    el('button', {
      class: 'btn btn-sm btn-primary',
      type: 'button',
      text: 'Roll attack',
      onclick: () => attack({ custom: { name: cName.value || 'Attack', toHit: Number(cHit.value) || 0, damage: cDmg.value.trim(), damageType: cType.value.trim() } }),
    })
  );

  // Saving throw effect
  const sLabel = el('input', { type: 'text', maxlength: '60', placeholder: 'Fireball', 'aria-label': 'Effect name' });
  const sAbility = el('select', { 'aria-label': 'Saving throw' }, ABILITIES.map((a) => el('option', { value: a.key, text: a.label })));
  sAbility.value = 'dex';
  const sDc = el('input', { type: 'number', min: '1', max: '40', value: '13', 'aria-label': 'Save DC' });
  const sDmg = el('input', { type: 'text', maxlength: '60', placeholder: '8d6', 'aria-label': 'Damage dice' });
  const sType = el('input', { type: 'text', maxlength: '20', placeholder: 'fire', 'aria-label': 'Damage type' });
  const sHalf = el('input', { type: 'checkbox', checked: true });
  const sConc = el('input', { type: 'checkbox' });
  const areaSelect = el('select', { 'aria-label': 'Affected creatures' });
  const spellPicks = el('div', { class: 'combat-spells' });
  const save = el(
    'details',
    { class: 'combat-save' },
    el('summary', { text: 'Saving throw effect' }),
    spellPicks,
    el(
      'div',
      { class: 'combat-grid' },
      ui.field('Effect', sLabel),
      ui.field('Save', sAbility),
      ui.field('DC', sDc),
      ui.field('Damage', sDmg),
      ui.field('Type', sType),
      ui.field('Creatures', areaSelect)
    ),
    el('label', { class: 'combat-check' }, sHalf, ' Half damage on a success'),
    el('label', { class: 'combat-check' }, sConc, ' Concentration'),
    el('button', { class: 'btn btn-sm btn-primary', type: 'button', text: 'Call for saves', onclick: callSaves })
  );

  const secretBox = el('input', {
    type: 'checkbox',
    checked: !!prefs.secret,
    onchange: () => {
      prefs.secret = secretBox.checked;
      savePrefs();
    },
  });
  const autoTplBox = el('input', {
    type: 'checkbox',
    checked: !!prefs.autoTemplate,
    onchange: () => {
      prefs.autoTemplate = autoTplBox.checked;
      savePrefs();
    },
  });
  const overrideBox = el('input', {
    type: 'checkbox',
    checked: !!prefs.override,
    onchange: () => {
      prefs.override = overrideBox.checked;
      savePrefs();
    },
  });
  const prefsRow = el(
    'div',
    { class: 'combat-prefs' },
    el('label', { class: 'combat-check' }, autoTplBox, ' Target creatures in my new templates'),
    ctx.isGM() ? el('label', { class: 'combat-check', title: 'Cards only the GM sees' }, secretBox, ' Secret (GM-only cards)') : null,
    ctx.isGM()
      ? el('label', { class: 'combat-check', title: 'Roll exactly the mode you pick: condition effects are not applied (the card says “GM override”)' }, overrideBox, ' Override conditions (my rolls)')
      : null
  );

  // The latest card I made, mirrored here so the result is visible without switching to Chat.
  const lastBox = el('div', { class: 'combat-last', 'aria-live': 'polite' });
  let lastMsg = null;
  function showLast(msg) {
    lastMsg = msg ?? null;
    ui.clear(lastBox);
    const node = lastMsg ? renderCard(lastMsg) : null;
    if (node) lastBox.append(el('div', { class: 'combat-last-label muted', text: 'Last result' }), node);
  }
  bus.on('chat:card', (msg) => msg && lastMsg && msg.id === lastMsg.id && showLast(msg));

  const quickTip = el('p', { class: 'hint combat-tip', text: 'Fastest: right-click (or long-press) a token, or point at it and press A, then pick an attack (1–9). It targets that token and rolls in one step.' });
  body.append(offNote, top, modeBar, attackList, quickTip, custom, save, concBox, el('div', { class: 'combat-actions' }, undoBtn), lastBox, prefsRow);

  function renderAreaOptions() {
    const prev = areaSelect.value;
    ui.clear(areaSelect);
    areaSelect.append(el('option', { value: '', text: 'My targets' }));
    for (const t of templates.values()) {
      if (t.mapId !== activeMapId() || (!ctx.isGM() && t.ownerId !== ctx.me?.id)) continue;
      areaSelect.append(el('option', { value: t.id, text: `In template: ${t.label || t.shape} ${t.size} ft` }));
    }
    areaSelect.value = [...areaSelect.options].some((o) => o.value === prev) ? prev : '';
  }

  function renderPanel() {
    offNote.hidden = enabled();
    for (const n of [top, modeBar, attackList, quickTip, custom, save, concBox, undoBtn, lastBox, prefsRow]) n.hidden = !enabled();
    const attacker = attackerId ? tokens().get(attackerId) : null;
    ui.clear(top);
    top.append(
      el('div', { class: 'combat-who' }, el('span', { class: 'muted', text: 'Acting: ' }), attacker ? el('strong', { text: attacker.name }) : el('span', { class: 'muted', text: 'select one of your tokens' })),
      el(
        'div',
        { class: 'combat-targets' },
        el('span', { class: 'muted', text: 'Targets: ' }),
        myTargets().length
          ? myTargets().map((id) => {
              const t = tokens().get(id);
              return el('button', { class: 'combat-chip', type: 'button', title: 'Remove target', onclick: () => toggleTarget(id) }, t?.name ?? '?', el('span', { 'aria-hidden': 'true', text: ' ×' }));
            })
          : el('span', { class: 'muted', text: 'none' })
      ),
      el('div', { class: 'combat-actions' }, targetBtn, myTargets().length ? el('button', { class: 'btn btn-sm btn-ghost', type: 'button', text: 'Clear', title: 'Shift+X', onclick: () => setTargets([]) }) : null)
    );

    ui.clear(attackList);
    if (attacker && options?.attacks?.length) {
      for (const a of options.attacks) {
        attackList.append(
          el(
            'button',
            { class: 'combat-attack', type: 'button', onclick: () => attack({ attackId: a.id }) },
            el('span', { class: 'combat-attack-name', text: a.name }),
            el('span', { class: 'combat-attack-meta', text: `${a.toHit >= 0 ? '+' : ''}${a.toHit}${a.damage ? ` · ${a.damage}` : ''}${a.damageType ? ` ${a.damageType}` : ''}` })
          )
        );
      }
    } else if (attacker && options && !options.linked) {
      attackList.append(el('p', { class: 'hint', text: 'Link a character sheet to this token for one-click attacks, or use a custom attack.' }));
    }

    ui.clear(spellPicks);
    if (options?.spells?.length) {
      for (const s of options.spells.slice(0, 12)) {
        spellPicks.append(
          el('button', {
            class: 'combat-chip',
            type: 'button',
            text: s.name,
            title: `Fill in ${s.name}`,
            onclick: () => {
              sLabel.value = s.name;
              sDmg.value = s.roll;
              sConc.checked = !!s.concentration;
              if (options.spellDC) sDc.value = String(options.spellDC);
            },
          })
        );
      }
    }
    if (options?.spellDC && !sDc.dataset.touched) sDc.value = String(options.spellDC);

    ui.clear(concBox);
    if (attacker) {
      const c = st.concentration[attacker.id];
      if (c) {
        concBox.append(
          el('span', { text: `◎ Concentrating${c.spell ? ` on ${c.spell}` : ''}` }),
          el('button', { class: 'btn btn-sm btn-ghost', type: 'button', text: 'End', onclick: () => concentrate(null) })
        );
      } else {
        const input = el('input', { type: 'text', maxlength: '60', placeholder: 'Spell', 'aria-label': 'Concentration spell' });
        concBox.append(input, el('button', { class: 'btn btn-sm btn-ghost', type: 'button', text: 'Concentrate', onclick: () => concentrate(input.value.trim() || 'a spell') }));
      }
    }
    undoBtn.disabled = !st.undo;
    undoBtn.textContent = st.undo ? `↶ Undo last damage (${st.undo})` : '↶ Undo last damage';
  }
  sDc.addEventListener('input', () => (sDc.dataset.touched = '1'));

  async function attack(what) {
    if (!attackerId) return ui.toast('Select the token that attacks first', { type: 'error' });
    if (!myTargets().length) return ui.toast('Target a token first (X)', { type: 'error' });
    try {
      const res = await socket.request('combat:attack', { attackerId, targetIds: myTargets(), mode, secret: ctx.isGM() && prefs.secret, override: ctx.isGM() && !!prefs.override, ...what });
      showLast(res.message);
    } catch (err) {
      fail(err);
    }
  }

  async function callSaves() {
    const payload = {
      sourceId: attackerId,
      ability: sAbility.value,
      dc: Number(sDc.value) || 10,
      damage: sDmg.value.trim(),
      damageType: sType.value.trim(),
      half: sHalf.checked,
      label: sLabel.value.trim(),
      concentration: sConc.checked,
      secret: ctx.isGM() && prefs.secret,
    };
    if (areaSelect.value) payload.templateId = areaSelect.value;
    else payload.targetIds = myTargets();
    try {
      const res = await socket.request('combat:save', payload);
      showLast(res.message);
    } catch (err) {
      fail(err);
    }
  }

  async function concentrate(spell) {
    if (!attackerId) return;
    try {
      await socket.request('combat:concentrate', { tokenId: attackerId, spell });
    } catch (err) {
      fail(err);
    }
  }

  async function undo() {
    try {
      const res = await socket.request('combat:undo', {});
      ui.toast(`Undid ${res.undone.amount} damage to ${res.undone.name}`, { type: 'success' });
    } catch (err) {
      fail(err);
    }
  }

  // GM automation settings
  if (ctx.isGM()) {
    const sbody = ui.section('combat', { id: 'automation-settings', order: 60, title: 'Automation settings' });
    const boxes = {};
    const row = (key, label, hint) => {
      boxes[key] = el('input', {
        type: 'checkbox',
        onchange: async () => {
          try {
            await socket.request('combat:settings', { [key]: boxes[key].checked });
          } catch (err) {
            fail(err);
          }
        },
      });
      return el('label', { class: 'combat-check', title: hint }, boxes[key], ` ${label}`);
    };
    sbody.append(
      row('enabled', 'Combat automation', 'Attack rolls vs AC, saving-throw cards, one-click damage'),
      row('playersApply', 'Players may apply their own damage', 'Otherwise only the GM applies damage'),
      row('concentration', 'Concentration checks', 'Prompt a CON save when a concentrating creature takes damage'),
      row('autoApply', 'Apply damage automatically once a hit is known', 'Hits against a known AC (or that you mark as hits) lose HP at once, with resist/vuln/immune from NPC sheets; Undo stays on the card')
    );
    // F-067: condition effects
    const selects = {};
    const choice = (key, label, opts, hint) => {
      selects[key] = el('select', {
        'aria-label': label,
        onchange: async () => {
          try {
            await socket.request('combat:settings', { [key]: selects[key].value });
          } catch (err) {
            fail(err);
          }
        },
      }, opts.map(([value, text]) => el('option', { value, text })));
      return el('label', { class: 'combat-check', title: hint }, `${label} `, selects[key]);
    };
    sbody.append(
      choice('conditions', 'Condition effects', [['auto', 'Automatic'], ['suggest', 'Suggest only'], ['off', 'Off']], 'SRD conditions change rolls: advantage/disadvantage, auto-crits, auto-failed saves, exhaustion. Suggest only shows the effect on the card but rolls as chosen.'),
      choice('exhaustionRules', 'Exhaustion', [['5.1', 'SRD 5.1 levels'], ['5.2', '−2 per level (5.2)']], 'How exhaustion levels affect d20 rolls and speed')
    );
    socket.on('combat:state', (s) => {
      for (const [k, box] of Object.entries(boxes)) box.checked = !!s.settings?.[k];
      for (const [k, sel] of Object.entries(selects)) if (s.settings?.[k]) sel.value = s.settings[k];
    });
  }

  // ----------------------------------------------------------------- prompts
  const promptHost = el('div', { class: 'combat-prompts', 'data-no-board-keys': '', 'aria-live': 'polite' });
  document.body.append(promptHost);
  const prompts = new Map(); // `${messageId}:${tokenId}` -> node
  socket.on('combat:prompt', (p) => {
    const key = `${p.messageId}:${p.tokenId}`;
    if (prompts.has(key)) return;
    const what = p.kind === 'concentration' ? `Concentration check (CON save) for ${p.name}` : `${abilityShort(p.ability)} save for ${p.name}${p.title ? ` — ${p.title}` : ''}`;
    const rollWith = async (m, btn) => {
      btn.disabled = true;
      try {
        await socket.request('combat:roll', { messageId: p.messageId, tokenId: p.tokenId, mode: m });
        close();
      } catch (err) {
        btn.disabled = false;
        fail(err);
      }
    };
    const btn = (label, m, cls = 'btn-ghost') => {
      const b = el('button', { class: `btn btn-sm ${cls}`, type: 'button', text: label });
      b.addEventListener('click', () => rollWith(m, b));
      return b;
    };
    const node = el(
      'div',
      { class: 'combat-prompt', role: 'dialog', 'aria-label': 'Roll requested' },
      el('div', { class: 'combat-prompt-text' }, el('strong', { text: what }), el('span', { class: 'muted', text: ` · DC ${p.dc}` })),
      p.autoFail ? el('div', { class: 'cc-why', text: 'This save fails automatically.' }) : null,
      p.why?.length ? el('div', { class: 'cc-why', text: p.why.join(' · ') }) : null,
      el('div', { class: 'combat-actions' }, btn('Roll', 'normal', 'btn-primary'), btn('Adv.', 'adv'), btn('Disadv.', 'dis'), el('button', { class: 'btn btn-sm btn-ghost', type: 'button', text: 'Later', onclick: () => close() }))
    );
    node.addEventListener('keydown', (ev) => ev.key === 'Escape' && close());
    function close() {
      node.remove();
      prompts.delete(key);
    }
    prompts.set(key, node);
    promptHost.append(node);
    ui.raise?.(promptHost);
  });
  // A save rolled elsewhere (chat card, another device) closes its prompt.
  bus.on('chat:card', (msg) => {
    for (const t of msg?.card?.targets ?? []) {
      if (t.save) {
        prompts.get(`${msg.id}:${t.tokenId}`)?.remove();
        prompts.delete(`${msg.id}:${t.tokenId}`);
      }
    }
  });

  // ----------------------------------------------------------------- chat cards
  async function act(event, payload, button) {
    if (button) button.disabled = true;
    try {
      await socket.request(event, payload);
    } catch (err) {
      if (button) button.disabled = false;
      fail(err);
    }
  }

  const dieTitle = (r) => r?.text ?? '';
  const MODE_WORD = { adv: 'Advantage', dis: 'Disadvantage', normal: 'Normal roll' };

  /**
   * F-067 "why" line for one target row: condition reasons (already redacted by the
   * server), the mode they produce, "suggested" in suggest-only rooms, GM override.
   */
  function whyLine(c, t) {
    if (c.conditions === 'override') return el('div', { class: 'cc-why is-override', text: 'GM override: conditions ignored' });
    const reasons = [...(c.kind === 'attack' ? (c.why ?? []) : []), ...(t.why ?? [])];
    const parts = describeReasons(reasons, { cancelled: !!t.cancelled });
    if (c.conditions === 'suggest' && t.suggested) {
      const sug = [];
      if (t.suggested.autoFail) sug.push('automatic failure');
      else if (t.suggested.mode && t.suggested.mode !== (t.mode ?? t.save?.mode ?? 'normal')) sug.push(MODE_WORD[t.suggested.mode].toLowerCase());
      if (t.suggested.autoCrit && t.hit) sug.push('a critical hit');
      if (!parts.length && !sug.length) return null;
      return el('div', { class: 'cc-why is-suggest' }, el('strong', { text: sug.length ? `Suggested: ${sug.join(', ')}` : 'Conditions' }), parts.length ? ` — ${parts.join('; ')}` : '');
    }
    const mode = t.mode ?? t.save?.mode;
    // Reasons hidden from this viewer still leave the mode visible in the dice: say only that.
    if (!parts.length && mode && mode !== 'normal' && c.conditions === 'auto') parts.push(MODE_WORD[mode]);
    if (!parts.length) return null;
    return el('div', { class: 'cc-why', title: 'Condition effects (SRD)' }, parts.join(' · '));
  }
  const signed = (n) => `${n >= 0 ? '+' : ''}${n}`;

  function applyControls(msg, t) {
    const c = msg.card;
    if (t.applied && !t.applied.undone) {
      const m = t.applied.mult === 1 ? '' : t.applied.mult === 0 ? ' (immune)' : t.applied.mult === 0.5 ? ' (½)' : ' (×2)';
      return el('div', { class: 'cc-applied' }, `−${t.applied.amount} applied${m}`, t.applied.droppedConcentration ? el('span', { class: 'cc-note', text: ' · concentration lost' }) : null);
    }
    if (!c.perm?.apply) return t.applied?.undone ? el('div', { class: 'cc-applied is-undone', text: 'Damage undone' }) : null;
    if (c.kind === 'attack' && !t.hit) return null;
    if (c.kind === 'save' && !c.damageRoll) return null;
    const wrap = el('div', { class: 'cc-apply', role: 'group', 'aria-label': `Apply damage to ${t.name}` });
    for (const b of MULT_BUTTONS) {
      const btn = el('button', {
        class: `btn btn-sm ${b.mult === 1 ? 'btn-primary' : 'btn-ghost'}${t.suggest === b.mult ? ' is-suggested' : ''}`,
        type: 'button',
        title: t.suggest === b.mult ? `${b.title} (suggested by its stat block)` : b.title,
        text: b.label,
      });
      btn.addEventListener('click', () => act('combat:apply', { messageId: msg.id, tokenId: t.tokenId, mult: b.mult }, btn));
      wrap.append(btn);
    }
    if (t.applied?.undone) wrap.prepend(el('span', { class: 'cc-note', text: 'undone · ' }));
    return wrap;
  }

  function attackRow(msg, t) {
    const c = msg.card;
    const result = t.crit ? 'Critical hit' : t.fumble ? 'Natural 1 — miss' : t.hit === true ? 'Hit' : t.hit === false ? 'Miss' : 'Hit?';
    const cls = t.crit ? 'is-crit' : t.hit === true ? 'is-hit' : t.hit === false ? 'is-miss' : 'is-unknown';
    const resolve =
      c.perm?.resolve && t.hit === null
        ? el(
            'span',
            { class: 'cc-resolve' },
            ...[true, false].map((hit) => {
              const b = el('button', { class: 'btn btn-sm btn-ghost', type: 'button', text: hit ? 'Hit' : 'Miss' });
              b.addEventListener('click', () => act('combat:resolve', { messageId: msg.id, tokenId: t.tokenId, hit }, b));
              return b;
            })
          )
        : null;
    return el(
      'li',
      { class: `cc-target ${cls}` },
      el(
        'div',
        { class: 'cc-line' },
        el('span', { class: 'cc-name', text: t.name }),
        t.attack ? el('span', { class: 'cc-roll', title: dieTitle(t.attack), text: String(t.attack.total) }) : null,
        t.ac !== undefined && t.ac !== null ? el('span', { class: 'cc-ac', text: `vs AC ${t.ac}` }) : null,
        el('span', { class: `cc-result ${cls}`, text: result }),
        resolve
      ),
      t.damage ? el('div', { class: 'cc-damage', title: dieTitle(t.damage) }, el('strong', { text: String(t.damage.total) }), ` ${c.damageType || 'damage'}${t.crit ? ' (crit dice doubled)' : t.autoCrit && t.hit === null ? ' (critical if it hits)' : ''}`) : null,
      // F-068: class-feature dice in this damage (Rage, Hunter's Mark...) and added after the roll (Sneak Attack, Smite...).
      t.bonus?.length || t.extra?.length
        ? el('div', { class: 'cc-sub muted cc-bonus', text: `incl. ${[...(t.bonus ?? []), ...(t.extra ?? []).map((e) => `${e.label} ${e.total}${e.type ? ` ${e.type}` : ''}`)].join(', ')}` })
        : null,
      whyLine(c, t),
      applyControls(msg, t),
      rowActions(msg, t)
    );
  }

  /** F-068: buttons other modules add to an attack row: ctx.state.combatRowActions = [(message, target) => Node | null]. */
  function rowActions(msg, t) {
    const nodes = [];
    for (const fn of ctx.state.combatRowActions ?? []) {
      try {
        const n = fn(msg, t);
        if (n) nodes.push(n);
      } catch (err) {
        console.error('[combat] row action failed', err);
      }
    }
    return nodes.length ? el('div', { class: 'cc-row-actions' }, nodes) : null;
  }

  function saveRow(msg, t) {
    const c = msg.card;
    const canRoll = c.perm?.roll?.includes(t.tokenId);
    let status;
    if (t.save) {
      status = el(
        'span',
        { class: `cc-result ${t.save.success ? 'is-hit' : 'is-miss'}` },
        t.save.total !== undefined ? el('span', { class: 'cc-roll', title: dieTitle(t.save.roll), text: String(t.save.total) }) : null,
        t.save.success ? ' Success' : t.save.auto ? ' Failure (automatic)' : ' Failure'
      );
    } else if (canRoll) {
      const b = el('button', { class: 'btn btn-sm btn-primary', type: 'button', text: 'Roll save' });
      b.addEventListener('click', () => act('combat:roll', { messageId: msg.id, tokenId: t.tokenId }, b));
      status = b;
    } else status = el('span', { class: 'cc-result is-unknown', text: 'Waiting…' });
    const resolve =
      c.perm?.resolve && !t.save
        ? el(
            'span',
            { class: 'cc-resolve' },
            ...[true, false].map((success) => {
              const b = el('button', { class: 'btn btn-sm btn-ghost', type: 'button', title: success ? 'Mark as saved' : 'Mark as failed', text: success ? '✓' : '✗' });
              b.addEventListener('click', () => act('combat:resolve', { messageId: msg.id, tokenId: t.tokenId, success }, b));
              return b;
            })
          )
        : null;
    const extra =
      c.kind === 'concentration'
        ? el('div', { class: 'cc-damage' }, `DC ${t.dc} (took ${t.damage})`, t.dropped ? el('strong', { class: 'cc-note', text: ' · concentration lost' }) : t.save?.success ? ' · holds' : '')
        : null;
    return el('li', { class: 'cc-target' }, el('div', { class: 'cc-line' }, el('span', { class: 'cc-name', text: t.name }), status, resolve), extra, whyLine(c, t), c.kind === 'save' ? applyControls(msg, t) : null);
  }

  function renderCard(msg) {
    const c = msg.card;
    if (!c || !Array.isArray(c.targets)) return null;
    const icon = c.kind === 'attack' ? '⚔' : c.kind === 'save' ? '✦' : '◎';
    let sub = '';
    // Cards with condition effects roll each target in its own mode (shown in the row); older ones in the chosen one.
    const chosen = c.conditions === 'auto' ? null : c.mode;
    if (c.kind === 'attack') sub = `${c.source?.name ?? ''}${chosen === 'adv' ? ' · advantage' : chosen === 'dis' ? ' · disadvantage' : ''}`;
    if (c.kind === 'save') sub = `${abilityShort(c.ability)} save DC ${c.dc}${c.damageRoll ? (c.half ? ' · half on success' : ' · none on success') : ''}${c.source ? ` · ${c.source.name}` : ''}`;
    if (c.kind === 'concentration') sub = 'CON save to keep concentrating';
    const list = el('ul', { class: 'cc-targets' }, c.targets.map((t) => (c.kind === 'attack' ? attackRow(msg, t) : saveRow(msg, t))));
    const footer = [];
    if (c.kind === 'save' && c.perm?.resolve && c.targets.some((t) => !t.save && c.perm.roll.includes(t.tokenId))) {
      const b = el('button', { class: 'btn btn-sm btn-ghost', type: 'button', text: 'Roll NPC saves' });
      b.addEventListener('click', () => act('combat:roll', { messageId: msg.id, npcs: true }, b));
      footer.push(b);
    }
    const pendingApply = c.targets.filter((t) => !(t.applied && !t.applied.undone) && (c.kind === 'attack' ? t.hit : c.kind === 'save' && !!c.damageRoll));
    if (c.perm?.apply && c.kind !== 'concentration' && pendingApply.length > 1) {
      const b = el('button', { class: 'btn btn-sm btn-secondary', type: 'button', text: `Apply to all (${pendingApply.length})` });
      b.addEventListener('click', () => act('combat:applyAll', { messageId: msg.id }, b));
      footer.push(b);
    }
    return el(
      'div',
      { class: `combat-card kind-${c.kind}${c.secret ? ' is-secret' : ''}` },
      el(
        'div',
        { class: 'cc-head' },
        el('span', { class: 'cc-icon', 'aria-hidden': 'true', text: icon }),
        el('span', { class: 'cc-title', text: c.title || 'Combat' }),
        c.secret ? el('span', { class: 'cc-badge', text: 'GM only' }) : null
      ),
      sub ? el('div', { class: 'cc-sub', text: sub }) : null,
      c.kind === 'attack' && c.toHit !== undefined ? el('div', { class: 'cc-sub muted', text: `Attack ${signed(c.toHit)}${c.damageExpr ? ` · ${c.damageExpr}` : ''}` }) : null,
      c.damageRoll ? el('div', { class: 'cc-damage cc-shared', title: dieTitle(c.damageRoll) }, 'Damage ', el('strong', { text: String(c.damageRoll.total) }), ` ${c.damageType || ''}`) : null,
      list,
      footer.length ? el('div', { class: 'combat-actions' }, footer) : null
    );
  }

  ctx.state.chatCards ??= {};
  ctx.state.chatCards.combat = renderCard;
  ctx.state.combatTargets = () => [...myTargets()]; // F-068: read-only, the ids I target

  renderAreaOptions();
  renderPanel();
  // MULTIPLIERS is the server's accepted list; keep the buttons in step.
  if (MULT_BUTTONS.some((b) => !MULTIPLIERS.includes(b.mult))) console.warn('[combat] unknown multiplier button');
}
