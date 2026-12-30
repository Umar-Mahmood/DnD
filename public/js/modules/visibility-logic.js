// Scene visibility presets and "why is my screen empty?" rules (pure; shared by
// the client module visibility.js, the server modules maplibrary / dungeon and
// test/visibility-logic.test.js).
//
// Fog (fog module) and vision (lighting module) stay two systems on the server;
// a preset is just a combination of their switches:
//   open    fog off, vision off
//   fog     fog on,  vision off                   (hand-revealed fog of war)
//   vision  fog off, vision on, explored memory off
//   memory  fog off, vision on, explored memory on (seen areas stay dimmed)
// Fog + vision together is allowed but reported as 'both' (a spot must be
// revealed AND in sight), which is what confused new GMs.

export const PRESETS = Object.freeze([
  {
    id: 'open',
    label: 'Open map',
    icon: '☀',
    fog: false,
    vision: false,
    line: 'Players see the whole map. For towns, travel maps and fights in plain sight.',
  },
  {
    id: 'fog',
    label: 'Manual fog',
    icon: '☁',
    fog: true,
    vision: false,
    line: 'The map starts hidden and you reveal areas by hand with the fog tools.',
  },
  {
    id: 'vision',
    label: 'Walls & vision',
    icon: '◑',
    fog: false,
    vision: true,
    explore: false,
    line: 'Players see what their tokens can see; walls block sight. Out of sight goes dark again.',
  },
  {
    id: 'memory',
    label: 'Vision + remembered fog',
    icon: '◐',
    fog: false,
    vision: true,
    explore: true,
    line: 'Like Walls & vision, and places the party has seen stay dimly visible.',
  },
]);
export const PRESET_IDS = PRESETS.map((p) => p.id);
export const presetById = (id) => PRESETS.find((p) => p.id === id) ?? null;

/** Which preset the switches amount to: a preset id, or 'both' (fog and vision on). */
export function presetOf({ fog = false, vision = false, explore = true } = {}) {
  if (fog && vision) return 'both';
  if (fog) return 'fog';
  if (vision) return explore === false ? 'vision' : 'memory';
  return 'open';
}

/** The switches for a preset: { fog, vision, explore? } (explore only for vision presets). */
export function planFor(id) {
  const p = presetById(id);
  if (!p) throw new Error(`unknown visibility preset ${id}`);
  const out = { fog: p.fog, vision: p.vision };
  if (p.explore !== undefined) out.explore = p.explore;
  return out;
}

/**
 * Default preset of a new scene, the same rule for every way a scene is made:
 * a scene with walls (starter maps, dungeons, prefabs) uses vision with
 * remembered fog; a plain image follows the room's "new scenes start fogged".
 */
export function defaultPresetFor({ walls = 0, fogDefault = true } = {}) {
  if (walls > 0) return 'memory';
  return fogDefault ? 'fog' : 'open';
}

/**
 * What a library map / starter should get when it becomes a scene.
 *   walls      walls the scene receives
 *   saved      { enabled, explore } vision settings saved with the map (null = none, starters count as none)
 *   fogChoice  the GM's explicit fog pick ('preset' | 'fogged' | 'clear') or null
 * Returns { vision: bool|null, explore: bool|null, fog: bool|null } where null = leave as is.
 */
export function libraryScenePlan({ walls = 0, saved = null, fogChoice = null } = {}) {
  if (fogChoice) {
    // An explicit fog choice wins; vision follows what was saved.
    return { vision: saved ? !!saved.enabled : null, explore: saved ? saved.explore !== false : null, fog: null };
  }
  if (saved?.enabled) return { vision: true, explore: saved.explore !== false, fog: false };
  if (walls > 0 && !saved) return { vision: true, explore: true, fog: false };
  return { vision: saved ? false : null, explore: null, fog: null };
}

/**
 * A short warning for the GM about the current switches, or null.
 *   preset  presetOf(...)   walls  wall count   revealed  any fog revealed
 */
export function gmWarning({ preset, walls = 0, revealed = true } = {}) {
  if (preset === 'both') return 'Fog and vision are both on: players only see spots that are revealed and in sight. Pick one preset to keep it simple.';
  if ((preset === 'vision' || preset === 'memory') && walls === 0) return 'No walls on this scene yet: tokens see everything in range. Draw walls with the wall tool (L) below.';
  if (preset === 'fog' && !revealed) return 'The whole map is still fogged: players see nothing until you reveal some of it.';
  return null;
}

/**
 * Why a player's board is empty, or null when they should see something.
 *   scene        a scene is shown to this player
 *   vision       vision is on for it
 *   sources      vision sources the player sees through (own / shared / party tokens)
 *   ownTokens    tokens this player owns on the scene
 *   fog          fog is on;  revealed  some of the fog is revealed
 *   explored     the player has explored memory on this scene (dimmed areas)
 */
export function emptyReason({ scene = false, vision = false, sources = 0, ownTokens = 0, fog = false, revealed = true, explored = false } = {}) {
  if (!scene) {
    return {
      id: 'no-scene',
      title: 'The GM hasn’t shown a scene yet',
      text: 'When the Game Master shows a map, it appears here. Meanwhile you can chat, roll dice or fill in your character sheet.',
      actions: ['sheets', 'chat'],
    };
  }
  if (vision && sources === 0 && !explored) {
    if (ownTokens === 0) {
      return {
        id: 'no-token',
        title: 'You don’t have a token on this map yet',
        text: 'This scene uses vision: you see what your token sees. Ask the GM to give you a token, or place your own from Map › Tokens.',
        actions: ['ask-token', 'tokens'],
      };
    }
    return {
      id: 'blind',
      title: 'Your token can’t see anything',
      text: 'It may be blinded, in darkness without darkvision, or its vision is turned off. Ask the GM if this looks wrong.',
      actions: ['ask-gm'],
    };
  }
  if (fog && !revealed && !vision) {
    return {
      id: 'fogged',
      title: 'The map is still under fog',
      text: 'The GM reveals areas as the party explores. Hang tight, or ask the GM to reveal where you are.',
      actions: ['ask-gm'],
    };
  }
  return null;
}

/** Online players who cannot see anything on a vision scene: no token of their own and no party sight. */
export function playersWithoutSight({ players = [], tokens = [], mapId, party = false } = {}) {
  if (!mapId) return [];
  const owners = new Set(tokens.filter((t) => t.mapId === mapId && t.ownerId).map((t) => t.ownerId));
  const anyPlayerToken = players.some((p) => p.role === 'player' && owners.has(p.id));
  return players.filter((p) => p.role === 'player' && p.online !== false && !owners.has(p.id) && !(party && anyPlayerToken));
}

/** "Alice", "Alice and Bob", "Alice, Bob and 2 others" */
export function nameList(names, max = 2) {
  const list = names.filter(Boolean);
  if (list.length <= 1) return list[0] ?? '';
  if (list.length <= max) return `${list.slice(0, -1).join(', ')} and ${list.at(-1)}`;
  const rest = list.length - max;
  return `${list.slice(0, max).join(', ')} and ${rest} other${rest === 1 ? '' : 's'}`;
}
