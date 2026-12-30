// "My turn" helper (F-070), client side: the turn HUD (a dock on the board on
// desktop, a bottom card on phones), the off-turn reaction pill, the "you're
// up next" heads-up and opportunity-attack prompts. The rules and the turn
// state live on the server (server/modules/turnhelper); this module is UI.
//
//   HUD          action / bonus action / reaction pips (click to mark), movement
//                (feet used from token drags, Dash, difficult terrain, stand up),
//                one-click attacks (combat quick-attack flow, target pre-filled:
//                my targets, else the last one, else the nearest visible hostile),
//                spells (the sheets cast dialog), class actions, the SRD actions,
//                start-of-turn reminders, End turn (Shift+E).
//   GM           the same HUD while an NPC acts; Combat → Turn helper settings.
//   Sound        a soft chime through the audio module's SFX bus (mute applies),
//                vibration on phones, a system notification when the tab is hidden;
//                each can be turned off (Combat → Turn helper).
// Socket: turnhelper:state / turnhelper:oa / turnhelper:oaGone in; turnhelper:* out.

import { SRD_ACTIONS, CUNNING_ACTIONS, feet, nextEntry } from './turnhelper-logic.js';
import { classifyAttack, tokenDistanceFt } from './conditions-rules.js';

const PREF_KEY = 'rollhaven:turnhelper';
const DEFAULT_PREFS = { sound: true, vibrate: true, notify: false, upNext: true, collapsed: false };
const SLOT_ICON = { action: '◆', bonus: '◇', reaction: '↺', free: '✦' };

