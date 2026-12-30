use std::collections::HashSet;
use std::path::Path;
use swc_core::common::{BytePos, FileName, SourceMap, sync::Lrc, DUMMY_SP};
use swc_core::ecma::ast::*;
use swc_core::ecma::codegen::{Config, Emitter, text_writer::JsWriter};
use swc_core::ecma::parser::{lexer::Lexer, Parser, StringInput, Syntax, TsSyntax};
use swc_core::ecma::visit::{Visit, VisitMut, VisitMutWith, VisitWith};
use super::classifier::{
    export_name, is_reexport, unwrap_expr, Classifier, DeclKind, ItemInfo, ServerImport, ServerImports,
};
use super::reach::Outside;
use super::param_types::{check_of_default, TypeSources, Types, WantedType};
use crate::accessibility_scanner::{AccessibilityScanner, AccessibilityViolation};
use crate::secret_scanner::{literal_specifier, str_value};

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/// Error returned by [`Transformer::transform`] when the source cannot be
/// processed. Surfaced as a JS exception (WASM) or stderr + non-zero exit
/// (CLI) — never a panic, so a malformed `.blazefw.tsx` file produces a
/// diagnostic instead of crashing the build.
#[derive(Debug)]
pub struct TransformError {
    pub message: String,
}

impl std::fmt::Display for TransformError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}

impl std::error::Error for TransformError {}

/// The two output bundles produced by the Slicer.
#[derive(Debug)]
pub struct SliceResult {
    /// JavaScript for the server bundle — no browser APIs.
    pub server_js: String,
    /// JavaScript for the client bundle — no server secrets,
    /// BoundaryCrossing functions replaced with RPC stubs.
    pub client_js: String,
    /// The part of `server_js` that a server answering calls needs: no components.
    pub functions_js: String,
    /// Functions the client bundle calls over the network, in source order.
    pub rpc: Vec<RpcFunction>,
    /// Accessibility problems found in the file's JSX.
    pub violations: Vec<AccessibilityViolation>,
    /// Exported names that lead to a server function.
    pub calls: Vec<String>,
    /// Exported async functions that run in the browser, with all their text.
    pub browser_functions: Vec<String>,
    /// Imports that parameter types come from, and that weren't handed over.
    pub wanted_types: Vec<WantedType>,
}

/// One endpoint: `POST /api/__blazefw/<name>` with a JSON object of named args.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct RpcFunction {
    pub name: String,
    pub params: Vec<RpcParam>,
}

/// How a named argument maps back to a position in the real function.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct RpcParam {
    pub name: String,
    /// `...ids`: the value is an array to spread.
    pub rest: bool,
    /// What the argument has to look like. See `param_types.rs`.
    pub check: serde_json::Value,
    /// The checks that `{ "ref": name }` stands for: types that contain themselves.
    #[serde(skip_serializing_if = "serde_json::Map::is_empty")]
    pub defs: serde_json::Map<String, serde_json::Value>,
    /// Parts of the declared type that are not checked, by name.
    pub unchecked: Vec<String>,
}

impl SliceResult {
    /// The JSON contract shared by the CLI binary and the WASM build.
    pub fn to_json(&self) -> serde_json::Value {
        serde_json::json!({
            "server_js": self.server_js,
            "client_js": self.client_js,
            "functions_js": self.functions_js,
            "rpc": self.rpc,
            "violations": self.violations,
            "calls": self.calls,
            "browser_functions": self.browser_functions,
            "wanted_types": self.wanted_types,
        })
    }

