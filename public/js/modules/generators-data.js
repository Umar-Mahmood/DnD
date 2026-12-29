// Original tables for the GM generators (F-048): names, people, places,
// rumours, dungeon dressing, weather, hooks, gems, art objects and trinkets.
// Written for Rollhaven; no text here comes from a published book. Rules data
// (equipment prices, magic items) lives in generators-srd.js (SRD 5.1, CC BY 4.0).
//
// Table entries are plain values (weight 1) or `w(weight, value)`.

import { w } from './generators-engine.js';

// ------------------------------------------------------------------ names
//
// Each culture builds given names from syllables: start + (maybe a middle) +
// an ending for the chosen gender, and family names from its own parts.

export const CULTURES = {
  northern: {
    label: 'Northern human',
    start: ['Bjar', 'Hal', 'Ing', 'Thor', 'Sig', 'Ulf', 'Ey', 'Grim', 'Ast', 'Rag', 'Kol', 'Ves', 'Brin', 'Har', 'Skal', 'Tov', 'Yr', 'Dag'],
    mid: ['', '', '', 'n', 'r', 'v', 'gr', 'mun'],
    end: { f: ['a', 'hild', 'run', 'dis', 'vor', 'ny', 'frid', 'veig'], m: ['ulf', 'ar', 'ir', 'mund', 'olf', 'bjorn', 'stan', 'ket'], n: ['e', 'en', 'ri', 'ske'] },
    family: (rng, given) => rng.pick([`${rng.pick(['Hald', 'Grim', 'Ulf', 'Kol', 'Sig', 'Tor'])}${rng.pick(['sen', 'sdatter', 'dottir', 'son'])}`, `${rng.pick(['Frost', 'Iron', 'Raven', 'Storm', 'Cold', 'Wolf', 'Ash'])}${rng.pick(['beard', 'mantle', 'water', 'helm', 'fell', 'shield'])}`, `of ${given.slice(0, 3)}vik`]),
  },
  coastal: {
    label: 'Coastal human',
    start: ['Mar', 'Lis', 'Cor', 'Ves', 'Ana', 'Tel', 'Dor', 'Sel', 'Ren', 'Cal', 'Oria', 'Bel', 'Ner', 'Pell', 'Sav', 'Ilo'],
    mid: ['', '', 'en', 'iv', 'or', 'an', 'el'],
    end: { f: ['a', 'ina', 'ette', 'elle', 'ara', 'isse', 'ia'], m: ['o', 'an', 'ius', 'en', 'eo', 'ard', 'ic'], n: ['i', 'ey', 'is', 'en'] },
    family: (rng) => `${rng.pick(['Brack', 'Salt', 'Gull', 'Tide', 'Pearl', 'Reef', 'Harbor', 'Kelp', 'Shell', 'Wave'])}${rng.pick(['water', 'wright', 'mere', 'sworth', 'ley', 'by', 'combe', 'well'])}`,
  },
  steppe: {
    label: 'Steppe human',
    start: ['Ar', 'Bat', 'Ch', 'Ere', 'Gan', 'Khu', 'Mun', 'Od', 'Tem', 'Sar', 'Ulan', 'Yes', 'Bor', 'Dash', 'Tug'],
    mid: ['', 'ul', 'an', 'ar', 'ek', 'ug'],
    end: { f: ['ai', 'ma', 'gul', 'tsetseg', 'aya', 'ene'], m: ['bek', 'tai', 'khan', 'gar', 'ur', 'dash'], n: ['ei', 'un', 'as'] },
    family: (rng) => `of the ${rng.pick(['Red', 'Long', 'Silver', 'Nine', 'Grey', 'Swift', 'High', 'Broken'])} ${rng.pick(['Grass', 'Horse', 'Sky', 'River', 'Hawk', 'Wind', 'Tent', 'Spear'])}`,
  },
  imperial: {
    label: 'Imperial human',
    start: ['Aur', 'Cass', 'Dec', 'Fab', 'Luc', 'Oct', 'Sev', 'Val', 'Tib', 'Cor', 'Prisc', 'Hon', 'Max', 'Quin', 'Ver'],
    mid: ['', '', 'el', 'in', 'ian', 'ent'],
    end: { f: ['a', 'ia', 'illa', 'ina', 'ella'], m: ['us', 'ius', 'o', 'ian', 'ix'], n: ['is', 'e', 'um'] },
    family: (rng) => `${rng.pick(['Var', 'Corv', 'Aquil', 'Sever', 'Drus', 'Marc', 'Petr', 'Calv', 'Ostr'])}${rng.pick(['ianus', 'ellus', 'inus', 'onis', 'atius', 'ens'])}`,
  },
  elven: {
    label: 'Elven',
    start: ['Ae', 'Ela', 'Fae', 'Ith', 'Lae', 'Mir', 'Syl', 'Tha', 'Vae', 'Ari', 'Cae', 'Nim', 'Quel', 'Rhi', 'Ylla', 'Eru'],
    mid: ['', 'la', 'ri', 'nae', 'thi', 'ven', 'lor', 'sa'],
    end: { f: ['wen', 'iel', 'eth', 'ra', 'lia', 'sse', 'nya'], m: ['las', 'ion', 'dor', 'ran', 'thas', 'vir', 'nor'], n: ['ae', 'il', 'ys', 'en'] },
    family: (rng) => `${rng.pick(['Moon', 'Star', 'Dawn', 'Silver', 'Leaf', 'Mist', 'Willow', 'Night', 'Amber'])}${rng.pick(['whisper', 'bough', 'song', 'glade', 'brook', 'veil', 'thorn', 'petal'])}`,
  },
  dwarven: {
    label: 'Dwarven',
    start: ['Bal', 'Dor', 'Gor', 'Kha', 'Mor', 'Thra', 'Bru', 'Dur', 'Fal', 'Grun', 'Hed', 'Orsk', 'Rur', 'Tor', 'Vond'],
    mid: ['', '', 'ga', 'in', 'dra', 'ur'],
    end: { f: ['a', 'hild', 'dis', 'ra', 'vi', 'gret', 'dred'], m: ['in', 'ak', 'um', 'rim', 'grim', 'dok', 'nar'], n: ['i', 'ek', 'ur'] },
    family: (rng) => `${rng.pick(['Stone', 'Anvil', 'Coal', 'Deep', 'Granite', 'Hammer', 'Iron', 'Copper', 'Flint', 'Gold'])}${rng.pick(['fist', 'beard', 'delver', 'brow', 'mantle', 'forge', 'vein', 'shoulder', 'hewer'])}`,
  },
  halfling: {
    label: 'Halfling',
    start: ['Bel', 'Cor', 'Del', 'Fen', 'Lil', 'Mer', 'Pip', 'Ros', 'Tam', 'Wil', 'Bram', 'Cal', 'Hob', 'Nel', 'Sam'],
    mid: ['', '', 'a', 'o', 'i'],
    end: { f: ['la', 'sie', 'wyn', 'bel', 'ly', 'na', 'ra'], m: ['o', 'by', 'ric', 'well', 'kin', 'ton', 'wise'], n: ['y', 'i', 'en'] },
    family: (rng) => `${rng.pick(['Under', 'Green', 'Honey', 'Tall', 'Thistle', 'Apple', 'Barley', 'Warm', 'Good', 'Little'])}${rng.pick(['bough', 'hill', 'foot', 'bottle', 'meadow', 'barrel', 'hearth', 'brook', 'leaf'])}`,
  },
  gnomish: {
    label: 'Gnomish',
    start: ['Bim', 'Fon', 'Gim', 'Nim', 'Orr', 'Pock', 'Quil', 'Tink', 'Wren', 'Zan', 'Dab', 'Fizz', 'Lop', 'Murn', 'Sni'],
    mid: ['', 'ble', 'bi', 'wick', 'ri', 'nob'],
    end: { f: ['ella', 'ina', 'wyn', 'ra', 'ipa', 'si'], m: ['o', 'bert', 'ble', 'ock', 'ix', 'wick'], n: ['y', 'le', 'it'] },
    family: (rng) => `${rng.pick(['Cog', 'Spark', 'Gear', 'Tumble', 'Whistle', 'Copper', 'Puzzle', 'Fidget', 'Brass'])}${rng.pick(['sprocket', 'kettle', 'bottom', 'spindle', 'wobble', 'tock', 'nose', 'pocket'])}`,
  },
  orcish: {
    label: 'Orcish',
    start: ['Gru', 'Mog', 'Ush', 'Kra', 'Dur', 'Gash', 'Hol', 'Ork', 'Shag', 'Thok', 'Vol', 'Yag', 'Brak', 'Zug'],
    mid: ['', '', 'ra', 'ga', 'ur'],
    end: { f: ['a', 'ka', 'ra', 'sha', 'gra', 'uth'], m: ['ash', 'ok', 'gul', 'rak', 'thar', 'nuk'], n: ['ug', 'ez', 'og'] },
    family: (rng) => `the ${rng.pick(['Unbowed', 'Tusk-Breaker', 'Red-Hand', 'Far-Walker', 'Bone-Singer', 'Twice-Scarred', 'Ash-Eater', 'Stormborn'])}`,
  },
  draconic: {
    label: 'Draconic',
    start: ['Arj', 'Bal', 'Dra', 'Ghe', 'Kri', 'Med', 'Nal', 'Rha', 'Sor', 'Tor', 'Vys', 'Zor', 'Hesk', 'Ixa'],
    mid: ['', 'a', 'ix', 'ur', 'esh', 'ath'],
    end: { f: ['ra', 'ith', 'ssa', 'ys', 'ka', 'nyx'], m: ['ax', 'arr', 'ion', 'esh', 'ath', 'oth'], n: ['ix', 'ys', 'un'] },
    family: (rng) => `${rng.pick(['Kerr', 'Myas', 'Delm', 'Vrat', 'Ophin', 'Turn', 'Yarj', 'Fenk', 'Shem'])}${rng.pick(['hylon', 'tharix', 'irev', 'enthal', 'uroth', 'asar', 'okkan'])}`,
  },
  infernal: {
    label: 'Infernal',
    start: ['Ak', 'Bar', 'Dam', 'Ek', 'Kal', 'Lev', 'Mor', 'Nem', 'Riv', 'Sky', 'Zel', 'Car', 'Ias', 'Vel'],
    mid: ['', 'a', 'eth', 'ir', 'ak'],
    end: { f: ['ia', 'eth', 'ys', 'ra', 'zza', 'ith'], m: ['os', 'akar', 'ius', 'mon', 'eth', 'ar'], n: ['is', 'ex', 'yr'] },
    family: (rng) => rng.pick(['', '', `called ${rng.pick(['Ember', 'Mercy', 'Riddle', 'Lament', 'Vigil', 'Ruin', 'Solace', 'Wander', 'Thrice'])}`]),
  },
};

