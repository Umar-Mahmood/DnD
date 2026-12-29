// Content of the demo table. Everything is original writing or SRD 5.1 game
// terms (class, feature, equipment and monster names), CC BY 4.0.

import { CELL, LAYOUT, WIDTH, HEIGHT } from './mapgen.js';

const c = (n) => n * CELL;
const centre = (col, row) => ({ x: c(col) + CELL / 2, y: c(row) + CELL / 2 });

export const DEMO_ROOM_NAME = 'Demo: The Sunken Shrine';
export const DEMO_SCENE_NAME = 'The Sunken Shrine';
export const DEMO_MAP = { width: WIDTH, height: HEIGHT, cell: CELL };

export const DEMO_GRID = { enabled: true, size: CELL, snap: true, color: '#000000', opacity: 0.28, offsetX: 0, offsetY: 0 };

/** Fog reveals: the guard hall, the passage north (half way) and the bridge. */
export const DEMO_FOG_OPS = [
  { t: 'rect', m: 'r', x: LAYOUT.hall.x - 20, y: LAYOUT.hall.y - 20, w: LAYOUT.hall.w + 40, h: LAYOUT.hall.h + 40 },
  { t: 'rect', m: 'r', x: c(3), y: c(6), w: c(2), h: c(2.2) },
  { t: 'poly', m: 'r', pts: [c(7), c(9.4), c(11.4), c(9.2), c(12.2), c(10.5), c(11.4), c(11.8), c(7), c(11.6)] },
];

/** Party tokens (owned by the GM until players claim them). Brenna is linked to the sample sheet. */
export const DEMO_PARTY = [
  { key: 'brenna', name: 'Brenna', color: '#3f7fd0', ...centre(4, 10) },
  { key: 'ilex', name: 'Ilex', color: '#9b59d0', ...centre(3, 11), hp: 16, max: 16 },
  { key: 'pip', name: 'Pip', color: '#3f9b6a', ...centre(5, 11), hp: 21, max: 21 },
];

/** SRD monsters on the far side of the bridge. */
export const DEMO_MONSTER = { id: 'goblin', count: 2, ...centre(11, 10), layer: 'tokens' };

/** A sample level 3 fighter built from SRD options only. */
export const DEMO_SHEET = {
  name: 'Brenna Ashford',
  cls: 'Fighter',
  subclass: 'Champion',
  level: 3,
  species: 'Human',
  background: 'Soldier',
  alignment: 'Lawful Good',
  xp: 900,
  color: '#3f7fd0',
  abilities: { str: 16, dex: 12, con: 15, int: 10, wis: 13, cha: 11 },
  saves: { str: true, con: true },
  skills: { athletics: 1, intimidation: 1, perception: 1, survival: 1 },
  ac: 18,
  hp: 28,
  hpMax: 28,
  speed: 30,
  hitDie: 'd10',
  attacks: [
    { name: 'Longsword', ability: 'str', prof: true, damage: '1d8', damageType: 'slashing', range: '5 ft', notes: 'Versatile (1d10)' },
    { name: 'Javelin', ability: 'str', prof: true, damage: '1d6', damageType: 'piercing', range: '30/120 ft', notes: 'Thrown' },
  ],
  inventory: [
    { name: 'Chain mail', qty: 1, weight: 55, equipped: true },
    { name: 'Shield', qty: 1, weight: 6, equipped: true },
    { name: 'Longsword', qty: 1, weight: 3, equipped: true },
    { name: 'Javelin', qty: 4, weight: 2 },
    { name: "Explorer's pack", qty: 1, weight: 59 },
    { name: 'Potion of healing', qty: 2, weight: 0.5, notes: 'Regain 2d4 + 2 hit points' },
  ],
  currency: { gp: 14, sp: 23 },
  proficiencies: 'All armor, shields, simple and martial weapons.\nLanguages: Common, Dwarvish.',
  features:
    'Fighting Style: Defense (+1 AC while wearing armor).\nSecond Wind (1/short rest): bonus action, regain 1d10 + 3 HP.\nAction Surge (1/short rest): one additional action.\nImproved Critical: weapon attacks score a critical hit on a roll of 19 or 20.',
  notes: 'Sample character for the Rollhaven demo table. Click a skill, a save or an attack to roll it.',
};

export const DEMO_PIN = { x: LAYOUT.pool.cx, y: LAYOUT.pool.cy - c(2.2) };

export function welcomeEntry(sheetId) {
  return {
    title: 'Start here: the Sunken Shrine',
    folder: 'Demo',
    tags: ['demo', 'start-here'],
    vis: 'all',
    body: [
      '# The Sunken Shrine',
      'Rain has flooded the old guard post under the hill, and the stream now runs straight through it. Something in the shrine beyond the bridge has woken up.',
      '',
      '## Try these',
      '- [ ] Drag **Brenna** onto the bridge (the goblins are waiting)',
      '- [ ] Open the **Combat** tab and press Next turn',
      '- [ ] Click an attack on @[Brenna Ashford](sheet:' + sheetId + ') to roll it',
      '- [ ] Alt+click the map to ping, or Alt+drag for a laser pointer',
      '- [ ] As the GM, open **Fog** and paint the shrine visible',
      '',
      '> This is a demo table. It is deleted automatically 24 hours after it was created. Start your own table from the lobby whenever you are ready.',
    ].join('\n'),
  };
}

export const SECRET_ENTRY = {
  title: 'GM secret: the drowned guardian',
  folder: 'Demo',
  tags: ['demo', 'secret'],
  vis: 'private',
  body: [
    'Only GMs can read this entry. Players never receive it.',
    '',
    'The pool is the lair of an old guardian spirit. If anyone touches the rune ring, the water rises one foot per round. A DC 13 Wisdom (Religion) check calms it.',
    '',
    '*Tip:* drop monsters from the **Bestiary** tab onto the GM layer to keep them hidden until you reveal them.',
  ].join('\n'),
};

export const WELCOME_CHAT =
  'Welcome to the demo table! Everything here is a sample you can change: move tokens, roll dice, reveal fog, open the journal. Invite a friend with the Invite button. The table is deleted after 24 hours.';
