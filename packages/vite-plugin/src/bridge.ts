import type { ServerFnParam } from "@blazefw/server/dev";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

/** JSON shape returned by the blazefw-compiler binary or WASM module. */
export interface SliceResult {
  server_js: string;
  client_js: string;
  /** The server half without the components, for a server that only answers calls. */
  functions_js: string;
  /** Functions the client bundle calls over the network. */
  rpc: RpcFunction[];
  /** Accessibility problems found in the file's JSX. */
  violations: { rule: string; wcag: string; message: string; element: string }[];
  /** Exported names that lead to a server function; `*` when they can't be told apart. */
  calls: string[];
  /** Exported async functions that run in the browser, with all their text. */
  browser_functions: string[];
  /** Imports that parameter types come from, and that the compiler wasn't given. */
  wanted_types?: { /** The file that imports it; empty for the file itself. */ from: string; source: string }[];
}

/** The files that types are imported from, by path. */
export interface TypeSources {
  /** Where the imports of the file being split lead. */
  imports: Record<string, string>;
  files: Record<string, { source: string; /** Where its own imports lead. */ imports: Record<string, string> }>;
}

export interface RpcFunction {
  name: string;
  params: (ServerFnParam & { /** Parts of its type that aren't checked. */ unchecked: string[] })[];
}

/** An import that leads to server code, as the compiler is told about it. */
export interface ServerImport {
  /** As written in the file: `./db`. */
  source: string;
  /** The exports that carry server code, or `null` for all of them. */
  names: string[] | null;
  /** Set for a package the app says is fine in the browser. */
  browser?: boolean;
  /** Not server code itself: these exports call server functions of another .blazefw file. */
  calls?: boolean;
  /** Not server code either: these exports call out with `fetch`. */
  outside?: Outside;
}

/**
 * How code calls out: `own` to the site's own address, `given` to wherever its
 * caller says, `package` through one that does, `fetch` for all the rest.
 * `address` doesn't: it is a constant that holds an address of the site's own.
 */
export type Outside = { how: "address" | "own" | "given" | "fetch" } | { how: "package"; package: string };

/** What the compiler can tell about one ordinary file, without splitting it. */
export interface Analysis {
  imports: string[];
  /** Exports that carry server code; `*` when they can't be told apart. */
  server_exports: string[];
  has_server_code: boolean;
  /** Exports that call out, and how. `*` as above. */
  outside: ({ name: string } & Outside)[];
}

// ---------------------------------------------------------------------------
// Locating the @blazefw/compiler package
// ---------------------------------------------------------------------------

/**
 * Absolute path to the `@blazefw/compiler` package directory, or null if it
 * cannot be resolved (then there is no compiler at all and slicing will fail
 * with a clear error).
 *
 * Resolved by following `@blazefw/compiler/wasm` — works in the monorepo, in a
 * flat npm install, and in a pnpm isolated layout alike.
 */
