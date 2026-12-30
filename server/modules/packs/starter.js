// "Roadside Encounters": the original starter content pack shipped with
// Rollhaven (F-051). Everything here is original writing and layout by the
// Rollhaven team; the creatures are SRD 5.1 monsters referenced by id (their
// stat blocks come from the bundled SRD data, CC-BY-4.0, attribution kept in
// the pack manifest). The map is the procedurally generated starter map
// "The King's Road" from the map library.
//
// The pack is built at runtime through the same writer as any exported pack
// and imported through the same validating reader, so the starter exercises
// the whole pipeline. Coordinates are relative to each prefab's anchor on a
// 70 px grid (cell centres at ±35, ±105, ...).

export const STARTER_ID = 'roadside';

const C = 70;
const at = (cx, cy) => ({ x: cx * C, y: cy * C }); // cx/cy in cells from the anchor (x.5 = cell centre)
const goblinTactics = [
  '## Tactics',
  '- The goblins wait behind the log barricade and loose shortbows at the first wagon or rider.',
  '- The bugbear charges from the tents once someone reaches the fire.',
  '- If two goblins fall, the rest scatter into the trees and regroup at night.',
  '',
  '## Treasure',
  '- 23 cp, 9 sp in a greasy pouch; a dented merchant\'s strongbox (empty, but its ledger names the next caravan).',
].join('\n');

const tollNotes = [
  '## The toll',
  'Captain Rusk Harrow asks **5 sp a head, 1 gp a cart** "for upkeep of the King\'s bridge". There is no such tax.',
  '',
  '- A DC 13 Charisma (Persuasion) check halves the toll; DC 18 earns a "pass" token for the return trip.',
  '- The scout hides in the reeds on the far bank and signals with a crow call if the party draws steel.',
  '- The gate is a closed door; the railings stop movement but not arrows.',
].join('\n');

const wolfNotes = [
  '## The den',
  'A hollow under a split boulder, littered with the bones of livestock. The dire wolf leads; the pack circles to flank.',
  '',
  '- A DC 12 Wisdom (Survival) check finds the tracks a mile before the den.',
  '- Throwing meat (rations) gives advantage on Animal Handling to calm the pack for 1 minute.',
].join('\n');

const wagonNotes = [
  '## The bait',
  'Odo Fennick, a wounded spice merchant, waves the party down. His wagon "lost a wheel". It did not: the scouts in the',
  'hedgerow cut the axle and are waiting to see who stops to help.',
  '',
  '- Spilled lamp oil around the wagon is difficult terrain; fire turns it into a 10-foot blaze (2d6 fire).',
  '- Odo knows the scouts work for the toll-bridge gang and will say so for a fair price.',
].join('\n');

