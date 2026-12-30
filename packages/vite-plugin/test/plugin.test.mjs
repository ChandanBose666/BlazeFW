// Builds small apps with the real compiler and Vite, then reads the output.
// Needs the native compiler or its WASM build (`pnpm build` makes the former).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { request } from "node:http";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build, createLogger, createServer, resolveConfig } from "vite";
import { blazefw } from "../dist/index.js";
import { SERVER_MODULES, isServerModule } from "../dist/server-modules.js";
import { manifestAbove, typesFileOf } from "../dist/type-files.js";

const dirs = [];
let server;
let base;
after(async () => {
  await server?.close();
  dirs.forEach((d) => rmSync(d, { recursive: true, force: true }));
});

function app(files, options) {
  const root = mkdtempSync(join(tmpdir(), "blazefw-plugin-"));
  dirs.push(root);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  return {
    root,
    configFile: false,
    logLevel: "silent",
    // Or Vite looks for a config on disk, possibly after the test has cleaned up.
    css: { postcss: {} },
    esbuild: { jsx: "transform", jsxFactory: "h", tsconfigRaw: {} },
    plugins: [blazefw({ sync: false, inspector: false, ...options })],
  };
}

/** Bundles `files` (entry: main.tsx) and returns the browser code as one string. */
async function bundle(files, options, onwarn) {
  const config = app(files, options);
  const { root } = config;
  await build({
    ...config,
    build: { minify: false, rollupOptions: { input: join(root, "main.tsx"), onwarn } },
  });
  const assets = join(root, "dist", "assets");
  return readdirSync(assets).map((f) => readFileSync(join(assets, f), "utf8")).join("\n");
}

const MAIN = `import { App } from "./App.blazefw";\nconst h = (...a: unknown[]) => a;\nconsole.log(h, App);`;
const COMPONENT = `declare const h: any;\nexport function App() { return <button onClick={() => getUser("1")}>Load</button>; }`;

const RPC_APP = {
  "Api.blazefw.tsx": `
export async function join(book: string, copies = 1, ...tags: string[]) { return { key: process.env.TEST_KEY, book, copies, tags }; }
export async function boom() { throw new Error("internal detail " + process.env.TEST_KEY); }
async function hidden() { return process.env.TEST_KEY!.length; }
export function A() { return <button onClick={() => hidden()}>n</button>; }`,
};

before(async () => {
  process.env.TEST_KEY = "k1";
  server = await createServer({
    ...app(RPC_APP),
    server: { port: 0, host: "127.0.0.1", ws: false },
    optimizeDeps: { noDiscovery: true },
  });
  await server.listen();
  base = `http://127.0.0.1:${server.httpServer.address().port}`;
  // The browser asks for the file first; that is what makes its functions known.
  await (await fetch(`${base}/Api.blazefw.tsx`)).text();
});

test("dev doesn't serve the documents of the sync server, whatever the app's own list says", async () => {
  for (const deny of [undefined, ["*.key"]]) {
    const config = app({ "main.tsx": "1;", "notes.txt": "public", ".env": "PRIVATE", "a.key": "PRIVATE" });
    mkdirSync(join(config.root, "sync-data"));
    for (const name of ["sync.db", "sync.db-wal"]) writeFileSync(join(config.root, "sync-data", name), "PRIVATE");
    const server = { port: 0, host: "127.0.0.1", fs: { allow: [config.root], ...(deny && { deny }) } };
    const dev = await createServer({ ...config, css: { postcss: {} }, server });
    try {
      await dev.listen();
      const read = async (path) => (await fetch(`http://127.0.0.1:${dev.httpServer.address().port}/${path}`)).text();
      assert.equal(await read("notes.txt"), "public");
      const absolute = `@fs/${config.root.replaceAll("\\", "/").replace(/^\//, "")}/sync-data`;
      for (const path of ["sync-data/sync.db", "sync-data/sync.db-wal", "sync-data/sync.db?raw", "sync-data/sync.db?import&raw", "sync-data/%73ync.db", "sync-data/SYNC.DB", `${absolute}/sync.db`, `${absolute}/sync.db?raw`, `${absolute}/sync.db?import&raw`, deny ? "a.key" : ".env"]) {
        assert.doesNotMatch(await read(path), /PRIVATE/, path);
      }
    } finally {
      await dev.close();
    }
  }
});

test("dev still refuses everything that Vite refuses by itself", async () => {
  const denied = async (plugins) => {
    const { root } = app({ "main.tsx": "1;" });
    return (await resolveConfig({ root, configFile: false, logLevel: "silent", plugins }, "serve")).server.fs.deny;
  };
  const [without, within] = [await denied([]), await denied([blazefw({ sync: false, inspector: false })])];
  assert.ok(without.length > 0);
  assert.deepEqual(without.filter((pattern) => !within.includes(pattern)), []);
});

test("an edited .blazefw file reloads the page once, with the new code", async () => {
  const config = app({ "Page.blazefw.tsx": 'export const word = "before";', "main.tsx": 'import { word } from "./Page.blazefw";\nconsole.log(word);' });
  const dev = await createServer({ ...config, css: { postcss: {} }, server: { port: 0, host: "127.0.0.1" } });
  try {
    await dev.listen();
    const read = async (file) => (await fetch(`http://127.0.0.1:${dev.httpServer.address().port}/${file}`)).text();
    await read("main.tsx");
    assert.match(await read("Page.blazefw.tsx"), /before/);
    const sent = [];
    const send = dev.ws.send;
    dev.ws.send = (...args) => { sent.push(args[0].type); send.apply(dev.ws, args); };
    writeFileSync(join(config.root, "Page.blazefw.tsx"), 'export const word = "after";');
    for (let i = 0; i < 100 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(sent, ["full-reload"]);
    assert.match(await read("Page.blazefw.tsx"), /after/);
  } finally {
    await dev.close();
  }
});

test("vite dev serves the sync engine's WASM file", async () => {
  // Laid out like the npm packages: core loads crdt, crdt loads the file next to it.
  const config = app({
    "node_modules/@blazefw/core/package.json": '{"name":"@blazefw/core","version":"1.0.0","type":"module","main":"i.js"}',
    "node_modules/@blazefw/core/i.js": 'export const load = async () => (await import("@blazefw/crdt")).default();',
    "node_modules/@blazefw/crdt/package.json": '{"name":"@blazefw/crdt","version":"1.0.0","type":"module","main":"i.js"}',
    "node_modules/@blazefw/crdt/i.js": 'export default () => fetch(new URL("engine.wasm", import.meta.url));',
    "node_modules/@blazefw/crdt/engine.wasm": "\0asm",
    "main.tsx": 'import { load } from "@blazefw/core";\nload();',
    "index.html": '<script type="module" src="/main.tsx"></script>',
  });
  const dev = await createServer({ ...config, css: { postcss: {} }, server: { port: 0, host: "127.0.0.1", ws: false } });
  try {
    await dev.listen();
    const base = `http://127.0.0.1:${dev.httpServer.address().port}`;
    // Follow the imports the way a browser does.
    const next = async (url, pattern) => new URL(pattern.exec(await (await fetch(new URL(url, base))).text())[1], new URL(url, base)).href;
    const core = await next("/main.tsx", /from "([^"]+)"/);
    const crdt = await next(core, /import\("([^"]+)"\)/);
    const wasm = await fetch(new URL("engine.wasm", crdt));
    assert.equal(wasm.headers.get("content-type"), "application/wasm");
  } finally {
    await dev.close();
  }
});

test("server code and what it uses stay out of the browser bundle", async () => {
  const js = await bundle({
    "main.tsx": MAIN,
    "App.blazefw.tsx": `import pg from "pg";
import { rule } from "./rule";
const pool = new pg.Pool({ connectionString: "postgres://admin:hunter2@db/prod" });
export async function getUser(id: string) { return pool.query(rule + id); }
${COMPONENT}`,
    "rule.ts": `console.log("rule file ran"); export const rule = "select secret_rule";`,
  });
  for (const secret of ["hunter2", "secret_rule", "rule file ran", "node_modules/pg"]) {
    assert.ok(!js.includes(secret), `${secret} is in the bundle`);
  }
  assert.match(js, /getUser/);
});