export const ANCESTRIES = {
  human: { label: 'Human', cultures: ['northern', 'coastal', 'steppe', 'imperial'], age: [16, 70] },
  elf: { label: 'Elf', cultures: ['elven'], age: [90, 650] },
  dwarf: { label: 'Dwarf', cultures: ['dwarven'], age: [40, 320] },
  halfling: { label: 'Halfling', cultures: ['halfling'], age: [20, 140] },
  gnome: { label: 'Gnome', cultures: ['gnomish'], age: [30, 400] },
  'half-elf': { label: 'Half-elf', cultures: ['elven', 'coastal', 'imperial'], age: [18, 160] },
  'half-orc': { label: 'Half-orc', cultures: ['orcish', 'northern', 'steppe'], age: [14, 65] },
  dragonborn: { label: 'Dragonborn', cultures: ['draconic'], age: [15, 75] },
  tiefling: { label: 'Tiefling', cultures: ['infernal', 'imperial', 'coastal'], age: [16, 90] },
};
export const ANCESTRY_WEIGHTS = [w(30, 'human'), w(8, 'elf'), w(9, 'dwarf'), w(9, 'halfling'), w(5, 'gnome'), w(6, 'half-elf'), w(5, 'half-orc'), w(4, 'dragonborn'), w(4, 'tiefling')];

