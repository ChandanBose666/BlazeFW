# BlazeFW

> Write server and browser code in one file. BlazeFW's Rust compiler works out which is which and sends only the browser half to the browser.

BlazeFW eliminates entire categories of boilerplate by making the infrastructure invisible. Three pillars drive the design:

| Pillar | Problem it solves |
|---|---|
| **Fluid Execution** | No more `"use client"` / `"use server"` annotations — the compiler figures it out |
| **Semantic UI** | One component tree renders to Web, React Native, and Email simultaneously |
| **Zero-Fetch Sync** | No more `fetch()` — state syncs over a CRDT-powered WebSocket delta stream |

---

## Table of Contents

- [Why BlazeFW?](#why-blazefw)
- [Architecture Overview](#architecture-overview)
- [Pillar 1 — Fluid Execution](#pillar-1--fluid-execution-slicing-complete-rpc-bridge-in-phase-15)
- [Pillar 2 — Semantic UI](#pillar-2--semantic-ui-phase-3-complete)
- [Pillar 3 — Zero-Fetch Sync](#pillar-3--zero-fetch-sync-implemented-deployment-pending)
- [Pillar 4 — Sidecar Worker](#pillar-4--sidecar-worker-phase-51-complete)
- [Pillar 5 — BlazeFW Inspector](#pillar-5--blazefw-inspector-phase-52-complete)
- [Pillar 6 — Snapshot Boundary](#pillar-6--snapshot-boundary-phase-53-complete)
- [Phase 6 — Accessibility Layer](#phase-6--accessibility-layer-complete)
- [create-blazefw CLI](#create-blazefw-cli)
- [Monorepo Structure](#monorepo-structure)
- [Tech Stack](#tech-stack)
- [Getting Started](#getting-started)
- [Deployment](#deployment)
- [Build Status](#build-status)

---

## Why BlazeFW?

Modern web development forces developers to make the same decisions repeatedly:

- "Is this component a Server Component or a Client Component?"
- "Should I `fetch()` this data or use a state manager?"
- "How do I reuse this UI in my mobile app? In my transactional email?"

BlazeFW answers all three questions at the framework level — once — so you never have to again.

---

## Architecture Overview

```
BlazeFW/
├── packages/
│   ├── compiler/      ← Rust + SWC: parses your code, detects server/client boundaries
│   ├── vite-plugin/   ← Calls the Rust binary at build time, routes .blazefw.tsx files
│   ├── server/        ← Hono HTTP runtime answering the compiler's RPC calls
│   ├── primitives/    ← TypeScript type contracts for all four UI primitives
│   ├── web/           ← Renders primitives as React/HTML (inline styles + CSS vars)
│   ├── native/        ← Renders primitives as React Native View/Text/Pressable/TextInput
│   ├── email/         ← Renders primitives as MSO-safe HTML strings
│   ├── snapshot/      ← React Error Boundary with time-travel restore via ring buffer
│   └── a11y/          ← Accessibility runtime utilities, test helpers, blazefw-a11y CLI
└── apps/
    └── web/           ← the live demo: one file, its two halves, and the call between them
```

---

## Pillar 1 — Fluid Execution *(slicing complete; RPC bridge in Phase 1.5)*

The Rust compiler analyses every `.blazefw.tsx` file at build time using [SWC](https://swc.rs) and automatically produces two bundles — no annotations required.

### How It Works

Given a single mixed file:

```tsx
// components/UserDashboard.blazefw.tsx

import { db } from './db';                    // ← server trigger: ./db opens the database

export async function getUser(id: string) {   // called by UserCard: BoundaryCrossing
  return db.user.findUnique({ where: { id } });
}

export function UserCard({ userId }: { userId: string }) {
  window.analytics.track('view');             // ← client trigger (browser global)
  return <button onClick={() => getUser(userId)}>Load User</button>;
}
```

The compiler produces two outputs automatically:

**The server half** contains `getUser` and strips `UserCard`.

**The browser half** contains `UserCard` and replaces `getUser` with a call to the server:

```ts
export async function getUser(id) {
  return __blazefw_rpc('/api/__blazefw/getUser', { id });
}
```

> **Honest status:** the compiler emits this call, and `vite dev` answers it by
> running the server half. For production, `vite build --ssr` after `vite build`
> writes `dist-server/server.js`, which answers the calls and serves the site
> with `@blazefw/server` (see `packages/server/README.md`, "Running a built
> app"). Without a `blazefw.server.ts`, anyone may call every one of them.

### Who may call a server function

A server function has a public address, whatever the page shows. One file decides
who may use it:

```ts
// src/blazefw.server.ts
import { defineServer, Refused } from '@blazefw/server';

export default defineServer({
  async before({ request, fn }) {
    const user = await userFromCookie(request.headers.get('cookie'));
    if (!user && fn !== 'login') throw new Refused(401, 'Sign in first');
    return { user };
  },
});
```

```tsx
// any .blazefw.tsx file
import server from './blazefw.server';

export async function myOrders(limit: number) {
  const { user } = server.context();          // what `before` returned
  return db.orders.findMany({ where: { userId: user.id }, take: limit });
}
```

`limit` is checked too. The compiler turns the parameter types into checks that
run on the server: a call with the wrong type gets a 400, and properties the type
doesn't have are dropped. It reads types written in the same file and types
imported from other files (`import type`, `import * as T`, `export * from`, path
aliases, a package's `.d.ts`), with `Partial`, `Required`, `Pick`, `Omit`,
`Record`, `extends`, `&`, enums, generics such as `Page<Order>`, tuples, and types
that contain themselves.

What it can't read is passed on unchecked: `Date`, `Map`, `Set`, `{}` and empty
interfaces, mapped and conditional types, inferred types such as
`z.infer<typeof schema>`, a function's own type parameters, an interface that
shares its name with a class, and a package whose types can't be found (it looks
next to the package's JavaScript, at `types` and `exports` in its `package.json`,
and in `@types/...`). The server build lists those arguments. With
`blazefw({ uncheckedArgs: 'error' })` they stop the build instead.

Where TypeScript lets more through than the text of a type says, so does the
check: any number fits a number enum, and a value that fits several options of a
union keeps what any of them declares. A template literal type is checked as
text only, and the build says so.

One thing it can't see at all: a type that another file adds to with
`declare module './types' { interface User { role: string } }`. That `role` is
dropped from a call. Write such a property into the type itself.

Arguments and answers travel as JSON, whatever TypeScript says: a `Date` arrives as
a string, a `Map` or `Set` as `{}`, `undefined` and `NaN` as `null`, and a `bigint`
fails.

`vite dev` puts `.env` into `process.env` for server functions. A built server gets
its variables from where it runs: `node --env-file=.env dist-server/server.js`.

### Classification System

The Rust `Classifier` runs two passes over every declaration in the file:

| DeclKind | Meaning | Example trigger |
|---|---|---|
| `ServerOnly` | Uses server resources, or a value built from them | `process.env`, DB imports, `node:*` modules |
| `ClientOnly` | Uses browser APIs | `window`, `document`, `localStorage` |
| `Shared` | Pure logic, safe anywhere | Math, string utilities |
| `BoundaryCrossing` | Server fn called from client | Generates RPC stub automatically |
| `Mixed` | Both triggers in same fn | Flagged as a compile error |

The compiler reads one file at a time, so for `./db` the Vite plugin looks ahead:
it follows that import through your own files and into packages, and tells the
compiler which names lead to server code.

**What stays out of the browser**

- a function in a `.blazefw` file that uses `process`, a `node:*` module or a
  server package, and the values and imports only it needs
- anything it imports from your own files that does the same, however many files
  away, through index files, default and namespace imports
- a server package is one on the built-in list, or one whose browser build still
  loads something like `net` or `fs`. Add or remove packages with
  `blazefw({ packages: { server: [...], browser: [...] } })`
- the same code in source maps, which hold the browser half only, and in web
  workers

**What stops the build**

- a component that uses server code itself
- an ordinary file that the browser needs and that also uses a server package or
  reads `process.env`. Move the browser half to a file of its own. Variables that
  your Vite config replaces with `define` are fine
- a check that a visitor can skip. An exported function that only calls server
  functions runs in the browser, so this protects nothing:

  ```ts
  export async function adminClose(id: number) {
    const user = await me();
    if (user.role !== 'admin') throw new Error('Admins only');
    return closeAccount(id);      // anyone can call this one directly
  }
  ```

  Put the check inside `closeAccount`, or in `before`. When it isn't a check but
  part of how the page works, move the function to an ordinary file
- a `fetch` to another site that doesn't say where it runs. `fetch` works in the
  browser and on the server, so BlazeFW can't tell which you mean, and a key in it
  would be public:

  ```ts
  const KEY = '...';
  export async function refund(id: number) {
    return fetch(`https://pay.example/refund/${id}`, { headers: { authorization: KEY } });
  }
  ```

  - for the server, read the key or the address from `process.env` or a
    `*.server.ts` file. That makes it a server function, so return data
    (`(await fetch(...)).json()`) and not the response itself
  - for the browser, write `window.fetch` (`self.fetch` in a web worker)

  A public API without a key stops too, because a key can be anywhere in an
  address. The rule follows your own files and index files, and covers `WebSocket`
  and packages that call out by themselves, such as `axios` or an API client. If
  one of those belongs in the browser, move the function to an ordinary file, or
  allow the package everywhere with `packages.browser`. Packages that need React
  don't count.

  These pass, unless a key is written into the headers: a call to your site's own
  address (`fetch('/api/me')`, `axios.get('/api/me')`), and a function that goes
  where its caller says (`(url) => fetch(url)`), because then the caller is looked
  at. Components, hooks and code that uses `window` or `XMLHttpRequest` pass too:
  they only run in the browser, so don't put a key there
- a server function that isn't `async` and doesn't say it returns a `Promise`. The
  browser always gets a promise, and TypeScript would say otherwise

**What is not caught**

- a secret typed straight into an ordinary file that a page or component uses:
  `export const apiKey = "..."`. The `fetch` rule above only looks at the functions
  of `.blazefw` files and what they use. Read secrets from `process.env`, or name
  the file `*.server.ts`: nothing in it can reach the browser. That name is never
  needed for files that already show they are server code. The build also warns
  about strings with a telling format, such as `sk_live_...` or a database address
  with a password, but it can't know every format
- a key that the `fetch` rule can't see: one handed over while the app runs
  (`configure({ key: "..." })`, `setKey("...")`), one in the path of your own
  address or in its `URLSearchParams`, a helper loaded with `import.meta.glob` or
  `` import(`./${name}.ts`) ``, a CommonJS helper, and a package that hides its
  `fetch` well. `vite build` lists the functions that go to the browser by name
- a function that needs no server resource and calls nobody, but should not be
  public, such as a pricing rule or a signature made with `crypto.subtle`. It
  counts as shared code and is sent to the browser. `vite build` lists these
  functions by name
- an exported function that only calls another exported server function. Both
  sides can run it, so its text is sent to the browser: with an exported
  `query(sql)`, the SQL in `getUser` is public, and so is `query` itself. Don't
  export helpers like that one
- what a function returns. A whole database row takes the password hash along

### Server Triggers (detected by `SecretScanner`)

- `process` — environment variable access (`process.env.NODE_ENV` is allowed anywhere)
- Database imports: `prisma`, `drizzle`, `mongoose`, `pg`, `mysql2`, `better-sqlite3`, and more
- Node.js protocol imports: `node:fs`, `node:crypto`, etc.

### Client Triggers (detected by `CapabilityScanner`)

- Browser globals: `window`, `document`, `localStorage`, `sessionStorage`, `navigator`, `location`

### Vite Plugin

`@blazefw/vite-plugin` intercepts every `.blazefw.tsx` / `.blazefw.ts` file and routes it through the Rust binary (with a WASM fallback when Rust isn't installed) via a `stdin → stdout` JSON bridge. Results are cached per file ID and cleared on HMR update.

```ts
// vite.config.ts
import react from '@vitejs/plugin-react';
import { blazefw } from '@blazefw/vite-plugin';

export default {
  plugins: [react(), blazefw()],
};
```

---

## Pillar 2 — Semantic UI *(Phase 3, complete)*

Four semantic primitives — `Stack`, `Text`, `Action`, `Input` — describe *what* a UI element is, not *how* to render it. Each render target (`@blazefw/web`, `@blazefw/native`, `@blazefw/email`) maps them to its own native elements.

### The Four Primitives

#### `<Stack>` — universal layout

```tsx
<Stack direction="row" gap={4} padding={6} align="center" background="surface" radius="md">
  {children}
</Stack>
```

| Prop | Type | Description |
|---|---|---|
| `direction` | `"row" \| "column" \| "row-reverse" \| "column-reverse"` | Flex direction |
| `align` | `"start" \| "center" \| "end" \| "stretch" \| "baseline"` | Cross-axis alignment |
| `justify` | `"start" \| "center" \| "end" \| "between" \| "around" \| "evenly"` | Main-axis justification |
| `gap` | `SpaceValue` | Gap between children |
| `padding` / `paddingX` / `paddingY` / `paddingTop` / … | `SpaceValue` | Inner spacing |
| `background` | `ColorValue` | Background fill |
| `radius` | `"none" \| "sm" \| "md" \| "lg" \| "full"` | Border radius |
| `wrap` | `boolean` | Whether children wrap |
| `flex` | `number` | Flex grow factor |

#### `<Text>` — universal typography

```tsx
<Text variant="heading" as="h1" weight="bold" color="primary" align="center">
  Welcome to BlazeFW
</Text>
```

| Variant | Default tag | Style preset |
|---|---|---|
| `body` | `<p>` | 16px, relaxed line height |
| `caption` | `<span>` | 12px, muted |
| `label` | `<span>` | 14px, medium weight |
| `heading` | `<h2>` | 24px, semibold |
| `title` | `<h1>` | 20px, semibold |
| `display` | `<h1>` | 36px, bold |
| `code` | `<code>` | 14px, monospace |
| `overline` | `<span>` | 12px, uppercase, tracked |

Additional props: `size`, `weight`, `color`, `align`, `maxLines`, `underline`, `strikethrough`, `as` (web-only tag override).

#### `<Action>` — universal interactive

```tsx
<Action variant="primary" size="md" onPress={handleSubmit} loading={isSubmitting}>
  Submit
</Action>

<Action variant="link" href="https://github.com/ChandanBose666/BlazeFW" external>
  Learn more →
</Action>
```

| Variant | Appearance |
|---|---|
| `primary` | Filled, high-emphasis CTA |
| `secondary` | Outlined, medium-emphasis |
| `ghost` | No background, low-emphasis |
| `danger` | Destructive action (red fill) |
| `link` | Inline hyperlink appearance |

Sizes: `xs`, `sm`, `md`, `lg`. Additional props: `href`, `external`, `disabled`, `loading`, `fullWidth`, `radius`, color/padding overrides.

#### `<Input>` — universal form field

```tsx
<Input
  type="email"
  variant="outline"
  fieldLabel="Email address"
  placeholder="you@example.com"
  hint="We'll never share your email."
  error={errors.email}
  leadingIcon="✉"
  onChange={setEmail}
  required
/>
```

Types: `text`, `email`, `password`, `number`, `tel`, `url`, `search`.
Variants: `outline`, `filled`, `underline`.
Additional props: `fieldLabel`, `placeholder`, `value`, `multiline`, `rows`, `maxLength`, `required`, `disabled`, `readOnly`, `error`, `hint`, `leadingIcon`, `trailingIcon`, `onChange`, `onSubmit`.

---

### Design Token System

All spacing and color values use a design-token-shaped type system — no magic strings.

**`SpaceValue`** — maps to Tailwind's 4px-unit convention:

| Token | px equivalent |
|---|---|
| `0` | 0px |
| `1` | 4px |
| `2` | 8px |
| `4` | 16px |
| `6` | 24px |
| `8` | 32px |
| `"16px"` | 16px (passthrough) |
| `"50%"` | 50% (passthrough) |

**`ColorToken`** — semantic color names resolved by the active theme:

`background`, `surface`, `border`, `primary`, `primary-fg`, `secondary`, `secondary-fg`, `success`, `warning`, `danger`, `muted`, `muted-fg`

On **web** these resolve to CSS custom properties (`var(--blazefw-primary)`), letting you theme the entire UI by setting variables on `:root`. On **native** and **email** they resolve against a built-in `DEFAULT_THEME` palette (hex strings).

---

### The Three Render Targets

The `BlazeRenderer<TNode>` contract enforces that every target implements all four primitives:

```ts
interface BlazeRenderer<TNode> {
  Stack:  (props: StackProps)  => TNode;
  Text:   (props: TextProps)   => TNode;
  Action: (props: ActionProps) => TNode;
  Input:  (props: InputProps)  => TNode;
}
```

#### `@blazefw/web` — `TNode = ReactElement`

React components with inline CSS styles. No Tailwind dependency — works in any React app out of the box. Colors use CSS custom properties so the theme is overridable at the `:root` level.

```tsx
import { Stack, Text, Action, Input } from '@blazefw/web';

function LoginForm() {
  return (
    <Stack direction="column" gap={4} padding={6} background="surface" radius="md">
      <Text variant="title">Sign in</Text>
      <Input type="email" fieldLabel="Email" placeholder="you@example.com" />
      <Input type="password" fieldLabel="Password" placeholder="••••••••" />
      <Action variant="primary" fullWidth>Continue</Action>
    </Stack>
  );
}
```

#### `@blazefw/native` — `TNode = ReactElement`

React Native components. `SpaceValue` resolves to dp numbers, `ColorToken` resolves against `DEFAULT_THEME`. The `as` prop (HTML element override) is silently ignored. `href` opens via `Linking.openURL`. Loading states use `ActivityIndicator`.

```tsx
import { Stack, Text, Action, Input } from '@blazefw/native';

// Same primitives — identical props — renders natively on iOS/Android
function LoginForm() {
  return (
    <Stack direction="column" gap={4} padding={6} background="surface" radius="md">
      <Text variant="title">Sign in</Text>
      <Input type="email" fieldLabel="Email" placeholder="you@example.com" />
      <Action variant="primary" fullWidth>Continue</Action>
    </Stack>
  );
}
```

#### `@blazefw/email` — `TNode = string`

Pure HTML string output — no React. Layout uses `<table>` elements (Outlook-safe). All styles are inline. Interactive props (`onPress`, `onChange`) are silently ignored. Includes a `wrapDocument()` utility for full MSO-safe email documents.

```ts
import { Stack, Text, Action, wrapDocument } from '@blazefw/email';

const body = Stack({
  padding: 6,
  background: 'surface',
  children: [
    Text({ variant: 'heading', children: 'Reset your password' }),
    Text({ variant: 'body', children: 'Click the button below to reset your password.' }),
    Action({ variant: 'primary', href: 'https://example.com/reset', children: 'Reset Password' }),
  ],
});

const html = wrapDocument(body, {
  title: 'Password Reset',
  previewText: 'Reset your BlazeFW account password',
});
// → full MSO-safe HTML document, ready to send
```

---

## Pillar 3 — Zero-Fetch Sync *(implemented; deployment pending)*

Replace `fetch()` calls with a CRDT-powered WebSocket delta stream compiled to WebAssembly. No manual data fetching — state syncs automatically across all connected clients.

> **Honest status:** all four layers below are implemented and test-covered,
> but the sync server has not yet been deployed and operated under a real
> workload — that is the Phase 2 checkpoint of the server roadmap
> ([ADR-001](docs/adr/ADR-001-blazefw-runtime-model.md)).

```tsx
// What you'll write
const [board, update] = useSync('boards', boardId);
update('title', 'Launch');   // optimistic + synced to all peers instantly

// What BlazeFW does invisibly
// → opens a WebSocket to ws://<host>/sync/boards/<id>
// → receives the document (Automerge CRDT format) whenever someone changes it
// → applies them locally via WASM — deterministic conflict resolution
// → rolls back optimistically if the server sends a rejection frame (0xFF)
```

### Who may use a synced document

The sync server needs an answer to this before it starts. `before` is the same idea
as in `blazefw.server.ts`: it runs before anyone gets a document, sees the request,
and can throw `Refused`. What it returns is what this person may do.

```ts
import { createSyncServer, Refused } from '@blazefw/sync-server';

createSyncServer({
  port: 4000,
  async before({ request, collection, id }) {
    const user = await userFromCookie(request.headers.get('cookie'));
    if (!user) throw new Refused(401, 'Sign in first');
    const role = await roleOn(user, collection, id);
    if (role === 'editor') return 'write';
    if (role === 'viewer') return 'read';
    throw new Refused(403);
  },
});
```

`public: true` in its place lets everyone in. The page sees a refusal as the third
value of the hook: `const [board, update, status, saved] = useSync(...)`. The rest is in
[the sync server's README](packages/sync-server/README.md).

### Where synced documents are kept

In one SQLite file, `sync-data/sync.db` where the sync server was started. So they are
there after everyone has left and after a restart. `file: '/path/sync.db'` puts them
elsewhere, and `file: false` keeps none. The page knows when what it wrote is in the
file: that is `saved`. Three things to know:

- **Many hosts start each deploy with a fresh disk.** There, `file` has to be on a volume.
- **What people type stays on disk until you delete it**, with
  `server.deleteDocument(collection, id)`. The file takes up to 1 GB, or `maxFileBytes`.
  After that, changes that need more room are rejected.
- **It needs Node 22.13 or newer.** On an older one the server runs, keeps nothing, and
  says so when it starts.

**What sync doesn't do yet**

- it merges fields, not text. When two people change the same field while apart, one
  of the two values wins, for both
- every change sends the whole document with its history, so typing gets slower in a
  long one. The history goes when everyone has left. Until then, about 8,000 letters
  typed into one field is the limit

**Task 4.1** — `@blazefw/crdt`: Automerge (Rust) → WASM via `wasm-pack`; `CrdtDoc` API via `wasm-bindgen`
**Task 4.2** — `useSync` hook in `@blazefw/core`: connects React to WASM CRDT state over WebSocket
**Task 4.3** — `@blazefw/sync-server`: binary WebSocket server, per-document rooms, documents in a SQLite file
**Task 4.4** — Optimistic rollback: back to the server's last document on a 0xFF rejection frame

---

## Pillar 4 — Sidecar Worker *(Phase 5.1, complete)*

Third-party tracking scripts (analytics, tag managers, ad pixels) block the main thread and degrade Core Web Vitals. `@blazefw/sidecar` offloads them to a Web Worker — they run off the main thread and access the DOM via an async proxy.

```html
<!-- Before: blocks your main thread -->
<script src="https://www.googletagmanager.com/gtag.js"></script>

<!-- After: runs in a Web Worker -->
<script type="text/blazefw" src="https://www.googletagmanager.com/gtag.js"></script>
```

```ts
import { initSidecar } from '@blazefw/sidecar';

// Call once at app startup — picks up all <script type="text/blazefw"> tags
// and watches for any added dynamically (e.g. by a tag manager)
const sidecar = initSidecar({ workerUrl: '/sidecar.worker.js' });

// Clean up when done
sidecar.destroy();
```

### How It Works

```
Main thread                          Web Worker
─────────────────────────────────    ──────────────────────────────────────
<script type="text/blazefw">  ──► fetch(url) → new Function(source)
                                     runs script with proxy window/document
                                     ↓
window.dataLayer.push(…)  ◄──────── { type:'call', path:['dataLayer','push'], args }
return result  ──────────────────►  Promise resolves → script continues
```

- The Worker fetches each script's source and runs it via `new Function('window', 'document', …, source)` — our proxy objects are injected as `window` and `document`
- DOM property reads return sub-proxies lazily; function calls send a `call` message and return a `Promise`
- A `MutationObserver` catches scripts injected after page load (e.g. GTM auto-injecting pixels)
- Native Worker globals (`fetch`, `setTimeout`, `Math`, etc.) bypass the proxy — no overhead

---

## Pillar 5 — BlazeFW Inspector *(Phase 5.2, complete)*

`@blazefw/inspector` is a zero-dependency browser overlay for development that shows exactly which components are running on the server, which run on the client, and which cross the boundary — directly on your rendered page.

```ts
import { initInspector } from '@blazefw/inspector';

// Drop this in your dev entry point
const inspector = initInspector();

// Toggle with a keyboard shortcut
document.addEventListener('keydown', (e) => {
  if (e.altKey && e.key === 'i') inspector.toggle();
});

// Clean up on HMR dispose
if (import.meta.hot) {
  import.meta.hot.dispose(() => inspector.destroy());
}
```

Mark components in the DOM using the `data-blazefw-kind` attribute (set automatically by `@blazefw/web` or the compiler):

```tsx
// @blazefw/web adds this automatically based on compiler output
<div data-blazefw-kind="server" data-blazefw-name="UserCard">…</div>
<div data-blazefw-kind="client" data-blazefw-name="Button">…</div>
<div data-blazefw-kind="boundary" data-blazefw-name="useUserData">…</div>
```

### What you see

| Kind | Colour | Meaning |
|---|---|---|
| `server` | 🔵 Blue | Runs only on the server — no browser APIs |
| `client` | 🟠 Orange | Runs only in the browser — uses DOM/window |
| `shared` | 🟢 Green | Safe on both sides — pure logic |
| `boundary` | 🟣 Purple | Server fn called from client — RPC stub generated |
| `mixed` | 🔴 Red | Error — uses both server and client triggers |

A floating panel in the bottom-right corner shows a live count of each kind. It auto-updates via `MutationObserver` as components mount and unmount.

---

## Pillar 6 — Snapshot Boundary *(Phase 5.3, complete)*

`@blazefw/snapshot` is a React Error Boundary that automatically recovers from render errors by rewinding state through a ring buffer of previously-good snapshots — time-travel error recovery with zero configuration.

```tsx
import { SnapshotBoundary, useSnapshot } from '@blazefw/snapshot';

function Editor() {
  const { value, setValue, boundaryProps } = useSnapshot(initialDoc, { maxSnapshots: 10 });

  return (
    <SnapshotBoundary
      {...boundaryProps}
      onRestore={(data, meta) => {
        console.log(`Restored to snapshot. ${meta.remaining} remaining.`);
      }}
    >
      <DocumentEditor value={value} onChange={setValue} />
    </SnapshotBoundary>
  );
}
```

When `DocumentEditor` throws during render, the boundary automatically:

1. Pops the most recent good snapshot from the ring buffer
2. Calls `onRestore(data, meta)` with the restored data and diagnostics
3. Re-renders children with the restored state — no flash of the fallback UI

```tsx
// The ring buffer is also usable standalone
import { SnapshotBuffer } from '@blazefw/snapshot';

const buffer = new SnapshotBuffer<AppState>(5); // capacity = 5
buffer.push(stateV1);
buffer.push(stateV2);
buffer.push(stateV3);

const prev = buffer.pop();  // → stateV3 (newest first)
const all  = buffer.getAll(); // → [stateV3, stateV2, stateV1]
```

**`RestoreMeta`** carries `timestamp`, `remaining` (snapshots left after this restore), and `error` — useful for telemetry and retry-limit UI. When the buffer is exhausted, the boundary renders the `fallback` prop rather than looping.

---

## Phase 6 — Accessibility Layer *(complete)*

Phase 6 adds a multi-layer accessibility system to BlazeFW: compile-time WCAG scanning in the Rust AST, enforced ARIA prop types in the design system, runtime accessibility utilities for React, and a compliance CLI for auditing built HTML files.

### Task 6.1 — `AccessibilityScanner` (Rust)

The Rust compiler now includes an `AccessibilityScanner` SWC AST visitor that detects 6 WCAG 2.1 AA rules at compile time — before the code ever runs in a browser.

```rust
// Integrated into the compiler pipeline automatically.
// Violations surface as JSON alongside the sliced output.
```

| Rule ID | WCAG Criterion | Severity | What it catches |
|---|---|---|---|
| `missing-alt` | 1.1.1 | Error | `<img>` without any `alt` attribute (`alt=""` is valid — decorative) |
| `unlabeled-action` | 4.1.2 | Error | `<Action>` with no text child and no `aria-label`/`aria-labelledby` |
| `heading-order` | 1.3.1 | Warning | Heading level skips (h1 → h3); decreasing levels are fine |
| `missing-input-label` | 1.3.1 | Error | `<input>`/`<Input>` without `aria-label`, `aria-labelledby`, or `id` |
| `empty-link` | 2.4.4 | Error | `<a>` with no text content and no `aria-label` |
| `positive-tabindex` | 2.4.3 | Warning | `tabIndex > 0` disrupts natural focus order |

### Task 6.2 — Enforced ARIA Prop Types

`@blazefw/primitives` now enforces ARIA attributes at the TypeScript level across all three renderers. The `role` prop uses discriminated unions so only legal ARIA roles are accepted, and role-specific required attributes are enforced at compile time.

```tsx
// TypeScript error — 'menu' requires aria-label or aria-labelledby
<Action role="menu" />

// OK — required attribute provided
<Action role="menu" aria-label="Main navigation" />

// Full ARIA attribute set on all primitives
<Stack role="region" aria-label="Search results" aria-live="polite">
  <Text aria-level={2} role="heading">Results</Text>
</Stack>
```

### Task 6.3 — `@blazefw/a11y` Runtime Utilities

Five hooks and components for building fully-accessible React UIs:

#### `useFocusTrap` — keyboard focus management

```tsx
import { useFocusTrap } from '@blazefw/a11y';

function Modal({ isOpen, onClose }) {
  const ref = useRef<HTMLDivElement>(null);
  useFocusTrap(ref, { enabled: isOpen, onEscape: onClose });

  return (
    <div ref={ref} role="dialog" aria-modal>
      <button onClick={onClose}>Close</button>
      <input type="text" />
    </div>
  );
}
```

Cycles Tab/Shift+Tab within the container. Excludes `[inert]` subtrees. Focuses the first focusable element on enable; restores focus on disable.

#### `useAnnouncer` — screen reader announcements

```tsx
import { useAnnouncer } from '@blazefw/a11y';

function SearchResults({ count }) {
  const { announce } = useAnnouncer({ politeness: 'polite' });

  useEffect(() => {
    announce(`${count} results found`);
  }, [count]);
}
```

Injects a stable `aria-live` region directly into `document.body` — the same DOM node persists across announcements so screen readers track it reliably. Repeating the same message works via a 50ms clear + set cycle.

#### `SkipNavLink` / `SkipNavContent` — keyboard skip navigation

```tsx
import { SkipNavLink, SkipNavContent } from '@blazefw/a11y';

function Layout({ children }) {
  return (
    <>
      <SkipNavLink />          {/* visually hidden; appears on focus */}
      <Header />
      <SkipNavContent>        {/* <main tabIndex={-1}> */}
        {children}
      </SkipNavContent>
    </>
  );
}
```

`SkipNavLink` is positioned off-screen and slides into view on `:focus`. CSS is injected once into `<head>` with a dedup guard.

#### `useReducedMotion` — respect motion preferences

```tsx
import { useReducedMotion } from '@blazefw/a11y';

function AnimatedBanner() {
  const reduced = useReducedMotion();
  return (
    <div style={{ transition: reduced ? 'none' : 'transform 0.3s ease' }}>
      …
    </div>
  );
}
```

Subscribes to `prefers-reduced-motion: reduce` via `matchMedia`. SSR-safe — returns `false` when `window` is unavailable.

#### `VisuallyHidden` — accessible hidden content

```tsx
import { VisuallyHidden } from '@blazefw/a11y';

<button>
  <span aria-hidden>✕</span>
  <VisuallyHidden>Close dialog</VisuallyHidden>
</button>
```

Renders with 1px dimensions, absolute positioning, and `clip` — visible to screen readers, invisible to sighted users. The `as` prop accepts any HTML element (`span`, `p`, `h2`, etc.).

### Task 6.4 — Test Utilities + `blazefw-a11y` CLI

#### `@blazefw/a11y/test` — jest + axe-core helpers

```ts
import {
  runA11yAudit,
  expectNoViolations,
  renderWithA11y,
  formatViolations,
} from '@blazefw/a11y/test';

// In a jest + jsdom test file
it('has no accessibility violations', async () => {
  const { container } = render(<LoginForm />);
  await expectNoViolations(container);
});

// Or combine render + audit in one call
it('renders accessibly', async () => {
  const { violations } = await renderWithA11y(<LoginForm />);
  expect(violations).toHaveLength(0);
});
```

Uses axe-core directly in the jsdom environment. `expectNoViolations` throws a readable error listing every violation with impact, rule ID, help URL, and affected HTML nodes.

#### `blazefw-a11y` CLI — WCAG 2.1 AA compliance reporter

```bash
# Audit a built HTML file
npx blazefw-a11y dist/index.html

# JSON output for CI integration
npx blazefw-a11y dist/index.html --output json

# Non-blocking CI mode (always exit 0)
npx blazefw-a11y dist/index.html --exit-zero

# Custom axe tag filter
npx blazefw-a11y dist/index.html --tags wcag2a,wcag2aa
```

**Sample output:**

```
── VIOLATIONS (1) ───────────────────────────────────────────────────────────
  [CRITICAL] image-alt
  Images must have alternate text
  https://dequeuniversity.com/rules/axe/4.7/image-alt
  Affected nodes (1):
    • <img src="hero.jpg">
      Fix: Image element does not have an alt attribute

── MANUAL VERIFICATION REQUIRED (20 checks) ─────────────────────────────────
  □ 2.1.1  Keyboard — All functionality available via keyboard
  □ 1.4.1  Use of Color — Color not used as the only visual means of conveying info
  □ 2.4.7  Focus Visible — Keyboard focus indicator is visible
  … 17 more checks

── COVERAGE REPORT ──────────────────────────────────────────────────────────
  Principle        Full    Partial  Manual   Criteria
  Perceivable        1       10       7        18
  Operable           1        7       5        13
  Understandable     0        5       5        10
  Robust             0        1       3         4 (WCAG 2.1 additions counted here)
  ──────────────────────────────────────────────────────────────────────────
  TOTAL              2       23      25        50   (52% automated)

blazefw-a11y: ✗ 1 violation — 20 WCAG 2.1 AA manual checks required
```

The CLI injects axe-core into a JSDOM sandbox — no browser required. The WCAG coverage map tracks all 50 WCAG 2.1 A + AA success criteria with `full` / `partial` / `manual` automation status. Exit code is 1 when violations are found (overridable with `--exit-zero`).

---

## create-blazefw CLI

`create-blazefw` is the official scaffolding CLI for BlazeFW. It sets up a new project interactively — picking your pillars — so you only install the packages you actually need.

> All `@blazefw` packages are live on npm. Run `npx create-blazefw` to scaffold a new project instantly.

### `npx create-blazefw my-app`

```bash
npx create-blazefw my-app
```

```
┌  create-blazefw
│
◇  What is your project named?
│  my-app
│
◇  Which pillars do you want to include?  (space to select)
│  ◼ Zero-Fetch Sync      @blazefw/core + CRDT + WebSocket sync server
│  ◼ Sidecar Worker       @blazefw/sidecar — offloads 3rd-party scripts
│  ◼ BlazeFW Inspector      @blazefw/inspector — dev overlay (Alt+I)
│  ◼ Snapshot Boundary    @blazefw/snapshot — time-travel error recovery
│  ◼ Accessibility Layer  @blazefw/a11y + blazefw-a11y compliance CLI
│
◇  Package manager
│  ● pnpm  ○ npm  ○ yarn
│
◇  Project files created.
◇  Dependencies installed.
│
◆  Next steps
│
│  cd my-app
│  pnpm run dev
│
│  # Components in *.blazefw.tsx are auto-split into server/client bundles
│  # by @blazefw/compiler — no annotations needed. Docs & compiler setup:
│  #   https://github.com/ChandanBose666/BlazeFW
│
│  # [sync] Start the sync server in a separate terminal:
│    node src/sync-server.js
└
```

> `.blazefw.tsx` files are sliced by `@blazefw/compiler` — a WASM build ships with
> the package, so this works with **zero Rust setup**. Installing [Rust](https://rustup.rs)
> just makes the slicer run a bit faster (the native binary is preferred when present).

The project renders for the web. `@blazefw/native` and `@blazefw/email` have no
template yet; add them to a project by hand.

The generated project includes:

- `vite.config.ts` wired to `@blazefw/vite-plugin`
- `src/App.blazefw.tsx` — a page using semantic primitives, with a counter, cards for each active pillar, and a server function in the same file
- `build` and `start` scripts: the site in `dist/`, its server in `dist-server/`, and one command to run both
- Per-feature template files (`sync-server.js`, `sidecar-init.ts`, `SnapshotWrapper.tsx`, `a11y-setup.tsx`, etc.)
- A `package.json` with exactly the deps needed for the chosen features — nothing extra

### Adding a pillar later

If you skip a pillar at creation time, add it any time with:

```bash
# Add a single pillar
npx -p create-blazefw blazefw add sync

# Add multiple at once
npx -p create-blazefw blazefw add snapshot a11y

# Or let it prompt you interactively
npx -p create-blazefw blazefw add
```

The `add` command auto-detects your package manager (pnpm → yarn → npm), copies the feature's template files into your project, merges the new deps into `package.json`, and runs install — without touching any existing files.

---

## Monorepo Structure

```
BlazeFW/
├── apps/
│   └── web/                   The live demo, built with the released packages
├── packages/
│   ├── compiler/              Rust crate — SWC AST analysis + blazefw-compiler CLI binary
│   ├── vite-plugin/           @blazefw/vite-plugin — Vite integration
│   ├── server/                @blazefw/server — HTTP RPC runtime (Hono, Dockerised)
│   ├── primitives/            @blazefw/primitives — TypeScript type contracts
│   ├── web/                   @blazefw/web — Web renderer (React + inline styles)
│   ├── native/                @blazefw/native — Native renderer (React Native)
│   ├── email/                 @blazefw/email — Email renderer (HTML strings)
│   ├── crdt/                  @blazefw/crdt — Automerge CRDT compiled to WASM
│   ├── core/                  @blazefw/core — useSync hook + WASM loader
│   ├── sync-server/           @blazefw/sync-server — WebSocket binary sync server
│   ├── sidecar/               @blazefw/sidecar — Web Worker script offloader
│   ├── inspector/             @blazefw/inspector — DevTools overlay (server/client map)
│   ├── snapshot/              @blazefw/snapshot — Error Boundary with time-travel restore
│   ├── a11y/                  @blazefw/a11y — Accessibility utilities, test helpers, blazefw-a11y CLI
│   └── create-blazefw/     create-blazefw — interactive project scaffolding CLI
├── docs/
│   ├── action-plan.md         Task-by-task build plan
│   └── implementation-plan.md
├── CLAUDE.md                  Architecture decisions log
├── package.json               Root Turborepo scripts
├── pnpm-workspace.yaml
└── turbo.json
```

---

## Tech Stack

| Layer | Technology | Why |
|---|---|---|
| Package manager | pnpm | Workspace support, fast installs |
| Monorepo orchestration | Turborepo | Task caching, parallel execution, `dependsOn` ordering |
| Compiler core | Rust + SWC | AST-level analysis, zero-overhead, WASM output |
| WASM bridge | wasm-bindgen | Standard Rust → JS interop |
| Dev app | Vite | Fast HMR, plugin API for compiler integration |
| Web renderer | React 18/19 | Peer dep, inline styles |
| Native renderer | React Native ≥ 0.72 | Peer dep, StyleSheet-compatible objects |
| Email renderer | Zero deps | Pure TypeScript string composition |
| Accessibility testing | axe-core | Industry-standard WCAG rules engine |
| Language | TypeScript 5.4+ | Strict mode throughout |

---

## Prerequisites

- [Node.js](https://nodejs.org) 20.19+, or 22.12+ (what Vite 8 needs)
- [pnpm](https://pnpm.io) — `npm install -g pnpm`
- [Rust](https://rustup.rs) — required for the fastest builds (optional — a WASM fallback runs without it)

## Getting Started

### Option 1 — CLI *(recommended)*

```bash
npx create-blazefw my-app
cd my-app
pnpm dev
```

That's it. The CLI prompts you for the pillars to include, installs only what you need, and opens a working Dashboard. See [create-blazefw CLI](#create-blazefw-cli) for the full walkthrough.

---

### Option 2 — Clone the monorepo *(for contributors)*

Use this path if you want to contribute to the framework itself or run the full test suite.

```bash
# 1. Clone and install
git clone https://github.com/ChandanBose666/BlazeFW.git
cd BlazeFW
pnpm install

# 2. Build the Rust compiler (optional — improves build speed)
cd packages/compiler && cargo build --release && cd ../..

# 3. Run all tests
pnpm test

# 4. Start the Vite dev app
pnpm dev
```

**Run tests for individual packages:**

```bash
cd packages/compiler  && cargo test   # Rust slicer + a11y scanner  (100 tests)
cd packages/vite-plugin && pnpm test  # Vite plugin                 (52 tests)
cd packages/server    && pnpm test    # HTTP server                 (44 tests)
cd packages/crdt      && cargo test   # CRDT WASM bridge            (12 tests)
cd packages/web       && pnpm test    # Web renderer                (37 tests)
cd packages/email     && pnpm test    # Email renderer              (52 tests)
cd packages/core      && pnpm test    # useSync hook + loader       (45 tests)
cd packages/sync-server && pnpm test  # WebSocket sync server       (98 tests)
cd packages/sidecar   && pnpm test    # Sidecar Worker              (49 tests)
cd packages/inspector && pnpm test    # BlazeFW Inspector           (59 tests)
cd packages/snapshot  && pnpm test    # Snapshot Boundary           (39 tests)
cd packages/a11y      && pnpm test    # Accessibility Layer         (124 tests)
cd packages/create-blazefw && pnpm test  # Scaffolder                (23 tests)
cd apps/web           && pnpm test    # The live demo               (6 tests)
```

> **Windows note:** `cargo` is not on Git Bash's PATH by default. Either run Rust commands in Windows CMD, or add `export PATH="/c/Users/$USER/.cargo/bin:$PATH"` to your `~/.bashrc`.

---

## Deployment

### Static deployment (Vercel, Netlify, GitHub Pages)

BlazeFW supports static deployment without a Rust compiler installed. The build pipeline automatically falls back to a WASM compiler stub in CI environments where Rust is not available.

**Vercel (recommended):**

The repository is connected to Vercel's Git integration — every push to `main` triggers a production deploy automatically. A `vercel.json` at the root handles WASM MIME types and client-side routing.

```bash
# Manual deploy from CLI (optional)
npx vercel --prod
```

Live deployment: [blazefw.vercel.app](https://blazefw.vercel.app). It shows one file,
[`Ticket.blazefw.tsx`](apps/web/src/Ticket.blazefw.tsx), next to the two halves the
compiler made of it, and lets you call the server function.

The demo (`apps/web`) uses the released `@blazefw/*` packages from npm, not the ones
in this repository: Vercel has no Rust to build the compiler with. Its server half
is the output of `vite build --ssr`, run as a Vercel Function (`api/rpc.ts`). That is
for the demo only. For your own app, run the built server as a long-running process
([ADR-001](docs/adr/ADR-001-blazefw-runtime-model.md)).

**For static-only apps** (no real-time sync):

```ts
// vite.config.ts
import { blazefw } from '@blazefw/vite-plugin';

export default {
  plugins: [
    blazefw({
      sync: false,       // no WebSocket server needed for static deploy
      sidecar: true,     // Web Worker offloading still works statically
      inspector: false,  // dev overlay — not needed in production
      a11y: true,        // WCAG scanner and runtime utilities always on
    }),
  ],
};
```

### Full-stack deployment (with RPC + Zero-Fetch Sync)

The server half — `@blazefw/server` (HTTP RPC runtime) now, `@blazefw/sync-server` (CRDT WebSockets) in Phase 3 — runs as a single long-running container, per [ADR-001](docs/adr/ADR-001-blazefw-runtime-model.md). A production multi-stage `Dockerfile` ships at the repo root (`node:22-slim`, non-root, `HEALTHCHECK` on `/health`):

```bash
docker build -t blazefw-server .
docker run -p 3000:3000 blazefw-server
```

Target platforms:

- **Fly.io** — the chosen deploy target (server roadmap Phase 2)
- **Railway**
- **Cloudflare Durable Objects** — future roadmap target for the sync server

### CI pipeline

A GitHub Actions workflow (`.github/workflows/deploy.yml`) runs on every push and PR to `main` with three jobs: the monorepo build without Rust (confirming the WASM fallback path), the `create-blazefw` scaffold E2E with the real compiler, and the server job — `@blazefw/server` unit tests plus a Docker image build smoke-tested against `/health` and the RPC route.

---

## Build Status

### Phase 1 — Environment Setup ✅

| Task | Description |
|---|---|
| 1.1 | Monorepo setup (pnpm + Turborepo) |
| 1.2 | Rust compiler crate initialised |
| 1.3 | Cargo.toml: swc_core 59.x, serde, wasm-bindgen |
| 1.4 | Dev pipeline: Turborepo `dependsOn` + persistent Vite watcher |

### Phase 2 — Fluid Execution ✅ *(slicing — RPC fetch-stub emission is Phase 1.5)*

| Task | Description |
|---|---|
| 2.1 | `CapabilityScanner` — detects `window`, `document`, `localStorage` |
| 2.2 | `SecretScanner` — detects `process.env`, DB imports, `node:` protocol |
| 2.3 | `Slicer` — Classifier (5 DeclKinds) + Transformer + placeholder RPC stub injection |
| 2.4 | `@blazefw/vite-plugin` + `blazefw-compiler` CLI binary |

### Phase 3 — Semantic UI ✅

| Task | Description |
|---|---|
| 3.1 | `@blazefw/primitives` — TypeScript type contracts for all four primitives |
| 3.2 | `@blazefw/web` — Web renderer (React, inline styles, CSS custom properties) |
| 3.3 | `@blazefw/native` — Native renderer (React Native, dp units, DEFAULT_THEME) |
| 3.4 | `@blazefw/email` — Email renderer (HTML strings, MSO-safe, 52 tests) |

### Phase 4 — Zero-Fetch Sync ✅ *(implemented; production deployment pending)*

| Task | Description |
|---|---|
| 4.1 | WASM bridge — Automerge Rust → WASM via wasm-pack |
| 4.2 | `useSync` hook — connects UI to WASM CRDT state |
| 4.3 | WebSocket binary transport — delta broadcast server |
| 4.4 | Optimistic rollbacks — revert local state on rejection |

### Phase 5 — Sidecar & Polish ✅

| Task | Status | Description |
|---|---|---|
| 5.1 | ✅ | `@blazefw/sidecar` — Partytown-style Web Worker offloads 3rd-party tracking scripts (49 tests) |
| 5.2 | ✅ | `@blazefw/inspector` — browser DevTools overlay with color-coded server/client map (59 tests) |
| 5.3 | ✅ | `@blazefw/snapshot` — React Error Boundary with time-travel restore via ring buffer (39 tests) |

### Phase 6 — Accessibility Layer ✅

| Task | Status | Description |
|---|---|---|
| 6.1 | ✅ | `AccessibilityScanner` (Rust) — SWC AST visitor detecting 6 WCAG 2.1 AA rules (20 tests) |
| 6.2 | ✅ | Enforced ARIA prop types in `@blazefw/primitives` + all three renderers (45+ tests) |
| 6.3 | ✅ | `@blazefw/a11y` runtime utilities — `useFocusTrap`, `useAnnouncer`, `SkipNav`, `useReducedMotion`, `VisuallyHidden` (51 tests) |
| 6.4 | ✅ | `@blazefw/a11y/test` axe-core helpers + `blazefw-a11y` compliance reporter CLI with WCAG coverage map (124 tests) |

### Server Runtime — Week 1 ✅ *(server roadmap, [ADR-001](docs/adr/ADR-001-blazefw-runtime-model.md))*

| Gate | Description |
|---|---|
| 0 | ADR-001 accepted (long-running container, Fly.io target); RPC wire contract documented |
| 1 | `@blazefw/server` — Hono + `/health` (status, uptime, version) |
| 2 | Middleware spine — request-id, structured JSON logging, no-leak error handler |
| 3 | `POST /api/__blazefw/:fnName` RPC route + function registry (15 tests) |
| 4 | Web → server round trip via Vite dev proxy |
| 5 | Production Dockerfile — multi-stage, `node:22-slim`, non-root, HEALTHCHECK |

Next on the server roadmap: Fly.io deploy + operations (Phase 2), compiler
RPC-stub emission + registry manifest (Phase 1.5).

---

## Contributing

This project is in active early development — the architecture is being established phase by phase. See [`docs/action-plan.md`](docs/action-plan.md) for the full task list.
