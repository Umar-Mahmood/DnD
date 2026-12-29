// Sound & ambience (F-018): synced music deck with playlists, layered ambience
// (per scene if the GM wants), a soundboard of one-shot effects, procedural
// built-in sounds, and each listener's own volume / mute.
//
// Everything audible goes through one WebAudio graph:
//   music voices ─┐
//   ambience ─────┼─ channel buses (your music / ambience / effects volume) ─ limiter ─ speakers
//   effects ──────┘
// Uploaded files play in <audio> elements routed into the graph; built-ins are
// synthesised (audio-synth.js). Positions come from server timestamps plus a
// measured clock offset, so everyone hears the same moment of a track.
//
// Browsers block sound until the user interacts with the page. When something
// should be playing but the browser holds it back, a "click to enable sound"
// prompt appears; any click on the page also unlocks it.

import {
  SYNTH_LOOPS, SYNTH_SFX, CATEGORIES, LIMITS,
  positionAt, clockOffset, driftCorrection, formatDuration, effectiveGain,
} from './audio-logic.js';
import { createLoop, playSfx } from './audio-synth.js';

const PREFS_KEY = 'rollhaven:audio';
const DEFAULT_PREFS = { master: 0.8, muted: false, music: 1, ambience: 1, sfx: 1 };
const CHANNELS = [
  ['music', 'Music'],
  ['ambience', 'Ambience'],
  ['sfx', 'Effects'],
];
const CATEGORY_LABEL = { music: 'Music', ambience: 'Ambience', sfx: 'Effect' };
const ACCEPT = '.mp3,.ogg,.oga,.wav,.m4a,audio/mpeg,audio/ogg,audio/wav,audio/mp4,audio/x-m4a';
const MAX_FILE_SFX = 6;

function loadPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem(PREFS_KEY));
    return { ...DEFAULT_PREFS, ...(p && typeof p === 'object' ? p : {}) };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}
function savePrefs(p) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(p));
  } catch {
    /* storage disabled: settings last for this visit */
  }
}

/** Trailing-edge throttle for slider streams. */
function throttle(fn, ms) {
  let last = 0;
  let timer = null;
  let args = null;
  return (...a) => {
    args = a;
    const wait = last + ms - Date.now();
    if (wait <= 0) {
      last = Date.now();
      fn(...args);
    } else if (!timer) {
      timer = setTimeout(() => {
        timer = null;
        last = Date.now();
        fn(...args);
      }, wait);
    }
  };
}