export const ROLES = {
  commoner: ['farmhand', 'washer', 'carter', 'goatherd', 'lamplighter', 'ferry hand', 'rat-catcher', 'mill worker', 'gravedigger', 'chimney sweep'],
  merchant: ['spice trader', 'pawnbroker', 'wool merchant', 'moneylender', 'caravan master', 'street vendor', 'fence for "lost" goods', 'wine importer'],
  artisan: ['blacksmith', 'cobbler', 'glassblower', 'bookbinder', 'candlemaker', 'tanner', 'jeweler', 'shipwright', 'potter', 'cartographer'],
  noble: ['minor baron', 'disinherited heir', 'court poet', 'tax assessor', 'retired magistrate', "duke's cousin", 'dowager', 'envoy'],
  guard: ['gate sergeant', 'night watch', 'bridge toll keeper', 'caravan guard', 'temple warden', 'jailer', 'bounty hunter', 'mercenary captain'],
  priest: ['village priest', 'wandering friar', 'shrine keeper', 'temple acolyte', 'oracle', 'hermit', 'exorcist', 'funeral singer'],
  scholar: ['sage', "apothecary's apprentice", 'archivist', 'astronomer', 'tutor', 'herbalist', 'alchemist', 'failed wizard'],
  criminal: ['pickpocket', 'smuggler', 'forger', 'cat burglar', 'cutpurse turned informant', 'card sharp', 'grave robber', 'loan enforcer'],
  adventurer: ['retired sellsword', 'monster hunter', 'treasure seeker', 'disgraced knight', 'ranger scout', 'dungeon guide', 'relic hunter'],
  entertainer: ['minstrel', 'juggler', 'puppeteer', 'fortune teller', 'acrobat', 'storyteller', 'dancer', 'masked actor'],
};

// ------------------------------------------------------------------ people

export const APPEARANCE = {
  build: ['wiry', 'stocky', 'tall and stooped', 'broad-shouldered', 'slight', 'heavyset', 'lanky', 'compact and muscular', 'willowy', 'round-faced', 'gaunt', 'barrel-chested'],
  hair: ['close-cropped grey hair', 'a braided red mane', 'a shaved head', 'oil-black curls', 'thinning sandy hair', 'a silver topknot', 'wild salt-and-pepper hair', 'long hair tied with twine', 'dyed blue streaks', 'a neat chestnut bob', 'no hair at all, and an inked scalp', 'a single long braid'],
  clothes: ['a patched travelling coat', 'spotless, starched linens', 'a leather apron with many pockets', 'faded noble finery', 'a fur-trimmed cloak', 'clothes two sizes too big', 'a bright scarf against drab wool', 'mud-splattered boots and a good hat', 'robes stitched with tiny charms', 'a soldier\'s old jacket, insignia removed'],
};
export const FEATURES = [
  'a crooked nose, broken more than once', 'mismatched eyes, one green and one brown', 'a burn scar across one hand', 'ink-stained fingers', 'a missing front tooth', 'a constant faint smell of smoke',
  'a tattoo of a ship on the neck', 'heavy rings on every finger', 'an elaborate, waxed moustache', 'freckles everywhere', 'a wooden leg carved with runes', 'eyes that never quite settle',
  'a laugh too loud for the room', 'a pet mouse in a breast pocket', 'perfect posture, even when slumped in a chair', 'a voice hoarse from shouting', 'an old arrow scar on the cheek',
  'one ear notched like a bitten coin', 'calloused, enormous hands', 'a faded wedding ribbon around the wrist', 'spectacles mended with wire', 'nails painted gold',
];
export const TRAITS = [
  'Treats every stranger like a long-lost cousin.', 'Counts things under their breath when nervous.', 'Cannot resist correcting other people\'s facts.', 'Gives everyone a nickname within a minute.',
  'Speaks in proverbs, and gets half of them wrong.', 'Answers questions with questions.', 'Is fearless about everything except birds.', 'Laughs at their own jokes before the punchline.',
  'Keeps meticulous notes on everyone they meet.', 'Hums old war songs while working.', 'Is suspicious of anyone who smiles too much.', 'Collects small souvenirs from every conversation.',
  'Never sits with their back to a door.', 'Overshares about their family, at length.', 'Is unfailingly polite, even while threatening you.', 'Makes decisions by flipping a lucky coin.',
  'Is quick to anger and quicker to apologise.', 'Brags constantly about a cousin who is "a famous adventurer".', 'Remembers every debt, owed or owing.', 'Talks to their tools as if they were people.',
];
export const IDEALS = [
  'Fairness: everyone deserves a fair deal, even goblins.', 'Tradition: the old ways kept us alive; they will again.', 'Freedom: no chain, law or vow should bind a soul forever.', 'Greed: coin is the only honest god.',
  'Community: the village comes before any one person.', 'Knowledge: every secret wants to be known.', 'Redemption: anyone can turn their life around; I did.', 'Power: the strong decide, so be strong.',
  'Charity: what I have, I share.', 'Honour: my word is worth more than my life.', 'Beauty: the world needs more lovely things in it.', 'Survival: whatever it takes to see tomorrow.',
  'Faith: the gods have a plan, even for this.', 'Ambition: I will be remembered.', 'Loyalty: friends first, then family, then everyone else.', 'Change: whatever is, could be better.',
];
export const BONDS = [
  'Protects a younger sibling who is mixed up with the wrong crowd.', 'Owes their life to a stranger they hope to repay.', 'Is saving every coin to buy back the family farm.', 'Keeps a promise to a dying friend, whatever it costs.',
  'Loves someone who does not know they exist.', 'Guards a sealed letter they were told never to open.', 'Is devoted to the shrine of a forgotten saint.', 'Still searches for a child lost in a flood years ago.',
  'Swore vengeance on the bandit who burned their workshop.', 'Owes a dangerous favour to the local thieves.', 'Would die for the town\'s ramshackle militia.', 'Keeps their mentor\'s broken tools as a sacred trust.',
  'Is bound by contract to a mysterious patron.', 'Cares for an old warhorse no one else wants.', 'Writes weekly letters to a pen-friend they have never met.', 'Is trying to rebuild a ruined bridge, stone by stone.',
];
export const FLAWS = [
  'Cannot keep a secret if a drink is involved.', 'Gambles away anything not nailed down.', 'Lies about small things for no reason at all.', 'Is terrified of the dark and will not admit it.',
  'Holds grudges for decades.', 'Trusts anyone wearing a uniform.', 'Takes credit for other people\'s work.', 'Is too proud to ask for help, ever.',
  'Steals trinkets compulsively.', 'Panics when plans change.', 'Is hopelessly bad with money.', 'Believes every rumour they hear.',
  'Insults people without noticing.', 'Will betray anyone for the right price, and knows it.', 'Avoids conflict until it explodes.', 'Is convinced they are cursed.',
];
export const VOICES = [
  'deep, slow and gravelly', 'high and quick, words tumbling over each other', 'a soft whisper that makes people lean in', 'booming, as if addressing a crowd', 'a sing-song lilt',
  'clipped and precise, like a clerk', 'warm and raspy, a pipe-smoker\'s voice', 'nasal, with a long drawn "well…"', 'flat and expressionless', 'breathless, always slightly excited',
  'a thick rural drawl', 'an affected courtly accent that slips when angry', 'stuttering when they lie', 'a chuckle at the end of every sentence',
];
export const MANNERISMS = [
  'taps the table twice before speaking', 'twirls a coin across their knuckles', 'never makes eye contact', 'stands far too close', 'cracks their knuckles', 'refers to themself in the third person',
  'sniffs the air when thinking', 'scratches an old scar', 'chews a stick of liquorice root', 'polishes the same mug endlessly', 'ends deals with an elaborate handshake', 'quotes an imaginary book',
  'squints at people as if reading small print', 'repeats the last word you said', 'fidgets with a ring', 'bows slightly to everyone, even children',
];
export const MOTIVES = [
  'wants to leave this town before winter', 'needs a cure for a sick parent', 'is looking for muscle for a job they won\'t describe', 'wants to impress a rival guild', 'hopes to be hired by the party',
  'needs a message carried through dangerous country', 'wants revenge, quietly', 'is trying to sell a map that may be fake', 'wants to know who the party really are', 'is hiding from a debt collector',
  'is recruiting for a cause', 'wants an item the party is carrying', 'needs witnesses for a contract', 'simply wants someone to listen to their story', 'wants to find out what happened in the old mine',
];
export const SECRETS = [
  'is an informant for the local baron', 'faked their own death once already', 'is the true heir to a ruined house', 'keeps a stolen relic under the floorboards', 'is being blackmailed by a priest',
  'can speak with the dead, a little', 'started the fire everyone blames on bandits', 'is a spy for a rival town', 'owes money to a hag', 'has a twin nobody knows about', 'is slowly turning into something else',
  'was once a member of the cult that is back in town', 'has a price on their head two kingdoms away', 'buried a body in the orchard last spring', 'is secretly very rich', 'can\'t read, and hides it well',
  'is a retired assassin', 'has been dreaming of the party for weeks', 'sold the town\'s well water rights to a stranger', 'is in love with the person they claim to hate',
];
export const ALIGNMENT_LEAN = [w(3, 'lawful good'), w(4, 'neutral good'), w(2, 'chaotic good'), w(3, 'lawful neutral'), w(6, 'neutral'), w(3, 'chaotic neutral'), w(2, 'lawful evil'), w(1, 'neutral evil'), w(1, 'chaotic evil')];