    /// Write both outputs to `<dir>/module.server.js` and `<dir>/module.client.js`.
    pub fn write_to_dir(&self, dir: &Path) -> std::io::Result<()> {
        std::fs::create_dir_all(dir)?;
        std::fs::write(dir.join("module.server.js"), &self.server_js)?;
        std::fs::write(dir.join("module.client.js"), &self.client_js)?;
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Internal: RPC stubs
// ---------------------------------------------------------------------------

/// Builds:
/// ```js
/// {
///   return __blazefw_rpc("/api/__blazefw/getUser", { id: id });
/// }
/// ```
fn build_rpc_body(f: &RpcFunction) -> BlockStmt {
    let ident = |name: &str| Ident::new(name.into(), DUMMY_SP, Default::default());
    let arg = |expr: Expr| ExprOrSpread { spread: None, expr: Box::new(expr) };
    let path = Expr::Lit(Lit::Str(Str {
        span: DUMMY_SP,
        value: format!("/api/__blazefw/{}", f.name).into(),
        raw: None,
    }));
    let args = Expr::Object(ObjectLit {
        span: DUMMY_SP,
        props: f
            .params
            .iter()
            .map(|p| {
                PropOrSpread::Prop(Box::new(Prop::KeyValue(KeyValueProp {
                    key: PropName::Ident(IdentName::new(p.name.as_str().into(), DUMMY_SP)),
                    value: Box::new(Expr::Ident(ident(&p.name))),
                })))
            })
            .collect(),
    });
    BlockStmt {
        span: DUMMY_SP,
        stmts: vec![Stmt::Return(ReturnStmt {
            span: DUMMY_SP,
            arg: Some(Box::new(Expr::Call(CallExpr {
                span: DUMMY_SP,
                callee: Callee::Expr(Box::new(Expr::Ident(ident("__blazefw_rpc")))),
                args: vec![arg(path), arg(args)],
                type_args: None,
                ctxt: Default::default(),
            }))),
        })],
        ctxt: Default::default(),
    }
}

/// Hands the server runtime every endpoint function, including private ones a
/// component in the same file calls. An unnamed default export has no local
/// name to list; it is reachable as `default`.
fn server_functions_export(rpc: &[RpcFunction]) -> String {
    let names: Vec<&str> = rpc
        .iter()
        .map(|f| f.name.as_str())
        .filter(|n| *n != "default")
        .collect();
    if names.is_empty() {
        return String::new();
    }
    format!("export const __blazefw_functions = {{ {} }};\n", names.join(", "))
}

/// Wire names for a parameter list. Default values stay on the server: an
/// omitted argument is left out of the JSON, so the real function fills it in.
fn rpc_params<'a>(
    pats: impl Iterator<Item = &'a Pat>,
    own: Option<&TsTypeParamDecl>,
    types: &Types,
) -> Vec<RpcParam> {
    let own: Vec<String> = own.map_or(vec![], |d| d.params.iter().map(|p| p.name.sym.to_string()).collect());
    fn ident_name(pat: &Pat) -> Option<String> {
        match pat {
            Pat::Ident(b) => Some(b.id.sym.to_string()),
            Pat::Assign(a) => ident_name(&a.left),
            Pat::Rest(r) => ident_name(&r.arg),
            _ => None,
        }
    }
    fn declared(pat: &Pat) -> (Option<&TsType>, bool) {
        match pat {
            Pat::Ident(b) => (b.type_ann.as_ref().map(|t| &*t.type_ann), b.id.optional),
            Pat::Object(o) => (o.type_ann.as_ref().map(|t| &*t.type_ann), o.optional),
            Pat::Array(a) => (a.type_ann.as_ref().map(|t| &*t.type_ann), a.optional),
            Pat::Rest(r) => (r.type_ann.as_ref().map(|t| &*t.type_ann), false),
            Pat::Assign(a) => (declared(&a.left).0, true),
            _ => (None, false),
        }
    }
    pats.enumerate()
        .map(|(i, pat)| {
            let (ty, optional) = declared(pat);
            let from_default = match pat {
                Pat::Assign(a) if ty.is_none() => check_of_default(&a.right),
                _ => None,
            };
            let (check, defs, unchecked) = match from_default {
                Some(check) => (check, Default::default(), vec![]),
                None => types.check(ty, &own),
            };
            RpcParam {
                name: ident_name(pat).unwrap_or_else(|| format!("arg{i}")),
                rest: matches!(pat, Pat::Rest(_)),
                check: if optional {
                    serde_json::json!({ "union": [check, "undefined"] })
                } else {
                    check
                },
                defs,
                unchecked,
            }
        })
        .collect()
}

fn param_pat(p: &RpcParam) -> Pat {
    let binding = Pat::Ident(BindingIdent {
        id: Ident::new(p.name.as_str().into(), DUMMY_SP, Default::default()),
        type_ann: None,
    });
    if !p.rest {
        return binding;
    }
    Pat::Rest(RestPat {
        span: DUMMY_SP,
        dot3_token: DUMMY_SP,
        arg: Box::new(binding),
        type_ann: None,
    })
}

/// Swaps the body of the one function a server item declares for a stub, and
/// records the endpoint it calls.
struct Stubber<'a> {
    item: &'a ItemInfo,
    types: &'a Types<'a>,
    rpc: Option<RpcFunction>,
}

