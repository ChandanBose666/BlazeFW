import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as Automerge from "@automerge/automerge";
import { FileStore } from "../file-store.js";

// Each text is one value, as useSync writes it. A plain string would be a CRDT of letters, which takes seconds here.
const doc = (values: Record<string, string>) =>
  Automerge.save(Automerge.from(Object.fromEntries(Object.entries(values).map(([k, v]) => [k, new Automerge.ImmutableString(v)]))));
const read = (bytes: Uint8Array) =>
  Object.fromEntries(Object.entries(Automerge.load<Record<string, unknown>>(bytes)).map(([k, v]) => [k, Automerge.isImmutableString(v) ? String(v) : v]));
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let folder: string;
let file: string;
let open: FileStore[];
let reports: string[];

const start = (path: string | URL = file, limits = {}) => {
  const store = new FileStore(path, limits, (cause) => reports.push((cause as Error).message));
  open.push(store);
  return store;
};
/** Until it holds, however busy the machine is. */
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !done(); i++) await wait(10);
  expect(done()).toBe(true);
}
const allSaved = (store: FileStore) => until(() => (store as unknown as { unsaved: Map<string, unknown> }).unsaved.size === 0);
/** The database inside, for faults that are hard to cause from outside. */
const inside = (store: FileStore) => (store as unknown as { db: DatabaseSync }).db;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "blazefw-sync-"));
  file = join(folder, "sync.db");
  open = [];
  reports = [];
});

afterEach(() => {
  // Windows doesn't delete a file that is open.
  for (const store of open) {
    try {
      store.close();
    } catch {
      // The test is about this.
    }
  }
  rmSync(folder, { recursive: true, force: true });
});

