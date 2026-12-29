// GM generators (F-048): the GM's improv toolkit. Seeded, reproducible
// procedural tables (no AI): NPCs, taverns, shops with SRD prices, treasure by
// CR band with SRD magic items, trinkets, dungeon room dressing, weather, plot
// hooks and wild names. All generation is the pure module
// public/js/modules/generators-core.js, shared with the browser; the server
// re-runs a recipe itself before acting on it, so what reaches chat, the
// journal or a sheet is exactly what that recipe produces.
//
// GM-only by default. The GM can let players use the generators (roll, post to
// chat, whisper to the GM, save to their own journal); favourites and NPC
// sheets/tokens stay GM-only.
//
// Socket events (client -> server):
//   gen:roll     { recipe }                       -> { result }
//   gen:post     { recipe, to: 'chat' | 'gm' }    -> { message }    post / whisper to the GM(s)
//   gen:journal  { recipe }                       -> { entry }      GM: GM secret; player: private note
//   gen:npc      { recipe, token?, x?, y? }  (GM) -> { sheetId, tokenId }  private NPC sheet (+ linked token on the GM layer)
//   gen:fav:add  { recipe, name? }           (GM) -> { favorite }
//   gen:fav:rename { id, name }              (GM)
//   gen:fav:remove { id }                    (GM)
//   gen:settings { players }                 (GM)
// Server -> client: gen:settings { players } (everyone), gen:favorites { favorites } (GMs only).
// Chat: /gen <type> [options] [#seed] (whispered to the GMs; see COMMAND_USAGE).
//
// State: room state `generators` = { players: bool, favorites: [{ id, name, recipe, createdAt }] }.
// services.generators: generate, parseCommand, toText, toMarkdown, TYPES.
// services.tables (shared with F-037, if nobody owns it yet): createRng, rollTable, randomSeed.

import crypto from 'node:crypto';
import {
  generate, normalizeRecipe, recipeOf, parseCommand, toText, toMarkdown, npcSheetData, TYPES, COMMAND_USAGE, SEED_RE,
} from '../../../public/js/modules/generators-core.js';
import { createRng, rollTable, randomSeed } from '../../../public/js/modules/generators-engine.js';

export const order = 170; // after journal (140), sheets/sheetlink and compendium

const NS = 'generators';
export const MAX_FAVORITES = 200;
const MAX_NAME = 80;
const MAX_POST = 2000;
const COORD = 100000;

const newId = () => `gf_${crypto.randomBytes(6).toString('hex')}`;

/** Favourites/settings from untrusted data (also used by the backup contributor). */
export function cleanState(raw, { fresh = false } = {}) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const favorites = [];
  for (const f of Array.isArray(s.favorites) ? s.favorites : []) {
    if (favorites.length >= MAX_FAVORITES) break;
    if (!f || typeof f !== 'object') continue;
    let recipe;
    try {
      recipe = recipeOf(generate(f.recipe));
    } catch {
      continue;
    }
    if (!SEED_RE.test(String(f.recipe?.seed ?? ''))) continue;
    const name = String(f.name ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME);
    const id = !fresh && typeof f.id === 'string' && /^gf_[a-f0-9]{12}$/.test(f.id) ? f.id : newId();
    favorites.push({ id, name: name || 'Favourite', recipe, createdAt: Number.isFinite(f.createdAt) ? f.createdAt : Date.now() });
  }
  return { players: s.players === true, favorites };
}