export function init(ctx) {
  const { ui, socket, el, bus } = ctx;
  ui.stylesheet('/css/modules/audio.css');
  const isGM = () => ctx.isGM();

  const prefs = loadPrefs();
  let current = null; // last audio:state
  let library = null; // GM only
  let blocked = false; // a play() was refused by the autoplay policy
  let promptDismissed = false;

  // ------------------------------------------------------------ clock sync
  const samples = [];
  let offset = 0;
  let measured = false;
  const serverNow = () => Date.now() + offset;
  async function measureClock(n = 5) {
    for (let i = 0; i < n; i++) {
      try {
        const t0 = Date.now();
        const res = await socket.request('audio:time', {});
        samples.push({ t0, t1: Date.now(), server: res.now });
        if (samples.length > 12) samples.shift();
        offset = clockOffset(samples);
        measured = true;
      } catch {
        return;
      }
      await new Promise((r) => setTimeout(r, 180));
    }
    syncAll();
  }

  // --------------------------------------------------------------- engine
  let ac = null;
  const buses = {};
  let limiter = null;

  function engine() {
    if (ac) return ac;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    ac = new AC({ latencyHint: 'playback' });
    limiter = ac.createDynamicsCompressor();
    limiter.threshold.value = -8;
    limiter.knee.value = 8;
    limiter.ratio.value = 8;
    limiter.attack.value = 0.004;
    limiter.release.value = 0.25;
    limiter.connect(ac.destination);
    for (const [ch] of CHANNELS) {
      buses[ch] = ac.createGain();
      buses[ch].connect(limiter);
    }
    buses.preview = ac.createGain();
    buses.preview.connect(limiter);
    applyPrefs();
    ac.addEventListener('statechange', () => updatePrompt());
    ac.resume().catch(() => {}); // succeeds only if the page was already interacted with
    return ac;
  }

  function applyPrefs() {
    if (!ac) return;
    const t = ac.currentTime;
    for (const [ch] of CHANNELS) buses[ch].gain.setTargetAtTime(effectiveGain(prefs, ch), t, 0.04);
    buses.preview.gain.setTargetAtTime(effectiveGain(prefs, 'music'), t, 0.04);
  }

  const locked = () => !ac || ac.state !== 'running' || blocked;

  function unlock() {
    const a = engine();
    if (!a) return;
    blocked = false;
    const done = () => {
      syncAll(true);
      updatePrompt();
    };
    if (a.state !== 'running') a.resume().then(done, done);
    else done();
  }
  // Any gesture on the page counts: the prompt is a hint, not a gate.
  for (const type of ['pointerdown', 'keydown']) {
    window.addEventListener(type, () => {
      if (locked() && !prefs.muted && (wantsSound() || !prompt.hidden)) unlock();
    }, { capture: true, passive: true });
  }

  function playElement(media) {
    const p = media.play();
    if (p?.catch) {
      p.catch((err) => {
        if (err?.name === 'NotAllowedError') {
          blocked = true;
          updatePrompt();
        }
      });
    }
  }

  /** Common gain handling for both kinds of voice. */
  class Voice {
    constructor(dest) {
      this.gain = ac.createGain();
      this.gain.gain.value = 0;
      this.gain.connect(dest);
      this.volume = 0;
      this.fadeEnd = 0;
      this.dead = false;
      this.target = null; // (duration) => { pos, playing }
    }
    fadeTo(v, secs) {
      const g = this.gain.gain;
      const t = ac.currentTime;
      g.cancelScheduledValues(t);
      g.setValueAtTime(g.value, t);
      g.linearRampToValueAtTime(v, t + Math.max(0.03, secs));
      this.fadeEnd = Math.max(this.fadeEnd, t + secs);
    }
    /** Change the level; during a fade-in the new level is reached when the fade ends. */
    setVolume(v, { fade = 0 } = {}) {
      this.volume = v;
      const remaining = this.fadeEnd - ac.currentTime;
      this.fadeTo(this.audible ? v : 0, Math.max(0.12, fade, remaining));
    }
    get audible() {
      return true;
    }
    stop(fade) {
      if (this.dead) return;
      this.dead = true;
      this.fadeTo(0, fade);
      setTimeout(() => this.dispose(), fade * 1000 + 150);
    }
    dispose() {
      try {
        this.gain.disconnect();
      } catch {
        /* gone */
      }
    }
  }

  class FileVoice extends Voice {
    constructor(url, dest, { loop = false } = {}) {
      super(dest);
      const media = new Audio();
      media.preload = 'auto';
      media.loop = loop;
      media.src = url;
      this.media = media;
      this.source = ac.createMediaElementSource(media);
      this.source.connect(this.gain);
      this.onended = null;
      this.onduration = null;
      media.addEventListener('loadedmetadata', () => {
        if (this.duration) this.onduration?.(this.duration);
        this.sync();
      });
      media.addEventListener('playing', () => this.sync());
      media.addEventListener('ended', () => !this.dead && this.onended?.());
      media.addEventListener('error', () => {
        if (!this.dead && !this.errored) {
          this.errored = true;
          ui.toast('A sound could not be loaded', { type: 'error' });
        }
      });
    }
    get duration() {
      return Number.isFinite(this.media.duration) ? this.media.duration : 0;
    }
    sync(fromGesture = false) {
      if (this.dead || !this.target) return;
      const media = this.media;
      const dur = this.duration;
      const { pos, playing } = this.target(dur);
      if (media.readyState < 1) return; // waits for loadedmetadata
      if (!playing) {
        if (!media.paused) media.pause();
        if (Math.abs(media.currentTime - pos) > 0.3) media.currentTime = pos;
        return;
      }
      if (dur && !media.loop && pos >= dur - 0.05) {
        if (!media.paused) media.pause();
        return;
      }
      if (media.paused) {
        media.currentTime = pos;
        if (!blocked || fromGesture) playElement(media);
        return;
      }
      const c = driftCorrection(media.currentTime, pos, { period: media.loop ? dur : 0 });
      if (c.seek != null) media.currentTime = c.seek;
      if (media.playbackRate !== c.rate) media.playbackRate = c.rate;
    }
    dispose() {
      this.media.pause();
      this.media.removeAttribute('src');
      this.media.load();
      try {
        this.source.disconnect();
      } catch {
        /* gone */
      }
      super.dispose();
    }
  }

  class SynthVoice extends Voice {
    constructor(kind, dest) {
      super(dest);
      this.playing = true;
      this.loop = createLoop(ac, kind, this.gain);
    }
    get audible() {
      return this.playing;
    }
    sync() {
      if (this.dead || !this.target) return;
      const { playing } = this.target(0);
      if (playing !== this.playing) {
        this.playing = playing;
        this.fadeTo(playing ? this.volume : 0, 0.4);
      }
    }
    dispose() {
      this.loop.stop();
      super.dispose();
    }
  }

  function makeVoice(track, dest, opts) {
    return track.kind === 'synth' ? new SynthVoice(track.synth, dest) : new FileVoice(track.url, dest, opts);
  }

  // -------------------------------------------------------- applying state
  const music = { key: null, voice: null };
  const layerVoices = new Map(); // layer id -> { voice, trackId }

  function crossfade() {
    return Math.max(0.05, current?.deck?.crossfade ?? 3);
  }

  function applyMusic() {
    const m = current?.music;
    const key = m ? `${m.trackId}#${m.seq}` : null;
    const deckVolume = current?.deck?.volume ?? 0.8;
    if (key !== music.key) {
      const hadVoice = !!music.voice;
      music.voice?.stop(crossfade());
      music.voice = null;
      music.key = key;
      if (m) {
        const v = makeVoice(m.track, buses.music, { loop: m.loop });
        if (v instanceof FileVoice) {
          v.onended = () => {
            // The server advances by itself when it knows the length; this covers unknown lengths.
            if (isGM() && current?.music?.seq === m.seq) socket.send('audio:music:ended', { seq: m.seq });
          };
          v.onduration = (d) => {
            if (isGM() && !m.track.duration) socket.send('audio:track:update', { id: m.trackId, duration: d });
          };
        }
        v.volume = deckVolume;
        v.fadeTo(deckVolume, hadVoice ? crossfade() : 0.5);
        music.voice = v;
      }
    }
    const v = music.voice;
    if (!v || !m) return;
    if (v.media) v.media.loop = !!m.loop;
    v.target = (dur) => ({
      pos: positionAt(m, serverNow(), { duration: m.track.duration || dur, loop: m.loop }),
      playing: m.pausedAt == null,
    });
    if (v.volume !== deckVolume) v.setVolume(deckVolume);
    v.sync();
  }

  function applyLayers() {
    const layers = (current?.mix?.layers ?? []).filter((l) => !l.paused);
    const wanted = new Map(layers.map((l) => [l.id, l]));
    for (const [id, entry] of layerVoices) {
      const l = wanted.get(id);
      if (!l || l.track.id !== entry.trackId) {
        entry.voice.stop(crossfade());
        layerVoices.delete(id);
      }
    }
    for (const l of layers) {
      let entry = layerVoices.get(l.id);
      if (!entry) {
        const voice = makeVoice(l.track, buses.ambience, { loop: true });
        voice.volume = l.volume;
        voice.fadeTo(l.volume, crossfade());
        entry = { voice, trackId: l.track.id };
        layerVoices.set(l.id, entry);
      }
      entry.voice.target = (dur) => ({ pos: positionAt(l, serverNow(), { duration: l.track.duration || dur, loop: true }), playing: true });
      if (entry.voice.volume !== l.volume) entry.voice.setVolume(l.volume);
      entry.voice.sync();
    }
  }

  function syncAll(fromGesture = false) {
    music.voice?.sync(fromGesture);
    for (const { voice } of layerVoices.values()) voice.sync(fromGesture);
  }

  function wantsSound() {
    if (!current) return false;
    return (current.music && current.music.pausedAt == null) || current.mix.layers.some((l) => !l.paused);
  }

  function applyState(s) {
    if (!s) return;
    if (!measured && typeof s.now === 'number') offset = s.now - Date.now();
    current = s;
    if (engine()) {
      applyMusic();
      applyLayers();
    }
    updatePrompt();
    renderNow();
    renderMixer();
  }

  socket.on('audio:state', applyState);
  socket.on('audio:library', (lib) => {
    library = lib;
    renderGM();
    probeDurations();
  });

  // One-shot effects for everyone.
  let fileSfx = 0;
  socket.on('audio:sfx', ({ track, volume, at }) => {
    if (!track || serverNow() - at > 4000) return; // stale (reconnect backlog)
    flashSfx(track.name);
    if (!engine() || prefs.muted) return;
    if (locked()) {
      updatePrompt(true);
      return;
    }
    if (track.kind === 'synth') {
      playSfx(ac, track.synth, buses.sfx, volume);
      return;
    }
    if (fileSfx >= MAX_FILE_SFX) return;
    fileSfx++;
    const media = new Audio(track.url);
    const src = ac.createMediaElementSource(media);
    const g = ac.createGain();
    g.gain.value = volume;
    src.connect(g).connect(buses.sfx);
    const done = () => {
      fileSfx--;
      try {
        src.disconnect();
        g.disconnect();
      } catch {
        /* gone */
      }
      media.removeAttribute('src');
    };
    media.addEventListener('ended', done, { once: true });
    media.addEventListener('error', done, { once: true });
    playElement(media);
  });

  // Scene changes: the server re-syncs moved players; a GM previewing asks again.
  let lastMapId;
  bus.on('map:changed', (state) => {
    const id = state?.active?.id ?? null;
    if (id === lastMapId) return;
    lastMapId = id;
    renderMixer();
    socket.request('audio:get', {}).then((res) => applyState(res.state), () => {});
  });

  bus.on('room:joined', () => {
    samples.length = 0;
    measured = false;
    measureClock(5);
  });
  setInterval(() => syncAll(), 2000);
  setInterval(() => measureClock(1), 45_000);

  // --------------------------------------------------------------- prompt
  const prompt = el(
    'div',
    { class: 'au-prompt', role: 'status', hidden: true, [ctx.keys.attr]: '' },
    el('span', { class: 'au-prompt-icon', 'aria-hidden': 'true', text: '♫' }),
    el('span', { class: 'au-prompt-text', text: 'The table has sound.' }),
    el('button', { class: 'btn btn-primary btn-sm', type: 'button', text: 'Enable sound', onclick: () => unlock() }),
    el('button', {
      class: 'btn btn-ghost btn-sm btn-icon', type: 'button', title: 'Not now', 'aria-label': 'Dismiss',
      text: '×', onclick: () => { promptDismissed = true; updatePrompt(); },
    })
  );
  prompt.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      promptDismissed = true;
      updatePrompt();
    }
  });
  document.body.append(prompt);

  function updatePrompt(force = false) {
    if (force) promptDismissed = false;
    const show = !prefs.muted && !promptDismissed && locked() && (force || wantsSound());
    prompt.hidden = !show;
    enableBtn.hidden = !locked() || prefs.muted;
  }

  // ------------------------------------------------------ top-bar button
  const muteBtn = ui.action({
    id: 'sound', icon: '🔊', title: 'Mute sound (only for you)', order: 80,
    onClick: () => setPref('muted', !prefs.muted),
  });
  function renderMuteBtn() {
    const icon = muteBtn.querySelector('span');
    if (icon) icon.textContent = prefs.muted ? '🔇' : '🔊';
    muteBtn.title = prefs.muted ? 'Unmute sound' : 'Mute sound (only for you)';
    muteBtn.setAttribute('aria-pressed', String(prefs.muted));
    muteBtn.classList.toggle('au-muted', prefs.muted);
  }

  function setPref(key, value) {
    prefs[key] = value;
    savePrefs(prefs);
    engine();
    applyPrefs();
    if (key === 'muted' && !value) {
      promptDismissed = false;
      if (locked()) unlock(); // the click on "unmute" is a gesture
    }
    renderMuteBtn();
    renderListen();
    updatePrompt();
  }

  // ------------------------------------------------------------------ UI
  ui.tab('sound', { label: 'Sound', order: 48, icon: '♫' });

  // Sliders that a re-render must not yank from under the user's pointer.
  function slider({ value, min = 0, max = 1, step = 0.01, label, oninput }) {
    const input = el('input', { type: 'range', class: 'au-range', min, max, step, 'aria-label': label });
    input.value = String(value);
    input.addEventListener('input', () => oninput(Number(input.value)));
    return input;
  }
  const setIfIdle = (input, v) => {
    if (document.activeElement !== input && !input.matches(':active')) input.value = String(v);
  };

  // Your volume (everyone).
  const listenBody = ui.section('sound', { id: 'listen', order: 10, title: 'Your volume' });
  const enableBtn = el('button', { class: 'btn btn-primary btn-sm au-enable', type: 'button', text: '♫ Enable sound', hidden: true, onclick: () => unlock() });
  const masterSlider = slider({ value: prefs.master, label: 'Master volume', oninput: (v) => setPref('master', v) });
  const muteToggle = el('button', { class: 'btn btn-sm au-mute', type: 'button', onclick: () => setPref('muted', !prefs.muted) });
  const chSliders = {};
  const channelRows = CHANNELS.map(([ch, label]) => {
    chSliders[ch] = slider({ value: prefs[ch], label: `${label} volume`, oninput: (v) => setPref(ch, v) });
    return el('label', { class: 'au-row' }, el('span', { class: 'au-row-label', text: label }), chSliders[ch]);
  });
  listenBody.append(
    enableBtn,
    el('div', { class: 'au-master' }, muteToggle, el('label', { class: 'au-row au-grow' }, el('span', { class: 'au-row-label', text: 'Master' }), masterSlider)),
    el('details', { class: 'au-details' }, el('summary', { text: 'Channels' }), ...channelRows),
    el('small', { class: 'hint', text: 'Only changes what you hear.' })
  );
  function renderListen() {
    setIfIdle(masterSlider, prefs.master);
    for (const [ch] of CHANNELS) setIfIdle(chSliders[ch], prefs[ch]);
    muteToggle.textContent = prefs.muted ? '🔇 Muted' : '🔊 On';
    muteToggle.classList.toggle('btn-danger', prefs.muted);
    muteToggle.setAttribute('aria-pressed', String(prefs.muted));
    document.body.classList.toggle('au-is-muted', prefs.muted);
  }

  // Now playing (everyone; transport for the GM).
  const nowBody = ui.section('sound', { id: 'now', order: 20, title: 'Now playing' });
  const nowTitle = el('div', { class: 'au-now-title' });
  const nowSub = el('div', { class: 'au-now-sub' });
  const timeCur = el('span', { class: 'au-time' });
  const timeDur = el('span', { class: 'au-time' });
  const seek = slider({
    value: 0, min: 0, max: 1, step: 0.1, label: 'Position',
    oninput: throttle((v) => socket.request('audio:music:control', { action: 'seek', position: v }).catch(toastError), 250),
  });
  seek.disabled = true;
  const progress = el('div', { class: 'au-progress' }, timeCur, seek, timeDur);
  const ambienceLine = el('div', { class: 'au-ambience-line' });
  const sfxFlash = el('div', { class: 'au-sfx-flash', 'aria-live': 'polite' });
  const transport = el('div', { class: 'au-transport' });
  nowBody.append(el('div', { class: 'au-now' }, el('div', { class: 'au-disc', 'aria-hidden': 'true' }), el('div', { class: 'au-now-text' }, nowTitle, nowSub)), progress, transport, ambienceLine, sfxFlash);

  const control = (action) => socket.request('audio:music:control', { action }).catch(toastError);
  const deckSet = (patch) => socket.request('audio:deck', patch).catch(toastError);
  const tBtn = (text, title, onclick, cls = '') => el('button', { class: `btn btn-sm au-tbtn ${cls}`, type: 'button', text, title, 'aria-label': title, onclick });
  const playPause = tBtn('▶', 'Play', () => {
    const m = current?.music;
    if (!m) return;
    control(m.pausedAt == null ? 'pause' : 'resume');
  }, 'au-play');
  const repeatBtn = tBtn('⟳', 'Repeat', () => {
    const order = ['off', 'all', 'one'];
    deckSet({ repeat: order[(order.indexOf(current?.deck?.repeat ?? 'all') + 1) % 3] });
  });
  const shuffleBtn = tBtn('⤮', 'Shuffle', () => deckSet({ shuffle: !current?.deck?.shuffle }));
  const deckVol = slider({ value: 0.8, label: 'Music volume for everyone', oninput: throttle((v) => deckSet({ volume: v }), 120) });
  const fadeSel = el('select', { class: 'au-select', 'aria-label': 'Crossfade', onchange: () => deckSet({ crossfade: Number(fadeSel.value) }) },
    ...[0, 1, 2, 3, 5, 8, 12].map((s) => el('option', { value: String(s), text: s ? `${s} s fade` : 'No fade' })));
  if (isGM()) {
    transport.append(
      el('div', { class: 'au-tbtns' },
        tBtn('⏮', 'Previous', () => control('prev')),
        playPause,
        tBtn('⏭', 'Next', () => control('next')),
        tBtn('■', 'Stop', () => control('stop')),
        repeatBtn,
        shuffleBtn),
      el('div', { class: 'au-deck-row' }, el('label', { class: 'au-row au-grow' }, el('span', { class: 'au-row-label', text: 'Volume', title: 'Music volume for everyone' }), deckVol), fadeSel)
    );
  }

  function trackName(id) {
    if (!id) return '';
    return [...SYNTH_LOOPS, ...SYNTH_SFX].find((t) => t.id === id)?.name ?? library?.tracks.find((t) => t.id === id)?.name ?? '';
  }

  function renderNow() {
    const m = current?.music;
    nowBody.closest('.panel-section')?.classList.toggle('au-playing', !!m && m.pausedAt == null);
    if (!m) {
      nowTitle.textContent = 'Silence';
      nowSub.textContent = isGM() ? 'Play a track or playlist from below.' : 'The GM has no music playing.';
      progress.hidden = true;
    } else {
      nowTitle.textContent = m.track.name;
      const bits = [];
      if (m.pausedAt != null) bits.push('Paused');
      if (isGM() && library?.music?.playlistId) {
        const pl = library.playlists.find((p) => p.id === library.music.playlistId);
        if (pl) bits.push(`${pl.name} · ${(library.music.index ?? 0) + 1}/${pl.trackIds.length}`);
      }
      if (m.loop) bits.push('Looping');
      nowSub.textContent = bits.join(' · ') || (m.track.kind === 'synth' ? 'Built-in' : 'Playing');
      progress.hidden = false;
    }
    playPause.textContent = m && m.pausedAt == null ? '❚❚' : '▶';
    playPause.title = m && m.pausedAt == null ? 'Pause' : 'Resume';
    playPause.disabled = !m;
    const deck = current?.deck;
    if (deck) {
      repeatBtn.classList.toggle('on', deck.repeat !== 'off');
      repeatBtn.textContent = deck.repeat === 'one' ? '⟳1' : '⟳';
      repeatBtn.title = { off: 'Repeat: off', all: 'Repeat: all', one: 'Repeat: this track' }[deck.repeat];
      shuffleBtn.classList.toggle('on', !!deck.shuffle);
      shuffleBtn.title = deck.shuffle ? 'Shuffle: on' : 'Shuffle: off';
      setIfIdle(deckVol, deck.volume);
      if (document.activeElement !== fadeSel) fadeSel.value = String([0, 1, 2, 3, 5, 8, 12].reduce((a, b) => (Math.abs(b - deck.crossfade) < Math.abs(a - deck.crossfade) ? b : a)));
    }
    const amb = (current?.mix?.layers ?? []).filter((l) => !l.paused).map((l) => l.track.name);
    ambienceLine.textContent = amb.length ? `Ambience: ${amb.join(' · ')}` : '';
    ambienceLine.hidden = !amb.length;
    tickProgress();
  }

  function tickProgress() {
    const m = current?.music;
    if (!m || progress.hidden) return;
    const dur = m.track.duration || music.voice?.duration || 0;
    const pos = positionAt(m, serverNow(), { duration: dur, loop: m.loop });
    timeCur.textContent = formatDuration(pos);
    timeDur.textContent = dur ? formatDuration(dur) : (m.track.kind === 'synth' ? '∞' : '–:––');
    seek.max = String(dur || 1);
    seek.disabled = !isGM() || !dur;
    setIfIdle(seek, pos);
  }
  setInterval(() => {
    if (ui.activeTab === 'sound') tickProgress();
  }, 500);

  let flashTimer = null;
  function flashSfx(name) {
    sfxFlash.textContent = `✦ ${name}`;
    sfxFlash.classList.add('show');
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => sfxFlash.classList.remove('show'), 2200);
  }

  function toastError(err) {
    ui.toast(err?.message || 'Something went wrong', { type: 'error' });
  }

  renderMuteBtn();
  renderListen();
  renderNow();
  updatePrompt();

  // Read-only hook for other modules (and devtools): what is playing and how loud.
  ctx.state.audio = {
    get state() { return current; },
    get prefs() { return { ...prefs }; },
    get locked() { return locked(); },
    get context() { return ac; },
    musicPosition: () => music.voice?.media?.currentTime ?? null,
    layerCount: () => layerVoices.size,
    serverNow,
    unlock,
    setPref,
    /**
     * Play a built-in synth one-shot (e.g. 'thunder') on THIS client only, through the
     * SFX bus (so the player's volume/mute apply). Used by weather lightning (F-054),
     * whose strikes are already in sync on every client. Returns false if silent.
     */
    playLocalSfx(synth, volume = 1) {
      if (!SYNTH_SFX.some((t) => t.synth === synth) || !engine() || prefs.muted || locked()) return false;
      playSfx(ac, synth, buses.sfx, Math.min(1, Math.max(0, Number(volume) || 0)));
      return true;
    },
  };

  // ------------------------------------------------------------ GM only
  let renderMixer = () => {};
  let renderGM = () => {};
  let probeDurations = () => {};
  if (!isGM()) return;

  const allTracks = () => [
    ...(library?.synth ?? []),
    ...(library?.tracks ?? []),
  ];
  const findTrack = (id) => allTracks().find((t) => t.id === id) ?? null;

  // Local preview through your own speakers only.
  let preview = null;
  function stopPreview() {
    preview?.stop?.();
    preview = null;
    renderLibrary();
  }
  function startPreview(track) {
    const id = track.id;
    const same = preview?.id === id;
    stopPreview();
    if (same || !engine()) return;
    if (locked()) unlock();
    if (track.kind === 'synth' && track.category === 'sfx') {
      playSfx(ac, track.synth, buses.preview, 1);
      return;
    }
    const v = track.kind === 'synth' ? new SynthVoice(track.synth, buses.preview) : new FileVoice(track.url, buses.preview);
    v.volume = 1;
    v.fadeTo(1, 0.3);
    v.target = () => ({ pos: 0, playing: true });
    if (v.media) {
      v.media.addEventListener('loadedmetadata', () => playElement(v.media), { once: true });
      v.target = null; // free-running
      v.onended = () => stopPreview();
    }
    const stopAfter = track.kind === 'synth' ? setTimeout(() => preview?.id === id && stopPreview(), 15_000) : null;
    preview = { id, stop: () => { clearTimeout(stopAfter); v.stop(0.3); } };
    renderLibrary();
  }

  // ---- ambience mixer
  const mixBody = ui.section('sound', { id: 'ambience', order: 30, title: 'Ambience' });
  const mixTarget = el('div', { class: 'au-mix-target' });
  const sceneToggle = el('input', { type: 'checkbox' });
  const sceneToggleLabel = el('span');
  const sceneRow = el('label', { class: 'au-check' }, sceneToggle, sceneToggleLabel);
  sceneToggle.addEventListener('change', () => {
    const mapId = ctx.state.map?.active?.id;
    if (!mapId) return;
    socket.request('audio:mix:scene', { mapId, enabled: sceneToggle.checked, copy: true })
      .then(() => socket.request('audio:get', {}))
      .then((res) => applyState(res.state))
      .catch(toastError);
  });
  const layerList = el('div', { class: 'au-layers' });
  const addSel = el('select', { class: 'au-select au-grow', 'aria-label': 'Sound to add' });
  const addBtn = el('button', { class: 'btn btn-secondary btn-sm', type: 'button', text: '+ Layer', onclick: () => addLayer(addSel.value) });
  const clearBtn = el('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: 'Stop all', onclick: () => socket.request('audio:mix:clear', {}).catch(toastError) });
  mixBody.append(mixTarget, sceneRow, layerList, el('div', { class: 'au-add' }, addSel, addBtn), el('div', { class: 'au-mix-foot' }, clearBtn));

  function addLayer(trackId) {
    if (!trackId) return;
    if (locked()) unlock();
    socket.request('audio:layer:add', { trackId }).catch(toastError);
  }

  const layerRows = new Map(); // layer id -> { row, vol, pauseBtn }
  const sendLayerVolume = new Map();
  renderMixer = () => {
    const mapActive = ctx.state.map?.active;
    const scene = current?.mix?.scene ?? null;
    mixTarget.textContent = scene
      ? `Scene ambience · ${mapActive?.id === scene ? mapActive.name : 'this scene'}`
      : 'Table ambience · every scene without its own';
    sceneRow.hidden = !mapActive;
    sceneToggle.checked = !!scene;
    sceneToggleLabel.textContent = mapActive ? `Give “${mapActive.name}” its own ambience` : '';
    const layers = current?.mix?.layers ?? [];
    for (const [id, r] of layerRows) {
      if (!layers.some((l) => l.id === id)) {
        r.row.remove();
        layerRows.delete(id);
      }
    }
    for (const l of layers) {
      let r = layerRows.get(l.id);
      if (!r) {
        if (!sendLayerVolume.has(l.id)) sendLayerVolume.set(l.id, throttle((v) => socket.request('audio:layer:update', { id: l.id, volume: v }).catch(toastError), 120));
        const vol = slider({ value: l.volume, label: `${l.track.name} volume`, oninput: (v) => sendLayerVolume.get(l.id)(v) });
        const pauseBtn = el('button', { class: 'btn btn-ghost btn-sm btn-icon', type: 'button' });
        pauseBtn.addEventListener('click', () => socket.request('audio:layer:update', { id: l.id, paused: !r.paused }).catch(toastError));
        const name = el('span', { class: 'au-layer-name' });
        const row = el('div', { class: 'au-layer' },
          el('span', { class: 'au-layer-wave', 'aria-hidden': 'true' }, el('i'), el('i'), el('i')),
          name, vol, pauseBtn,
          el('button', { class: 'btn btn-ghost btn-sm btn-icon au-x', type: 'button', title: 'Remove layer', 'aria-label': 'Remove layer', text: '×', onclick: () => socket.request('audio:layer:remove', { id: l.id }).catch(toastError) }));
        r = { row, vol, pauseBtn, name, paused: false };
        layerRows.set(l.id, r);
      }
      r.paused = l.paused;
      r.name.textContent = l.track.name;
      r.row.classList.toggle('paused', l.paused);
      r.pauseBtn.textContent = l.paused ? '▶' : '❚❚';
      r.pauseBtn.title = l.paused ? 'Resume layer' : 'Pause layer';
      r.pauseBtn.setAttribute('aria-label', r.pauseBtn.title);
      setIfIdle(r.vol, l.volume);
      layerList.append(r.row);
    }
    if (!layers.length) {
      if (!layerList.querySelector('.au-empty')) layerList.append(el('p', { class: 'au-empty muted', text: 'No ambience. Layer rain over a crackling fire, a tavern over the wind…' }));
    } else layerList.querySelector('.au-empty')?.remove();
    const full = layers.length >= LIMITS.layers;
    addBtn.disabled = full;
    addBtn.title = full ? `At most ${LIMITS.layers} layers` : 'Add this sound as a looping layer';
  };

  function fillAddSelect() {
    const keep = addSel.value;
    ui.clear(addSel);
    addSel.append(el('option', { value: '', text: 'Add a sound…' }));
    addSel.append(el('optgroup', { label: 'Built-in ambience' }, ...SYNTH_LOOPS.map((t) => el('option', { value: t.id, text: t.name }))));
    const up = library?.tracks ?? [];
    const amb = up.filter((t) => t.category === 'ambience');
    const rest = up.filter((t) => t.category !== 'ambience');
    if (amb.length) addSel.append(el('optgroup', { label: 'Your ambience' }, ...amb.map((t) => el('option', { value: t.id, text: t.name }))));
    if (rest.length) addSel.append(el('optgroup', { label: 'Other uploads' }, ...rest.map((t) => el('option', { value: t.id, text: t.name }))));
    addSel.value = keep && findTrack(keep) ? keep : '';
  }
  addSel.addEventListener('change', () => {
    if (addSel.value) {
      addLayer(addSel.value);
      addSel.value = '';
    }
  });

  // ---- soundboard
  const boardBody = ui.section('sound', { id: 'soundboard', order: 40, title: 'Soundboard' });
  let sfxVolume = 1;
  const pads = el('div', { class: 'au-pads' });
  boardBody.append(
    pads,
    el('label', { class: 'au-row' }, el('span', { class: 'au-row-label', text: 'Volume' }), slider({ value: 1, label: 'Effect volume for everyone', oninput: (v) => { sfxVolume = v; } })),
    el('small', { class: 'hint', text: 'Effects play once for everyone. Upload short clips as “Effect” to add pads.' })
  );
  function fire(trackId) {
    if (locked()) unlock();
    socket.request('audio:sfx', { trackId, volume: sfxVolume }).catch(toastError);
  }
  function renderPads() {
    ui.clear(pads);
    const mine = (library?.tracks ?? []).filter((t) => t.category === 'sfx');
    for (const t of [...SYNTH_SFX, ...mine]) {
      pads.append(el('button', {
        class: `au-pad${t.kind === 'file' ? ' au-pad-file' : ''}`, type: 'button', title: `Play “${t.name}” for everyone`, onclick: (ev) => {
          ev.currentTarget.classList.remove('hit');
          void ev.currentTarget.offsetWidth;
          ev.currentTarget.classList.add('hit');
          fire(t.id);
        },
      }, el('span', { text: t.name })));
    }
  }

  // ---- playlists
  const plBody = ui.section('sound', { id: 'playlists', order: 50, title: 'Playlists' });
  const plName = el('input', { type: 'text', maxlength: 60, placeholder: 'New playlist, e.g. Combat', 'aria-label': 'Playlist name' });
  const plList = el('div', { class: 'au-playlists' });
  const open = new Set();
  plBody.append(
    el('form', {
      class: 'au-add', onsubmit: (ev) => {
        ev.preventDefault();
        const name = plName.value.trim();
        if (!name) return;
        socket.request('audio:playlist:create', { name }).then((res) => {
          plName.value = '';
          open.add(res.playlist.id);
          renderPlaylists();
        }, toastError);
      },
    }, plName, el('button', { class: 'btn btn-secondary btn-sm', type: 'submit', text: 'Create' })),
    plList
  );

  const confirmTimers = new WeakMap();
  /** A delete button that needs a second click within 3 s. */
  function dangerBtn(title, onConfirm) {
    const b = el('button', { class: 'btn btn-ghost btn-sm btn-icon au-x', type: 'button', title, 'aria-label': title, text: '×' });
    b.addEventListener('click', () => {
      if (b.classList.contains('armed')) {
        clearTimeout(confirmTimers.get(b));
        onConfirm();
        return;
      }
      b.classList.add('armed');
      b.textContent = 'Sure?';
      confirmTimers.set(b, setTimeout(() => {
        b.classList.remove('armed');
        b.textContent = '×';
      }, 3000));
    });
    return b;
  }

  function updatePlaylist(id, patch) {
    return socket.request('audio:playlist:update', { id, ...patch }).catch(toastError);
  }

  function renderPlaylists() {
    ui.clear(plList);
    const lists = library?.playlists ?? [];
    if (!lists.length) plList.append(el('p', { class: 'au-empty muted', text: 'Group tracks into playlists for exploration, combat, the tavern…' }));
    const playingId = library?.music?.playlistId;
    for (const pl of lists) {
      const isOpen = open.has(pl.id);
      const name = el('button', {
        class: 'au-pl-name', type: 'button', 'aria-expanded': String(isOpen), title: 'Show tracks (double-click to rename)',
        onclick: () => {
          if (open.has(pl.id)) open.delete(pl.id);
          else open.add(pl.id);
          renderPlaylists();
        },
        ondblclick: () => rename(name, pl.name, (v) => updatePlaylist(pl.id, { name: v })),
      }, el('span', { class: 'au-caret', 'aria-hidden': 'true', text: isOpen ? '▾' : '▸' }), el('span', { text: pl.name }), el('small', { class: 'muted', text: ` ${pl.trackIds.length}` }));
      const head = el('div', { class: `au-pl-head${playingId === pl.id ? ' playing' : ''}` },
        name,
        el('button', {
          class: 'btn btn-secondary btn-sm', type: 'button', text: '▶ Play', disabled: !pl.trackIds.length,
          onclick: () => { if (locked()) unlock(); socket.request('audio:music:play', { playlistId: pl.id }).catch(toastError); },
        }),
        dangerBtn('Delete playlist', () => socket.request('audio:playlist:remove', { id: pl.id }).catch(toastError)));
      const box = el('div', { class: 'au-pl' }, head);
      if (isOpen) {
        const ol = el('ol', { class: 'au-pl-tracks' });
        pl.trackIds.forEach((tid, i) => {
          const t = findTrack(tid);
          const move = (d) => {
            const ids = [...pl.trackIds];
            const j = i + d;
            if (j < 0 || j >= ids.length) return;
            [ids[i], ids[j]] = [ids[j], ids[i]];
            updatePlaylist(pl.id, { trackIds: ids });
          };
          const nowPlaying = playingId === pl.id && current?.music?.trackId === tid;
          ol.append(el('li', { class: nowPlaying ? 'playing' : '' },
            el('button', { class: 'au-link', type: 'button', title: 'Play from here', text: t?.name ?? 'Missing track', onclick: () => { if (locked()) unlock(); socket.request('audio:music:play', { playlistId: pl.id, index: i }).catch(toastError); } }),
            el('span', { class: 'au-dur', text: t?.duration ? formatDuration(t.duration) : '' }),
            el('button', { class: 'btn btn-ghost btn-sm btn-icon', type: 'button', title: 'Move up', 'aria-label': 'Move up', text: '↑', disabled: i === 0, onclick: () => move(-1) }),
            el('button', { class: 'btn btn-ghost btn-sm btn-icon', type: 'button', title: 'Move down', 'aria-label': 'Move down', text: '↓', disabled: i === pl.trackIds.length - 1, onclick: () => move(1) }),
            el('button', { class: 'btn btn-ghost btn-sm btn-icon au-x', type: 'button', title: 'Remove from playlist', 'aria-label': 'Remove from playlist', text: '×', onclick: () => updatePlaylist(pl.id, { trackIds: pl.trackIds.filter((_, k) => k !== i) }) })));
        });
        const add = el('select', { class: 'au-select', 'aria-label': 'Add a track' },
          el('option', { value: '', text: '+ Add a track…' }),
          ...(library?.tracks ?? []).filter((t) => !pl.trackIds.includes(t.id)).map((t) => el('option', { value: t.id, text: `${t.name} · ${CATEGORY_LABEL[t.category]}` })),
          el('optgroup', { label: 'Built-in' }, ...SYNTH_LOOPS.filter((t) => !pl.trackIds.includes(t.id)).map((t) => el('option', { value: t.id, text: t.name }))));
        add.addEventListener('change', () => add.value && updatePlaylist(pl.id, { trackIds: [...pl.trackIds, add.value] }));
        box.append(ol, add);
      }
      plList.append(box);
    }
  }

  /** Inline rename on a node; Enter saves, Esc cancels. */
  function rename(node, value, save) {
    const input = el('input', { type: 'text', class: 'au-rename', maxlength: 80, value });
    input.value = value;
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      const v = input.value.trim();
      input.replaceWith(node);
      if (ok && v && v !== value) save(v);
    };
    input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') finish(true);
      if (ev.key === 'Escape') {
        ev.stopPropagation();
        finish(false);
      }
    });
    input.addEventListener('blur', () => finish(true));
    node.replaceWith(input);
    input.focus();
    input.select();
  }

  // ---- library
  const libBody = ui.section('sound', { id: 'library', order: 60, title: 'Library' });
  const fileInput = el('input', { type: 'file', accept: ACCEPT, multiple: true, 'aria-label': 'Audio files' });
  const catSel = el('select', { class: 'au-select', 'aria-label': 'Upload as' }, ...CATEGORIES.map((c) => el('option', { value: c, text: `as ${CATEGORY_LABEL[c]}` })));
  const upBtn = el('button', { class: 'btn btn-secondary btn-sm', type: 'button', text: 'Upload' });
  const upStatus = el('div', { class: 'au-up-status hint' });
  const quota = el('div', { class: 'au-quota' }, el('div', { class: 'au-quota-fill' }));
  const quotaText = el('small', { class: 'hint' });
  let filter = 'all';
  const filters = el('div', { class: 'au-filters', role: 'group', 'aria-label': 'Show' });
  const libList = el('ul', { class: 'au-lib' });
  libBody.append(
    el('div', { class: 'au-upload' }, fileInput, el('div', { class: 'au-add' }, catSel, upBtn)),
    upStatus,
    el('div', { class: 'au-quota-row' }, quota, quotaText),
    filters,
    libList,
    el('small', { class: 'hint', text: 'MP3, Ogg, WAV or M4A. Tracks stay hidden from players until you play them.' })
  );

  upBtn.addEventListener('click', async () => {
    const files = [...(fileInput.files ?? [])];
    if (!files.length) {
      fileInput.click();
      return;
    }
    upBtn.disabled = true;
    let okCount = 0;
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      upStatus.textContent = `Uploading ${i + 1}/${files.length}: ${f.name}…`;
      if (f.size > (library?.limits?.fileBytes ?? LIMITS.fileBytes)) {
        ui.toast(`${f.name} is too large (max ${Math.round(LIMITS.fileBytes / 1048576)} MB)`, { type: 'error' });
        continue;
      }
      const form = new FormData();
      form.append('name', f.name.replace(/\.[A-Za-z0-9]{1,5}$/, '').replace(/[_]+/g, ' ').slice(0, 80));
      form.append('category', catSel.value);
      form.append('file', f);
      try {
        await ctx.api.post(`/api/rooms/${ctx.room.code}/audio`, { form });
        okCount++;
      } catch (err) {
        ui.toast(`${f.name}: ${err.message}`, { type: 'error' });
      }
    }
    upStatus.textContent = okCount ? `Uploaded ${okCount} track${okCount === 1 ? '' : 's'}.` : '';
    fileInput.value = '';
    upBtn.disabled = false;
  });

  function renderFilters() {
    ui.clear(filters);
    for (const [id, label] of [['all', 'All'], ['music', 'Music'], ['ambience', 'Ambience'], ['sfx', 'Effects']]) {
      filters.append(el('button', {
        class: `au-chip${filter === id ? ' on' : ''}`, type: 'button', text: label, 'aria-pressed': String(filter === id),
        onclick: () => { filter = id; renderFilters(); renderLibrary(); },
      }));
    }
  }

  function renderLibrary() {
    ui.clear(libList);
    const tracks = (library?.tracks ?? []).filter((t) => filter === 'all' || t.category === filter);
    const used = library?.usedBytes ?? 0;
    const max = library?.limits?.roomBytes ?? LIMITS.roomBytes;
    quota.firstChild.style.width = `${Math.min(100, (used / max) * 100)}%`;
    quotaText.textContent = `${(used / 1048576).toFixed(1)} of ${Math.round(max / 1048576)} MB`;
    if (!tracks.length) {
      libList.append(el('li', { class: 'au-empty muted', text: library?.tracks?.length ? 'Nothing in this category.' : 'No uploads yet. The built-in sounds are ready in Ambience and Soundboard.' }));
    }
    const playing = current?.music?.trackId;
    for (const t of tracks) {
      const name = el('span', { class: 'au-lib-name', title: 'Double-click to rename', text: t.name });
      name.addEventListener('dblclick', () => rename(name, t.name, (v) => socket.request('audio:track:update', { id: t.id, name: v }).catch(toastError)));
      const cat = el('select', { class: 'au-select au-cat', 'aria-label': 'Category' }, ...CATEGORIES.map((c) => el('option', { value: c, text: CATEGORY_LABEL[c] })));
      cat.value = t.category;
      cat.addEventListener('change', () => socket.request('audio:track:update', { id: t.id, category: cat.value }).catch(toastError));
      const toPl = el('select', { class: 'au-select au-to-pl', 'aria-label': 'Add to playlist', title: 'Add to playlist' },
        el('option', { value: '', text: '+ list' }),
        ...(library?.playlists ?? []).map((p) => el('option', { value: p.id, text: p.name })));
      toPl.addEventListener('change', () => {
        const pl = library.playlists.find((p) => p.id === toPl.value);
        if (pl) updatePlaylist(pl.id, { trackIds: [...pl.trackIds, t.id] }).then(() => ui.toast(`Added to ${pl.name}`));
        toPl.value = '';
      });
      const btn = (text, title, onclick, cls = '') => el('button', { class: `btn btn-ghost btn-sm btn-icon ${cls}`, type: 'button', text, title, 'aria-label': title, onclick });
      libList.append(el('li', { class: `au-lib-item${playing === t.id ? ' playing' : ''}` },
        el('div', { class: 'au-lib-top' },
          name,
          el('span', { class: `au-badge${t.revealed ? '' : ' prepped'}`, text: t.revealed ? 'heard' : 'prepped', title: t.revealed ? 'Players have heard this track' : 'Hidden: players have never heard this track' }),
          el('span', { class: 'au-dur', text: t.duration ? formatDuration(t.duration) : '' })),
        el('div', { class: 'au-lib-actions' },
          btn('▶', 'Play as music for everyone', () => { if (locked()) unlock(); socket.request('audio:music:play', { trackId: t.id }).catch(toastError); }),
          btn('≋', 'Add as an ambience layer', () => addLayer(t.id)),
          btn('✦', 'Play once as an effect', () => fire(t.id)),
          btn(preview?.id === t.id ? '■' : '🎧', preview?.id === t.id ? 'Stop preview' : 'Preview (only you hear it)', () => startPreview(t), preview?.id === t.id ? 'on' : ''),
          cat, toPl,
          dangerBtn('Delete track', () => socket.request('audio:track:remove', { id: t.id }).catch(toastError)))));
    }
  }

  renderGM = () => {
    fillAddSelect();
    renderPads();
    renderPlaylists();
    renderLibrary();
    renderNow();
  };
  renderFilters();
  renderMixer();

  // Learn the length of uploads the server does not know yet (metadata only, one at a time).
  const probed = new Set();
  let probing = false;
  probeDurations = () => {
    if (probing) return;
    const t = (library?.tracks ?? []).find((x) => !x.duration && !probed.has(x.id));
    if (!t) return;
    probed.add(t.id);
    probing = true;
    const media = new Audio();
    media.preload = 'metadata';
    const done = () => {
      clearTimeout(timer);
      media.removeAttribute('src');
      media.load();
      probing = false;
      setTimeout(probeDurations, 50);
    };
    const timer = setTimeout(done, 15_000);
    media.addEventListener('loadedmetadata', () => {
      if (Number.isFinite(media.duration) && media.duration > 0) socket.send('audio:track:update', { id: t.id, duration: media.duration });
      done();
    }, { once: true });
    media.addEventListener('error', done, { once: true });
    media.src = t.url;
  };
}
