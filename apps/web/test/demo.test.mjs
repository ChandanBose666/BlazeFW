// Builds the demo as Vercel does and checks what the page claims. Needs Node 22.18 or newer.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { label, markCalls, splitPanels } from "../split-panels.ts";

const app = fileURLToPath(new URL("..", import.meta.url));
// Inside node_modules, so that the built server finds its packages.
const out = join(app, "node_modules/.demo-test");
const ticket = join(app, "src/Ticket.blazefw.tsx").replaceAll("\\", "/");
const KEY = /'(made-up-key[^']+)'/.exec(readFileSync(join(app, "src/signing-key.ts"), "utf8"))[1];

let files, panels, server;

before(async () => {
  const vite = (...args) =>
    execFileSync(process.execPath, [join(app, "node_modules/vite/bin/vite.js"), "build", "--outDir", `${out}/site`, ...args], { cwd: app, stdio: "pipe" });
  vite();
  vite("--ssr", "--mode", "vercel");
  files = Object.fromEntries(
    readdirSync(`${out}/site`, { recursive: true, withFileTypes: true })
      .filter((f) => f.isFile())
      .map((f) => [f.name, readFileSync(join(f.parentPath, f.name), "utf8")]),
  );
  const name = Object.keys(files).find((f) => /^panels-.*\.js$/.test(f));
  panels = Object.values(await import(pathToFileURL(`${out}/site/assets/${name}`).href))[0];
  server = (await import(pathToFileURL(`${out}/site-server/server.js`).href)).default;
});
after(() => rmSync(out, { recursive: true, force: true }));

const call = (body) =>
  server.fetch(new Request("http://demo/api/__blazefw/signTicket", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }));

test("no download has the key, source maps included", () => {
  assert.ok(Object.keys(files).some((f) => f.endsWith(".map")));
  for (const [name, text] of Object.entries(files)) {
    assert.ok(!text.includes(KEY) && !text.includes("TICKET_SIGNING_KEY"), name);
  }
});

test("only the text of the boxes mentions the server's code", () => {
  const withIt = Object.keys(files).filter((f) => files[f].includes("createHmac"));
  assert.deepEqual(withIt.map((f) => f.replace(/-[\w-]{8}\.js$/, "")), ["panels"]);
});

test("the boxes show the file and its two halves", () => {
  assert.equal(panels.source.map((p) => p.code).join("\n").replace(/\s+/g, ""), readFileSync(ticket, "utf8").replace(/\s+/g, ""));
  assert.deepEqual(panels.source.map((p) => p.side), ["server", "browser", "server", "server", "browser"]);
  assert.match(panels.server, /createHmac\('sha256', signingKey\)/);
  assert.doesNotMatch(panels.server, /useState|<form/);
  const browser = panels.browser.map((p) => p.code).join("\n");
  assert.match(browser, /<form/);
  assert.doesNotMatch(browser, /createHmac|signingKey/);
  const calls = panels.browser.filter((p) => p.call);
  assert.equal(calls.length, 1);
  assert.match(calls[0].code, /function signTicket\(name\)[^]*__blazefw_rpc\("\/api\/__blazefw\/signTicket"/);
  const bundled = Object.entries(files).find(([f]) => /^Ticket\.blazefw-.*\.js$/.test(f))[1];
  assert.match(bundled, /__blazefw_rpc\("\/api\/__blazefw\/signTicket"/);
});

test("the exported server signs with the key, and checks the argument", async () => {
  const res = await call({ name: "Ada" });
  assert.deepEqual(await res.json(), { name: "Ada", signature: createHmac("sha256", KEY).update("Ada").digest("hex") });
  assert.equal((await call({ name: 1 })).status, 400);
});

test("the build stops when a box would show something else than what was bundled", async () => {
  const { transform } = splitPanels(ticket);
  const context = { error: (message) => { throw new Error(message); } };
  for (const ssr of [true, false]) {
    await assert.rejects(transform.call(context, "something else", ticket, { ssr }), ssr ? /the server gets/ : /the browser gets/);
  }
});

test("a statement that is in neither half is an error, not a guess", () => {
  assert.throws(() => label("const a = 1;\nconst b = 2;", "const a = 1;", ""), /neither half holds:\nconst b = 2/);
  assert.equal(label("const a = 1;", "const a = 1;", "const a = 1;")[0].side, "both");
  assert.deepEqual(markCalls("const a = 1;\nconst b = 2;").map((p) => p.call), [false, false]);
});
