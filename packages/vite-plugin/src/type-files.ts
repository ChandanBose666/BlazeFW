import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve as resolvePath } from "node:path";
import type { SliceResult, TypeSources } from "./bridge.js";
import type { Resolve } from "./server-graph.js";

/**
 * The compiler checks a server function's arguments against the types of its
 * parameters, and it only sees text. So the files those types are imported from
 * are read here and handed to it. It says which imports it needs, one step at a
 * time: a parameter's type rarely reaches more than a few files, while the
 * imports of a package's `.d.ts` can reach thousands.
 */
const MAX_FILES = 200;
const MAX_ROUNDS = 16;
/** Longer files stay unread, and their types unchecked. */
const MAX_BYTES = 2_000_000;

const TYPESCRIPT = /\.[cm]?tsx?$/;
const JAVASCRIPT = /\.([cm]?)jsx?$/;

const isFile = (path: string) => existsSync(path) && statSync(path).isFile();

/** The package.json above a file that names a package. */
export function manifestAbove(
  file: string,
): { dir: string; version?: string; types?: unknown; typings?: unknown } | undefined {
  for (let dir = dirname(file); dir !== dirname(dir); dir = dirname(dir)) {
    const path = join(dir, "package.json");
    if (!existsSync(path)) continue;
    const manifest = JSON.parse(readFileSync(path, "utf8")) as { name?: string; version?: string; types?: unknown; typings?: unknown };
    if (manifest.name) return { dir, ...manifest };
  }
  return undefined;
}

/**
 * The file that holds the types of an import. `found` is where Vite's resolver
 * says the import leads, which for a package is its JavaScript.
 */
export function typesFileOf(source: string, importer: string, found: string | undefined): string | undefined {
  if (found && TYPESCRIPT.test(found)) return found;
  if (found && JAVASCRIPT.test(found)) {
    // `index.js` with `index.d.ts` next to it.
    const beside = found.replace(JAVASCRIPT, ".d.$1ts");
    if (isFile(beside)) return beside;
    // `import ... from "pkg"`, and the package says where its types are.
    const manifest = /^[./]/.test(source) ? undefined : manifestAbove(found);
    const named = manifest?.types ?? manifest?.typings;
    const isRoot = !source.startsWith("@") ? !source.includes("/") : source.split("/").length === 2;
    if (manifest && isRoot && typeof named === "string") {
      const types = resolvePath(manifest.dir, named);
      if (isFile(types)) return types;
    }
    return undefined;
  }
  // A `.d.ts` has no JavaScript for the resolver to find: `./order` is `./order.d.ts`.
  if (!found && source.startsWith(".")) {
    const base = resolvePath(dirname(importer), source.replace(JAVASCRIPT, ""));
    const ends = [".ts", ".tsx", ".d.ts", ".d.mts", ".d.cts", "/index.ts", "/index.tsx", "/index.d.ts"];
    return ends.map((end) => base + end).find(isFile);
  }
  return undefined;
}

/** Hands back the files' text as it is now. `undefined` when one is gone. */
export function reread(types: TypeSources): TypeSources | undefined {
  const files: TypeSources["files"] = {};
  for (const [key, file] of Object.entries(types.files)) {
    if (!isFile(key)) return undefined;
    files[key] = { ...file, source: readFileSync(key, "utf8") };
  }
  return { imports: types.imports, files };
}

/**
 * Runs the compiler until it has every file that the parameter types lead to,
 * or until what is left can't be found. That stays unchecked, and on the list
 * that the build prints.
 */
export async function sliceWithTypes(
  file: string,
  compile: (types: TypeSources) => Promise<SliceResult>,
  resolve: Resolve,
): Promise<{ sliced: SliceResult; types: TypeSources }> {
  const types: TypeSources = { imports: {}, files: {} };
  const tried = new Set<string>();
  let sliced = await compile(types);
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const wanted = (sliced.wanted_types ?? []).filter((w) => !tried.has(JSON.stringify(w)));
    if (wanted.length === 0) break;
    for (const want of wanted) {
      tried.add(JSON.stringify(want));
      const importer = want.from || file;
      const found = (await resolve(want.source, importer))?.split("?")[0];
      const path = typesFileOf(want.source, importer, found);
      if (!path) continue;
      if (!types.files[path]) {
        if (Object.keys(types.files).length >= MAX_FILES || statSync(path).size > MAX_BYTES) continue;
        types.files[path] = { source: readFileSync(path, "utf8"), imports: {} };
      }
      (want.from ? types.files[want.from]!.imports : types.imports)[want.source] = path;
    }
    sliced = await compile(types);
  }
  return { sliced, types };
}