function findCompilerPackageRoot(): string | null {
  // (The dist build of @blazefw/compiler always ships wasm.js.)
  try {
    return dirname(require.resolve("@blazefw/compiler/wasm"));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Native binary resolution
// ---------------------------------------------------------------------------

/**
 * Returns the path to the pre-built native binary, or null if not found.
 *
 * Priority:
 *  1. BLAZEFW_COMPILER_BIN env var
 *  2. Release build  <@blazefw/compiler>/target/release/
 *  3. Debug build    <@blazefw/compiler>/target/debug/
 *
 * Published consumers never have a `target/` dir, so this returns null there
 * and the WASM build (which ships with the package) is used instead.
 */
function findBinaryPath(): string | null {
  const fromEnv = process.env["BLAZEFW_COMPILER_BIN"];
  if (fromEnv) return existsSync(fromEnv) ? fromEnv : null;

  const compilerRoot = findCompilerPackageRoot();
  if (!compilerRoot) return null;

  const binaryName =
    process.platform === "win32" ? "blazefw-compiler.exe" : "blazefw-compiler";

  const candidates = [
    resolve(compilerRoot, "target", "release", binaryName),
    resolve(compilerRoot, "target", "debug", binaryName),
  ];

  return candidates.find(existsSync) ?? null;
}

// ---------------------------------------------------------------------------
// WASM fallback
// ---------------------------------------------------------------------------

interface WasmCompiler {
  compile(source: string, serverImports: ServerImport[], types?: TypeSources): Promise<SliceResult>;
  analyze(source: string, serverImports: ServerImport[]): Promise<Analysis>;
}

/** Cached WASM build once loaded. */
let _wasm: WasmCompiler | null = null;

async function loadWasm(): Promise<WasmCompiler> {
  if (_wasm) return _wasm;
  try {
    // `require.resolve` returns a filesystem path; on Windows `import()` needs a
    // file:// URL, not a bare `C:\...` path (ERR_UNSUPPORTED_ESM_URL_SCHEME).
    const wasmEntry = pathToFileURL(require.resolve("@blazefw/compiler/wasm")).href;
    _wasm = (await import(wasmEntry)) as WasmCompiler;
    return _wasm;
  } catch (cause) {
    throw new Error(
      "[blazefw] No compiler available — could not load the @blazefw/compiler WASM build.\n" +
        "  In a project: make sure @blazefw/compiler is installed (it ships a WASM build).\n" +
        "  In the BlazeFW monorepo: run `pnpm --filter @blazefw/compiler build:wasm`,\n" +
        "    or build the native binary with `cargo build --release` in packages/compiler.\n" +
        "  Override the binary path with BLAZEFW_COMPILER_BIN=/path/to/blazefw-compiler.",
      { cause },
    );
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Slices a JS/TS (`.blazefw.tsx`) source string into server + client bundles.
 *
 * `serverImports` names the imports that lead to server code in other files,
 * which the source alone can't show.
 */
export function sliceSource(
  source: string,
  serverImports: ServerImport[] = [],
  types?: TypeSources,
): Promise<SliceResult> {
  return runCompiler("compile", source, serverImports, types);
}

/** Reports what an ordinary file imports and which of its exports are server code. */
export function analyzeSource(
  source: string,
  serverImports: ServerImport[] = [],
): Promise<Analysis> {
  return runCompiler("analyze", source, serverImports);
}

/**
 * Tries the native Rust binary first (fast, local dev with Rust installed).
 * Falls back to the WASM build that ships with `@blazefw/compiler` otherwise.
 */
async function runCompiler<M extends keyof WasmCompiler>(
  mode: M,
  source: string,
  serverImports: ServerImport[],
  types?: TypeSources,
): Promise<Awaited<ReturnType<WasmCompiler[M]>>> {
  type Result = Awaited<ReturnType<WasmCompiler[M]>>;
  const bin = findBinaryPath();

  if (bin) {
    // --- Native path ---
    const args = [
      ...(mode === "analyze" ? ["--analyze"] : []),
      ...(serverImports.length > 0 ? ["--server-imports", JSON.stringify(serverImports)] : []),
      ...(types ? ["--types"] : []),
    ];
    const result = spawnSync(bin, args, {
      // Whole files don't fit on a command line.
      input: types ? JSON.stringify({ source, types }) : source,
      encoding: "utf8",
      timeout: 10_000,
      maxBuffer: 64 * 1024 * 1024,
    });

    if (result.error) {
      throw new Error(`[blazefw] Failed to spawn compiler: ${result.error.message}`);
    }
    if (result.status !== 0) {
      throw new Error(
        `[blazefw] ${(result.stderr || `compiler exited with code ${result.status}`)
          .replace(/^blazefw-compiler: /, "")
          .trim()}`,
      );
    }
    try {
      return JSON.parse(result.stdout) as Result;
    } catch {
      throw new Error(`[blazefw] Compiler returned invalid JSON:\n${result.stdout}`);
    }
  }

  // --- WASM fallback path (no native binary / no Rust installed) ---
  const wasm = await loadWasm();
  try {
    return (await wasm[mode](source, serverImports, types)) as Result;
  } catch (cause) {
    // The WASM build throws a bare string, which Vite prints as "undefined".
    if (typeof cause === "string") throw new Error(`[blazefw] ${cause}`);
    throw cause;
  }
}