const SECRET = "postgres://admin:hunter2@db/prod";
const DB = `import pg from "pg";\nexport const db = new pg.Pool({ connectionString: "${SECRET}" });`;
const useDb = (statement, expr = "db") => `${statement}
export async function getUser(id: string) { return ${expr}.query(id); }
${COMPONENT}`;

// Every way of reaching a helper file that opens a database.
for (const [name, files] of Object.entries({
  "a named import": { "App.blazefw.tsx": useDb(`import { db } from "./db";`), "db.ts": DB },
  "a renamed import": { "App.blazefw.tsx": useDb(`import { db as d } from "./db";`, "d"), "db.ts": DB },
  "a namespace import": { "App.blazefw.tsx": useDb(`import * as store from "./db";`, "store.db"), "db.ts": DB },
  "a default import": {
    "App.blazefw.tsx": useDb(`import db from "./db";`),
    "db.ts": DB.replace("export const db =", "const db =") + "\nexport default db;",
  },
  "an index file": {
    "App.blazefw.tsx": useDb(`import { db } from "./lib";`),
    "lib/index.ts": `export * from "./db"; export { x } from "./x";`,
    "lib/db.ts": DB,
    "lib/x.ts": `export const x = 1;`,
  },
  "two files, with the password in the first": {
    "App.blazefw.tsx": useDb(`import { db } from "./db";`),
    "db.ts": `import { connect } from "./connect"; export const db = connect("${SECRET}");`,
    "connect.ts": `import pg from "pg"; export const connect = (url: string) => new pg.Pool({ connectionString: url });`,
  },
  "files that import each other": {
    "App.blazefw.tsx": useDb(`import { db } from "./a";`),
    "a.ts": `import { open } from "./b"; export const url = "${SECRET}"; export const db = open();`,
    "b.ts": `import pg from "pg"; import { url } from "./a"; export const open = () => new pg.Pool({ connectionString: url });`,
  },
  "a helper that reads the environment": {
    "App.blazefw.tsx": useDb(`import { db } from "./db";`),
    "db.ts": `const url = process.env.DB ?? "${SECRET}"; export const db = { query: (q: string) => url + q };`,
  },
})) {
  test(`a database in a helper file stays on the server: ${name}`, async () => {
    const js = await bundle({ "main.tsx": MAIN, ...files });
    assert.ok(!js.includes("hunter2"), "the password is in the bundle");
    assert.match(js, /__blazefw_rpc\("\/api\/__blazefw\/getUser"/);
  });
}

test("a site with an index.html builds", async () => {
  const config = app({
    "index.html": `<div id="root"></div><script type="module" src="/main.tsx"></script>`,
    "main.tsx": MAIN,
    "App.blazefw.tsx": useDb(`import { db } from "./db";`),
    "db.ts": DB,
  });
  await build(config);
  const assets = join(config.root, "dist", "assets");
  const js = readdirSync(assets).map((f) => readFileSync(join(assets, f), "utf8")).join("\n");
  assert.ok(js.includes("getUser") && !js.includes("hunter2"));
});

test("a component may use the browser half of a mixed app", async () => {
  const js = await bundle({
    "main.tsx": MAIN,
    "App.blazefw.tsx": `import { db } from "./db";
import { title } from "./title";
export async function getUser(id: string) { return db.query(title(id)); }
export function App() { return <button onClick={() => getUser("1")}>{title("Load")}</button>; }
declare const h: any;`,
    "db.ts": DB,
    "title.ts": `export const title = (s: string) => "shown:" + s;`,
  });
  assert.ok(!js.includes("hunter2"));
  assert.match(js, /shown:/);
});

test("a component that uses a server helper itself stops the build", async () => {
  await assert.rejects(
    bundle({
      "main.tsx": MAIN,
      "App.blazefw.tsx": `import { db } from "./db";
declare const h: any;
export function App() { return <p>{db.query("1")}</p>; }`,
      "db.ts": DB,
    }),
    (e) => /`App`/.test(e.message) && /\.\/db/.test(e.message),
  );
});

test("an ordinary file with a browser half and a server half stops the build", async () => {
  await assert.rejects(
    bundle({
      "main.tsx": MAIN,
      "App.blazefw.tsx": `import { db, label } from "./db";
declare const h: any;
export async function getUser(id: string) { return db.query(id); }
export function App() { return <button onClick={() => getUser("1")}>{label}</button>; }`,
      "db.ts": `${DB}\nexport const label = "Load";`,
    }),
    /db\.ts imports "pg", which only works on the server/,
  );
});

test("an ordinary file outside the split that uses a server package stops the build", async () => {
  await assert.rejects(
    bundle({ "main.tsx": `import { db } from "./db"; console.log(db);`, "db.ts": DB }),
    /db\.ts imports "pg", which only works on the server/,
  );
});

// A package nobody listed. It opens a socket, two files in.
const ACME = {
  "node_modules/acme-db/package.json": `{"name":"acme-db","type":"module","main":"index.js"}`,
  "node_modules/acme-db/index.js": `export { open } from "./socket.js";`,
  "node_modules/acme-db/socket.js": `import net from "net"; export const open = (url) => ({ query: (q) => net.connect(url + q) });`,
  "App.blazefw.tsx": useDb(`import { db } from "./db";`),
  "db.ts": `import { open } from "acme-db"; export const db = open("${SECRET}");`,
  "main.tsx": MAIN,
};

test("a package that isn't on the list is recognised by what it loads", async () => {
  assert.ok(!(await bundle(ACME)).includes("hunter2"));
});

test("a package with a browser version is left alone", async () => {
  const js = await bundle({
    ...ACME,
    "node_modules/acme-db/package.json": `{"name":"acme-db","type":"module","main":"index.js","browser":{"./socket.js":"./web.js"}}`,
    "node_modules/acme-db/web.js": `export const open = (url) => ({ query: (q) => "web:" + url + q });`,
    "App.blazefw.tsx": `import { db } from "./db";
declare const h: any;
export function App() { return <p>{db.query("1")}</p>; }`,
  });
  assert.match(js, /web:/);
});

test("the packages option overrides the guess, both ways", async () => {
  const quiet = {
    ...ACME,
    "node_modules/acme-db/socket.js": `export const open = (url) => ({ query: (q) => "quiet:" + url + q });`,
  };
  // Nothing in this package says "server", so only the app can.
  assert.ok((await bundle(quiet)).includes("quiet:"));
  const js = await bundle(quiet, { packages: { server: ["acme-db"] } });
  assert.ok(!js.includes("quiet:") && !js.includes("hunter2"));

  const direct = {
    "main.tsx": MAIN,
    "App.blazefw.tsx": `import { sign } from "jsonwebtoken";
declare const h: any;
export function App() { return <p>{sign("1")}</p>; }`,
    "node_modules/jsonwebtoken/package.json": `{"name":"jsonwebtoken","type":"module","main":"index.js"}`,
    "node_modules/jsonwebtoken/index.js": `export const sign = (x) => "signed:" + x;`,
  };
  await assert.rejects(bundle(direct), /jsonwebtoken/);
  assert.match(await bundle(direct, { packages: { browser: ["jsonwebtoken"] } }), /signed:/);
});

test("dev: a helper that starts using a database moves to the server", async () => {
  const config = app({
    "node_modules/acme-db/package.json": ACME["node_modules/acme-db/package.json"],
    "node_modules/acme-db/index.js": `import net from "net"; export const open = () => ({ query: (q) => typeof net.connect + " row " + q });`,
    "Dev.blazefw.tsx": useDb(`import { db } from "./db";`),
    "db.ts": `export const db = { query: (q: string) => "plain" + q };`,
  });
  const dev = await createServer({
    ...config,
    server: { port: 0, host: "127.0.0.1", ws: false },
    optimizeDeps: { noDiscovery: true },
  });
  await dev.listen();
  try {
    const browserCode = async () => (await dev.transformRequest("/Dev.blazefw.tsx")).code;
    assert.match(await browserCode(), /\.\/db|\/db\.ts/);
    const helper = join(config.root, "db.ts");
    writeFileSync(helper, `import { open } from "acme-db"; export const db = open();`);
    dev.watcher.emit("change", helper);
    for (let i = 0; i < 50 && !/__blazefw_rpc/.test(await browserCode()); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const code = await browserCode();
    assert.match(code, /__blazefw_rpc\("\/api\/__blazefw\/getUser"/);
    assert.doesNotMatch(code, /db\.ts/);
    // And the button works: the call reaches the database through the helper.
    const res = await fetch(`http://127.0.0.1:${dev.httpServer.address().port}/api/__blazefw/getUser`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "7" }),
    });
    assert.deepEqual([res.status, await res.json()], [200, "function row 7"]);
  } finally {
    await dev.close();
  }
});

