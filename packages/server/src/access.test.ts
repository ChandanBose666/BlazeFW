import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineServer, Refused } from "./access.js";
import { createApp } from "./app.js";
import { registerServerFn } from "./rpc/registry.js";

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const server = defineServer({
  async before({ request, fn, args, headers }) {
    const user = request.headers.get("cookie")?.match(/user=(\w+)/)?.[1];
    if (!user && fn !== "login") throw new Refused(401, "Sign in first");
    if (args["crash"]) throw new Error("internal detail");
    return { user, headers };
  },
});
const app = () => createApp({ demo: false, server });
const call = (fn: string, args: unknown = {}, cookie = "", on = app()) =>
  on.request(`/api/__blazefw/${fn}`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify(args),
  });

describe("defineServer", () => {
  it("refuses a call before the function runs, with the status and message given", async () => {
    const run = vi.fn(async () => "secret");
    registerServerFn("salary", run, []);
    const res = await call("salary");
    expect(res.status).toBe(401);
    expect((await res.json()).error.message).toBe("Sign in first");
    expect(run).not.toHaveBeenCalled();
    expect((await call("salary", {}, "user=asha")).status).toBe(200);
  });

  it("covers the legacy address too", async () => {
    registerServerFn("salary", async () => "secret", []);
    const res = await app().request("/api/__ultimate/salary", {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    });
    expect(res.status).toBe(401);
  });

  it("gives each call its own context, also when calls overlap", async () => {
    registerServerFn("whoami", async (wait: number) => {
      await new Promise((r) => setTimeout(r, wait));
      return server.context().user;
    }, [{ name: "wait", check: "number" }]);
    const names = await Promise.all(
      [["asha", 20], ["ben", 5], ["chi", 0]].map(async ([u, wait]) => (await call("whoami", { wait }, `user=${u}`)).json()),
    );
    expect(names).toEqual(["asha", "ben", "chi"]);
    expect(() => server.context()).toThrow(/only works while/);
  });

  it("can set cookies on the answer, more than one", async () => {
    registerServerFn("login", async () => {
      server.context().headers.append("set-cookie", "user=asha; HttpOnly");
      server.context().headers.append("set-cookie", "theme=dark");
    }, []);
    const res = await call("login");
    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie()).toEqual(["user=asha; HttpOnly", "theme=dark"]);
  });

  it("lets a function refuse as well, and hides every other error", async () => {
    registerServerFn("edit", async () => { throw new Refused(403, "Not yours"); }, []);
    const edit = await call("edit", {}, "user=asha");
    expect([edit.status, (await edit.json()).error.message]).toEqual([403, "Not yours"]);

    registerServerFn("crashy", async () => 1, [{ name: "crash" }]);
    const crash = await call("crashy", { crash: true }, "user=asha");
    expect(crash.status).toBe(500);
    expect(await crash.text()).not.toContain("internal detail");
  });

  it("fails closed when the guard is not a guard", async () => {
    for (const wrong of [null, {}, { before() {} }, () => true]) {
      expect(() => createApp({ demo: false, server: wrong as never })).toThrow(/defineServer/);
    }
    expect(() => defineServer({} as never)).toThrow(/before/);
    // @ts-expect-error `before` has to return something for context()
    const silent = defineServer({ before() {} });
    registerServerFn("x", async () => 1, []);
    expect((await call("x", {}, "", createApp({ demo: false, server: silent }))).status).toBe(500);
  });

  it("changes nothing for an app without one", async () => {
    registerServerFn("open", async () => 1, []);
    expect((await call("open", {}, "", createApp({ demo: false }))).status).toBe(200);
  });
});