export function register({ rooms, services, validate, UserError, log }) {
  const state = (code) => rooms.getState(code, NS, null) ?? { players: false, favorites: [] };
  const mutate = (code, fn) => rooms.mutate(code, NS, { players: false, favorites: [] }, (s) => {
    fn(s);
  });
  const isGM = (p) => rooms.isGM(p);
  const mayUse = (code, player) => isGM(player) || state(code).players === true;
  const requireUse = (code, player) => {
    if (!mayUse(code, player)) throw new UserError('Only the GM can use the generators', 403);
  };

  function run(raw) {
    try {
      return generate(raw);
    } catch (err) {
      throw new UserError(err.message === 'Unknown generator' ? 'Unknown generator' : 'Invalid generator recipe');
    }
  }
  const recipeArg = (data) => run(validate.asObject(data.recipe ?? {}, 'recipe'));
  const sendFavorites = (code) => rooms.emitToGM(code, 'gen:favorites', { favorites: state(code).favorites });

  function post(code, player, result, to) {
    if (!services.chat) throw new UserError('Chat is not available', 503);
    const text = toText(result).slice(0, MAX_POST);
    const visibility = to === 'gm' ? 'gm' : 'public';
    return services.chat.post(code, { kind: 'text', author: player, text, visibility });
  }

  rooms.on('gen:roll', { rate: 10 }, ({ room, player, data }) => {
    requireUse(room.code, player);
    return { result: recipeArg(data) };
  });

  rooms.on('gen:post', { rate: 3 }, ({ room, player, data }) => {
    requireUse(room.code, player);
    const to = data.to === 'gm' ? 'gm' : 'chat';
    const message = post(room.code, player, recipeArg(data), to);
    return { message: services.chat.viewFor ? services.chat.viewFor(message, player) : message };
  });

  rooms.on('gen:journal', { rate: 3 }, async ({ room, player, data }) => {
    requireUse(room.code, player);
    if (!rooms.hasHandler('journal:create')) throw new UserError('The journal is not available', 503);
    const result = recipeArg(data);
    const { entry } = await rooms.invoke('journal:create', room.code, player, {
      title: result.title.slice(0, 120),
      body: toMarkdown(result),
      folder: 'Generated',
      tags: ['generated', result.type],
      vis: 'private',
    });
    return { entry: entry ? { id: entry.id, title: entry.title } : null };
  });

  rooms.on('gen:npc', { gm: true, rate: 3 }, ({ room, player, data }) => {
    const result = recipeArg(data);
    if (result.type !== 'npc') throw new UserError('Only NPC results can become a sheet');
    if (!services.sheets?.create) throw new UserError('Character sheets are not available', 503);
    const sheetData = npcSheetData(result);
    const sheet = services.sheets.create(room.code, { data: sheetData, ownerId: null, private: true });
    let tokenId = null;
    if (data.token !== undefined && validate.bool(data.token)) {
      if (!services.tokens?.add) throw new UserError('Tokens are not available', 503);
      const x = validate.clampNumber(data.x ?? 0, -COORD, COORD, { field: 'x' });
      const y = validate.clampNumber(data.y ?? 0, -COORD, COORD, { field: 'y' });
      const layers = services.layers?.LAYERS ?? [];
      const token = services.tokens.add(room.code, player, {
        name: sheetData.name.slice(0, 32),
        color: '#6b4f8a',
        size: 1,
        x,
        y,
        ...(services.layers && layers.includes('gm') ? { layer: 'gm' } : {}),
      });
      tokenId = token.id;
      try {
        services.sheetlink?.link(room.code, token.id, sheet.id);
      } catch (err) {
        log.warn?.(`[generators] could not link NPC sheet: ${err.message}`);
      }
    }
    return { sheetId: sheet.id, tokenId, name: sheetData.name };
  });

  rooms.on('gen:fav:add', { gm: true, rate: 5 }, ({ room, data }) => {
    const recipe = recipeOf(recipeArg(data));
    const result = generate(recipe);
    const name = data.name === undefined || data.name === '' ? result.title : validate.cleanString(data.name, { max: MAX_NAME, field: 'name' });
    if (state(room.code).favorites.length >= MAX_FAVORITES) throw new UserError(`At most ${MAX_FAVORITES} favourites per room`);
    const favorite = { id: newId(), name: name.slice(0, MAX_NAME) || result.label, recipe, createdAt: Date.now() };
    mutate(room.code, (s) => {
      s.favorites.unshift(favorite);
    });
    sendFavorites(room.code);
    return { favorite };
  });

  rooms.on('gen:fav:rename', { gm: true, rate: 5 }, ({ room, data }) => {
    const id = validate.cleanId(data.id, 'favourite');
    const name = validate.cleanString(data.name, { max: MAX_NAME, field: 'name' });
    if (!state(room.code).favorites.some((f) => f.id === id)) throw new UserError('Favourite not found', 404);
    mutate(room.code, (s) => {
      const f = s.favorites.find((x) => x.id === id);
      if (f) f.name = name;
    });
    sendFavorites(room.code);
    return {};
  });

  rooms.on('gen:fav:remove', { gm: true, rate: 5 }, ({ room, data }) => {
    const id = validate.cleanId(data.id, 'favourite');
    let found = false;
    mutate(room.code, (s) => {
      const i = s.favorites.findIndex((f) => f.id === id);
      if (i >= 0) {
        s.favorites.splice(i, 1);
        found = true;
      }
    });
    if (!found) throw new UserError('Favourite not found', 404);
    sendFavorites(room.code);
    return {};
  });

  rooms.on('gen:settings', { gm: true, rate: 2 }, ({ room, data }) => {
    const players = validate.bool(data.players);
    mutate(room.code, (s) => {
      s.players = players;
    });
    rooms.emit(room.code, 'gen:settings', { players });
    return { players };
  });

  rooms.onSync(({ socket, room, player }) => {
    const s = state(room.code);
    socket.emit('gen:settings', { players: s.players === true });
    if (isGM(player)) socket.emit('gen:favorites', { favorites: s.favorites });
  });

  // ------------------------------------------------------------ /gen
  const commands = (services.chatCommands ??= new Map());
  commands.set('gen', {
    usage: COMMAND_USAGE,
    run: ({ room, player, args }) => {
      requireUse(room.code, player);
      const parsed = parseCommand(args);
      if (!parsed) throw new UserError(`Usage: ${COMMAND_USAGE.split('  ')[0]}`);
      const result = run(parsed);
      // The GM's result is for the GM's eyes only; a player's goes to them and the GM.
      const message = post(room.code, player, result, 'gm');
      return { message: services.chat.viewFor ? services.chat.viewFor(message, player) : message };
    },
  });

  // ------------------------------------------------------------ services
  services.generators = { generate: run, parseCommand, toText, toMarkdown, TYPES, mayUse };
  services.tables ??= { createRng, rollTable, randomSeed };

  // ------------------------------------------------------------ backup
  services.backup?.register?.(NS, {
    version: 1,
    order: 90,
    export({ code, rooms: r }) {
      const s = r.getState(code, NS, null);
      return s && (s.players || s.favorites?.length) ? { players: !!s.players, favorites: s.favorites ?? [] } : null;
    },
    import({ code, rooms: r, warn }, data) {
      const before = Array.isArray(data?.favorites) ? data.favorites.length : 0;
      const clean = cleanState(data, { fresh: true });
      if (clean.favorites.length < Math.min(before, MAX_FAVORITES)) warn(`${before - clean.favorites.length} generator favourites were invalid and skipped`);
      r.setState(code, NS, clean);
    },
  });
}
