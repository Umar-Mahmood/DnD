// Sound & ambience (F-018): procedural ambience and effects, synthesised live
// with WebAudio. No audio files, nothing copyrighted: every sound here is
// noise, oscillators, filters and envelopes.
//
//   const voice = createLoop(ac, 'rain', destinationNode);  // runs until voice.stop()
//   playSfx(ac, 'thunder', destinationNode, 0.8);           // fire and forget
//
// Loops schedule their random events (drops, crackles, syllables...) a little
// ahead of `ac.currentTime` from a timer, so they keep going in throttled
// background tabs and never pile up while the context is suspended.

const rand = (a, b) => a + Math.random() * (b - a);
const pick = (list) => list[Math.floor(Math.random() * list.length)];
const expRand = (mean) => -Math.log(1 - Math.random()) * mean;

// ------------------------------------------------------------ shared buffers

const cache = new WeakMap(); // AudioContext -> Map(key -> AudioBuffer)
function cached(ac, key, make) {
  let m = cache.get(ac);
  if (!m) cache.set(ac, (m = new Map()));
  if (!m.has(key)) m.set(key, make());
  return m.get(key);
}

/** 6 s stereo noise: white, pink (Kellet filter) or brown (integrated). */
function noiseBuffer(ac, color) {
  return cached(ac, `noise:${color}`, () => {
    const len = Math.floor(ac.sampleRate * 6);
    const buf = ac.createBuffer(2, len, ac.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const d = buf.getChannelData(ch);
      let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0, last = 0;
      for (let i = 0; i < len; i++) {
        const w = Math.random() * 2 - 1;
        if (color === 'white') d[i] = w * 0.5;
        else if (color === 'pink') {
          b0 = 0.99886 * b0 + w * 0.0555179; b1 = 0.99332 * b1 + w * 0.0750759; b2 = 0.969 * b2 + w * 0.153852;
          b3 = 0.8665 * b3 + w * 0.3104856; b4 = 0.55 * b4 + w * 0.5329522; b5 = -0.7616 * b5 - w * 0.016898;
          d[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11;
          b6 = w * 0.115926;
        } else {
          last = (last + 0.02 * w) / 1.02;
          d[i] = last * 3.5;
        }
      }
      // Cross-fade the ends so the loop point is seamless.
      const fade = Math.floor(ac.sampleRate * 0.05);
      for (let i = 0; i < fade; i++) {
        const k = i / fade;
        d[i] = d[i] * k + d[len - fade + i] * (1 - k);
      }
    }
    return buf;
  });
}

/** Generated stereo impulse response (exponentially decaying noise). */
function impulse(ac, seconds, decay = 3) {
  return cached(ac, `ir:${seconds}:${decay}`, () => {
    const len = Math.floor(ac.sampleRate * seconds);
    const buf = ac.createBuffer(2, len, ac.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const d = buf.getChannelData(ch);
      for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len) ** decay;
    }
    return buf;
  });
}

// ------------------------------------------------------------- tiny helpers

/** A voice's node bag: everything created through it is stopped/disconnected on stop(). */
function kit(ac, dest) {
  const out = ac.createGain();
  out.connect(dest);
  const nodes = [];
  const timers = [];
  let alive = true;
  const k = {
    ac, out,
    get alive() { return alive; },
    track(node) { nodes.push(node); return node; },
    gain(value, to) { const g = k.track(ac.createGain()); g.gain.value = value; if (to) g.connect(to); return g; },
    filter(type, freq, q = 0.7, to) {
      const f = k.track(ac.createBiquadFilter());
      f.type = type; f.frequency.value = freq; f.Q.value = q;
      if (to) f.connect(to);
      return f;
    },
    pan(value, to) {
      const p = k.track(ac.createStereoPanner ? ac.createStereoPanner() : ac.createGain());
      if (p.pan) p.pan.value = value;
      if (to) p.connect(to);
      return p;
    },
    noise(color, to) {
      const src = k.track(ac.createBufferSource());
      src.buffer = noiseBuffer(ac, color);
      src.loop = true;
      src.connect(to);
      src.start(ac.currentTime, rand(0, 5));
      return src;
    },
    osc(type, freq, to) {
      const o = k.track(ac.createOscillator());
      o.type = type; o.frequency.value = freq;
      o.connect(to);
      o.start();
      return o;
    },
    reverb(seconds, wet, to) {
      const c = k.track(ac.createConvolver());
      c.buffer = impulse(ac, seconds);
      const g = k.gain(wet, to);
      c.connect(g);
      return c;
    },
    /** Call fn(t) for every event time; fn returns the delay (s) to the next event. */
    schedule(fn, firstDelay = 0) {
      let next = ac.currentTime + firstDelay;
      const tick = () => {
        if (!alive) return;
        const now = ac.currentTime;
        if (next < now - 0.05) next = now + 0.02; // we were asleep; don't burst
        let guard = 0;
        while (next < now + 1.5 && guard++ < 200) next += Math.max(0.005, fn(next));
      };
      tick();
      timers.push(setInterval(tick, 200));
    },
    /** Slowly wander an AudioParam between lo and hi. */
    wander(param, lo, hi, every = 2, smooth = 0.8) {
      k.schedule((t) => {
        param.setTargetAtTime(rand(lo, hi), t, smooth);
        return rand(every * 0.6, every * 1.4);
      });
    },
    stop() {
      if (!alive) return;
      alive = false;
      timers.forEach(clearInterval);
      for (const n of nodes) {
        try { n.stop?.(); } catch { /* not started / already stopped */ }
        try { n.disconnect(); } catch { /* already gone */ }
      }
      try { out.disconnect(); } catch { /* already gone */ }
    },
  };
  return k;
}

