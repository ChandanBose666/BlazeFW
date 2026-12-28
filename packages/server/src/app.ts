import { Hono } from "hono";
import { requestId, type RequestIdEnv } from "./middleware/request-id.js";
import { requestLogger } from "./middleware/logging.js";
import { health } from "./routes/health.js";
import { isBlazeServer, type BlazeServer } from "./access.js";
import { rpc } from "./routes/rpc.js";
import { site } from "./routes/static.js";
import { registerDemoFunctions } from "./rpc/demo.js";

export interface AppOptions {
  /**
   * Register the repository's demo function and the dev-only error route.
   * @default true
   */
  demo?: boolean;
  /** Folder with a built site to serve next to the RPC routes. */
  site?: string;
  /** Vite's `base`, when the site isn't at the root of its address. @default "/" */
  base?: string;
  /** Decides who may call what. Without it, anyone may call everything. */
  server?: BlazeServer;
}

/**
 * Assemble the BlazeFW server app. Pure — no listening socket, no env
 * reads beyond NODE_ENV gating — so tests can call `app.request()` directly.
 */
export function createApp({ demo = true, site: dir, base, server }: AppOptions = {}): Hono<RequestIdEnv> {
  if (server !== undefined && !isBlazeServer(server)) {
    throw new TypeError(
      "[blazefw] the default export of blazefw.server.ts must be what defineServer() returns",
    );
  }
  const app = new Hono<RequestIdEnv>();

  app.use(requestId());
  app.use(requestLogger());

  app.onError((err, c) => {
    const id = c.get("requestId");
    console.error(
      JSON.stringify({
        ts: new Date().toISOString(),
        requestId: id,
        msg: err.message,
        stack: err.stack,
      }),
    );
    // Never leak the stack (or message) to the client.
    return c.json({ error: { message: "Internal server error", requestId: id } }, 500);
  });

  app.route("/", health);

  if (demo) registerDemoFunctions();
  // Primary prefix matches the documented compiler contract (__blazefw);
  // __ultimate is a legacy alias from pre-rename planning docs. See README.
  app.route("/api/__blazefw", rpc(server));
  app.route("/api/__ultimate", rpc(server));

  // Dev-only route to exercise the error handler end to end.
  if (demo && process.env.NODE_ENV !== "production") {
    app.get("/__boom", () => {
      throw new Error("deliberate test error from /__boom");
    });
  }

  if (dir) app.route("/", site(dir, base));

  return app;
}