export function init(ctx) {
  const { el, ui, socket, bus, board } = ctx;
  if (ctx.me?.role === 'spectator') return;
  ui.stylesheet('/css/modules/turnhelper.css');

  const prefs = (() => {
    try {
      return { ...DEFAULT_PREFS, ...JSON.parse(localStorage.getItem(PREF_KEY) ?? '{}') };
    } catch {
      return { ...DEFAULT_PREFS };
    }
  })();
  const savePrefs = () => {
    try {
      localStorage.setItem(PREF_KEY, JSON.stringify(prefs));
    } catch {
      /* private mode */
    }
  };

  let th = { settings: {}, turn: null, reactions: {} };
  let ini = { active: false, entries: [], turnId: null, round: 0 };
  let combat = { targets: [], settings: {} };
  const optionsCache = new Map(); // tokenId -> Promise<combat:options>
  const lastTarget = new Map(); // attacker tokenId -> target tokenId
  let spellRows = { sheetId: null, rows: [] };
  let announcedTurn = null;
  let announcedNext = null;
  let busy = false;
  let measureSettings = {};
  socket.on('measure:state', ({ settings } = {}) => (measureSettings = settings ?? {}));

  const tokens = () => ctx.state.tokens ?? new Map();
  const activeMapId = () => ctx.state.map?.active?.id ?? null;
  const grid = () => ctx.state.map?.grid ?? { size: 70, offsetX: 0, offsetY: 0 };
  const playerRole = (id) => (ctx.players ?? []).find((p) => p.id === id)?.role ?? null;
  const isNpcToken = (t) => !t.ownerId || playerRole(t.ownerId) === 'gm';
  const fail = (err) => ui.toast(err?.message ?? String(err), { type: 'error' });
  const myTurn = () => th.turn && (!ctx.isGM() || th.turn.npc) ? th.turn : null;

  // ---------------------------------------------------------------- DOM
  const host = board.canvas?.parentElement ?? document.getElementById('board') ?? document.body;
  const hud = el('section', { class: 'th-hud', 'data-no-board-keys': '', role: 'region', 'aria-label': 'Your turn', hidden: true });
  const pill = el('div', { class: 'th-pill', 'data-no-board-keys': '', role: 'status', hidden: true });
  const oaBox = el('div', { class: 'th-oa', 'data-no-board-keys': '', role: 'alertdialog', 'aria-label': 'Opportunity attack', hidden: true });
  host.append(hud, pill, oaBox);
  // Screen readers: the shared live regions of the a11y module (ctx.ui.announce), never our own.
  const announce = (text, opts) => ctx.ui.announce?.(text, opts);

  // ---------------------------------------------------------------- sound & notification
  function turnAlert(t) {
    if (prefs.sound) ctx.state.audio?.playLocalSfx?.('magic', 0.45);
    if (prefs.vibrate) navigator.vibrate?.([90, 60, 140]);
    if (prefs.notify && document.hidden && 'Notification' in window && Notification.permission === 'granted') {
      try {
        new Notification('Your turn', { body: `${t.name} is up · ${ctx.room?.name ?? 'Rollhaven'}`, tag: 'rollhaven-turn', icon: '/favicon.svg' });
      } catch {
        /* notifications unavailable */
      }
    }
  }

  // ---------------------------------------------------------------- targets
  const myTargets = () => combat.targets?.find((t) => t.by === ctx.me?.id)?.ids ?? [];
  function measureOpts() {
    const ms = measureSettings[activeMapId()] ?? {};
    return { grid: grid(), feetPerSquare: ms.feetPerSquare ?? 5, diagonal: ms.diagonal ?? '5' };
  }
  /** Hostile tokens I know of on this scene: NPCs for a player's character, PCs for an NPC. */
  function hostiles(me) {
    const npc = isNpcToken(me);
    return [...tokens().values()].filter((t) => t.id !== me.id && t.mapId === me.mapId && (t.layer ?? 'tokens') !== 'map' && (t.layer ?? 'tokens') !== 'objects' && isNpcToken(t) !== npc);
  }
  /** Target for a one-click attack: my targets, else the last one, else the nearest visible hostile. */
  function pickTargets(me) {
    const mine = myTargets().filter((id) => tokens().get(id)?.mapId === me.mapId && id !== me.id);
    if (mine.length) return mine;
    const last = lastTarget.get(me.id);
    if (last && tokens().get(last)?.mapId === me.mapId) return [last];
    let best = null;
    let bestFt = Infinity;
    for (const t of hostiles(me)) {
      const ft = tokenDistanceFt(me, t, measureOpts()) ?? Infinity;
      if (ft < bestFt) [best, bestFt] = [t, ft];
    }
    return best ? [best.id] : [];
  }
  const distanceTo = (me, id) => {
    const t = tokens().get(id);
    return t ? tokenDistanceFt(me, t, measureOpts()) : null;
  };

  function optionsOf(tokenId) {
    if (!optionsCache.has(tokenId)) {
      optionsCache.set(
        tokenId,
        socket.request('combat:options', { tokenId }).catch(() => ({ linked: false, attacks: [], spells: [] }))
      );
    }
    return optionsCache.get(tokenId);
  }
  for (const ev of ['sheets:changed', 'sheets:replaced', 'sheets:removed', 'sheets:upsert']) socket.on(ev, () => optionsCache.clear());
  socket.on('sheetlink:state', () => optionsCache.clear());

  async function attackWith(t, attack, targets) {
    if (busy) return;
    const me = tokens().get(t.tokenId);
    const ids = targets ?? (me ? pickTargets(me) : []);
    if (!ids.length) return ui.toast('No target: press X over a creature to target it', { type: 'error' });
    busy = true;
    try {
      if (ids.join() !== myTargets().join()) await socket.request('combat:target', { tokenIds: ids, sourceId: t.tokenId });
      await socket.request('combat:attack', { attackerId: t.tokenId, targetIds: ids, attackId: attack.id, mode: 'normal' });
      lastTarget.set(t.tokenId, ids[0]);
    } catch (err) {
      fail(err);
    } finally {
      busy = false;
    }
  }

  async function call(event, data, okText) {
    try {
      const res = await socket.request(event, data);
      if (res?.state) apply(res.state);
      if (okText) announce(okText);
      return res;
    } catch (err) {
      fail(err);
      return null;
    }
  }

  // ---------------------------------------------------------------- spells of the linked sheet
  async function loadSpells(sheetId) {
    if (!sheetId || !ctx.state.sheets?.get) return (spellRows = { sheetId, rows: [] });
    if (spellRows.sheetId === sheetId && spellRows.at > Date.now() - 15000) return spellRows;
    try {
      const doc = await ctx.state.sheets.get(sheetId);
      const rows = (doc?.data?.spells ?? []).filter((s) => s.level === 0 || s.prepared || s.always).slice(0, 24);
      spellRows = { sheetId, rows, at: Date.now() };
    } catch {
      spellRows = { sheetId, rows: [], at: Date.now() };
    }
    return spellRows;
  }

  // ---------------------------------------------------------------- HUD
  function pip(label, slot, used, title, onClick, extra) {
    return el(
      'button',
      { type: 'button', class: `th-pip th-pip-${slot}${used ? ' is-used' : ''}`, 'aria-pressed': String(!!used), title, 'data-focus': `pip-${slot}`, onclick: onClick },
      el('span', { class: 'th-pip-dot', 'aria-hidden': 'true', text: SLOT_ICON[slot] }),
      el('span', { class: 'th-pip-label', text: label }),
      extra ? el('span', { class: 'th-pip-extra', text: extra }) : null
    );
  }

  function avatar(t) {
    const tok = tokens().get(t.tokenId);
    const box = el('span', { class: 'th-avatar', 'aria-hidden': 'true' });
    if (tok?.image) box.append(el('img', { src: tok.image, alt: '' }));
    else {
      box.textContent = (t.name || '?').trim().charAt(0).toUpperCase();
      box.style.background = tok?.color ?? '#8b1e1e';
    }
    return box;
  }

  function group(title, ...kids) {
    const list = kids.flat().filter(Boolean);
    if (!list.length) return null;
    return el('div', { class: 'th-group' }, el('h3', { class: 'th-group-title', text: title }), el('div', { class: 'th-chips' }, list));
  }

  function render() {
    const t = myTurn();
    renderPill();
    if (!t) {
      hud.hidden = true;
      document.body.classList.remove('th-has-hud');
      return;
    }
    const focusKey = hud.contains(document.activeElement) ? document.activeElement?.dataset?.focus : null;
    ui.clear(hud);
    hud.hidden = false;
    document.body.classList.add('th-has-hud');
    hud.classList.toggle('is-collapsed', !!prefs.collapsed);
    hud.classList.toggle('is-npc', !!t.npc);
    hud.setAttribute('aria-label', t.npc ? `${t.name}’s turn` : 'Your turn');
    const eco = t.eco;
    const blocked = !t.canAct.actions;

    // Header
    const endBtn = el('button', { type: 'button', class: 'btn btn-primary btn-sm th-end', 'data-focus': 'end', title: 'End turn (Shift+E)', onclick: endTurn }, 'End turn', el('kbd', { class: 'th-kbd', text: '⇧E' }));
    const head = el(
      'header',
      { class: 'th-head' },
      avatar(t),
      el('div', { class: 'th-title' }, el('div', { class: 'th-eyebrow', text: `${t.npc ? 'NPC turn' : 'Your turn'} · Round ${t.round}` }), el('h2', { class: 'th-name', text: t.name })),
      el('button', {
        type: 'button',
        class: 'btn btn-ghost btn-sm th-collapse',
        'data-focus': 'collapse',
        'aria-expanded': String(!prefs.collapsed),
        'aria-label': prefs.collapsed ? 'Show the turn helper' : 'Fold the turn helper',
        text: prefs.collapsed ? '▴' : '▾',
        onclick: () => {
          prefs.collapsed = !prefs.collapsed;
          savePrefs();
          render();
        },
      }),
      endBtn
    );
    hud.append(head);

    // Economy + movement (always visible, also folded)
    const actionsLeft = Math.max(0, eco.actions - eco.actionsUsed);
    const actionExtra = eco.attacksLeft > 0 ? `${eco.attacksLeft} attack${eco.attacksLeft > 1 ? 's' : ''} left` : eco.actions > 1 ? `${actionsLeft}/${eco.actions}` : null;
    const pips = el(
      'div',
      { class: 'th-pips', role: 'group', 'aria-label': 'Action economy' },
      pip('Action', 'action', actionsLeft === 0, actionsLeft ? 'Action available: click to mark it used' : 'Action used: click to give it back', () => call('turnhelper:use', { tokenId: t.tokenId, slot: 'action', used: actionsLeft > 0 }), actionExtra),
      pip('Bonus', 'bonus', eco.bonus, eco.bonus ? 'Bonus action used: click to give it back' : 'Bonus action available: click to mark it used', () => call('turnhelper:use', { tokenId: t.tokenId, slot: 'bonus', used: !eco.bonus })),
      pip('Reaction', 'reaction', !t.reaction, t.reaction ? 'Reaction available: click to mark it used' : 'Reaction used (back at the start of your next turn)', () =>
        t.reaction ? call('turnhelper:use', { tokenId: t.tokenId, slot: 'reaction', used: true }) : ctx.isGM() && call('turnhelper:use', { tokenId: t.tokenId, slot: 'reaction', used: false })
      )
    );
    const pct = t.budget > 0 ? Math.min(100, (t.used / t.budget) * 100) : t.used > 0 ? 100 : 0;
    const moveText = t.budget > 0 ? `${feet(t.used)} / ${feet(t.budget)}` : `Speed 0${t.speedReasons.length ? ` (${t.speedReasons.join(', ')})` : ''}`;
    const move = el(
      'div',
      { class: `th-move${t.over ? ' is-over' : ''}` },
      el('div', { class: 'th-move-row' }, el('span', { class: 'th-move-label', text: 'Movement' }), el('span', { class: 'th-move-num', text: moveText }), eco.dash ? el('span', { class: 'th-tag', text: `Dash${eco.dash > 1 ? ` ×${eco.dash}` : ''}` }) : null, eco.disengaged ? el('span', { class: 'th-tag', text: 'Disengaged' }) : null, t.dodging ? el('span', { class: 'th-tag', text: 'Dodging' }) : null),
      el('div', { class: 'th-bar', role: 'meter', 'aria-label': 'Movement used', 'aria-valuemin': '0', 'aria-valuemax': String(t.budget), 'aria-valuenow': String(Math.min(t.used, t.budget)), 'aria-valuetext': `${feet(t.used)} of ${feet(t.budget)} used${t.over ? ', over your speed' : ''}` }, el('span', { class: 'th-bar-fill', style: { width: `${pct}%` } })),
      t.over ? el('div', { class: 'th-over', text: `${feet(t.used - t.budget)} over your movement` }) : null
    );
    const moveTools = el(
      'div',
      { class: 'th-move-tools' },
      el('button', {
        type: 'button',
        class: `btn btn-sm th-toggle${t.difficult ? ' is-on' : ''}`,
        'aria-pressed': String(t.difficult),
        'data-focus': 'difficult',
        title: 'Difficult terrain: every foot costs 2 feet (for the moves you make from now on)',
        text: t.difficult ? '⛰ Difficult ×2' : '⛰ Difficult terrain',
        onclick: () => call('turnhelper:terrain', { tokenId: t.tokenId, difficult: !t.difficult }, t.difficult ? 'Normal terrain' : 'Difficult terrain: moves cost double'),
      }),
      t.prone ? el('button', { type: 'button', class: 'btn btn-sm btn-secondary', 'data-focus': 'standup', disabled: t.left < t.standUpCost || t.speed <= 0, title: 'Stand up: costs half your speed', text: `Stand up (${feet(t.standUpCost)})`, onclick: () => call('turnhelper:standup', { tokenId: t.tokenId }, 'Standing up') }) : null,
      ctx.isGM() ? el('button', { type: 'button', class: 'btn btn-sm btn-ghost', 'data-focus': 'reset', title: 'Count movement from here again', text: '↺ Reset', onclick: () => call('turnhelper:resetMove', { tokenId: t.tokenId }) }) : null
    );
    hud.append(el('div', { class: 'th-core' }, pips, move, moveTools));

    // Reminders
    if (t.reminders.length) {
      hud.append(
        el(
          'ul',
          { class: 'th-reminders', 'aria-label': 'Reminders' },
          t.reminders.map((r) =>
            el(
              'li',
              { class: `th-rem th-rem-${r.kind}`, ...(r.condition && r.condition !== 'exhaustion' ? { 'data-condition': r.condition } : {}) },
              el('span', { text: r.text }),
              r.action === 'deathsave' && t.sheetId ? el('button', { type: 'button', class: 'btn btn-sm btn-secondary', text: 'Roll death save', onclick: () => socket.request('sheets:roll', { id: t.sheetId, kind: 'deathsave' }).catch(fail) }) : null
            )
          )
        )
      );
    }
    if (prefs.collapsed) {
      restoreFocus(focusKey);
      return;
    }

    // Options (attacks, spells, class, SRD actions)
    const opts = el('div', { class: 'th-options' });
    hud.append(opts);
    const me = tokens().get(t.tokenId);
    const targetIds = me ? pickTargets(me) : [];
    const tName = targetIds.length ? targetIds.map((id) => tokens().get(id)?.name ?? '?').join(', ') : null;
    const tFt = me && targetIds.length === 1 ? distanceTo(me, targetIds[0]) : null;
    opts.append(
      el(
        'div',
        { class: 'th-target' },
        el('span', { class: 'th-target-label', text: 'Target' }),
        el('strong', { text: tName ?? 'none' }),
        tFt !== null ? el('span', { class: 'muted', text: ` · ${feet(tFt)}` }) : null,
        el('span', { class: 'th-hint', text: tName ? (myTargets().length ? '' : ' (nearest)') : ' Press X over a creature' })
      )
    );
    const attacksBox = el('div', { class: 'th-group-slot' });
    const spellsBox = el('div', { class: 'th-group-slot' });
    opts.append(attacksBox, spellsBox);

    optionsOf(t.tokenId).then((o) => {
      if (!hud.contains(attacksBox)) return;
      const attacks = (o?.attacks ?? []).filter((a) => a.kind !== 'spell').slice(0, 9);
      const noAttack = blocked || (eco.attacksLeft === 0 && actionsLeft === 0);
      const chips = attacks.map((a, i) => {
        const melee = !classifyAttack({ range: a.range, kind: a.kind }).ranged;
        const reach = classifyAttack({ range: a.range, kind: a.kind }).reachFt ?? 5;
        const far = melee && tFt !== null && tFt > reach;
        return el(
          'button',
          {
            type: 'button',
            class: `th-chip th-chip-attack${far ? ' is-far' : ''}`,
            disabled: noAttack,
            'data-focus': `atk-${a.id}`,
            title: `${a.name}: ${a.toHit >= 0 ? '+' : ''}${a.toHit} to hit${a.damage ? `, ${a.damage}${a.damageType ? ` ${a.damageType}` : ''}` : ''}${far ? ` (target is ${feet(tFt)} away, reach ${feet(reach)})` : ''}`,
            onclick: () => attackWith(t, a),
          },
          el('span', { class: 'th-chip-icon', 'aria-hidden': 'true', text: melee ? '⚔' : '➶' }),
          el('span', { text: a.name }),
          el('span', { class: 'th-chip-sub', text: `${a.toHit >= 0 ? '+' : ''}${a.toHit}` }),
          i < 9 ? null : null
        );
      });
      if (!o?.linked) chips.push(el('span', { class: 'th-hint', text: 'Link a character sheet for one-click attacks and spells.' }));
      attacksBox.replaceChildren(group(`Attack${eco.attacksLeft > 0 ? ` · ${eco.attacksLeft} left` : t.attacksPerAction > 1 ? ` · ${t.attacksPerAction} per action` : ''}`, chips) ?? '');
      restoreFocus(focusKey);
    });
    if (t.sheetId) {
      loadSpells(t.sheetId).then(({ rows }) => {
        if (!hud.contains(spellsBox) || !rows.length) return;
        spellsBox.replaceChildren(
          group(
            'Spells',
            rows.map((s) =>
              el(
                'button',
                { type: 'button', class: 'th-chip th-chip-spell', 'data-focus': `sp-${s.id}`, disabled: blocked, title: `Cast ${s.name}${s.level ? ` (level ${s.level})` : ' (cantrip)'}`, onclick: () => ctx.state.spells?.cast?.(t.sheetId, s.id) },
                el('span', { class: 'th-chip-icon', 'aria-hidden': 'true', text: '✧' }),
                el('span', { text: s.name }),
                s.concentration ? el('span', { class: 'th-chip-sub', title: 'Concentration', text: 'C' }) : null
              )
            )
          ) ?? ''
        );
        restoreFocus(focusKey);
      });
    }
    if (t.features.length) {
      opts.append(
        group(
          'Class',
          t.features.map((f) =>
            el(
              'button',
              {
                type: 'button',
                class: 'th-chip th-chip-feature',
                'data-focus': `ft-${f.id}`,
                disabled: blocked || (f.cost > 0 && f.left < f.cost) || (f.slot === 'bonus' && eco.bonus) || (f.slot === 'action' && actionsLeft === 0) || (f.slot === 'reaction' && !t.reaction) || (f.id === 'action-surge' && eco.surged),
                title: `${f.label}: ${f.slot === 'free' ? 'no action' : f.slot === 'bonus' ? 'bonus action' : f.slot}${f.cost ? `, ${f.left}/${f.max} left` : ''}`,
                onclick: () => call('turnhelper:feature', { tokenId: t.tokenId, id: f.id }, f.label),
              },
              el('span', { class: 'th-chip-icon', 'aria-hidden': 'true', text: SLOT_ICON[f.slot] }),
              el('span', { text: f.label }),
              f.cost ? el('span', { class: 'th-chip-sub', text: `${f.left}/${f.max}` }) : null
            )
          )
        )
      );
    }
    opts.append(
      group(
        'Actions',
        SRD_ACTIONS.map((a) => {
          const canBonus = t.cunning && CUNNING_ACTIONS.includes(a.id) && !eco.bonus;
          const btn = el(
            'button',
            { type: 'button', class: 'th-chip th-chip-srd', 'data-focus': `srd-${a.id}`, disabled: blocked || actionsLeft === 0, title: `${a.label}: ${a.text}`, onclick: () => srdAction(t, a, false) },
            el('span', { class: 'th-chip-icon', 'aria-hidden': 'true', text: a.icon }),
            el('span', { text: a.label })
          );
          if (!canBonus) return btn;
          return el('span', { class: 'th-split' }, btn, el('button', { type: 'button', class: 'th-chip th-chip-bonus', 'data-focus': `srdb-${a.id}`, disabled: blocked, title: `${a.label} as a bonus action (Cunning Action)`, 'aria-label': `${a.label} as a bonus action`, text: '◇', onclick: () => srdAction(t, a, true) }));
        })
      )
    );
    if (eco.taken.length || eco.over.length) {
      opts.append(el('p', { class: 'th-log' }, el('span', { class: 'muted', text: 'This turn: ' }), eco.taken.join(' · '), eco.over.length ? el('span', { class: 'th-over', text: ` (beyond your actions: ${eco.over.join(', ')})` }) : null));
    }
    restoreFocus(focusKey);
  }

  function restoreFocus(key) {
    if (!key) return;
    const node = hud.querySelector(`[data-focus="${CSS.escape(key)}"]`);
    if (node && !node.disabled) node.focus({ preventScroll: true });
  }

  async function srdAction(t, a, bonus) {
    let note;
    if (a.id === 'ready') {
      note = await askTrigger();
      if (note === null) return;
    }
    const res = await call('turnhelper:act', { tokenId: t.tokenId, action: a.id, bonus, note }, `${a.label}${bonus ? ' as a bonus action' : ''}`);
    if (res && (a.id === 'hide' || a.id === 'search') && !res.roll && !t.sheetId) ui.toast(`${a.label}: roll ${a.id === 'hide' ? 'Dexterity (Stealth)' : 'Wisdom (Perception)'}`, { type: 'info' });
  }

  /** Inline "Ready: when…" field. Resolves to the text, or null when cancelled. */
  function askTrigger() {
    return new Promise((resolve) => {
      const input = el('input', { class: 'th-ready-in', maxlength: '120', placeholder: 'When the goblin opens the door, I attack', 'aria-label': 'Trigger and action' });
      const done = (v) => {
        box.remove();
        resolve(v);
      };
      const box = el(
        'form',
        { class: 'th-ready', onsubmit: (e) => (e.preventDefault(), done(input.value.trim() || 'an action')) },
        el('label', { class: 'th-group-title', text: 'Ready: trigger and action' }),
        input,
        el('div', { class: 'th-ready-row' }, el('button', { type: 'submit', class: 'btn btn-sm btn-primary', text: 'Ready' }), el('button', { type: 'button', class: 'btn btn-sm btn-ghost', text: 'Cancel', onclick: () => done(null) }))
      );
      box.addEventListener('keydown', (e) => e.key === 'Escape' && (e.stopPropagation(), done(null)));
      hud.append(box);
      input.focus();
    });
  }

  function endTurn() {
    const t = myTurn();
    if (!t) return;
    socket.request('initiative:next', {}).then(() => announce('Turn ended')).catch(fail);
  }

  // ---------------------------------------------------------------- off-turn pill (reactions, up next)
  function renderPill() {
    ui.clear(pill);
    const items = [];
    if (!myTurn()) {
      const next = ini.active ? nextEntry(ini.entries, ini.turnId) : null;
      const upNext = next && !ctx.isGM() && next.ownerId === ctx.me?.id && prefs.upNext;
      if (upNext) items.push(el('span', { class: 'th-next', text: `You’re up next · ${next.name}` }));
      if (!ctx.isGM()) {
        for (const [id, r] of Object.entries(th.reactions ?? {})) {
          items.push(
            el(
              'button',
              {
                type: 'button',
                class: `th-react${r.used ? ' is-used' : ''}`,
                disabled: r.used || !r.canReact,
                'aria-pressed': String(!!r.used),
                title: r.used ? `${r.name}: reaction used (back at the start of its turn)` : r.canReact ? `${r.name}: reaction ready. Click to mark it used` : `${r.name} can’t react right now`,
                onclick: () => call('turnhelper:use', { tokenId: id, slot: 'reaction', used: true }, `${r.name}: reaction used`),
              },
              el('span', { class: 'th-pip-dot', 'aria-hidden': 'true', text: SLOT_ICON.reaction }),
              `${r.name}: ${r.used ? 'reaction used' : r.canReact ? 'reaction ready' : 'can’t react'}`,
              r.dodging ? el('span', { class: 'th-tag', text: 'Dodging' }) : null
            )
          );
        }
      }
      if (upNext && announcedNext !== `${ini.turnId}|${ini.round}`) {
        announcedNext = `${ini.turnId}|${ini.round}`;
        announce(`You’re up next: ${next.name}`);
      }
    }
    pill.hidden = !items.length;
    pill.append(...items);
  }

  // ---------------------------------------------------------------- opportunity attacks
  const prompts = new Map(); // id -> payload
  let oaTimer = null;
  function renderOa() {
    clearInterval(oaTimer);
    ui.clear(oaBox);
    const p = [...prompts.values()].sort((a, b) => a.expiresAt - b.expiresAt)[0];
    if (!p) {
      oaBox.hidden = true;
      return;
    }
    oaBox.hidden = false;
    ui.raise?.(oaBox);
    const bar = el('span', { class: 'th-oa-fill' });
    const decline = () => answer(p, { decline: true });
    oaBox.append(
      el('div', { class: 'th-eyebrow', text: 'Reaction · Opportunity attack' }),
      el('p', { class: 'th-oa-text' }, el('strong', { text: p.targetName }), ` is leaving ${p.reactorName}’s reach (${feet(p.reachFt)}).`),
      el('div', { class: 'th-chips th-oa-attacks' }, el('span', { class: 'th-hint', text: 'Loading attacks…' })),
      el('div', { class: 'th-oa-row' }, el('button', { type: 'button', class: 'btn btn-sm btn-ghost', text: 'Let it go', onclick: decline }), el('span', { class: 'th-oa-bar' }, bar))
    );
    oaBox.onkeydown = (e) => e.key === 'Escape' && (e.stopPropagation(), decline());
    optionsOf(p.reactorId).then((o) => {
      const box = oaBox.querySelector('.th-oa-attacks');
      if (!box || !prompts.has(p.id)) return;
      const melee = (o?.attacks ?? []).filter((a) => a.kind !== 'spell' && !classifyAttack({ range: a.range, kind: a.kind }).ranged);
      box.replaceChildren(
        ...(melee.length
          ? melee.slice(0, 6).map((a, i) =>
              el('button', { type: 'button', class: 'th-chip th-chip-attack', onclick: () => answer(p, { attackId: a.id }) }, el('span', { class: 'th-chip-icon', 'aria-hidden': 'true', text: '⚔' }), el('span', { text: a.name }), el('span', { class: 'th-chip-sub', text: `${a.toHit >= 0 ? '+' : ''}${a.toHit}` }))
            )
          : [el('button', { type: 'button', class: 'th-chip th-chip-attack', onclick: () => answer(p, {}) }, '⚔ Attack (GM resolves)')])
      );
      box.querySelector('button')?.focus({ preventScroll: true });
    });
    const tick = () => {
      const left = p.expiresAt - Date.now();
      bar.style.width = `${Math.max(0, Math.min(100, (left / 20000) * 100))}%`;
      if (left <= 0) {
        prompts.delete(p.id);
        renderOa();
      }
    };
    tick();
    oaTimer = setInterval(tick, 250);
  }
  async function answer(p, what) {
    prompts.delete(p.id);
    renderOa();
    try {
      await socket.request('turnhelper:oa', { id: p.id, ...what });
      if (!what.decline) announce(`${p.reactorName} makes an opportunity attack`);
    } catch (err) {
      fail(err);
    }
  }
  socket.on('turnhelper:oa', (p) => {
    if (!p?.id) return;
    prompts.set(p.id, p);
    announce(`Opportunity attack: ${p.targetName} is leaving ${p.reactorName}’s reach`, { urgent: true });
    if (prefs.vibrate) navigator.vibrate?.(80);
    renderOa();
  });
  socket.on('turnhelper:oaGone', ({ id } = {}) => prompts.delete(id) && renderOa());

  // ---------------------------------------------------------------- state
  function apply(s) {
    if (!s) return;
    const before = th.turn;
    th = s;
    const t = myTurn();
    const key = t ? `${t.entryId}|${t.round}|${t.startedAt}` : null;
    if (t && key !== announcedTurn) {
      announcedTurn = key;
      if (!before || before.startedAt !== t.startedAt) {
        if (!t.npc) turnAlert(t);
        const blocked = t.reminders.find((r) => r.kind === 'block');
        // "Your turn" through ctx.ui.announce (assertive for my own turn), with what the HUD adds.
        announce(`${t.npc ? `${t.name}’s turn` : `Your turn: ${t.name}`}. ${t.budget > 0 ? `${feet(t.budget)} of movement.` : 'No movement.'}${blocked ? ` ${blocked.text}` : ''}`, { urgent: !t.npc });
        if (prefs.collapsed && !t.npc) {
          prefs.collapsed = false; // a new turn opens the card again
          savePrefs();
        }
      }
    }
    if (!t) announcedTurn = null;
    render();
  }
  socket.on('turnhelper:state', apply);
  socket.on('initiative:state', (s) => {
    ini = s ?? ini;
    renderPill();
  });
  socket.on('combat:state', (s) => {
    combat = s ?? combat;
    if (myTurn()) render();
  });
  // Token moves / target changes change distances and the pre-filled target.
  let rerenderTimer = null;
  const soon = () => {
    if (!myTurn() || rerenderTimer) return;
    rerenderTimer = setTimeout(() => {
      rerenderTimer = null;
      render();
    }, 250);
  };
  socket.on('token:moved', soon);
  socket.on('tokens:diff', soon);
  bus.on('map:changed', soon);
  bus.on('room:presence', renderPill);

  // ---------------------------------------------------------------- keyboard
  ui.shortcut({ id: 'turnhelper-end', keys: 'Shift+E', label: 'End your turn (turn helper)' });
  const isEndKey = (ev) => ev.shiftKey && !ev.ctrlKey && !ev.metaKey && !ev.altKey && (ev.key === 'E' || ev.key === 'e');
  window.addEventListener(
    'keydown',
    (ev) => {
      if (!isEndKey(ev) || !myTurn()) return;
      // Board keys are off inside panels; inside the HUD itself the shortcut still ends the turn.
      if (!ctx.keys.isBoardShortcutAllowed(ev) && !(hud.contains(ev.target) && !ctx.keys.isTyping())) return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      endTurn();
    },
    { capture: true }
  );
  ui.command?.({ id: 'turnhelper-end', label: 'End my turn', keywords: 'turn next pass initiative', keys: 'Shift+E', run: endTurn });

  // ---------------------------------------------------------------- settings (Combat tab)
  const body = ui.section('combat', { id: 'turnhelper', order: 25, title: 'Turn helper' });
  const check = (label, on, change, hint) =>
    el('label', { class: 'th-check' }, el('input', { type: 'checkbox', checked: !!on, onchange: (e) => change(e.target.checked) }), el('span', {}, label, hint ? el('span', { class: 'hint', text: ` ${hint}` }) : null));
  function renderSettings() {
    ui.clear(body);
    if (ctx.isGM()) {
      body.append(
        check('Opportunity attack prompts', th.settings?.oaPrompts, (v) => call('turnhelper:settings', { oaPrompts: v }), 'Ask a creature’s controller when an enemy it can see leaves its reach.')
      );
    }
    body.append(
      check('Chime on my turn', prefs.sound, (v) => ((prefs.sound = v), savePrefs()), '(uses the sound volume; mute silences it)'),
      check('Vibrate on my turn (phones)', prefs.vibrate, (v) => ((prefs.vibrate = v), savePrefs())),
      check('“You’re up next” heads-up', prefs.upNext, (v) => ((prefs.upNext = v), savePrefs(), renderPill())),
      check('Notify me when the tab is in the background', prefs.notify, async (v) => {
        if (v && 'Notification' in window && Notification.permission === 'default') {
          try {
            await Notification.requestPermission();
          } catch {
            /* ignored */
          }
        }
        prefs.notify = v && 'Notification' in window && Notification.permission === 'granted';
        savePrefs();
        renderSettings();
      }),
      el('p', { class: 'hint', text: 'On your turn the card on the map tracks your action, bonus action, reaction and movement. End your turn with Shift+E.' })
    );
  }
  renderSettings();
  socket.on('turnhelper:state', (s) => {
    if (ctx.isGM() && !!s?.settings?.oaPrompts !== !!body.querySelector('input')?.checked) renderSettings();
  });

  // Reaction toggle in the token menu (right-click / long-press) for combatants I control.
  bus.on('tokenstatus:popover', ({ node, tokenId }) => {
    const r = th.reactions?.[tokenId] ?? (myTurn()?.tokenId === tokenId ? { used: !myTurn().reaction, canReact: myTurn().canAct.reactions, name: myTurn().name } : null);
    if (!r || !node) return;
    node.append(
      el('button', {
        type: 'button',
        class: 'btn btn-sm btn-secondary th-pop-react',
        disabled: (r.used && !ctx.isGM()) || (!r.used && !r.canReact),
        text: r.used ? (ctx.isGM() ? '↺ Give reaction back' : '↺ Reaction used') : '↺ Use reaction',
        onclick: () => call('turnhelper:use', { tokenId, slot: 'reaction', used: !r.used }),
      })
    );
  });
}
