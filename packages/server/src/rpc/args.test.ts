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

  it("spreads a rest parameter and checks each item", () => {
    const params = [{ name: "a" }, { name: "ids", rest: true, check: { array: "number" } as Check }];
    expect(prepareArgs(params, { a: 1, ids: [2, 3] })).toEqual({ values: [1, 2, 3] });
    expect(prepareArgs(params, { a: 1 })).toEqual({ values: [1] });
    expect(prepareArgs(params, { a: 1, ids: "23" })).toEqual({ error: "ids must be a list" });
    expect(prepareArgs(params, { a: 1, ids: ["2"] })).toEqual({ error: "ids[0] must be a number" });
  });
});