// ------------------------------------------------------------------ places & wild names

export const PLACE = {
  townStart: ['Ash', 'Bram', 'Cold', 'Dun', 'Elder', 'Fair', 'Gray', 'Hollow', 'Iron', 'Kings', 'Lark', 'Marsh', 'North', 'Oak', 'Pike', 'Raven', 'Salt', 'Thorn', 'Wy', 'Yew', 'Copper', 'Willow', 'Stag', 'Briar', 'Mill'],
  townEnd: ['ford', 'by', 'ham', 'wick', 'stead', 'mere', 'bridge', 'dale', 'hollow', 'gate', 'moor', 'well', 'crest', 'march', 'haven', 'field', 'fall', 'wood', 'ton', 'barrow'],
  townPattern: [w(5, '{townStart}{townEnd}'), w(2, '{townStart}{townEnd}-on-{river}'), w(2, 'Upper {townStart}{townEnd}'), w(1, '{townStart}{townEnd} Cross'), w(2, "{saint}'s {townEnd2}")],
  townEnd2: ['Rest', 'Crossing', 'Well', 'Landing', 'Hope', 'Folly', 'Watch'],
  saint: ['Saint Orrin', 'Saint Velda', 'Old Tam', 'Mother Ilse', 'Brother Cade', 'the Widow', 'Merrow'],
  river: ['Wend', 'Silt', 'Tarrow', 'Lume', 'Glass', 'Hask', 'Brine', 'Ember'],
  region: ['the {adj} {land}', '{townStart}{townEnd} {land2}', 'the {land} of {saint}'],
  adj: ['Weeping', 'Sunken', 'Shattered', 'Golden', 'Whispering', 'Bleak', 'Endless', 'Drowned', 'Thousand', 'Gloaming', 'Sleeping', 'Red'],
  land: ['Moors', 'Reach', 'Fens', 'Barrens', 'Teeth', 'Wilds', 'Downs', 'Wastes', 'Hills', 'Shore'],
  land2: ['Vale', 'Forest', 'Marches', 'Heath', 'Highlands', 'Basin'],
};
export const SHIP = {
  pattern: [w(5, 'The {shipAdj} {shipNoun}'), w(3, "{shipOwner}'s {shipNoun}"), w(2, 'The {shipNoun} of {shipPlace}'), w(2, '{shipVirtue}'), w(1, 'The {shipAdj} {shipVirtue}')],
  shipAdj: ['Restless', 'Salt-Crowned', 'Laughing', 'Drowned', 'Second', 'Wandering', 'Crimson', 'Patient', 'Brazen', 'Last', 'Silver', 'Stubborn', 'Midnight', 'Unlucky', 'Gilded'],
  shipNoun: ['Gull', 'Widow', 'Kraken', 'Promise', 'Wager', 'Lantern', 'Maiden', 'Serpent', 'Albatross', 'Tide', 'Heron', 'Comet', 'Anchor', 'Mermaid', 'Lark'],
  shipOwner: ['Captain Merrow', 'Old Sal', 'Bessa', 'the Duke', 'Grandmother Ox', 'Tamsin', 'One-Eye Kell'],
  shipPlace: ['the Deep', 'Brinehold', 'the Western Sea', 'Lost Harbor', 'the Glass Coast'],
  shipVirtue: ['Fortitude', 'Perseverance', 'Mercy', 'Fair Winds', 'Good Fortune', 'Steadfast', 'Defiance', 'Homecoming'],
};
export const TAVERN = {
  pattern: [w(6, 'The {tavAdj} {tavNoun}'), w(3, 'The {tavNoun} & {tavNoun2}'), w(2, "{tavOwner}'s {tavPlace}"), w(1, 'The {tavNoun} at {townStart}{townEnd}'), w(1, 'The {count} {tavPlural}')],
  tavAdj: ['Prancing', 'Rusty', 'Drunken', 'Sleeping', 'Gilded', 'Laughing', 'One-Eyed', 'Wandering', 'Crooked', 'Merry', 'Leaky', 'Howling', 'Golden', 'Jolly', 'Painted', 'Hungry', 'Muddy', 'Velvet'],
  tavNoun: ['Pony', 'Flagon', 'Griffon', 'Badger', 'Goose', 'Kettle', 'Anvil', 'Lantern', 'Dragon', 'Boar', 'Mermaid', 'Barrel', 'Owl', 'Hound', 'Cauldron', 'Stag', 'Wheel', 'Toad'],
  tavNoun2: ['Thistle', 'Tankard', 'Rose', 'Crown', 'Hammer', 'Moon', 'Horn', 'Ladle', 'Key', 'Fiddle'],
  tavOwner: ['Morwen', 'Old Bert', 'Tilly', 'Garrick', 'the Widow Pell', 'Mother Hask', 'Big Ulf'],
  tavPlace: ['Rest', 'Taphouse', 'Alehouse', 'Hearth', 'Table', 'Refuge', 'Cellar'],
  count: ['Three', 'Seven', 'Nine', 'Two', 'Thirteen'],
  tavPlural: ['Ravens', 'Barrels', 'Sisters', 'Bells', 'Candles', 'Crowns', 'Foxes'],
};
export const SHOP_NAME = {
  pattern: [w(4, "{shopOwner}'s {shopWord}"), w(3, 'The {shopAdj} {shopThing}'), w(2, '{shopThing} & {shopThing2}'), w(1, '{shopOwner} and Daughters')],
  shopOwner: ['Holt', 'Brindle', 'Maera', 'Fenwick', 'Odo', 'Rusk', 'Tamsin', 'Varga', 'Pim', 'Ostrand'],
  shopWord: ['Goods', 'Emporium', 'Sundries', 'Supply', 'Wares', 'Workshop', 'Trading Post'],
  shopAdj: ['Honest', 'Copper', 'Busy', 'Lucky', 'Crooked', 'Polished', 'Dusty', 'Clever'],
  shopThing: ['Anvil', 'Scale', 'Lantern', 'Needle', 'Hammer', 'Bottle', 'Satchel', 'Quill', 'Coin'],
  shopThing2: ['Thread', 'Tongs', 'Flask', 'Rope', 'Lock', 'Kettle', 'Bellows'],
};

