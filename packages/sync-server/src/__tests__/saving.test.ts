import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import * as Automerge from "@automerge/automerge";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { attachSyncServer, BlazeSyncServer, DocumentStore, Refused, type BlazeSyncServerOptions } from "../index.js";

type Data = { text?: Automerge.ImmutableString };

let folder: string;
let file: string;
let server: BlazeSyncServer | undefined;
let port = 0;
const errors: string[] = [];

async function start(options: object = {}): Promise<BlazeSyncServer> {
  server = new BlazeSyncServer({
    port: 0,
    host: "127.0.0.1",
    file,
    public: true,
    onError: (e: Error) => errors.push(e.message),
    ...options,
  } as BlazeSyncServerOptions);
  await server.ready;
  port = (server as unknown as { wss: { address(): AddressInfo } }).wss.address().port;
  return server;
}

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(done()).toBe(true);
}
/** Every write so far has arrived and is in the file. */
async function allSaved(writes: number, page: Page): Promise<void> {
  await until(() => page.saved === writes);
}
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A page: `saved` is the last count the server confirmed. */
class Page {
  doc: Automerge.Doc<Data> = Automerge.init();
  order: string[] = [];
  saved?: number;
  code?: number;
  readonly ws: WebSocket;
  constructor(path: string) {
    this.ws = new WebSocket(`ws://127.0.0.1:${port}/sync/${path}`);
    this.ws.on("message", (data: Buffer, isBinary) => {
      this.order.push(!isBinary ? String(data) : data.length === 1 ? "rejected" : "document");
      if (!isBinary) this.saved = JSON.parse(String(data)).saved;
      else if (data.length > 1) this.doc = Automerge.merge(this.doc, Automerge.load<Data>(new Uint8Array(data)));
    });
    this.ws.on("close", (code) => { this.code = code; });
    this.ws.on("error", () => {});
  }
  get text(): string | undefined {
    return this.doc.text && String(this.doc.text);
  }
  async joined(): Promise<this> {
    await until(() => this.order.includes("document"));
    return this;
  }
  write(text: string): void {
    // One value, as useSync writes it. A plain string would be a CRDT of letters, which takes seconds here.
    this.doc = Automerge.change(this.doc, (d) => { d.text = new Automerge.ImmutableString(text); });
    this.ws.send(Automerge.save(this.doc));
  }
}

beforeEach(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), "blazefw-saving-")));
  file = join(folder, "sync.db");
});
afterEach(async () => {
  await server?.close().catch(() => {});
  server = undefined;
  errors.length = 0;
  rmSync(folder, { recursive: true, force: true });
});