test("compiler errors name the file, the line and the function", async () => {
  await assert.rejects(
    bundle({
      "main.tsx": MAIN,
      "App.blazefw.tsx": `\nexport function App() { window.x = process.env.SECRET; }`,
    }),
    (e) => /line 2/.test(e.message) && /`App`/.test(e.message) && /App\.blazefw\.tsx/.test(e.id ?? e.message),
  );
});

test("only .blazefw files are sliced", async () => {
  const js = await bundle({
    "main.tsx": `import { a } from "./xblazefwytsx";\nconsole.log(a);`,
    "xblazefwytsx.ts": `export const a = "kept";`,
  });
  assert.match(js, /kept/);
});

test("the server module list matches the compiler's", () => {
  const rs = readFileSync(
    fileURLToPath(new URL("../../compiler/src/triggers.rs", import.meta.url)),
    "utf8",
  );
  const body = rs.match(/SERVER_IMPORT_TRIGGERS: &\[&str\] = &\[([^\]]*)\]/)[1];
  assert.deepEqual([...body.matchAll(/"([^"]+)"/g)].map((m) => m[1]), SERVER_MODULES);
  assert.ok(["node:sqlite", "mysql2/promise", "process", "dns/promises"].every(isServerModule));
  assert.ok(!isServerModule("process/browser"));
  assert.ok(!isServerModule("path-to-regexp"));
});

const post = (body, type = "application/json") => ({
  method: "POST",
  headers: { "content-type": type },
  body,
});

test("dev: a stubbed function runs on the server with its arguments in order", async () => {
  const call = async (name, args) =>
    (await fetch(`${base}/api/__blazefw/${name}`, post(JSON.stringify(args)))).json();
  assert.deepEqual(await call("join", { tags: ["x", "y"], book: "b1" }), {
    key: "k1", book: "b1", copies: 1, tags: ["x", "y"],
  });
  assert.equal(await call("hidden", {}), 2);
});

test("dev: errors keep their details on the server, and bad requests are refused", async () => {
  const hit = (name, init) => fetch(`${base}/api/__blazefw/${name}`, init);
  const boom = await hit("boom", post("{}"));
  assert.equal(boom.status, 500);
  assert.ok(!(await boom.text()).includes("internal detail"));
  assert.equal((await hit("join", { method: "GET" })).status, 405);
  assert.equal((await hit("join", post("{}", "text/plain"))).status, 415);
  assert.equal((await hit("join", post("[1]"))).status, 400);
  assert.equal((await hit("join", post("{bad"))).status, 400);
  assert.equal((await hit("join", post(JSON.stringify({ book: "x".repeat(2 ** 20) })))).status, 413);
  assert.equal((await hit("toString", post("{}"))).status, 404);
});

test("two server functions with one name stop the build", async () => {
  await assert.rejects(
    bundle({
      "main.tsx": `import { save } from "./A.blazefw";\nimport { save as b } from "./B.blazefw";\nconsole.log(save, b);`,
      "A.blazefw.tsx": `export async function save() { return process.env.A; }`,
      "B.blazefw.tsx": `export async function save() { return process.env.B; }`,
    }),
    /two server functions are called "save"/,
  );
});

test("accessibility problems are reported while building", async () => {
  const files = {
    "main.tsx": MAIN,
    "App.blazefw.tsx": `declare const h: any;\nexport function App() { return <div><img src="a.png" /><img src="b.png" alt="" /></div>; }`,
  };
  const warnings = [];
  await bundle(files, {}, (w) => warnings.push(w.message));
  assert.equal(warnings.filter((w) => /missing-alt/.test(w)).length, 1, warnings.join("\n"));
  warnings.length = 0;
  await bundle(files, { a11y: false }, (w) => warnings.push(w.message));
  assert.deepEqual(warnings, []);
});

// Stands in for @blazefw/server: records what the built server tells it.
const FAKE_SERVER = {
  "node_modules/@blazefw/server/package.json": `{"name":"@blazefw/server","type":"module","main":"index.js"}`,
  "node_modules/@blazefw/server/index.js": `export const calls = [];
export const registerServerFn = (...a) => calls.push(a);
export const start = (options) => { globalThis.__started = { calls, options }; };`,
};
const SERVED = {
  "index.html": `<script type="module" src="/main.tsx"></script>`,
  "package.json": `{"name":"served"}`,
  "main.tsx": MAIN,
  "App.blazefw.tsx": `import { db } from "./db";
export async function getUser(id: string, limit = 5) { return { id, limit, row: db.query(id) }; }
export async function unusedElsewhere() { return process.env.X; }
${COMPONENT}`,
  "db.ts": `const url = process.env.DB_URL; export const db = { query: (q: string) => url + "/" + q };`,
  "Orphan.blazefw.tsx": `export async function orphan() { return process.env.X; }`,
};

test("vite build --ssr builds a server for the functions the site calls", async () => {
  const config = app({ ...FAKE_SERVER, ...SERVED });
  await build(config);
  await build({ ...config, plugins: [blazefw({ sync: false })], build: { ssr: true } });

  assert.ok(readdirSync(join(config.root, "dist")).includes("index.html"), "the site is still there");
  assert.deepEqual(readdirSync(join(config.root, "dist-server")), ["server.mjs"]);

  process.env.DB_URL = "db:";
  await import(pathToFileURL(join(config.root, "dist-server", "server.mjs")).href);
  const { calls, options } = globalThis.__started;
  assert.deepEqual(options, { demo: false, site: join(config.root, "dist"), base: "/" });
  const [name, fn, params] = calls.find(([n]) => n === "getUser");
  assert.deepEqual([name, params.map((p) => p.name)], ["getUser", ["id", "limit"]]);
  assert.deepEqual(await fn("7"), { id: "7", limit: 5, row: "db:/7" });
  assert.ok(!calls.some(([n]) => n === "orphan"), "a file the site never loads gets no address");
});

test("a server build says what is missing", async () => {
  const first = app({ ...FAKE_SERVER, ...SERVED });
  await assert.rejects(build({ ...first, build: { ssr: true } }), /run `vite build` before/);
  const second = app(SERVED);
  await build(second);
  await assert.rejects(build({ ...second, build: { ssr: true } }), /needs @blazefw\/server/);
});

test("an app with its own --ssr entry is left alone", async () => {
  const config = app({ "entry.ts": `export const mine = 1;` });
  await build({ ...config, build: { ssr: "entry.ts" } });
  assert.deepEqual(readdirSync(join(config.root, "dist")), ["entry.mjs"]);
});

// --- ways around the split that once worked ---------------------------------

const ENV_DB = `const url = process.env.DB ?? "${SECRET}"; export const db = { query: (q: string) => url + q };`;
const IN_FILE = `const url = process.env.DB ?? "${SECRET}";
export async function getUser(id: string) { return url + "SQLRULE" + id; }
${COMPONENT}`;

/** Builds a site and returns every published file as text, inline source maps decoded. */
async function site(files, extra = {}) {
  const config = app({ "index.html": `<script type="module" src="/main.tsx"></script>`, "main.tsx": MAIN, ...files });
  await build({ ...config, ...extra, plugins: [...(extra.plugins ?? []), ...config.plugins] });
  const assets = join(config.root, "dist", "assets");
  return readdirSync(assets)
    .map((f) => readFileSync(join(assets, f), "utf8"))
    .join("\n")
    .replace(/base64,([\w+/=]+)/g, (_, b) => Buffer.from(b, "base64").toString());
}
const assertClean = (text) => assert.ok(!/hunter2|SQLRULE/.test(text), "server code was published");

for (const sourcemap of [true, "inline", "hidden"]) {
  test(`source maps show the browser half only: ${sourcemap}`, async () => {
    const text = await site({ "App.blazefw.tsx": `// was: ${SECRET}\n${IN_FILE}` }, { build: { sourcemap } });
    assert.match(text, /sourcesContent/);
    assertClean(text);
  });
}