impl Stubber<'_> {
    fn stub(&mut self, params: Vec<RpcParam>) -> (Vec<Pat>, BlockStmt) {
        let f = RpcFunction { name: self.item.names[0].clone(), params };
        let stub = (f.params.iter().map(param_pat).collect(), build_rpc_body(&f));
        self.rpc = Some(f);
        stub
    }
}

impl VisitMut for Stubber<'_> {
    fn visit_mut_function(&mut self, f: &mut Function) {
        let (params, body) = self.stub(rpc_params(f.params.iter().map(|p| &p.pat), f.type_params.as_deref(), self.types));
        f.params = params
            .into_iter()
            .map(|pat| Param { span: DUMMY_SP, decorators: vec![], pat })
            .collect();
        f.is_async = true;
        f.is_generator = false;
        f.return_type = None;
        f.type_params = None;
        f.body = Some(body);
    }

    fn visit_mut_arrow_expr(&mut self, a: &mut ArrowExpr) {
        let (params, body) = self.stub(rpc_params(a.params.iter(), a.type_params.as_deref(), self.types));
        a.params = params;
        a.is_async = true;
        a.return_type = None;
        a.type_params = None;
        a.body = Box::new(BlockStmtOrExpr::BlockStmt(body));
    }

    // The declared type of `const f: Handler = ...` described the real function.
    fn visit_mut_binding_ident(&mut self, b: &mut BindingIdent) {
        b.type_ann = None;
    }
}

// ---------------------------------------------------------------------------
// Internal: slicing helpers
// ---------------------------------------------------------------------------

/// `export const a = 1, b = process.env.B` → one statement per name, so each
/// can go to its own side.
fn split_var_decls(module: &mut Module) {
    let split = |v: &VarDecl| -> Vec<Box<VarDecl>> {
        v.decls
            .iter()
            .map(|d| Box::new(VarDecl { decls: vec![d.clone()], ..v.clone() }))
            .collect()
    };
    module.body = std::mem::take(&mut module.body)
        .into_iter()
        .flat_map(|item| match item {
            ModuleItem::Stmt(Stmt::Decl(Decl::Var(v))) if v.decls.len() > 1 => split(&v)
                .into_iter()
                .map(|v| ModuleItem::Stmt(Stmt::Decl(Decl::Var(v))))
                .collect(),
            ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(ExportDecl {
                span,
                decl: Decl::Var(v),
            })) if v.decls.len() > 1 => split(&v)
                .into_iter()
                .map(|v| {
                    ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(ExportDecl {
                        span,
                        decl: Decl::Var(v),
                    }))
                })
                .collect(),
            other => vec![other],
        })
        .collect();
}

/// Removes names that no longer exist from `export { a, b }` and
/// `export default a`. Returns `None` when nothing is left to export.
fn without_exports(item: ModuleItem, gone: &HashSet<String>) -> Option<ModuleItem> {
    match item {
        ModuleItem::ModuleDecl(ModuleDecl::ExportNamed(mut e)) if e.src.is_none() => {
            let before = e.specifiers.len();
            e.specifiers.retain(|s| match s {
                ExportSpecifier::Named(n) => match &n.orig {
                    ModuleExportName::Ident(i) => !gone.contains(i.sym.as_ref()),
                    _ => true,
                },
                _ => true,
            });
            (before == 0 || !e.specifiers.is_empty())
                .then_some(ModuleItem::ModuleDecl(ModuleDecl::ExportNamed(e)))
        }
        ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultExpr(e)) => {
            let dead = matches!(unwrap_expr(&e.expr), Expr::Ident(i) if gone.contains(i.sym.as_ref()));
            (!dead).then_some(ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultExpr(e)))
        }
        other => Some(other),
    }
}

/// Drops import bindings in `unused`. An import left with none goes entirely:
/// keeping `import './db'` would still run that file in the browser.
fn without_imports(item: ModuleItem, unused: &HashSet<String>) -> Option<ModuleItem> {
    let ModuleItem::ModuleDecl(ModuleDecl::Import(mut i)) = item else { return Some(item) };
    let before = i.specifiers.len();
    i.specifiers.retain(|s| {
        let local = match s {
            ImportSpecifier::Named(n) => &n.local,
            ImportSpecifier::Default(d) => &d.local,
            ImportSpecifier::Namespace(n) => &n.local,
        };
        !unused.contains(local.sym.as_ref())
    });
    (before == 0 || !i.specifiers.is_empty())
        .then_some(ModuleItem::ModuleDecl(ModuleDecl::Import(i)))
}

