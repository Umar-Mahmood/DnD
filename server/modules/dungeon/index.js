// Procedural dungeon generator (F-057): one click from "size, theme, density,
// seed" to a ready scene.
//
// The layout and the art are pure shared code (public/js/modules/dungeon-gen.js,
// dungeon-render.js), so the GM's browser previews exactly what the server will
// build. The server never trusts a client layout: it regenerates everything from
// the recipe { seed, size, theme, density } (same recipe = same dungeon).
//
// "Create scene" (POST /api/rooms/:code/dungeon/scene, GM):
//   1. renders the PNG (+ thumbnail) in a worker thread and stores it in /uploads;
//   2. adds a scene with the matching grid, prepped privately for this GM
//      (gmViews, like the map library), so players see nothing until it is shown;
//   3. through the owning modules' own socket handlers (rooms.invoke, so their
//      validation and limits apply): walls + doors (lighting), vision on with
//      remembered fog, map dims, hand fog off (on when vision is off: see
//      visibility-logic.js);
//   4. room keys as GM-secret journal entries (dressing from services.generators,
//      encounters from services.compendium + encounter-math for the party level,
//      loot for the exit / some guarded rooms) + an overview entry, and one
//      numbered pin per room;
//   5. optional SRD monsters on the GM layer (services.compendium.spawn).
// Optional steps that fail are reported as `warnings`, the scene stays.
//
// Socket: dungeon:plan { recipe, level?, size? } (GM) -> { summary, rooms, party }:
//   the room key the scene would get, for the preview panel.
//
// No per-room state of its own: everything it creates belongs to (and is backed
// up by) maps, lighting, fog, journal, tokens and tokenstatus.

import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { MAX_MAPS, DEFAULT_GRID } from '../maps/index.js';
import { generateDungeon, normalizeRecipe, summarize, THEMES, SIZES, DENSITIES, ROOM } from '../../../public/js/modules/dungeon-gen.js';
import { defaultCellPx } from '../../../public/js/modules/dungeon-render.js';
import { generateEncounter, clampLevel, groupsLabel } from '../../../public/js/modules/encounter-math.js';
import { createRng, hashSeed } from '../../../public/js/modules/generators-engine.js';
import { planFor } from '../../../public/js/modules/visibility-logic.js';

export const order = 180; // after maps, lighting (150), journal, encounter (140), compendium, generators (170)

const WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'worker.js');
const MAX_JOBS = 2; // concurrent renders server-wide
const MAX_MONSTER_TOKENS = 80;
const THUMB_PX = 8;

/** Who lives where (SRD ids; ids missing from the compendium are ignored). */
export const THEME_MONSTERS = Object.freeze({
  crypt: `skeleton zombie ghoul ghast mummy wight wraith specter shadow ghost giant-rat swarm-of-rats cultist cult-fanatic
    vampire-spawn gargoyle animated-armor mimic giant-spider swarm-of-bats death-dog`.split(/\s+/),
  cave: `giant-spider giant-bat swarm-of-bats darkmantle grimlock cloaker roper duergar drow deep-gnome rust-monster
    gibbering-mouther ochre-jelly gray-ooze black-pudding violet-fungus shrieker goblin bugbear ogre giant-centipede
    wolf dire-wolf earth-elemental basilisk giant-poisonous-snake minotaur`.split(/\s+/),
  sewer: `giant-rat swarm-of-rats wererat otyugh gray-ooze ochre-jelly black-pudding gelatinous-cube crocodile
    giant-crocodile giant-centipede thug bandit bandit-captain kobold cultist cult-fanatic ghoul swarm-of-insects giant-toad spy`.split(/\s+/),
  keep: `goblin hobgoblin bugbear orc ogre gargoyle animated-armor bandit bandit-captain thug veteran knight guard wolf
    worg dire-wolf ghost wight specter skeleton zombie berserker`.split(/\s+/),
  lab: `animated-armor flying-sword rug-of-smothering homunculus mage imp quasit flesh-golem clay-golem stone-golem
    invisible-stalker mimic dust-mephit magma-mephit ice-mephit steam-mephit fire-elemental air-elemental
    earth-elemental water-elemental gargoyle cultist cult-fanatic gelatinous-cube`.split(/\s+/),
});

const ENCOUNTER_CHANCE = { sparse: 0.25, normal: 0.38, dense: 0.5 };
const DOOR_WORDS = { door: 'door', arch: 'archway', locked: 'locked door', secret: 'secret door' };
const lootBand = (level) => (level <= 4 ? '0-4' : level <= 10 ? '5-10' : level <= 16 ? '11-16' : '17+');
const sub = (...parts) => `d${hashSeed(parts.join('|')).toString(36)}`; // a valid generators seed