/** One-shot noise burst (white/pink/brown) at time t through `to`. */
function burst(ac, t, to, { color = 'white', dur = 0.03, peak = 0.3, attack = 0.002, decay = dur } = {}) {
  const src = ac.createBufferSource();
  src.buffer = noiseBuffer(ac, color);
  const g = ac.createGain();
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(peak, t + attack);
  g.gain.exponentialRampToValueAtTime(0.0001, t + attack + decay);
  src.connect(g).connect(to);
  src.start(t, rand(0, 5));
  src.stop(t + attack + decay + 0.05);
  src.onended = () => g.disconnect();
}

/** One-shot oscillator tone with an exponential decay and optional glide. */
function tone(ac, t, to, { type = 'sine', freq = 440, endFreq = null, glide = 0.1, peak = 0.2, attack = 0.005, decay = 0.5 } = {}) {
  const o = ac.createOscillator();
  o.type = type;
  o.frequency.setValueAtTime(freq, t);
  if (endFreq) o.frequency.exponentialRampToValueAtTime(endFreq, t + glide);
  const g = ac.createGain();
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(peak, t + attack);
  g.gain.exponentialRampToValueAtTime(0.0001, t + attack + decay);
  o.connect(g).connect(to);
  o.start(t);
  o.stop(t + attack + decay + 0.05);
  o.onended = () => g.disconnect();
}

// ---------------------------------------------------------------- the loops