/// Items the browser doesn't get, and the names nothing it gets uses.
fn left_out(items: &[ItemInfo]) -> (HashSet<usize>, HashSet<String>) {
    // Names only the removed code used. Private declarations among them are
    // server code in practice (`const STAFF_NOTE = "..."`), so they go as well,
    // which can free up more names.
    let mut gone: HashSet<usize> = (0..items.len()).filter(|&i| items[i].server).collect();
    let unused = loop {
        let used_by = |removed: bool| -> HashSet<&str> {
            items
                .iter()
                .enumerate()
                .filter(|(i, _)| gone.contains(i) == removed)
                .flat_map(|(_, item)| item.refs.iter().map(String::as_str))
                .collect()
        };
        let kept = used_by(false);
        let unused: HashSet<String> = used_by(true)
            .into_iter()
            .filter(|n| !kept.contains(n))
            .map(String::from)
            .collect();
        let more: Vec<usize> = (0..items.len())
            .filter(|i| {
                let item = &items[*i];
                !gone.contains(i)
                    && !item.exported
                    && item.kind.is_some()
                    && item.names.iter().all(|n| unused.contains(n))
            })
            .collect();
        if more.is_empty() {
            break unused;
        }
        gone.extend(more);
    };
    (gone, unused)
}

/// Client module: server functions become stubs, other server code goes, and so
/// does everything that only server code was using.
fn build_client_module(
    module: &Module,
    items: &[ItemInfo],
    known: &ServerImports,
    (gone, unused): &(HashSet<usize>, HashSet<String>),
    types: &Types,
) -> (Module, Vec<RpcFunction>) {
    let mut removed_names: HashSet<String> = HashSet::new();
    let mut body = vec![];
    let mut rpc = vec![];
    for (i, item) in module.body.iter().enumerate() {
        let info = &items[i];
        if !gone.contains(&i) {
            body.push(item.clone());
            continue;
        }
        let called = info.kind == Some(DeclKind::BoundaryCrossing);
        if info.server && info.callable && (called || info.exported) {
            let mut stub = item.clone();
            let mut stubber = Stubber { item: info, types: &types, rpc: None };
            stub.visit_mut_with(&mut stubber);
            rpc.extend(stubber.rpc);
            body.push(stub);
        } else {
            removed_names.extend(info.names.iter().cloned());
        }
    }

    let client = Module {
        body: body
            .into_iter()
            .filter(|item| !is_server_import(item, known))
            .filter_map(|item| without_server_reexports(item, known))
            .filter_map(|item| without_exports(item, &removed_names))
            .filter_map(|item| without_imports(item, unused))
            .collect(),
        ..module.clone()
    };
    (client, rpc)
}

/// `import pg from 'pg'`, and `import './connect'` when that file opens one.
fn is_server_import(item: &ModuleItem, known: &ServerImports) -> bool {
    let ModuleItem::ModuleDecl(ModuleDecl::Import(i)) = item else { return false };
    let source = str_value(&i.src);
    !i.type_only
        && (known.all(&source) || (i.specifiers.is_empty() && known.touches_server(&source)))
}

/// `export { db, label } from './db'` keeps only `label`. (`export *` from such a
/// file is refused earlier, unless all of it is server code.)
fn without_server_reexports(item: ModuleItem, known: &ServerImports) -> Option<ModuleItem> {
    match item {
        ModuleItem::ModuleDecl(ModuleDecl::ExportNamed(mut e)) if e.src.is_some() && !e.type_only => {
            let source = str_value(e.src.as_ref()?);
            let before = e.specifiers.len();
            e.specifiers.retain(|s| match s {
                ExportSpecifier::Named(n) => {
                    n.is_type_only || !known.is_server(&source, &export_name(&n.orig))
                }
                ExportSpecifier::Namespace(_) => !known.namespace(&source),
                ExportSpecifier::Default(_) => !known.is_server(&source, "default"),
            });
            (before == 0 || !e.specifiers.is_empty())
                .then_some(ModuleItem::ModuleDecl(ModuleDecl::ExportNamed(e)))
        }
        ModuleItem::ModuleDecl(ModuleDecl::ExportAll(e))
            if !e.type_only && known.all(&str_value(&e.src)) => None,
        other => Some(other),
    }
}

