import { describe, it, expect } from "@jest/globals";
import * as Automerge from "@automerge/automerge";
import { compact } from "../compact.js";
import type { Doc } from "../document-store.js";
import { measure } from "../measure.js";

const text = (value: string) => new Automerge.ImmutableString(value);
/** One change, as `useSync` makes it: the whole value of one field. */
const set = (doc: Doc, key: string, value: unknown) =>
  Automerge.change(doc, { time: 0 }, (d) => {
    d[key] = typeof value === "string" ? text(value) : value;
  });
const values = (doc: Doc) =>
  Object.fromEntries(Object.entries(doc).map(([k, v]) => [k, Automerge.isImmutableString(v) ? String(v) : v]));
const copy = (doc: Doc) => Automerge.load<Record<string, unknown>>(Automerge.save(doc));
const both = (a: Doc, b: Doc) => values(Automerge.merge(copy(a), copy(b)));

/** Somebody typed `letters` letters, one at a time. */
function typed(letters: number, doc: Doc = Automerge.init()): Doc {
  let value = "";
  for (let i = 0; i < letters; i++) doc = set(doc, "text", (value += "abcde "[i % 6]));
  return doc;
}
const small = (doc: Doc) => compact(doc, measure(Automerge.save(doc), Infinity));

describe("compact", () => {
  it("keeps every value and drops the rest", () => {
    let doc = typed(1000);
    for (const [key, value] of Object.entries({ n: 1.5, whole: 7, yes: true, no: false, none: null, odd: 'a "b"\u0000é😀' })) {
      doc = set(doc, key, value);
    }
    const after = small(doc)!;
    expect(values(after)).toEqual(values(doc));
    expect(values(copy(after))).toEqual(values(doc));
    expect(measure(Automerge.save(after), Infinity)).toBeLessThan(10_000);
  });

  it("leaves a document alone when there is little to gain", () => {
    expect(small(typed(50))).toBeUndefined();
    // Big, but because of what it says.
    expect(small(set(Automerge.init(), "text", "x".repeat(400_000)))).toBeUndefined();
    expect(small(small(typed(1000))!)).toBeUndefined();
  });

  it("lets a page that was offline all the time bring back no old text and lose no new text", () => {
    const base = typed(500, set(set(Automerge.init(), "title", "old title"), "note", "old note"));
    const page = copy(base);
    const now = set(typed(500, base), "title", "new title");
    const after = small(now)!;

    // It wrote nothing. Its old title loses.
    expect(both(after, page)).toEqual(values(now));
    expect(both(page, after)).toEqual(values(now));
    // It changed what nobody else did. That counts.
    const edited = set(page, "note", "written offline");
    expect(both(after, edited)).toEqual({ ...values(now), note: "written offline" });
    expect(both(edited, after)).toEqual({ ...values(now), note: "written offline" });
  });

  it("gives the same answer as the whole history, whoever wrote last", () => {
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let round = 0; round < 25; round++) {
      // Big, and nearly all of it history.
      let doc = set(set(Automerge.init(), "text", "x".repeat(300_000)), "text", "");
      const keys = ["a", "b", "c", "d"];
      for (let i = 0; i < 12; i++) doc = set(doc, keys[random(4)]!, `first ${i}`);
      let page = copy(doc);
      for (let i = 0; i < random(12); i++) doc = set(doc, keys[random(4)]!, `server ${i}`);
      for (let i = 0; i < random(6); i++) page = set(page, keys[random(4)]!, `page ${i}`);
      const whole = both(doc, page);
      const result = both(small(doc)!, page);
      for (const key of Object.keys(whole)) {
        // Written at the same count on both sides, either one may win.
        const tie = new Set(Object.values(Automerge.getConflicts(Automerge.merge(copy(doc), copy(page)), key) ?? {}).map(String));
        if (tie.size > 1) expect(tie).toContain(result[key]);
        else expect(result[key]).toBe(whole[key]);
      }
    }
  });

  it("works for fields that different people wrote at the same count", () => {
    let doc = typed(1000);
    const pages = ["x", "y", "z"].map((key) => set(copy(doc), key, `from ${key}`));
    for (const page of pages) doc = Automerge.merge(doc, page);
    const after = small(doc)!;
    expect(values(after)).toEqual(values(doc));
    expect(both(after, pages[1]!)).toEqual(values(doc));
  });

  it("can be written to, and compacted again and again", () => {
    let doc = typed(1000);
    for (let i = 0; i < 5; i++) {
      const after = small(doc)!;
      expect(values(after)).toEqual(values(doc));
      doc = typed(1000, after);
    }
  });

  it("works again after a page brought the old history back", () => {
    let doc = typed(1000, set(Automerge.init(), "title", "t"));
    const page = copy(doc);
    for (let i = 0; i < 3; i++) {
      // From the file, as after a restart: Automerge counts differently then.
      doc = copy(small(doc)!);
      doc = Automerge.merge(doc, set(copy(page), "title", `from the page ${i}`));
      expect(measure(Automerge.save(doc), Infinity)).toBeGreaterThan(256_000);
    }
    const after = small(doc)!;
    expect(values(after)).toEqual(values(doc));
  });

  it("doesn't touch what it can't rebuild", () => {
    const deleted = Automerge.change(set(typed(1000), "gone", "x"), (d) => {
      delete d.gone;
    });
    expect(small(deleted)).toBeUndefined();
    expect(small(copy(deleted))).toBeUndefined();
    expect(small(set(typed(1000), "list", ["a"]))).toBeUndefined();
    expect(small(set(typed(1000), "count", new Automerge.Counter(3)))).toBeUndefined();
    expect(small(set(typed(1000), "when", new Date(0)))).toBeUndefined();
    let many = typed(1000);
    many = Automerge.change(many, (d) => {
      for (let i = 0; i < 10_001; i++) d[`k${i}`] = i;
    });
    expect(small(many)).toBeUndefined();
  });
});
