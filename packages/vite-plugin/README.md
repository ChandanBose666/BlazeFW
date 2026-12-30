# @blazefw/vite-plugin

BlazeFW Vite plugin — intercepts `.blazefw.tsx` files and routes them through the Rust compiler binary via a `stdin → stdout` JSON bridge. Automatically splits each file into a **server bundle** (no browser APIs) and a **client bundle** (RPC stubs replace server functions). Results are cached per file and cleared on HMR.

## Installation

```bash
npm install -D @blazefw/vite-plugin
```

It works with Vite 5, 6, 7 and 8, and new projects get Vite 8. Use 6.4.6, 7.3.8, 8.4 or newer:
in Vite 5 and in older releases of the others, someone on your network can run code on your
computer while `vite dev` is open to it with `--host`
([GHSA-p4f5-76q4-ffq7](https://github.com/advisories/GHSA-p4f5-76q4-ffq7)). Built sites aren't
affected. Vite 5 gets no fix. To move an app, which needs Node 20.19+ or 22.12+:

```bash
npm install -D vite@8 @vitejs/plugin-react@6 @blazefw/vite-plugin@latest
```

- Vite 8 builds for Chrome and Edge 111, Firefox 114 and Safari 16.4 or newer. `build.target`
  changes that.
- It keeps parts of an object or a JSON file that nothing uses, where older versions often
  dropped them. So a secret next to a value that the page uses is in the download. Keep it in a
  `*.server.ts` file or in `process.env`.

The plugin uses the native `blazefw-compiler` binary when it finds one, and the WASM build that ships with `@blazefw/compiler` otherwise. The binary resolves in this order:
1. `BLAZEFW_COMPILER_BIN` environment variable
2. `packages/compiler/target/release/blazefw-compiler` (release build)
3. `packages/compiler/target/debug/blazefw-compiler` (debug build)

To build the binary:

```bash
cd packages/compiler
cargo build --release
```

## Usage

```ts
// vite.config.ts
import { defineConfig } from 'vite';
import { blazefw } from '@blazefw/vite-plugin';

export default defineConfig({
  plugins: [blazefw()],
});
```

## Options

```ts
import { blazefw, type BlazefwPluginOptions } from '@blazefw/vite-plugin';

blazefw({
  // Glob pattern for files to process.
  // Default: /.blazefw.tsx?$/  (matches .blazefw.tsx and .blazefw.ts)
  include: /.blazefw.tsx?$/,

  // The plugin works out which packages only run on a server. Correct it here.
  packages: {
    server: ['acme-db'],       // keep this one out of the browser too
    browser: ['some-package'], // fine in the browser: not server code, or an API client meant for pages
  },

  // An argument of a server function whose type the compiler can't read is
  // passed on unchecked. 'list' (default) names them when the server is built,
  // 'error' stops the build.
  uncheckedArgs: 'list',
})
```

## How it works

Given a single mixed `.blazefw.tsx` file:

```tsx
// components/UserDashboard.blazefw.tsx
import { db } from './db';                     // ← server trigger: ./db opens the database

export async function getUser(id: string) {    // classified: BoundaryCrossing
  return db.user.findUnique({ where: { id } });
}

export function UserCard({ userId }) {         // classified: ClientOnly
  window.analytics.track('view');              // ← client trigger (browser global)
  return <button onClick={() => getUser(userId)}>Load</button>;
}
```

The plugin produces two outputs automatically:

**Server bundle** — contains `getUser`, strips `UserCard`:
```js
// .blazefw/UserDashboard.server.js (auto-generated)
export async function getUser(id) {
  return db.user.findUnique({ where: { id } });
}
```

**Client bundle** — contains `UserCard`, replaces `getUser` with a type-safe RPC stub:
```js
// .blazefw/UserDashboard.client.js (auto-generated)
export async function getUser(id) {
  return __blazefw_rpc('/api/__blazefw/getUser', { id });
}
export function UserCard({ userId }) {
  window.analytics.track('view');
  return <button onClick={() => getUser(userId)}>Load</button>;
}
```

## Classification rules

| Classification | Trigger | Behaviour |
|---|---|---|
| `ServerOnly` | `process.env`, DB imports, `node:*` | Kept in server bundle only |
| `ClientOnly` | `window`, `document`, `localStorage` | Kept in client bundle only |
| `Shared` | Pure logic, no triggers | Included in both bundles |
| `BoundaryCrossing` | Server fn called from client code | Gets RPC stub in client bundle |
| `Mixed` | Both triggers in same function | **Compile error** — must be split manually |

## Following imports

The compiler sees one file. For `import { db } from './db'` the plugin (`src/server-graph.ts`) reads `./db` and what that imports, and passes the compiler the names that lead to server code. A package counts as server code when it is on the list in `src/server-modules.ts`, or when its browser build still loads a builtin with no browser equivalent (`net`, `fs`, `tls`, ...).

In the same way it finds functions that call out with `fetch`, in your own files or in a package such as `axios`. A `.blazefw` function that calls another site and doesn't show which side it is for stops the build: read the key from `process.env`, or write `window.fetch`. Calls to your own address pass. The repository README has the details.

The compiler also turns the parameter types of server functions into checks, and types are mostly imported. So the plugin (`src/type-files.ts`) hands it the files those types come from: the compiler names an import it needs, the plugin resolves and reads it, and so on until nothing is missing. For a package that is the `.d.ts` next to the file the import leads to, the `types` of its `package.json` or of the entry in its `exports`, or `@types/...`. A type that isn't found stays unchecked and on the build's list; it never stops the build. These files are watched in dev, so an edit, a new file or a moved one changes the check without a restart, and `vite build --ssr` says when one has changed since `vite build`.

A type that another file adds to with `declare module './types' { interface User { role: string } }` is read without that addition, because nothing imports the file that makes it. `role` is then dropped from a call. Write the property into the type itself.

Upgrading: raise `@blazefw/server` to 0.3.0 or newer together with the plugin. The checks are written for that server; 0.2.x would drop parts of honest calls or refuse them. So `vite build --ssr` stops with an older server when the site has a server function, and says to raise it.

An ordinary file is never split. If the browser needs part of a file that also uses a server package or reads `process.env`, the build stops and names the file. A secret typed into a file that shows no sign of being server code is not caught, unless the file is called `*.server.ts`; the repository README lists what is and isn't covered.

## Production

`vite build` writes the site, and `vite build --ssr` a Node server for the functions it calls. See "Running a built app" in the `@blazefw/server` README. An app that passes its own entry to `--ssr` is left alone.

The server for calls, and `vite dev`, load a `.blazefw` file without its components, so a package that needs `window` can't stop them. An app that renders on a server of its own (its own `--ssr` entry, or `appType: "custom"`) gets the components as well.

## HMR

The plugin hooks into Vite's `handleHotUpdate` — when a `.blazefw.tsx` file changes, its cache entry is cleared and a full page reload is triggered automatically. When a helper file it depends on changes, it is split again. No manual restart needed.

## Environment variable

```bash
# Point to a custom compiler binary location
BLAZEFW_COMPILER_BIN=/path/to/blazefw-compiler vite dev
```
