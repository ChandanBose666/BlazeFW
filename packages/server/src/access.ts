import { AsyncLocalStorage } from "node:async_hooks";

/** Throw this to refuse a call. The browser gets the status and the message. */
export class Refused extends Error {
  override name = "Refused";
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 422 | 429 = 403,
    message = "Not allowed",
  ) {
    super(message);
  }
}

/** Compared by name: a bundled app and this package may hold two copies of the class. */
export function isRefused(cause: unknown): cause is Refused {
  if (!(cause instanceof Error) || cause.name !== "Refused") return false;
  // Any other number would turn the refusal into an answer, or into no answer.
  const { status } = cause as Refused;
  return Number.isInteger(status) && status >= 400 && status < 500;
}

export interface Call {
  /** Name of the server function. */
  fn: string;
  /** What the browser sent, by parameter name. Already checked against the types. */
  args: Readonly<Record<string, unknown>>;
  /** The HTTP request, for its headers. Its body has been read. */
  request: Request;
  /** Headers for the answer, such as `set-cookie`. */
  headers: Headers;
}

export interface ServerOptions<Context extends object> {
  /**
   * Runs before every server function. Throw `Refused` to stop the call. What it
   * returns is what `context()` gives inside the function.
   */
  before(call: Call): Context | Promise<Context>;
}

export interface BlazeServer<Context extends object = object> {
  /** What `before` returned for the call being answered. */
  context(): Context;
  /** Used by the server and by `vite dev`: `before`, then the function. */
  handle(call: Call, run: () => unknown): Promise<unknown>;
}

/**
 * The app's rules for its server functions. Export the result as the default of
 * `blazefw.server.ts`, next to `vite.config.ts` or in `src/`.
 */
export function defineServer<Context extends object>(
  options: ServerOptions<Context>,
): BlazeServer<Context> {
  if (typeof options?.before !== "function") {
    throw new TypeError("[blazefw] defineServer needs a `before` function");
  }
  const calls = new AsyncLocalStorage<Context>();
  return {
    context() {
      const current = calls.getStore();
      if (!current) {
        throw new Error("[blazefw] context() only works while a server function answers a call");
      }
      return current;
    },
    async handle(call, run) {
      const context = await options.before(call);
      if (typeof context !== "object" || context === null) {
        throw new TypeError("[blazefw] `before` must return an object, or throw Refused");
      }
      return calls.run(context, run);
    },
  };
}

/** Is this what `defineServer` returned? Anything else must not pass for a guard. */
export function isBlazeServer(value: unknown): value is BlazeServer {
  return typeof (value as BlazeServer | undefined)?.handle === "function";
}
