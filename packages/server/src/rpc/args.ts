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
  | { object: Record<string, Check> }
  /** A list of this length, or longer when `rest` says what follows. */
  | { tuple: Check[]; rest?: Check }
  /** The check of that name in the parameter's `defs`: a type that contains itself. */
  | { ref: string };

/** Types that contain themselves may nest this deep in one argument. */
const MAX_DEPTH = 200;

/** A parameter as the compiler lists it, in order. */
export interface ServerFnParam {
  name: string;
  /** `...tags`: the client sends the rest as one array. */
  rest?: boolean;
  /** Left out: not checked. */
  check?: Check;
  /** What `{ ref }` stands for. */
  defs?: Record<string, Check>;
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
    const result = apply(p.check ?? "any", value, p.name, { defs: p.defs ?? {}, done: new WeakMap() }, 0);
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

/** What `{ ref }` stands for, and what the checks by name have said so far in this argument. */
interface Scope {
  defs: Record<string, Check>;
  done: WeakMap<object, Map<string, Applied>>;
}

const EXPECTED = {
  string: "a string",
  number: "a number",
  boolean: "true or false",
  null: "null",
  undefined: "left out",
};


const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * What two options of a union let through of one value: every property that
 * either of them declares, at every level. TypeScript accepts `{ a, b }` for
 * `{ a: string } | { b: string }`, so neither may be dropped.
 */
function merge(a: unknown, b: unknown): unknown {
  // What both options passed on untouched, however deep it goes.
  if (a === b) return a;
  if (Array.isArray(a) && Array.isArray(b)) return a.map((item, i) => merge(item, b[i]));
  if (!isObject(a) || !isObject(b)) return a;
  // Not `out[key] = ...`: a property called `__proto__` would be something else.
  const out = new Map(Object.entries(a));
  for (const [key, value] of Object.entries(b)) out.set(key, out.has(key) ? merge(out.get(key), value) : value);
  return Object.fromEntries(out);
}

/** One item of a list. JSON has no undefined: a part that was left out arrives as null. */
function applyItem(check: Check, value: unknown, path: string, scope: Scope, depth: number): Applied {
  const result = apply(check, value, path, scope, depth);
  if (!("error" in result) || value !== null) return result;
  const leftOut = apply(check, undefined, path, scope, depth);
  return "error" in leftOut ? result : leftOut;
}

/**
 * Returns the value with undeclared properties left out. TypeScript says they
 * aren't there, so code like `db.user.update({ data })` trusts that they aren't,
 * and an `isAdmin` that someone added must not get through.
 */
function apply(
  check: Check,
  value: unknown,
  path: string,
  scope: Scope,
  depth: number,
): Applied {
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
  if ("ref" in check) {
    if (!Object.hasOwn(scope.defs, check.ref)) throw new Error(`no check called ${check.ref}`);
    // The text of a call may nest as deep as it likes, and each level is a call here.
    if (depth >= MAX_DEPTH) return { error: `${path} is nested too deeply` };
    if (typeof value !== "object" || value === null) return apply(scope.defs[check.ref]!, value, path, scope, depth + 1);
    // Once for each part of the argument: every option of a union gets here, and
    // without this a list 40 deep would be checked 2^40 times.
    const done = scope.done.get(value) ?? new Map<string, Applied>();
    scope.done.set(value, done);
    let result = done.get(check.ref);
    if (!result) done.set(check.ref, (result = apply(scope.defs[check.ref]!, value, path, scope, depth + 1)));
    return result;
  }
  if ("union" in check) {
    const errors = new Map<Check, string>();
    let best: { value: unknown } | undefined;
    for (const option of check.union) {
      const result = apply(option, value, path, scope, depth);
      if ("error" in result) errors.set(option, result.error);
      else best = best ? { value: merge(best.value, result.value) } : result;
    }
    if (best) return best;
    // With one real option, its own message says more than "one of".
    const real = check.union.filter((o) => o !== "undefined" && o !== "null");
    if (real.length === 1) return { error: errors.get(real[0]!)! };
    return { error: `${path} has the wrong type` };
  }
  if ("array" in check) {
    if (!Array.isArray(value)) return { error: `${path} must be a list` };
    const items: unknown[] = [];
    for (const [i, item] of value.entries()) {
      const result = applyItem(check.array, item, `${path}[${i}]`, scope, depth);
      if ("error" in result) return result;
      items.push(result.value);
    }
    return { value: items };
  }
  if ("tuple" in check) {
    if (!Array.isArray(value)) return { error: `${path} must be a list` };
    const { tuple, rest } = check;
    if (!rest && value.length > tuple.length) {
      return { error: `${path} must have ${tuple.length} item(s) at most` };
    }
    const items: unknown[] = [];
    for (let i = 0; i < Math.max(value.length, tuple.length); i++) {
      const item = tuple[i] ?? rest!;
      const result = applyItem(item, value[i], `${path}[${i}]`, scope, depth);
      if ("error" in result) return result;
      if (i < value.length) items.push(result.value);
    }
    return { value: items };
  }
  if (!isObject(value)) return { error: `${path} must be an object` };
  const keys = "record" in check ? Object.keys(value) : Object.keys(check.object);
  const out: [string, unknown][] = [];
  for (const key of keys) {
    const given = Object.hasOwn(value, key) ? value[key] : undefined;
    const result = apply("record" in check ? check.record : check.object[key]!, given, `${path}.${key}`, scope, depth);
    if ("error" in result) return result;
    if (given !== undefined) out.push([key, result.value]);
  }
  return { value: Object.fromEntries(out) };
}
