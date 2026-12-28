# create-blazefw

Official scaffolding CLI for BlazeFW. Sets up a new project interactively — picking which pillars to include — so you only install the packages you actually need.

## Usage

```bash
npx create-blazefw my-app
```

Or with a package manager:

```bash
pnpm dlx create-blazefw my-app
yarn dlx create-blazefw my-app
```

## Interactive setup

It asks for a project name (unless you gave one), the pillars and a package manager:

```
┌  create-blazefw
│
◇  Which pillars do you want to include?  (space to select, enter to confirm)
│  ◼ Zero-Fetch Sync      @blazefw/core + CRDT + WebSocket sync server
│  ◻ Sidecar Worker       @blazefw/sidecar — offloads 3rd-party scripts to a Web Worker
│  ◻ BlazeFW Inspector    @blazefw/inspector — dev overlay (Alt+I to toggle)
│  ◻ Snapshot Boundary    @blazefw/snapshot — auto time-travel error recovery
│  ◻ Accessibility Layer  @blazefw/a11y + blazefw-a11y compliance CLI
│
◇  Package manager
│  ● pnpm  ○ npm  ○ yarn
│
◇  Dependencies installed.
```

There are no flags for these questions. Projects render for the web;
`@blazefw/native` and `@blazefw/email` have no template yet.

## What you get

```
my-app/
├── src/
│   ├── main.tsx             — entry point
│   ├── App.blazefw.tsx      — the page, with a server function in the same file
│   ├── sync-server.js       — with Zero-Fetch Sync
│   ├── sidecar-init.ts      — with Sidecar Worker
│   ├── inspector-init.ts    — with BlazeFW Inspector
│   ├── a11y-setup.tsx       — with Accessibility Layer
│   └── components/
│       └── SnapshotWrapper.tsx  — with Snapshot Boundary
├── data/
│   └── .gitignore           — with Zero-Fetch Sync: keeps the documents saved here out of git
├── index.html
├── vite.config.ts           — wired to @blazefw/vite-plugin
├── tsconfig.json
├── package.json             — only the packages for the pillars you chose
└── .gitignore
```

| Script | What it does |
|---|---|
| `dev` | Vite's dev server. It answers the server functions too |
| `build` | the site in `dist/`, and the server for its functions in `dist-server/` |
| `start` | runs that server, which also serves the site. Port 3000, or `PORT` |

### See the split

`serverUptime()` in `src/App.blazefw.tsx` uses `process`, so the compiler keeps it
on the server. Nothing in the file says so. After `build`:

- `dist-server/server.js` has the function
- the script in `dist/assets/` has a call to `/api/__blazefw/serverUptime` in its place

Anyone who can open the page can call a server function. A `blazefw.server.ts`
file [decides who may](https://github.com/ChandanBose666/BlazeFW#who-may-call-a-server-function).
The repository's README also lists what the compiler doesn't catch.

### Secrets

`pnpm dev` puts `.env` into `process.env` for server functions. `start` doesn't:
run `node --env-file=.env dist-server/server.js`, or set the variables where the
server runs.

### Sync in production

The built server doesn't answer `/sync`. Run `src/sync-server.js` next to it, and
put its address in `serverUrl` at the top of `src/App.blazefw.tsx`.

- It listens on `localhost` only. Set `HOST=0.0.0.0` where others have to reach it.
- It keeps the documents in `data/sync.db`, and needs Node 22.13 or newer for that. Set
  `SYNC_FILE` to a path on a disk that outlives a deploy, such as a volume. Inside a
  container without one, the documents are gone with the container.
- `before()` in that file says who may use which document. It allows the starter's
  own document and refuses the rest, so add yours there.
- It takes connections from pages on the same host name. For a page on another one,
  add `origins: ['https://example.com']`.

## Add a feature after setup

```bash
# From your project root
npx -p create-blazefw blazefw add sync        # adds @blazefw/core + @blazefw/crdt + sync server
npx -p create-blazefw blazefw add sidecar     # adds @blazefw/sidecar
npx -p create-blazefw blazefw add inspector   # adds @blazefw/inspector
npx -p create-blazefw blazefw add snapshot    # adds @blazefw/snapshot
npx -p create-blazefw blazefw add a11y        # adds @blazefw/a11y + blazefw-a11y
```

> Keep the `-p create-blazefw`. The npm package called just `blazefw` is somebody else's project.

The `add` command:
- Auto-detects your package manager (pnpm → yarn → npm)
- Merges new dependencies into `package.json`
- Copies feature template files (non-destructive — does not overwrite existing files)
- Runs install automatically

## Minimum install (no CLI)

If you prefer to wire things up manually:

```bash
# Minimal web app
npm install @blazefw/primitives @blazefw/web @blazefw/server react react-dom
npm install -D @blazefw/compiler @blazefw/vite-plugin @vitejs/plugin-react@4 vite@5

# Add sync
npm install @blazefw/core @blazefw/crdt
npm install @blazefw/sync-server   # server-side, on Node 22.13+ to keep documents

# Add a11y
npm install @blazefw/a11y
```
