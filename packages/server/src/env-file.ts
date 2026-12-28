import { existsSync, readFileSync } from "node:fs";
import * as util from "node:util";

/**
 * `vite dev` loads `.env`; Node doesn't unless told to. Code like
 * `process.env.SECRET ?? "dev-secret"` then runs with the fallback, and nothing
 * shows it. Returns the names that are in the file and not in the environment.
 */
export function missingFromEnvironment(file = ".env"): string[] {
  // Older than Node 20.12: nothing to read it with, so nothing to say.
  if (!existsSync(file) || typeof util.parseEnv !== "function") return [];
  return Object.keys(util.parseEnv(readFileSync(file, "utf8"))).filter(
    // Those are for the browser build, which has read them.
    (name) => process.env[name] === undefined && !name.startsWith("VITE_"),
  );
}
