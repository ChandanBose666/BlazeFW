import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as util from "node:util";

/**
 * Puts the variables of `.env` and its variants into `process.env`, where server
 * functions look, for `vite dev`. What is set already stays.
 *
 * The same files in the same order as Vite. A built server gets its variables
 * from where it runs: `node --env-file=.env dist-server/server.js`.
 */
export function loadEnvFiles(dir: string | false, mode: string): void {
  // `parseEnv` came with Node 20.12.
  if (!dir || typeof util.parseEnv !== "function") return;
  const values = Object.assign(
    {},
    ...[".env", ".env.local", `.env.${mode}`, `.env.${mode}.local`]
      .map((name) => join(dir, name))
      .filter((file) => existsSync(file))
      .map((file) => util.parseEnv(readFileSync(file, "utf8"))),
  ) as Record<string, string>;
  for (const [name, value] of Object.entries(values)) process.env[name] ??= value;
}
