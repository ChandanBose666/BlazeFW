import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve as resolvePath } from "node:path";
import { normalizePath } from "vite";
import type { SliceResult, TypeSources } from "./bridge.js";
import type { Resolve } from "./server-graph.js";

/**
 * The compiler checks a server function's arguments against the types of its
 * parameters, and it only sees text. So the files those types are imported from
 * are read here and handed to it. It says which imports it needs, one step at a
 * time: a parameter's type rarely reaches more than a few files, while the
 * imports of a package's `.d.ts` can reach thousands.
 *
 * Nothing in here may stop a build or a page. A type that can't be found stays
 * unchecked, and on the list that the build prints.
 */
const MAX_FILES = 200;
const MAX_ROUNDS = 16;
/** Longer files stay unread, and their types unchecked. */
const MAX_BYTES = 2_000_000;

const TYPESCRIPT = /\.[cm]?tsx?$/;
const JAVASCRIPT = /\.([cm]?)jsx?$/;

const isFile = (path: string) => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

interface Manifest {
  name?: string;
  version?: string;
  types?: unknown;
  typings?: unknown;
  exports?: unknown;
}

/** `undefined` when there is none, or it isn't JSON. */
function readManifest(path: string): Manifest | undefined {
  try {
    const manifest: unknown = JSON.parse(readFileSync(path, "utf8"));
    return typeof manifest === "object" && manifest !== null ? manifest : undefined;
  } catch {
    return undefined;
  }
}

/** The package.json above a file that names a package. */
export function manifestAbove(file: string): (Manifest & { dir: string }) | undefined {
  for (let dir = dirname(file); dir !== dirname(dir); dir = dirname(dir)) {
    const manifest = readManifest(join(dir, "package.json"));
    if (manifest?.name) return { dir, ...manifest };
  }
  return undefined;
}

/** `{ types }` in an entry of `exports`, also below `import` and the like. */
function typesCondition(entry: unknown): string | undefined {
  if (typeof entry !== "object" || entry === null) return undefined;
  const conditions = entry as Record<string, unknown>;
  if (typeof conditions["types"] === "string") return conditions["types"];
  return ["import", "require", "node", "default"].map((c) => typesCondition(conditions[c])).find(Boolean);
}

/**
 * Where a package keeps the types of `pkg` or `pkg/sub`, read from its folder:
 * Vite's resolver looks for JavaScript, and a package of types has none.
 */
function packageTypes(source: string, importer: string): string | undefined {
  const parts = source.split("/");
  const scoped = source.startsWith("@") ? 2 : 1;
  const name = parts.slice(0, scoped).join("/");
  const sub = parts.slice(scoped).join("/");
  if (!name || parts.length < scoped) return undefined;
  const typesPackage = `@types/${name.replace(/^@/, "").replace("/", "__")}`;
  for (let dir = dirname(importer); ; dir = dirname(dir)) {
    for (const pkg of [name, typesPackage]) {
      const root = join(dir, "node_modules", pkg);
      const manifest = readManifest(join(root, "package.json"));
      if (!manifest) continue;
      const exports = manifest.exports as Record<string, unknown> | undefined;
      const file = sub.replace(JAVASCRIPT, "");
      const candidates = sub
        ? [typesCondition(exports?.[`./${sub}`]), `${file}.d.ts`, `${file}/index.d.ts`]
        : [typesCondition(exports?.["."] ?? exports), manifest.types, manifest.typings, "index.d.ts"];
      const found = candidates
        .filter((c): c is string => typeof c === "string")
        .map((c) => resolvePath(root, c))
        .find(isFile);
      // pnpm links to the package, and keeps what it imports next to the real one.
      if (found) return realpathSync(found);
    }
    if (dir === dirname(dir)) return undefined;
  }
}

/**
 * The file that holds the types of an import. `found` is where Vite's resolver
 * says the import leads, which for a package is its JavaScript.
 */
export function typesFileOf(source: string, importer: string, found: string | undefined): string | undefined {
  // The resolver remembers a file that has been moved since, and another
  // plugin may answer with a path that was never a file.
  const real = found && isFile(found) ? found : undefined;
  let types: string | undefined;
  if (real && TYPESCRIPT.test(real)) types = real;
  // `index.js` with `index.d.ts` next to it.
  else if (real && JAVASCRIPT.test(real) && isFile(real.replace(JAVASCRIPT, ".d.$1ts"))) {
    types = real.replace(JAVASCRIPT, ".d.$1ts");
  } else if (source.startsWith(".")) {
    // A `.d.ts` has no JavaScript for the resolver to find: `./order` is `./order.d.ts`.
    const exact = resolvePath(dirname(importer), source);
    const base = exact.replace(JAVASCRIPT, "");
    const ends = [".ts", ".tsx", ".d.ts", ".d.mts", ".d.cts", "/index.ts", "/index.tsx", "/index.d.ts"];
    types = [...(TYPESCRIPT.test(exact) ? [exact] : []), ...ends.map((end) => base + end)].find(isFile);
  } else if (!/^[/\0]/.test(source) && !/^[a-z]:/i.test(source)) {
    types = packageTypes(source, importer);
  }
  // As Vite names files, also on Windows: its watcher's paths are compared with these.
  return types && normalizePath(types);
}

/** Hands back the files' text as it is now. `undefined` when one is gone. */
export function reread(types: TypeSources): TypeSources | undefined {
  const files: TypeSources["files"] = {};
  try {
    for (const [key, file] of Object.entries(types.files)) {
      files[key] = { ...file, source: readFileSync(key, "utf8") };
    }
  } catch {
    return undefined;
  }
  return { imports: types.imports, files };
}

/**
 * Runs the compiler until it has every file that the parameter types lead to,
 * or until what is left can't be found. That stays unchecked, and on the list
 * that the build prints. `complete`: nothing was left.
 */
export async function sliceWithTypes(
  file: string,
  compile: (types: TypeSources) => Promise<SliceResult>,
  resolve: Resolve,
): Promise<{ sliced: SliceResult; types: TypeSources; complete: boolean }> {
  const types: TypeSources = { imports: {}, files: {} };
  const tried = new Set<string>();
  let complete = true;
  let sliced = await compile(types);
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const wanted = (sliced.wanted_types ?? []).filter((w) => !tried.has(JSON.stringify(w)));
    if (wanted.length === 0) break;
    for (const want of wanted) {
      tried.add(JSON.stringify(want));
      const importer = want.from || file;
      // Vite throws for a package that exports no JavaScript, which is what a package of types is.
      const found = (await resolve(want.source, importer).catch(() => undefined))?.split("?")[0];
      const path = typesFileOf(want.source, importer, found);
      if (path && !types.files[path]) {
        try {
          if (Object.keys(types.files).length < MAX_FILES && statSync(path).size <= MAX_BYTES) {
            types.files[path] = { source: readFileSync(path, "utf8"), imports: {} };
          }
        } catch {
          // Gone since it was found.
        }
      }
      if (!path || !types.files[path]) {
        complete = false;
        continue;
      }
      (want.from ? types.files[want.from]!.imports : types.imports)[want.source] = path;
    }
    sliced = await compile(types);
  }
  // Out of rounds with imports still to follow.
  if ((sliced.wanted_types ?? []).some((w) => !tried.has(JSON.stringify(w)))) complete = false;
  return { sliced, types, complete };
}
