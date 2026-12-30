// WASM fallback entry point for @blazefw/compiler/wasm
// Lazy-loads the wasm-pack Node.js output (pkg-node/) the first time compile()
// is called. Used by the Vite plugin when the native Rust binary is unavailable
// (e.g. Vercel CI). When neither the native binary, the WASM build, nor the CI
// stub exist, this throws a clear, actionable error instead of a bare
// ERR_MODULE_NOT_FOUND.

let _mod = null

const NO_COMPILER =
  '[blazefw/compiler] No compiler build found (pkg-node/compiler.js missing).\n' +
  '  Option A: build the native binary  -> cd packages/compiler && cargo build --release\n' +
  '  Option B: build the WASM fallback  -> cd packages/compiler && pnpm build:wasm\n' +
  '  Option C: regenerate the CI stub   -> cd packages/compiler && node build-stub.mjs'

async function load() {
  if (_mod) return _mod
  try {
    // wasm-pack --target nodejs emits a CJS bundle that self-initialises on require.
    // Dynamic import works for both CJS and ESM consumers.
    _mod = await import('./pkg-node/compiler.js')
  } catch (err) {
    if (err && err.code === 'ERR_MODULE_NOT_FOUND') {
      throw new Error(NO_COMPILER)
    }
    throw err
  }
  return _mod
}

/**
 * Slice a JS/TS source string into server and client bundles.
 *
 * @param {string} source  Raw source code of the .blazefw.tsx file
 * @param {{ source: string, names: string[] | null }[]} [serverImports]
 *   Imports known to lead to server code; `names: null` means all of them.
 * @param {{ imports: Record<string, string>, files: Record<string, { source: string, imports: Record<string, string> }> }} [types]
 *   The files that types are imported from, so that arguments of those types are checked.
 * @returns {Promise<{ server_js: string, client_js: string }>}
 */
export async function compile(source, serverImports = [], types) {
  const mod = await load()
  return JSON.parse(mod.compile(source, JSON.stringify(serverImports), types && JSON.stringify(types)))
}

/**
 * Report what an ordinary file imports and which of its exports are server code.
 *
 * @param {string} source
 * @param {{ source: string, names: string[] | null }[]} [serverImports]
 */
export async function analyze(source, serverImports = []) {
  const mod = await load()
  return JSON.parse(mod.analyze(source, JSON.stringify(serverImports)))
}
