# Accessibility (F-023)

Target: **WCAG 2.2 level AA**, with a playable screen-reader path through the
board. This page says what is in place, how it is checked, and what is still
missing. Last audit: 2026-12-30.

## How it is checked

| check | where | runs in CI |
|---|---|---|
| Pure logic: coordinates (square, pointy/flat hex, gridless), distances, movement steps, HP in words, turn announcements, colour-blind palette | `test/a11y.test.js` | yes |
| Theme contrast: `--text`, `--text-dim`, `--text-faint` on every panel colour, AA in the dark theme and AAA in high contrast; condition badge labels at 4.5:1 | `test/a11y.test.js` | yes |
| Markup: `lang`, `<title>`, image `alt`, labelled fields, zoom not blocked, preferences loaded before modules (every `public/*.html`) | `test/a11y.test.js` | yes |
| Client source: radios/checkboxes carry `aria-checked`, `role="button"` is focusable, no `aria-expanded` on a textarea, the a11y module loads first | `test/a11y.test.js` | yes |
| Scene descriptions: GM only, no prep-scene leak, spectators read only, scene duplicate/remove, backup round trip | `test/a11y.test.js` | yes |
| **axe-core in Chrome** on 90+ views: landing (desktop/phone), table as GM / player / spectator, every side-panel tool for each role, palette, invite and help dialogs, sheet, stat block and journal windows, the token popover, the Board list, the high-contrast + 130 % text + readable font + colour-blind preferences, the phone layout | `scripts/a11y-audit.mjs` | no (needs Chrome) |

Run the browser audit before shipping UI work:

```sh
mkdir -p /tmp/axe && npm i --prefix /tmp/axe axe-core playwright-core
AXE_DIR=/tmp/axe/node_modules node scripts/a11y-audit.mjs a11y-report.json
```

It starts its own server on a throw-away data dir (port 3991 by default; a
second argument changes it), prints serious/critical counts per view, writes
every finding to the JSON report and exits 1 if any serious or critical issue
is left.

### Results

| | critical | serious | moderate | minor |
|---|---|---|---|---|
| before F-023 (61 views) | 6 | 182 | 27 | 0 |
| after F-023 (88 views) | 0 | 0 | 4 (known gaps) | 0 |

Fixed along the way: `--text-faint` contrast (3.5:1 → 5.1:1+, the most common
failure by far), condition badge colours, zero-coin and lock-button opacity,
encounter/GM-screen difficulty and HP colours, accessible names that did not
contain the visible text (sheet roll buttons, initiative d20, Find), ARIA
misuse (`aria-expanded` on the chat textarea, `aria-valuenow` on the mobile
resize button, radios without `aria-checked`, a radio row containing a lock
button, a `list` without list items, `<p>` inside `<ul>`), sheet pips below
the 24 px target size, missing tab-panel names and headings, duplicate banner
landmarks in floating windows, unfocusable scrolling panels.

## What players get

- **Skip links** (first Tab on the table page): side panel, Board list, chat.
- **Board list** (Play → Board list, **Shift+B** anywhere on the board, or the
  Ctrl+K palette). The scene name, grid type and the GM's description, then
  every token *this player was sent* (the server already filters fog, layers
  and vision, so nothing hidden can appear), grouped by distance from your
  token: within reach, close, nearby, far, distant. Each row reads like
  "Goblin, 5 ft east, at B1, bloodied, 3 of 7 HP, prone". HP numbers appear
  only when the HP bar is visible to you; otherwise only "down" (the skull is
  public). Up/Down/Home/End move between rows.