describe("a server with a file", () => {
  it("has a document after everyone left, and after a restart", async () => {
    await start();
    const first = await new Page("notes/1").joined();
    first.write("still here");
    await until(() => server!.documentCount === 1);
    first.ws.close();
    await until(() => server!.documentCount === 0);
    const second = await new Page("notes/1?saved").joined();
    expect(second.text).toBe("still here");
    second.write("and changed");
    await allSaved(1, second);
    await server!.close();
    await start();
    expect((await new Page("notes/1").joined()).text).toBe("and changed");
  });

  it("writes what came in just before it was closed", async () => {
    await start();
    const page = await new Page("notes/1").joined();
    const other = await new Page("notes/1").joined();
    for (let i = 0; i < 20; i++) page.write(`version ${i}`);
    await until(() => other.text === "version 19");
    await server!.close();
    await start();
    expect((await new Page("notes/1").joined()).text).toBe("version 19");
  });

  it("tells a page that asks when its writes are in the file, and nobody else", async () => {
    await start();
    const page = await new Page("notes/1?saved").joined();
    const program = await new Page("notes/1").joined();
    await until(() => page.saved === 0);
    expect(page.order).toEqual(["document", '{"saved":0}']);
    page.write("a");
    page.write("ab");
    await until(() => page.saved === 2);
    // It is true: another connection to the file sees it once this one is gone.
    server!.close();
    const db = new DatabaseSync(file);
    const { data } = db.prepare("SELECT data FROM documents").get() as { data: Uint8Array };
    db.close();
    expect(String(Automerge.load<Data>(data).text)).toBe("ab");
    expect(program.order.every((what) => what === "document")).toBe(true);
  });

  it("answers a rejected write, after saying that it was rejected", async () => {
    let access = "read";
    await start({ public: undefined, before: () => access });
    const reader = await new Page("notes/1?saved").joined();
    await until(() => reader.saved === 0);
    reader.ws.send(Automerge.save(Automerge.from({ text: "no" })));
    await until(() => reader.saved === 1);
    // The document follows a rejection too, when the last one is out of the way.
    expect(reader.order.filter((what) => what !== "document")).toEqual(['{"saved":0}', "rejected", '{"saved":1}']);
    access = "write";
    await server!.recheck();
    reader.ws.send(new Uint8Array([1, 2, 3]));
    reader.ws.send(new Uint8Array(0));
    await until(() => reader.saved === 3);
  });

  it("doesn't look into the file for someone who is refused", async () => {
    await start();
    const owner = await new Page("notes/1?saved").joined();
    owner.write("private");
    await allSaved(1, owner);
    await server!.close();
    await start({ public: undefined, before: () => { throw new Refused(403); } });
    const opened = jest.spyOn(DocumentStore.prototype, "getBytes");
    const visitor = new Page("notes/1?saved");
    await until(() => visitor.code === 4403);
    expect([visitor.order, opened.mock.calls]).toEqual([[], []]);
    opened.mockRestore();
  });

  it("turns people away from a damaged document, and goes on with the rest", async () => {
    await start();
    for (const id of ["bad", "good"]) {
      const page = await new Page(`notes/${id}?saved`).joined();
      page.write(id);
      await allSaved(1, page);
    }
    await server!.close();
    const db = new DatabaseSync(file);
    db.exec("UPDATE documents SET data = x'856f4a83' WHERE id = 'bad'");
    db.close();
    await start();
    const page = new Page("notes/bad");
    await until(() => page.code === 1011);
    expect(page.order).toEqual([]);
    expect(errors).toEqual([expect.stringContaining("notes/bad is damaged")]);
    expect((await new Page("notes/good").joined()).text).toBe("good");
    expect(server!.peerCount).toBe(1);
  });

  it("asks people to come back when open documents fill the memory", async () => {
    await start();
    for (const id of ["a", "b"]) {
      const page = await new Page(`notes/${id}?saved`).joined();
      page.write(id.repeat(60_000));
      await allSaved(1, page);
    }
    await server!.close();
    await start({ maxTotalBytes: 100_000 });
    const a = await new Page("notes/a").joined();
    const b = new Page("notes/b");
    await until(() => b.code === 1013);
    a.ws.close();
    await until(() => server!.documentCount === 0);
    expect((await new Page("notes/b").joined()).text).toBe("b".repeat(60_000));
  });

  it("takes a change back when the file is full, and people can still read", async () => {
    await start({ maxFileBytes: 60_000 });
    const page = await new Page("notes/1?saved").joined();
    page.write("small");
    await allSaved(1, page);
    page.write(Array.from({ length: 9000 }, () => Math.random().toString(36).slice(2)).join(""));
    await until(() => page.order.includes("rejected"));
    expect(errors.at(-1)).toMatch(/maxFileBytes/);
    expect((await new Page("notes/1").joined()).text).toBe("small");
  });

  it("deletes a document for good, and lets go of the pages that have it open", async () => {
    await start();
    const page = await new Page("notes/1?saved").joined();
    const other = await new Page("notes/2?saved").joined();
    page.write("secret");
    other.write("kept");
    await allSaved(1, page);
    await allSaved(1, other);
    page.write("secret, changed");
    await server!.deleteDocument("notes", "1");
    page.write("sent before it heard");
    await until(() => page.code === 4410);
    expect(other.code).toBeUndefined();
    await server!.close();
    await start();
    expect((await new Page("notes/1").joined()).text).toBeUndefined();
    expect((await new Page("notes/2").joined()).text).toBe("kept");
  });

  it("lets go of the file when its port is taken", async () => {
    await start({ file: false });
    const second = new BlazeSyncServer({ port, host: "127.0.0.1", file, public: true });
    await expect(second.ready).rejects.toThrow(/EADDRINUSE/);
    const third = new BlazeSyncServer({ port: 0, host: "127.0.0.1", file, public: true });
    await third.ready;
    await third.close();
  });

  it("works on an app's own server", async () => {
    const http = createServer();
    server = attachSyncServer(http, { public: true, file });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    port = (http.address() as AddressInfo).port;
    const page = await new Page("notes/1?saved").joined();
    page.write("x");
    await until(() => page.saved === 1);
    await server.close();
    http.close();
  });
});

