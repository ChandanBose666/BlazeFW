import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, parse } from "node:path";
import { analyzeSource, sliceSource, type Analysis, type Outside, type ServerImport } from "./bridge.js";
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
/**
 * Does a package's code call out? Any `fetch` counts that isn't a method, a
 * property or a key of that name: `fetch(url)`, `o.fetch ?? fetch`, `fetch.bind(...)`.
 */
const CALLS_OUT =
  /(?<![.\w$#-]|\b(?:function|async|static|get|set|import) )fetch(?![\w$-]|\s*:|\s*\([^()]*\)\s*\{)|\b(?:globalThis|window|self|global)\.fetch\b|\bnew\s+(?:[\w$]+\.)?(?:XMLHttpRequest|WebSocket)\b/;

function callsOut(code: string): boolean {
  return /\b(?:fetch|XMLHttpRequest|WebSocket)\b/.test(code) && CALLS_OUT.test(withoutText(code));
}

/** After one of these a `/` starts a regular expression, and doesn't divide. */
const BEFORE_REGEX = /(?:^|[(,=:[!&|?{};+*%~^<>-]|\b(?:return|typeof|case|in|of|void))\s*$/;

/** `code` without its comments, strings and regular expressions, which only mention things. */
function withoutText(code: string): string {
  const kept: string[] = [];
  // Open `${`: how many braces are open inside each.
  const braces: number[] = [];
  let from = 0;
  /** Drops everything from `start` up to `end`. */
  const skip = (start: number, end: number) => {
    kept.push(code.slice(from, start), " ");
    from = end < 0 ? code.length : end;
    return from;
  };
  const until = (i: number, isEnd: (c: string, i: number) => boolean) => {
    while (i < code.length && !isEnd(code[i]!, i)) i += code[i] === "\\" ? 2 : 1;
    return Math.min(i, code.length);
  };
  const template = (start: number) => {
    const end = until(start + 1, (c, i) => c === "`" || (c === "$" && code[i + 1] === "{"));
    if (code[end] === "$") braces.push(0);
    return skip(start, code[end] === "$" ? end + 2 : end + 1);
  };
  for (let i = 0; i < code.length; ) {
    const c = code[i]!;
    if (c === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2);
      i = skip(i, end < 0 ? -1 : end + 2);
    } else if (c === "/" && code[i + 1] === "/") i = skip(i, code.indexOf("\n", i));
    else if (c === '"' || c === "'") i = skip(i, until(i + 1, (e) => e === c || e === "\n") + 1);
    else if (c === "`") i = template(i);
    else if (c === "/" && BEFORE_REGEX.test(code.slice(Math.max(0, i - 12), i))) {
      let inClass = false;
      i = skip(i, until(i + 1, (e) => {
        if (e === "[") inClass = true;
        else if (e === "]") inClass = false;
        return e === "\n" || (e === "/" && !inClass);
      }) + 1);
    } else {
      if (braces.length > 0) {
        if (c === "{") braces[braces.length - 1]!++;
        else if (c === "}" && braces[braces.length - 1]!-- === 0) {
          braces.pop();
          i = template(i);
          continue;
        }
      }
      i++;
    }
  }
  kept.push(code.slice(from));
  return kept.join("");
}

/** `firebase/auth` → `firebase`, `@acme/api/client` → `@acme/api`. */
const packageName = (source: string) => source.split("/", source.startsWith("@") ? 2 : 1).join("/");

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
  /**
   * Packages that are fine in the browser, although they look like server ones
   * or call out by themselves.
   */
  browser?: string[];
}

interface AppFile {
  code: string;
  analysis: Analysis;
  /** Specifier → app file it resolves to, or `null` for a server package. */
  edges: Map<string, string | null>;
}

interface PackageFacts {
  /** Only works on a server. */
  server: boolean;
  /** Calls out, from either side: an API client, `axios`. */
  outside: boolean;
}

/**
 * Answers one question: which imports of this file lead to server code?
 *
 * The compiler sees one file at a time, so for `import { db } from "./db"` this
 * follows `./db`, and whatever that imports, through the app's own files and
 * into packages.
 */
export class ServerGraph {
  private readonly packages = new Map<string, Promise<PackageFacts>>();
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

  /**
   * The imports of `file` that call out with `fetch`, directly or through other
   * files, and every file read to find out.
   */
  async outsideImports(
    file: string,
    code: string,
    resolveWithPlugins?: Resolve,
  ): Promise<{ known: ServerImport[]; files: string[] }> {
    interface Seen {
      code: string;
      /** Specifier → the app's file or the package it leads to. */
      edges: Map<string, { path: string } | { package: string }>;
      exports: Analysis["outside"];
    }
    const files = new Map<string, Seen>();
    const queue: [string, string][] = [[file, code]];
    for (const [path, text] of queue) {
      const edges: Seen["edges"] = new Map();
      files.set(path, { code: text, edges, exports: [] });
      for (const source of (await this.analyze(text, [])).imports) {
        if (isServerModule(source) || matchesPackage(source, this.options.browser ?? [])) continue;
        const target = await this.locate(source, path, resolveWithPlugins);
        if (!target) continue;
        if (IN_NODE_MODULES.test(target)) {
          if ((await this.packageFacts(target)).outside) edges.set(source, { package: packageName(source) });
          continue;
        }
        edges.set(source, { path: target });
        if (!queue.some(([p]) => p === target)) {
          queue.push([target, this.hideConstants(readFileSync(target, "utf8"))]);
        }
      }
    }

    const hints = ({ edges }: Seen): ServerImport[] =>
      [...edges].flatMap(([source, to]): ServerImport[] =>
        "package" in to
          ? [{ source, names: null, outside: { how: "package", package: to.package } }]
          : files.get(to.path)!.exports.map(({ name, ...outside }) => ({
              source,
              names: name === "*" ? null : [name],
              outside: outside as Outside,
            })),
      );

    // Files import each other in a circle, an index file and what it exports for
    // one, so repeat until nothing changes.
    for (let round = 0, changed = true; changed && round <= files.size; round++) {
      changed = false;
      for (const [path, f] of files) {
        if (path === file) continue;
        const { outside } = await this.analyze(f.code, hints(f));
        // What else a .blazefw file does is reported when it is its turn.
        const exports = this.isSliced(path)
          ? outside.filter(({ how }) => how !== "package" && how !== "fetch")
          : outside;
        if (JSON.stringify(exports) !== JSON.stringify(f.exports)) {
          f.exports = exports;
          changed = true;
        }
      }
    }
    return {
      known: hints(files.get(file)!),
      files: [...files.keys()].filter((p) => p !== file),
    };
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
    if (IN_NODE_MODULES.test(path)) return (await this.packageFacts(path)).server ? null : undefined;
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

  private packageFacts(entry: string): Promise<PackageFacts> {
    let result = this.packages.get(entry);
    if (!result) this.packages.set(entry, (result = this.readPackage(entry)));
    return result;
  }

  /**
   * Reads a package's files from its browser entry, looking for `net`, `fs`, ...
   * and for `fetch`.
   */
  private async readPackage(entry: string): Promise<PackageFacts> {
    const seen = new Set([entry]);
    // A router or a form library fetches for the page, and never on a server's behalf.
    const forPages = needsReact(entry);
    let outside = false;
    // A Set keeps insertion order and visits entries added along the way.
    for (const file of seen) {
      const text = readFileSync(file, "utf8");
      outside ||= !forPages && callsOut(text);
      const isModule = ES_MODULE.test(text);
      for (const [, viaRequire, source] of text.matchAll(LOADS)) {
        if (viaRequire && isModule) continue;
        const builtin = source!.replace(/^node:/, "");
        if (HARD_BUILTINS.has(builtin)) {
          if (!(source! in browserField(file))) return { server: true, outside };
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
    return { server: false, outside };
  }
}

interface Manifest {
  name?: string;
  browser?: unknown;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}

const manifests = new Map<string, Manifest>();

/** The package.json of the package a file belongs to. */
function manifestOf(file: string): Manifest {
  const dir = dirname(file);
  let manifest = manifests.get(dir);
  if (manifest) return manifest;
  const path = join(dir, "package.json");
  manifest = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Manifest) : {};
  // A manifest without a name only marks a folder as ESM or CommonJS.
  if (!manifest.name && dir !== parse(dir).root) manifest = manifestOf(dir);
  manifests.set(dir, manifest);
  return manifest;
}

/** The `browser` field of the package a file belongs to: what to use instead. */
function browserField(file: string): Record<string, unknown> {
  const { browser } = manifestOf(file);
  return typeof browser === "object" && browser !== null ? (browser as Record<string, unknown>) : {};
}

function needsReact(file: string): boolean {
  const { peerDependencies, peerDependenciesMeta } = manifestOf(file);
  return Boolean(peerDependencies?.["react"]) && !peerDependenciesMeta?.["react"]?.optional;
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