const LOOPS = {
  rain(k, { heavy = false } = {}) {
    const { ac, out } = k;
    const bed = k.filter('lowpass', heavy ? 8000 : 6500, 0.5, out);
    const hp = k.filter('highpass', 450, 0.6, bed);
    const bedGain = k.gain(heavy ? 0.55 : 0.38);
    bedGain.connect(hp);
    k.noise('pink', bedGain);
    k.wander(bedGain.gain, heavy ? 0.45 : 0.3, heavy ? 0.62 : 0.42, 4, 2);
    const rumble = k.gain(heavy ? 0.35 : 0.18, k.filter('lowpass', 260, 0.7, out));
    k.noise('brown', rumble);
    // Individual drops on leaves and stone, spread across the stereo field.
    const dropBus = k.gain(1, out);
    const pans = [-0.8, -0.4, 0, 0.4, 0.8].map((p) => k.pan(p, dropBus));
    // A fixed pool of resonators (re-tuned per drop) keeps the node count constant.
    const resonators = Array.from({ length: 10 }, (_, i) => k.filter('bandpass', 3000, rand(1.5, 5), pans[i % pans.length]));
    k.schedule((t) => {
      const f = pick(resonators);
      f.frequency.setValueAtTime(rand(1800, 6500), t);
      burst(ac, t, f, { dur: rand(0.008, 0.04), peak: rand(0.04, heavy ? 0.3 : 0.2) });
      if (Math.random() < 0.06) tone(ac, t, pick(pans), { freq: rand(1800, 3800), peak: 0.012, decay: 0.07 });
      return expRand(heavy ? 0.012 : 0.03);
    });
  },

  storm(k) {
    LOOPS.rain(k, { heavy: true });
    LOOPS.wind(k, { level: 0.55 });
    k.schedule((t) => {
      SFX.thunder(k.ac, t, k.out, rand(0.35, 0.8), { distant: Math.random() < 0.6 });
      return rand(14, 38);
    }, rand(4, 12));
  },

  wind(k, { level = 1 } = {}) {
    const { out } = k;
    const body = k.gain(0.35 * level, k.filter('lowpass', 180, 0.7, out));
    k.noise('brown', body);
    k.wander(body.gain, 0.15 * level, 0.45 * level, 3, 1.5);
    // Two resonant bands whose pitch and level wander: the howl and the whistle.
    for (const [lo, hi, q, amp] of [[280, 760, 2.5, 0.5], [700, 1500, 7, 0.22]]) {
      const bp = k.filter('bandpass', (lo + hi) / 2, q, k.pan(rand(-0.5, 0.5), out));
      const g = k.gain(amp * level, bp);
      k.noise('pink', g);
      k.wander(bp.frequency, lo, hi, 2.2, 1.1);
      k.wander(g.gain, amp * level * 0.15, amp * level, 2.6, 1.3);
    }
  },

  fire(k) {
    const { ac, out } = k;
    const roar = k.gain(0.5, k.filter('lowpass', 520, 0.8, out));
    k.noise('brown', roar);
    k.wander(roar.gain, 0.32, 0.6, 1.2, 0.4);
    const hiss = k.gain(0.018, k.filter('highpass', 3500, 0.7, out));
    k.noise('white', hiss);
    const crackle = k.filter('highpass', 1200, 0.8, k.pan(0, out));
    const pops = k.filter('bandpass', 380, 1.2, out);
    k.schedule((t) => {
      if (Math.random() < 0.12) {
        // A small cluster of snaps.
        let tt = t;
        for (let i = 0, n = 2 + Math.floor(Math.random() * 5); i < n; i++) {
          burst(ac, tt, crackle, { dur: rand(0.002, 0.01), peak: rand(0.15, 0.55) });
          tt += rand(0.006, 0.04);
        }
      } else {
        burst(ac, t, crackle, { dur: rand(0.002, 0.012), peak: rand(0.04, 0.35) });
      }
      if (Math.random() < 0.03) burst(ac, t, pops, { color: 'pink', dur: rand(0.05, 0.12), peak: rand(0.3, 0.6) });
      return expRand(0.09);
    });
  },

  tavern(k) {
    const { ac, out } = k;
    out.gain.value = 1.6; // a quiet, muffled bed: lift it to sit with the other loops
    const room = k.reverb(1.8, 0.35, out);
    const muffle = k.filter('lowpass', 2300, 0.6, out);
    muffle.connect(room);
    const tone0 = k.gain(0.12, k.filter('lowpass', 300, 0.7, out));
    k.noise('brown', tone0);
    // Distant voices: a buzzing source through two moving formant filters, in syllables.
    const VOWELS = [[800, 1200], [400, 2000], [300, 2300], [500, 900], [350, 800], [600, 1700]];
    for (let v = 0; v < 8; v++) {
      const f0 = Math.random() < 0.6 ? rand(95, 145) : rand(175, 240);
      const amp = k.gain(0, k.pan(rand(-0.85, 0.85), muffle));
      const f1 = k.filter('bandpass', 600, 6, amp);
      const f2 = k.filter('bandpass', 1500, 8, k.gain(0.6, amp));
      const src = k.osc('sawtooth', f0, f1);
      src.connect(f2);
      const level = rand(0.025, 0.06);
      let talking = Math.random() < 0.5;
      let left = rand(0.5, 3);
      k.schedule((t) => {
        if (left <= 0) {
          talking = !talking;
          left = talking ? rand(1.2, 4.5) : rand(0.6, 4);
          if (!talking) amp.gain.setTargetAtTime(0, t, 0.05);
        }
        if (!talking) {
          left -= 0.25;
          return 0.25;
        }
        const syl = rand(0.11, 0.26);
        const [a, b] = pick(VOWELS);
        f1.frequency.setTargetAtTime(a * rand(0.9, 1.1), t, 0.03);
        f2.frequency.setTargetAtTime(b * rand(0.9, 1.1), t, 0.03);
        src.frequency.setTargetAtTime(f0 * rand(0.88, 1.18), t, 0.06);
        amp.gain.setTargetAtTime(level * rand(0.6, 1.2), t, 0.025);
        amp.gain.setTargetAtTime(level * 0.15, t + syl * 0.7, 0.03);
        left -= syl;
        return syl;
      }, rand(0, 1.5));
    }
    // Mugs and cutlery.
    const clinks = k.pan(0, room);
    clinks.connect(out);
    k.schedule((t) => {
      const base = rand(2200, 3400);
      const hits = Math.random() < 0.4 ? 2 : 1;
      for (let i = 0; i < hits; i++) {
        const tt = t + i * rand(0.08, 0.16);
        for (const r of [1, 1.58, 2.31]) tone(ac, tt, clinks, { freq: base * r, peak: 0.02 / r, decay: rand(0.15, 0.35) });
      }
      if (clinks.pan) clinks.pan.setValueAtTime(rand(-0.8, 0.8), t);
      return rand(2.5, 9);
    }, rand(1, 4));
    // Now and then a laugh bursts out somewhere (a quick run of bright syllables).
    const laugh = k.gain(0, k.filter('bandpass', 900, 3, k.pan(rand(-0.6, 0.6), muffle)));
    const laughSrc = k.osc('sawtooth', 210, laugh);
    k.schedule((t) => {
      let tt = t;
      for (let i = 0, n = 3 + Math.floor(Math.random() * 4); i < n; i++) {
        laughSrc.frequency.setValueAtTime(rand(200, 280) * (1 - i * 0.03), tt);
        laugh.gain.setTargetAtTime(0.05, tt, 0.01);
        laugh.gain.setTargetAtTime(0, tt + 0.08, 0.02);
        tt += rand(0.14, 0.2);
      }
      return rand(9, 25);
    }, rand(5, 12));
  },

  night(k) {
    const { ac, out } = k;
    out.gain.value = 2;
    const breeze = k.gain(0.07, k.filter('lowpass', 700, 0.6, out));
    k.noise('pink', breeze);
    k.wander(breeze.gain, 0.03, 0.1, 4, 2);
    const space = k.reverb(2.5, 0.4, out);
    // Crickets: a high sine gated into pulse trains.
    for (let c = 0; c < 4; c++) {
      const g = k.gain(0, k.pan(rand(-0.9, 0.9), out));
      g.connect(space);
      k.osc('sine', rand(4100, 4900), g);
      const level = rand(0.012, 0.03);
      const pulses = 3 + Math.floor(Math.random() * 3);
      const period = rand(0.45, 0.9);
      k.schedule((t) => {
        for (let i = 0; i < pulses; i++) {
          const tt = t + i * 0.042;
          g.gain.setValueAtTime(0, tt);
          g.gain.linearRampToValueAtTime(level, tt + 0.006);
          g.gain.linearRampToValueAtTime(0, tt + 0.024);
        }
        return period * rand(0.92, 1.08) + (Math.random() < 0.08 ? rand(1, 4) : 0);
      }, rand(0, 1));
    }
    // A distant owl: hoo ... hoo-hoo.
    const owl = k.filter('lowpass', 900, 0.7, k.pan(rand(-0.7, 0.7), space));
    k.schedule((t) => {
      const f = rand(340, 420);
      for (const [dt, len] of [[0, 0.45], [0.75, 0.22], [1.05, 0.5]]) tone(ac, t + dt, owl, { freq: f, endFreq: f * 0.9, glide: len, peak: 0.05, attack: 0.08, decay: len });
      return rand(14, 34);
    }, rand(4, 10));
  },

  ocean(k) {
    const { out } = k;
    const base = k.gain(0.12, k.filter('lowpass', 220, 0.7, out));
    k.noise('brown', base);
    // Waves: two independent generators so the breakers overlap irregularly.
    for (let w = 0; w < 2; w++) {
      const lp = k.filter('lowpass', 300, 0.5, k.pan(w ? 0.35 : -0.35, out));
      const g = k.gain(0.05, lp);
      k.noise(w ? 'pink' : 'brown', g);
      k.schedule((t) => {
        const rise = rand(2.2, 3.8);
        const wash = rand(3.5, 6);
        const peak = rand(0.35, 0.75);
        g.gain.setTargetAtTime(peak, t, rise / 3);
        lp.frequency.setTargetAtTime(rand(1400, 2600), t, rise / 3);
        g.gain.setTargetAtTime(0.06, t + rise, wash / 3);
        lp.frequency.setTargetAtTime(280, t + rise, wash / 3);
        return rise + wash + rand(-1, 2);
      }, w * rand(3, 5));
    }
  },

  dungeon(k) {
    const { ac, out } = k;
    const cave = k.reverb(3.5, 0.7, out);
    const drone = k.gain(0.05, k.filter('lowpass', 200, 0.7, out));
    k.osc('sine', 55, drone);
    k.osc('sine', 55.6, drone);
    k.osc('triangle', 82.4, k.gain(0.3, drone));
    k.wander(drone.gain, 0.03, 0.07, 6, 3);
    const air = k.gain(0.1, k.filter('lowpass', 140, 0.7, out));
    k.noise('brown', air);
    // Water drops: a fast upward sine sweep, very wet.
    const drops = k.pan(0, cave);
    drops.connect(k.gain(0.5, out));
    k.schedule((t) => {
      if (drops.pan) drops.pan.setValueAtTime(rand(-0.9, 0.9), t);
      const f = rand(700, 1300);
      tone(ac, t, drops, { freq: f, endFreq: f * rand(1.6, 2.4), glide: 0.03, peak: rand(0.05, 0.12), attack: 0.002, decay: 0.07 });
      if (Math.random() < 0.3) tone(ac, t + rand(0.12, 0.3), drops, { freq: f * 1.1, endFreq: f * 2.2, glide: 0.03, peak: 0.04, attack: 0.002, decay: 0.05 });
      return rand(0.7, 3.5);
    }, rand(0.2, 1));
    // Something heavy shifts far away.
    const deep = k.filter('lowpass', 180, 0.8, cave);
    k.schedule((t) => {
      burst(ac, t, deep, { color: 'brown', dur: rand(1.2, 2.5), peak: 0.35, attack: 0.4 });
      return rand(25, 60);
    }, rand(10, 25));
  },
};

