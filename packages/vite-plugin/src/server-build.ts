import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { UserConfig } from "vite";
import type { RpcFunction } from "./bridge.js";

/**
 * The production server: `vite build && vite build --ssr`.
 *
 * The browser build writes down the server functions of every .blazefw file the
 * site loads: the ones it replaced with calls. The second build bundles those,
 * with an entry that hands them to @blazefw/server.
 */
export const SERVER_ENTRY_ID = "virtual:blazefw/server";
export const RESOLVED_SERVER_ENTRY_ID = "\0" + SERVER_ENTRY_ID;

/** One server function and the file it lives in, relative to the root. */
export interface Endpoint {
  file: string;
  fn: RpcFunction;
}

/** The part of the user's config a server build reads. */
type BuildInput = Pick<UserConfig, "build">;

/** A plain `--ssr`, with no entry of the app's own. */
export function wantsServerBuild(config: BuildInput, command: string): boolean {
  return (
    command === "build" && config.build?.ssr === true && !config.build.rollupOptions?.input
  );
}

/** Its output goes next to the site, not over it: `dist` → `dist-server`. */
export function serverBuildConfig(config: BuildInput): UserConfig {
  return {
    build: {
      outDir: `${siteDir(config)}-server`,
      copyPublicDir: false,
      rollupOptions: { input: { server: SERVER_ENTRY_ID } },
    },
    ssr: {
      // These ship as TypeScript, which Node can't load from node_modules.
      noExternal: [/^@blazefw\/(?!server$)/],
      external: ["@blazefw/server"],
    },
  };
}

function siteDir(config: BuildInput): string {
  return (config.build?.outDir ?? "dist").replace(/[\\/]+$/, "");
}

const toUrlPath = (path: string) => path.split(sep).join("/");

const listPath = (cacheDir: string) => join(cacheDir, "blazefw", "endpoints.json");

export function writeEndpoints(cacheDir: string, root: string, endpoints: Iterable<Endpoint>) {
  const list = [...endpoints].map(({ file, fn }) => ({ file: toUrlPath(relative(root, file)), fn }));
  mkdirSync(dirname(listPath(cacheDir)), { recursive: true });
  writeFileSync(listPath(cacheDir), JSON.stringify(list, null, 2));
}

/** The server's entry module, or an error message. */
export function serverEntry(
  config: { root: string; cacheDir: string; build: { outDir: string } },
): { code: string } | { error: string } {
  if (!existsSync(listPath(config.cacheDir))) {
    return { error: "run `vite build` before `vite build --ssr`: it finds out which functions the site calls." };
  }
  const endpoints = JSON.parse(readFileSync(listPath(config.cacheDir), "utf8")) as Endpoint[];
  const files = [...new Set(endpoints.map((e) => e.file))];
  const outDir = resolve(config.root, config.build.outDir);
  const site = toUrlPath(relative(outDir, outDir.replace(/-server$/, "")));
  return {
    code: [
      `import { registerServerFn, start } from "@blazefw/server";`,
      `import { fileURLToPath } from "node:url";`,
      ...files.map(
        (f, i) => `import * as m${i} from ${JSON.stringify(toUrlPath(resolve(config.root, f)))};`,
      ),
      // An unnamed default export has no name to be listed under.
      `const pick = (m, name) => m.__blazefw_functions?.[name] ?? m.default;`,
      ...endpoints.map(({ file, fn }) => {
        const name = JSON.stringify(fn.name);
        return `registerServerFn(${name}, pick(m${files.indexOf(file)}, ${name}), ${JSON.stringify(fn.params)});`;
      }),
      `start({ demo: false, site: fileURLToPath(new URL(${JSON.stringify(site)}, import.meta.url)) });`,
    ].join("\n"),
  };
}
