# @blazefw/server

BlazeFW's HTTP server half — the process that answers the RPC calls the
compiler generates for `BoundaryCrossing` functions. Hono on
`@hono/node-server`, long-running container model per
[ADR-001](../../docs/adr/ADR-001-blazefw-runtime-model.md).

---

## RPC wire contract — Phase 0.2 survey findings (2026-06-10)

Surveyed read-only: `packages/compiler/src/` (slicer/transformer.rs),
`packages/vite-plugin/src/` (index.ts, bridge.ts), `apps/web/`,
`turbo.json`, `pnpm-workspace.yaml`.

### 1. What do the generated stubs actually call?

*(True on the survey date. The compiler now emits the contract in section 2.)*

**Nothing yet.** The transformer (`packages/compiler/src/slicer/transformer.rs`,
`build_rpc_stub_body`) replaces a `BoundaryCrossing` function body with:

```js
{
  throw new Error("__blazefw_rpc: '<fnName>' is a server function. Initialize the BlazeFW runtime.");
}
```

No `fetch`, no URL, no method, no body encoding is emitted by the compiler
today. The throwing stub is a placeholder for a runtime that intercepts it.

### 2. What is the *documented/intended* contract?

Both `packages/compiler/README.md` ("RPC stub shape") and
`packages/vite-plugin/README.md` document the intended generated form:

```js
export async function getUser(id) {
  return __blazefw_rpc('/api/__blazefw/getUser', { id });
}
```

- URL pattern: **`/api/__blazefw/<fnName>`** — note `__blazefw`, not
  `__ultimate`. The `/api/__ultimate` prefix from earlier planning docs
  predates the repo-wide "ultimate" → "blazefw" rename; no `__ultimate`
  constant exists anywhere in the codebase.
- Method: not stated in generated code; **`POST`** assumed (args in body).
- Body: **JSON object of named args** (`{ id }`).
- Response: the stub `return`s the call result directly → **raw JSON return
  value of the server function, no envelope** on success. Errors use a
  structured envelope `{"error":{...}}` (defined by this server, Phase 2/3).

### 3. Route decision for this server

- Primary route: `POST /api/__blazefw/:fnName` — matches the repo's
  documented contract.
- Legacy alias: `POST /api/__ultimate/:fnName` — same handler; kept so the
  master-plan wording and older docs keep working. Remove once the compiler
  emits real fetch stubs. `// TODO(phase1.5)`

### Compiler integration gaps

- The compiler emits the contract above, and its JSON output lists every
  endpoint with its parameter names (`rpc`). The server half of a file exports
  the matching functions as `__blazefw_functions`.
- `vite dev` answers these calls itself, from `@blazefw/vite-plugin`.
- In production, `vite build --ssr` builds an entry that registers them here
  (see "Running a built app").
- Requests must be `application/json` (415 otherwise) and at most 1 MB (413).
  The first keeps pages on other sites from calling functions with a visitor's
  cookies: browsers ask before sending JSON across origins, and this server
  allows none.
- Arguments are checked against the types the function was written with, as far
  as the compiler can read them (400 otherwise). See `src/rpc/args.ts`. A type
  that contains itself may nest 200 named types deep in one argument (two
  named types on each level make that 100 levels). A property that
  is added to a type with `declare module` in another file is not known to the
  check, and is dropped: write it into the type itself.
- `blazefw.server.ts` decides who may call (see "Who may call").

## Running a built app

```bash
vite build              # dist/: the site
vite build --ssr        # dist-server/server.js: the functions it calls
node dist-server/server.js
```

The second build needs `@blazefw/server` in the app's dependencies. The server
answers the calls and serves `dist/`, with `index.html` for client-side routes.
It reads `PORT` (default 3000). `server.mjs` is the name when `package.json`
doesn't say `"type": "module"`.

- Run both builds: the second uses a list that the first writes. It says what
  changed in between, and stops when a function on the list has.
- `.env` isn't read by itself. Use `node --env-file=.env dist-server/server.js`.
  The server names what the file sets and the process didn't get.
- With Vite's `base: "/app/"` the site is at `/app/`, and also at `/` for a proxy
  that takes the prefix off.
- Files go out compressed. Answers to calls don't, so that their size gives
  nothing away. Security headers other than `X-Content-Type-Options` are up to you
  or your proxy.
- When a function leaves a promise that fails, such as `audit(x)` without `await`,
  the server logs it with the function's name and goes on. An error thrown in a
  timer still ends the process, so run it under something that restarts it.
- Packages stay external, so `node_modules` has to be there at run time.
- **Every exported server function in a `.blazefw` file the site loads has a
  public address.** The build says so when nothing decides who may call them.

## Who may call

`blazefw.server.ts`, next to `vite.config.ts` or in `src/`, has what
`defineServer` returns as its default export. `vite dev` and the built server
both use it.

- `before({ fn, args, request, headers })` runs before every call. `args` are the
  checked arguments by name, `request` is the HTTP request without its body, and
  `headers` go out with the answer: `headers.append("set-cookie", ...)`.
- `throw new Refused(status, message)` stops the call, in `before` or in a server
  function. The browser gets both: `error.status` and the message. Any other
  error is a 500 without details.
- What `before` returns is what `server.context()` gives inside the function. To
  set a cookie there, return `headers` too.
- A `before` that returns nothing refuses every call, and a default export that
  isn't from `defineServer` stops the server from starting.

## Running in dev

- Server only: `pnpm --filter @blazefw/server dev` (tsx watch, port 3000).
- The demo app (`apps/web`) doesn't use this server in dev. `vite dev` answers its
  calls.
