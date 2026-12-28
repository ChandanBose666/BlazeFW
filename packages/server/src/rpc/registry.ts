import type { ServerFnParam } from "./args.js";

export type { Check, ServerFnParam } from "./args.js";

/** A server-classified function callable over the RPC route. */
export type ServerFn = (args: Record<string, unknown>) => Promise<unknown>;

interface Entry {
  fn: (...args: any[]) => unknown;
  /** Set for functions written with positional arguments. */
  params?: readonly ServerFnParam[];
}

const registry = new Map<string, Entry>();

/** Register a function that takes the wire's named args as one object. */
export function registerServerFn(name: string, fn: ServerFn): void;
/**
 * Register a function as it was written, `getUser(id, limit)`. `params` puts
 * the named args back in order. This is the form a server build uses.
 */
export function registerServerFn(
  name: string,
  fn: (...args: any[]) => unknown,
  params: readonly ServerFnParam[],
): void;
export function registerServerFn(
  name: string,
  fn: (...args: any[]) => unknown,
  params?: readonly ServerFnParam[],
): void {
  registry.set(name, { fn, params });
}

export function getServerFn(name: string): Entry | undefined {
  return registry.get(name);
}
