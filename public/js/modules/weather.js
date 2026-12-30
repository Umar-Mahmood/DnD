// Weather & atmosphere (F-054), client: overlay renderer + GM controls + the
// viewer's "effects" preference.
//
// Drawn by an UNCACHED board layer 'weather' (z 70: above tokens and their
// overlays, below the ruler/tools at 85+). While an animated effect is on
// screen, a requestAnimationFrame loop calls board.requestRender('weather')
// (cached bands are only copied); the loop stops entirely when nothing
// animates (no weather, still mode, hidden tab), so an idle board stays idle.
// Reduced motion (system setting or the per-user "Still" choice) draws a still
// picture that follows the camera and never flashes. Particles are drawn in
// screen space and clipped to the map.
//
// Bus in: map:changed, perf:tier. ctx.state.weather = { current, prefs, renderer, stats, serverNow }.

import {
  EFFECTS, EFFECT_LABELS, TINTS, TINT_LABELS, PRESETS, LIMITS, TIER_QUALITY,
  isActive, adaptQuality, effectiveMode,
} from './weather-logic.js';
import { createWeatherRenderer } from './weather-render.js';

const PREFS_KEY = 'rollhaven:weather';
const MODES = [['auto', 'Auto (follow system motion setting)'], ['full', 'Full'], ['reduced', 'Still (no motion, no flashes)'], ['off', 'Off']];
export const LAYER_Z = 70;

function loadPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem(PREFS_KEY) || 'null') || {};
    return { mode: MODES.some(([m]) => m === p.mode) ? p.mode : 'auto', thunder: p.thunder !== false };
  } catch {
    return { mode: 'auto', thunder: true };
  }
}