test("web workers are split too, next to the app's own worker plugins", async () => {
  const worker = {
    "w.ts": `import { getUser } from "./Api.blazefw"; getUser("1").then(postMessage);`,
    "Api.blazefw.ts": IN_FILE.replace(COMPONENT, ""),
  };
  let used = 0;
  const own = { name: "own", transform() { used++; } };
  for (const main of [
    `new Worker(new URL("./w.ts", import.meta.url), { type: "module" });`,
    `import W from "./w?worker"; new W();`,
  ]) {
    const text = await site({ "main.tsx": main, ...worker }, { worker: { plugins: () => [own] }, build: { sourcemap: true } });
    assertClean(text);
    assert.match(text, /\/api\/__blazefw\/getUser/);
  }
  assert.ok(used > 0, "the app's worker plugin still runs");
});

test("an ordinary file that reads the environment can't enter the browser bundle", async () => {
  const stops = /db\.ts reads the server's environment/;
  await assert.rejects(site({ "main.tsx": `import { db } from "./db"; console.log(db);`, "db.ts": ENV_DB }), stops);
  await assert.rejects(site({ "main.tsx": `console.log(import.meta.glob("./srv/*.ts", { eager: true }));`, "srv/db.ts": ENV_DB }), stops);
  const text = await site({
    "main.tsx": `import { a } from "./a"; console.log(a);`,
    "a.ts": `export const a = [process.env.NODE_ENV, process.env.PUBLIC_URL];`,
  }, { define: { "process.env.PUBLIC_URL": `"/shop"` } });
  assert.match(text, /\/shop/);
});

test("define makes one variable public, not its neighbours", async () => {
  const files = {
    "App.blazefw.tsx": `import { db } from "./db";
export async function getUser(id: string) { return db.query("SQLRULE" + id); }
declare const h: any;
export function App() { return <a href={process.env.DB} onClick={() => getUser("1")}>x</a>; }`,
    "db.ts": ENV_DB.replace("env.DB", "env.DB_URL"),
  };
  const text = await site(files, { define: { "process.env.DB": `"/public"` } });
  assertClean(text);
  assert.match(text, /\/public/);
  await assert.rejects(site(files, { define: { "process.env": "{}" } }), /`App` uses server code/);
});

test("a path that only another plugin can resolve is followed", async () => {
  const paths = {
    name: "tsconfig-paths",
    resolveId(source, importer) {
      return source.startsWith("@/") ? this.resolve(join(dirname(importer), "src", source.slice(2))) : null;
    },
  };
  assertClean(await site({ "App.blazefw.tsx": useDb(`import { db } from "@/db";`), "src/db.ts": ENV_DB }, { plugins: [paths] }));
});

test("a query on the import doesn't switch the split off", async () => {
  assertClean(await site({ "main.tsx": MAIN.replace("./App.blazefw", "./App.blazefw.tsx?v=2"), "App.blazefw.tsx": IN_FILE }));
});

test("a component's browser-only package can't stop the server", async () => {
  const config = app({
    ...FAKE_SERVER,
    ...SERVED,
    "main.tsx": MAIN + `\nimport "./Map.blazefw";`,
    "Map.blazefw.tsx": `import { map } from "maps";
const half = window.innerWidth / 2;
const label = "w" + half;
export async function places() { return process.env.X ?? "none"; }
declare const h: any;
export function Map() { return <p onClick={() => places()}>{map}{label}</p>; }`,
    "node_modules/maps/package.json": `{"name":"maps","type":"module","main":"i.js"}`,
    "node_modules/maps/i.js": `export const map = window.document.title;`,
  });
  await build(config);
  await build({ ...config, plugins: [blazefw({ sync: false })], build: { ssr: true } });
  await import(pathToFileURL(join(config.root, "dist-server", "server.mjs")).href);
  const [, places] = globalThis.__started.calls.find(([n]) => n === "places");
  assert.equal(await places(), "none");
});

// --- who may call what ------------------------------------------------------

const GUARDED = {
  "index.html": `<script type="module" src="/src/main.tsx"></script>`,
  "package.json": `{"name":"guarded","type":"module"}`,
  "src/main.tsx": MAIN,
  "src/blazefw.server.ts": `import { defineServer, Refused } from "@blazefw/server";
export default defineServer({
  before({ request, fn, args, headers }) {
    const user = request.headers.get("cookie")?.split("user=")[1];
    if (!user) throw new Refused(401, "Sign in first");
    headers.append("set-cookie", "a=1");
    headers.append("set-cookie", "b=2");
    return { user, seen: fn + JSON.stringify(args) };
  },
});`,
  // The usual way to write an app: the types are in a file of their own.
  "src/types.ts": `import type { Named } from "./named";\nexport type Patch = Named & { at?: [number, number] };`,
  "src/named.ts": `export interface Named { name: string }`,
  "src/App.blazefw.tsx": `import server from "./blazefw.server";
import type { Patch } from "./types";
export async function mine(id: string, patch: Patch) { const { user, seen } = server.context(); return { user, seen, patch }; }
declare const h: any;
export function App() { return <button onClick={() => mine("1", { name: "n" })}>go</button>; }`,
};

/** The same calls, against vite dev and against the built server. */
async function checkGuarded(base) {
  const call = async (body, cookie) => {
    const res = await fetch(`${base}/api/__blazefw/mine`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(cookie && { cookie }) },
      body: JSON.stringify(body),
    });
    return [res.status, await res.json(), res.headers.getSetCookie()];
  };
  const good = { id: "1", patch: { name: "n", isAdmin: true } };
  const [refused, body] = await call(good);
  assert.deepEqual([refused, body.error.message], [401, "Sign in first"]);
  assert.deepEqual(await call(good, "user=asha"), [
    200,
    { user: "asha", seen: `mine{"id":"1","patch":{"name":"n"}}`, patch: { name: "n" } },
    ["a=1", "b=2"],
  ]);
  const [status, wrong] = await call({ id: { $ne: null }, patch: { name: "n" } }, "user=asha");
  assert.deepEqual([status, wrong.error.message], [400, "id must be a string"]);
  const [, far] = await call({ id: "1", patch: { name: "n", at: [1, 2, 3] } }, "user=asha");
  assert.equal(far.error.message, "patch.at must have 2 item(s) at most");
  const [ok, near] = await call({ id: "1", patch: { name: "n", at: [1, 2] } }, "user=asha");
  assert.deepEqual([ok, near.patch], [200, { name: "n", at: [1, 2] }]);
}

const SERVER_PKG = fileURLToPath(new URL("../../server", import.meta.url));
function guardedApp() {
  const config = app(GUARDED);
  mkdirSync(join(config.root, "node_modules/@blazefw"), { recursive: true });
  symlinkSync(SERVER_PKG, join(config.root, "node_modules/@blazefw/server"), "junction");
  return config;
}

test("dev: blazefw.server.ts decides who may call, and arguments are checked", async () => {
  const dev = await createServer({
    ...guardedApp(),
    server: { port: 0, host: "127.0.0.1", ws: false },
    optimizeDeps: { noDiscovery: true },
  });
  await dev.listen();
  try {
    const url = `http://127.0.0.1:${dev.httpServer.address().port}`;
    const js = await (await fetch(`${url}/src/App.blazefw.tsx`)).text();
    assert.doesNotMatch(js, /blazefw\.server/);
    await checkGuarded(url);
  } finally {
    await dev.close();
  }
});