/// Items the server can't run: browser code, and values worked out from it
/// while the file loads (`const half = window.innerWidth / 2`). A function that
/// mentions one is fine until someone calls it.
fn browser_items(module: &Module, items: &[ItemInfo]) -> HashSet<usize> {
    let mut out: HashSet<usize> = (0..items.len()).filter(|&i| items[i].client).collect();
    loop {
        let names: HashSet<&str> =
            out.iter().flat_map(|&i| items[i].names.iter().map(String::as_str)).collect();
        let more: Vec<usize> = (0..items.len())
            .filter(|i| {
                let item = &items[*i];
                !out.contains(i)
                    && !item.server
                    && !item.callable
                    // `export { a, half }` only passes names on; `without_exports` sees to it.
                    && !is_reexport(&module.body[*i])
                    && item.refs.iter().any(|r| names.contains(r.as_str()))
            })
            .collect();
        if more.is_empty() {
            return out;
        }
        out.extend(more);
    }
}

fn keep_items(module: &Module, items: &[ItemInfo], keep: impl Fn(usize) -> bool) -> Module {
    let removed_names: HashSet<String> = (0..items.len())
        .filter(|&i| !keep(i))
        .flat_map(|i| items[i].names.iter().cloned())
        .collect();
    Module {
        body: module
            .body
            .iter()
            .enumerate()
            .filter(|(i, _)| keep(*i))
            .filter_map(|(_, item)| without_exports(item.clone(), &removed_names))
            .collect(),
        ..module.clone()
    }
}

/// Server module: everything except code that touches browser globals.
fn build_server_module(module: &Module, items: &[ItemInfo]) -> Module {
    let browser = browser_items(module, items);
    keep_items(module, items, |i| !browser.contains(&i))
}

/// What a server that only answers calls has to load: the server functions, the
/// other exports that aren't UI, and what those use. Leaving the components out
/// matters, because their imports run too: a map library that wants `window`
/// would stop the whole server while it starts.
fn build_functions_module(module: &Module, items: &[ItemInfo]) -> Module {
    let browser = browser_items(module, items);
    let mut keep: HashSet<usize> = (0..items.len())
        .filter(|i| {
            let item = &items[*i];
            !browser.contains(i) && (item.server || item.is_import || (item.exported && !item.ui))
        })
        .collect();
    let used = loop {
        let used: HashSet<String> =
            keep.iter().flat_map(|&i| items[i].refs.iter().cloned()).collect();
        let more: Vec<usize> = (0..items.len())
            .filter(|i| {
                let item = &items[*i];
                let sets_up = item.names.is_empty()
                    && item.writes.iter().any(|n| used.contains(n));
                !keep.contains(i)
                    && !browser.contains(i)
                    && (sets_up || item.names.iter().any(|n| used.contains(n)))
            })
            .collect();
        if more.is_empty() {
            break used;
        }
        keep.extend(more);
    };
    // `export { a }`, `export default a` and types name things without using them.
    let forwards = |i: usize| items[i].names.is_empty() && items[i].writes.is_empty() && {
        matches!(module.body[i], ModuleItem::ModuleDecl(_))
    };
    let mut out = keep_items(module, items, |i| keep.contains(&i) || forwards(i));
    let imported_only_for_ui: HashSet<String> = module
        .body
        .iter()
        .filter_map(|item| match item {
            ModuleItem::ModuleDecl(ModuleDecl::Import(i)) => Some(&i.specifiers),
            _ => None,
        })
        .flatten()
        .map(|s| match s {
            ImportSpecifier::Named(n) => n.local.sym.to_string(),
            ImportSpecifier::Default(d) => d.local.sym.to_string(),
            ImportSpecifier::Namespace(n) => n.local.sym.to_string(),
        })
        .filter(|name| !used.contains(name))
        .collect();
    let exported: HashSet<String> = out
        .body
        .iter()
        .filter_map(|item| match item {
            ModuleItem::ModuleDecl(ModuleDecl::ExportNamed(e)) if e.src.is_none() => Some(e),
            _ => None,
        })
        .flat_map(|e| &e.specifiers)
        .filter_map(|s| match s {
            ExportSpecifier::Named(n) => Some(export_name(&n.orig)),
            _ => None,
        })
        .collect();
    let unused = imported_only_for_ui.difference(&exported).cloned().collect();
    out.body = std::mem::take(&mut out.body)
        .into_iter()
        .filter_map(|item| without_imports(item, &unused))
        .collect();
    out
}

// ---------------------------------------------------------------------------
// Internal: codegen helper
// ---------------------------------------------------------------------------