describe("FileStore", () => {
  it("has a document after everyone left and after a restart", async () => {
    const store = start();
    store.merge("notes", "1", doc({ title: "Milk" }));
    store.delete("notes", "1");
    await allSaved(store);
    expect(store.size).toBe(0);
    expect(read(store.getBytes("notes", "1"))).toEqual({ title: "Milk" });
    store.close();
    expect(readdirSync(folder)).toEqual(["sync.db"]);
    expect(read(start().getBytes("notes", "1"))).toEqual({ title: "Milk" });
  });

  it("says when a document is saved, and drops it from memory only then", async () => {
    const store = start();
    const saved: string[] = [];
    store.onSaved = (documents) => saved.push(...documents.map((d) => d.id));
    expect(store.isSaved("notes", "1")).toBe(true);
    store.merge("notes", "1", doc({ a: "1" }));
    store.merge("notes", "1", doc({ b: "2" }));
    store.delete("notes", "1");
    expect([store.isSaved("notes", "1"), store.size, saved]).toEqual([false, 1, []]);
    await allSaved(store);
    expect([store.isSaved("notes", "1"), store.size, saved]).toEqual([true, 0, ["1"]]);
  });

  it("keeps a document that someone opens again before it is written", async () => {
    const store = start();
    store.merge("notes", "1", doc({ a: "1" }));
    store.delete("notes", "1");
    store.getBytes("notes", "1");
    await allSaved(store);
    expect(store.size).toBe(1);
  });

  it("writes nothing for a visit, or for what it has already", async () => {
    const store = start();
    store.getBytes("notes", "seen");
    store.merge("notes", "seen", Automerge.save(Automerge.init()));
    const bytes = store.merge("notes", "1", doc({ a: "1" }));
    await allSaved(store);
    store.merge("notes", "1", bytes);
    expect([store.isSaved("notes", "seen"), store.isSaved("notes", "1")]).toEqual([true, true]);
    store.close();
    const db = new DatabaseSync(file);
    expect(db.prepare("SELECT count(*) AS n FROM documents").get()).toEqual({ n: 1 });
    db.close();
  });

  it("takes any name, and never mixes two up", () => {
    const names = [
      "../../etc/passwd", "..", "/", "C:\\x", "CON", "nul.txt", "a", "A", "a ", "a.", "é", "e\u0301", "", "x\u0000y",
      "x", "'; DROP TABLE documents; --", "%", "_", "😀", "\ud800", "n".repeat(10_000), "1", "1.0", "01",
    ];
    const store = start();
    names.forEach((name, i) => {
      store.merge(name, "id", doc({ v: `c${i}` }));
      store.merge("c", name, doc({ v: `i${i}` }));
      store.delete(name, "id");
      store.delete("c", name);
    });
    store.close();
    expect(readdirSync(folder)).toEqual(["sync.db"]);
    const again = start();
    names.forEach((name, i) => {
      expect(read(again.getBytes(name, "id"))).toEqual({ v: `c${i}` });
      expect(read(again.getBytes("c", name))).toEqual({ v: `i${i}` });
    });
  });

  it("keeps changes while the file can't be written, and writes them later", async () => {
    const store = start();
    store.merge("notes", "small", doc({ a: "1" }));
    await allSaved(store);
    const pages = Number(Object.values(inside(store).prepare("PRAGMA page_count").get()!)[0]);
    inside(store).exec(`PRAGMA max_page_count = ${pages}`);
    let noise = "";
    for (let i = 0; i < 4000; i++) noise += Math.random().toString(36);
    store.merge("notes", "big", doc({ noise }));
    store.delete("notes", "big");
    await until(() => reports.length > 0);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatch(/1 document\(s\) can't be written/);
    expect([store.isSaved("notes", "big"), store.size]).toEqual([false, 2]);
    expect(read(store.getBytes("notes", "big"))).toEqual({ noise });
    store.delete("notes", "big");

    inside(store).exec("PRAGMA max_page_count = 1000000");
    await allSaved(store);
    expect([store.isSaved("notes", "big"), store.size]).toEqual([true, 1]);
    expect(read(store.getBytes("notes", "big"))).toEqual({ noise });
  });

  it("says so when it closes with changes it can't write, and lets go of the file", () => {
    const store = start();
    store.merge("notes", "1", doc({ a: "1" }));
    inside(store).exec("PRAGMA query_only = 1");
    expect(() => store.close()).toThrow(/1 document\(s\) that couldn't be written/);
    expect(() => start()).not.toThrow();
  });

  it("leaves a damaged document as it is, and the others work", () => {
    const store = start();
    store.merge("notes", "bad", doc({ a: "1" }));
    store.merge("notes", "good", doc({ a: "2" }));
    store.close();
    const db = new DatabaseSync(file);
    const damaged = Buffer.from((db.prepare("SELECT data FROM documents WHERE id = 'bad'").get() as { data: Uint8Array }).data);
    damaged[damaged.length - 5]! ^= 0xff;
    db.prepare("UPDATE documents SET data = ? WHERE id = 'bad'").run(damaged);
    db.close();

    const again = start();
    expect(() => again.getBytes("notes", "bad")).toThrow(/notes\/bad is damaged/);
    expect(() => again.merge("notes", "bad", doc({ a: "new" }))).toThrow(/damaged/);
    again.delete("notes", "bad");
    expect(read(again.getBytes("notes", "good"))).toEqual({ a: "2" });
    again.close();
    const after = new DatabaseSync(file);
    expect(Buffer.from((after.prepare("SELECT data FROM documents WHERE id = 'bad'").get() as { data: Uint8Array }).data)).toEqual(damaged);
    after.close();
  });

  it("forgets the history of a long document once it is closed", async () => {
    const store = start(file, { maxDocumentBytes: 1_000_000 });
    let page = Automerge.init<Record<string, unknown>>();
    let value = "";
    const type = (letters: number) => {
      for (let i = 0; i < letters; i++) {
        page = Automerge.change(page, (d) => {
          d.text = new Automerge.ImmutableString((value += "x"));
        });
      }
      store.merge("notes", "1", Automerge.save(page));
    };
    type(1200);
    expect(() => type(600)).toThrow(/maxDocumentBytes/);
    value = value.slice(0, 1200);
    store.delete("notes", "1");
    await allSaved(store);
    page = Automerge.load(store.getBytes("notes", "1"));
    expect(String(page.text)).toBe(value);
    type(300);
    store.delete("notes", "1");
    await allSaved(store);
    expect(String(read(store.getBytes("notes", "1")).text)).toBe(value);
    expect(store.size).toBe(1);
  });

  it("doesn't open more than fits, and opens it when there is room again", async () => {
    const big = (letter: string) => doc({ text: letter.repeat(60_000) });
    let store = start();
    for (const id of ["a", "b"]) store.merge("notes", id, big(id));
    store.close();
    store = start(file, { maxTotalBytes: 100_000 });
    store.getBytes("notes", "a");
    expect(() => store.getBytes("notes", "b")).toThrow(/maxTotalBytes/);
    store.delete("notes", "a");
    expect(() => store.getBytes("notes", "b")).not.toThrow();
    store.close();
    // Somebody lowered the limit below one document. It still opens.
    store = start(file, { maxTotalBytes: 10_000, maxDocumentBytes: 10_000 });
    expect(read(store.getBytes("notes", "a"))).toEqual({ text: "a".repeat(60_000) });
  });

  it("rejects what would make the file too big, and everything in it stays readable", async () => {
    const noise = (n: number) => Array.from({ length: n / 10 }, () => Math.random().toString(36).slice(2, 12).padEnd(10, "x")).join("");
    const store = start(file, { maxFileBytes: 400_000 });
    const texts: Record<string, string> = {};
    let refused = 0;
    for (let i = 0; i < 60; i++) {
      const text = noise(20_000);
      try {
        store.merge("notes", `${i}`, doc({ text }));
        texts[i] = text;
      } catch (cause) {
        expect((cause as Error).message).toMatch(/maxFileBytes \(400000\)/);
        refused++;
      }
      store.delete("notes", `${i}`);
      if (i % 7 === 0) await allSaved(store);
    }
    await allSaved(store);
    expect(refused).toBeGreaterThan(20);
    expect(Object.keys(texts).length).toBeGreaterThan(15);
    expect(store.size).toBe(0);
    for (const [id, text] of Object.entries(texts)) {
      expect(read(store.getBytes("notes", id))).toEqual({ text });
      store.delete("notes", id);
    }
    // Sending what is there already is no change, and deleting makes room.
    store.merge("notes", "0", store.getBytes("notes", "0"));
    expect(() => store.merge("notes", "new", doc({ text: noise(30_000) }))).toThrow(/maxFileBytes/);
    for (const id of ["0", "1", "2"]) store.erase("notes", id);
    store.merge("notes", "new", doc({ text: noise(30_000) }));
    await allSaved(store);
    store.close();
    expect(statSync(file).size).toBeLessThan(450_000);
  });

  it("goes on opening documents when unsaved ones fill the memory", async () => {
    const field = (letter: string) => Automerge.save(Automerge.from({ text: new Automerge.ImmutableString(letter.repeat(50_000)) }));
    let store = start();
    store.merge("notes", "old", field("x"));
    store.close();
    store = start(file, { maxTotalBytes: 200_000 });
    inside(store).exec("PRAGMA query_only = 1"); // as good as a full disk
    let kept = 0;
    for (let i = 0; i < 10; i++) {
      try {
        store.merge("notes", `${i}`, field(String(i)));
        kept++;
      } catch (cause) {
        expect((cause as Error).message).toMatch(/maxTotalBytes/);
      }
      store.delete("notes", `${i}`);
    }
    expect(kept).toBe(3);
    expect(String(read(store.getBytes("notes", "old")).text)).toBe("x".repeat(50_000));
    inside(store).exec("PRAGMA query_only = 0");
  });

  it("leaves nothing of a deleted or replaced text in the file", async () => {
    const store = start();
    const inFiles = (text: string) => readdirSync(folder).some((name) => readFileSync(join(folder, name)).includes(text));
    const page = Automerge.from<Record<string, unknown>>({ t: new Automerge.ImmutableString("SECRET-ONE") });
    store.merge("notes", "1", Automerge.save(page));
    for (let i = 0; i < 30; i++) store.merge("notes", `other ${i}`, doc({ a: "kept ".repeat(40) }));
    await allSaved(store);
    expect(inFiles("SECRET-ONE")).toBe(true);
    store.erase("notes", "1");
    if (process.platform !== "win32") expect(inFiles("SECRET-ONE")).toBe(false);
    store.close();
    expect(inFiles("SECRET-ONE")).toBe(false);
  });

  it("erases for good", async () => {
    const store = start();
    store.merge("notes", "1", doc({ a: "1" }));
    store.merge("notes", "2", doc({ a: "2" }));
    await allSaved(store);
    store.merge("notes", "1", doc({ b: "waiting to be written" }));
    store.erase("notes", "1");
    expect(store.has("notes", "1")).toBe(false);
    await allSaved(store);
    store.close();
    const again = start();
    expect([again.has("notes", "1"), again.has("notes", "2")]).toEqual([false, true]);
  });
});

describe("the file", () => {
  it("can be a URL, and is for its owner only", () => {
    start(pathToFileURL(file)).merge("a", "b", doc({ a: "1" }));
    expect(existsSync(file)).toBe(true);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("is not opened by two servers", () => {
    const store = start();
    store.merge("notes", "1", doc({ a: "1" }));
    // Another process, because that is what it is about. It waits 5 seconds.
    const other = spawnSync(process.execPath, [
      "-e",
      `const { DatabaseSync } = require("node:sqlite");
       const db = new DatabaseSync(${JSON.stringify(file)});
       try { db.exec("BEGIN EXCLUSIVE"); console.log("in"); } catch (e) { console.log(e.errcode & 0xff); }`,
    ]);
    expect(String(other.stdout).trim()).toBe("5");
    expect(() => start()).toThrow(/Another sync server uses it/);
    store.close();
    expect(read(start().getBytes("notes", "1"))).toEqual({ a: "1" });
  }, 20_000);

  it("is not made in a folder that isn't there", () => {
    expect(() => start(join(folder, "data", "sync.db"))).toThrow(/the folder of .*sync\.db doesn't exist/);
    expect(readdirSync(folder)).toEqual([]);
  });

  it("is never somebody else's", () => {
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE users (name TEXT); INSERT INTO users VALUES ('Ada')");
    db.close();
    const before = readFileSync(file);
    expect(() => start()).toThrow(/another program's database/);
    expect(readFileSync(file)).toEqual(before);

    const text = join(folder, "notes.txt");
    writeFileSync(text, "Shopping list. ".repeat(100));
    expect(() => start(text)).toThrow(/isn't a file that a sync server made/);
    expect(readFileSync(text, "utf8")).toBe("Shopping list. ".repeat(100));
  });

  it("from a newer version is left alone", () => {
    start().close();
    const db = new DatabaseSync(file);
    db.exec("PRAGMA user_version = 2");
    db.close();
    expect(() => start()).toThrow(/newer version/);
  });

  it("needs a path, and a Node that has SQLite", () => {
    expect(() => start("")).toThrow(TypeError);
    expect(() => start(null as unknown as string)).toThrow(TypeError);
    expect(() => start(file, { maxFileBytes: NaN })).toThrow(/maxFileBytes must be/);
    const builtin = jest.spyOn(process, "getBuiltinModule").mockReturnValue(undefined as never);
    expect(() => start()).toThrow(/needs Node 22\.13/);
    builtin.mockRestore();
    expect(existsSync(file)).toBe(false);
  });
});