export function register({ app, rooms, uploads, services, validate, UserError, httpRateLimit, log }) {
  // ------------------------------------------------------------ inputs
  function cleanRecipe(raw) {
    const r = validate.asObject(raw ?? {}, 'recipe');
    try {
      return normalizeRecipe(r);
    } catch (err) {
      throw new UserError(err.message);
    }
  }

  function partyOf(code, data) {
    const auto = services.encounter?.party?.(code)?.levels ?? [];
    const hasLevel = data.level !== undefined && data.level !== null && data.level !== '';
    const hasSize = data.partySize !== undefined && data.partySize !== null && data.partySize !== '';
    const level = hasLevel ? clampLevel(validate.clampInt(data.level, 1, 20, { field: 'party level' }))
      : auto.length ? clampLevel(Math.round(auto.reduce((a, b) => a + b, 0) / auto.length)) : 3;
    const size = hasSize ? validate.clampInt(data.partySize, 1, 8, { field: 'party size' }) : auto.length ? Math.min(8, auto.length) : 4;
    const levels = !hasLevel && !hasSize && auto.length ? auto.slice(0, 8) : Array.from({ length: size }, () => level);
    return { level, size, levels, auto: auto.length > 0 };
  }

  // ------------------------------------------------------------ room key
  /** Deterministic room key: dressing, encounter, treasure per room. */
  function planRooms(code, layout, party, { dressing = true, encounters = true } = {}) {
    const genTheme = THEMES[layout.theme].gen;
    const comp = services.compendium;
    const allowed = new Set(THEME_MONSTERS[layout.theme]);
    const candidates = encounters && comp ? comp.srd().filter((m) => allowed.has(m.id)).map((m) => ({ id: m.id, xp: m.xp, name: m.name, cr: m.cr })) : [];
    const byId = new Map(candidates.map((m) => [m.id, m]));
    const band = lootBand(party.level);
    return layout.rooms.map((r) => {
      const key = { n: r.n, role: r.role, x: r.x, y: r.y, w: r.w, h: r.h, cx: r.cx, cy: r.cy, area: r.area };
      const doors = r.doors.map((i) => layout.doors[i]);
      key.exits = doors.length ? summarizeDoors(doors) : layout.theme === 'cave' ? 'open passages' : 'none';
      if (dressing && services.generators?.generate) {
        try {
          const res = services.generators.generate({ type: 'dungeon', seed: sub(layout.seed, 'room', r.n), opts: { theme: genTheme } });
          key.purpose = res.lines.find((l) => l.key === 'purpose')?.text ?? 'Chamber';
          key.lines = res.lines.filter((l) => !['theme', 'purpose', 'size', 'exits'].includes(l.key)).map((l) => ({ label: l.label, text: l.text }));
        } catch (err) {
          log.warn?.('[dungeon] dressing failed', err);
        }
      }
      if (r.role === 'entrance') key.purpose = 'Entrance';
      key.purpose ??= r.role === 'exit' ? 'The deepest chamber' : 'Chamber';
      // Encounter: never at the entrance, always in the exit room, otherwise by density.
      const rng = createRng(`dungeon-enc|${layout.seed}|${layout.theme}|${r.n}|${party.levels.join(',')}`);
      const roll = rng.next();
      if (candidates.length && r.role !== 'entrance' && (r.role === 'exit' || roll < ENCOUNTER_CHANCE[layout.density])) {
        const difficulty = r.role === 'exit' ? (rng.chance(0.5) ? 'hard' : 'deadly') : rng.pick([[3, 'easy'], [4, 'medium'], [2, 'hard']]);
        const maxMonsters = Math.max(1, Math.min(8, Math.floor(r.area / 4)));
        const enc = generateEncounter({ candidates, levels: party.levels, difficulty, rng: rng.next, attempts: 250, maxMonsters });
        if (enc) {
          key.encounter = {
            difficulty: enc.rating.difficulty ?? difficulty,
            adjustedXp: enc.rating.adjustedXp,
            baseXp: enc.rating.baseXp,
            groups: enc.groups.map((g) => ({ id: g.id, count: g.count, name: byId.get(g.id)?.name ?? g.id, cr: byId.get(g.id)?.cr ?? '?' })),
          };
        }
      }
      // Treasure: a hoard in the exit room, individual treasure in some guarded rooms.
      const mode = r.role === 'exit' ? 'hoard' : key.encounter && rng.chance(0.45) ? 'individual' : null;
      if (mode && services.generators?.generate) {
        try {
          const loot = services.generators.generate({ type: 'loot', seed: sub(layout.seed, 'loot', r.n), opts: { band, mode } });
          key.loot = { title: loot.title, lines: loot.lines.map((l) => ({ label: l.label, text: l.text })) };
        } catch (err) {
          log.warn?.('[dungeon] loot failed', err);
        }
      }
      return key;
    });
  }

  function summarizeDoors(doors) {
    const counts = new Map();
    for (const d of doors) counts.set(d.type, (counts.get(d.type) ?? 0) + 1);
    return [...counts].map(([t, n]) => `${n} ${DOOR_WORDS[t]}${n > 1 ? (t === 'arch' ? 's' : 's') : ''}`).join(', ');
  }

  // ------------------------------------------------------------ socket: plan
  rooms.on('dungeon:plan', { gm: true, rate: 3 }, ({ room, data }) => {
    const recipe = cleanRecipe(data.recipe);
    const party = partyOf(room.code, data);
    const layout = generateDungeon(recipe);
    return {
      recipe,
      summary: summarize(layout),
      cellPx: defaultCellPx(layout.cols, layout.rows),
      party: { level: party.level, size: party.size, auto: party.auto },
      rooms: planRooms(room.code, layout, party),
    };
  });

  // ------------------------------------------------------------ rendering
  let running = 0;
  const waiting = [];
  const busyRooms = new Set();
  function render(recipe, cellPx) {
    return new Promise((resolve, reject) => {
      const start = () => {
        running++;
        const w = new Worker(WORKER, { workerData: { recipe, cellPx, thumbPx: THUMB_PX } });
        let done = false;
        const finish = (fn, v) => {
          if (done) return;
          done = true;
          running--;
          waiting.shift()?.();
          fn(v);
        };
        w.once('message', (m) => {
          if (m?.error) finish(reject, new Error(m.error));
          else finish(resolve, { png: Buffer.from(m.png), thumb: Buffer.from(m.thumb), width: m.width, height: m.height, cellPx: m.cellPx });
          w.terminate();
        });
        w.once('error', (err) => finish(reject, err));
        w.once('exit', (c) => finish(reject, new Error(`render worker exited (${c})`)));
      };
      if (running < MAX_JOBS) start();
      else waiting.push(start);
    });
  }

  // ------------------------------------------------------------ scene creation
  const sceneLimit = httpRateLimit({ name: 'dungeon-scene', key: 'room', windowMs: 60_000, max: 6, message: 'Too many dungeons at once, try again in a minute' });

  app.post('/api/rooms/:code/dungeon/scene', rooms.httpAuth({ gm: true }), sceneLimit, async (req, res) => {
    const code = req.room.code;
    const gm = req.room.players.get(req.player.id) ?? req.player;
    const b = validate.asObject(req.body ?? {});
    const recipe = cleanRecipe(b.recipe);
    const party = partyOf(code, b);
    const flag = (v, d) => (v === undefined || v === null ? d : validate.bool(v));
    const opts = { monsters: flag(b.monsters, false), journal: flag(b.journal, true), dressing: flag(b.dressing, true), vision: flag(b.vision, true) };
    const light = b.light === undefined || b.light === null ? (['cave', 'crypt', 'sewer'].includes(recipe.theme) ? 'dark' : 'bright') : b.light;
    if (!['dark', 'bright'].includes(light)) throw new UserError('Unknown light level');
    const label = `${THEMES[recipe.theme].label} ${recipe.seed}`;
    const name = b.name != null && b.name !== '' ? validate.cleanString(b.name, { max: 60, field: 'scene name' }) : label;
    if (services.maps.state(code).maps.length >= MAX_MAPS) throw new UserError(`Scene list is full (max ${MAX_MAPS})`);
    if (busyRooms.has(code)) throw new UserError('A dungeon is already being built for this table', 409);
    busyRooms.add(code);
    const t0 = Date.now();
    try {
      const layout = generateDungeon(recipe);
      const cellPx = defaultCellPx(layout.cols, layout.rows);
      const img = await render(recipe, cellPx);
      const C = img.cellPx;
      const saved = await uploads.saveImage({ buffer: img.png });
      const thumb = await uploads.saveImage({ buffer: img.thumb });
      const map = {
        id: `m_${crypto.randomBytes(6).toString('base64url')}`,
        name,
        url: saved.url,
        thumb: thumb.url,
        createdAt: Date.now(),
        grid: { ...DEFAULT_GRID, enabled: true, snap: true, size: C, offsetX: 0, offsetY: 0 },
        dungeon: { ...recipe },
      };
      try {
        services.maps.update(code, (s) => {
          if (s.maps.length >= MAX_MAPS) throw new UserError(`Scene list is full (max ${MAX_MAPS})`);
          s.maps.push(map);
          s.gmViews[gm.id] = map.id; // prep privately: only this GM looks at it until it is shown
        });
      } catch (err) {
        await uploads.remove(saved.url);
        await uploads.remove(thumb.url);
        throw err;
      }
      rooms.flushRoom?.(req.room);

      const warnings = [];
      const attempt = async (what, fn) => {
        try {
          return await fn();
        } catch (err) {
          warnings.push(`${what}: ${err.message}`);
          return null;
        }
      };
      const px = (v) => Math.round(v * C * 10) / 10;
      // Walls, doors, vision, fog.
      let walls = 0;
      if (rooms.hasHandler('lighting:walls:add')) {
        const list = layout.walls.map((w) => ({ x1: px(w.x1), y1: px(w.y1), x2: px(w.x2), y2: px(w.y2), t: w.t, ...(w.s ? { s: w.s } : {}) }));
        await attempt('walls', async () => {
          for (let i = 0; i < list.length; i += 500) {
            await rooms.invoke('lighting:walls:add', code, gm, { mapId: map.id, walls: list.slice(i, i + 500) });
            walls += Math.min(500, list.length - i);
          }
        });
        await attempt('map size', () => rooms.invoke('lighting:dims', code, gm, { mapId: map.id, w: img.width, h: img.height }));
        await attempt('vision', () => rooms.invoke('lighting:settings', code, gm, { mapId: map.id, enabled: opts.vision, light, explore: true }));
      }
      if (rooms.hasHandler('fog:enable')) {
        // UX pass: vision with remembered fog replaces hand fog (both on left players in the dark);
        // without vision the dungeon is hand-fogged.
        const fogOn = opts.vision && rooms.hasHandler('lighting:settings') ? planFor('memory').fog : planFor('fog').fog;
        await attempt('fog', async () => {
          await rooms.invoke('fog:enable', code, gm, { mapId: map.id, enabled: fogOn });
          if (rooms.hasHandler('fog:dims')) await rooms.invoke('fog:dims', code, gm, { mapId: map.id, w: img.width, h: img.height });
        });
      }

      // Room key: journal entries + pins.
      const keys = planRooms(code, layout, party, { dressing: opts.dressing });
      let entries = 0;
      let pins = 0;
      if (opts.journal && rooms.hasHandler('journal:create')) {
        const folder = `Dungeons/${name.replace(/\//g, '-')}`;
        const ids = [];
        await attempt('journal', async () => {
          for (const k of keys) {
            const r = await rooms.invoke('journal:create', code, gm, {
              title: `${k.n}. ${k.purpose}`.slice(0, 120), // short: it is the pin label; the folder names the dungeon
              body: roomBody(k, layout, party),
              folder,
              tags: ['dungeon', recipe.theme],
              vis: 'private',
            });
            ids.push({ n: k.n, id: r.entry.id, k });
            entries++;
          }
          const overview = await rooms.invoke('journal:create', code, gm, {
            title: `${name} — overview`.slice(0, 120),
            body: overviewBody(name, recipe, layout, party, ids),
            folder,
            tags: ['dungeon', recipe.theme],
            vis: 'private',
          });
          entries++;
          ids.overview = overview.entry.id;
        });
        if (rooms.hasHandler('journal:pin:add')) {
          await attempt('pins', async () => {
            for (const { id, k } of ids) {
              await rooms.invoke('journal:pin:add', code, gm, { entryId: id, x: px(k.cx), y: px(k.cy), mapId: map.id });
              pins++;
            }
          });
        }
      }

      // SRD monsters on the GM layer, placed on free cells near each room's centre.
      let tokens = 0;
      if (opts.monsters && services.compendium?.spawn) {
        await attempt('monsters', async () => {
          const taken = new Uint8Array(layout.cols * layout.rows);
          for (const s of layout.stairs) for (let y = s.y; y < s.y + s.h; y++) for (let x = s.x; x < s.x + s.w; x++) taken[y * layout.cols + x] = 1;
          for (const k of keys) {
            if (!k.encounter) continue;
            for (const g of k.encounter.groups) {
              const m = services.compendium.get(code, g.id);
              const cells = Math.max(1, Math.round(services.compendium.SIZE_CELLS?.[m?.size] ?? 1));
              for (let i = 0; i < g.count && tokens < MAX_MONSTER_TOKENS; i++) {
                const spot = freeSpot(layout, k, cells, taken);
                if (!spot) break;
                services.compendium.spawn(code, gm, { id: g.id, count: 1, x: px(spot.x + cells / 2), y: px(spot.y + cells / 2), layer: 'gm' });
                tokens++;
              }
            }
          }
        });
      }
      log.info?.(`[dungeon] ${code} ${recipe.theme} ${layout.cols}x${layout.rows} seed=${recipe.seed}: ${layout.rooms.length} rooms, ${walls} walls, ${tokens} tokens in ${Date.now() - t0} ms`);
      res.status(201).json({
        ok: true,
        map: { id: map.id, name: map.name, url: map.url, width: img.width, height: img.height, grid: C },
        rooms: layout.rooms.length, walls, doors: layout.doors.filter((d) => d.type !== 'arch').length, entries, pins, tokens, warnings,
        ms: Date.now() - t0,
      });
    } finally {
      busyRooms.delete(code);
    }
  });

  services.dungeon = { generate: generateDungeon, plan: (code, recipe, party = {}) => planRooms(code, generateDungeon(cleanRecipe(recipe)), partyOf(code, party)), THEMES, SIZES, DENSITIES };
}