// ------------------------------------------------------------------ effects

const SFX = {
  thunder(ac, t, to, vol = 1, { distant = false } = {}) {
    const g = ac.createGain();
    g.gain.value = vol;
    g.connect(to);
    const verb = ac.createConvolver();
    verb.buffer = impulse(ac, 4, 2);
    const wet = ac.createGain();
    wet.gain.value = 0.5;
    verb.connect(wet).connect(g);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(distant ? 400 : 1600, t);
    lp.frequency.exponentialRampToValueAtTime(110, t + 4);
    lp.connect(g);
    lp.connect(verb);
    if (!distant) burst(ac, t, lp, { dur: 0.25, peak: 0.9, attack: 0.003 });
    // Rolling rumble: several overlapping brown-noise swells.
    let tt = t + (distant ? 0 : 0.08);
    for (let i = 0, n = 3 + Math.floor(Math.random() * 3); i < n; i++) {
      burst(ac, tt, lp, { color: 'brown', dur: rand(1.5, 3.5), peak: rand(0.5, 1) * (distant ? 0.6 : 1), attack: rand(0.05, 0.4) });
      tt += rand(0.25, 0.9);
    }
    setTimeout(() => g.disconnect(), (tt - ac.currentTime + 8) * 1000);
  },

  bell(ac, t, to, vol = 1) {
    const g = ac.createGain();
    g.gain.value = vol * 0.5;
    g.connect(to);
    const base = 196;
    for (let strike = 0; strike < 3; strike++) {
      const ts = t + strike * 1.9;
      [[0.5, 0.5, 6], [1, 0.5, 4.5], [1.183, 0.35, 3.5], [1.506, 0.3, 3], [2, 0.25, 2.6], [2.514, 0.18, 2], [2.662, 0.15, 1.8], [3.011, 0.12, 1.5], [4.166, 0.08, 1.1]]
        .forEach(([r, a, d]) => tone(ac, ts, g, { freq: base * r * rand(0.998, 1.002), peak: a * 0.35, attack: 0.003, decay: d }));
    }
    setTimeout(() => g.disconnect(), (t - ac.currentTime + 12) * 1000);
  },

  clash(ac, t, to, vol = 1) {
    const g = ac.createGain();
    g.gain.value = vol * 0.6;
    g.connect(to);
    const hp = ac.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 2000;
    hp.connect(g);
    burst(ac, t, hp, { dur: 0.05, peak: 0.7 });
    for (const f of [2150, 3120, 4730, 5210, 6280, 7930]) tone(ac, t, g, { freq: f * rand(0.97, 1.03), peak: rand(0.05, 0.12), attack: 0.001, decay: rand(0.5, 1.3) });
    // The blades scraping apart.
    burst(ac, t + 0.12, hp, { dur: 0.35, peak: 0.12, attack: 0.05 });
    setTimeout(() => g.disconnect(), (t - ac.currentTime + 3) * 1000);
  },

  knock(ac, t, to, vol = 1) {
    const g = ac.createGain();
    g.gain.value = vol;
    g.connect(to);
    const verb = ac.createConvolver();
    verb.buffer = impulse(ac, 0.8, 4);
    const wet = ac.createGain();
    wet.gain.value = 0.3;
    verb.connect(wet).connect(g);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 900;
    lp.connect(g);
    lp.connect(verb);
    for (const dt of [0, 0.24, 0.48]) {
      tone(ac, t + dt, lp, { freq: 140, endFreq: 70, glide: 0.06, peak: 0.7, attack: 0.002, decay: 0.12 });
      burst(ac, t + dt, lp, { color: 'pink', dur: 0.03, peak: 0.5 });
    }
    setTimeout(() => g.disconnect(), (t - ac.currentTime + 3) * 1000);
  },

  magic(ac, t, to, vol = 1) {
    const g = ac.createGain();
    g.gain.value = vol * 0.6;
    g.connect(to);
    const verb = ac.createConvolver();
    verb.buffer = impulse(ac, 3, 2.5);
    const wet = ac.createGain();
    wet.gain.value = 0.6;
    verb.connect(wet).connect(g);
    const notes = [523.25, 587.33, 659.25, 783.99, 880, 1046.5, 1174.66, 1318.5];
    notes.forEach((f, i) => {
      for (const det of [1, 1.004]) {
        tone(ac, t + i * 0.06, g, { type: 'triangle', freq: f * det, peak: 0.06, attack: 0.01, decay: 1.4 });
        tone(ac, t + i * 0.06, verb, { type: 'sine', freq: f * 2 * det, peak: 0.04, attack: 0.01, decay: 1.2 });
      }
    });
    setTimeout(() => g.disconnect(), (t - ac.currentTime + 6) * 1000);
  },

  gong(ac, t, to, vol = 1) {
    const g = ac.createGain();
    g.gain.value = vol * 0.6;
    g.connect(to);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 600;
    lp.connect(g);
    burst(ac, t, lp, { color: 'pink', dur: 0.2, peak: 0.6 });
    for (const [f, a, d, atk] of [[82, 0.4, 8, 0.01], [118, 0.3, 7, 0.2], [167, 0.25, 6, 0.4], [219, 0.2, 5, 0.6], [301, 0.15, 4, 0.8], [397, 0.1, 3.5, 0.5], [523, 0.06, 2.5, 0.3]]) {
      tone(ac, t, g, { freq: f, endFreq: f * 0.985, glide: d, peak: a * 0.5, attack: atk, decay: d });
    }
    setTimeout(() => g.disconnect(), (t - ac.currentTime + 10) * 1000);
  },

  heartbeat(ac, t, to, vol = 1) {
    const g = ac.createGain();
    g.gain.value = vol;
    g.connect(to);
    for (let beat = 0; beat < 4; beat++) {
      const tb = t + beat * 0.95;
      tone(ac, tb, g, { freq: 70, endFreq: 40, glide: 0.12, peak: 0.8, attack: 0.008, decay: 0.16 });
      tone(ac, tb + 0.26, g, { freq: 60, endFreq: 38, glide: 0.1, peak: 0.55, attack: 0.008, decay: 0.14 });
    }
    setTimeout(() => g.disconnect(), (t - ac.currentTime + 5) * 1000);
  },
};

export const LOOP_KINDS = Object.keys(LOOPS);
export const SFX_KINDS = Object.keys(SFX);

/** Start a procedural ambient loop into `dest`. Returns { stop() }. */
export function createLoop(ac, kind, dest) {
  const build = LOOPS[kind];
  if (!build) throw new Error(`Unknown ambience "${kind}"`);
  const k = kit(ac, dest);
  build(k);
  return { stop: () => k.stop() };
}

/** Play a procedural one-shot effect into `dest` now. */
export function playSfx(ac, kind, dest, volume = 1) {
  const fn = SFX[kind];
  if (!fn) throw new Error(`Unknown effect "${kind}"`);
  fn(ac, ac.currentTime + 0.02, dest, volume);
}