export function init(ctx) {
  const { socket, bus, board, ui, el, isGM } = ctx;
  ui.stylesheet('/css/modules/weather.css');

  const prefs = loadPrefs();
  const savePrefs = () => {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    } catch {
      /* private mode */
    }
  };

  const renderer = createWeatherRenderer();
  const reducedQuery = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  const mode = () => effectiveMode(prefs.mode, !!reducedQuery?.matches);

  let current = null; // { mapId, weather }
  let offset = 0; // server clock - local clock (fallback when the audio module is absent)
  const serverNow = () => ctx.state.audio?.serverNow?.() ?? Date.now() + offset;
  const activeMapId = () => ctx.state.map?.active?.id ?? null;

  // ------------------------------------------------------------ quality
  const tier = () => ctx.state.perf?.tier ?? 'high';
  const cap = () => TIER_QUALITY[tier()] ?? 1;
  let quality = cap();
  const stats = { frames: 0, meanMs: 0, quality, lastMs: 0 };
  renderer.setQuality(quality);
  bus.on('perf:tier', () => {
    quality = Math.max(cap() * 0.5, Math.min(quality, cap()));
    renderer.setQuality(quality);
    paint();
  });

  // ------------------------------------------------------------ drawing
  function mapClip() {
    const b = board.bounds;
    const { w: sw, h: sh } = board.size;
    if (!b || !b.w || !b.h) return null;
    const a = board.toScreen(b.x ?? 0, b.y ?? 0);
    const s = board.view.scale;
    const x = Math.max(0, a.x);
    const y = Math.max(0, a.y);
    const r = Math.min(sw, a.x + b.w * s);
    const bt = Math.min(sh, a.y + b.h * s);
    return r > x && bt > y ? { x, y, w: r - x, h: bt - y } : null;
  }

  const shown = () => {
    const w = current?.weather;
    return !!w && current.mapId === activeMapId() && isActive(w) && mode() !== 'off';
  };
  const animated = () => shown() && mode() === 'full' && ((current.weather.effects?.length ?? 0) > 0 || !!current.weather.lightning);

  let lastDraw = 0;
  let sampleMs = 0;
  let sampleN = 0;
  board.addLayer({
    id: 'weather',
    z: LAYER_Z,
    draw(g, b) {
      if (!shown()) return;
      const now = performance.now();
      const anim = animated() && !document.hidden;
      const dt = anim && lastDraw ? (now - lastDraw) / 1000 : 0;
      lastDraw = anim ? now : 0;
      renderer.resize(b.size.w, b.size.h);
      const clip = mapClip();
      const dpr = b.pixelRatio || 1;
      const t0 = performance.now();
      renderer.drawTint(g, { clip, dpr });
      renderer.draw(g, {
        dt, now, serverNow: serverNow(), clip, view: b.view, dpr, animate: anim,
        onThunder: prefs.thunder ? (vol) => ctx.state.audio?.playLocalSfx?.('thunder', vol * 0.9) : null,
      });
      const ms = performance.now() - t0;
      if (!anim) return;
      stats.frames++;
      stats.lastMs = ms;
      sampleMs += ms;
      sampleN++;
      if (sampleN >= 90) {
        stats.meanMs = sampleMs / sampleN;
        const next = adaptQuality(quality, stats.meanMs, cap());
        if (next !== quality) {
          quality = next;
          renderer.setQuality(quality);
        }
        stats.quality = quality;
        sampleMs = 0;
        sampleN = 0;
      }
    },
  });

  // The loop only asks the board for a frame; it stops when nothing animates.
  let raf = 0;
  let skip = false;
  function tick() {
    raf = 0;
    if (!animated() || document.hidden) {
      lastDraw = 0;
      return;
    }
    if (!(tier() === 'low' && (skip = !skip))) board.requestRender('weather'); // weak devices: 30 fps
    raf = requestAnimationFrame(tick);
  }
  function paint() {
    board.requestRender('weather');
    if (animated() && !document.hidden && !raf) raf = requestAnimationFrame(tick);
  }

  function apply(payload) {
    if (!payload || typeof payload !== 'object') return;
    if (typeof payload.now === 'number') offset = payload.now - Date.now();
    const prevSeed = current?.weather?.seed;
    current = { mapId: payload.mapId ?? null, weather: payload.weather ?? null };
    renderer.set(current.weather);
    // Don't replay thunder of strikes that happened before we (re)joined.
    if (current.weather && current.weather.seed !== prevSeed) renderer.primeThunder(serverNow());
    paint();
    renderGM();
  }

  socket.on('weather:state', (p) => {
    // GMs previewing another scene may still get the update for the scene they left.
    if (p?.mapId && activeMapId() && p.mapId !== activeMapId()) return;
    apply(p);
  });

  let lastMap;
  bus.on('map:changed', () => {
    const id = activeMapId();
    if (id === lastMap) return paint();
    lastMap = id;
    paint();
    socket.request('weather:get', {}).then(apply, () => {});
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) paint();
  });
  reducedQuery?.addEventListener?.('change', paint);

  ctx.state.weather = {
    get current() {
      return current;
    },
    get prefs() {
      return { ...prefs };
    },
    stats,
    renderer,
    serverNow,
  };

  // ------------------------------------------------------ viewer prefs
  const prefBody = ui.section('players', { id: 'weather-prefs', order: 35, title: 'Weather effects' });
  const modeSel = el('select', { class: 'wx-select', 'aria-label': 'Weather effects' }, ...MODES.map(([v, label]) => el('option', { value: v, text: label })));
  modeSel.value = prefs.mode;
  modeSel.addEventListener('change', () => {
    prefs.mode = modeSel.value;
    savePrefs();
    paint();
  });
  const thunderBox = el('input', { type: 'checkbox' });
  thunderBox.checked = prefs.thunder;
  thunderBox.addEventListener('change', () => {
    prefs.thunder = thunderBox.checked;
    savePrefs();
  });
  prefBody.append(
    ui.field('Show weather', modeSel, 'Rain, snow, fog and other effects on the map. Only changes this browser.'),
    el('label', { class: 'wx-check' }, thunderBox, el('span', { text: 'Thunder with lightning' }))
  );

  // ------------------------------------------------------------ GM only
  let renderGM = () => {};
  if (!isGM()) return;

  ui.tab('atmosphere', { label: 'Atmosphere', order: 47, icon: '☂' });
  const body = ui.section('atmosphere', { id: 'weather', order: 10, title: 'Weather' });
  const sceneLine = el('p', { class: 'wx-scene muted' });
  const pairBox = el('input', { type: 'checkbox' });
  pairBox.checked = true;
  const presetGrid = el('div', { class: 'wx-presets', role: 'group', 'aria-label': 'Weather presets' });
  for (const [id, p] of Object.entries(PRESETS)) {
    presetGrid.append(el('button', {
      class: 'btn btn-sm wx-preset', type: 'button', dataset: { preset: id }, text: p.label,
      title: p.ambience?.length ? `${p.label} (+ ambience: ${p.ambience.map((a) => a.trackId.replace('synth:', '')).join(', ')})` : p.label,
      onclick: () => send({ preset: id, ambience: pairBox.checked }, { now: true }),
    }));
  }

  // Draft = what the controls show; sent (debounced) as one full weather:set.
  let draft = null;
  const effectRows = new Map();
  const effectsBox = el('div', { class: 'wx-effects' });
  for (const type of EFFECTS) {
    const box = el('input', { type: 'checkbox', 'aria-label': EFFECT_LABELS[type] });
    const range = el('input', { type: 'range', class: 'wx-range', min: '5', max: '100', step: '5', 'aria-label': `${EFFECT_LABELS[type]} intensity` });
    box.addEventListener('change', () => {
      const list = draft.effects.filter((e) => e.type !== type);
      if (box.checked) {
        if (list.length >= LIMITS.effects) {
          box.checked = false;
          return ui.toast(`At most ${LIMITS.effects} effects at once`, { type: 'error' });
        }
        list.push({ type, intensity: Number(range.value) / 100 });
      }
      draft.effects = list;
      send();
    });
    range.addEventListener('input', () => {
      const e = draft.effects.find((x) => x.type === type);
      if (e) {
        e.intensity = Number(range.value) / 100;
        send();
      }
    });
    effectRows.set(type, { box, range });
    effectsBox.append(el('label', { class: 'wx-effect' }, box, el('span', { class: 'wx-effect-name', text: EFFECT_LABELS[type] }), range));
  }

  const windDir = el('input', { type: 'range', class: 'wx-range', min: '0', max: '359', step: '1', 'aria-label': 'Wind direction' });
  const windArrow = el('span', { class: 'wx-arrow', 'aria-hidden': 'true', text: '➜' });
  const windSpeed = el('input', { type: 'range', class: 'wx-range', min: '0', max: '100', step: '5', 'aria-label': 'Wind speed' });
  const tintSel = el('select', { class: 'wx-select', 'aria-label': 'Colour grade' }, ...TINTS.map((t) => el('option', { value: t, text: TINT_LABELS[t] })));
  const tintStr = el('input', { type: 'range', class: 'wx-range', min: '0', max: '90', step: '5', 'aria-label': 'Colour grade strength' });
  const lightBox = el('input', { type: 'checkbox' });
  const thunderGM = el('input', { type: 'checkbox' });
  windDir.addEventListener('input', () => {
    draft.wind = Number(windDir.value);
    windArrow.style.transform = `rotate(${draft.wind}deg)`;
    send();
  });
  windSpeed.addEventListener('input', () => {
    draft.windSpeed = Number(windSpeed.value) / 100;
    send();
  });
  tintSel.addEventListener('change', () => {
    draft.tint = tintSel.value;
    send();
  });
  tintStr.addEventListener('input', () => {
    draft.tintStrength = Number(tintStr.value) / 100;
    send();
  });
  lightBox.addEventListener('change', () => {
    draft.lightning = lightBox.checked;
    send();
  });
  thunderGM.addEventListener('change', () => {
    draft.thunder = thunderGM.checked;
    send();
  });
  const clearBtn = el('button', {
    class: 'btn btn-sm', type: 'button', text: 'Clear weather',
    onclick: () => socket.request('weather:clear', { ambience: pairBox.checked }).then(apply, toastError),
  });
  const statusLine = el('p', { class: 'wx-status muted', 'aria-live': 'polite' });

  body.append(
    sceneLine,
    presetGrid,
    el('label', { class: 'wx-check' }, pairBox, el('span', { text: 'Presets also set this scene’s ambience (Sound)' })),
    el('h4', { class: 'wx-sub', text: 'Effects' }),
    effectsBox,
    el('h4', { class: 'wx-sub', text: 'Wind' }),
    el('div', { class: 'wx-row' }, el('span', { class: 'wx-label', text: 'Direction' }), windDir, windArrow),
    el('div', { class: 'wx-row' }, el('span', { class: 'wx-label', text: 'Speed' }), windSpeed),
    el('h4', { class: 'wx-sub', text: 'Colour grade' }),
    el('div', { class: 'wx-row' }, tintSel, tintStr),
    el('label', { class: 'wx-check' }, lightBox, el('span', { text: 'Lightning flashes' })),
    el('label', { class: 'wx-check' }, thunderGM, el('span', { text: 'Thunder after each flash' })),
    el('div', { class: 'wx-actions' }, clearBtn),
    statusLine
  );

  function toastError(err) {
    ui.toast(err?.message || 'Something went wrong', { type: 'error' });
  }

  let timer = 0;
  let pending = null;
  function send(extra = null, { now = false } = {}) {
    if (!activeMapId()) return ui.toast('Open a scene first', { type: 'error' });
    pending = extra ?? {
      effects: draft.effects.map((e) => ({ ...e })), wind: draft.wind, windSpeed: draft.windSpeed,
      tint: draft.tint, tintStrength: draft.tintStrength, lightning: draft.lightning, thunder: draft.thunder,
    };
    clearTimeout(timer);
    const go = () => {
      const data = { ...pending, mapId: activeMapId() };
      pending = null;
      socket.request('weather:set', data).then((res) => {
        apply({ mapId: res.mapId, weather: res.weather });
        if (res.ambience === 'set') statusLine.textContent = 'Ambience set for this scene.';
        else if (res.ambience === 'other-scene') statusLine.textContent = 'Ambience not changed: you are not hearing this scene.';
        else if (res.ambience === 'cleared') statusLine.textContent = 'Weather ambience removed.';
        else statusLine.textContent = '';
      }, toastError);
    };
    if (now) go();
    else timer = setTimeout(go, 220);
  }

  renderGM = () => {
    const w = current?.mapId === activeMapId() ? current?.weather : null;
    const name = ctx.state.map?.active?.name;
    sceneLine.textContent = name ? `Scene: ${name}` : 'Open a scene to set its weather.';
    if (pending) return; // don't fight the GM's own slider drag
    draft = {
      effects: (w?.effects ?? []).map((e) => ({ ...e })), wind: w?.wind ?? 100, windSpeed: w?.windSpeed ?? 0.3,
      tint: w?.tint ?? 'none', tintStrength: w?.tintStrength ?? 0.4, lightning: !!w?.lightning, thunder: w?.thunder !== false,
    };
    for (const [type, { box, range }] of effectRows) {
      const e = draft.effects.find((x) => x.type === type);
      box.checked = !!e;
      if (e) range.value = String(Math.round(e.intensity * 100));
      else if (!range.dataset.touched) range.value = '50';
    }
    windDir.value = String(draft.wind);
    windArrow.style.transform = `rotate(${draft.wind}deg)`;
    windSpeed.value = String(Math.round(draft.windSpeed * 100));
    tintSel.value = draft.tint;
    tintStr.value = String(Math.round(draft.tintStrength * 100));
    lightBox.checked = draft.lightning;
    thunderGM.checked = draft.thunder;
    for (const b of presetGrid.children) b.classList.toggle('active', !!w?.preset && b.dataset.preset === w.preset);
  };
  renderGM();
}
