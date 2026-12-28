import { afterEach, describe, expect, it, jest } from "@jest/globals";
import * as Automerge from "@automerge/automerge";
import { createServer } from "node:http";
import { connect as connectTcp, type AddressInfo } from "node:net";
import { WebSocket } from "ws";
import { attachSyncServer, BlazeSyncServer, Refused, type BlazeSyncServerOptions } from "../index.js";

type Data = { text?: string };
type Options = Partial<Omit<BlazeSyncServerOptions, "before" | "public">> & Pick<BlazeSyncServerOptions, "before" | "public">;

// These servers keep nothing, and say so.
jest.spyOn(console, "warn").mockImplementation(() => {});

let server: BlazeSyncServer | undefined;
const errors: string[] = [];
afterEach(async () => {
  await server?.close();
  server = undefined;
  errors.length = 0;
});

let port = 0;
async function start(options: Options): Promise<BlazeSyncServer> {
  port = 41000 + Math.floor(Math.random() * 8000);
  server = new BlazeSyncServer({ port, host: "127.0.0.1", onError: (e) => errors.push(e.message), ...options } as BlazeSyncServerOptions);
  await server.ready;
  return server;
}

/** Waits until `done` says so, or gives up after a second. */
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(done()).toBe(true);
}

class Client {
  doc: Automerge.Doc<Data> = Automerge.init();
  frames = 0;
  rejected = 0;
  code?: number;
  reason = "";
  readonly ws: WebSocket;
  constructor(path: string, headers: Record<string, string> = {}) {
    this.ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
    this.ws.on("message", (data: Buffer) => {
      if (data.length === 1) return void this.rejected++;
      this.frames++;
      this.doc = Automerge.merge(this.doc, Automerge.load<Data>(new Uint8Array(data)));
    });
    this.ws.on("close", (code, reason) => { this.code = code; this.reason = String(reason); });
    this.ws.on("error", () => {});
  }
  async joined(): Promise<this> {
    await until(() => this.frames > 0);
    return this;
  }
  async closed(): Promise<number> {
    await until(() => this.code !== undefined);
    return this.code!;
  }
  write(text: string): void {
    this.doc = Automerge.change(this.doc, (d) => { d.text = text; });
    this.ws.send(Automerge.save(this.doc));
  }
}

describe("who may use a document", () => {
  it("doesn't start without an answer to that", () => {
    const create = (o: object) => () => new BlazeSyncServer({ port: 0, ...o } as BlazeSyncServerOptions);
    expect(create({})).toThrow(/before.*public: true/s);
    expect(create({ public: false })).toThrow(/before/);
    expect(create({ public: "yes" })).toThrow(/before/);
    expect(create({ before: "write" })).toThrow(/must be a function/);
    expect(create({ before: () => "write", public: true })).toThrow(/Keep one/);
    expect(() => new (BlazeSyncServer as unknown as new () => unknown)()).toThrow(/before/);
  });

  it("asks `before` with the request, and lets nobody else see or keep a document", async () => {
    const seen: unknown[] = [];
    const s = await start({
      before({ request, collection, id }) {
        seen.push([collection, id]);
        if (request.headers.get("cookie") !== "user=asha") throw new Refused(401, "Sign in first");
        return "write";
      },
    });
    const asha = await new Client("/sync/drafts/1", { cookie: "user=asha" }).joined();
    asha.write("private");
    const stranger = new Client("/sync/drafts/1");
    expect(await stranger.closed()).toBe(4401);
    expect([stranger.reason, stranger.frames]).toEqual(["Sign in first", 0]);
    expect(await new Client("/sync/other/9").closed()).toBe(4401);
    expect(s.documentCount).toBe(1);
    expect(seen).toEqual([["drafts", "1"], ["drafts", "1"], ["other", "9"]]);
  });

  it("refuses when `before` answers anything but read or write, throws or takes the wrong path", async () => {
    for (const [answer, code] of [
      [() => undefined, 4403],
      [() => true, 4403],
      [() => ({ user: "asha" }), 4403],
      [async () => { throw new Error("database down, password hunter2"); }, 1011],
      [() => { throw new Refused(404, "é".repeat(200)); }, 4404],
    ] as [() => never, number][]) {
      await start({ before: answer });
      const client = new Client("/sync/a/b");
      expect(await client.closed()).toBe(code);
      expect([client.frames, client.reason.includes("hunter2")]).toEqual([0, false]);
      await server!.close();
      server = undefined;
    }
  });

  it("accepts the Refused class of another package", async () => {
    class Other extends Error { override name = "Refused"; status = 403; }
    await start({ before: () => { throw new Other("no"); } });
    expect(await new Client("/sync/a/b").closed()).toBe(4403);
  });

  it("takes no writes from someone who may only read", async () => {
    await start({ before: ({ request }) => (request.headers.get("cookie") ? "write" : "read") });
    const writer = await new Client("/sync/a/b", { cookie: "x=1" }).joined();
    writer.write("mine");
    const reader = await new Client("/sync/a/b").joined();
    await until(() => reader.doc.text === "mine");
    const frames = reader.frames;
    reader.write("changed");
    await until(() => reader.rejected === 1 && reader.frames > frames); // and hears what is true
    expect((await new Client("/sync/a/b").joined()).doc.text).toBe("mine");
    expect(writer.doc.text).toBe("mine");
  });

  it("handles nothing a client sends before it is let in, and loses nothing after", async () => {
    let decide!: (a: "write") => void;
    const s = await start({ before: () => new Promise((r) => { decide = r; }) });
    const early = new Client("/sync/a/b");
    await until(() => early.ws.readyState === WebSocket.OPEN && Boolean(decide));
    early.write("early");
    await new Promise((r) => setTimeout(r, 50));
    expect([s.documentCount, early.frames]).toEqual([0, 0]);
    decide("write");
    await early.joined();
    const other = new Client("/sync/a/b");
    decide("write");
    await until(() => { decide("write"); return other.doc.text === "early"; });
  });
});

