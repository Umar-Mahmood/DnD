// Cinematic mode (F-055), client: the player (camera + an uncached board layer
// for letterbox, fades, cards, narration and image reveals) and the GM editor.
//
// Playback is a pure function of server time (cinematic-logic.js frameAt), so
// every client shows the same moment; the clock offset is measured with
// cinematic:time like the audio module does. While a cinematic plays, the body
// gets class `cine-on` (chrome hidden, clicks and board keys swallowed by a
// shield), the board camera is driven along the shots and restored at the end.
// The requestAnimationFrame loop runs only while something plays.
//
// Bus out: cinematic:playing { id, playing }. ctx.state.cinematic = { playing, id, skip() }.
// The spectator (stream) camera stands down while ctx.state.cinematic.playing.

import { frameAt, timeline, scaleFor, formatSeconds, LIMITS, PRE_ROLL, TRANSITIONS } from './cinematic-logic.js';
import { clockOffset } from './audio-logic.js';

export const LAYER_Z = 96; // above every board tool (ruler 85, tools 88-90)

export function init(ctx) {
  const { socket, bus, board, ui, el, isGM, api } = ctx;
  ui.stylesheet('/css/modules/cinematic.css');

  // --------------------------------------------------------------- clock
  let offset = 0;
  const samples = [];
  async function measureClock(n = 4) {
    for (let i = 0; i < n; i++) {
      try {
        const t0 = Date.now();
        const res = await socket.request('cinematic:time', {});
        samples.push({ t0, t1: Date.now(), server: res.now });
        if (samples.length > 10) samples.shift();
        offset = clockOffset(samples);
      } catch {
        return;
      }
    }
  }
  const serverNow = () => Date.now() + offset;
  bus.on('room:joined', () => {
    samples.length = 0;
    measureClock(4);
  });

  const reducedQuery = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  const reduced = () => !!reducedQuery?.matches;
  const css = getComputedStyle(document.documentElement);
  const FONT_DISPLAY = css.getPropertyValue('--font-display').trim() || 'Georgia, serif';
  const FONT_BODY = css.getPropertyValue('--font-body').trim() || 'system-ui, sans-serif';

  // --------------------------------------------------------------- player
  let play = null; // { id, script, startedAt, local, savedView, images: Map }
  const shield = el('div', { class: 'cine-shield', hidden: true, [ctx.keys.attr]: '' });
  const skipBtn = el('button', { class: 'btn cine-skip', type: 'button', text: 'Skip ⏭', 'aria-label': 'Skip cinematic', onclick: () => skip() });
  const caption = el('div', { class: 'cine-sr', 'aria-live': 'polite' }); // screen readers get the cards as text
  shield.append(skipBtn, caption);
  document.body.append(shield);
  shield.addEventListener('pointerdown', (ev) => {
    if (ev.target !== skipBtn) ev.preventDefault();
  });
  shield.addEventListener('wheel', (ev) => ev.preventDefault(), { passive: false });

  const onMap = () => !!play && !!play.script.mapId && ctx.state.map?.active?.id === play.script.mapId && !!board.bounds;

  function image(url) {
    let img = play.images.get(url);
    if (!img) {
      img = new Image();
      img.decoding = 'async';
      img.onload = () => board.requestRender('cinematic');
      img.src = url;
      play.images.set(url, img);
    }
    return img.complete && img.naturalWidth ? img : null;
  }

  function start(p, { local = false } = {}) {
    if (!p?.script?.shots?.length) return;
    if (play?.id === p.id) return;
    if (play) stop({ restore: false });
    const view = board.view;
    play = {
      id: p.id,
      script: p.script,
      startedAt: p.startedAt,
      local,
      savedView: { cx: (board.size.w / 2 - view.x) / view.scale, cy: (board.size.h / 2 - view.y) / view.scale, scale: view.scale },
      images: new Map(),
      lastCaption: '',
    };
    if (typeof p.now === 'number' && !samples.length) offset = p.now - Date.now();
    for (const s of play.script.shots) if (s.image) image(s.image); // preload
    document.body.classList.add('cine-on');
    shield.hidden = false;
    skipBtn.hidden = ctx.isSpectator();
    ctx.state.cinematic.playing = true;
    bus.emit('cinematic:playing', { id: play.id, playing: true });
    loop();
  }

  function stop({ restore = true } = {}) {
    if (!play) return;
    const saved = play.savedView;
    play = null;
    cancelAnimationFrame(raf);
    raf = 0;
    document.body.classList.remove('cine-on');
    shield.hidden = true;
    caption.textContent = '';
    ctx.state.cinematic.playing = false;
    if (restore && saved) {
      board.view.scale = saved.scale;
      board.centerOn(saved.cx, saved.cy);
    }
    board.requestRender('cinematic');
    bus.emit('cinematic:playing', { id: null, playing: false });
  }

  function skip() {
    if (!play) return;
    const wasLive = !play.local;
    stop();
    if (wasLive && !isGM() && !ctx.isSpectator()) socket.request('cinematic:skip', {}).catch(() => {});
  }

  let raf = 0;
  let frame = null;
  function loop() {
    raf = 0;
    if (!play) return;
    const t = (serverNow() - play.startedAt) / 1000;
    frame = frameAt(play.script, t, { reduced: reduced() });
    if (frame.done) {
      stop();
      return;
    }
    if (frame.cam && onMap()) {
      board.view.scale = scaleFor(frame.cam, board.size.w);
      board.centerOn(frame.cam.x, frame.cam.y);
    }
    const cap = [frame.card?.alpha > 0.5 ? [frame.card.title, frame.card.subtitle].filter(Boolean).join(' — ') : '', frame.narration?.full ? frame.narration.text : ''].filter(Boolean).join('. ');
    if (cap && cap !== play.lastCaption) caption.textContent = play.lastCaption = cap;
    board.requestRender('cinematic');
    raf = requestAnimationFrame(loop);
  }

  function wrapLines(g, text, maxW) {
    const out = [];
    for (const para of text.split('\n')) {
      let line = '';
      for (const word of para.split(' ')) {
        const next = line ? `${line} ${word}` : word;
        if (g.measureText(next).width > maxW && line) {
          out.push(line);
          line = word;
        } else line = next;
      }
      out.push(line);
    }
    return out;
  }

  board.addLayer({
    id: 'cinematic',
    z: LAYER_Z,
    draw(g, b) {
      if (!play || !frame) return;
      const f = frame;
      const W = b.size.w;
      const H = b.size.h;
      g.save();
      g.setTransform(b.pixelRatio || 1, 0, 0, b.pixelRatio || 1, 0, 0);
      // Not on the cinematic's scene (or a scene-less cinematic): play over black.
      if (!onMap() && f.phase === 'play') {
        g.fillStyle = '#050403';
        g.fillRect(0, 0, W, H);
      }
      const barH = Math.round(H * 0.11 * f.bars);
      const inner = { x: 0, y: barH, w: W, h: H - 2 * barH };
      // Image reveal.
      if (f.image && f.image.alpha > 0) {
        const img = image(f.image.url);
        if (img) {
          g.globalAlpha = f.image.alpha;
          const ar = img.naturalWidth / img.naturalHeight;
          if (f.image.mode === 'full') {
            let w = inner.w;
            let h = w / ar;
            if (h < inner.h) {
              h = inner.h;
              w = h * ar;
            }
            w *= f.image.zoom;
            h *= f.image.zoom;
            g.save();
            g.beginPath();
            g.rect(inner.x, inner.y, inner.w, inner.h);
            g.clip();
            g.drawImage(img, (W - w) / 2, inner.y + (inner.h - h) / 2, w, h);
            g.restore();
          } else {
            const maxW = inner.w * 0.5;
            const maxH = inner.h * 0.62;
            let w = Math.min(maxW, maxH * ar);
            let h = w / ar;
            w *= f.image.zoom;
            h *= f.image.zoom;
            const x = (W - w) / 2;
            const y = inner.y + inner.h * 0.42 - h / 2;
            g.shadowColor = 'rgba(0,0,0,0.7)';
            g.shadowBlur = 30;
            g.fillStyle = '#e9dcc0';
            g.fillRect(x - 8, y - 8, w + 16, h + 16);
            g.shadowBlur = 0;
            g.drawImage(img, x, y, w, h);
          }
          g.globalAlpha = 1;
        }
      }
      // Fades.
      if (f.black > 0) {
        g.fillStyle = `rgba(5,4,3,${f.black.toFixed(3)})`;
        g.fillRect(0, 0, W, H);
      }
      // Letterbox.
      if (barH > 0) {
        g.fillStyle = '#000';
        g.fillRect(0, 0, W, barH);
        g.fillRect(0, H - barH, W, barH);
      }
      // Title card.
      const unit = Math.max(12, Math.min(W / 52, H / 30));
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      if (f.card && f.card.alpha > 0) {
        g.globalAlpha = f.card.alpha;
        g.shadowColor = 'rgba(0,0,0,0.85)';
        g.shadowBlur = unit;
        const cy = f.image?.mode === 'card' ? inner.y + inner.h * 0.84 : inner.y + inner.h * 0.44;
        if (f.card.title) {
          g.font = `600 ${Math.round(unit * 2.6)}px ${FONT_DISPLAY}`;
          g.fillStyle = '#f3d77a';
          g.fillText(f.card.title, W / 2, cy, W * 0.9);
        }
        if (f.card.subtitle) {
          g.font = `italic ${Math.round(unit * 1.3)}px ${FONT_DISPLAY}`;
          g.fillStyle = '#ece1c8';
          g.fillText(f.card.subtitle, W / 2, cy + unit * (f.card.title ? 2.5 : 0), W * 0.9);
        }
        g.shadowBlur = 0;
        g.globalAlpha = 1;
      }
      // Narration: types in at the bottom of the frame.
      if (f.narration && f.narration.alpha > 0 && f.narration.text) {
        g.globalAlpha = f.narration.alpha;
        g.font = `${Math.round(unit * 1.05)}px ${FONT_BODY}`;
        const lines = wrapLines(g, f.narration.text, Math.min(W * 0.7, unit * 46)).slice(-5);
        const lh = unit * 1.5;
        const y0 = H - barH - unit * 1.6 - (lines.length - 1) * lh;
        g.fillStyle = 'rgba(0,0,0,0.45)';
        g.fillRect(W * 0.12, y0 - lh, W * 0.76, lines.length * lh + lh * 0.9);
        g.fillStyle = '#ece1c8';
        lines.forEach((line, i) => g.fillText(line, W / 2, y0 + i * lh, W * 0.74));
        g.globalAlpha = 1;
      }
      g.restore();
    },
  });

  socket.on('cinematic:start', (p) => start(p));
  socket.on('cinematic:end', ({ id } = {}) => {
    if (play && !play.local && (!id || play.id === id)) stop();
  });
  // A reconnect may have missed the end: ask what is live.
  bus.on('connection:restored', () => {
    socket.request('cinematic:get', {}).then((res) => {
      if (!res.live && play && !play.local) stop();
      else if (res.live && !isGM()) start(res.live);
    }, () => {});
  });

  window.addEventListener('keydown', (ev) => {
    if (!play) return;
    if (ev.key === 'Escape') skip();
    ev.preventDefault();
    ev.stopImmediatePropagation(); // no board shortcuts underneath
  }, { capture: true });

  ctx.state.cinematic = { playing: false, get id() { return play?.id ?? null; }, skip, serverNow };

  // ------------------------------------------------------------ GM only
  if (!isGM()) return;

  ui.tab('atmosphere', { label: 'Atmosphere', order: 47, icon: '☂' });
  const body = ui.section('atmosphere', { id: 'cinematics', order: 20, title: 'Cinematics' });
  let list = [];
  let liveStatus = null;
  let editing = null; // draft being edited
  let scenes = []; // [{ id, name }]
  let tracks = []; // [{ id, name }]

  socket.on('cinematic:library', ({ cinematics }) => {
    list = cinematics ?? [];
    render();
  });
  socket.on('cinematic:status', (s) => {
    liveStatus = s?.live ?? null;
    if (typeof s?.now === 'number' && !samples.length) offset = s.now - Date.now();
    renderStatus();
  });
  socket.on('map:library', (lib) => {
    scenes = (lib?.maps ?? []).map((m) => ({ id: m.id, name: m.name }));
    if (editing) render();
  });
  socket.on('audio:library', (lib) => {
    tracks = [...(lib?.tracks ?? []).filter((t) => t.category !== 'sfx'), ...(lib?.synth ?? []).filter((t) => t.category !== 'sfx')].map((t) => ({ id: t.id, name: t.name }));
  });

  const statusBox = el('div', { class: 'cine-status', hidden: true });
  const listBox = el('div', { class: 'cine-list' });
  body.append(statusBox, listBox);
  setInterval(() => liveStatus && renderStatus(), 1000);

  function toastError(err) {
    ui.toast(err?.message || 'Something went wrong', { type: 'error' });
  }

  function renderStatus() {
    ui.clear(statusBox);
    statusBox.hidden = !liveStatus;
    if (!liveStatus) return;
    const t = (serverNow() - liveStatus.startedAt) / 1000;
    const watching = liveStatus.watchers.filter((w) => w.online && !w.skipped && !w.finished);
    statusBox.append(
      el('div', { class: 'cine-status-head' },
        el('strong', { text: `▶ ${liveStatus.name}` }),
        el('span', { class: 'muted', text: ` ${formatSeconds(Math.min(liveStatus.total, Math.max(0, t)))} / ${formatSeconds(liveStatus.total)}` })),
      el('p', { class: 'cine-watch-count', text: `${watching.length} of ${liveStatus.watchers.length} still watching${liveStatus.stream ? ' · stream view included' : ''}` }),
      el('ul', { class: 'cine-watchers' }, ...liveStatus.watchers.map((w) => el('li', { class: `cine-w ${w.skipped ? 'skipped' : !w.online ? 'offline' : w.finished ? 'done' : 'watching'}` },
        el('span', { text: w.name }),
        el('span', { class: 'cine-w-state', text: w.skipped ? 'skipped' : !w.online ? 'offline' : w.finished ? 'finished' : 'watching' })))),
      el('div', { class: 'cine-actions' },
        el('button', { class: 'btn btn-sm', type: 'button', text: 'Watch', onclick: () => socket.request('cinematic:get', {}).then((r) => r.live && start(r.live, { local: true }), toastError) }),
        el('button', { class: 'btn btn-sm btn-danger', type: 'button', text: 'Stop for everyone', onclick: () => socket.request('cinematic:stop', {}).catch(toastError) }))
    );
  }

  const duration = (c) => timeline(c).total;

  function preview(c) {
    start({ id: `preview:${Date.now()}`, script: c, startedAt: serverNow() + PRE_ROLL * 1000 }, { local: true });
  }

  function playDialog(c, row) {
    const old = row.querySelector('.cine-play-opts');
    if (old) return old.remove();
    const seats = (ctx.players ?? []).filter((p) => p.role !== 'gm' && p.role !== 'spectator');
    const everyone = el('input', { type: 'radio', name: `aud-${c.id}`, checked: true });
    const chosen = el('input', { type: 'radio', name: `aud-${c.id}` });
    const boxes = seats.map((p) => ({ p, box: el('input', { type: 'checkbox', checked: true }) }));
    const move = el('input', { type: 'checkbox', checked: !!c.mapId });
    const stream = el('input', { type: 'checkbox', checked: true });
    const opts = el('div', { class: 'cine-play-opts' },
      el('label', { class: 'cine-check' }, everyone, el('span', { text: 'Everyone (and late joiners)' })),
      el('label', { class: 'cine-check' }, chosen, el('span', { text: 'Only:' })),
      el('div', { class: 'cine-players' }, ...boxes.map(({ p, box }) => el('label', { class: 'cine-check' }, box, el('span', { text: p.name })))),
      c.mapId ? el('label', { class: 'cine-check' }, move, el('span', { text: 'Move them to this scene first' })) : null,
      el('label', { class: 'cine-check' }, stream, el('span', { text: 'Stream view watches too' })),
      el('button', {
        class: 'btn btn-primary btn-sm', type: 'button', text: 'Start',
        onclick: () => {
          const data = { id: c.id, moveToScene: move.checked, stream: stream.checked };
          if (chosen.checked) {
            data.playerIds = boxes.filter((b) => b.box.checked).map((b) => b.p.id);
            if (!data.playerIds.length) return ui.toast('Choose at least one player', { type: 'error' });
          }
          socket.request('cinematic:play', data).then((res) => {
            opts.remove();
            for (const n of res.notes ?? []) ui.toast(n);
            ui.toast(`Playing “${c.name}”`, { type: 'success' });
          }, toastError);
        },
      }));
    row.append(opts);
  }

  function render() {
    ui.clear(listBox);
    if (editing) return renderEditor();
    if (!list.length) listBox.append(el('p', { class: 'muted cine-empty', text: 'No cinematics yet. Frame the map, add title cards and narration, then play it for the table.' }));
    for (const c of list) {
      const row = el('div', { class: 'cine-item' });
      row.append(
        el('div', { class: 'cine-item-head' },
          el('strong', { text: c.name }),
          el('span', { class: 'muted', text: ` · ${c.shots.length} shot${c.shots.length === 1 ? '' : 's'} · ${formatSeconds(duration(c))}${c.mapId ? '' : ' · no scene'}` })),
        el('div', { class: 'cine-actions' },
          el('button', { class: 'btn btn-primary btn-sm', type: 'button', text: 'Play…', onclick: () => playDialog(c, row) }),
          el('button', { class: 'btn btn-sm', type: 'button', text: 'Preview', onclick: () => preview(c) }),
          el('button', { class: 'btn btn-sm', type: 'button', text: 'Edit', onclick: () => { editing = structuredClone(c); render(); } }),
          el('button', {
            class: 'btn btn-sm btn-ghost', type: 'button', text: 'Delete', 'aria-label': `Delete ${c.name}`,
            onclick: (ev) => {
              if (ev.currentTarget.dataset.armed !== '1') {
                ev.currentTarget.dataset.armed = '1';
                ev.currentTarget.textContent = 'Really delete?';
                return;
              }
              socket.request('cinematic:remove', { id: c.id }).catch(toastError);
            },
          }))
      );
      listBox.append(row);
    }
    listBox.append(el('button', { class: 'btn btn-sm', type: 'button', text: '+ New cinematic', onclick: () => { editing = newDraft(); render(); } }));
  }

  function currentShot() {
    const v = board.view;
    return {
      x: Math.round((board.size.w / 2 - v.x) / v.scale),
      y: Math.round((board.size.h / 2 - v.y) / v.scale),
      w: Math.max(50, Math.round(board.size.w / v.scale)),
    };
  }
  function newShot() {
    return { ...currentShot(), travel: 4, hold: 5, transition: 'pan', title: '', subtitle: '', narration: '', image: null, imageMode: 'card' };
  }
  function newDraft() {
    return { id: null, name: '', mapId: ctx.state.map?.active?.id ?? null, letterbox: true, fadeIn: 1.5, fadeOut: 1.5, musicTrackId: null, shots: [newShot()] };
  }

  function input(value, onInput, attrs = {}) {
    const n = el(attrs.multiline ? 'textarea' : 'input', { class: 'cine-input', ...attrs, multiline: undefined });
    n.value = value ?? '';
    n.addEventListener('input', () => onInput(n.value));
    return n;
  }
  function number(value, onInput, min, max, step = 0.5, label = '') {
    const n = el('input', { class: 'cine-num', type: 'number', min: String(min), max: String(max), step: String(step), 'aria-label': label });
    n.value = String(value);
    n.addEventListener('input', () => onInput(Number(n.value)));
    return n;
  }
  function select(options, value, onChange, label) {
    const s = el('select', { class: 'cine-select', 'aria-label': label }, ...options.map(([v, t]) => el('option', { value: v, text: t })));
    s.value = value ?? '';
    s.addEventListener('change', () => onChange(s.value));
    return s;
  }

  async function uploadImage(file, shot) {
    const form = new FormData();
    form.append('file', file);
    try {
      const res = await api.post(`/api/rooms/${ctx.room.code}/cinematic/image`, { form });
      shot.image = res.url;
      render();
    } catch (err) {
      toastError(err);
    }
  }

  function renderEditor() {
    const d = editing;
    const shotsBox = el('div', { class: 'cine-shots' });
    d.shots.forEach((s, i) => {
      const fileIn = el('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp', class: 'cine-file', 'aria-label': `Image for shot ${i + 1}` });
      fileIn.addEventListener('change', () => fileIn.files?.[0] && uploadImage(fileIn.files[0], s));
      const move = (k) => {
        const j = i + k;
        if (j < 0 || j >= d.shots.length) return;
        [d.shots[i], d.shots[j]] = [d.shots[j], d.shots[i]];
        render();
      };
      shotsBox.append(el('div', { class: 'cine-shot' },
        el('div', { class: 'cine-shot-head' },
          el('strong', { text: `Shot ${i + 1}` }),
          el('span', { class: 'cine-shot-tools' },
            el('button', { class: 'btn btn-sm', type: 'button', text: 'Frame current view', title: 'Use what the board shows now', onclick: () => { Object.assign(s, currentShot()); ui.toast(`Shot ${i + 1} framed`); } }),
            el('button', { class: 'btn btn-sm btn-ghost', type: 'button', text: 'Go to', onclick: () => { board.view.scale = scaleFor(s, board.size.w); board.centerOn(s.x, s.y); } }),
            el('button', { class: 'btn btn-sm btn-ghost', type: 'button', text: '↑', 'aria-label': 'Move shot up', onclick: () => move(-1) }),
            el('button', { class: 'btn btn-sm btn-ghost', type: 'button', text: '↓', 'aria-label': 'Move shot down', onclick: () => move(1) }),
            el('button', { class: 'btn btn-sm btn-ghost', type: 'button', text: '×', 'aria-label': `Remove shot ${i + 1}`, onclick: () => { if (d.shots.length > 1) { d.shots.splice(i, 1); render(); } } }))),
        el('div', { class: 'cine-grid' },
          i > 0 ? el('label', {}, el('span', { text: 'Travel (s)' }), number(s.travel, (v) => (s.travel = v), 0, LIMITS.travel, 0.5, 'Travel seconds')) : null,
          el('label', {}, el('span', { text: 'Hold (s)' }), number(s.hold, (v) => (s.hold = v), 0.5, LIMITS.hold, 0.5, 'Hold seconds')),
          i > 0 ? el('label', {}, el('span', { text: 'Transition' }), select(TRANSITIONS.map((t) => [t, { pan: 'Camera glide', fade: 'Fade through black', cut: 'Cut' }[t]]), s.transition, (v) => (s.transition = v), 'Transition')) : null),
        input(s.title, (v) => (s.title = v), { placeholder: 'Title, e.g. Chapter II', maxlength: String(LIMITS.title), 'aria-label': 'Title' }),
        input(s.subtitle, (v) => (s.subtitle = v), { placeholder: 'Subtitle, e.g. The Drowned Crypt', maxlength: String(LIMITS.subtitle), 'aria-label': 'Subtitle' }),
        input(s.narration, (v) => (s.narration = v), { multiline: true, rows: '2', placeholder: 'Narration (types in)', maxlength: String(LIMITS.narration), 'aria-label': 'Narration' }),
        el('div', { class: 'cine-row' },
          s.image ? el('img', { class: 'cine-thumb', src: s.image, alt: '' }) : null,
          fileIn,
          s.image ? select([['card', 'Framed card'], ['full', 'Full screen']], s.imageMode, (v) => (s.imageMode = v), 'Image mode') : null,
          s.image ? el('button', { class: 'btn btn-sm btn-ghost', type: 'button', text: 'Remove image', onclick: () => { s.image = null; render(); } }) : null)));
    });
    const sceneOpts = [['', '(no scene: over black)'], ...scenes.map((m) => [m.id, m.name])];
    if (d.mapId && !scenes.some((m) => m.id === d.mapId)) sceneOpts.push([d.mapId, ctx.state.map?.active?.name ?? 'Current scene']);
    const letter = el('input', { type: 'checkbox', checked: d.letterbox });
    letter.addEventListener('change', () => (d.letterbox = letter.checked));
    listBox.append(
      el('div', { class: 'cine-editor', [ctx.keys.attr]: '' },
        el('label', { class: 'cine-field' }, el('span', { text: 'Name' }), input(d.name, (v) => (d.name = v), { maxlength: String(LIMITS.name), placeholder: 'Arrival at Saltmarsh' })),
        el('label', { class: 'cine-field' }, el('span', { text: 'Scene' }), select(sceneOpts, d.mapId ?? '', (v) => (d.mapId = v || null), 'Scene')),
        el('label', { class: 'cine-field' }, el('span', { text: 'Music cue' }), select([['', 'None'], ...tracks.map((t) => [t.id, t.name])], d.musicTrackId ?? '', (v) => (d.musicTrackId = v || null), 'Music cue')),
        el('div', { class: 'cine-grid' },
          el('label', {}, el('span', { text: 'Fade in (s)' }), number(d.fadeIn, (v) => (d.fadeIn = v), 0, LIMITS.fade, 0.5, 'Fade in')),
          el('label', {}, el('span', { text: 'Fade out (s)' }), number(d.fadeOut, (v) => (d.fadeOut = v), 0, LIMITS.fade, 0.5, 'Fade out')),
          el('label', { class: 'cine-check' }, letter, el('span', { text: 'Letterbox' }))),
        shotsBox,
        d.shots.length < LIMITS.shots ? el('button', { class: 'btn btn-sm', type: 'button', text: '+ Shot from current view', onclick: () => { d.shots.push(newShot()); render(); } }) : null,
        el('div', { class: 'cine-actions' },
          el('button', {
            class: 'btn btn-primary btn-sm', type: 'button', text: 'Save',
            onclick: () => {
              const { id, ...rest } = d;
              socket.request('cinematic:save', { cinematic: id ? { id, ...rest } : rest }).then(() => {
                editing = null;
                render();
              }, toastError);
            },
          }),
          el('button', { class: 'btn btn-sm', type: 'button', text: 'Preview', onclick: () => preview({ ...d, name: d.name || 'Preview', shots: d.shots.map((s, i) => (i === 0 ? { ...s, travel: 0, transition: 'cut' } : s)) }) }),
          el('button', { class: 'btn btn-sm btn-ghost', type: 'button', text: 'Cancel', onclick: () => { editing = null; render(); } })))
    );
  }

  render();
}