// ------------------------------------------------------------------ taverns

export const TAVERN_QUALITY = {
  poor: { label: 'Poor', meal: 'poor', inn: 'poor' },
  modest: { label: 'Modest', meal: 'modest', inn: 'modest' },
  comfortable: { label: 'Comfortable', meal: 'comfortable', inn: 'comfortable' },
  wealthy: { label: 'Wealthy', meal: 'wealthy', inn: 'wealthy' },
};
export const TAVERN_FEATURES = [
  'A huge hearth with a spit that turns itself, if you ask nicely.', 'Rafters hung with the antlers of a beast nobody can name.', 'A stage with a curtain made from an old sail.',
  'Booths separated by heavy velvet curtains, for discreet business.', 'A dartboard pinned with notes, bounties and lost-pet posters.', 'A sleepy wolfhound that takes up half the floor.',
  'Every chair is different; regulars defend "their" chair fiercely.', 'A wall of carved mugs belonging to the regulars, one smashed for each who died.', 'A trapdoor behind the bar that is always locked.',
  'Windows of old coloured glass salvaged from a ruined chapel.', 'A rule board: "No spells. No duels. No singing before sundown."', 'A dragon skull above the bar, said to be a fake.',
  'The floor tilts noticeably to one side.', 'A tiny indoor garden of herbs the cook guards jealously.', 'A battered map of the region with pins marking monster sightings.',
];
export const DISHES = {
  poor: ['thin barley gruel', 'yesterday\'s bread with drippings', 'turnip and onion stew', 'boiled eggs and salt', 'cabbage soup "with meat" (debatable)', 'fried river fish, mostly bones', 'pease porridge'],
  modest: ['mutton and leek pie', 'roast chicken with root vegetables', 'cheese, pickles and a heel of rye', 'smoked eel on toast', 'sausages with mustard and mash', 'mushroom and barley stew', 'trout fried in butter'],
  comfortable: ['venison in red wine', 'honey-glazed ham with apples', 'crab and fennel soup', 'stuffed pheasant', 'lamb shank with rosemary', 'spiced pork dumplings', 'baked pike with herbs'],
  wealthy: ['swan roasted in its feathers', 'oysters on ice from the coast', 'saffron rice with quail', 'a seven-cheese platter', 'stag heart with blackberry sauce', 'candied pears in brandy', 'peppered beef with truffle gravy'],
};
export const DRINKS = [
  ['house ale', 'aleMug'], ['dark stout', 'aleMug'], ['common wine (pitcher)', 'wineCommon'], ['cider, cloudy', 'aleMug'], ['mead, spiced', 'aleMugX2'], ['"Dragon\'s Breath" pepper whiskey', 'shotStrong'], ['goat\'s milk, warm', 'aleMugHalf'], ['herbal tea', 'aleMugHalf'],
];
export const PATRONS = [
  'a dwarf arm-wrestling all comers for silver', 'two farmers arguing about a cow that "talked"', 'a hooded figure who pays for everyone\'s drinks and says nothing', 'a bard trying (and failing) to finish a ballad about the party',
  'off-duty guards complaining about the new captain', 'a nervous merchant who keeps checking the door', 'a gnome selling "genuine" dragon scales', 'an old soldier who claims to have seen the last war start',
  'a noble slumming it, badly disguised', 'a halfling family celebrating a birthday loudly', 'a tired priest drinking alone', 'a pair of rival adventurers comparing scars', 'a card game with suspiciously high stakes',
  'a caravan crew waiting out the weather', 'a young runaway trying to look older', 'a tax collector everyone is ignoring', 'a scholar sketching the patrons', 'a fisherman with an enormous, unbelievable story',
];
export const RUMOR = {
  pattern: [
    'They say {rumorWho} {rumorDid} near {rumorWhere}.', 'Heard {rumorWho} is paying good coin for {rumorThing}.', 'Nobody goes near {rumorWhere} since {rumorEvent}.',
    'My cousin swears {rumorEvent}, and the {rumorAuth} are keeping it quiet.', 'Something has been {rumorVerb} the {rumorVictim} out by {rumorWhere}.', 'Whoever brings {rumorThing} back from {rumorWhere} gets a reward from {rumorWho}.',
  ],
  rumorWho: ['the old miller', 'the baron\'s steward', 'a one-handed priest', 'the twins from the docks', 'a travelling alchemist', 'the guild of lamplighters', 'the reclusive widow on the hill', 'a masked stranger'],
  rumorDid: ['dug up something glowing', 'was seen talking to a crow', 'came back from the dead', 'bought the whole harvest in gold', 'went missing for three days', 'hired a band of mercenaries'],
  rumorWhere: ['the abandoned mine', 'the chapel crypt', 'the drowned crossroads', 'the old watchtower', 'the standing stones', 'the sewers under the market', 'the island in the lake'],
  rumorThing: ['a silver key', 'a missing ledger', 'the bones of a saint', 'a map drawn on skin', 'a sealed iron box', 'a strange black egg', 'a portrait of the old lord'],
  rumorEvent: ['the lights started', 'the bell rang by itself', 'the shepherd vanished', 'the well water turned red', 'the wolves stopped howling', 'the dead knight walked'],
  rumorAuth: ['guards', 'priests', 'merchants\' guild', 'town council'],
  rumorVerb: ['killing', 'stealing', 'marking', 'leading away', 'frightening'],
  rumorVictim: ['sheep', 'chickens', 'children\'s dogs', 'travellers\' horses', 'night fishermen'],
};
export const TAVERN_TROUBLE = [
  'A brawl is one insult away.', 'The cook has quit mid-shift and dinner is in chaos.', 'A drunk patron challenges the strongest-looking hero to a contest.', 'Someone has been poisoned, mildly; everyone blames the stew.',
  'A courier bursts in looking for "the heroes".', 'The owner is quietly trying to sell the place.', 'A lost wallet full of strange coins is found under a table.', 'All is calm, suspiciously calm.',
];

