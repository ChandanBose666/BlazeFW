import { inspect } from "node:util";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { RequestIdEnv } from "../middleware/request-id.js";
import { isRefused, type BlazeServer } from "../access.js";
import { byName, prepareArgs } from "../rpc/args.js";
import { whileAnswering } from "../rpc/background.js";
import { getServerFn } from "../rpc/registry.js";

/**
 * The RPC route the compiler's client stubs call:
 * `POST /<prefix>/:fnName` with a JSON object of named args in the body,
 * responding with the function's raw JSON return value (no envelope).
 * Contract recorded in ../../README.md (Phase 0.2 survey).
 */

/** Largest request body in bytes. The arguments of a function call, not a file. */
export const MAX_BODY_BYTES = 1024 * 1024;

export function rpc(server?: BlazeServer): Hono<RequestIdEnv> {
  const rpc = new Hono<RequestIdEnv>();

  rpc.use(
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      onError: (c) =>
        c.json(
          { error: { message: "Request body too large", requestId: c.get("requestId") } },
          413,
        ),
    }),
  );

  rpc.post("/:fnName", async (c) => {
    const fnName = c.req.param("fnName");
    const requestId = c.get("requestId");

    // Another site's page can send a form or text/plain here with the visitor's
    // cookies. For JSON the browser asks this server first, and it says no.
    if (!/^application\/json\s*(;|$)/i.test(c.req.header("content-type") ?? "")) {
      return c.json({ error: { message: "Send application/json", fn: fnName, requestId } }, 415);
    }

    const entry = getServerFn(fnName);
    if (!entry) {
      return c.json({ error: { message: "Unknown server function", fn: fnName, requestId } }, 404);
    }

    let args: unknown;
    try {
      args = await c.req.json();
    } catch {
      return c.json({ error: { message: "Malformed JSON body", requestId } }, 400);
    }
    if (typeof args !== "object" || args === null || Array.isArray(args)) {
      return c.json(
        { error: { message: "Request body must be a JSON object of named args", requestId } },
        400,
      );
    }

    const named = args as Record<string, unknown>;
    const prepared = entry.params ? prepareArgs(entry.params, named) : { values: [named] };
    if ("error" in prepared) {
      return c.json({ error: { message: prepared.error, fn: fnName, requestId } }, 400);
    }

    // A throwing function is handled by the app-level error handler (structured 500).
    const run = async () => entry.fn(...prepared.values);
    // Also remembers whose call this is, for what the function leaves running.
    const answer = (work: () => Promise<unknown>) => whileAnswering(fnName, work);
    const headers = new Headers();
    try {
      const result = await answer(() =>
        server
          ? server.handle(
              {
                fn: fnName,
                args: byName(entry.params, prepared.values, named),
                request: c.req.raw,
                headers,
              },
              run,
            )
          : run(),
      );
      headers.forEach((value, name) => c.header(name, value, { append: true }));
      return c.json(result ?? null);
    } catch (cause) {
      if (!isRefused(cause)) {
        // `throw "text"` has no message or stack, and Hono wouldn't log it.
        throw cause instanceof Error ? cause : new Error(`${fnName}() threw ${inspect(cause)}`);
      }
      headers.forEach((value, name) => c.header(name, value, { append: true }));
      return c.json({ error: { message: cause.message, fn: fnName, requestId } }, cause.status);
    }
  });

  return rpc;
}