describe("access that ends while connected", () => {
  const sessions = new Set<string>();
  const before: Options["before"] = ({ request }) => {
    const user = request.headers.get("cookie") ?? "";
    if (!sessions.has(user)) throw new Refused(401, "Sign in first");
    return user === "guest" ? "read" : "write";
  };

  it("asks again after a while", async () => {
    sessions.add("asha");
    await start({ before, recheckSeconds: 0.1 });
    const asha = await new Client("/sync/a/b", { cookie: "asha" }).joined();
    await new Promise((r) => setTimeout(r, 250));
    expect(asha.code).toBeUndefined();
    sessions.delete("asha");
    expect(await asha.closed()).toBe(4401);
    expect(server!.peerCount).toBe(0);
  });

  it("ends the connection, not the server, when `before` then refuses with a status that isn't one", async () => {
    let status = 0;
    const s = await start({ before: () => { if (status) throw new Refused(status as 403, "no"); return "write"; } });
    const client = await new Client("/sync/a/b").joined();
    status = 9999;
    await s.recheck();
    expect(await client.closed()).toBe(1011);
    expect(errors).toHaveLength(1);
  });

  it("asks at once on recheck(), and what is sent after that isn't used", async () => {
    sessions.add("asha").add("ben");
    const s = await start({ before });
    const asha = await new Client("/sync/a/b", { cookie: "asha" }).joined();
    const ben = await new Client("/sync/a/b", { cookie: "ben" }).joined();
    sessions.delete("asha");
    await s.recheck();
    asha.write("too late");
    ben.write("still here");
    expect(await asha.closed()).toBe(4401);
    expect([s.peerCount, asha.doc.text]).toEqual([1, "too late"]);
    expect((await new Client("/sync/a/b", { cookie: "ben" }).joined()).doc.text).toBe("still here");
  });
});

describe("pages of other sites", () => {
  const code = async (headers: Record<string, string>) => {
    const client = new Client("/sync/a/b", headers);
    await until(() => client.frames > 0 || client.code !== undefined);
    return client.code ?? "in";
  };

  it("lets in pages from the same host name only", async () => {
    await start({ public: true });
    const host = `127.0.0.1:${port}`;
    expect(await code({})).toBe("in"); // not a browser
    expect(await code({ origin: `http://${host}` })).toBe("in");
    expect(await code({ origin: "http://127.0.0.1:5173" })).toBe("in");
    for (const origin of ["https://evil.test", "null", "", "http://127.0.0.1.evil.test", "https://evil.test/127.0.0.1", "http://127.0.0.1@evil.test", "file://"]) {
      expect([origin, await code({ origin })]).toEqual([origin, 4403]);
    }
    // Behind a proxy that changes Host
    const forwarded = { host: "sync:4000", "x-forwarded-host": "app.test" };
    expect(await code({ ...forwarded, origin: "https://app.test" })).toBe("in");
    expect(await code({ ...forwarded, origin: "https://evil.test" })).toBe(4403);
  });

  it("goes by the list when there is one", async () => {
    await start({ public: true, origins: ["https://app.test/"] });
    expect(await code({ origin: "https://app.test" })).toBe("in");
    for (const origin of ["http://app.test", "https://app.test:8443", "https://x.app.test", `http://127.0.0.1:${port}`]) {
      expect([origin, await code({ origin })]).toEqual([origin, 4403]);
    }
    expect(() => new BlazeSyncServer({ port: 0, public: true, origins: ["app.test"] })).toThrow(/origins/);
  });
});

