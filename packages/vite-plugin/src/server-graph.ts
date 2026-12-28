import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, parse } from "node:path";
import { analyzeSource, sliceSource, type Analysis, type ServerImport } from "./bridge.js";
import { isServerModule, matchesPackage } from "./server-modules.js";

/**
 * Builtins with no browser equivalent. A package whose browser build still
 * loads one of these can't work in a browser. `crypto`, `stream`, `util` and
 * the like prove nothing: many browser packages mention them.
 */
const HARD_BUILTINS = new Set([
  "child_process", "cluster", "dgram", "dns", "dns/promises", "fs",
  "fs/promises", "http2", "net", "readline", "repl", "sqlite", "tls",
  "worker_threads",
]);

/** Stop looking through a package after this many files. */
const MAX_PACKAGE_FILES = 1500;

export const SOURCE_FILE = /\.[cm]?[jt]sx?$/;
export const IN_NODE_MODULES = /[\\/]node_modules[\\/]/;
const LOADS =
  /(?:\bfrom|\bimport|(\brequire)\s*\(|\bimport\s*\()\s*["']([^"'\n]+)["']/g;
/** Vite leaves `require` alone in these, so a browser never loads what it names. */
const ES_MODULE = /^\s*(?:import\b(?!\s*\()|export\b)/m;

/**
 * `db.server.ts`: a name that says the file must never reach the browser.
 * Optional, for files whose content doesn't show it, such as a list of keys.
 */
export const isServerFile = (file: string) => /\.server\.[cm]?[jt]sx?$/.test(file);

/** Resolves a specifier the way the browser build does, or `undefined`. */
export type Resolve = (source: string, importer: string) => Promise<string | undefined>;

export interface PackageOptions {
  /** More packages to keep on the server. */
  server?: string[];
  /** Packages that are fine in the browser although they look like server ones. */
  browser?: string[];
}

interface AppFile {
  code: string;
  analysis: Analysis;
  /** Specifier → app file it resolves to, or `null` for a server package. */
  edges: Map<string, string | null>;
}

/**
 * Answers one question: which imports of this file lead to server code?
 *
 * The compiler sees one file at a time, so for `import { db } from "./db"` this
 * follows `./db`, and whatever that imports, through the app's own files and
 * into packages.
 */
export class ServerGraph {
  private readonly packages = new Map<string, Promise<boolean>>();
  private readonly analyses = new Map<string, Promise<Analysis>>();
  private readonly calls = new Map<string, Promise<string[]>>();

  private readonly resolve: Resolve;

  constructor(
    resolve: Resolve,
    private readonly isSliced: (file: string) => boolean,
    private readonly options: PackageOptions = {},
    /** Hides what `define` replaces, so it doesn't count as the environment. */
    private readonly hideConstants: (code: string) => string = (code) => code,
  ) {
    // Vite's resolver throws for ids that only another plugin knows, such as
    // Vite's own `vite/modulepreload-polyfill`. Those are not our business.
    this.resolve = (source, importer) => resolve(source, importer).catch(() => undefined);
  }

  /** The imports of `file` that lead to server code, and every file read to find out. */
  async serverImports(
    file: string,
    code: string,
    resolveWithPlugins?: Resolve,
  ): Promise<{ known: ServerImport[]; files: string[] }> {
    const files = new Map<string, AppFile>();
    const queue: [string, string][] = [[file, code]];
    for (let next = queue.pop(); next; next = queue.pop()) {
      const [path, text] = next;
      const analysis = await this.analyze(text, []);
      const edges = new Map<string, string | null>();
      files.set(path, { code: text, analysis, edges });
      for (const source of analysis.imports) {
        const target = await this.follow(source, path, resolveWithPlugins);
        if (target === undefined) continue;
        edges.set(source, target);
        if (target !== null && !files.has(target) && !queue.some(([p]) => p === target)) {
          queue.push([target, this.hideConstants(readFileSync(target, "utf8"))]);
        }
      }
    }

    const hints = (f: AppFile): ServerImport[] => [
      ...[...f.edges].flatMap(([source, target]): ServerImport[] => {
        if (target === null) return [{ source, names: null }];
        if (isServerFile(target)) return [{ source, names: null }];
        const { has_server_code, server_exports } = files.get(target)!.analysis;
        if (!has_server_code) return [];
        return [{ source, names: server_exports.includes("*") ? null : server_exports }];
      }),
      ...f.analysis.imports
        .filter((s) => matchesPackage(s, this.options.browser ?? []))
        .map((source) => ({ source, names: null, browser: true })),
    ];

    // Files can import each other in a circle, so repeat until nothing changes.
    // Each round can only find more server code, so this ends.
    for (let changed = true; changed; ) {
      changed = false;
      for (const [path, f] of files) {
        if (path === file) continue;
        const known = hints(f);
        if (known.length === 0) continue;
        const analysis = await this.analyze(f.code, known);
        if (JSON.stringify(analysis) !== JSON.stringify(f.analysis)) {
          f.analysis = analysis;
          changed = true;
        }
      }
    }
    return {
      known: hints(files.get(file)!),
      files: [...files.keys()].filter((p) => p !== file),
    };
  }

  /**
   * The imports of `file` that call server functions of another .blazefw file,
   * directly or through ordinary files, and every file read to find out.
   */
  async callImports(
    file: string,
    code: string,
    resolveWithPlugins?: Resolve,
  ): Promise<{ known: ServerImport[]; files: string[] }> {
    const files = new Set<string>();
    const done = new Map<string, string[]>();

    const hints = async (path: string, text: string): Promise<ServerImport[]> => {
      const found: ServerImport[] = [];
      for (const source of (await this.analyze(text, [])).imports) {
        // Asking Vite about these makes it warn that browsers don't have them.
        if (isServerModule(source)) continue;
        const target = await this.locate(source, path, resolveWithPlugins);
        if (!target || IN_NODE_MODULES.test(target)) continue;
        const names = await exportsOf(target);
        if (names.length > 0) found.push({ source, names: names.includes("*") ? null : names, calls: true });
      }
      return found;
    };
    const exportsOf = async (path: string): Promise<string[]> => {
      const known = done.get(path);
      if (known) return known;
      // Files may import each other in a circle. The second visit adds nothing.
      done.set(path, []);
      const names = await read(path);
      done.set(path, names);
      return names;
    };
    const read = async (path: string): Promise<string[]> => {
      files.add(path);
      const text = this.hideConstants(readFileSync(path, "utf8"));
      const calls = await hints(path, text);
      if (!this.isSliced(path)) {
        // Whatever uses such a function leads to it, as with server code.
        const plain = calls.map(({ source, names }) => ({ source, names }));
        return calls.length > 0 ? (await this.analyze(text, plain)).server_exports : [];
      }
      const { known } = await this.serverImports(path, text, resolveWithPlugins);
      const key = JSON.stringify([text, known, calls]);
      let result = this.calls.get(key);
      if (!result) {
        // What is wrong with that file is reported when it is its turn.
        result = sliceSource(text, [...known, ...calls]).then((r) => r.calls, () => []);
        this.calls.set(key, result);
      }
      return result;
    };
    done.set(file, []);
    return { known: await hints(file, code), files: [...files] };
  }

  /** Does this package only work on a server? `false` for the app's own files. */
  async isServerPackage(source: string, importer: string): Promise<boolean> {
    return (await this.follow(source, importer)) === null;
  }

  /** `null`: server package. A path: one of the app's own files. Else `undefined`. */
  private async follow(
    source: string,
    importer: string,
    resolveWithPlugins?: Resolve,
  ): Promise<string | null | undefined> {
    if (matchesPackage(source, this.options.browser ?? [])) return undefined;
    if (isServerModule(source) || matchesPackage(source, this.options.server ?? [])) return null;
    const path = await this.locate(source, importer, resolveWithPlugins);
    if (!path) return undefined;
    if (IN_NODE_MODULES.test(path)) return (await this.isServerEntry(path)) ? null : undefined;
    // Another .blazefw file is split as well: importing it only brings stubs.
    return this.isSliced(path) ? undefined : path;
  }

  /** The source file that an import leads to. */
  private async locate(
    source: string,
    importer: string,
    resolveWithPlugins?: Resolve,
  ): Promise<string | undefined> {
    // Vite's own resolver knows `resolve.alias`, but not what a plugin such as
    // vite-tsconfig-paths adds.
    const id =
      (await this.resolve(source, importer)) ?? (await resolveWithPlugins?.(source, importer));
    const path = id?.split("?")[0];
    return path && isAbsolute(path) && SOURCE_FILE.test(path) && existsSync(path) ? path : undefined;
  }

  /**
   * Does an ordinary file that the browser is about to get read the server's
   * environment? Server packages are stopped where they are imported.
   */
  async readsEnvironment(source: string): Promise<boolean> {
    const code = this.hideConstants(source);
    if (!/\b(?:process|Deno|Bun)\b/.test(code)) return false;
    const imports = (await this.analyze(code, [])).imports;
    // Only the file itself counts here, not what it imports.
    const own = imports.map((source) => ({ source, names: null, browser: true }));
    return (await this.analyze(code, own)).has_server_code;
  }

  private analyze(code: string, known: ServerImport[]): Promise<Analysis> {
    const key = JSON.stringify([code, known]);
    let result = this.analyses.get(key);
    if (!result) this.analyses.set(key, (result = analyzeSource(code, known)));
    return result;
  }

  private isServerEntry(entry: string): Promise<boolean> {
    let result = this.packages.get(entry);
    if (!result) this.packages.set(entry, (result = this.loadsHardBuiltin(entry)));
    return result;
  }

  /** Reads a package's files from its browser entry, looking for `net`, `fs`, ... */
  private async loadsHardBuiltin(entry: string): Promise<boolean> {
    const seen = new Set([entry]);
    // A Set keeps insertion order and visits entries added along the way.
    for (const file of seen) {
      const text = readFileSync(file, "utf8");
      const isModule = ES_MODULE.test(text);
      for (const [, viaRequire, source] of text.matchAll(LOADS)) {
        if (viaRequire && isModule) continue;
        const builtin = source!.replace(/^node:/, "");
        if (HARD_BUILTINS.has(builtin)) {
          if (!(source! in browserField(file))) return true;
          continue;
        }
        if (seen.size >= MAX_PACKAGE_FILES) continue;
        const path =
          exactFile(source!, file) ??
          (await this.resolve(source!, file))?.split("?")[0];
        if (path && isAbsolute(path) && SOURCE_FILE.test(path) && existsSync(path)) {
          seen.add(path);
        }
      }
    }
    return false;
  }
}

const browserFields = new Map<string, Record<string, unknown>>();

/** The `browser` field of the package a file belongs to: what to use instead. */
function browserField(file: string): Record<string, unknown> {
  const dir = dirname(file);
  let field = browserFields.get(dir);
  if (field) return field;
  field = {};
  const manifest = join(dir, "package.json");
  const pkg = existsSync(manifest)
    ? (JSON.parse(readFileSync(manifest, "utf8")) as { name?: string; browser?: unknown })
    : {};
  // A manifest without a name only marks a folder as ESM or CommonJS.
  if (pkg.name) {
    if (typeof pkg.browser === "object" && pkg.browser !== null) {
      field = pkg.browser as Record<string, unknown>;
    }
  } else if (dir !== parse(dir).root) {
    field = browserField(dir);
  }
  browserFields.set(dir, field);
  return field;
}

/**
 * `./x.js` written out in full, in a package that swaps nothing for browsers.
 * Skips Vite's resolver, which is slow for packages made of 1,000 small files.
 */
function exactFile(source: string, importer: string): string | undefined {
  if (!source.startsWith(".") || Object.keys(browserField(importer)).length > 0) return undefined;
  const path = join(dirname(importer), source);
  return SOURCE_FILE.test(path) && existsSync(path) ? path : undefined;
}
