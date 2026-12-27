/** A server-classified function callable over the RPC route. */
export type ServerFn = (args: Record<string, unknown>) => Promise<unknown>;

/** A parameter as the compiler lists it, in order. */
export interface ServerFnParam {
  name: string;
  /** `...tags`: the client sends the rest as one array. */
  rest?: boolean;
}

const registry = new Map<string, ServerFn>();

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
  registry.set(
    name,
    params ? async (args) => fn(...toPositional(params, args)) : (fn as ServerFn),
  );
}

export function getServerFn(name: string): ServerFn | undefined {
  return registry.get(name);
}

function toPositional(params: readonly ServerFnParam[], args: Record<string, unknown>): unknown[] {
  return params.flatMap((p) => {
    const value = args[p.name];
    return p.rest ? (Array.isArray(value) ? value : []) : [value];
  });
}
