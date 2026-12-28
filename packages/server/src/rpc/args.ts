/**
 * Puts the arguments of a call in order and checks them against the types the
 * function was written with. Shared with `vite dev` through
 * `@blazefw/server/dev`, so a call can't pass in dev and fail live.
 */

/** Written by the compiler (packages/compiler/src/slicer/param_types.rs). */
export type Check =
  | "string" | "number" | "boolean" | "null" | "undefined" | "any"
  | { literal: string | number | boolean }
  | { array: Check }
  | { record: Check }
  | { union: Check[] }
  | { object: Record<string, Check> };

/** A parameter as the compiler lists it, in order. */
export interface ServerFnParam {
  name: string;
  /** `...tags`: the client sends the rest as one array. */
  rest?: boolean;
  /** Left out: not checked. */
  check?: Check;
}

export type PreparedArgs = { values: unknown[] } | { error: string };

/** The argument list for the real function, or what is wrong with the call. */
export function prepareArgs(
  params: readonly ServerFnParam[],
  args: Record<string, unknown>,
): PreparedArgs {
  const values: unknown[] = [];
  for (const p of params) {
    const given = Object.hasOwn(args, p.name) ? args[p.name] : undefined;
    const value = p.rest ? (given ?? []) : given;
    if (p.rest && !Array.isArray(value)) return { error: `${p.name} must be a list` };
    const result = apply(p.check ?? "any", value, p.name);
    if ("error" in result) return result;
    if (p.rest) values.push(...(result.value as unknown[]));
    else values.push(result.value);
  }
  return { values };
}

/** The checked arguments by name again, for `before`. */
export function byName(
  params: readonly ServerFnParam[] | undefined,
  values: readonly unknown[],
  named: Record<string, unknown>,
): Record<string, unknown> {
  if (!params) return named;
  return Object.fromEntries(params.map((p, i) => [p.name, p.rest ? values.slice(i) : values[i]]));
}

type Applied = { value: unknown } | { error: string };

const EXPECTED = {
  string: "a string",
  number: "a number",
  boolean: "true or false",
  null: "null",
  undefined: "left out",
};

const size = (v: unknown) => (typeof v === "object" && v !== null ? Object.keys(v).length : 0);

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Returns the value with undeclared properties left out. TypeScript says they
 * aren't there, so code like `db.user.update({ data })` trusts that they aren't,
 * and an `isAdmin` that someone added must not get through.
 */
function apply(check: Check, value: unknown, path: string): Applied {
  if (check === "any") return { value };
  if (typeof check === "string") {
    // `1e999` is valid JSON, and Infinity in JavaScript.
    if (check === "number" && typeof value === "number" && !Number.isFinite(value)) {
      return { error: `${path} must be a number` };
    }
    const actual = value === null ? "null" : typeof value;
    return actual === check ? { value } : { error: `${path} must be ${EXPECTED[check]}` };
  }
  if ("literal" in check) {
    return value === check.literal
      ? { value }
      : { error: `${path} must be ${JSON.stringify(check.literal)}` };
  }
  if ("union" in check) {
    const errors: string[] = [];
    let best: { value: unknown } | undefined;
    for (const option of check.union) {
      const result = apply(option, value, path);
      if ("error" in result) errors.push(result.error);
      // `{ id } | { id, note }`: the option that recognises more is the right one.
      else if (!best || size(result.value) > size(best.value)) best = result;
    }
    if (best) return best;
    // With one real option, its own message says more than "one of".
    const real = check.union.filter((o) => o !== "undefined" && o !== "null");
    if (real.length === 1) return apply(real[0]!, value, path);
    return { error: `${path} has the wrong type` };
  }
  if ("array" in check) {
    if (!Array.isArray(value)) return { error: `${path} must be a list` };
    const items: unknown[] = [];
    for (const [i, item] of value.entries()) {
      const result = apply(check.array, item, `${path}[${i}]`);
      if ("error" in result) return result;
      items.push(result.value);
    }
    return { value: items };
  }
  if (!isObject(value)) return { error: `${path} must be an object` };
  const keys = "record" in check ? Object.keys(value) : Object.keys(check.object);
  const out: [string, unknown][] = [];
  for (const key of keys) {
    const given = Object.hasOwn(value, key) ? value[key] : undefined;
    const result = apply("record" in check ? check.record : check.object[key]!, given, `${path}.${key}`);
    if ("error" in result) return result;
    if (given !== undefined) out.push([key, result.value]);
  }
  return { value: Object.fromEntries(out) };
}
