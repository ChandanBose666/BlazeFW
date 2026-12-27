// Builds small apps with the real compiler and Vite, then reads the output.
// Needs the native compiler or its WASM build (`pnpm build` makes the former).
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { build, createServer } from "vite";
import { blazefw } from "../dist/index.js";
import { SERVER_MODULES, isServerModule } from "../dist/server-modules.js";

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

test("a server module reached through a helper file stops the build", async () => {
  await assert.rejects(
    bundle({
      "main.tsx": MAIN,
      "App.blazefw.tsx": `import { db } from "./db";
export async function getUser(id: string) { return db.query(id); }
${COMPONENT}`,
      "db.ts": `import pg from "pg";\nexport const db = new pg.Pool({ connectionString: "postgres://admin:hunter2@db/prod" });`,
    }),
    /db\.ts imports "pg", which only works on the server/,
  );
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
  assert.ok(isServerModule("node:sqlite") && isServerModule("mysql2/promise"));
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