test("the built server applies the same rules", async () => {
  const config = guardedApp();
  await build(config);
  const warnings = [];
  await build({ ...config, plugins: [blazefw({ sync: false })], build: { ssr: true, rollupOptions: { onwarn: (w) => warnings.push(w.message) } } });
  assert.deepEqual(warnings, []);
  const child = spawn(process.execPath, [join(config.root, "dist-server/server.js")], { env: { ...process.env, PORT: "0" } });
  try {
    const port = await new Promise((resolve, reject) => {
      let out = "";
      const read = (d) => { out += d; const m = /port"?:\s*(\d+)|:(\d{4,5})/.exec(out); if (m) resolve(m[1] ?? m[2]); };
      child.stdout.on("data", read);
      child.stderr.on("data", read);
      child.on("exit", () => reject(new Error(out)));
    });
    await checkGuarded(`http://127.0.0.1:${port}`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const gone = once(child, "exit");
      child.kill();
      await gone;
    }
  }
});

test("the server build names what is open to anyone and what it can't check", async () => {
  const config = app({ ...FAKE_SERVER, ...SERVED, "App.blazefw.tsx": `import type { Order } from "./types";
export async function getUser(id: string, order: Order) { return process.env.X + id; }
${COMPONENT}` });
  await build(config);
  const warnings = [];
  await build({ ...config, plugins: [blazefw({ sync: false })], build: { ssr: true, rollupOptions: { onwarn: (w) => warnings.push(w.message) } } });
  assert.match(warnings.join("\n"), /anyone who can reach this server can call: getUser/);
  assert.match(warnings.join("\n"), /getUser\(order\): Order/);
});

/** The checks that the browser build wrote down for the server build, by function. */
function checksOf(root) {
  const { endpoints } = JSON.parse(readFileSync(join(root, "node_modules/.vite/blazefw/endpoints.json"), "utf8"));
  return Object.fromEntries(endpoints.map(({ fn }) => [fn.name, fn.params.map((p) => p.check)]));
}

const TYPED = (signature, imports = "") => ({
  ...FAKE_SERVER,
  ...SERVED,
  "App.blazefw.tsx": `${imports}\nexport async function getUser(${signature}) { return process.env.X; }\n${COMPONENT}`,
});

test("types from other files, however they are imported, become checks", async () => {
  const config = app({
    ...TYPED(
      "a: Order, b: T.Line[], c: Aliased, d: Shape, e: Deep, f: Sub",
      `import { type Order } from "./types.js";
import * as T from "./types";
import type { Aliased } from "@/aliased";
import type { Shape } from "shapes";
import type { Deep } from "shapes/deep";
import type { Sub } from "shapes/sub.js";`,
    ),
    "types.ts": `export * from "./line";\nexport interface Order { id: string }\nexport const same = <T>(x: T) => x;`,
    "line.ts": `export type Line = { sku: string };`,
    "lib/aliased.ts": `export type Aliased = "a";`,
    "node_modules/shapes/package.json": `{"name":"shapes","main":"index.js","types":"types/index.d.ts"}`,
    "node_modules/shapes/index.js": `module.exports = {};`,
    "node_modules/shapes/sub.js": `module.exports = {};`,
    "node_modules/shapes/sub.d.ts": `export declare type Sub = [1];`,
    "node_modules/shapes/types/index.d.ts": `export { Shape } from "./shape";\nexport declare function draw(): void;`,
    "node_modules/shapes/types/shape.d.ts": `export interface Shape { sides: number }`,
  });
  await build({ ...config, resolve: { alias: { "@": join(config.root, "lib") } } });
  assert.deepEqual(checksOf(config.root).getUser, [
    { object: { id: "string" } },
    { array: { object: { sku: "string" } } },
    { literal: "a" },
    { object: { sides: "number" } },
    // No file says where these types are. They stay unchecked, and on the list.
    "any",
    { tuple: [{ literal: 1 }] },
  ]);
  const warnings = [];
  await build({ ...config, plugins: [blazefw({ sync: false })], resolve: { alias: { "@": join(config.root, "lib") } }, build: { ssr: true, rollupOptions: { onwarn: (w) => warnings.push(w.message) } } });
  assert.match(warnings.join("\n"), /unchecked[^]*getUser\(e\): Deep/);
  assert.doesNotMatch(warnings.join("\n"), /getUser\([^e]\)/);
});

test("the uncheckedArgs option stops the build at an argument it can't check", async () => {
  const files = TYPED("id: string, when: Date");
  await build(app(files));
  await assert.rejects(build(app(files, { uncheckedArgs: "error" })), /App\.blazefw\.tsx[^]*getUser\(when\): Date[^]*uncheckedArgs/);
  await build(app(TYPED("id: string, when: string"), { uncheckedArgs: "error" }));
});

test("an older @blazefw/server is not built with checks it reads differently", async () => {
  const old = { "node_modules/@blazefw/server/package.json": `{"name":"@blazefw/server","version":"0.2.1","type":"module","main":"index.js"}` };
  const ssr = (config) => build({ ...config, plugins: [blazefw({ sync: false })], build: { ssr: true } });
  // Any server function: 0.2.x drops what a second fitting option of a union declares, and refuses null in a list.
  const plain = app({ ...TYPED("id: string"), ...old });
  await build(plain);
  await assert.rejects(ssr(plain), /@blazefw\/server 0\.2\.1 is too old[^]*0\.3\.0[^]*together with the plugin/);
  const current = app({ ...TYPED("id: string"), "node_modules/@blazefw/server/package.json": old["node_modules/@blazefw/server/package.json"].replace("0.2.1", "0.3.0") });
  await build(current);
  await ssr(current);
});

test("the server build notices an edited types file", async () => {
  const config = app({ ...TYPED("o: Order", `import type { Order } from "./types";`), "types.ts": `export type Order = { id: string };` });
  const ssr = async () => {
    const warnings = [];
    await build({ ...config, plugins: [blazefw({ sync: false })], build: { ssr: true, rollupOptions: { onwarn: (w) => warnings.push(w.message) } } });
    return warnings.join("\n");
  };
  await build(config);
  assert.doesNotMatch(await ssr(), /changed since/);
  writeFileSync(join(config.root, "types.ts"), `export type Order = { id: string };\n// edited`);
  assert.match(await ssr(), /changed since the last `vite build`: types\.ts\./);
  writeFileSync(join(config.root, "types.ts"), `export type Order = { id: number };`);
  await assert.rejects(ssr(), /getUser in .* changed since/s);
});

const SAVE = `import type { Patch } from "./types";\nexport async function save(patch: Patch) { return { patch, x: process.env.TEST_KEY }; }\n${COMPONENT.replace("getUser(\"1\")", "save({})")}`;

// A file that only exists as .d.ts isn't found by Vite's resolver, but by its name.
for (const types of ["types.ts", "types.d.ts"]) test(`dev: an edited ${types} changes the check without a restart`, async () => {
  const config = app({
    "Api.blazefw.tsx": SAVE,
    [types]: `export type Patch = { name?: string };`,
  });
  const dev = await createServer({ ...config, server: { port: 0, host: "127.0.0.1", ws: false }, optimizeDeps: { noDiscovery: true } });
  await dev.listen();
  try {
    const url = `http://127.0.0.1:${dev.httpServer.address().port}`;
    await (await fetch(`${url}/Api.blazefw.tsx`)).text();
    const save = async () => (await (await fetch(`${url}/api/__blazefw/save`, post(JSON.stringify({ patch: { name: "n", role: "admin" } })))).json()).patch;
    assert.deepEqual(await save(), { name: "n" });
    // Nobody asks for the page again: the check has to follow by itself.
    let now;
    for (let i = 0; i < 100 && !now?.role; i++) {
      if (i % 20 === 0) writeFileSync(join(config.root, types), `export type Patch = { name?: string; role?: string };// ${i}\n`);
      await new Promise((r) => setTimeout(r, 100));
      now = await save();
    }
    assert.deepEqual(now, { name: "n", role: "admin" });
  } finally {
    await dev.close();
  }
});

test("dev: a types file that is made later, or moved, is found without a restart", async () => {
  const config = app({ "Api.blazefw.tsx": SAVE }, { uncheckedArgs: "error" });
  const dev = await createServer({ ...config, server: { port: 0, host: "127.0.0.1", ws: false }, optimizeDeps: { noDiscovery: true } });
  await dev.listen();
  try {
    const url = `http://127.0.0.1:${dev.httpServer.address().port}`;
    const page = async () => (await fetch(`${url}/Api.blazefw.tsx`)).status;
    const save = async () => (await (await fetch(`${url}/api/__blazefw/save`, post(JSON.stringify({ patch: { name: "n", role: "admin" } })))).json()).patch;
    const until = async (done) => {
      for (let i = 0; i < 100; i++) {
        if (await done()) return true;
        await new Promise((r) => setTimeout(r, 100));
      }
      return false;
    };
    // ./types isn't there yet, so the argument can't be checked.
    assert.equal(await page(), 500);
    writeFileSync(join(config.root, "types.ts"), `export type Patch = { name?: string };`);
    assert.ok(await until(async () => (await page()) === 200), "the new file is found");
    assert.deepEqual(await save(), { name: "n" });

    mkdirSync(join(config.root, "types"));
    renameSync(join(config.root, "types.ts"), join(config.root, "types/index.ts"));
    assert.ok(await until(async () => (await page()) === 200), "and found again where it went");
    assert.deepEqual(await save(), { name: "n" });
    // Nobody asks for the page: the check follows an edit at the new place.
    let now;
    for (let i = 0; i < 100 && !now?.role; i++) {
      if (i % 20 === 0) writeFileSync(join(config.root, "types/index.ts"), `export type Patch = { name?: string; role?: string };// ${i}\n`);
      await new Promise((r) => setTimeout(r, 100));
      now = await save();
    }
    assert.deepEqual(now, { name: "n", role: "admin" });

    rmSync(join(config.root, "types"), { recursive: true });
    assert.ok(await until(async () => (await page()) === 500), "gone: unchecked again, and said so");
  } finally {
    await dev.close();
  }
});

test("a package that has only types doesn't stop the build, and is read where it says its types are", async () => {
  const files = {
    ...TYPED(
      "a: Only, b: Sub, c: Nowhere, d: Typed, e: Broken",
      `import type { Only } from "only-types";
import type { Sub } from "only-types/sub";
import type { Nowhere } from "no-such-package";
import type { Typed } from "typed";
import type { Broken } from "broken";`,
    ),
    // Vite's resolver throws for these: there is nothing to run.
    "node_modules/only-types/package.json": `{"name":"only-types","exports":{".":{"types":"./main.d.ts"},"./sub":{"import":{"types":"./lib/sub.d.ts"}}}}`,
    "node_modules/only-types/main.d.ts": `export type Only = { only: true };`,
    "node_modules/only-types/lib/sub.d.ts": `export type Sub = { sub: true };`,
    "node_modules/typed/package.json": `{"name":"typed","main":"index.js"}`,
    "node_modules/typed/index.js": `module.exports = {};`,
    "node_modules/@types/typed/package.json": `{"name":"@types/typed","types":"index.d.ts"}`,
    "node_modules/@types/typed/index.d.ts": `export interface Typed { typed: string }`,
    "node_modules/broken/package.json": `{"name": "broken",`,
    "node_modules/broken/index.d.ts": `export type Broken = 1;`,
  };
  const config = app(files);
  await build(config);
  assert.deepEqual(checksOf(config.root).getUser, [
    { object: { only: { literal: true } } },
    { object: { sub: { literal: true } } },
    "any",
    { object: { typed: "string" } },
    "any",
  ]);
  const warnings = [];
  await build({ ...config, plugins: [blazefw({ sync: false })], build: { ssr: true, rollupOptions: { onwarn: (w) => warnings.push(w.message) } } });
  assert.match(warnings.join("\n"), /getUser\(c\): Nowhere[^]*getUser\(e\): Broken/);

  const dev = await createServer({ ...app(files), server: { port: 0, host: "127.0.0.1", ws: false }, optimizeDeps: { noDiscovery: true } });
  await dev.listen();
  try {
    assert.equal((await fetch(`http://127.0.0.1:${dev.httpServer.address().port}/App.blazefw.tsx`)).status, 200);
  } finally {
    await dev.close();
  }
  // Vite's watcher names files with forward slashes, on Windows too.
  assert.equal(typesFileOf("./lib/sub", join(config.root, "node_modules/only-types/main.d.ts"), undefined), `${config.root.replaceAll("\\", "/")}/node_modules/only-types/lib/sub.d.ts`);
  // A package.json that isn't JSON is no reason to stop either.
  assert.equal(manifestAbove(join(config.root, "node_modules/broken/index.d.ts"))?.name, "served");
});

test("a self-containing type from several files gives the server build the same checks", async () => {
  const fn = (name) => `import type { Tree } from "./tree";\nexport async function ${name}(t: Tree, u: Tree[]) { return process.env.X; }\ndeclare const h: any;\nexport function ${name.toUpperCase()}() { return <button onClick={() => ${name}({} as Tree, [])}>go</button>; }`;
  const names = ["a", "b", "c", "d"];
  const config = app({
    ...FAKE_SERVER,
    ...SERVED,
    "main.tsx": names.map((n) => `import { ${n.toUpperCase()} } from "./${n}.blazefw";`).join("\n") + `\nconsole.log(${names.map((n) => n.toUpperCase())});`,
    ...Object.fromEntries(names.map((n) => [`${n}.blazefw.tsx`, fn(n)])),
    "tree.ts": `import type { Tag } from "./tag";\nimport type { Leaf } from "./leaf";\nexport interface Tree { v: string; tag?: Tag; leaf?: Leaf; kids: Tree[] }`,
    "tag.ts": `export interface Tag { t: string; sub?: Tag[] }`,
    "leaf.ts": `export interface Leaf { l: string; next?: Leaf }`,
  });
  await build(config);
  for (let i = 0; i < 3; i++) {
    await build({ ...config, plugins: [blazefw({ sync: false })], build: { ssr: true } });
  }
});

test("two server files stop the server build", async () => {
  const config = app({ ...FAKE_SERVER, ...SERVED, "blazefw.server.ts": "", "src/blazefw.server.ts": "" });
  await build(config);
  await assert.rejects(build({ ...config, build: { ssr: true } }), /Keep one of them/);
});

// --- secrets typed into plain files ----------------------------------------

test("a *.server.ts file never reaches the browser, whatever is in it", async () => {
  const keys = `export const key = "hunter2"; export default { key };`;
  const App = (statement, expr) => `${statement}
export async function getUser(id: string) { return fetch("https://x/SQLRULE" + id, { headers: { key: ${expr} } }).then((r) => r.json()); }
${COMPONENT}`;
  for (const files of [
    { "App.blazefw.tsx": App(`import { key } from "./keys.server";`, "key"), "keys.server.ts": keys },
    { "App.blazefw.tsx": App(`import k from "./keys.server.js";`, "k.key"), "keys.server.js": keys },
    { "App.blazefw.tsx": App(`import { key } from "./lib";`, "key"), "lib/index.ts": `export * from "./keys.server";`, "lib/keys.server.ts": keys },
    { "App.blazefw.tsx": App(`import { k } from "./wrap";`, "k()"), "wrap.ts": `import { key } from "./keys.server"; export const k = () => key;`, "keys.server.ts": keys },
  ]) {
    const text = await site(files, { build: { sourcemap: true } });
    assertClean(text);
    assert.match(text, /\/api\/__blazefw\/getUser/);
  }
  const stops = /keys\.server\.ts is a server file by its name/;
  await assert.rejects(site({ "main.tsx": `import { key } from "./keys.server"; console.log(key);`, "keys.server.ts": keys }), stops);
  await assert.rejects(site({ "App.blazefw.tsx": `import { key } from "./keys.server";
declare const h: any;
export function App() { return <p>{key}</p>; }`, "keys.server.ts": keys }), /`App` uses server code directly \(`key` from "\.\/keys\.server"\)/);
});

test("the build warns about strings that look like secrets", async () => {
  // Put together here, so that scanners don't take this file for a leak.
  const stripe = ["sk", "live", "0123456789abcdefABCDEF"].join("_");
  const warnings = [];
  const extra = { build: { rollupOptions: { onwarn: (w) => warnings.push(w.message) } } };
  await site({
    "main.tsx": `import { k } from "./pay"; import c from "./c.json"; console.log(k, c.db, import.meta.env.VITE_T);`,
    "pay.ts": `export const k = "${stripe}";`,
    "c.json": `{"db":"mysql://root:hunter2@db/prod"}`,
    ".env": `VITE_T=${["ghp", "a".repeat(36)].join("_")}`,
  }, extra);
  const all = warnings.join("\n");
  assert.equal(warnings.length, 3, all);
  assert.match(all, /pay\.ts puts what looks like a Stripe secret key.*sk_live_\.\.\./);
  assert.match(all, /c\.json puts what looks like a password in an address/);
  assert.match(all, /a GitHub token/);
  assert.ok(!all.includes("hunter2") && !all.includes(stripe));

  warnings.length = 0;
  await site({
    "main.tsx": `console.log("https://user@host/x", "https://a.b/c:d@e", "pk_live_0123456789abcdef", "sk-learn-is-a-package-name", \`https://\${location.host}:80/@x\`);`,
  }, extra);
  assert.deepEqual(warnings, []);
});

// --- checks and keys in the browser half ------------------------------------

const ADMIN = {
  "main.tsx": `import { adminClose } from "./admin.blazefw";\nconsole.log(adminClose);`,
  "accounts.blazefw.ts": `export async function me() { return { role: process.env.ROLE }; }
export async function closeAccount(id: number) { return process.env.DB + id; }`,
  "admin.blazefw.ts": `import { me, closeAccount } from "./accounts.blazefw";
export async function adminClose(id: number) {
  const user = await me();
  if (user.role !== "admin") throw new Error("Admins only");
  return closeAccount(id);
}`,
};
const SKIPPED = /`adminClose` runs in the browser.*call `closeAccount` directly/s;

test("a check that a visitor can skip stops the build, also across files", async () => {
  await assert.rejects(bundle(ADMIN), SKIPPED);
  const from = (path) => ADMIN["admin.blazefw.ts"].replace("./accounts.blazefw", path);
  await assert.rejects(bundle({ ...ADMIN, "admin.blazefw.ts": from("./api"), "api/index.ts": `export * from "../accounts.blazefw";` }), SKIPPED);
  await assert.rejects(
    bundle({
      ...ADMIN,
      "admin.blazefw.ts": `import { requireAdmin } from "./guard";\nimport { closeAccount } from "./accounts.blazefw";
export async function adminClose(id: number) { await requireAdmin(); return closeAccount(id); }`,
      "guard.ts": `import { me } from "./accounts.blazefw";\nexport async function requireAdmin() { if ((await me()).role !== "admin") throw new Error("no"); }`,
    }),
    SKIPPED,
  );
});

test("the same function is fine in an ordinary file, or with the check on the server", async () => {
  const js = await bundle({ ...ADMIN, "main.tsx": ADMIN["main.tsx"].replace("./admin.blazefw", "./admin"), "admin.ts": ADMIN["admin.blazefw.ts"] });
  assert.match(js, /Admins only/);
  const onServer = await bundle({ ...ADMIN, "admin.blazefw.ts": ADMIN["admin.blazefw.ts"].replace("user.role !==", "process.env.LOCKED || user.role !==") });
  assert.doesNotMatch(onServer, /Admins only|closeAccount/);

  const said = [];
  const logger = createLogger("warn");
  logger.warn = logger.warnOnce = (m) => said.push(m);
  const config = app({ "main.tsx": MAIN, "App.blazefw.tsx": `import { readFile } from "node:fs/promises";\nimport { rows } from "./db";
export async function getUser(id: string) { return [await readFile(id), rows]; }\n${COMPONENT}`, "db.ts": `import { DatabaseSync } from "node:sqlite";\nexport const rows = [DatabaseSync];` });
  await build({ ...config, customLogger: logger, build: { rollupOptions: { input: join(config.root, "main.tsx") } } });
  assert.deepEqual(said.filter((m) => /externalized/.test(m)), []);
});

test("files that import each other in a circle are read once", async () => {
  await assert.rejects(
    bundle({
      ...ADMIN,
      "accounts.blazefw.ts": `import { helper } from "./shared";\nimport { adminClose } from "./admin.blazefw";\n${ADMIN["accounts.blazefw.ts"]}\nexport const x = () => [helper, adminClose];`,
      "shared.ts": `import { me } from "./accounts.blazefw";\nimport { b } from "./b";\nexport const helper = () => [me, b];`,
      "b.ts": `import { helper } from "./shared";\nexport const b = () => helper();`,
    }),
    SKIPPED,
  );
});

/** What the build prints by itself, next to Rollup's warnings. */
async function printed(work) {
  const lines = [];
  const warn = console.warn;
  console.warn = (...a) => lines.push(a.join(" "));
  try { await work(); } finally { console.warn = warn; }
  return lines.join("\n");
}

test("the build names exported functions that go to the browser whole", async () => {
  const files = {
    "main.tsx": `import { refund } from "./pay.blazefw";\nimport { me } from "./accounts.blazefw";\nconsole.log(refund, me);`,
    "accounts.blazefw.ts": ADMIN["accounts.blazefw.ts"],
    "pay.blazefw.ts": `export async function refund(id: number) { return id * 0.9; }`,
  };
  const out = await printed(() => bundle(files));
  assert.match(out, /run in the browser.*: refund \(pay\.blazefw\.ts\)\. /);
  delete files["pay.blazefw.ts"];
  assert.doesNotMatch(await printed(() => bundle({ ...files, "main.tsx": `import { me } from "./accounts.blazefw";\nconsole.log(me);` })), /run in the browser/);
});

const KEY = `const KEY = "live_FAKE1";`;
const PAY = `${KEY}\nexport const pay = (id: number) => fetch("https://pay.test/" + id, { headers: { authorization: KEY } });`;
const REFUND = `export async function refund(id: number) { return (await pay(id)).status; }`;
const ENTRY = { "main.tsx": `import { refund } from "./pay.blazefw";\nconsole.log(refund);` };
const pkg = (name, code, manifest) => ({
  [`node_modules/${name}/package.json`]: JSON.stringify({ name, type: "module", main: "i.js", ...manifest }),
  [`node_modules/${name}/i.js`]: code,
});
const AI = pkg("acme-ai", `export class AI { constructor(o) { this.o = o; } ask() { return fetch("https://ai.test", this.o); } }`);
const ASK = `import { ai } from "./ai";\nexport async function refund() { return ai.ask(); }`;

test("a fetch with a key in another file stops the build", async () => {
  const cases = {
    "a helper": { "pay.ts": PAY, "pay.blazefw.ts": `import { pay } from "./pay";\n${REFUND}` },
    "an index file": { "lib/index.ts": `export * from "./pay";`, "lib/pay.ts": PAY, "pay.blazefw.ts": `import { pay } from "./lib";\n${REFUND}` },
    // `fmt` is read first, and leads to the index file before `pay.ts` is known.
    "files that import each other": {
      "lib/index.ts": `export * from "./fmt";\nexport * from "./pay";`,
      "lib/fmt.ts": `import * as all from "./index";\nexport const fmt = (n: number) => (all ? n : 0);`,
      "lib/pay.ts": `import { fmt } from "./index";\nconsole.log(fmt);\n${PAY}`,
      "pay.blazefw.ts": `import { fmt } from "./lib/fmt";\nimport { pay } from "./lib";\nconsole.log(fmt);\n${REFUND}`,
    },
    "a class": {
      "pay.ts": `class Client { constructor(private key: string) {} pay(id: number) { return fetch("https://pay.test/" + id, { headers: { authorization: this.key } }); } }\nexport const client = new Client("live_FAKE1");`,
      "pay.blazefw.ts": `import { client } from "./pay";\nexport async function refund(id: number) { return client.pay(id); }`,
    },
    "a helper in a .blazefw file": {
      "http.blazefw.ts": `export async function getJson(url: string, init?: RequestInit) { return (await fetch(url, init)).json(); }`,
      "pay.blazefw.ts": `import { getJson } from "./http.blazefw";\n${KEY}\nexport async function refund(id: number) { return getJson("https://pay.test/" + id, { headers: { authorization: KEY } }); }`,
    },
    "a package": { ...AI, "ai.ts": `import { AI } from "acme-ai";\nexport const ai = new AI({ headers: { key: "live_FAKE1" } });`, "pay.blazefw.ts": ASK },
  };
  for (const [name, files] of Object.entries(cases)) {
    await assert.rejects(bundle({ ...ENTRY, ...files }), /`refund` calls out through .*works in the browser and on the server/s, name);
  }
});

test("each way out of an unclear fetch works", async () => {
  const use = `import { pay } from "./pay";\n${REFUND}`;
  const inBrowser = await bundle({ ...ENTRY, "pay.ts": PAY.replace("=> fetch", "=> window.fetch"), "pay.blazefw.ts": use });
  assert.match(inBrowser, /window\.fetch\("https:\/\/pay\.test/);
  for (const files of [
    { "pay.ts": PAY.replace(`"live_FAKE1"`, `process.env.PAY_KEY ?? "live_FAKE1"`), "pay.blazefw.ts": use },
    { "key.server.ts": `export ${KEY}`, "pay.ts": `import { KEY } from "./key.server";\n${PAY.split("\n")[1]}`, "pay.blazefw.ts": use },
  ]) {
    const onServer = await bundle({ ...ENTRY, ...files });
    assert.match(onServer, /__blazefw\/refund/);
    assert.doesNotMatch(onServer, /live_FAKE1|pay\.test/);
  }
  const ai = { ...ENTRY, ...AI, "ai.ts": `import { AI } from "acme-ai";\nexport const ai = new AI({});`, "pay.blazefw.ts": ASK };
  assert.match(await bundle(ai, { packages: { browser: ["acme-ai"] } }), /ai\.test/);
});

test("packages made for pages, and ones that only mention fetch, don't count as calling out", async () => {
  const send = `import { send } from "acme-x";\nexport async function refund() { return send(1); }`;
  const fetches = `export const send = (x) => fetch("https://x.test/" + x);`;
  await bundle({ ...ENTRY, ...pkg("acme-x", fetches, { peerDependencies: { react: ">=18" } }), "pay.blazefw.ts": send });
  const mentions = `// call fetch(url) yourself\n/** new WebSocket() */\nexport class Q { fetch(o) { return o; } }\nexport const send = (x) => new Q().fetch(x);`;
  await bundle({ ...ENTRY, ...pkg("acme-x", mentions), "pay.blazefw.ts": send });
  for (const code of [
    fetches,
    `const f = (o) => o.fetch || fetch;\nexport const send = (x) => f({})(x);`,
    `const f = fetch\nexport const send = (x) => f(x);`,
    // Text that looks like a comment, or like a string, doesn't hide the rest.
    `const a = "image/*", b = /["'\`]/, c = \`//\${"}"}\`;${fetches}/* MIT */`,
  ]) {
    await assert.rejects(bundle({ ...ENTRY, ...pkg("acme-x", code), "pay.blazefw.ts": send }), /through "acme-x"/, code);
  }
});

test("a login against the site's own address builds, with its helpers in other files", async () => {
  const js = await bundle({
    "main.tsx": `import { login, me } from "./auth.blazefw";\nconsole.log(login, me);`,
    "lib/config.ts": `export const API = "/api";\nexport const routes = { me: API + "/me", user: (id: number) => \`\${API}/users/\${id}\` };`,
    "lib/token.ts": `import { post } from "./http";\nlet token = "";\nexport const getToken = () => token;\nexport async function renew() { token = await post("/renew", {}); }`,
    "lib/http.ts": `import { API } from "./config";\nimport { getToken, renew } from "./token";
export class ApiError extends Error {}
export async function post(path: string, body: unknown): Promise<any> {
  const r = await fetch(API + path, { method: "POST", headers: { "content-type": "application/json", authorization: \`Bearer \${getToken()}\` }, body: JSON.stringify(body) });
  if (r.status === 401) { await renew(); return post(path, body); }
  if (!r.ok) throw new ApiError(\`HTTP \${r.status}\`);
  return r.json();
}`,
    "auth.blazefw.ts": `import { post } from "./lib/http";\nimport { routes } from "./lib/config";
export async function login(email: string, password: string) { return post("/login", { email, password }); }
export async function me() { return (await fetch(routes.me)).json(); }`,
  });
  assert.match(js, /\/login/);
});

test("dev refuses an unclear fetch, and follows an edit of the helper", async () => {
  const config = app({ ...ENTRY, "pay.ts": PAY, "pay.blazefw.ts": `import { pay } from "./pay";\n${REFUND}` });
  const dev = await createServer({ ...config, server: { port: 0, host: "127.0.0.1", ws: false }, optimizeDeps: { noDiscovery: true } });
  await dev.listen();
  try {
    const read = async () => {
      const res = await fetch(`http://127.0.0.1:${dev.httpServer.address().port}/pay.blazefw.ts`);
      return [res.status, await res.text()];
    };
    const [status, text] = await read();
    assert.equal(status, 500);
    assert.match(text, /works in the browser and on the server/);
    // Write again now and then: a watcher that is still starting misses the first one.
    let now = status;
    for (let i = 0; i < 100 && now !== 200; i++) {
      if (i % 20 === 0) writeFileSync(join(config.root, "pay.ts"), `${PAY.replace("=> fetch", "=> window.fetch")}// ${i}\n`);
      await new Promise((r) => setTimeout(r, 100));
      [now] = await read();
    }
    assert.equal(now, 200);
  } finally {
    await dev.close();
  }
});

test("the server build notices what changed since the browser build", async () => {
  const config = app({ ...FAKE_SERVER, ...SERVED });
  const ssr = async () => {
    const warnings = [];
    await build({ ...config, plugins: [blazefw({ sync: false })], build: { ssr: true, rollupOptions: { onwarn: (w) => warnings.push(w.message) } } });
    return warnings.join("\n");
  };
  await build(config);
  assert.doesNotMatch(await ssr(), /changed since/);
  writeFileSync(join(config.root, "db.ts"), SERVED["db.ts"] + "\n// edited");
  assert.doesNotMatch(await ssr(), /changed since/, "the site doesn't have this file");
  writeFileSync(join(config.root, "main.tsx"), MAIN + "\n// edited");
  assert.match(await ssr(), /changed since the last `vite build`: main\.tsx\./);
  const file = join(config.root, "App.blazefw.tsx");
  writeFileSync(file, SERVED["App.blazefw.tsx"] + "\nexport async function brandNew() { return process.env.X; }");
  await assert.rejects(ssr(), /brandNew in .*App\.blazefw\.tsx changed since.*Run `vite build` first/s);
  writeFileSync(file, SERVED["App.blazefw.tsx"].replace("id: string", "id: number"));
  await assert.rejects(ssr(), /getUser in .* changed since/s);
  await build(config);
  await ssr();
});

test("the built server is told Vite's base", async () => {
  const config = app({ ...FAKE_SERVER, ...SERVED });
  await build({ ...config, base: "/app/" });
  await build({ ...config, base: "/app/", plugins: [blazefw({ sync: false })], build: { ssr: true } });
  await import(pathToFileURL(join(config.root, "dist-server", "server.mjs")).href);
  assert.equal(globalThis.__started.options.base, "/app/");
});

test("dev: .env reaches server functions, unknown hosts don't, and an odd throw is logged", async () => {
  const errors = [];
  const config = app({
    "index.html": `<script type="module" src="/main.tsx"></script>`,
    "main.tsx": MAIN,
    ".env": "FROM_ENV_FILE=file\nALREADY_SET=file\n",
    ".env.local": "FROM_ENV_FILE='local file'\n",
    "App.blazefw.tsx": `export async function getUser() { return [process.env.FROM_ENV_FILE, process.env.ALREADY_SET]; }
export async function odd() { throw { code: process.env.ALREADY_SET }; }
${COMPONENT}`,
  });
  process.env.ALREADY_SET = "shell";
  const dev = await createServer({ ...config, customLogger: { info() {}, warn() {}, warnOnce() {}, error: (m) => errors.push(m), clearScreen() {}, hasErrorLogged: () => false, hasWarned: false }, server: { port: 0, host: "127.0.0.1", ws: false }, optimizeDeps: { noDiscovery: true } });
  await dev.listen();
  try {
    const { port } = dev.httpServer.address();
    await (await fetch(`http://127.0.0.1:${port}/App.blazefw.tsx`)).text();
    const call = (fn, host = `127.0.0.1:${port}`) => new Promise((resolve, reject) => {
      const req = request({ port, host: "127.0.0.1", method: "POST", path: `/api/__blazefw/${fn}`, headers: { host, "content-type": "application/json" } }, async (res) => {
        let text = "";
        for await (const chunk of res) text += chunk;
        resolve([res.statusCode, text]);
      });
      req.on("error", reject).end("{}");
    });
    assert.deepEqual(await call("getUser"), [200, `["local file","shell"]`]);
    const [status, body] = await call("getUser", "evil.test");
    assert.equal(status, 403);
    assert.doesNotMatch(body, /local file/);
    assert.equal((await call("odd"))[0], 500);
    assert.match(errors.join("\n"), /odd\(\) threw[^]*code: 'shell'/);
  } finally {
    await dev.close();
    delete process.env.ALREADY_SET;
    delete process.env.FROM_ENV_FILE;
  }
});
