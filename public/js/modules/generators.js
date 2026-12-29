// GM generators (F-048): the improv toolkit in the "Generate" tab.
//
// Pick a generator (NPC, tavern, shop, loot, trinkets, dungeon room, weather,
// plot hook, names), set its options and roll. Every result is seeded and
// reproducible (the seed is shown and can be typed in). Each line can be
// rerolled on its own or locked so it survives a new roll. Results can be
// copied, posted to chat, whispered to the GM, saved to the journal, saved as
// a room favourite (GM), and NPCs can become a private NPC sheet, optionally
// with a linked token on the GM layer.
//
// Generation runs locally (./generators-core.js); the server re-runs the same
// recipe for chat / journal / sheets. GM-only unless the GM lets players in
// (Generate → Settings); favourites and NPC sheets stay GM-only.

import {
  GENERATORS, TYPES, generate, rerollLine, rerollAll, toggleLock, recipeOf, toText, randomSeed, SEED_RE, SRD_ATTRIBUTION,
} from './generators-core.js';

const PREFS_KEY = 'rollhaven:generators';
const ICONS = { npc: '☺', tavern: '☕', shop: '⚖', loot: '◈', trinket: '✧', dungeon: '▦', weather: '☂', hook: '⚑', names: '✎' };

export function init(ctx) {
  const { el, ui, socket, board } = ctx;
  const gm = ctx.isGM();
  const code = ctx.room?.code ?? '';
  let settings = { players: false };
  let favorites = [];
  let built = false;
  let busy = false;
  let mainBody = null;
  let favBody = null;
  let settingsBody = null;

  const prefs = loadPrefs();
  let type = TYPES.includes(prefs.type) ? prefs.type : 'npc';
  const recipes = {}; // type -> current recipe (kept while switching generators)
  let result = null;

  function loadPrefs() {
    try {
      return JSON.parse(localStorage.getItem(`${PREFS_KEY}:${code}`) || '{}') ?? {};
    } catch {
      return {};
    }
  }
  function savePrefs() {
    try {
      const opts = {};
      for (const t of TYPES) if (recipes[t]) opts[t] = recipes[t].opts;
      localStorage.setItem(`${PREFS_KEY}:${code}`, JSON.stringify({ type, opts: { ...(prefs.opts ?? {}), ...opts } }));
    } catch {
      /* private mode */
    }
  }

  socket.on('gen:settings', (s) => {
    settings = { players: !!s?.players };
    if (gm) return renderSettings();
    if (settings.players) build();
    else if (built) renderLocked();
  });
  socket.on('gen:favorites', (s) => {
    favorites = Array.isArray(s?.favorites) ? s.favorites : [];
    if (built) renderFavorites();
  });

  // ------------------------------------------------------------ layout

  function build() {
    if (built) return render();
    built = true;
    ui.stylesheet('/css/modules/generators.css');
    ui.tab('generate', { label: 'Generate', order: 54, icon: '✦' });
    mainBody = ui.section('generate', { id: 'gen-main', order: 10, title: 'Generators' });
    if (gm) {
      favBody = ui.section('generate', { id: 'gen-favs', order: 20, title: 'Favourites' });
      settingsBody = ui.section('generate', { id: 'gen-settings', order: 30, title: 'Settings' });
      renderFavorites();
      renderSettings();
    }
    roll(recipes[type] ?? { type, opts: prefs.opts?.[type], seed: randomSeed() });
  }

  const btn = (text, attrs = {}, cls = 'btn-ghost') => el('button', { type: 'button', class: `btn btn-sm ${cls}`, text, ...attrs });

  function roll(recipe) {
    try {
      result = generate(recipe);
    } catch (err) {
      ui.toast(`Could not generate: ${err.message}`, { type: 'error' });
      return;
    }
    recipes[result.type] = recipeOf(result);
    savePrefs();
    render();
  }

  function renderLocked() {
    ui.clear(mainBody).append(el('p', { class: 'gen-empty', text: 'The GM has turned the generators off for players.' }));
  }

  function render() {
    if (!built) return;
    if (!gm && !settings.players) return renderLocked();
    const g = GENERATORS[type];
    const picker = el('div', { class: 'gen-types', role: 'tablist', 'aria-label': 'Generator' },
      TYPES.map((t) => btn(`${ICONS[t] ?? ''} ${GENERATORS[t].label}`, {
        class: `btn btn-sm gen-type${t === type ? ' active' : ''}`,
        role: 'tab',
        'aria-selected': String(t === type),
        onclick: () => {
          type = t;
          roll(recipes[t] ?? { type: t, opts: prefs.opts?.[t], seed: randomSeed() });
        },
      })));

    const options = g.options.map((o) => {
      const s = el('select', { class: 'gen-select', 'aria-label': o.label, title: o.label }, o.choices.map(([v, label]) => el('option', { value: v, text: label })));
      s.value = result.opts[o.key];
      s.addEventListener('change', () => roll({ ...recipeOf(result), opts: { ...result.opts, [o.key]: s.value }, seed: randomSeed(), over: {} }));
      return s;
    });

    const seedInput = el('input', { class: 'gen-seed-input', type: 'text', value: result.seed, maxlength: 24, spellcheck: 'false', 'aria-label': 'Seed', title: 'Seed: the same seed and options always give the same result' });
    const applySeed = () => {
      const v = seedInput.value.trim();
      if (!SEED_RE.test(v)) return ui.toast('A seed is 1–24 letters, digits, - or _', { type: 'error' });
      roll({ ...recipeOf(result), seed: v, over: {} });
    };
    seedInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') applySeed();
    });

    const lockedCount = Object.keys(result.locked).length;
    const head = el('div', { class: 'gen-controls' },
      options.length ? el('div', { class: 'gen-options' }, options) : null,
      el('div', { class: 'gen-seed' },
        el('label', { class: 'gen-seed-label' }, 'Seed ', seedInput),
        btn('Use', { title: 'Generate from this seed', onclick: applySeed }),
        btn(lockedCount ? `Reroll (${lockedCount} locked)` : 'Reroll', { title: 'New seed for every unlocked line', onclick: () => roll(rerollAll(result)) }, 'btn-primary')));

    ui.clear(mainBody).append(picker, head, card(), actions());
  }

  function card() {
    const rows = result.lines.map((l) => {
      const lockBtn = l.derived ? null : btn(l.locked ? '◆' : '◇', {
        class: `btn btn-sm btn-ghost btn-icon gen-lock${l.locked ? ' on' : ''}`,
        'aria-pressed': String(l.locked),
        'aria-label': `${l.locked ? 'Unlock' : 'Lock'} ${l.label}`,
        title: l.locked ? 'Locked: kept when you reroll. Click to unlock.' : 'Lock this line',
        onclick: () => roll(toggleLock(result, l.key)),
      });
      const again = l.derived ? null : btn('↻', {
        class: 'btn btn-sm btn-ghost btn-icon gen-reroll',
        'aria-label': `Reroll ${l.label}`,
        title: 'Reroll this line',
        onclick: () => roll(rerollLine(result, l.key)),
      });
      return el('li', { class: `gen-line${l.locked ? ' locked' : ''}`, dataset: { key: l.key } },
        el('span', { class: 'gen-label', text: l.label }),
        el('span', { class: 'gen-text', text: l.text }),
        el('span', { class: 'gen-line-tools' }, again, lockBtn));
    });
    const srd = ['shop', 'loot', 'tavern'].includes(result.type);
    return el('article', { class: 'gen-card', 'aria-live': 'polite' },
      el('header', { class: 'gen-card-head' },
        el('h4', { class: 'gen-title', text: result.title }),
        el('button', { type: 'button', class: 'gen-seed-chip', text: `seed ${result.seed}`, title: 'Copy the seed', onclick: () => copy(result.seed, 'Seed copied') })),
      el('ul', { class: 'gen-lines' }, rows),
      srd ? el('p', { class: 'gen-attrib', text: SRD_ATTRIBUTION }) : null);
  }

  function actions() {
    const send = (event, data, ok) => async () => {
      if (busy) return;
      busy = true;
      try {
        const res = await socket.request(event, { recipe: recipeOf(result), ...data });
        ui.toast(typeof ok === 'function' ? ok(res) : ok, { type: 'success' });
        return res;
      } catch (err) {
        ui.toast(err.message, { type: 'error' });
      } finally {
        busy = false;
      }
    };
    const npcSheet = (token) => async () => {
      if (busy) return;
      busy = true;
      try {
        const at = token ? viewCentre() : {};
        const res = await socket.request('gen:npc', { recipe: recipeOf(result), token, ...at });
        ui.toast(token ? `${res.name}: NPC sheet and token (GM layer) created` : `${res.name}: private NPC sheet created`, { type: 'success' });
        // The sheet list update arrives right after the ack.
        if (ctx.state.sheets?.open) setTimeout(() => ctx.state.sheets.open(res.sheetId), 250);
      } catch (err) {
        ui.toast(err.message, { type: 'error' });
      } finally {
        busy = false;
      }
    };
    return el('div', { class: 'gen-actions' },
      btn('Copy', { title: 'Copy as text', onclick: () => copy(toText(result), 'Copied') }),
      btn('Post to chat', { title: 'Post to everyone', onclick: send('gen:post', { to: 'chat' }, 'Posted to chat') }),
      btn(gm ? 'Whisper to GM' : 'Show the GM', { title: 'Only you and the GM see it', onclick: send('gen:post', { to: 'gm' }, 'Sent to the GM') }),
      btn('Send to journal', { title: gm ? 'Save as a GM-only journal entry' : 'Save as your private journal note', onclick: send('gen:journal', {}, (res) => `Saved to the journal${res.entry?.title ? `: ${res.entry.title}` : ''}`) }),
      gm ? btn('★ Favourite', { title: 'Save this result for the room', onclick: send('gen:fav:add', {}, 'Saved to favourites') }) : null,
      gm && result.type === 'npc' ? btn('NPC sheet', { title: 'Create a private NPC sheet from this NPC', onclick: npcSheet(false) }, 'btn-secondary') : null,
      gm && result.type === 'npc' ? btn('Sheet + token', { title: 'Create a private NPC sheet and a linked token on the GM layer at the centre of your view', onclick: npcSheet(true) }, 'btn-secondary') : null);
  }

  function viewCentre() {
    try {
      const r = board.visibleRect();
      return { x: Math.round(r.x + r.w / 2), y: Math.round(r.y + r.h / 2) };
    } catch {
      return { x: 0, y: 0 };
    }
  }

  async function copy(text, done) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const area = el('textarea', { class: 'gen-copy-buffer', 'aria-hidden': 'true' });
      area.value = text;
      document.body.append(area);
      area.select();
      const ok = document.execCommand?.('copy');
      area.remove();
      if (!ok) return ui.toast('Copy failed: your browser blocked the clipboard', { type: 'error' });
    }
    ui.toast(done, { type: 'success' });
  }

  // ------------------------------------------------------------ favourites (GM)
  function renderFavorites() {
    if (!favBody) return;
    if (!favorites.length) {
      ui.clear(favBody).append(el('p', { class: 'gen-empty', text: 'Press ★ Favourite on a result to keep it for this room (only GMs see favourites).' }));
      return;
    }
    ui.clear(favBody).append(el('ul', { class: 'gen-favs' }, favorites.map((f) => {
      const g = GENERATORS[f.recipe?.type];
      return el('li', { class: 'gen-fav' },
        el('button', {
          type: 'button', class: 'gen-fav-open', title: `Open (seed ${f.recipe?.seed})`,
          onclick: () => {
            type = f.recipe.type;
            roll(f.recipe);
            mainBody?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
          },
        },
        el('span', { class: 'gen-fav-icon', 'aria-hidden': 'true', text: ICONS[f.recipe?.type] ?? '✦' }),
        el('span', { class: 'gen-fav-name', text: f.name }),
        el('span', { class: 'gen-fav-type', text: g?.label ?? '' })),
        btn('✎', { class: 'btn btn-sm btn-ghost btn-icon', 'aria-label': `Rename ${f.name}`, title: 'Rename', onclick: () => renameFavorite(f) }),
        btn('✕', { class: 'btn btn-sm btn-ghost btn-icon', 'aria-label': `Remove ${f.name}`, title: 'Remove', onclick: () => removeFavorite(f) }));
    })));
  }
  async function renameFavorite(f) {
    const name = window.prompt('Favourite name', f.name);
    if (name === null || !name.trim()) return;
    try {
      await socket.request('gen:fav:rename', { id: f.id, name: name.trim() });
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    }
  }
  async function removeFavorite(f) {
    try {
      await socket.request('gen:fav:remove', { id: f.id });
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    }
  }

  // ------------------------------------------------------------ settings (GM)
  function renderSettings() {
    if (!settingsBody) return;
    const box = el('input', { type: 'checkbox', class: 'gen-check' });
    box.checked = settings.players;
    box.addEventListener('change', async () => {
      try {
        await socket.request('gen:settings', { players: box.checked });
      } catch (err) {
        box.checked = !box.checked;
        ui.toast(err.message, { type: 'error' });
      }
    });
    ui.clear(settingsBody).append(
      el('label', { class: 'gen-setting' }, box, ' Players may use the generators'),
      el('p', { class: 'hint', text: 'Players can then roll, post to chat, show you results and save them to their own journal. Favourites and NPC sheets stay GM-only. GMs can also type /gen in chat, e.g. /gen npc dwarf or /gen loot cr5.' }));
  }

  if (gm) build();
}