// ------------------------------------------------------------------ shops

export const SHOP_QUIRKS = [
  'Prices go up 10% if you haggle and fail.', 'Everything sold comes wrapped in last week\'s broadsheets.', 'The owner insists on a firm handshake to seal any deal.', 'Pays 10% more for monster parts, no questions asked.',
  'Half the stock is in a back room "for good customers".', 'A shop cat sleeps on whatever you want to buy.', 'Will trade for stories instead of coin, once.', 'Keeps a ledger of grudges against other shops.',
  'Offers a "lifetime guarantee" (the owner is very old).', 'Closed on rest days, open "by knocking" otherwise.', 'An apprentice keeps getting the prices wrong, in your favour.', 'Takes foreign coin at a terrible rate.',
];

// ------------------------------------------------------------------ treasure (original values & names)

export const GEMS = {
  10: ['banded agate', 'blue quartz chip', 'hematite bead', 'lapis fragment', 'polished obsidian', 'tiger-eye pebble', 'moss agate', 'malachite chip'],
  50: ['bloodstone', 'carnelian', 'chalcedony', 'citrine', 'jasper', 'moonstone', 'onyx', 'rose quartz', 'zircon'],
  100: ['amber', 'amethyst', 'coral branch', 'garnet', 'jade', 'jet', 'pearl', 'spinel', 'tourmaline'],
  500: ['alexandrite', 'aquamarine', 'black pearl', 'blue spinel', 'golden topaz', 'peridot'],
  1000: ['black opal', 'blue sapphire', 'emerald', 'fire opal', 'star ruby', 'yellow sapphire'],
  5000: ['black sapphire', 'flawless diamond', 'jacinth', 'flawless ruby'],
};
export const ART = {
  25: ['a carved bone die set', 'a copper bracelet with a cat motif', 'a small painted icon of a harvest saint', 'an embroidered silk handkerchief', 'a pewter tankard with a hunting scene', 'a cloth doll with pearl-button eyes'],
  250: ['a silver comb set with garnets', 'a brass astrolabe', 'a carved ivory chess knight', 'a gilt-framed miniature portrait', 'a silk tapestry of a sea battle', 'a jade hair pin shaped like a dragonfly'],
  750: ['a gold locket holding a lock of hair', 'a jewelled silver chalice', 'a porcelain mask with gold leaf', 'an obsidian statuette of a forgotten god', 'a gold-thread ceremonial cloak'],
  2500: ['a crown of white gold and opals', 'a platinum music box that still plays', 'an emerald-eyed gold falcon', 'a painting by a long-dead court master'],
  7500: ['a jewelled scepter of a lost dynasty', 'a gold idol with ruby eyes', 'a crystal orrery of the heavens', 'a diamond-studded royal diadem'],
};

// Original treasure bands. Coin dice are our own (modelled on, not copied
// from, any published table). Rarity weights decide magic item picks.
export const LOOT_BANDS = {
  '0-4': {
    label: 'CR 0–4',
    individual: [['cp', '5d6', 0.7], ['sp', '4d6', 0.6], ['gp', '2d6', 0.35]],
    hoard: [['cp', '6d6x100', 1], ['sp', '3d6x100', 1], ['gp', '2d6x10', 1]],
    gems: [w(5, 10), w(3, 50)], art: [w(1, 25)], valuables: [0, 6], magic: [0, 2],
    rarity: [w(10, 'common'), w(6, 'uncommon'), w(1, 'rare')],
  },
  '5-10': {
    label: 'CR 5–10',
    individual: [['sp', '4d6x10', 0.6], ['gp', '3d6x5', 0.8], ['pp', '1d6', 0.15]],
    hoard: [['cp', '2d6x100', 0.6], ['sp', '2d6x1000', 1], ['gp', '6d6x100', 1], ['pp', '3d6x10', 1]],
    gems: [w(3, 50), w(4, 100), w(1, 500)], art: [w(3, 25), w(2, 250)], valuables: [2, 7], magic: [1, 3],
    rarity: [w(4, 'common'), w(8, 'uncommon'), w(5, 'rare'), w(1, 'very rare')],
  },
  '11-16': {
    label: 'CR 11–16',
    individual: [['gp', '4d6x20', 1], ['pp', '2d6x3', 0.6]],
    hoard: [['gp', '4d6x1000', 1], ['pp', '5d6x100', 1]],
    gems: [w(2, 100), w(4, 500), w(2, 1000)], art: [w(3, 250), w(3, 750)], valuables: [3, 8], magic: [1, 4],
    rarity: [w(3, 'uncommon'), w(6, 'rare'), w(4, 'very rare'), w(1, 'legendary')],
  },
  '17+': {
    label: 'CR 17+',
    individual: [['gp', '6d6x50', 1], ['pp', '4d6x10', 1]],
    hoard: [['gp', '12d6x1000', 1], ['pp', '8d6x1000', 1]],
    gems: [w(3, 1000), w(1, 5000)], art: [w(3, 2500), w(1, 7500)], valuables: [3, 9], magic: [2, 5],
    rarity: [w(2, 'rare'), w(5, 'very rare'), w(3, 'legendary')],
  },
};