/** Pack-shaped items (see pack.js for the shapes). */
export function starterItems() {
  const prefabs = [
    {
      key: 'goblin-camp',
      name: 'Goblin ambush camp',
      folder: 'Roadside Encounters',
      tags: ['goblins', 'forest', 'ambush'],
      notes: 'A barricaded goblin camp beside the road: four goblins, a bugbear, two tents and a campfire. Tokens start on the GM layer.',
      prefab: {
        v: 1,
        cell: C,
        tokens: [
          { k: 'g1', name: 'Goblin 1', color: '#2f6b46', ...at(-1.5, -2.5), size: 1, layer: 'gm', monster: 'goblin' },
          { k: 'g2', name: 'Goblin 2', color: '#2f6b46', ...at(-0.5, -2.5), size: 1, layer: 'gm', monster: 'goblin' },
          { k: 'g3', name: 'Goblin 3', color: '#2f6b46', ...at(0.5, -2.5), size: 1, layer: 'gm', monster: 'goblin' },
          { k: 'g4', name: 'Goblin 4', color: '#2f6b46', ...at(1.5, -2.5), size: 1, layer: 'gm', monster: 'goblin' },
          { k: 'b1', name: 'Bugbear', color: '#6b4a2b', ...at(-1.5, 0.5), size: 1, layer: 'gm', monster: 'bugbear' },
        ],
        walls: [
          // Log barricade: stops movement, not arrows.
          { x1: -2.5 * C, y1: -2 * C, x2: 2.5 * C, y2: -2 * C, t: 'window' },
        ],
        drawings: [
          { kind: 'ellipse', layer: 'map', color: '#d2691e', width: 3, fill: true, pts: [-0.3 * C, -0.3 * C, 0.3 * C, 0.3 * C] },
          { kind: 'rect', layer: 'map', color: '#7a5230', width: 3, fill: true, pts: [-3 * C, 0, -2 * C, 1 * C] },
          { kind: 'rect', layer: 'map', color: '#7a5230', width: 3, fill: true, pts: [2 * C, 0, 3 * C, 1 * C] },
          { kind: 'text', layer: 'gm', color: '#f3d77a', width: 2, pts: [-1.5 * C, 1.6 * C], text: 'Goblin camp', size: 24 },
        ],
        templates: [],
        pins: [{ ...at(0, 1), entry: { title: 'Goblin ambush camp', body: goblinTactics, folder: 'Roadside Encounters', tags: ['encounter'], vis: 'private' } }],
      },
    },
    {
      key: 'toll-bridge',
      name: 'Bandit toll bridge',
      folder: 'Roadside Encounters',
      tags: ['bandits', 'river', 'social'],
      notes: 'A plank bridge over a stream with a gate, a bandit captain demanding a toll, three bandits and a hidden scout.',
      prefab: {
        v: 1,
        cell: C,
        tokens: [
          { k: 'cap', name: 'Captain Rusk Harrow', color: '#1e4f8b', ...at(0.5, -2.5), size: 1, layer: 'tokens', monster: 'bandit-captain' },
          { k: 'b1', name: 'Bandit 1', color: '#1e4f8b', ...at(-0.5, -2.5), size: 1, layer: 'tokens', monster: 'bandit' },
          { k: 'b2', name: 'Bandit 2', color: '#1e4f8b', ...at(-0.5, -3.5), size: 1, layer: 'tokens', monster: 'bandit' },
          { k: 'b3', name: 'Bandit 3', color: '#1e4f8b', ...at(0.5, -3.5), size: 1, layer: 'tokens', monster: 'bandit' },
          { k: 's1', name: 'Reed scout', color: '#3d6b2f', ...at(3.5, 1.5), size: 1, layer: 'gm', hidden: false, monster: 'scout' },
        ],
        walls: [
          { x1: -1 * C, y1: -2 * C, x2: -1 * C, y2: 2 * C, t: 'window' },
          { x1: 1 * C, y1: -2 * C, x2: 1 * C, y2: 2 * C, t: 'window' },
          { x1: -1 * C, y1: -2 * C, x2: 1 * C, y2: -2 * C, t: 'door', s: 'closed' },
        ],
        drawings: [
          { kind: 'rect', layer: 'map', color: '#3b6fa0', width: 2, fill: true, pts: [-4 * C, -2 * C, 4 * C, 2 * C] },
          { kind: 'rect', layer: 'map', color: '#8a6a3f', width: 3, fill: true, pts: [-1 * C, -2 * C, 1 * C, 2 * C] },
        ],
        templates: [],
        pins: [{ ...at(0, -1), entry: { title: 'The toll bridge', body: tollNotes, folder: 'Roadside Encounters', tags: ['encounter', 'social'], vis: 'private' } }],
      },
    },
    {
      key: 'wolf-den',
      name: 'Wolf den',
      folder: 'Roadside Encounters',
      tags: ['wolves', 'beasts', 'wilderness'],
      notes: 'A horseshoe of boulders sheltering three wolves and a dire wolf. Rocks block sight and movement.',
      prefab: {
        v: 1,
        cell: C,
        tokens: [
          { k: 'dw', name: 'Dire wolf', color: '#3b3b3b', ...at(0, -1), size: 2, layer: 'gm', monster: 'dire-wolf' },
          { k: 'w1', name: 'Wolf 1', color: '#5a5f66', ...at(-1.5, 0.5), size: 1, layer: 'gm', monster: 'wolf' },
          { k: 'w2', name: 'Wolf 2', color: '#5a5f66', ...at(1.5, 0.5), size: 1, layer: 'gm', monster: 'wolf' },
          { k: 'w3', name: 'Wolf 3', color: '#5a5f66', ...at(0.5, 1.5), size: 1, layer: 'gm', monster: 'wolf' },
        ],
        walls: [
          { x1: -3 * C, y1: 2 * C, x2: -3 * C, y2: -1 * C, t: 'wall' },
          { x1: -3 * C, y1: -1 * C, x2: -2 * C, y2: -3 * C, t: 'wall' },
          { x1: -2 * C, y1: -3 * C, x2: 2 * C, y2: -3 * C, t: 'wall' },
          { x1: 2 * C, y1: -3 * C, x2: 3 * C, y2: -1 * C, t: 'wall' },
          { x1: 3 * C, y1: -1 * C, x2: 3 * C, y2: 2 * C, t: 'wall' },
        ],
        drawings: [
          { kind: 'line', layer: 'map', color: '#e8dcc0', width: 4, pts: [-1.2 * C, 2.2 * C, -0.6 * C, 2.5 * C] },
          { kind: 'line', layer: 'map', color: '#e8dcc0', width: 4, pts: [0.4 * C, 2.6 * C, 1.1 * C, 2.3 * C] },
          { kind: 'free', layer: 'map', color: '#6b5a44', width: 6, pts: [-2.6 * C, 1.8 * C, -2 * C, 1.4 * C, -1.2 * C, 1.6 * C, -0.4 * C, 1.2 * C] },
        ],
        templates: [],
        pins: [{ ...at(0, 2), entry: { title: 'Wolf den', body: wolfNotes, folder: 'Roadside Encounters', tags: ['encounter'], vis: 'private' } }],
      },
    },
    {
      key: 'wagon',
      name: 'Overturned merchant wagon',
      folder: 'Roadside Encounters',
      tags: ['bait', 'road', 'social'],
      notes: 'A tipped-over wagon, a wounded merchant, spilled lamp oil and two scouts lying in wait.',
      prefab: {
        v: 1,
        cell: C,
        tokens: [
          { k: 'odo', name: 'Odo Fennick', color: '#b8860b', ...at(-0.5, 1.5), size: 1, layer: 'tokens', monster: 'commoner', status: { hp: 1, max: 4, temp: 0, show: 'all', conditions: ['prone'], exhaustion: 1 } },
          { k: 's1', name: 'Hedge scout 1', color: '#3d6b2f', ...at(-3.5, -2.5), size: 1, layer: 'gm', monster: 'scout' },
          { k: 's2', name: 'Hedge scout 2', color: '#3d6b2f', ...at(3.5, -2.5), size: 1, layer: 'gm', monster: 'scout' },
        ],
        walls: [
          { x1: -1.5 * C, y1: -0.5 * C, x2: 1.5 * C, y2: -0.5 * C, t: 'wall' },
          { x1: 1.5 * C, y1: -0.5 * C, x2: 1.5 * C, y2: 0.5 * C, t: 'wall' },
          { x1: 1.5 * C, y1: 0.5 * C, x2: -1.5 * C, y2: 0.5 * C, t: 'wall' },
          { x1: -1.5 * C, y1: 0.5 * C, x2: -1.5 * C, y2: -0.5 * C, t: 'wall' },
        ],
        drawings: [
          { kind: 'rect', layer: 'map', color: '#7a5230', width: 3, fill: true, pts: [-1.5 * C, -0.5 * C, 1.5 * C, 0.5 * C] },
          { kind: 'ellipse', layer: 'map', color: '#3b3b3b', width: 3, fill: false, pts: [-1.4 * C, 0.5 * C, -0.8 * C, 1.1 * C] },
          { kind: 'ellipse', layer: 'map', color: '#3b3b3b', width: 3, fill: false, pts: [0.8 * C, 0.5 * C, 1.4 * C, 1.1 * C] },
        ],
        templates: [{ shape: 'sphere', x: 1 * C, y: 1 * C, angle: 0, size: 10, color: '#4a4030', label: 'Spilled lamp oil' }],
        pins: [{ ...at(0, -1), entry: { title: 'Overturned wagon', body: wagonNotes, folder: 'Roadside Encounters', tags: ['encounter', 'hook'], vis: 'private' } }],
      },
    },
  ];

  const monsters = [
    {
      key: 'bramble-hound',
      name: 'Bramble Hound',
      monster: {
        name: 'Bramble Hound', size: 'Medium', type: 'plant', alignment: 'unaligned', ac: 13, acNote: 'natural armor',
        hitDice: '4d8+4', hp: 22, speed: '40 ft.', abilities: { str: 14, dex: 14, con: 12, int: 3, wis: 12, cha: 5 },
        skills: { Perception: 3, Stealth: 4 }, senses: 'blindsight 30 ft.', languages: '—', cr: '1/2',
        traits: [{ name: 'Hedge Camouflage', text: 'The hound has advantage on Dexterity (Stealth) checks made to hide in undergrowth.' }],
        actions: [{ name: 'Thorned Bite', text: 'Melee Weapon Attack: +4 to hit, reach 5 ft., one target. Hit: 7 (1d10 + 2) piercing damage, and the target\'s speed is reduced by 10 feet until the end of its next turn.' }],
      },
    },
  ];

  const encounters = [
    { key: 'enc-goblins', name: 'Goblin ambush', notes: 'Pairs with the "Goblin ambush camp" prefab.', environment: 'forest', groups: [{ monster: 'goblin', count: 4 }, { monster: 'bugbear', count: 1 }] },
    { key: 'enc-toll', name: 'Bandit toll bridge', notes: 'Pairs with the "Bandit toll bridge" prefab.', environment: 'grassland', groups: [{ monster: 'bandit-captain', count: 1 }, { monster: 'bandit', count: 3 }, { monster: 'scout', count: 1 }] },
    { key: 'enc-wolves', name: 'Wolf pack', notes: 'Pairs with the "Wolf den" prefab.', environment: 'forest', groups: [{ monster: 'dire-wolf', count: 1 }, { monster: 'wolf', count: 3 }] },
    { key: 'enc-hounds', name: 'Bramble hounds in the hedgerow', notes: 'Uses the pack\'s homebrew Bramble Hound.', environment: 'forest', groups: [{ monster: 'pack:bramble-hound', count: 3 }] },
  ];

  const journal = [
    {
      key: 'readme',
      name: 'Roadside Encounters — how to run',
      folder: 'Roadside Encounters',
      tags: ['pack'],
      body: [
        '# Roadside Encounters',
        'Four drop-in encounters for any road trip at levels 1–3, plus the King\'s Road starter map.',
        '',
        '## Using the prefabs',
        '- Open **Prefabs** and pick one: a ghost follows your pointer. **R** turns it 90°, click to place.',
        '- Monsters land on the GM layer with HP and an NPC sheet; reveal them when the ambush springs.',
        '- Each prefab drops a journal pin with tactics and treasure.',
        '',
        '## Suggested order',
        '1. Overturned merchant wagon (bait) — the scouts report to…',
        '2. Bandit toll bridge — whose captain hired…',
        '3. Goblin ambush camp — which drove the…',
        '4. Wolf den — off the road, for a night camp.',
      ].join('\n'),
    },
  ];

  const handouts = [
    {
      key: 'wanted',
      name: 'WANTED: The Toll-Bridge Gang',
      style: 'notice',
      body: 'By order of the Reeve of Ashford:\n\n**50 gold crowns** for the capture of the brigand calling himself "Captain" Rusk Harrow, who takes false tolls at the Millbrook crossing.\n\n10 crowns for each of his band, alive.',
      image: null,
    },
  ];

  const generators = [
    { key: 'fav-merchant', name: 'Odo Fennick (wounded merchant)', recipe: { type: 'npc', seed: 'roadside-odo', opts: {} } },
    { key: 'fav-inn', name: 'Wayside inn on the King\'s Road', recipe: { type: 'tavern', seed: 'roadside-inn', opts: {} } },
  ];

  return { prefabs, monsters, encounters, journal, handouts, generators };
}

export const STARTER_META = Object.freeze({
  id: STARTER_ID,
  title: 'Roadside Encounters',
  version: '1.0.0',
  author: 'The Rollhaven team',
  license: 'CC-BY-4.0',
  attribution: '"Roadside Encounters" by the Rollhaven team, licensed CC BY 4.0. Monster statistics from the SRD 5.1.',
  description: 'Four drop-in road encounters for levels 1–3 (goblin ambush camp, bandit toll bridge, wolf den, overturned merchant wagon) with matching encounters, a homebrew Bramble Hound, GM notes, a wanted poster, two generator favourites and the King\'s Road map.',
  srd: true,
  map: 's_road',
});