/** The free square block (cells x cells) of room k closest to its centre, or null. */
function freeSpot(L, k, cells, taken) {
  const idx = (x, y) => y * L.cols + x;
  let best = null;
  let bd = Infinity;
  for (let y = k.y; y <= k.y + k.h - cells; y++) {
    for (let x = k.x; x <= k.x + k.w - cells; x++) {
      let ok = true;
      for (let dy = 0; dy < cells && ok; dy++) for (let dx = 0; dx < cells && ok; dx++) {
        const i = idx(x + dx, y + dy);
        if (taken[i] || L.cells[i] !== ROOM || L.room[i] !== k.n - 1) ok = false;
      }
      if (!ok) continue;
      const d = (x + cells / 2 - k.cx) ** 2 + (y + cells / 2 - k.cy) ** 2;
      if (d < bd) { bd = d; best = { x, y }; }
    }
  }
  if (best) for (let dy = 0; dy < cells; dy++) for (let dx = 0; dx < cells; dx++) taken[idx(best.x + dx, best.y + dy)] = 1;
  return best;
}

function roomBody(k, L, party) {
  const ft = (n) => n * 5;
  const lines = [`# ${k.n}. ${k.purpose}`];
  const shape = L.theme === 'cave' ? `about ${k.area} squares` : `${k.w} × ${k.h} squares (${ft(k.w)} × ${ft(k.h)} ft)`;
  lines.push(`*${THEMES[L.theme].label} · ${shape} · exits: ${k.exits}*`, '');
  if (k.role === 'entrance') lines.push('The way in: stairs lead up to the surface.', '');
  if (k.role === 'exit') lines.push('The deepest point of the dungeon: stairs lead further down.', '');
  for (const l of k.lines ?? []) lines.push(`- **${l.label}:** ${l.text}`);
  if (k.encounter) {
    const e = k.encounter;
    lines.push('', `## Encounter — ${e.difficulty} for ${party.levels.length} × level ${party.level}`);
    for (const g of e.groups) lines.push(`- ${g.count}× ${g.name} (CR ${g.cr})`);
    lines.push(`- ${e.baseXp} XP (adjusted ${e.adjustedXp})`);
  }
  if (k.loot) {
    lines.push('', `## ${k.loot.title}`);
    for (const l of k.loot.lines) lines.push(`- **${l.label}:** ${l.text}`);
  }
  return lines.join('\n');
}

function overviewBody(name, recipe, L, party, ids) {
  const out = [
    `# ${name}`,
    `*${THEMES[recipe.theme].label}, ${L.cols} × ${L.rows} squares, ${DENSITIES[recipe.density].label.toLowerCase()} — seed \`${recipe.seed}\` (same seed, same dungeon).*`,
    '',
    `Built for ${party.levels.length} characters of level ${party.level}. Room numbers match the pins on the map.`,
    '',
    '## Rooms',
  ];
  for (const { n, id, k } of ids) {
    const tags = [k.role === 'entrance' ? 'entrance' : k.role === 'exit' ? 'exit' : null, k.encounter ? `${k.encounter.difficulty}: ${groupsLabel(k.encounter.groups)}` : null, k.loot ? 'treasure' : null].filter(Boolean);
    out.push(`- @[${n}. ${k.purpose}](entry:${id})${tags.length ? ` — ${tags.join(' · ')}` : ''}`);
  }
  out.push('', '_Monster statistics: SRD 5.1 (CC-BY-4.0, Wizards of the Coast)._');
  return out.join('\n');
}
