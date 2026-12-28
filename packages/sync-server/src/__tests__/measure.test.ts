import { describe, expect, it } from "@jest/globals";
import * as Automerge from "@automerge/automerge";
import { DocumentStore } from "../document-store.js";
import { measure, TooLarge } from "../measure.js";

const text = (value: string) => new Automerge.ImmutableString(value);
const doc = (value: string) => Automerge.save(Automerge.from<Record<string, unknown>>({ t: text(value) }));

describe("measure", () => {
  it("counts what is inside, not how small it was packed", () => {
    const packed = doc("x".repeat(5_000_000));
    expect(packed.length).toBeLessThan(20_000);
    expect(measure(packed, 1e9)).toBeGreaterThan(5_000_000);
    expect(() => measure(packed, 1_000_000)).toThrow(TooLarge);
  });

  it("counts the history", () => {
    let d = Automerge.init<Record<string, unknown>>();
    for (let i = 0; i < 100; i++) d = Automerge.change(d, (x) => { x.t = text(String(i).padEnd(1000, "y")); });
    expect(measure(Automerge.save(d), 1e9)).toBeGreaterThan(100_000);
  });

  it("reads single changes too, packed or not", () => {
    for (const size of [10, 50_000]) {
      const d = Automerge.from<Record<string, unknown>>({ t: text("z".repeat(size)) });
      const change = Automerge.getLastLocalChange(d)!;
      expect(measure(change, 1e9)).toBeGreaterThan(size);
      expect(() => measure(change, size)).toThrow(TooLarge);
    }
  });

  it("agrees that every document Automerge writes is one", () => {
    let d = Automerge.init<Record<string, unknown>>();
    for (let i = 0; i < 40; i++) {
      d = Automerge.change(d, `edit ${i}`, (x) => {
        x["k" + (i % 7)] = [i, -i, i / 3, true, null, text("é".repeat(i)), new Date(i), new Uint8Array(i)][i % 8];
        if (i % 5 === 0) x["list"] = [1, { a: i }];
        if (i % 9 === 0) delete x["k3"];
      });
      const other = Automerge.change(Automerge.clone(d), (x) => { x["o"] = text("other" + i); });
      if (i % 4 === 0) d = Automerge.merge(d, other);
      expect(measure(Automerge.save(d), 1e9)).toBeGreaterThan(0);
    }
    expect(measure(Automerge.save(Automerge.init()), 1e9)).toBe(0);
  });

  it("throws for anything else, and never reads past the end", () => {
    const good = doc("hello world, a little longer than nothing");
    for (let i = 0; i < good.length; i++) expect(() => measure(good.subarray(0, i), 1e9)).toThrow();
    for (const bytes of [[0xff], [1, 2, 3, 4], [0x85, 0x6f, 0x4a, 0x83, 0, 0, 0, 0, 7, 0], [0x85, 0x6f, 0x4a, 0x83, 0, 0, 0, 0, 0, ...Array(12).fill(255)]]) {
      expect(() => measure(new Uint8Array(bytes), 1e9)).toThrow();
    }
  });
});

describe("DocumentStore limits", () => {
  it("leaves the document alone when a change is refused", () => {
    const store = new DocumentStore({ maxDocumentBytes: 5_000 });
    store.merge("a", "b", doc("x".repeat(3_000)));
    const before = store.getBytes("a", "b");
    expect(() => store.merge("a", "b", doc("y".repeat(3_000)))).toThrow(/maxDocumentBytes/);
    expect(() => store.merge("a", "b", doc("y".repeat(300_000)))).toThrow(/maxDocumentBytes/);
    expect(store.getBytes("a", "b")).toEqual(before);
    store.merge("a", "b", doc("z")); // still usable
  });

  it("limits all documents together, and gives room back", () => {
    const store = new DocumentStore({ maxTotalBytes: 10_000 });
    store.merge("a", "1", doc("x".repeat(6_000)));
    expect(() => store.merge("a", "2", doc("x".repeat(6_000)))).toThrow(/maxTotalBytes/);
    store.delete("a", "1");
    store.merge("a", "2", doc("x".repeat(6_000)));
  });
});
