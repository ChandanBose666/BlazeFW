# BlazeFW — Project Context for Claude

## What This Project Is
A high-performance JavaScript framework with a Rust compiler core. It aims to:
- Automatically split components into server/client bundles ("Fluid Execution")
- Provide a semantic UI primitive system (`<Stack>`, `<Text>`, `<Action>`, `<Input>`)
- Sync state via CRDT/WebAssembly with no manual fetch calls ("Zero-Fetch Sync")
- Offload 3rd-party scripts to a Web Worker sidecar (Partytown-style)

## Monorepo Structure
```
BlazeFW/
├── apps/
│   └── web/                  # The live demo: one .blazefw.tsx file, its two halves, and the call between them
├── packages/
│   ├── compiler/             # Rust crate — SWC-based AST analysis + WASM output
│   ├── crdt/                 # Rust crate — Automerge CRDT compiled to WASM (@blazefw/crdt)
│   ├── core/                 # TS runtime core — useSync hook + CRDT loader
│   ├── primitives/           # TS types: Stack/Text/Action/Input + BlazeRenderer<TNode>
│   ├── web/                  # Web renderer: maps primitives → HTML + inline styles
│   ├── native/               # Native renderer: maps primitives → React Native View/Text/Pressable/TextInput
│   ├── email/                # Email renderer: maps primitives → MSO-safe HTML strings (TNode=string)
│   ├── sidecar/              # Web Worker sidecar — offloads 3rd-party scripts, DOM proxy
│   └── inspector/            # DevTools overlay — color-coded server/client component map
├── docs/
│   └── action-plan.md        # Master task list (5 phases)
├── package.json              # Root — turbo dev/build/test scripts
├── pnpm-workspace.yaml       # Workspaces: packages/* and apps/*
└── turbo.json                # Pipeline: build depends on ^build; dev is persistent
```

## Tech Stack Decisions
| Layer | Choice | Reason |
|---|---|---|
| Package manager | pnpm | Workspace support, fast installs |
| Monorepo orchestration | Turborepo | Task caching, parallel execution, `dependsOn` ordering |
| Compiler | Rust + SWC | AST-level analysis, WASM output for browser use |
| Dev app | Vite | Fast HMR, plugin API for future blazefw-compiler integration |
| WASM bridge | wasm-bindgen | Standard Rust→JS interop |

## Rust Crate: packages/compiler
### Working versions (as of Task 2.1)
```toml
swc_core = { version = "59.0.1", features = ["ecma_parser", "ecma_ast", "ecma_visit", "__common"] }
serde = { version = "1", features = ["derive"] }
serde_json = "1"
wasm-bindgen = "0.2"
```

### Key lessons from version resolution
- `swc_core` versioning jumped from `0.x` to `59.x` — always run `cargo search swc_core` to find current version
- `swc_core 0.90` used `serde::__private` (removed in serde 1.0.172+) — incompatible with modern serde
- The `__common` feature must be explicitly enabled to access `swc_core::common::{FileName, SourceMap}`
- Do NOT add `swc_ecma_parser` or `swc_ecma_visit` as separate dependencies — they conflict with swc_core's internal versions
- `new_source_file()` requires owned data: pass `src.to_string()`, not `src` or `src.into()`

### Module structure
```
src/
├── lib.rs              — declares all modules
├── triggers.rs         — Trigger enum + CLIENT/SERVER_TRIGGERS constants
├── scanner.rs          — CapabilityScanner: detects browser globals
├── secret_scanner.rs   — SecretScanner: detects process.env + DB imports
└── slicer/
    ├── mod.rs          — re-exports Classifier, Transformer, SliceResult
    ├── classifier.rs   — two-pass AST classifier (5 DeclKinds)
    └── transformer.rs  — produces server/client JS via swc_ecma_codegen
```

