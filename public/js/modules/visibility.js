// Scene visibility (UX pass): one place to decide what players see.
//
// GM: the "Fog & Vision" tab (fog.js and lighting.js sections are merged into
// it by the shell, see core/nav-logic.js TAB_ALIASES) starts with four presets
// (Open map / Manual fog / Walls & vision / Vision + remembered fog), each
// explained in one line. A preset only flips the existing switches
// (fog:enable, lighting:settings); the fog and wall tools stay below it.
// A board hint tells the GM when online players cannot see anything (vision on
// and no token of theirs on the scene), with a button to hand out tokens.
//
// Players: when the board would be empty, a friendly card says why (no scene
// shown yet / no token on a vision scene / token cannot see / map still fogged)
// and what to do about it. The rules are pure (visibility-logic.js).

import {
  PRESETS, presetOf, planFor, gmWarning, emptyReason, playersWithoutSight, nameList, defaultPresetFor,
} from './visibility-logic.js';

export function init(ctx) {
  const { el, ui, socket, bus, board } = ctx;
  if (ctx.isSpectator?.()) return;
  ui.stylesheet('/css/modules/visibility.css');
  const isGM = ctx.isGM();
  const activeMapId = () => ctx.state.map?.active?.id ?? null;
  const tokens = () => [...(ctx.state.tokens?.values?.() ?? [])];
  const boardHost = document.getElementById('board');

  // What we know about the current scene, from the fog and lighting modules' own events.
  const fog = { mapId: null, enabled: false, revealed: false, defaultEnabled: true };
  const vis = { mapId: null, enabled: false, explore: true, party: false, walls: 0, sources: 0, explored: false };

  const anyReveal = (ops) => Array.isArray(ops) && ops.some((o) => o?.m === 'r');
  function setFog(s) {
    if (!s || typeof s !== 'object') return;
    if (s.mapId && activeMapId() && s.mapId !== activeMapId()) return;
    fog.mapId = s.mapId ?? null;
    fog.enabled = !!s.enabled;
    fog.revealed = anyReveal(s.ops);
    if (typeof s.defaultEnabled === 'boolean') fog.defaultEnabled = s.defaultEnabled;
    schedule();
  }
  socket.on('fog:state', setFog);
  socket.on('fog:op', ({ mapId, op } = {}) => {
    if (mapId !== fog.mapId) return;
    if (op?.m === 'r') fog.revealed = true;
    schedule();
  });

  function setGmLighting(p) {
    if (!p || (p.mapId && activeMapId() && p.mapId !== activeMapId())) return;
    vis.mapId = p.mapId ?? null;
    vis.enabled = !!p.settings?.enabled;
    vis.explore = p.settings?.explore !== false;
    vis.party = !!p.settings?.party;
    vis.walls = Array.isArray(p.walls) ? p.walls.length : 0;
    schedule();
  }
  function setPlayerView(v) {
    if (!v) return;
    vis.mapId = v.mapId ?? null;
    vis.enabled = !!v.enabled;
    vis.party = !!v.party;
    vis.sources = Array.isArray(v.sources) ? v.sources.length : 0;
    vis.explored = !!v.explored && Object.keys(v.explored.tiles ?? {}).length > 0; // remembered (dimmed) areas
    schedule();
  }
  if (isGM) socket.on('lighting:gm', setGmLighting);
  else {
    socket.on('lighting:view', setPlayerView);
    socket.on('lighting:sources', ({ mapId, sources } = {}) => {
      if (mapId !== vis.mapId) return;
      vis.sources = Array.isArray(sources) ? sources.length : 0;
      if (vis.sources) vis.explored = true;
      schedule();
    });
  }

  let fetching = null;
  async function refetch() {
    const id = activeMapId();
    if (fetching === id) return;
    fetching = id;
    try {
      const [f, l] = await Promise.all([socket.request('fog:get').catch(() => null), socket.request('lighting:get').catch(() => null)]);
      if (f?.fog) setFog(f.fog);
      if (l?.gm) setGmLighting(l.gm);
      else if (l?.view) setPlayerView(l.view);
    } finally {
      fetching = null;
    }
  }
  // A GM's own scene preview does not re-run onSync, so ask again on every scene change.
  bus.on('map:changed', () => {
    if (isGM && (vis.mapId !== activeMapId() || fog.mapId !== activeMapId())) refetch();
    schedule();
  });
  for (const ev of ['token:added', 'token:removed', 'token:updated', 'tokens:state', 'tokens:diff']) socket.on(ev, () => schedule());
  bus.on('room:presence', () => schedule());

  let timer = 0;
  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(render, 60);
  }
  function render() {
    if (isGM) {
      renderPresets();
      renderGmHint();
    } else renderPlayerHelp();
  }

  // ================================================================== GM
  let presetBody = null;
  let applying = false;
  if (isGM) {
    ui.tab('visibility', { label: 'Fog & Vision', icon: '◐' });
    presetBody = ui.section('visibility', { id: 'presets', order: 5, title: 'What players see on this scene' });
    presetBody.classList.add('vis-presets');
  }

  async function applyPreset(id) {
    const mapId = activeMapId();
    if (!mapId || applying) return;
    const plan = planFor(id);
    applying = true;
    renderPresets();
    try {
      await socket.request('fog:enable', { mapId, enabled: plan.fog });
      const patch = { mapId, enabled: plan.vision };
      if (plan.explore !== undefined) patch.explore = plan.explore;
      await socket.request('lighting:settings', patch);
      fog.enabled = plan.fog;
      vis.enabled = plan.vision;
      if (plan.explore !== undefined) vis.explore = plan.explore;
      ui.toast(`${PRESETS.find((p) => p.id === id).label} on this scene`, { type: 'success' });
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    } finally {
      applying = false;
      refetch();
      renderPresets();
    }
  }

  function renderPresets() {
    if (!presetBody) return;
    ui.clear(presetBody);
    if (!activeMapId()) {
      presetBody.append(el('p', { class: 'hint', text: 'Show or preview a scene first (Map › Scenes).' }));
      return;
    }
    const current = presetOf({ fog: fog.enabled, vision: vis.enabled, explore: vis.explore });
    const group = el('div', { class: 'vis-cards', role: 'radiogroup', 'aria-label': 'Visibility preset' });
    for (const p of PRESETS) {
      const on = current === p.id;
      group.append(
        el(
          'button',
          {
            type: 'button',
            class: `vis-card${on ? ' on' : ''}`,
            role: 'radio',
            'aria-checked': String(on),
            disabled: applying,
            dataset: { preset: p.id },
            onclick: () => !on && applyPreset(p.id),
          },
          el('span', { class: 'vis-card-icon', 'aria-hidden': 'true', text: p.icon }),
          el('span', { class: 'vis-card-text' }, el('strong', { text: p.label }), el('span', { class: 'vis-card-line', text: p.line }))
        )
      );
    }
    const warning = gmWarning({ preset: current, walls: vis.walls, revealed: fog.revealed });
    const def = defaultPresetFor({ walls: 1 });
    presetBody.append(group);
    if (warning) presetBody.append(el('p', { class: 'vis-warning', role: 'status', text: warning }));
    presetBody.append(
      el('p', {
        class: 'hint vis-defaults',
        text: `New scenes: maps with walls (starter maps, dungeons) start as “${PRESETS.find((p) => p.id === def).label}”; uploaded images start as “${fog.defaultEnabled ? 'Manual fog' : 'Open map'}” (change it under Options below). Fog tools and walls are further down.`,
      })
    );
  }

  // ---------------------------------------------------------- GM board hint
  const dismissedHints = new Set();
  const gmHint = el('div', { class: 'vis-gm-hint', role: 'status', hidden: true, 'data-no-board-keys': '' });
  if (isGM) boardHost?.append(gmHint);
  function renderGmHint() {
    const mapId = activeMapId();
    let text = null;
    let actions = [];
    let key = null;
    if (mapId && !ctx.state.map?.preview) {
      if (vis.enabled) {
        const blind = playersWithoutSight({ players: ctx.players, tokens: tokens(), mapId, party: vis.party });
        if (blind.length) {
          key = `${mapId}:blind:${blind.map((p) => p.id).sort().join(',')}`;
          const names = nameList(blind.map((p) => p.name));
          text = `${names} ${blind.length === 1 ? 'has' : 'have'} no token on this scene, so with vision on ${blind.length === 1 ? 'they see' : 'they see'} nothing.`;
          actions = [
            ['Give tokens', () => ui.activate('tokens')],
            ['Turn vision off', () => ui.activate('visibility')],
          ];
        }
      } else if (fog.enabled && !fog.revealed && ctx.players.some((p) => p.role === 'player' && p.online !== false)) {
        key = `${mapId}:fogged`;
        text = 'The whole map is fogged: players see nothing until you reveal part of it.';
        actions = [['Fog tools', () => ui.activate('visibility')]];
      }
    }
    gmHint.hidden = !text || dismissedHints.has(key);
    if (gmHint.hidden) return;
    ui.clear(gmHint);
    gmHint.append(
      el('span', { class: 'vis-gm-hint-icon', 'aria-hidden': 'true', text: '◑' }),
      el('span', { class: 'vis-gm-hint-text', text }),
      ...actions.map(([label, fn]) => el('button', { type: 'button', class: 'btn btn-sm btn-secondary', text: label, onclick: fn })),
      el('button', { type: 'button', class: 'btn btn-sm btn-ghost', 'aria-label': 'Close hint', text: '✕', onclick: () => (dismissedHints.add(key), renderGmHint()) })
    );
  }

  // ============================================================== players
  const dismissedHelp = new Set();
  const help = el('div', { class: 'vis-help', hidden: true, 'data-no-board-keys': '' });
  if (!isGM) boardHost?.append(help);
  let asked = 0;
  function act(id) {
    if (id === 'tokens') return (document.body.classList.remove('panel-collapsed'), ui.activate('tokens'));
    if (id === 'sheets') return (document.body.classList.remove('panel-collapsed'), ui.activate('sheets'));
    if (id === 'chat') return (document.body.classList.remove('panel-collapsed'), ui.activate('chat'));
    if (id === 'ask-token' || id === 'ask-gm') {
      if (Date.now() - asked < 30000) return ui.toast('The GM has been asked. Give them a moment.');
      asked = Date.now();
      bus.emit('chat:send', id === 'ask-token' ? '/w gm Could I get a token on this map, please? My screen is dark.' : '/w gm My screen is dark: could you check what I can see?');
      ui.toast('Asked the GM (a whisper in chat)', { type: 'success' });
    }
  }
  const ACTION_LABEL = { 'ask-token': 'Ask the GM for a token', 'ask-gm': 'Ask the GM', tokens: 'Place my own token', sheets: 'Open my sheet', chat: 'Open chat' };
  function renderPlayerHelp() {
    const mapId = activeMapId();
    const mine = tokens().filter((t) => t.mapId === mapId && t.ownerId === ctx.me?.id).length;
    const reason = emptyReason({
      scene: !!mapId,
      vision: vis.enabled && vis.mapId === mapId,
      sources: vis.sources,
      ownTokens: mine,
      fog: fog.enabled && fog.mapId === mapId,
      revealed: fog.revealed,
      explored: vis.explored,
    });
    const key = reason ? `${mapId}:${reason.id}` : null;
    const show = !!reason && !dismissedHelp.has(key);
    help.hidden = !show;
    boardHost?.classList.toggle('vis-help-on', show);
    if (!show) return;
    if (help.dataset.key === key) return;
    help.dataset.key = key;
    ui.clear(help);
    help.append(
      el(
        'div',
        { class: 'vis-help-card', role: 'status', 'aria-live': 'polite', dataset: { reason: reason.id } },
        el('button', { type: 'button', class: 'btn btn-ghost btn-sm btn-icon vis-help-close', 'aria-label': 'Close', text: '✕', onclick: () => (dismissedHelp.add(key), (help.dataset.key = ''), renderPlayerHelp()) }),
        el('div', { class: 'vis-help-icon', 'aria-hidden': 'true', text: reason.id === 'no-scene' ? '✦' : reason.id === 'fogged' ? '☁' : '◑' }),
        el('h2', { text: reason.title }),
        el('p', { text: reason.text }),
        el('div', { class: 'vis-help-actions' }, reason.actions.map((a, i) => el('button', { type: 'button', class: `btn btn-sm ${i === 0 ? 'btn-primary' : 'btn-secondary'}`, text: ACTION_LABEL[a], onclick: () => act(a) })))
      )
    );
  }

  if (isGM) refetch();
  schedule();
}
