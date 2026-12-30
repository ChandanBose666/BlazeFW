use std::io::{self, Read};
use std::process::ExitCode;
use compiler::slicer::{analyze, Transformer};

/// CLI entry point for the BlazeFW compiler.
///
/// Reads JavaScript/TypeScript (`.blazefw.tsx`) source from stdin, runs the
/// Slicer, and writes a JSON object to stdout:
///
/// ```json
/// { "server_js": "...", "client_js": "...", "functions_js": "...", "rpc": [{ "name": "getUser", "params": [{ "name": "id", "rest": false }] }] }
/// ```
///
/// Options:
/// - `--server-imports '[{"source":"./db","names":["db"]}]'`: imports known to
///   lead to server code. `"names": null` means everything they export.
/// - `--types`: stdin is JSON instead, `{ "source": "...", "types": { ... } }`, with the
///   files that types are imported from. They are too long for a command line.
/// - `--analyze`: read an ordinary file instead, and report what it imports and
///   which of its exports are server code. Nothing is split.
///
/// On a parse error it writes the message to stderr and exits non-zero — the
/// Vite plugin surfaces that as a build error. It does not panic on bad input.
fn main() -> ExitCode {
    match run() {
        Ok(json) => {
            println!("{json}");
            ExitCode::SUCCESS
        }
        Err(message) => {
            eprintln!("blazefw-compiler: {message}");
            ExitCode::FAILURE
        }
    }
}

fn run() -> Result<String, String> {
    let mut analyze_only = false;
    let mut with_types = false;
    let mut server_imports = vec![];
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--analyze" => analyze_only = true,
            "--types" => with_types = true,
            "--server-imports" => {
                let json = args.next().ok_or("--server-imports needs a value")?;
                server_imports = serde_json::from_str(&json)
                    .map_err(|e| format!("--server-imports: {e}"))?;
            }
            other => return Err(format!("unknown option {other}")),
        }
    }

    let mut source = String::new();
    io::stdin()
        .read_to_string(&mut source)
        .map_err(|e| format!("failed to read stdin: {e}"))?;

    if analyze_only {
        let analysis = analyze(&source, &server_imports).map_err(|e| e.to_string())?;
        return serde_json::to_string(&analysis).map_err(|e| e.to_string());
    }
    let mut types = Default::default();
    if with_types {
        #[derive(serde::Deserialize)]
        struct Input {
            source: String,
            types: compiler::slicer::TypeSources,
        }
        let input: Input = serde_json::from_str(&source).map_err(|e| format!("--types: {e}"))?;
        (source, types) = (input.source, input.types);
    }
    Transformer::transform_with_types(&source, &server_imports, &types)
        .map(|r| r.to_json().to_string())
        .map_err(|e| e.to_string())
}