describe("where documents go when the app doesn't say", () => {
  const home = process.cwd();
  let log: jest.SpiedFunction<typeof console.log>;
  let warn: jest.SpiedFunction<typeof console.warn>;
  const byDefault = () => start({ file: undefined });
  const place = () => join(process.cwd(), "sync-data", "sync.db");
  beforeEach(() => {
    process.chdir(folder);
    log = jest.spyOn(console, "log").mockImplementation(() => {});
    warn = jest.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(async () => {
    await server?.close().catch(() => {});
    process.chdir(home); // Windows doesn't delete the folder one is in
    jest.restoreAllMocks();
  });
  const write = async (text: string) => {
    const page = await new Page("notes/1?saved").joined();
    page.write(text);
    await allSaved(1, page);
  };

  it("keeps them in sync-data, out of git, and says where", async () => {
    await byDefault();
    await write("kept");
    await server!.close();
    expect(readdirSync("sync-data").sort()).toEqual([".gitignore", "sync.db"]);
    expect(readFileSync("sync-data/.gitignore", "utf8")).toBe("*\n");
    await byDefault();
    expect((await new Page("notes/1").joined()).text).toBe("kept");
    expect(log.mock.calls).toEqual(Array(2).fill([expect.stringContaining(`documents are kept in ${place()}. `)]));
    expect(warn).not.toHaveBeenCalled();
  });

  it("makes nothing when the app has its own place, or wants none", async () => {
    for (const options of [{ file: false }, { file: undefined, store: new DocumentStore() }, { file: false, store: new DocumentStore() }, { file }]) {
      await start(options);
      await server!.close();
      expect(existsSync("sync-data")).toBe(false);
    }
    expect([log.mock.calls, warn.mock.calls]).toEqual([[], []]);
  });

  it("goes on in memory, and says so, when no file can be made", async () => {
    writeFileSync("sync-data", "a file where the folder would go");
    await byDefault();
    const page = await new Page("notes/1?saved").joined();
    page.write("x");
    await until(() => server!.documentCount === 1);
    await wait(100);
    expect(page.saved).toBeUndefined();
    await server!.close();
    rmSync("sync-data");

    const old = jest.spyOn(process, "getBuiltinModule").mockReturnValue(undefined as never);
    await byDefault();
    old.mockRestore();
    expect(existsSync("sync-data")).toBe(false);
    expect(warn.mock.calls).toEqual([
      [expect.stringMatching(/NO DOCUMENT IS KEPT.*(can't create|doesn't exist).*file: false/)],
      [expect.stringMatching(/NO DOCUMENT IS KEPT.*Node 22\.13/)],
    ]);
  });

  it("doesn't start without documents that are there", async () => {
    await byDefault();
    await write("precious");
    // A second server on the same folder.
    expect(() => new BlazeSyncServer({ port: 0, public: true })).toThrow(/Another sync server uses it.*file: false/);
    await server!.close();
    const old = jest.spyOn(process, "getBuiltinModule").mockReturnValue(undefined as never);
    expect(() => new BlazeSyncServer({ port: 0, public: true })).toThrow(/needs Node 22\.13/);
    old.mockRestore();
    writeFileSync(place(), "not a database any more, ".repeat(100));
    expect(() => new BlazeSyncServer({ port: 0, public: true })).toThrow(/isn't a file that a sync server made/);
    expect(warn).not.toHaveBeenCalled();
  }, 20_000);

  it("doesn't start when a file that the app named can't be used, or an option is wrong", () => {
    expect(() => new BlazeSyncServer({ port: 0, public: true, maxFileBytes: NaN })).toThrow(/maxFileBytes must be/);
    expect(() => new BlazeSyncServer({ port: 0, public: true, file: "nowhere/sync.db" })).toThrow(/folder of .* doesn't exist/);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("a server without a file", () => {
  it("never says that something is saved when it is only in memory", async () => {
    await start({ file: false });
    const page = await new Page("notes/1?saved").joined();
    page.write("x");
    await until(() => server!.documentCount === 1);
    await wait(100);
    expect(page.order).toEqual(["document"]);
    await server!.deleteDocument("notes", "1");
    await until(() => page.code === 4410);
  });

  it("takes the word of somebody's own store, and leaves deleting to it", async () => {
    class Mine extends DocumentStore {}
    await start({ file: undefined, store: new Mine() });
    const page = await new Page("notes/1?saved").joined();
    page.write("x");
    await until(() => page.saved === 1);
    await expect(server!.deleteDocument("notes", "1")).rejects.toThrow(/of its own/);
    expect(page.code).toBeUndefined();
  });

  it("doesn't take both a file and a store", () => {
    expect(() => new BlazeSyncServer({ port: 0, public: true, file, store: new DocumentStore() })).toThrow(/Keep one/);
  });
});
