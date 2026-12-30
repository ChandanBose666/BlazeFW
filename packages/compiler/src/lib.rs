pub mod accessibility_scanner;
pub mod scanner;
pub mod secret_scanner;
pub mod slicer;
pub mod triggers;

use wasm_bindgen::prelude::*;

/// Runs once when the WASM module is instantiated. Installs a panic hook so a
/// Rust `panic!` surfaces as a readable `console.error` message instead of an
/// opaque `RuntimeError: unreachable` trap.
#[wasm_bindgen(start)]
pub fn __blazefw_compiler_init() {
    console_error_panic_hook::set_once();
}

/// WASM entry point — mirrors the CLI binary's stdin/stdout contract.
///
/// Accepts a JavaScript/TypeScript (`.blazefw.tsx`) source string and returns
/// a JSON object: `{ "server_js": "...", "client_js": "...", "functions_js": "...", "rpc": [...] }`.
///
/// On a parse error it throws a `string` describing the failure (the Vite
/// plugin reports it as a build error) — it does not panic.
///
/// Used by the Vite plugin when the native Rust binary is unavailable (e.g. Vercel CI).
///
/// `server_imports` is optional JSON, as for the CLI's `--server-imports`.
/// `types` is optional JSON too: the files that types are imported from, as
/// `{ "imports": { "./types": key }, "files": { key: { "source", "imports" } } }`.
#[wasm_bindgen]
pub fn compile(
    source: &str,
    server_imports: Option<String>,
    types: Option<String>,
) -> Result<String, JsValue> {
    let types: slicer::TypeSources = types.map_or(Ok(Default::default()), |j| {
        serde_json::from_str(&j).map_err(|e| JsValue::from_str(&format!("types: {e}")))
    })?;
    slicer::Transformer::transform_with_types(source, &parse_server_imports(server_imports)?, &types)
        .map(|r| r.to_json().to_string())
        .map_err(|e| JsValue::from_str(&e.to_string()))
}

/// WASM counterpart of the CLI's `--analyze`.
#[wasm_bindgen]
pub fn analyze(source: &str, server_imports: Option<String>) -> Result<String, JsValue> {
    let analysis = slicer::analyze(source, &parse_server_imports(server_imports)?)
        .map_err(|e| JsValue::from_str(&e.to_string()))?;
    serde_json::to_string(&analysis).map_err(|e| JsValue::from_str(&e.to_string()))
}

fn parse_server_imports(json: Option<String>) -> Result<Vec<slicer::ServerImport>, JsValue> {
    json.map_or(Ok(vec![]), |j| {
        serde_json::from_str(&j).map_err(|e| JsValue::from_str(&format!("server imports: {e}")))
    })
}