fn emit_module(module: &Module, cm: Lrc<SourceMap>) -> String {
    let mut buf: Vec<u8> = Vec::new();
    {
        let wr = JsWriter::new(cm.clone(), "\n", &mut buf, None);
        let mut emitter = Emitter {
            cfg: Config::default(),
            cm: cm.clone(),
            comments: None,
            wr,
        };
        emitter.emit_module(module).expect("codegen failed");
    }
    String::from_utf8(buf).expect("invalid utf8 from codegen")
}

// ---------------------------------------------------------------------------
// Public: Transformer
// ---------------------------------------------------------------------------

pub struct Transformer;

impl Transformer {
    /// Parse `source`, classify all declarations, and return both output bundles.
    ///
    /// `source` is parsed as TypeScript + JSX (`.tsx`) since `.blazefw.tsx`
    /// files are React components. `.blazefw.ts` files are also parsed in TSX
    /// mode, so old-style `<T>x` type assertions must be written `x as T`.
    pub fn transform(source: &str) -> Result<SliceResult, TransformError> {
        Self::transform_with(source, &[])
    }

    /// Like [`Transformer::transform`], told which imports lead to server code.
    pub fn transform_with(
        source: &str,
        server_imports: &[ServerImport],
    ) -> Result<SliceResult, TransformError> {
        Self::transform_with_types(source, server_imports, &TypeSources::default())
    }

    /// Like [`Transformer::transform_with`], given the files that types are imported from.
    pub fn transform_with_types(
        source: &str,
        server_imports: &[ServerImport],
        type_sources: &TypeSources,
    ) -> Result<SliceResult, TransformError> {
        let known = ServerImports::new(server_imports);
        let (mut module, cm) = parse(source, false)?;
        let line = |pos: BytePos| cm.lookup_char_pos(pos).line;
        split_var_decls(&mut module);

        let mut a11y = AccessibilityScanner::new();
        module.visit_with(&mut a11y);

        // Classify
        let classifier = Classifier::classify_with(&module, &known, true);

        let left_out = left_out(&classifier.items);
        let errors = match &classifier.errors[..] {
            [] => classifier.unclear_calls(&left_out.0),
            errors => errors.to_vec(),
        };
        if !errors.is_empty() {
            let lines: Vec<String> = errors
                .iter()
                .map(|e| format!("line {}: {}", line(e.span.lo), e.message))
                .collect();
            return Err(TransformError {
                message: format!("cannot split this file safely:\n  {}", lines.join("\n  ")),
            });
        }

        // A types file that doesn't parse is the app's to fix where it is used.
        // Here its types stay unchecked, and listed.
        let type_files: Vec<(String, Module)> = type_sources
            .files
            .iter()
            .filter_map(|(key, file)| Some((key.clone(), parse_types(&file.source, key)?)))
            .collect();
        let types = Types::new(&module, type_sources, &type_files);
        let (client_module, rpc) =
            build_client_module(&module, &classifier.items, &known, &left_out, &types);
        let client_header = "// [blazefw:client] Auto-generated client bundle.\n";
        let client_js = format!("{}{}", client_header, emit_module(&client_module, cm.clone()));

        let server_half = |module: &Module| {
            format!(
                "// [blazefw:server] Auto-generated server bundle.\n{}{}",
                emit_module(module, cm.clone()),
                server_functions_export(&rpc)
            )
        };
        let server_js = server_half(&build_server_module(&module, &classifier.items));
        let functions_js = server_half(&build_functions_module(&module, &classifier.items));

        Ok(SliceResult {
            server_js,
            client_js,
            functions_js,
            rpc,
            violations: a11y.violations,
            calls: classifier.server_calls(&module, &known),
            browser_functions: classifier.browser_functions(),
            wanted_types: types.wanted(),
        })
    }
}

// ---------------------------------------------------------------------------
// Public: analysis of ordinary files
// ---------------------------------------------------------------------------

/// What a file imports and which of its exports are server code. The Vite
/// plugin asks this of the files a `.blazefw` file imports.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct Analysis {
    /// Specifiers loaded at runtime (type-only imports left out).
    pub imports: Vec<String>,
    pub server_exports: Vec<String>,
    /// Holds server code at all, exported or not.
    pub has_server_code: bool,
    /// Exports that call out with `fetch`, and how.
    pub outside: Vec<OutsideExport>,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct OutsideExport {
    /// `*` when a package's `export *` makes the names unknowable.
    pub name: String,
    #[serde(flatten)]
    pub outside: Outside,
}

