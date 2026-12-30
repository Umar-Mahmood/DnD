# Rollhaven: a D&D virtual tabletop

[![CI](https://github.com/Umar-Mahmood/DnD/actions/workflows/ci.yml/badge.svg)](https://github.com/Umar-Mahmood/DnD/actions/workflows/ci.yml)

Shared battle maps, tokens, fair server-side dice and table chat, all in the
browser. There is nothing to install for players, an account is optional, and
you can host it yourself in about 15 minutes.

<!-- Screenshots: replace these placeholders with real captures (docs/img/). -->
| | |
|---|---|
| ![GM view: map, tokens, initiative](docs/img/screenshot-gm.png) | ![Player on a phone](docs/img/screenshot-mobile.png) |
| *GM view: scene, vision and fog, initiative* | *Player view on a phone* |
| ![Character sheet and click-to-roll](docs/img/screenshot-sheet.png) | ![Table display on a TV](docs/img/screenshot-tabledisplay.png) |
| *SRD character sheet and click-to-roll* | *Physical table mode on a TV* |

## Features

**At the table**
- Battle maps with grid calibration (manual or automatic detection), scenes,
  and a map library with starter maps.
- Tokens with HP bars, conditions, a GM layer and hidden tokens.
- Dynamic lighting: walls, doors, token vision, party vision sharing, "view as
  player", and fog of war that remembers what was explored.
- Ruler, AoE templates, drawing, pings and a laser pointer.
- Server-side dice (`2d20kh1+5`, advantage, keep/drop), 3D-feel dice
  animation, whispers, and GM and blind rolls.
- Initiative tracker and combat automation (attack → hit → damage, resistances,
  undo), plus a combat log with encounter replay.

**Rules and content (5e SRD 5.1)**
- Character sheets linked to tokens (AC, HP and conditions stay in sync),
  click-to-roll.
- Monster compendium (300+ SRD monsters), encounter builder, shared party
  inventory and loot splitting.
- Improv generators (NPCs, names, loot), a procedural dungeon generator,
  prefabs and shareable content packs (`.rhpack`).

**Campaign**
- Journal and pins, handouts, sound and ambience, weather effects, cinematic
  cut-scenes.
- Session scheduling with RSVP, `.ics` export and reminders, plus Discord
  webhooks.
- Campaign backup and restore (per room), automatic snapshots, simple
  accounts.

**Everywhere**
- Mobile and touch play, an installable PWA with reconnect and an offline
  queue, a spectator and stream mode, and a physical table mode for a TV at
  real miniature scale.
- A command palette (Ctrl+K / ⌘K) and a sectioned navigation rail.

## Quick start (development)

```bash
npm install
npm start          # http://localhost:3000
npm run dev        # restart on file changes
npm test           # node:test suite (unit + socket integration)
```

Requires Node.js 22.5 or newer (developed on Node 25). It uses the built-in
`node:sqlite`, so there are no native dependencies and no build step. Runtime
data (the SQLite database, uploads and generated secret keys) is written to
`data/`.

To get started, create a table on the landing page. You become the GM. Share
the room code, or the invite link from the code chip in the top bar, with your
players.

## Self-hosting

```bash
cp .env.example .env      # set DOMAIN and ACME_EMAIL
docker compose up -d --build
```

This starts the app behind Caddy, which gets the HTTPS certificate
automatically, plus a nightly backup service. [docs/DEPLOY.md](docs/DEPLOY.md)
walks a clean VM through both paths: Docker, and bare Node with systemd plus
Caddy or nginx. It also covers backups and the restore drill, upgrades, and
the security checklist.

| Command | What it does |
|---|---|
| `npm run start:prod` | Start with `NODE_ENV=production` (JSON logs). |
| `npm run backup` | Online backup: consistent DB copy + data tarball + one campaign zip per room. |
| `npm run restore:drill` | Rehearse a restore of the newest backup. Touches nothing live. |
| `npm run restore -- latest --data-dir DIR --force` | Real restore (stop the server first). |
| `npm run smoke -- https://your.domain` | End-to-end check: health, HTTPS, WebSocket, dice, chat. |
| `npm run preflight` | Production checklist: permissions, secrets, trust proxy, backup age. |
| `npm run env:check` | Fails if an env var the code reads is undocumented. |

## Documentation

- [docs/DEPLOY.md](docs/DEPLOY.md): deployment, backups, upgrades, security.
- [docs/ENV.md](docs/ENV.md): every environment variable, with defaults.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): how the code is organised and
  how to add a feature module.
- [docs/BACKLOG.md](docs/BACKLOG.md): the ranked roadmap.
- [docs/CHANGELOG.md](docs/CHANGELOG.md): what changed.
- [docs/PERF.md](docs/PERF.md): performance numbers and method.
- [docs/TEAM.md](docs/TEAM.md): the team workflow.

SRD content is from the System Reference Document 5.1, licensed under
CC-BY-4.0.

---

# DnD