- **Keyboard movement.** Focus the movement pad: arrow keys move one cell;
  Home / Page Up / End / Page Down move diagonally (numpad 7/9/1/3). On hex
  grids the keys map to the six hex directions (the help text under the pad
  lists them; a key with no hex direction says which keys to use). Gridless
  maps move 5 ft per press. "Move to cell" takes a coordinate like `C5`.
  Every move is announced ("Aria moved north-east to D4. Within reach:
  Goblin."). A refused move (wall, closed door, not yours) is announced
  assertively with the reason and where the token stays. Direction buttons do
  the same for switch and pointer users.
- **Targeting and attacks from the list.** Pick a row: Target / Untarget,
  "Act with" (GM or several tokens), Show on map, Open sheet, and one button
  per attack of the acting token. Results arrive as chat cards and are read
  out like any roll.
- **Live announcements** (polite unless marked): new chat messages and
  whispers, rolls and combat cards once they are on screen (after the 3D dice
  land; blind rolls stay "?"), "Your turn: Aria." (assertive), round changes,
  combat start/end, tokens coming into view, the scene and its description
  when you arrive. Hidden initiative entries announce nothing. Each category
  can be turned off; the last 12 announcements are listed under *Recent
  announcements* in the Board list. `ctx.ui.announce(text, { urgent })` is
  available to every module.
- **Scene descriptions.** The GM writes one per scene in the Board list
  (*Scene description*). Players get only the description of the scene they
  are on; it is copied with a duplicated scene, deleted with a removed one and
  kept in backups (contributor `a11y`).
- **Floating windows** (sheets, journal, stat blocks, handouts, …): focus moves
  into a window you opened (never into one the GM pushed to you while you were
  typing) and back to where you were when it closes; windows are named
  dialogs; Esc closes them (each module's own handler).
- **Settings → Accessibility** (per browser, every table, also applied on the
  landing page, stream and table display):
  - *High-contrast theme*: black panels, white text (AAA), bright borders, a
    yellow 3 px focus ring.
  - *Text size*: 100 / 115 / 130 / 150 % (the UI is sized in rem; the board is
    unaffected). Browser zoom to 400 % also works.
  - *Readable font*: Atkinson Hyperlegible, OpenDyslexic or Lexend if
    installed, else Verdana/Tahoma, with wider letter, word and line spacing.
    No font file is shipped (system fonts only), so there is no licence to
    track.
  - *Reduce motion*: as if the OS asked for reduced motion, for CSS and for
    every module that checks `prefers-reduced-motion` (dice, weather,
    cinematics, camera glides, handout reveals): `/js/a11y-boot.js` wraps
    `matchMedia` for that query, so modules need no changes.
  - *Colour-blind-safe colours*: HP bars blue → yellow → vermillion (Okabe-Ito),
    temp HP reddish purple, condition badges plain black with their two-letter
    label (never hue alone), ping and laser colours mapped to the nearest
    Okabe-Ito colour. Pings always carry the player's name.

## For module authors

- Use `ui.field(label, control)` or a `<label>`, give icon-only buttons an
  `aria-label` that *contains* any visible text, and use `role="radio"` only
  with `aria-checked`.
- Colours: text on panels uses `--text`, `--text-dim` or `--text-faint` (all
  AA). Do not dim text with `opacity` below ~0.85.
- Canvas colours that carry meaning: ask `ctx.state.a11y` (`hpColors(frac)`,
  `conditionColor(c)`, `safeColor(c)`), and always pair colour with a shape or
  a label.
- Announce results of actions that happen off-screen with `ctx.ui.announce`.
- Floating windows: `ui.raise(node)` is enough for focus handling; keep a
  `data-no-board-keys` attribute and your own Esc handler.
- Run `scripts/a11y-audit.mjs` on your panel before you ship.

## Known gaps

- **Not yet verified with real screen readers.** The AC asks for a full combat
  played end to end with NVDA + Firefox and VoiceOver + Safari; this pass was
  verified with axe-core, keyboard-only runs in headless Chrome and the
  accessibility tree. A human pass is still needed (F-023 follow-up).
- **Moderate findings left:** `heading-order` on the Sheets tab group titles
  (`h4` directly under the panel `h2`, 3 views) and the new "My turn" helper
  group titles (`.th-group-title`), both owned by work in progress (Sheets v3, F-070).
- **Board drags.** Every drag on the board has a keyboard path for tokens
  (Board list) and the ruler/templates keep their keyboard shortcuts, but
  drawing, fog painting and wall drawing remain pointer-only (WCAG 2.5.7
  exception: path-based drawing is essential). Gridcal and prefab area
  selection are GM tools with numeric alternatives in their panels.
- **Distances** in the Board list use 5 ft per cell and the 5/5/5 diagonal rule;
  they do not yet read a scene's custom ruler scale.
- The **canvas** itself is a single image to assistive tech (`role="img"`,
  described as "Battle map"); the Board list is the accessible equivalent.
- **Drawings, templates and journal pins** are not yet listed in the Board list.
- Toasts disappear after 3.5 s (WCAG 2.2.1): errors are also announced, and
  long messages stay 8 s, but there is no pause-on-hover yet.
