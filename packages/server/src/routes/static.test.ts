import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.js";
import { registerServerFn } from "../rpc/registry.js";

let root: string;
const page = { headers: { accept: "text/html,*/*" } };
const get = (path: string, init?: RequestInit) =>
  createApp({ demo: false, site: join(root, "dist") }).request(path, init);

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "blazefw-site-"));
  mkdirSync(join(root, "dist", "assets"), { recursive: true });
  writeFileSync(join(root, "dist", "index.html"), "<h1>home</h1>");
  writeFileSync(join(root, "dist", "assets", "app-1a2b.js"), "console.log(1)");
  writeFileSync(join(root, "dist", "assets", "big.js"), "a".repeat(5000));
  writeFileSync(join(root, "server.js"), "const secret = 1");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("serving a built site", () => {
  it("serves the page, and index.html for client-side routes", async () => {
    for (const path of ["/", "/books/12"]) {
      const res = await get(path, page);
      expect([res.status, await res.text()]).toEqual([200, "<h1>home</h1>"]);
      expect(res.headers.get("cache-control")).toBeNull();
    }
  });

  it("serves hashed assets with a long cache time", async () => {
    const res = await get("/assets/app-1a2b.js");
    expect(await res.text()).toBe("console.log(1)");
    expect(res.headers.get("content-type")).toMatch(/javascript/);
    expect(res.headers.get("cache-control")).toMatch(/immutable/);
  });

  it("answers 404, not the page, for missing files and unknown API paths", async () => {
    const missing = await get("/assets/old-9z.js", { headers: { accept: "*/*" } });
    expect(missing.status).toBe(404);
    expect(missing.headers.get("cache-control")).toBeNull();
    expect((await get("/api/nope", page)).status).toBe(404);
  });

  it("never serves files outside the folder", async () => {
    for (const path of ["/../server.js", "/%2e%2e/server.js", "/..%2fserver.js", "/assets/..%5c..%5c..%5cserver.js"]) {
      expect(await (await get(path)).text()).not.toContain("secret");
    }
  });

  it("finds the site under Vite's base, and without it for a proxy that takes it off", async () => {
    const at = (path: string, init?: RequestInit) =>
      createApp({ demo: false, site: join(root, "dist"), base: "/app/" }).request(path, init);
    for (const path of ["/app/", "/app", "/app/books/12", "/"]) {
      expect([path, await (await at(path, page)).text()]).toEqual([path, "<h1>home</h1>"]);
    }
    for (const path of ["/app/assets/app-1a2b.js", "/assets/app-1a2b.js"]) {
      const res = await at(path);
      expect([path, res.status, res.headers.get("cache-control")]).toEqual([path, 200, expect.stringMatching(/immutable/)]);
    }
    expect((await at("/app/assets/nope.js")).status).toBe(404);
    expect((await at("/application/assets/app-1a2b.js")).status).toBe(404);
    for (const path of ["/app/../server.js", "/app/%2e%2e/server.js", "/app/..%2fserver.js", "/app//../server.js"]) {
      expect(await (await at(path)).text()).not.toContain("secret");
    }
  });

  it("sends files packed to browsers that take that, but not a part of one, and no answer to a call", async () => {
    const gzip = { "accept-encoding": "gzip" };
    const res = await get("/assets/big.js", { headers: gzip });
    expect([res.headers.get("content-encoding"), res.headers.get("vary")]).toEqual(["gzip", "Accept-Encoding"]);
    const text = await new Response(res.body!.pipeThrough(new DecompressionStream("gzip"))).text();
    expect(text).toBe("a".repeat(5000));
    expect((await get("/assets/big.js")).headers.get("content-encoding")).toBeNull();
    const part = await get("/assets/big.js", { headers: { ...gzip, range: "bytes=0-2999" } });
    expect([part.status, part.headers.get("content-encoding")]).toEqual([206, null]);
    registerServerFn("long", async () => "a".repeat(5000));
    const call = await get("/api/__blazefw/long", { method: "POST", body: "{}", headers: { ...gzip, "content-type": "application/json" } });
    expect([call.status, call.headers.get("content-encoding")]).toEqual([200, null]);
  });

  it("tells browsers to believe the type of a file", async () => {
    expect((await get("/assets/app-1a2b.js")).headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("leaves out the demo function and the error route", async () => {
    expect((await get("/__boom")).status).toBe(404);
  });
});

describe("registerServerFn with parameters", () => {
  it("calls the function with its arguments in order", async () => {
    registerServerFn(
      "borrow",
      async (book: string, copies = 1, ...tags: string[]) => ({ book, copies, tags }),
      [{ name: "book" }, { name: "copies" }, { name: "tags", rest: true }],
    );
    const call = async (args: unknown) =>
      (
        await get("/api/__blazefw/borrow", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(args),
        })
      ).json();
    expect(await call({ tags: ["a", "b"], copies: 2, book: "b1" })).toEqual({ book: "b1", copies: 2, tags: ["a", "b"] });
    expect(await call({ book: "b1" })).toEqual({ book: "b1", copies: 1, tags: [] });
  });
});