export const TRINKETS = [
  'a glass eye that is warm to the touch', 'a tin soldier missing its head', 'a key with no teeth', 'a pressed flower inside a love letter in an unknown language', 'a pouch of teeth, sorted by size',
  'a tiny bell that makes no sound', 'a deck of cards with one extra queen', 'a wooden spoon carved with a family tree', 'a jar of sand that is always cool', 'a compass that points toward the nearest bakery',
  'a child\'s drawing of the party, dated ten years ago', 'a silver button stamped with an unknown crest', 'a snail shell painted gold', 'a ribbon that never frays', 'a pebble with a perfectly round hole',
  'half of a torn treasure map', 'a whistle shaped like a fish', 'a monocle with a cracked lens', 'a lock of blue hair tied with wire', 'a candle stub that smells of the sea',
  'a bronze coin from a kingdom nobody remembers', 'a feather quill that writes in brown ink only', 'a tiny portrait of a stern goblin', 'a thimble engraved with a skull', 'a vial of glittering dust (probably just dust)',
  'a bone flute with five holes', 'a ring too small for any finger', 'an ivory domino with seven pips', 'a wax seal of a crow holding a coin', 'a smooth river stone that hums when held to the ear',
];

// ------------------------------------------------------------------ dungeon dressing

export const DUNGEON_THEMES = {
  crypt: {
    label: 'Crypt', purpose: ['ossuary', 'embalming chamber', 'family tomb', 'mourners\' chapel', 'collapsed burial gallery', 'priest\'s vestry'],
    sense: ['the dry, sweet smell of old embalming herbs', 'utter silence that swallows footsteps', 'a cold draught from nowhere', 'the faint scratch of something behind the walls'],
    feature: ['rows of niches, each with a skull facing the door', 'a stone sarcophagus with a cracked lid', 'faded murals of a funeral procession', 'a bronze gate sealed with wax and a name'],
  },
  cave: {
    label: 'Cave', purpose: ['bat roost', 'underground spring', 'collapsed passage', 'old campsite', 'crystal grotto', 'beast den'],
    sense: ['dripping water echoing for a long time', 'a musky animal stink', 'glittering mica on every surface', 'warm, wet air rising from below'],
    feature: ['a slick slope down to black water', 'stalactites that chime when touched', 'a natural chimney with daylight far above', 'phosphorescent fungus in rings'],
  },
  ruin: {
    label: 'Ruined temple', purpose: ['broken shrine', 'scriptorium', 'refectory', 'bell chamber', 'priests\' cells', 'treasury, long looted'],
    sense: ['incense residue in the cracks', 'pigeons bursting from the rafters', 'sunlight in dusty shafts', 'the distant creak of a swinging bell'],
    feature: ['a toppled statue with its face chiselled off', 'an altar stained dark', 'a mosaic floor that forms a map when seen from above', 'pews stacked as a barricade'],
  },
  lair: {
    label: 'Monster lair', purpose: ['feeding ground', 'nest', 'trophy hall', 'larder', 'guard post', 'sleeping den'],
    sense: ['the stench of rotten meat', 'gnawed bones crunching underfoot', 'heavy, slow breathing somewhere close', 'heat from a recent fire'],
    feature: ['a heap of mismatched armour', 'claw marks gouged deep into stone', 'a crude totem of skulls and feathers', 'a pile of shiny junk carefully arranged'],
  },
  sewer: {
    label: 'Sewer', purpose: ['overflow cistern', 'maintenance alcove', 'smugglers\' cache', 'junction of tunnels', 'collapsed storm drain', 'rat-king warren'],
    sense: ['knee-deep, foul water', 'the rush of a distant sluice', 'echoing voices from the streets above', 'stinging, eye-watering fumes'],
    feature: ['a rusty grate leading up to a cellar', 'chalk marks of a thieves\' code', 'a narrow ledge above fast water', 'a lever-operated sluice gate'],
  },
  tower: {
    label: 'Wizard\'s tower', purpose: ['laboratory', 'library', 'summoning room', 'observatory', 'apprentice quarters', 'specimen gallery'],
    sense: ['the tang of ozone', 'books whispering faintly', 'a clock ticking backwards', 'colour slightly wrong, as if lit by another sun'],
    feature: ['a chalk circle, partly scuffed', 'shelves of labelled jars, one empty and cracked', 'a telescope aimed at the floor', 'a stuffed owlbear wearing a hat'],
  },
};
export const DUNGEON_COMMON = {
  furnishing: ['a rotting tapestry', 'a broken chair', 'an iron-bound chest (empty?)', 'a rusted brazier', 'a collapsed bookshelf', 'a pile of rubble', 'a cold firepit', 'a weapon rack with one spear left', 'a cracked mirror', 'a table set for a meal never eaten', 'old bedrolls', 'a barrel of something sour'],
  curiosity: ['a diary page: "Don\'t trust the blue door."', 'fresh footprints that end at a wall', 'a coin balanced on its edge', 'scratched tally marks: 47', 'a portrait whose eyes have been cut out', 'a child\'s shoe', 'a single burning candle', 'a warning in Dwarvish chalked on the floor', 'a smell of fresh bread', 'a locked box with a note: "Sorry."'],
  hazard: [w(4, 'none obvious'), 'loose flagstones (DC 12 Dexterity save or fall prone)', 'a tripwire to a falling net (DC 13 Perception to spot)', 'slippery fungus floor (difficult terrain)', 'a rotten floor over a 10-ft pit', 'poison needle in a keyhole (DC 14 Investigation to notice)', 'unstable ceiling, loud noise brings rubble down', 'thick spores (Constitution save DC 11 or cough for a minute)'],
  occupant: [w(3, 'empty, for now'), 'something small scurries away', 'a sleeping guard', 'a wandering monster returns in 1d4 rounds', 'a trapped prisoner begs for help', 'a ghostly echo replays an old scene', 'vermin swarm in the walls', 'a lost explorer, half-mad'],
  exits: ['one door, barred from this side', 'two exits: an arch and a crawlspace', 'a staircase down, choked with webs', 'a secret door behind the hearth', 'a collapsed tunnel that could be cleared', 'three doors, one painted red', 'a ladder up through a trapdoor', 'only the way you came, apparently'],
};

