import { serve } from "@hono/node-server";
import { pathToFileURL } from "node:url";
import { createApp, type AppOptions } from "./app.js";
import { missingFromEnvironment } from "./env-file.js";
import { survivePromisesNobodyAwaits } from "./rpc/background.js";

export { createApp, type AppOptions } from "./app.js";
export {
  registerServerFn,
  getServerFn,
  type ServerFn,
  type ServerFnParam,
} from "./rpc/registry.js";
export {
  defineServer,
  Refused,
  type BlazeServer,
  type Call,
  type ServerOptions,
} from "./access.js";

/** Start the HTTP server. Reads PORT from env (default 3000). */
export function start(options?: AppOptions): void {
  const port = Number(process.env.PORT ?? 3000);
  const app = createApp(options);
  survivePromisesNobodyAwaits();
  const missing = missingFromEnvironment();
  if (missing.length > 0) {
    console.warn(
      `[blazefw] .env sets ${missing.join(", ")}, but this process didn't get them. ` +
        `Start it with \`node --env-file=.env\`, or set them where it runs.`,
    );
  }

  serve({ fetch: app.fetch, port }, (info) => {
    console.log(
      JSON.stringify({
        ts: new Date().toISOString(),
        msg: "blazefw-server listening",
        port: info.port,
      }),
    );
  });
}

// Run when executed directly (`tsx watch src/index.ts` / `node dist/index.js`),
// not when imported as a library.
const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  start();
}
