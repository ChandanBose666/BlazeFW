import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import * as Automerge from "@automerge/automerge";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { attachSyncServer, BlazeSyncServer, DocumentStore, Refused, type BlazeSyncServerOptions } from "../index.js";

type Data = { text?: string };

let folder: string;
let file: string;
let server: BlazeSyncServer | undefined;
let port = 0;
const errors: string[] = [];

async function start(options: object = {}): Promise<BlazeSyncServer> {
  port = 41000 + Math.floor(Math.random() * 8000);
  server = new BlazeSyncServer({
    port,
    host: "127.0.0.1",
    file,
    public: true,
    onError: (e: Error) => errors.push(e.message),
    ...options,
  } as BlazeSyncServerOptions);
  await server.ready;
  return server;
}

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 300 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(done()).toBe(true);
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
  async joined(): Promise<this> {
    await until(() => this.order.includes("document"));
    return this;
  }
  write(text: string): void {
    this.doc = Automerge.change(this.doc, (d) => { d.text = text; });
    this.ws.send(Automerge.save(this.doc));
  }
}

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "blazefw-saving-"));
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
    const second = await new Page("notes/1").joined();
    expect(second.doc.text).toBe("still here");
    second.write("and changed");
    await wait(50);
    await server!.close();
    await start();
    expect((await new Page("notes/1").joined()).doc.text).toBe("and changed");
  });

  it("writes what came in just before it was closed", async () => {
    await start();
    const page = await new Page("notes/1").joined();
    for (let i = 0; i < 20; i++) page.write(`version ${i}`);
    await until(() => server!.documentCount === 1);
    await wait(30);
    await server!.close();
    await start();
    expect((await new Page("notes/1").joined()).doc.text).toBe("version 19");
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
    expect(Automerge.load<Data>(data).text).toBe("ab");
    expect(program.order.every((what) => what === "document")).toBe(true);
  });

  it("answers a rejected write, after saying that it was rejected", async () => {
    let access = "read";
    await start({ public: undefined, before: () => access });
    const reader = await new Page("notes/1?saved").joined();
    reader.ws.send(Automerge.save(Automerge.from({ text: "no" })));
    await until(() => reader.saved === 1);
    expect(reader.order).toEqual(["document", '{"saved":0}', "rejected", "document", '{"saved":1}']);
    access = "write";
    await server!.recheck();
    reader.ws.send(new Uint8Array([1, 2, 3]));
    reader.ws.send(new Uint8Array(0));
    await until(() => reader.saved === 3);
  });

  it("doesn't look into the file for someone who is refused", async () => {
    await start();
    (await new Page("notes/1").joined()).write("private");
    await wait(50);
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
    for (const id of ["bad", "good"]) (await new Page(`notes/${id}`).joined()).write(id);
    await wait(150);
    await server!.close();
    const db = new DatabaseSync(file);
    db.exec("UPDATE documents SET data = x'856f4a83' WHERE id = 'bad'");
    db.close();
    await start();
    const page = new Page("notes/bad");
    await until(() => page.code === 1011);
    expect(page.order).toEqual([]);
    expect(errors).toEqual([expect.stringContaining("notes/bad is damaged")]);
    expect((await new Page("notes/good").joined()).doc.text).toBe("good");
    expect(server!.peerCount).toBe(1);
  });

  it("asks people to come back when open documents fill the memory", async () => {
    await start();
    for (const id of ["a", "b"]) (await new Page(`notes/${id}`).joined()).write(id.repeat(60_000));
    await wait(200);
    await server!.close();
    await start({ maxTotalBytes: 100_000 });
    const a = await new Page("notes/a").joined();
    const b = new Page("notes/b");
    await until(() => b.code === 1013);
    a.ws.close();
    await until(() => server!.documentCount === 0);
    expect((await new Page("notes/b").joined()).doc.text).toBe("b".repeat(60_000));
  });

  it("deletes a document for good, and lets go of the pages that have it open", async () => {
    await start();
    const page = await new Page("notes/1").joined();
    const other = await new Page("notes/2").joined();
    page.write("secret");
    other.write("kept");
    await wait(150);
    page.write("secret, changed");
    await server!.deleteDocument("notes", "1");
    page.write("sent before it heard");
    await until(() => page.code === 4410);
    expect(other.code).toBeUndefined();
    await server!.close();
    await start();
    expect((await new Page("notes/1").joined()).doc.text).toBeUndefined();
    expect((await new Page("notes/2").joined()).doc.text).toBe("kept");
  });

  it("lets go of the file when its port is taken", async () => {
    await start({ file: undefined, store: new DocumentStore() });
    const second = new BlazeSyncServer({ port, host: "127.0.0.1", file, public: true });
    await expect(second.ready).rejects.toThrow(/EADDRINUSE/);
    const third = new BlazeSyncServer({ port: port + 1, host: "127.0.0.1", file, public: true });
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

describe("a server without one", () => {
  it("says at the start that documents won't last, unless a store was chosen", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    await start({ file: undefined });
    expect(warn.mock.calls).toEqual([[expect.stringMatching(/gone when the last person leaves.*file:.*DocumentStore/s)]]);
    await server!.close();
    await start({ file: undefined, store: new DocumentStore() });
    await server!.close();
    await start();
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("never says that something is saved when it is only in memory", async () => {
    await start({ file: undefined, store: new DocumentStore() });
    const page = await new Page("notes/1?saved").joined();
    page.write("x");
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
