// Where SRD monsters are found, for the random encounter generator (F-016).
// A Rollhaven-curated mapping of SRD monster ids (server/modules/compendium/
// data/srd-monsters.json) to environments; a monster may live in several.
// test/encounter.test.js checks that every id exists in the SRD data.

const list = (s) => Object.freeze(s.trim().split(/\s+/));

export const ENVIRONMENTS = Object.freeze({
  arctic: {
    label: 'Arctic',
    ids: list(`polar-bear winter-wolf frost-giant ice-mephit mammoth remorhaz saber-toothed-tiger wyrmling-white-dragon
      young-white-dragon adult-white-dragon ancient-white-dragon owlbear berserker tribal-warrior giant-owl scout troll wolf dire-wolf`),
  },
  coastal: {
    label: 'Coast',
    ids: list(`sahuagin merfolk giant-crab harpy griffon bandit bandit-captain scout sea-hag adult-bronze-dragon roc giant-eagle
      water-elemental guard veteran berserker giant-toad hunter-shark thug cultist cult-fanatic`),
  },
  desert: {
    label: 'Desert',
    ids: list(`gnoll giant-scorpion giant-hyena hyena lamia mummy wyrmling-blue-dragon young-blue-dragon adult-blue-dragon
      ancient-blue-dragon adult-brass-dragon dust-mephit giant-lizard vulture bandit bandit-captain cult-fanatic cultist purple-worm
      roc earth-elemental giant-wasp swarm-of-insects scout tribal-warrior poisonous-snake giant-poisonous-snake fire-elemental`),
  },
  forest: {
    label: 'Forest',
    ids: list(`wolf dire-wolf worg goblin hobgoblin bugbear owlbear brown-bear black-bear giant-spider ettercap dryad satyr sprite
      treant unicorn centaur werewolf green-hag wyrmling-green-dragon young-green-dragon adult-green-dragon ancient-green-dragon
      blink-dog boar giant-boar panther tiger elk giant-owl giant-wasp swarm-of-insects bandit bandit-captain scout druid orc gnoll
      shambling-mound pseudodragon will-o-wisp badger giant-badger giant-constrictor-snake constrictor-snake`),
  },
  grassland: {
    label: 'Grassland',
    ids: list(`gnoll lion centaur hyena giant-hyena elephant rhinoceros axe-beak wolf worg ankheg bulette griffon hippogriff pegasus
      riding-horse warhorse giant-eagle giant-wasp orc hobgoblin goblin bandit bandit-captain scout tribal-warrior cockatrice gorgon
      chimera vulture`),
  },
  hill: {
    label: 'Hills',
    ids: list(`hill-giant ogre orc goblin hobgoblin bugbear giant-goat giant-eagle griffon hippogriff manticore wyvern werewolf
      berserker bandit bandit-captain scout gnoll ettin troll chimera adult-copper-dragon giant-boar brown-bear wolf dire-wolf worg`),
  },
  mountain: {
    label: 'Mountains',
    ids: list(`stone-giant cloud-giant frost-giant fire-giant ettin roc wyvern manticore griffon giant-eagle giant-goat orc ogre troll
      chimera wyrmling-red-dragon young-red-dragon adult-red-dragon ancient-red-dragon wyrmling-silver-dragon adult-silver-dragon
      gargoyle saber-toothed-tiger berserker air-elemental`),
  },
  swamp: {
    label: 'Swamp',
    ids: list(`lizardfolk crocodile giant-frog giant-toad shambling-mound will-o-wisp wyrmling-black-dragon young-black-dragon
      adult-black-dragon ancient-black-dragon green-hag ghoul ghast troll giant-constrictor-snake constrictor-snake poisonous-snake
      swarm-of-insects stirge hydra giant-centipede zombie ogre-zombie otyugh`),
  },
  underdark: {
    label: 'Underdark',
    ids: list(`drow duergar deep-gnome grimlock darkmantle cloaker chuul gelatinous-cube black-pudding gray-ooze ochre-jelly
      rust-monster roper otyugh gibbering-mouther phase-spider giant-spider purple-worm xorn aboleth giant-fire-beetle
      giant-centipede swarm-of-bats giant-bat earth-elemental shadow minotaur`),
  },
  underwater: {
    label: 'Underwater',
    ids: list(`sahuagin merfolk giant-shark hunter-shark killer-whale giant-octopus sea-hag aboleth water-elemental giant-crab chuul`),
  },
  urban: {
    label: 'Urban',
    ids: list(`guard veteran knight noble spy thug bandit bandit-captain assassin mage archmage priest acolyte cultist cult-fanatic
      commoner gladiator wererat doppelganger vampire vampire-spawn rakshasa succubus-incubus imp quasit mastiff giant-rat rat
      swarm-of-rats ghoul ghost shadow mimic gargoyle animated-armor invisible-stalker kobold`),
  },
  dungeon: {
    label: 'Dungeon & crypt',
    ids: list(`skeleton zombie ghoul ghast mummy wight wraith specter shadow banshee ghost gelatinous-cube mimic animated-armor
      flesh-golem clay-golem stone-golem iron-golem rust-monster kobold goblin hobgoblin bugbear orc ogre minotaur basilisk medusa
      gargoyle otyugh cultist cult-fanatic mage lich vampire-spawn giant-rat swarm-of-rats giant-spider ochre-jelly gray-ooze
      black-pudding darkmantle imp quasit dretch lemure barbed-devil bearded-devil hell-hound troll death-dog gibbering-mouther
      roper xorn wererat`),
  },
  planar: {
    label: 'Planes & hells',
    ids: list(`balor pit-fiend vrock hezrou barbed-devil bearded-devil dretch lemure imp quasit succubus-incubus nightmare night-hag
      hell-hound azer salamander fire-elemental air-elemental earth-elemental water-elemental magma-mephit ice-mephit dust-mephit
      invisible-stalker xorn rakshasa blink-dog`),
  },
});

/** [{ id, label }] for the client's select. */
export const environmentList = () => Object.entries(ENVIRONMENTS).map(([id, e]) => ({ id, label: e.label }));
