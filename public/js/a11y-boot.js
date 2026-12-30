// Accessibility preferences (F-023), applied before first paint.
//
// A classic (non-module) script loaded in <head> of every page, so the theme,
// text size and font are right on the first frame and the reduced-motion
// setting is in place before any module asks matchMedia for it.
//
// Stored per browser in localStorage `rollhaven:a11y`:
//   contrast: 'normal' | 'high'           high-contrast theme tokens (css/a11y.css)
//   scale:    1 | 1.15 | 1.3 | 1.5         root font size (the UI is sized in rem)
//   font:     'default' | 'readable'       dyslexia-friendly system font stack + spacing
//   motion:   'auto' | 'reduce'            'reduce' = as if prefers-reduced-motion were set
//   palette:  'default' | 'cb'             colour-blind-safe HP bars / conditions / pings
//   announce: { chat, rolls, turns, moves } live-region categories (board list)
//
// Pages get <html data-contrast data-font data-motion data-palette> and the
// CSS variable --text-scale. window.rollhavenA11y = { get(), set(patch), on(fn) }.
(function () {
  'use strict';
  var KEY = 'rollhaven:a11y';
  var SCALES = [1, 1.15, 1.3, 1.5];
  var DEFAULTS = { contrast: 'normal', scale: 1, font: 'default', motion: 'auto', palette: 'default', announce: { chat: true, rolls: true, turns: true, moves: true } };

  function clean(p) {
    p = p && typeof p === 'object' ? p : {};
    var a = p.announce && typeof p.announce === 'object' ? p.announce : {};
    return {
      contrast: p.contrast === 'high' ? 'high' : 'normal',
      scale: SCALES.indexOf(Number(p.scale)) >= 0 ? Number(p.scale) : 1,
      font: p.font === 'readable' ? 'readable' : 'default',
      motion: p.motion === 'reduce' ? 'reduce' : 'auto',
      palette: p.palette === 'cb' ? 'cb' : 'default',
      announce: { chat: a.chat !== false, rolls: a.rolls !== false, turns: a.turns !== false, moves: a.moves !== false },
    };
  }
  function load() {
    try {
      return clean(JSON.parse(localStorage.getItem(KEY) || 'null'));
    } catch (e) {
      return clean(null);
    }
  }

  var prefs = load();
  var listeners = [];
  var root = document.documentElement;

  function apply() {
    root.dataset.contrast = prefs.contrast;
    root.dataset.font = prefs.font;
    root.dataset.motion = prefs.motion;
    root.dataset.palette = prefs.palette;
    root.style.setProperty('--text-scale', String(prefs.scale));
  }

  // --- reduced motion: one switch for CSS and for every module's matchMedia check.
  var QUERY = /prefers-reduced-motion\s*:\s*reduce/i;
  var realMatchMedia = window.matchMedia ? window.matchMedia.bind(window) : null;
  var motionLists = [];
  if (realMatchMedia) {
    window.matchMedia = function (q) {
      var mql = realMatchMedia(q);
      if (!QUERY.test(String(q))) return mql;
      // A MediaQueryList whose `matches` also honours the in-app setting.
      var handlers = [];
      var wrapped = {
        media: mql.media,
        get matches() {
          return prefs.motion === 'reduce' || mql.matches;
        },
        onchange: null,
        addEventListener: function (type, fn) {
          if (type === 'change' && typeof fn === 'function') handlers.push(fn);
        },
        removeEventListener: function (type, fn) {
          var i = handlers.indexOf(fn);
          if (i >= 0) handlers.splice(i, 1);
        },
        addListener: function (fn) {
          wrapped.addEventListener('change', fn);
        },
        removeListener: function (fn) {
          wrapped.removeEventListener('change', fn);
        },
        dispatchEvent: function () {
          return true;
        },
        _fire: function () {
          var ev = { matches: wrapped.matches, media: wrapped.media };
          handlers.slice().forEach(function (fn) {
            try {
              fn.call(wrapped, ev);
            } catch (e) {
              console.error(e);
            }
          });
          if (typeof wrapped.onchange === 'function') wrapped.onchange(ev);
        },
      };
      if (mql.addEventListener) mql.addEventListener('change', function () { wrapped._fire(); });
      motionLists.push(wrapped);
      return wrapped;
    };
  }

  apply();

  window.rollhavenA11y = {
    defaults: clean(null),
    scales: SCALES.slice(),
    clean: clean,
    get: function () {
      return JSON.parse(JSON.stringify(prefs));
    },
    set: function (patch) {
      var before = prefs.motion;
      var next = Object.assign({}, prefs, patch || {});
      if (patch && patch.announce) next.announce = Object.assign({}, prefs.announce, patch.announce);
      prefs = clean(next);
      try {
        localStorage.setItem(KEY, JSON.stringify(prefs));
      } catch (e) {
        /* private mode: applies for this page only */
      }
      apply();
      if (before !== prefs.motion) motionLists.forEach(function (m) { m._fire(); });
      listeners.slice().forEach(function (fn) {
        try {
          fn(window.rollhavenA11y.get());
        } catch (e) {
          console.error(e);
        }
      });
      return window.rollhavenA11y.get();
    },
    on: function (fn) {
      listeners.push(fn);
      return function () {
        var i = listeners.indexOf(fn);
        if (i >= 0) listeners.splice(i, 1);
      };
    },
  };

  // Another tab changed the preferences: follow.
  window.addEventListener('storage', function (ev) {
    if (ev.key !== KEY) return;
    var before = prefs.motion;
    prefs = load();
    apply();
    if (before !== prefs.motion) motionLists.forEach(function (m) { m._fire(); });
    listeners.slice().forEach(function (fn) { fn(window.rollhavenA11y.get()); });
  });
})();
