import { AsyncLocalStorage } from "node:async_hooks";
import { inspect } from "node:util";

const current = new AsyncLocalStorage<string>();

export function whileAnswering<T>(fn: string, work: () => T): T {
  return current.run(fn, work);
}

/**
 * A server function may start something without waiting for it, such as
 * `audit(what)`. When that fails, Node ends the process, and with it the site
 * for everyone. Log it, with the function that started it, and go on.
 *
 * For the server's own process only: a library must not decide this for an app.
 */
export function survivePromisesNobodyAwaits(): void {
  process.on("unhandledRejection", (cause) => {
    const fn = current.getStore();
    console.error(
      JSON.stringify({
        ts: new Date().toISOString(),
        msg:
          `${fn ? `${fn}()` : "something"} left a promise that failed, and nothing awaited it: ` +
          (cause instanceof Error ? cause.message : inspect(cause)),
        stack: cause instanceof Error ? cause.stack : undefined,
      }),
    );
  });
}