### Vite plugin design decisions
- BlazeFW files use `.blazefw.tsx` / `.blazefw.tsx` extension to opt into slicing
- The plugin calls the Rust binary as a subprocess via `spawnSync` (stdin → stdout JSON)
- Binary resolution order: `BLAZEFW_COMPILER_BIN` env var → release build → debug build
- Results cached per file ID — cleared on HMR hot update
- SSR detection via `options?.ssr` (second argument of Vite's `load` and `transform` hooks)
- Source maps not yet emitted — pending swc codegen source map support (future task)
- `packages/vite-plugin` is a separate workspace package (`@blazefw/vite-plugin`)

### Slicer design decisions
- `DeclKind` has 5 variants: ServerOnly, ClientOnly, Shared, BoundaryCrossing, Mixed
- Classifier runs two passes: (1) direct trigger scan per declaration, (2) cross-boundary call graph analysis
- BoundaryCrossing = server fn called from client context → gets RPC stub in client bundle
- Mixed = same fn uses both browser APIs and server secrets → flagged as error
- `Str.value` in swc v59 is `Wtf8Atom` — use `.into()` for `String → Wtf8Atom` conversion (works via From impl)
- `Ident::new(sym, span, ctxt)` constructor takes 3 args in swc v59
- `BlockStmt` has a `ctxt: SyntaxContext` field in swc v59 — use `Default::default()`
- `param_types.rs`: parameter types become checks that `prepareArgs` in `@blazefw/server` runs. The compiler only sees text, so for types from other files it returns `wanted_types` and the plugin (`type-files.ts`) hands the files over, one step at a time, on stdin (`--types`): file sources don't fit on a Windows command line. A name means what it means in the file that uses it, so each file keeps its own table. A named type used more than once in a parameter is written once into its `defs` and referred to with `{ ref }` (models that link to each other would otherwise explode); `defs` names must be the same on every run, because the server build compares the checks with what the browser build wrote down. Only exported declarations are visible from another file. `target/release` is used before `target/debug`, so rebuild it before running the plugin's tests. When in doubt the check is `"any"` and listed: a wrong check refuses an honest call
- `reach.rs`: plain `fetch` works on both sides, so code that calls another site has to say which one (`process.env`, or `window.fetch`). What counts is where the call goes, not what looks like a key: a webhook's whole address is one. `Outside` says how an item calls out: `Own` address, `Given` (wherever its caller says, so the caller is looked at), `Package`, `Fetch`; `Address` is a constant other files build addresses from
- `address.rs`: where an address leads, through variables and constants, and whether a key is written into headers or key-named properties. It has to let ordinary login code pass: a rule that stops `fetch('/api/login')` gets switched off
- An unclear `fetch` isn't turned into a server function: that would make a public address that fetches for anyone, and break cookies and relative addresses
- Transformer uses `module.body.retain()` for filtering, `VisitMut` for RPC stub injection

## Completed Tasks
- [x] Task 1.1 — Monorepo initialized (pnpm + Turborepo)
- [x] Task 1.2 — Rust compiler crate created (packages/compiler)
- [x] Task 1.3 — Cargo.toml configured with swc_core, serde, wasm-bindgen
- [x] Task 1.4 — Dev pipeline configured (turbo dev with dependsOn + Vite config)
- [x] Task 2.1 — CapabilityScanner: detects window, document, localStorage
- [x] Task 2.2 — SecretScanner: detects process.env + DB imports (ESM + require + node: protocol)
- [x] Task 2.3 — Slicer: Classifier (5 DeclKinds + BoundaryCrossing detection) + Transformer (server/client JS output + RPC stubs)

- [x] Task 2.4 — Vite Plugin + Rust CLI binary (`blazefw-compiler`) with stdin/stdout JSON bridge

- [x] Task 3.1 — Core Interface: TypeScript types for `<Stack>`, `<Text>`, `<Action>`, `<Input>` + `BlazeRenderer<TNode>` contract
- [x] Task 3.2 — Web Renderer: `@blazefw/web` package — maps all four primitives to React/HTML using inline styles + CSS variables

## Web Renderer design decisions (Task 3.2)
- Package: `packages/web` (`@blazefw/web`), peer depends on React ^18 || ^19
- Styling strategy: inline styles for everything (colors, spacing, layout) so the renderer is self-contained — no Tailwind config required
- Colors: all `ColorToken` values resolve to `--blazefw-*` CSS custom properties; theme is injected at app root
- Spacing: `SpaceScale` integers map to Tailwind's 4px-unit convention (1→4px, 2→8px, etc.); `"Npx"` and `"N%"` strings pass through unchanged
- `BlazeRenderer<ReactElement>` is satisfied in `renderer.ts`; children cast is safe because React always passes ReactNode at runtime
- `Spinner` in Action is defined at module level (not inline) to avoid re-mount on each render
- Static style maps hoisted outside components to avoid object recreation per render
- Input bridges `onChange(value: string)` and `onSubmit(value: string)` to the native React event API
- Action renders `<a>` when `href` is set, `<button type="button">` otherwise; `link` variant skips size padding

- [x] Task 3.3 — Native Renderer: `@blazefw/native` — maps all four primitives to React Native components

## Native Renderer design decisions (Task 3.3)
- Package: `packages/native` (`@blazefw/native`), peer depends on React ^18||^19 + react-native >=0.72
- `@types/react-native` is deprecated — modern RN ships its own types; use `@types/react@^19`
- SpaceValue → dp numbers (unitless, 4dp-per-unit convention matching web renderer)
- ColorToken → resolved against DEFAULT_THEME (hex strings); exported so apps can read the palette
- No CSS custom properties in RN — DEFAULT_THEME is a plain Record<ColorToken, string>
- `as` prop (HTML element override) is web-only — silently ignored in native renderer
- `external` prop is web-only (target="_blank") — ignored in native; all URLs open via Linking
- Action uses `ActivityIndicator` for loading state (native spinner, no animation CSS needed)
- Input uses `aria-required` / `aria-invalid` (new-arch RN accessibility API, not deprecated `accessibilityRequired`)
- Icon slots render the raw icon string — intended to be swapped for an icon library in user code

- [x] Task 3.4 — Email Renderer: `@blazefw/email` — maps all four primitives to MSO-safe HTML strings
- [x] Task 4.1 — WASM Bridge: `@blazefw/crdt` — Automerge CRDT document compiled to WebAssembly via wasm-pack
- [x] Task 4.2 — useSync hook: `@blazefw/core` — React hook connecting CRDT doc to WebSocket transport
- [x] Task 4.3 — WebSocket transport: `@blazefw/sync-server` — binary CRDT sync server with broadcast, GC, and persistence
- [x] Task 4.4 — Optimistic rollbacks: rejection frame protocol (0xFF) in server + rollback logic in useSync hook

## Email Renderer design decisions (Task 3.4)
- TNode = string — the only renderer that doesn't use React; all functions return raw HTML strings
- No JSX in this package — pure TypeScript string composition
- Layout: `<table role="presentation">` always (flexbox unsupported in Outlook)
- Stack column → `<table><tr><td>` single-column; row → `<table><tr>` (children expected to be `<td>` elements)
- gap → applied as padding on the `<td>` (CSS `gap` not supported in email clients)
- Color: same DEFAULT_THEME hex strings as native (no CSS variables in email clients)
- Text children are run through `escapeHtml` to prevent injection; apostrophes are NOT escaped (not needed in text nodes, only in attributes)
- Action always renders as `<a>` (no `<button>` in email); defaults to `href="#"` when no href given
- Input renders a static visual placeholder only — label, underline field, error/hint text; no `<input>` tag
- `wrapDocument()` utility produces a full MSO-safe HTML document with preview text, centering shell table, MSO conditional comments
- 40 unit tests cover all four components + wrapDocument; pure string assertions, no DOM/jsdom required

- [x] Task 5.1 — Sidecar Worker: `@blazefw/sidecar` — Partytown-style Web Worker that intercepts `<script type="text/blazefw">` tags, proxies DOM access async via postMessage, 49 tests

## Sidecar Worker design decisions (Task 5.1)
- Package: `packages/sidecar` (`@blazefw/sidecar`), TypeScript ESM, no peer dependencies
- Opt-in via `<script type="text/blazefw" src="...">` — browser ignores unknown types, worker loads them
- **Async proxy** (Promise-based, not SharedArrayBuffer/Atomics) — simpler, no COOP/COEP headers required
- `buildProxy(path, pending, send)` — recursive Proxy with apply/set/get traps; accumulates path lazily, only sends message on call or set
- `buildWindowProxy` — window-shaped proxy; native Worker globals (fetch, setTimeout, Math, etc.) return `undefined` so the Worker uses its own implementations
- `handleProxyRequest(win, msg)` — main-thread executor: navigates path on real `window`, returns value; `set` is fire-and-forget (no reply)
- `collectSidecarScripts(container, scriptType)` — accepts a `ScriptContainer` interface so it's testable without jsdom
- Worker entry (`worker-entry.ts`) uses `fetch + new Function('window','document',…, src)` rather than `importScripts` — this is what gives us interception of DOM access (importScripts would run scripts in native worker scope where `window` doesn't exist)
- `MutationObserver` in `initSidecar` watches for scripts injected after page load (e.g. Google Tag Manager injecting pixels)
- Protocol: `WorkerToMain` = get/set/call; `MainToWorker` = response/error/load; type guards `isWorkerMessage` / `isMainMessage`
- 49 unit tests: protocol (15) + worker-proxy (19) + sidecar (15); all run in Node without jsdom

- [x] Task 5.2 — BlazeFW Inspector: `@blazefw/inspector` — browser DevTools overlay with color-coded component outlines + floating stats panel, 59 tests

## BlazeFW Inspector design decisions (Task 5.2)
- Package: `packages/inspector` (`@blazefw/inspector`), TypeScript ESM, browser-only (no Node peer deps)
- Opt-in via `data-blazefw-kind="server|client|shared|boundary|mixed"` on DOM elements (set by web renderer or compiler)
- Optional `data-blazefw-name` attribute for component display name
- **CSS-only outlines**: injects a single `<style>` element with `outline` rules — zero JS per-element, always correctly positioned, no scroll/resize listeners needed
- **`::after` kind badges**: CSS pseudo-element renders a colored label in the top-left of each annotated element; `position: relative !important` is added to the host (acceptable dev-tool tradeoff)
- `buildStylesheet(dataAttr)` — pure function, returns CSS string; fully testable without DOM
- `buildStatsRows(stats)` / `buildPanelContent(stats)` — pure HTML-string builders; testable without DOM
- `scanComponents(root, dataAttr)` — accepts `Scannable` interface (`querySelectorAll`) so it's testable without jsdom
- `initInspector(opts?)` — manages enable/disable/toggle/refresh/destroy lifecycle; installs `MutationObserver` to auto-refresh when DOM changes
- Panel: fixed-position bottom-right overlay, dark theme (`#1e1e2e`/Catppuccin palette), immune to host page CSS (all inline styles)
- `ALL_KINDS` is `Object.freeze()`'d — runtime immutable, not just TypeScript readonly
- 59 tests: types (8) + scanner (13) + styles (11) + panel (14) + inspector (13); uses `jest-environment-jsdom` for DOM tests

- [x] Task 5.3 — Snapshot Boundary: `@blazefw/snapshot` — React Error Boundary with automatic time-travel restore via ring buffer, 39 tests

## Snapshot Boundary design decisions (Task 5.3)
- Package: `packages/snapshot` (`@blazefw/snapshot`), TypeScript ESM, peer depends on React ^18||^19 + react-dom ^18||^19
- **`SnapshotBuffer<T>`** — generic fixed-capacity LIFO ring buffer; `push()` evicts oldest when at capacity, `pop()` returns newest (time-travel); `getAll()` returns a non-mutating copy newest-first
- **`SnapshotBoundary<T>`** — class component (hooks can't catch errors); uses `SnapshotBuffer` to record each successfully-rendered `snapshot` prop; on child throw: `componentDidCatch` pops the newest snapshot, calls `onRestore(data, meta)`, then `setState({ hasError: false })` — React batches these two state updates in one flush so children re-render with restored data without a flash of the fallback
- **Default fallback** hoisted outside class (`rendering-hoist-jsx`) — `DefaultFallback` function component, not recreated on every render
- **Conditional render** uses ternary not `&&` (`rendering-conditional-render`) for the error message `<pre>`
- **`RestoreMeta`** carries `timestamp`, `remaining` (snapshots left after this restore), and `error` — useful for telemetry and retry-limit UI
- Buffer exhaustion: when `pop()` returns `undefined` (all snapshots tried), `componentDidCatch` skips the `setState` reset → boundary stays in error state and renders `fallback` prop or `DefaultFallback`
- **`useSnapshot<T>(initial, opts?)`** — convenience hook; returns `{ value, setValue, boundaryProps }`; `setValue` uses functional setState (`rerender-functional-setstate`); `onRestore` wrapped in `useCallback([])` for a permanently stable reference that won't cause `SnapshotBoundary.componentDidUpdate` to re-record snapshots spuriously
- **jest-dom types**: uses `@testing-library/jest-dom/jest-globals` (ESM-compatible, augments `@jest/expect`) in `setupFilesAfterEnv`; ts-jest `diagnostics: false` avoids a module-augmentation resolution issue with the inline tsconfig — type safety is preserved for source files via the main tsconfig
- 39 tests: snapshot-buffer (17) + snapshot-boundary (14) + use-snapshot (8); uses `jest-environment-jsdom` + `@testing-library/react`

- [x] Task 6.1 — AccessibilityScanner (Rust): SWC AST visitor detecting 6 WCAG 2.1 AA rules, 20 tests

## AccessibilityScanner design decisions (Task 6.1)
- Module: `packages/compiler/src/accessibility_scanner.rs`, follows CapabilityScanner / SecretScanner pattern
- **swc_ecma_ast v21 API differences** from older swc versions:
  - `JSXAttrValue::Lit` no longer exists — string literal attributes use `JSXAttrValue::Str(Str)` instead
  - `Wtf8Atom` (the type of `Str.value`) does NOT implement `AsRef<str>` — use `.to_string_lossy()` (via `Deref` to `Wtf8`, which has `to_string_lossy() -> Cow<str>`)
  - Numeric literals in JSX expressions `{-1}` are `Expr::Unary { op: Minus, arg: Lit::Num }` — need to handle the unary case for negative tabindex
- **6 rules implemented**:
  - `missing-alt` (WCAG 1.1.1, Error) — `<img>` without any `alt` attribute; `alt=""` is intentionally valid (decorative images)
  - `unlabeled-action` (WCAG 4.1.2, Error) — `<Action>` with no text child and no `aria-label`/`aria-labelledby`
  - `heading-order` (WCAG 1.3.1, Warning) — heading level skips (e.g. h1→h3); decreasing levels (h2→h1) are fine
  - `missing-input-label` (WCAG 1.3.1, Error) — `<input>` / `<Input>` without `aria-label`, `aria-labelledby`, or `id`
  - `empty-link` (WCAG 2.4.4, Error) — `<a>` with no text content and no `aria-label`
  - `positive-tabindex` (WCAG 2.4.3, Warning) — `tabIndex` > 0 disrupts natural focus order
- `AccessibilityViolation` struct serialises to JSON via `serde::Serialize` (same output format as CLI + WASM consumers)
- Uses `Syntax::Typescript { tsx: true }` parser in tests (JSX is only valid in TSX/JSX files)
- `children_have_visible_text()` is a free recursive function (not a method) to avoid `Self` scope issues
- 20 unit tests: one positive + one negative per rule plus a clean-component integration test
- All 39 compiler tests pass (20 new + 19 existing)

- [x] Task 6.3 — Runtime utilities: `@blazefw/a11y` — useFocusTrap, useAnnouncer, SkipNav, useReducedMotion, VisuallyHidden, 51 tests

## A11y Runtime design decisions (Task 6.3)
- Package: `packages/a11y` (`@blazefw/a11y`), TypeScript ESM, peer depends on React ^18||^19
- **`useFocusTrap(ref, { enabled, onEscape })`** — attaches a keydown listener to the container (not document); Tab/Shift+Tab cycle through focusable elements, Escape calls the callback; restores focus to the previously-active element on cleanup; `onEscape` stored in a ref so callback identity changes don't restart the effect
- Focusable selector excludes `[disabled]` and `[inert]` subtrees; `offsetParent` check omitted — it breaks in jsdom and the inert check covers most visibility needs
- **`useAnnouncer({ politeness })`** — injects a `data-blazefw-announcer` div directly into `document.body` via `useEffect` (not a React-rendered component); DOM node is stable across announcements so screen readers track the same live region; `announce()` clears textContent then sets it after 50ms so repeating the same string still triggers a mutation event
- **`SkipNavLink` / `SkipNavContent`** — link is absolutely positioned at `top: -100%` until `:focus` moves it to `top: 0` via a one-time injected `<style>` tag (`#blazefw-skip-nav-styles`); deduplication check prevents double-injection; `SkipNavContent` uses `tabIndex={-1}` so it can receive programmatic focus without entering the natural tab order
- **`useReducedMotion()`** — guards against `window.matchMedia` not being a function (jsdom without mock, SSR) with `typeof window.matchMedia !== 'function'` check; returns `false` as safe default; subscribes to `change` events and cleans up on unmount
- **`VisuallyHidden`** — renders a tag (default `span`) with the classic 1px/clip/overflow hidden pattern; `as` prop is `ElementType` to accept any HTML element without a giant union type
- jsdom clip normalization: `rect(0, 0, 0, 0)` → `rect(0px, 0px, 0px, 0px)`; test uses `toMatch(/rect\(0/)` instead of exact string equality
- 51 unit tests: use-focus-trap (10) + use-announcer (8) + skip-nav (16) + use-reduced-motion (7) + visually-hidden (9); all run in jest-environment-jsdom

- [x] Task 6.4 — Test utilities + compliance reporter: `@blazefw/a11y/test` + `blazefw-a11y` CLI, 73 new tests (124 total in package)

## A11y Test + CLI design decisions (Task 6.4)
- **`@blazefw/a11y/test`** sub-export (`src/test/index.ts`) wraps axe-core for jest+jsdom: `runA11yAudit(container)`, `expectNoViolations(container)`, `renderWithA11y(ui)`, `formatViolations(violations)`; axe-core uses the global jsdom document provided by jest — no JSDOM setup needed in test files
- **`axe-core` + jsdom canvas**: axe-core's `color-contrast` rule calls `HTMLCanvasElement.getContext()` in jsdom, which logs a non-fatal `console.error` ("Not implemented"); this is a known limitation — tests still pass; suppress with `jest.spyOn(console, 'error').mockImplementation(() => {})` if needed
- **`auditHtml(html)` (CLI audit module)**: injects axe-core source into a JSDOM window via `dom.window.eval(axeSource)` so axe runs in the JSDOM sandbox; `createRequire(import.meta.url)` resolves the axe-core bundle path in ESM context; `@jest-environment node` docblock on audit tests prevents global jsdom conflicts
- **`blazefw-a11y` CLI**: uses Node.js built-in `parseArgs` from `node:util` (no third-party parser); entry at `src/cli/blazefw-a11y.ts` compiled to `dist/cli/blazefw-a11y.js`; shebang wrapper at `bin/blazefw-a11y.mjs` imports the compiled output (tsc does not reliably preserve shebangs)
- **`WCAG_CRITERIA`**: 50 WCAG 2.1 AA success criteria with `automation: 'full' | 'partial' | 'manual'`; `getCoverageStats()` aggregates by status and principle for the coverage report
- **`MANUAL_CHECKS`**: 20 high-priority human-review items; each has `criterionId`, `title`, and actionable `instructions`; always printed at the end of CLI output so devs cannot ignore the non-automatable ~60%
- **Reporter output order**: violations (sorted by impact: critical→serious→moderate→minor) → manual checklist → WCAG coverage table → one-line summary line; summary line always emitted last so it's visible in truncated CI logs
- **Build summary line**: `buildSummaryLine(violations)` exported separately so build systems can call it without running the full CLI

## Phase 6 complete ✅
All four tasks of Phase 6 (Accessibility Layer) are done:
- 6.1 Rust AST scanner — 20 tests
- 6.2 Enforced ARIA prop types — 45+ tests
- 6.3 Runtime utilities — 51 tests
- 6.4 Test utilities + CLI — 73 tests

## Optimistic rollback design decisions (Task 4.4)
- Protocol: server sends single byte 0xFF (REJECTION_FRAME) when a client may only read, or store.merge() throws (invalid bytes, over a limit), then the current document
- Client (`SyncSession`): `confirmed` is the last document from the server, `pending` the keys written since
- On a rejection frame the doc is reloaded from `confirmed`, `pending` is cleared and `onRollback(rejectedKeys)` fires
- Frames are handled one after the other: loading one is async
- REJECTION_FRAME constant exported from both `@blazefw/core` and `@blazefw/sync-server` — same value (0xFF) used by both sides

## WebSocket sync server design decisions (Task 4.3)
- Package: `packages/sync-server` (`@blazefw/sync-server`), pure Node.js, no React dependency
- Uses `ws` WebSocketServer + `@automerge/automerge` v3 (JS, not WASM — runs in Node without a browser)
- Access: `before({ request, collection, id })` returns "read" or "write" or throws `Refused`; the server doesn't start without it or `public: true`. `Origin` has to match the host name or `origins`. Asked again every `recheckSeconds` (access.ts)
- A refusal is close code 4000 + HTTP status, which ends the client's attempts; 1011 and 1013 don't
- Nothing a client sends may end the process: the `error` listener goes on the socket first, and `parseUrl` and `before` can't throw out of `handleConnection`
- `measure.ts` reads an Automerge file's column table to know its size in memory before loading it: 20 KB can unpack to 20 MB
- Protocol: connect → server sends full snapshot; subsequent binary frames = whole documents → merge + broadcast
- `file`: `FileStore` (file-store.ts) extends `DocumentStore`. One SQLite file through `node:sqlite`, because it brings atomic writes, recovery and a lock that the system frees after a crash. `locking_mode = EXCLUSIVE` keeps a second server out, `synchronous = FULL` makes a confirmed write survive a power cut
- Open documents are merged in memory. Changed ones are written together, at most every 100 ms (up to 1 s when writing is slow). A failed write stays queued and is tried again
- `maxFileBytes` (1 GB): checked before a change is merged, and the change is rejected. A full disk is different: changes wait in memory, because space may come back
- `secure_delete = ON`, so that `deleteDocument` leaves no text behind
- `compact.ts`: when everyone has left, a long document loses its history. Each value keeps the counter of the change that wrote it, so a page that was offline still merges right
- On by default, `sync-data/sync.db` in the working directory. The folder is made with a `.gitignore`, and the Vite plugin adds `sync.db*` to `server.fs.deny`. `file: false` turns it off
- No file yet and no way to make one: memory with a loud warning. A file with documents that can't be opened, or a `file` the app set: the server doesn't start
- Confirmations: a client that adds `?saved` to the address gets the text frame `{"saved":n}`, n = messages of this connection. Older clients never see one
- `DocumentStore`: in-memory Map keyed by `JSON.stringify([collection, id])` → Automerge document; `getBytes()`, `merge()`, `delete()`, `has()`, `size`
- `BlazeSyncServer`: wraps WebSocketServer; exposes `ready: Promise<void>` (await before connecting clients); `peerCount`, `documentCount`, `deleteDocument()`, `close()`
- Factory helpers: `createSyncServer(opts)` (standalone) and `attachSyncServer(httpServer, opts)` (shared port with Express/Fastify)
- GC: when last peer for a (collection, id) disconnects, the document leaves memory (`store.delete`), and stays in the file
- Broadcast excludes the sender — no echo
- URL scheme: `ws://<host>:<port>/sync/<collection>/<id>` — decoded with `decodeURIComponent`; invalid URLs close with code 4404
- `pathPrefix` configurable (default `/sync`)
- Test clients use `globalThis.WebSocket` (Node.js 22+ native) instead of the `ws` client — avoids ESM compat issues in `--experimental-vm-modules` mode

## useSync hook design decisions (Task 4.2)
- Package: `packages/core` (`@blazefw/core`), TypeScript ESM, peer depends on React ^18||^19
- `crdt-loader.ts` — singleton async loader for the WASM module; init runs exactly once even with concurrent hook mounts; uses a module-level promise to dedup concurrent calls
- `sync-session.ts` — `SyncSession`: one document from mount to unmount or switch, with its doc, socket, early writes and pending keys. Nothing is shared between two documents
- `use-sync.ts` — `useSync(collection, id, options?)` returns `[state, update, status, saved]`; all but `update` count only for the document asked for
  - `state`: `Record<string, string>` — snapshot of all root CRDT keys, updated on every incoming frame
  - `update(key, value)`: applies local change to doc, shows it, sends `doc.save()` bytes to server over WebSocket. Before the first frame it is kept, and applied unless the key already holds text
- `saved`: the server confirmed as many messages as this connection sent, and nothing waits to be sent
- WebSocket URL: `ws[s]://<host>/sync/<collection>/<id>?saved` (auto wss on HTTPS); overridable via `options.serverUrl`
- Every binary frame from the server is the whole document → merged via `CrdtDoc.merge()`
- Empty binary frame (0 bytes) = server signals empty doc → hooks dispatches ready with empty state
- WASM memory is freed (`doc.free()`) on hook unmount via `useEffect` cleanup
- `ws.binaryType = "arraybuffer"` — frames arrive as `ArrayBuffer`, converted to `Uint8Array` before CRDT calls
- Manual Jest mock at `__mocks__/@blazefw/crdt.js` + `moduleNameMapper` in jest.config.js — WASM cannot run in Node; mock provides the full API surface as no-ops; never affects runtime builds
- 16 unit tests: singleton loader, API surface, docToState, buildWsUrl (encoding, fallback), send/no-send based on WS ready state

## WASM Bridge design decisions (Task 4.1)
- Package: `packages/crdt` (`@blazefw/crdt`), Rust crate with `crate-type = ["cdylib", "rlib"]`
- Uses `automerge 0.8` with `features = ["wasm"]` — ships its own `js-sys`/`web-sys`/`wasm-bindgen` via feature flag
- `CrdtDoc` is a flat key-value document (root Automerge Map) — sufficient for component state sync
- API: `new()`, `get()`, `get_json()`, `set()`, `set_number()`, `set_bool()`, `delete()`, `save()`, `load()`, `merge()`, `keys()`
- `save()` → `Vec<u8>` / `Uint8Array` (Automerge binary format); `load()` and `merge()` both accept raw bytes
- `merge()` is CRDT-safe: concurrent writes resolve deterministically, no data lost
- Built with `wasm-pack build --target web --out-dir pkg` → outputs to `packages/crdt/pkg/`
- Workspace `package.json` at crate root wraps the `pkg/` output as `@blazefw/crdt`; `pnpm-workspace.yaml` picks it up via `packages/*`
- `turbo.json` already has `outputs: ["pkg/**"]` — WASM build artifacts are cached correctly
- automerge 0.8 API notes: range iterators yield `MapRangeItem`/`ListRangeItem` structs (not tuples); map values are `ValueRef<'_>` / `ScalarValueRef<'_>` (not `Value`/`ScalarValue`)
- 12 unit tests: new/empty, set+get string/number/bool, delete, missing key, save+load roundtrip, merge independent docs, concurrent merge, keys listing, get_json

## Turborepo Pipeline Logic
- `build` depends on `^build` — upstream packages build first
- `dev` depends on `^build` + persistent/uncached — compiler builds before Vite starts
- `outputs: ["dist/**", "pkg/**"]` — caches both TS and WASM build artifacts
- `outputs` also lists `dist-server/**`: without it a cached build would leave the demo's server half out, and `api/rpc.ts` couldn't be bundled
- `apps/web` takes `@blazefw/*` from npm (`npm:` specifiers), because Vercel has no Rust to build the compiler with. So changes to the packages reach the demo only after a release and a version bump there

## Environment Notes
- User is on Windows 11, uses Git Bash (MINGW64) inside VS Code
- `cargo` is NOT on Git Bash PATH by default — must run Rust commands in Windows CMD or fix with: `echo 'export PATH="/c/Users/Asus/.cargo/bin:$PATH"' >> ~/.bashrc`
- `pnpm` installed globally via `npm install -g pnpm`
- Rust installed via rustup-init.exe (not via VS Code rust-analyzer extension)

## Collaboration Preferences
- Test all Rust code with `cargo test` before declaring a task complete
- When version errors occur: use `cargo search <crate>` to find current version rather than guessing
- Explain the "why" behind architectural decisions, not just the "what"
- Complete any mentioned follow-up suggestions before moving to the next task