pub fn analyze(source: &str, server_imports: &[ServerImport]) -> Result<Analysis, TransformError> {
    let known = ServerImports::new(server_imports);
    let (mut module, _) = parse(source, true)?;
    split_var_decls(&mut module);
    let classifier = Classifier::classify_with(&module, &known, false);
    let mut imports = RuntimeImports(vec![]);
    module.visit_with(&mut imports);
    imports.0.sort();
    imports.0.dedup();
    Ok(Analysis {
        server_exports: classifier.server_exports(&module, &known),
        has_server_code: classifier.items.iter().any(|i| i.server)
            || imports.0.iter().any(|s| known.touches_server(s)),
        imports: imports.0,
        outside: classifier
            .outside_exports(&module, &known)
            .into_iter()
            .map(|(name, outside)| OutsideExport { name, outside })
            .collect(),
    })
}

struct RuntimeImports(Vec<String>);

impl Visit for RuntimeImports {
    fn visit_import_decl(&mut self, i: &ImportDecl) {
        let only_types = !i.specifiers.is_empty()
            && i.specifiers
                .iter()
                .all(|s| matches!(s, ImportSpecifier::Named(n) if n.is_type_only));
        if !i.type_only && !only_types {
            self.0.push(str_value(&i.src));
        }
    }
    fn visit_named_export(&mut self, e: &NamedExport) {
        if let (false, Some(src)) = (e.type_only, &e.src) {
            self.0.push(str_value(src));
        }
    }
    fn visit_export_all(&mut self, e: &ExportAll) {
        if !e.type_only {
            self.0.push(str_value(&e.src));
        }
    }
    fn visit_call_expr(&mut self, call: &CallExpr) {
        let loads = matches!(&call.callee, Callee::Import(_))
            || matches!(&call.callee, Callee::Expr(e) if matches!(e.as_ref(), Expr::Ident(i) if i.sym.as_ref() == "require"));
        if let (true, Some(arg)) = (loads, call.args.first()) {
            self.0.extend(literal_specifier(&arg.expr));
        }
        call.visit_children_with(self);
    }
}

/// `maybe_plain_ts`: an ordinary `.ts` file may hold `<T>(x: T) => x`, which TSX
/// mode reads as a tag. Not tried for sliced files, where it would turn a broken
/// `<div>x` into a type assertion.
fn parse(source: &str, maybe_plain_ts: bool) -> Result<(Module, Lrc<SourceMap>), TransformError> {
    let cm: Lrc<SourceMap> = Default::default();
    let fm = cm.new_source_file(FileName::Anon.into(), source.to_string());
    let parse_as = |tsx: bool| {
        let lexer = Lexer::new(
            Syntax::Typescript(TsSyntax { tsx, decorators: true, ..Default::default() }),
            Default::default(),
            StringInput::from(&*fm),
            None,
        );
        Parser::new_from(lexer).parse_module()
    };
    parse_as(true)
        .or_else(|e| if maybe_plain_ts { parse_as(false).map_err(|_| e) } else { Err(e) })
        .map(|m| (m, cm.clone()))
        .map_err(|e| TransformError {
            message: format!(
                "failed to parse source: line {}: {}",
                cm.lookup_char_pos(swc_core::common::Spanned::span(&e).lo).line,
                e.into_kind().msg()
            ),
        })
}

