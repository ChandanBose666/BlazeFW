# Releasing BlazeFW packages

How to publish the `@blazefw/*` packages (and `create-blazefw`) to npm.

---

## Prerequisites

- **npm auth with publish rights to the `@blazefw` org.** `npm whoami` should print your username. If not: `npm login`.
- **Rust with the WASM target, and wasm-pack**: `rustup target add wasm32-unknown-unknown` and `cargo install wasm-pack --locked`. `@blazefw/compiler`'s `prepack` builds the WASM into the tarball and then runs it on a sample. If either step fails, nothing is published.
- **Node 22 or newer.** The sync server's tests use Node's own WebSocket.
- **Clean working tree on `main`**, up to date.

---

## What ships in 0.2.0

| Package | npm now | this release | why it changed |
|---|---|---|---|
| `@blazefw/compiler` | 0.1.5 | **0.2.0** | server code no longer reaches the browser half; argument checks; real server calls |
| `@blazefw/server` | *(never published)* | **0.2.0** | answers the calls; `defineServer` decides who may call |
| `@blazefw/vite-plugin` | 0.1.5 | **0.2.0** | follows imports, source maps and workers; `vite build --ssr`; needs the two above |
| `@blazefw/core` | 0.1.5 | **0.2.0** | `useSync` keeps local writes and reconnects |
| `@blazefw/web` | 0.1.5 | **0.1.6** | keyboard focus shows; labels and hints belong to their field |
| `create-blazefw` | 0.1.5 | **0.2.0** | sync works, readable text, web renderer only, asks for `^0.2.0` |

The other nine packages have no changes and stay at 0.1.5. Don't publish
`@blazefw/crdt` along with these: it has no `prepack`, so a checkout without a
WASM build would publish its stub.

0.2.0 and not 0.1.6, because builds that used to pass can now stop with an error.
Before 1.0, `^0.1.0` doesn't pick up 0.2.0, so existing projects have to raise
the version themselves. That is why step 7 marks the old versions.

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
pnpm -r publish --dry-run
```

It should name exactly the six packages above. Versions that npm already has are
skipped.

### 3. Publish as `next`

```bash
pnpm -r publish --tag next
```

`next` keeps `latest` on 0.1.5 until step 5, so nobody gets 0.2.0 without asking
for it. `@blazefw/server` is new on npm, and npm makes a first version `latest`
whatever the tag.

- Dependencies go first: `@blazefw/compiler` and `@blazefw/server`, then
  `@blazefw/vite-plugin`. pnpm turns their `workspace:*` into `0.2.0`.
- If your npm account asks for a one-time code, add `--otp=<code>`.
- If it stops halfway, fix the cause and run it again. It skips what is already up.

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
- Nothing red in the browser console.

### 5. Make it the default

```bash
for p in @blazefw/compiler @blazefw/server @blazefw/vite-plugin @blazefw/core create-blazefw; do
  npm dist-tag add "$p@0.2.0" latest
done
npm dist-tag add @blazefw/web@0.1.6 latest
```

### 6. Tag

```bash
git tag -a v0.2.0 -m "Release v0.2.0"
git push origin v0.2.0
```

### 7. Warn people on the old versions

They can publish server code to browsers, so say so where people install them:

```bash
npm deprecate "@blazefw/vite-plugin@<0.2.0" "Can put server code and secrets in the browser bundle. Upgrade to 0.2.0."
npm deprecate "@blazefw/compiler@<0.2.0" "Can put server code and secrets in the browser bundle. Upgrade to 0.2.0."
```

---

## If something goes wrong

- **A publish half-failed** (e.g. `@blazefw/compiler` went up but `@blazefw/vite-plugin`
  errored): fix the cause, then re-run `pnpm -r publish --tag next` — it skips what's already on
  npm and resumes.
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
