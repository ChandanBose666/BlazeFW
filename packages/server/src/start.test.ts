import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

/** A server in a process of its own, because the point is whether that ends. */
const APP = `
import { registerServerFn, start } from ${JSON.stringify(new URL("./index.ts", import.meta.url).href)};
const audit = async () => { await null; throw new Error("audit is down"); };
registerServerFn("save", async () => { void audit(); return "saved"; });
registerServerFn("later", async () => { setTimeout(() => void Promise.reject("odd"), 10); return "ok"; });
start({ demo: false });
`;

let child: ChildProcess | undefined;
let dir: string;
afterEach(async () => {
  // Windows doesn't delete the folder that a running process works in.
  if (child && child.exitCode === null && child.signalCode === null) {
    const gone = once(child, "exit");
    child.kill();
    await gone;
  }
  child = undefined;
  rmSync(dir, { recursive: true, force: true });
});

async function run(env: Record<string, string> = {}, files: Record<string, string> = {}) {
  dir = mkdtempSync(join(tmpdir(), "blazefw-start-"));
  for (const [name, text] of Object.entries({ "app.ts": APP, ...files })) writeFileSync(join(dir, name), text);
  const tsx = pathToFileURL(fileURLToPath(new URL("../node_modules/tsx/dist/loader.mjs", import.meta.url))).href;
  child = spawn(process.execPath, ["--import", tsx, "app.ts"], { cwd: dir, env: { ...process.env, PORT: "0", ...env } });
  let out = "";
  child.stdout!.on("data", (d) => { out += d; });
  child.stderr!.on("data", (d) => { out += d; });
  const until = async (pattern: RegExp) => {
    for (let i = 0; i < 400 && !pattern.test(out); i++) await new Promise((r) => setTimeout(r, 25));
    expect(out).toMatch(pattern);
    return pattern.exec(out)!;
  };
  const [, port] = await until(/"port":(\d+)/);
  const call = (fn: string) =>
    fetch(`http://127.0.0.1:${port}/api/__blazefw/${fn}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  return { call, until, output: () => out };
}

describe("start", () => {
  it("goes on when a function leaves a promise that fails, and says whose it was", async () => {
    const { call, until } = await run();
    expect(await (await call("save")).json()).toBe("saved");
    await until(/save\(\) left a promise that failed.*audit is down/);
    await call("later");
    await until(/later\(\) left a promise that failed.*'odd'/);
    expect(await (await call("save")).json()).toBe("saved");
    expect(child!.exitCode).toBeNull();
  }, 20_000);

  it("names what .env sets and the process didn't get, never the values", async () => {
    const { output } = await run({ GIVEN: "x" }, { ".env": "SECRET_ONE=hunter2\nGIVEN=y\nVITE_PUBLIC=z\n" });
    expect(output()).toMatch(/\.env sets SECRET_ONE, but this process didn't get them.*--env-file=\.env/);
    expect(output()).not.toMatch(/hunter2|GIVEN|VITE_PUBLIC/);
  }, 20_000);
});