/// A file that only types are taken from: `.ts`, `.tsx` or `.d.ts`, by its name.
fn parse_types(source: &str, name: &str) -> Option<Module> {
    let cm: Lrc<SourceMap> = Default::default();
    let fm = cm.new_source_file(FileName::Anon.into(), source.to_string());
    let dts = [".d.ts", ".d.mts", ".d.cts"].iter().any(|end| name.ends_with(end));
    // Plain TypeScript first: `<T>(x: T) => x` isn't valid in a .tsx file.
    [false, true].into_iter().find_map(|tsx| {
        let lexer = Lexer::new(
            Syntax::Typescript(TsSyntax { tsx, dts, decorators: true, ..Default::default() }),
            Default::default(),
            StringInput::from(&*fm),
            None,
        );
        Parser::new_from(lexer).parse_module().ok()
    })
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    /// Convenience: transform and unwrap, failing the test with the parser
    /// message if the source is invalid.
    fn slice(source: &str) -> SliceResult {
        Transformer::transform(source).expect("transform should succeed")
    }

    const MIXED_SOURCE: &str = r#"
import { db } from './db';

export async function getUser(id) {
    return process.env.DB_URL;
}

export function add(a, b) {
    return a + b;
}

export function UserCard() {
    window.loaded = true;
    return getUser('123');
}
"#;

    #[test]
    fn server_bundle_excludes_client_code() {
        let result = slice(MIXED_SOURCE);
        assert!(!result.server_js.contains("window"), "server bundle must not contain window");
        assert!(result.server_js.contains("getUser"), "server bundle must contain getUser");
        assert!(result.server_js.contains("add"), "server bundle must contain shared fn");
    }

    #[test]
    fn client_bundle_excludes_server_secrets() {
        let result = slice(MIXED_SOURCE);
        assert!(
            !result.client_js.contains("process.env"),
            "client bundle must not contain process.env"
        );
        assert!(result.client_js.contains("UserCard"), "client bundle must contain UserCard");
        assert!(result.client_js.contains("add"), "client bundle must contain shared fn");
    }

    #[test]
    fn boundary_crossing_fn_replaced_with_stub() {
        let result = slice(MIXED_SOURCE);
        // getUser is BoundaryCrossing — client bundle should have the RPC stub, not process.env
        assert!(
            result.client_js.contains("__blazefw_rpc"),
            "client bundle must contain RPC stub marker"
        );
        assert!(
            !result.client_js.contains("process.env"),
            "client RPC stub must not expose process.env"
        );
    }

    #[test]
    fn server_bundle_header_present() {
        let result = slice(MIXED_SOURCE);
        assert!(result.server_js.starts_with("// [blazefw:server]"));
        assert!(result.client_js.starts_with("// [blazefw:client]"));
    }

    // --- JSX / TSX support (the .blazefw.tsx case) ----------------------

    const JSX_COMPONENT: &str = r#"
import { useState } from 'react';
import { Stack, Text, Action } from '@blazefw/web';

export function Counter() {
    const [count, setCount] = useState(0);
    return (
        <Stack direction="column" gap={4}>
            <Text variant="display">{count}</Text>
            <Action variant="primary" onPress={() => setCount((c) => c + 1)}>+ 1</Action>
        </Stack>
    );
}
"#;

    #[test]
    fn parses_and_slices_a_jsx_component() {
        let result = slice(JSX_COMPONENT);
        assert!(result.client_js.contains("Counter"), "client bundle must contain the component");
        assert!(result.client_js.contains("Stack"), "client bundle must keep the JSX");
        assert!(result.server_js.contains("Counter"), "server bundle keeps the shared component");
    }

    const TSX_TYPES: &str = r#"
import { useState } from 'react';

interface Props { label: string; count?: number }

export function Badge({ label, count = 0 }: Props): JSX.Element {
    const [n, setN] = useState<number>(count);
    return <span aria-label={label}>{label}: {n}</span>;
}
"#;

    #[test]
    fn parses_typescript_syntax_with_jsx() {
        // Type annotations, an interface, and a generic call must not trip the parser.
        let result = slice(TSX_TYPES);
        assert!(result.client_js.contains("Badge"));
    }

    const JSX_BOUNDARY: &str = r#"
import { useState } from 'react';

export async function saveDraft(text) {
    return process.env.DRAFTS_URL + '/' + text;
}

export function Editor() {
    const [text, setText] = useState('');
    return <button onClick={() => saveDraft(text)}>{text}</button>;
}
"#;

    #[test]
    fn boundary_crossing_works_through_jsx() {
        let result = slice(JSX_BOUNDARY);
        // saveDraft uses a server secret and is called from a client component → RPC stub on the client.
        assert!(result.client_js.contains("__blazefw_rpc"), "client must get an RPC stub for saveDraft");
        assert!(!result.client_js.contains("process.env"), "client must not leak the server secret");
        assert!(result.server_js.contains("process.env"), "server keeps the real implementation");
        assert!(result.client_js.contains("Editor"), "client keeps the component");
    }

    // --- Error handling: malformed input must not panic ------------------

    #[test]
    fn malformed_source_returns_err_not_panic() {
        let err = Transformer::transform("export function ( { { {")
            .expect_err("malformed source must be an Err");
        assert!(err.to_string().contains("failed to parse source"), "got: {err}");
    }

    #[test]
    fn unterminated_jsx_returns_err_not_panic() {
        let err = Transformer::transform("export function Broken() { return <div>oops; }")
            .expect_err("unterminated JSX must be an Err");
        assert!(err.to_string().contains("failed to parse source"), "got: {err}");
    }
}