describe("no request ends the process", () => {
  it("answers malformed addresses", async () => {
    await start({ public: true });
    for (const path of ["/sync/%/x", "/sync/x/%E0%A4", "/sync/%zz/%", "/sync/%C0%AF/x", "//sync/a/b", "/sync//b", "/sync/a/", "/SYNC/a/b", "/%73ync/a/b"]) {
      expect([path, await new Client(path).closed()]).toEqual([path, 4404]);
    }
    await new Client("/sync/a/b").joined();
  });

  it("survives a broken frame on a connection it is refusing", async () => {
    await start({ public: true });
    for (const path of ["/nope", "/sync/a/b"]) {
      await new Promise<void>((resolve) => {
        const tcp = connectTcp(port, "127.0.0.1");
        tcp.on("close", () => resolve()).on("error", () => {}).resume();
        tcp.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`);
        tcp.write(Buffer.from([0xff, 0xff, 0xff, 0xff]));
        setTimeout(() => tcp.end(), 100);
      });
    }
    await new Client("/sync/a/b").joined();
  });

  it("survives an onError that throws", async () => {
    const log = console.error;
    console.error = () => {};
    await start({ public: true, onError: () => { throw new Error("oops"); } });
    const client = await new Client("/sync/a/b").joined();
    client.ws.send(Buffer.from("garbage"));
    await until(() => client.rejected === 1);
    console.error = log;
  });
});

describe("options", () => {
  it("listens on `host` only", async () => {
    const s = await start({ public: true });
    expect((s as unknown as { wss: WebSocket & { address(): AddressInfo } }).wss.address().address).toBe("127.0.0.1");
  });

  it("uses `store`", async () => {
    const saved = Automerge.save(Automerge.from<Data>({ text: "from my store" }));
    const calls: string[] = [];
    const store = {
      size: 1,
      has: () => true,
      getBytes: (c: string, id: string) => { calls.push(`get ${c}/${id}`); return saved; },
      merge: () => { throw new Error("read only"); },
      delete: () => { calls.push("left"); },
    };
    await start({ public: true, store });
    const client = await new Client("/sync/a/b").joined();
    expect(client.doc.text).toBe("from my store");
    client.write("x");
    await until(() => client.rejected === 1);
    client.ws.close();
    await until(() => calls.includes("left"));
  });

  it("works on an existing HTTP server", async () => {
    const http = createServer((_, res) => res.end("shop is open"));
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    port = (http.address() as AddressInfo).port;
    server = attachSyncServer(http, { before: ({ id }) => { if (id === "b") return "write"; throw new Refused(); } });
    await new Client("/sync/a/b").joined();
    expect(await new Client("/sync/a/c").closed()).toBe(4403);
    expect(await new Client("/sync/%/x").closed()).toBe(4404);
    expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe("shop is open");
    http.close();
  });

  it("keeps a/b + c and a + b/c apart", async () => {
    await start({ public: true });
    const one = await new Client("/sync/a%2Fb/c").joined();
    one.write("one");
    await new Promise((r) => setTimeout(r, 30));
    expect((await new Client("/sync/a/b%2Fc").joined()).doc.text).toBeUndefined();
  });
});

describe("limits", () => {
  it("turns away connections past maxConnections, and takes new ones once there is room", async () => {
    await start({ public: true, maxConnections: 2 });
    const first = await new Client("/sync/a/1").joined();
    await new Client("/sync/a/2").joined();
    expect(await new Client("/sync/a/3").closed()).toBe(1013);
    first.ws.close();
    await first.closed();
    await new Client("/sync/a/3").joined();
  });

  it("refuses a change that makes a document too big, and says what it holds", async () => {
    await start({ public: true, maxDocumentBytes: 10_000 });
    const client = await new Client("/sync/a/b").joined();
    client.write("small");
    const { frames } = client;
    client.write(Array.from({ length: 9_000 }, () => Math.random().toString(36)[2]).join(""));
    await until(() => client.rejected === 1 && client.frames > frames);
    expect((await new Client("/sync/a/b").joined()).doc.text).toBe("small");
    expect(errors[0]).toMatch(/maxDocumentBytes \(10000\)/);
  });

  it("sends a slow reader the latest document, not every one", async () => {
    let version = 0;
    const document = () => Buffer.alloc(3_000_000, version);
    const store = { has: () => true, getBytes: document, merge: () => (version++, document()), delete: () => {}, size: 1 };
    await start({ public: true, store });
    const writer = new WebSocket(`ws://127.0.0.1:${port}/sync/a/b`);
    await new Promise((r) => writer.once("message", r));
    const slow = new WebSocket(`ws://127.0.0.1:${port}/sync/a/b`);
    const got: number[] = [];
    slow.on("message", (data: Buffer) => got.push(data[0]!));
    await until(() => got.length === 1);
    slow.pause();
    for (let i = 0; i < 20; i++) writer.send(Buffer.of(1, 2));
    await until(() => version === 20);
    slow.resume();
    await until(() => got.at(-1) === 20);
    expect(got.length).toBeLessThan(10);
  });
});
