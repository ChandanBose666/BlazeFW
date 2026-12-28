import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.js";
import { Refused } from "../access.js";
import { registerServerFn } from "../rpc/registry.js";
import { MAX_BODY_BYTES } from "./rpc.js";

let logSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  logSpy.mockRestore();
  errorSpy.mockRestore();
});

function callRpc(path: string, body: string) {
  return createApp().request(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
}

describe("POST /api/__blazefw/:fnName", () => {
  it("round-trips the registered demo function", async () => {
    const res = await callRpc("/api/__blazefw/getServerTime", "{}");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(typeof body.now).toBe("string");
    expect(Number.isNaN(Date.parse(body.now))).toBe(false);
    expect(body.pid).toBe(process.pid);
  });

  it("serves the same functions on the legacy /api/__ultimate alias", async () => {
    const res = await callRpc("/api/__ultimate/getServerTime", "{}");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.pid).toBe(process.pid);
  });

  it("passes named args through to the function", async () => {
    registerServerFn("echo", async (args) => ({ got: args }));
    const res = await callRpc("/api/__blazefw/echo", JSON.stringify({ a: 1, b: "x" }));
    expect(await res.json()).toEqual({ got: { a: 1, b: "x" } });
  });

  it("returns 404 with a structured error for unknown functions", async () => {
    const res = await callRpc("/api/__blazefw/noSuchFn", "{}");
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error.message).toBe("Unknown server function");
    expect(body.error.fn).toBe("noSuchFn");
    expect(typeof body.error.requestId).toBe("string");
  });

  it("returns 400 with a structured error for malformed JSON", async () => {
    const res = await callRpc("/api/__blazefw/getServerTime", "{not json");
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.message).toBe("Malformed JSON body");
    expect(typeof body.error.requestId).toBe("string");
  });

  it("returns 400 when the body is not a JSON object", async () => {
    const res = await callRpc("/api/__blazefw/getServerTime", "[1,2]");
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.message).toMatch(/JSON object/);
  });

  it("refuses the content types a page on another site could send", async () => {
    const called = vi.fn(async () => "ran");
    registerServerFn("transfer", called);
    for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "text/plain; application/json", undefined]) {
      const res = await createApp().request("/api/__blazefw/transfer", {
        method: "POST",
        headers: type ? { "content-type": type } : {},
        body: "{}",
      });
      expect(res.status, String(type)).toBe(415);
    }
    expect(called).not.toHaveBeenCalled();
    const json = await createApp().request("/api/__blazefw/transfer", {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: "{}",
    });
    expect(json.status).toBe(200);
  });

  it("does not allow another origin to send JSON", async () => {
    const res = await createApp().request("/api/__blazefw/getServerTime", {
      method: "OPTIONS",
      headers: {
        origin: "https://evil.example",
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type",
      },
    });
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("refuses bodies over 1 MB, with or without a length header", async () => {
    const big = JSON.stringify({ a: "x".repeat(MAX_BODY_BYTES) });
    expect((await callRpc("/api/__blazefw/getServerTime", big)).status).toBe(413);
    const stream = new Response(big).body!;
    const res = await createApp().request("/api/__blazefw/getServerTime", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stream,
      duplex: "half",
    } as RequestInit);
    expect(res.status).toBe(413);
    expect((await res.json()).error.message).toBe("Request body too large");
  });

  it("answers and logs a function that throws something other than an Error", async () => {
    for (const thrown of ["text", null, { code: 7 }]) {
      registerServerFn("odd", async () => { throw thrown; });
      const res = await callRpc("/api/__blazefw/odd", "{}");
      expect([res.status, (await res.json()).error.message]).toEqual([500, "Internal server error"]);
    }
    const log = errorSpy.mock.calls.join("\n");
    expect(log).toMatch(/odd\(\) threw 'text'/);
    expect(log).toMatch(/odd\(\) threw null/);
    expect(log).toMatch(/code: 7/);
  });

  it("doesn't take a refusal with a status that isn't one", async () => {
    for (const status of [200, 302, 99999, NaN]) {
      registerServerFn("odd", async () => { throw new Refused(status as 403, "no"); });
      expect((await callRpc("/api/__blazefw/odd", "{}")).status).toBe(500);
    }
  });

  it("routes a throwing function through the structured 500 handler", async () => {
    registerServerFn("alwaysThrows", async () => {
      throw new Error("secret internal detail");
    });
    const res = await callRpc("/api/__blazefw/alwaysThrows", "{}");
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error.message).toBe("Internal server error");
    expect(typeof body.error.requestId).toBe("string");
    expect(JSON.stringify(body)).not.toContain("secret internal detail");
  });
});