// ------------------------------------------------------------------ weather

export const CLIMATES = {
  temperate: { label: 'Temperate', temps: { spring: [5, 18], summer: [15, 30], autumn: [4, 17], winter: [-8, 6] }, wet: 0.45 },
  arctic: { label: 'Arctic', temps: { spring: [-20, -2], summer: [-2, 12], autumn: [-18, 0], winter: [-40, -15] }, wet: 0.35 },
  desert: { label: 'Desert', temps: { spring: [15, 34], summer: [28, 48], autumn: [14, 32], winter: [2, 22] }, wet: 0.06 },
  tropical: { label: 'Tropical', temps: { spring: [24, 33], summer: [25, 35], autumn: [23, 32], winter: [21, 30] }, wet: 0.65 },
  coastal: { label: 'Coastal', temps: { spring: [7, 16], summer: [14, 24], autumn: [8, 17], winter: [0, 9] }, wet: 0.55 },
  mountain: { label: 'Mountain', temps: { spring: [-4, 10], summer: [4, 20], autumn: [-5, 9], winter: [-22, -4] }, wet: 0.4 },
};
export const SEASONS = ['spring', 'summer', 'autumn', 'winter'];
export const WEATHER = {
  skyDry: ['clear and bright', 'high thin clouds', 'patchy clouds drifting fast', 'hazy, the sun a pale disc', 'scattered puffy clouds', 'a hard blue sky without a cloud'],
  skyWet: ['low grey overcast', 'heavy, bruised storm clouds', 'a ceiling of drizzle-grey', 'towering thunderheads to the west', 'fog-bound and close'],
  wind: [w(3, 'calm'), w(4, 'a light breeze'), w(3, 'a steady wind'), w(2, 'gusty, snatching at cloaks'), w(1, 'a strong gale (ranged attacks and flying are hard going)')],
  rain: [w(4, 'light drizzle'), w(3, 'steady rain'), w(2, 'heavy downpour (lightly obscured; tracks wash away)'), w(1, 'thunderstorm with lightning')],
  snow: [w(4, 'light flurries'), w(3, 'steady snowfall'), w(2, 'heavy snow (lightly obscured; ground is difficult terrain)'), w(1, 'blizzard (heavily obscured beyond 30 ft)')],
  dryPrecip: ['none', 'none', 'none', 'morning dew', 'dust on the wind'],
  desertPrecip: ['none', 'none', 'a dust devil on the horizon', 'a sandstorm builds by afternoon (lightly obscured)'],
  omen: ['A ring around the moon tonight.', 'Birds fly low: locals expect worse tomorrow.', 'A rainbow at dawn, considered lucky.', 'The air smells of iron.', 'An unseasonable warm wind from the south.', 'Fireflies, far too early.', 'Shepherds bring the flocks in early.', 'Nothing unusual. Enjoy it.'],
  trend: ['clearing by evening', 'worsening overnight', 'much the same tomorrow', 'turning colder', 'turning warmer', 'a storm in two days'],
};

// ------------------------------------------------------------------ plot hooks

export const HOOKS = {
  tones: {
    mystery: ['{patron} asks the party to find out why {mysteryEvent}.', 'A body is found holding {object}, and {patron} wants answers.', 'Every night someone in {place} wakes up with {strangeMark}.'],
    intrigue: ['{patron} needs {object} stolen from {rival} before the festival.', 'Two factions in {place} each secretly hire the party against the other.', '{patron} wants a forged letter delivered into {rival}\'s hands.'],
    horror: ['The children of {place} have stopped speaking, all on the same day.', 'Something wearing the face of {patron} came home last night.', 'Graves in {place} are being dug up from below.'],
    heist: ['{patron} offers a fortune to lift {object} from the vault of {rival}.', 'A rival crew got to {object} first; {patron} wants it back from them.', 'The only way into {place} is during the masquerade, tonight.'],
    wilderness: ['{patron} needs an escort across {land} before the passes close.', 'A beast has been hunting near {place}; {patron} offers a bounty.', 'A surveyor vanished mapping {land}; their last letter mentions {object}.'],
  },
  patron: ['a frightened innkeeper', 'a retired adventurer', 'the local priest', 'a nervous noble', 'a child with a jar of coins', 'a guild master', 'a ghost', 'a talking cat', 'the town council', 'a mysterious letter, unsigned'],
  object: ['a silver reliquary', 'a sealed ledger', 'a crown of antlers', 'a jar holding a living flame', 'a map to a sunken city', 'the deed to the old mill', 'an egg the size of a shield', 'a mirror that shows tomorrow'],
  rival: ['the Merchant Prince', 'a decadent noble house', 'the Lamplighters\' Guild', 'a cult of the Drowned God', 'the baron\'s spymaster', 'a dragon\'s envoy'],
  place: ['the river village', 'the walled city', 'the abbey on the hill', 'the mining camp', 'the floating market', 'the border fort'],
  land: ['the Weeping Moors', 'the Thousand Teeth', 'the Sunken Fens', 'the Golden Barrens', 'the Gloaming Wood'],
  mysteryEvent: ['the town bell rings at midnight', 'the river has turned warm', 'the scarecrows keep moving', 'every cat in town has vanished', 'the mayor has not aged in thirty years'],
  strangeMark: ['ink-black fingertips', 'a fresh tattoo of a key', 'salt water in their mouth', 'someone else\'s memories'],
  complication: ['The patron is lying about something important.', 'A rival party is after the same prize.', 'The law is on the wrong side.', 'There is a time limit: the next full moon.', 'Success will anger a powerful family.', 'The target is not what it seems.', 'Someone the party trusts is involved.', 'The weather turns dangerous halfway through.'],
  twist: ['The patron is the villain\'s sibling.', 'The "monster" is protecting something.', 'The prize is cursed.', 'It was all a test by a secret order.', 'The missing person left on purpose.', 'The villain wants the party to succeed.', 'There are two of everything: two maps, two heirs, two killers.', 'The quest was foretold, and the party is not the heroes in the prophecy.'],
  reward: ['{gold} gp and a favour', 'a deed to a small property', 'an heirloom weapon', 'the patron\'s eternal gratitude (and a discount)', 'membership in a secret society', '{gold} gp, half up front', 'a seat at the council table', 'safe passage through a dangerous land'],
};
