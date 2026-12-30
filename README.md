# Rollhaven: a D&D virtual tabletop

Shared battle maps, tokens, fair server-side dice and table chat, all in the
browser.

```bash
npm install
npm start          # http://localhost:3000   (PORT, HOST, DATA_DIR env vars)
npm test           # node:test: dice parser + socket integration
npm run dev        # restart on file changes
```

Requires Node.js 22.5 or newer (developed on Node 25). It uses the built-in
`node:sqlite`, so there are no native dependencies. Runtime data (the SQLite
database and uploaded images) is written to `data/`.

To get started, create a table on the landing page. You become the GM. Share
the room code, or the invite link from the code chip in the top bar, with your
players.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for how the code is organised
and how to add a feature module, and [docs/TEAM.md](docs/TEAM.md) for the team
workflow.
# DnD
