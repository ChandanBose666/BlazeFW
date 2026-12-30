import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { UserConfig } from "vite";
import type { Check } from "@blazefw/server/dev";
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

/** The app's `defineServer` file, or an error when it can't be told which one counts. */
export function findServerFile(root: string): { file?: string } | { error: string } {
  const found = ["", "src"].flatMap((dir) =>
    ["ts", "mts", "js", "mjs"].map((ext) => join(root, dir, `blazefw.server.${ext}`)).filter(existsSync),
  );
  if (found.length > 1) return { error: `found ${found.join(" and ")}. Keep one of them.` };
  return { file: found[0] };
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

/** What the browser build leaves for the server build. */
interface List {
  endpoints: Endpoint[];
  /** The app's own files in the site, and what was in them. */
  sources: Record<string, string>;
}

const digest = (file: string) => createHash("sha256").update(readFileSync(file)).digest("base64url");

export function writeEndpoints(
  cacheDir: string,
  root: string,
  endpoints: Iterable<Endpoint>,
  files: Iterable<string>,
) {
  const local = (file: string) => toUrlPath(relative(root, file));
  const list: List = {
    endpoints: [...endpoints].map(({ file, fn }) => ({ file: local(file), fn })),
    sources: Object.fromEntries([...files].map((file) => [local(file), digest(file)])),
  };
  mkdirSync(dirname(listPath(cacheDir)), { recursive: true });
  writeFileSync(listPath(cacheDir), JSON.stringify(list, null, 2));
}

/** `undefined` when there is none, or an older version of this plugin wrote it. */
function readList(cacheDir: string): List | undefined {
  if (!existsSync(listPath(cacheDir))) return undefined;
  const list = JSON.parse(readFileSync(listPath(cacheDir), "utf8")) as List | Endpoint[];
  return Array.isArray(list) ? undefined : list;
}

/** Files of the site that aren't what they were when the list was written. */
function changedSince(list: List, root: string): string[] {
  return Object.entries(list.sources)
    .filter(([file, was]) => !existsSync(resolve(root, file)) || digest(resolve(root, file)) !== was)
    .map(([file]) => file);
}

/**
 * Server functions of one file that the list knows in another shape, or not at
 * all. The server would check the arguments of the old one.
 */
export function outdated(
  cacheDir: string,
  root: string,
  file: string,
  functions: readonly RpcFunction[],
): string[] {
  const listed = (readList(cacheDir)?.endpoints ?? []).filter((e) => resolve(root, e.file) === resolve(file));
  const shape = (fns: readonly RpcFunction[]) => new Map(fns.map((fn) => [fn.name, JSON.stringify(fn)]));
  const [then, now] = [shape(listed.map((e) => e.fn)), shape(functions)];
  return [...new Set([...then.keys(), ...now.keys()])].filter((name) => then.get(name) !== now.get(name));
}

/** What someone should know before this server is reachable: who may call, and what isn't checked. */
export function serverNotes(root: string, endpoints: readonly Endpoint[]): string[] {
  const guard = findServerFile(root);
  const names = endpoints.map((e) => e.fn.name).join(", ");
  const unchecked = endpoints.flatMap(({ fn }) =>
    fn.params.filter((p) => p.unchecked.length > 0).map((p) => `${fn.name}(${p.name}): ${p.unchecked.join(", ")}`),
  );
  return [
    ...("file" in guard && guard.file ? [] : endpoints.length > 0
      ? [`anyone who can reach this server can call: ${names}. Add blazefw.server.ts with defineServer() to decide who may.`]
      : []),
    ...(unchecked.length > 0
      ? [`these arguments are passed on unchecked, because the compiler can't read their types:\n  ${unchecked.join("\n  ")}`]
      : []),
  ];
}

/**
 * `tuple` and `ref`, which @blazefw/server reads from 0.3.0 on. An older one
 * would refuse honest calls. `ref` is common: any named type used twice.
 */
function isNewCheck(check: Check | undefined): boolean {
  if (typeof check !== "object") return false;
  if ("tuple" in check || "ref" in check) return true;
  if ("array" in check) return isNewCheck(check.array);
  if ("record" in check) return isNewCheck(check.record);
  if ("union" in check) return check.union.some(isNewCheck);
  return "object" in check && Object.values(check.object).some(isNewCheck);
}

const isBefore03 = (version: string) => /^0\.[012]\./.test(version);

/** The server's entry module, or an error message. `serverVersion`: the app's @blazefw/server. */
export function serverEntry(
  config: { root: string; cacheDir: string; base: string; build: { outDir: string } },
  serverVersion?: string,
): { code: string; notes: string[] } | { error: string } {
  const list = readList(config.cacheDir);
  if (!list) {
    return { error: "run `vite build` before `vite build --ssr`: it finds out which functions the site calls." };
  }
  const { endpoints } = list;
  const tooNew = endpoints.filter(({ fn }) => fn.params.some((p) => isNewCheck(p.check))).map((e) => e.fn.name);
  if (serverVersion && isBefore03(serverVersion) && tooNew.length > 0) {
    return {
      error:
        `@blazefw/server ${serverVersion} can't check the arguments of ${tooNew.join(", ")}: types that are ` +
        `used more than once and lists of a fixed shape need 0.3.0 or newer. Raise @blazefw/server in your package.json.`,
    };
  }
  const changed = changedSince(list, config.root);
  const files = [...new Set(endpoints.map((e) => e.file))];
  const outDir = resolve(config.root, config.build.outDir);
  const guard = findServerFile(config.root);
  if ("error" in guard) return guard;
  const site = toUrlPath(relative(outDir, outDir.replace(/-server$/, "")));
  return {
    notes: [
      ...serverNotes(config.root, endpoints),
      ...(changed.length > 0
        ? [`changed since the last \`vite build\`: ${changed.join(", ")}. Run that again as well, or the site stays old and calls to anything new fail.`]
        : []),
    ],
    code: [
      `import { registerServerFn, start } from "@blazefw/server";`,
      `import { fileURLToPath } from "node:url";`,
      ...files.map(
        (f, i) => `import * as m${i} from ${JSON.stringify(toUrlPath(resolve(config.root, f)))};`,
      ),
      // A namespace import, so that a missing default export is caught by start().
      ...(guard.file ? [`import * as guard from ${JSON.stringify(toUrlPath(guard.file))};`] : []),
      // An unnamed default export has no name to be listed under.
      `const pick = (m, name) => m.__blazefw_functions?.[name] ?? m.default;`,
      ...endpoints.map(({ file, fn }) => {
        const name = JSON.stringify(fn.name);
        const params = fn.params.map(({ unchecked: _, ...param }) => param);
        return `registerServerFn(${name}, pick(m${files.indexOf(file)}, ${name}), ${JSON.stringify(params)});`;
      }),
      `start({ demo: false, ${guard.file ? "server: guard.default ?? null, " : ""}site: fileURLToPath(new URL(${JSON.stringify(site)}, import.meta.url)), base: ${JSON.stringify(config.base)} });`,
    ].join("\n"),
  };
}
