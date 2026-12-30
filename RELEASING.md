# Releasing BlazeFW packages

How to publish the `@blazefw/*` packages (and `create-blazefw`) to npm.

---

## Prerequisites

- **npm auth with publish rights to the `@blazefw` org.** `npm whoami` should print your username. If not: `npm login`.
- **Rust with the WASM target, and wasm-pack**: `rustup target add wasm32-unknown-unknown` and `cargo install wasm-pack --locked`. `@blazefw/compiler`'s `prepack` builds the WASM into the tarball and then runs it on a sample. If either step fails, nothing is published.
- **Node 22 or newer.** The sync server's tests use Node's own WebSocket.
- **Clean working tree on `main`**, up to date.

---

## What ships next

| Package | npm now | this release | why it changed |
|---|---|---|---|
| `@blazefw/compiler` | 0.4.0 | **0.5.0** | reads parameter types from other files, generics, tuples and types that contain themselves; interfaces of one name merge |
| `@blazefw/server` | 0.2.1 | **0.3.0** | checks tuples and types that contain themselves; a value that fits several options of a union keeps what any of them declares; `null` in a list stands for a part that was left out |
| `@blazefw/vite-plugin` | 0.4.1 | **0.5.0** | hands the compiler the files that types are imported from; `uncheckedArgs` option |
| `create-blazefw` | 0.2.6 | **0.2.7** | new projects ask for the versions above |

Publish them in this order: the plugin asks for exactly this compiler and server, and the
starter asks for the new versions of the others. `pnpm -r publish` would put the starter
first, so each package is published by name.

Don't publish `@blazefw/crdt` from a checkout without a WASM build: it has no
`prepack`, so that would publish its stub.

Before 1.0, `^0.1.0` doesn't pick up 0.2.0. When a change can break a build that used
to pass, raise the minor version, and raise the ranges in `create-blazefw`'s templates.

---

## Release steps

### 1. Verify everything is green

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm test
cargo test --manifest-path packages/compiler/Cargo.toml
pnpm --filter @blazefw/compiler build:wasm
node scripts/scaffold-e2e.mjs
```

### 2. Dry run

```bash
pnpm --filter "@blazefw/compiler" publish --tag next --dry-run
pnpm --filter "@blazefw/server" publish --tag next --dry-run
pnpm --filter "@blazefw/vite-plugin" publish --tag next --dry-run
pnpm --filter "create-blazefw" publish --tag next --dry-run
```

It should name exactly the packages above. Versions that npm already has are
skipped.

### 3. Publish as `next`

```bash
pnpm --filter "@blazefw/compiler" publish --tag next
pnpm --filter "@blazefw/server" publish --tag next
pnpm --filter "@blazefw/vite-plugin" publish --tag next
pnpm --filter "create-blazefw" publish --tag next
```

`next` leaves `latest` alone until step 5, so nobody gets the new version without
asking for it. A package that is new on npm is the exception: npm makes its first
version `latest` whatever the tag.

- In this order: dependencies first. pnpm turns their `workspace:*` into the version it publishes.
- If your npm account asks for a one-time code, add `--otp=<code>`.
- If one fails, fix the cause and go on from that command.

### 4. Try it as a stranger, in a real browser

Outside this repository, with the sync option chosen:

```bash
npx create-blazefw@next blazefw-smoke
cd blazefw-smoke
pnpm build
node src/sync-server.js &
pnpm dev
```

- Open the page in two tabs and press Ping in one. Both show the time.
- Stop the sync server, press Ping, start it again. The other tab catches up.
- Close both tabs, then open one: the last ping is still there, and it says "saved".
- Put a second `useSync('other', 'x')` in the page: the console says that sync refused it.
- Press "Ask the server". It says how long the server has been up.
- Nothing red in the browser console.
- Stop `pnpm dev`, run `pnpm start` and open port 3000. The same things work.

### 5. Make it the default

Once for each package in the table:

```bash
npm dist-tag add "@blazefw/compiler@0.5.0" latest
npm dist-tag add "@blazefw/server@0.3.0" latest
npm dist-tag add "@blazefw/vite-plugin@0.5.0" latest
npm dist-tag add create-blazefw@0.2.7 latest
```

### 6. Tag

```bash
git tag -a v0.5.0 <merge commit> -m "Release compiler 0.5.0, server 0.3.0, vite-plugin 0.5.0, create-blazefw 0.2.7"
git push origin v0.5.0
```

### 7. Move the demo to it

`apps/web` uses the released `@blazefw/compiler`, `@blazefw/server` and
`@blazefw/vite-plugin`. When one of them has a new version, raise it in
`apps/web/package.json`, run `pnpm install` and `pnpm --filter @blazefw/demo test`,
and open a pull request. Merging deploys the demo.

---

## If something goes wrong

- **A publish half-failed** (e.g. `@blazefw/compiler` went up but `@blazefw/vite-plugin`
  errored): fix the cause, then go on from the command that failed. Running an earlier one
  again does no harm: with `--filter`, pnpm skips a version that npm already has.
- **Published a bad version:** `npm unpublish @blazefw/<pkg>@<version>` works within 72h
  of publishing *and* if nothing depends on it yet. Otherwise deprecate that version
  and ship a patch.

---

## Conventions

- Scoped packages (`@blazefw/*`) carry `"publishConfig": { "access": "public" }`.
- Packages that ship a build make it in `prepack`, so a publish never ships an old one.
  `@blazefw/crdt` is the exception: run its `build` with wasm-pack before publishing it.
- The Rust crate version in `packages/compiler/Cargo.toml` is independent of the npm
  package version and isn't published — leave it unless you have a reason to sync it.
- `create-blazefw`'s templates name a version range for each `@blazefw/*` package. A new
  minor version needs a new range there; a test compares the two.
