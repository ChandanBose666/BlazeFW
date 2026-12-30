import { describe, expect, it } from "vitest";
import { prepareArgs, type Check } from "./args.js";

const optional = (check: Check): Check => ({ union: [check, "undefined"] });
/** What one argument of this type becomes, or the complaint. */
const one = (check: Check, value: unknown) => {
  const r = prepareArgs([{ name: "x", check }], value === undefined ? {} : { x: value });
  return "error" in r ? r.error : r.values[0];
};

describe("prepareArgs", () => {
  it("refuses what the type rules out", () => {
    expect(one("string", { $ne: null })).toBe("x must be a string");
    expect(one("string", undefined)).toBe("x must be a string");
    expect(one("string", null)).toBe("x must be a string");
    expect(one("number", "1")).toBe("x must be a number");
    expect(one("number", JSON.parse("1e999"))).toBe("x must be a number");
    expect(one("boolean", 0)).toBe("x must be true or false");
    expect(one({ array: "number" }, [1, "2"])).toBe("x[1] must be a number");
    expect(one({ array: "number" }, { length: 1 })).toBe("x must be a list");
    expect(one({ object: { a: { object: { b: "string" } } } }, { a: { b: 1 } })).toBe("x.a.b must be a string");
    expect(one({ object: {} }, [])).toBe("x must be an object");
    expect(one({ record: "number" }, { a: "b" })).toBe("x.a must be a number");
    expect(one({ union: [{ literal: "asc" }, { literal: "desc" }] }, "drop")).toBe("x has the wrong type");
    expect(one(optional("number"), "1")).toBe("x must be a number");
    expect(one({ literal: 1 }, "1")).toBe("x must be 1");
  });

  it("lets through what fits", () => {
    expect(one("any", { a: [1] })).toEqual({ a: [1] });
    expect(one(optional("string"), undefined)).toBeUndefined();
    expect(one({ union: ["string", "null"] }, null)).toBeNull();
    expect(one({ record: "number" }, { a: 1 })).toEqual({ a: 1 });
    expect(one({ object: { a: optional("string") } }, {})).toEqual({});
  });

  it("drops properties the type doesn't have", () => {
    const user: Check = { object: { name: "string", address: { object: { city: "string" } } } };
    expect(one(user, { name: "A", isAdmin: true, address: { city: "Pune", id: 7 } })).toEqual({
      name: "A", address: { city: "Pune" },
    });
  });

  it("keeps the most it can in a union of objects", () => {
    const check: Check = { union: [{ object: { id: "string" } }, { object: { id: "string", note: "string" } }] };
    expect(one(check, { id: "1", note: "n" })).toEqual({ id: "1", note: "n" });
  });

  it("is not fooled by names every object has", () => {
    const args = JSON.parse('{"__proto__": {"x": "hi"}}');
    expect(prepareArgs([{ name: "x", check: "string" }], args)).toEqual({ error: "x must be a string" });
    expect(prepareArgs([{ name: "toString", check: optional("string") }], {})).toEqual({ values: [undefined] });
    const record = one({ record: "any" }, JSON.parse('{"__proto__": {"admin": true}}')) as object;
    expect((record as { admin?: boolean }).admin).toBeUndefined();
  });

  it("keeps what any fitting option of a union declares, at every level", () => {
    const id: Check = { object: { id: "string" } };
    const noted: Check = { object: { id: "string", note: "string" } };
    expect(one({ union: [{ object: { a: "string" } }, { object: { b: "string" } }] }, { a: "1", b: "2", c: "3" })).toEqual({ a: "1", b: "2" });
    const nested: Check = { union: [{ object: { item: id } }, { object: { item: noted } }] };
    expect(one(nested, { item: { id: "1", note: "n", role: "admin" } })).toEqual({ item: { id: "1", note: "n" } });
    const listed: Check = { union: [{ array: id }, { array: noted }] };
    expect(one(listed, [{ id: "1", note: "n", role: "admin" }, { id: "2", note: "m" }])).toEqual([{ id: "1", note: "n" }, { id: "2", note: "m" }]);
    // An option that doesn't fit adds nothing.
    expect(one({ union: [id, { object: { id: "number", secret: "string" } }] }, { id: "1", secret: "s" })).toEqual({ id: "1" });
    const proto = one({ union: [{ record: "any" }, { object: { a: "string" } }] }, JSON.parse('{"a":"1","__proto__":{"admin":true}}'));
    expect((proto as { admin?: boolean }).admin).toBeUndefined();
  });

  it("doesn't walk through what two options of a union both leave alone", () => {
    const deep = JSON.parse("[".repeat(20000) + "]".repeat(20000));
    const out = one({ union: ["any", { array: "any" }] }, deep) as unknown[];
    // Not `toEqual`: comparing would walk all of it.
    expect(out.length === 1 && out[0] === deep[0]).toBe(true);
  });

  it("takes null in a list for a part that was left out", () => {
    // What `["a", undefined]` looks like after JSON.
    expect(one({ array: optional("string") }, ["a", null])).toEqual(["a", undefined]);
    expect(one({ array: "string" }, ["a", null])).toBe("x[1] must be a string");
    expect(one({ array: { union: ["string", "null"] } }, ["a", null])).toEqual(["a", null]);
  });

  it("checks lists of a fixed shape", () => {
    const pair: Check = { tuple: ["number", "string"] };
    expect(one(pair, [1, "a"])).toEqual([1, "a"]);
    expect(one(pair, [1])).toBe("x[1] must be a string");
    expect(one(pair, [1, "a", "b"])).toBe("x must have 2 item(s) at most");
    expect(one(pair, ["1", "a"])).toBe("x[0] must be a number");
    expect(one(pair, { 0: 1, 1: "a", length: 2 })).toBe("x must be a list");
    expect(one({ tuple: [{ object: { id: "string" } }] }, [{ id: "1", role: "admin" }])).toEqual([{ id: "1" }]);

    const open: Check = { tuple: ["number", optional("string")], rest: "boolean" };
    expect(one(open, [1])).toEqual([1]);
    expect(one(open, [1, "a", true, false])).toEqual([1, "a", true, false]);
    expect(one(open, [1, "a", true, 0])).toBe("x[3] must be true or false");
    // What `[1, undefined, true]` looks like after JSON.
    expect(one(open, [1, null, true])).toEqual([1, undefined, true]);
    expect(one(pair, [1, null])).toBe("x[1] must be a string");
  });

  it("checks types that contain themselves, all the way down", () => {
    const tree: Check = { object: { value: "string", kids: { array: { ref: "Tree" } } } };
    const param = { name: "x", check: tree, defs: { Tree: tree } };
    const nested = (depth: number, leaf: unknown) => {
      for (let i = 0; i < depth; i++) leaf = { value: "v", kids: [leaf], role: "admin" };
      return leaf;
    };
    const run = (value: unknown) => prepareArgs([param], { x: value });

    expect(run(nested(3, { value: "leaf", kids: [] }))).toEqual({
      values: [{ value: "v", kids: [{ value: "v", kids: [{ value: "v", kids: [{ value: "leaf", kids: [] }] }] }] }],
    });
    expect(run(nested(3, { value: 1, kids: [] }))).toEqual({ error: "x.kids[0].kids[0].kids[0].value must be a string" });
    expect(run(nested(150, { value: "leaf", kids: [] }))).toHaveProperty("values");
    // 1 MB of `{"value":"v","kids":[` nests about 50,000 deep.
    expect(run(nested(50_000, { value: "leaf", kids: [] }))).toHaveProperty("error", expect.stringMatching(/nested too deeply$/));

    // Every level is looked at once, however many options a union has.
    const list: Check = { object: { head: "number", tail: optional({ ref: "List" }) } };
    let chain: unknown = { head: "bad" };
    for (let i = 0; i < 100; i++) chain = { head: 1, tail: chain };
    expect(prepareArgs([{ name: "x", check: list, defs: { List: list } }], { x: chain })).toHaveProperty(
      "error",
      expect.stringMatching(/tail\.head must be a number$/),
    );
    const kids: Check = { array: { ref: "Node" } };
    const node: Check = { union: [{ object: { kids, type: { literal: "a" } } }, { object: { kids, type: { literal: "b" } } }] };
    let deep: unknown = { type: "b", kids: [] };
    for (let i = 0; i < 100; i++) deep = { type: i % 2 ? "a" : "b", kids: [deep] };
    expect(prepareArgs([{ name: "x", check: node, defs: { Node: node } }], { x: deep })).toEqual({ values: [deep] });

    expect(() => prepareArgs([{ name: "x", check: { ref: "Gone" } }], { x: 1 })).toThrow("no check called Gone");
  });

  it("spreads a rest parameter and checks each item", () => {
    const params = [{ name: "a" }, { name: "ids", rest: true, check: { array: "number" } as Check }];
    expect(prepareArgs(params, { a: 1, ids: [2, 3] })).toEqual({ values: [1, 2, 3] });
    expect(prepareArgs(params, { a: 1 })).toEqual({ values: [1] });
    expect(prepareArgs(params, { a: 1, ids: "23" })).toEqual({ error: "ids must be a list" });
    expect(prepareArgs(params, { a: 1, ids: ["2"] })).toEqual({ error: "ids[0] must be a number" });
  });
});
