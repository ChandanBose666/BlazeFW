// Builds small apps with the real compiler and Vite, then reads the output.
// Needs the native compiler or its WASM build (`pnpm build` makes the former).
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { blazefw } from "../dist/index.js";
import { SERVER_MODULES, isServerModule } from "../dist/server-modules.js";

const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** Bundles `files` (entry: main.tsx) and returns the browser code as one string. */
async function bundle(files) {
  const root = mkdtempSync(join(tmpdir(), "blazefw-plugin-"));
  dirs.push(root);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  await build({
    root,
    configFile: false,
    logLevel: "silent",
    esbuild: { jsx: "transform", jsxFactory: "h", tsconfigRaw: {} },
    plugins: [blazefw({ sync: false, inspector: false })],
    build: { minify: false, rollupOptions: { input: join(root, "main.tsx") } },
  });
  const assets = join(root, "dist", "assets");
  return readdirSync(assets).map((f) => readFileSync(join(assets, f), "utf8")).join("\n");
}

const MAIN = `import { App } from "./App.blazefw";\nconst h = (...a: unknown[]) => a;\nconsole.log(h, App);`;
const COMPONENT = `declare const h: any;\nexport function App() { return <button onClick={() => getUser("1")}>Load</button>; }`;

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
