use std::collections::{HashMap, HashSet};
use serde::Deserialize;
use swc_core::common::{Globals, Mark, Span, Spanned, SyntaxContext, GLOBALS};
use swc_core::ecma::ast::*;
use swc_core::ecma::transforms::base::resolver;
use swc_core::ecma::visit::{Visit, VisitMutWith, VisitWith};
use crate::scanner::CapabilityScanner;
use crate::secret_scanner::{str_value, SecretScanner};
use crate::triggers::is_server_module;
use super::browser_checks::{guarded_call, is_guard, CallImports, Calls};

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/// The environment classification of a top-level declaration.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum DeclKind {
    /// Uses server-side APIs, directly or through a private server helper.
    ServerOnly,
    /// Uses only browser APIs — lives in the client bundle only.
    ClientOnly,
    /// No environment-specific APIs — safe to include in both bundles.
    Shared,
    /// A server-side function called from client context.
    /// Kept in the server bundle; replaced with an RPC stub in the client bundle.
    BoundaryCrossing,
    /// Directly uses both client AND server APIs in the same body — compile error.
    Mixed,
}

/// A named top-level declaration with its environment classification.
#[derive(Debug, Clone)]
pub struct ClassifiedDecl {
    pub name: String,
    pub kind: DeclKind,
}

/// Code that cannot be split safely. The transformer refuses to emit a bundle.
#[derive(Debug, Clone, PartialEq)]
pub struct BoundaryError {
    pub message: String,
    pub span: Span,
}

/// What another file or package holds, worked out by the caller (the Vite
/// plugin), because the compiler only ever sees one file.
#[derive(Debug, Clone, Deserialize)]
pub struct ServerImport {
    /// The specifier as written: `./db`, `redis`.
    pub source: String,
    /// Its exports that are server code. `None` means all of them.
    pub names: Option<Vec<String>>,
    /// The developer says this one is fine in a browser, whatever the lists say.
    #[serde(default)]
    pub browser: bool,
    /// Not server code itself: these names are functions that call the server,
    /// from another `.blazefw` file or through an ordinary one.
    #[serde(default)]
    pub calls: bool,
}

/// Which imported names are server code: the built-in list plus `ServerImport`s.
pub(crate) struct ServerImports {
    known: HashMap<String, Option<HashSet<String>>>,
    browser: HashSet<String>,
    calls: CallImports,
}

impl ServerImports {
    pub fn new(known: &[ServerImport]) -> Self {
        let names = |calls: bool| {
            known
                .iter()
                .filter(|k| !k.browser && k.calls == calls)
                .map(|k| (k.source.clone(), k.names.as_ref().map(|n| n.iter().cloned().collect())))
                .collect()
        };
        Self {
            known: names(false),
            browser: known.iter().filter(|k| k.browser).map(|k| k.source.clone()).collect(),
            calls: names(true),
        }
    }

    /// Does `import { name } from source` call the server?
    fn calls_server(&self, source: &str, name: &str) -> bool {
        match self.calls.get(source) {
            Some(Some(names)) => names.contains(name),
            Some(None) => true,
            None => false,
        }
    }

    /// Does importing this at all run server code?
    pub fn touches_server(&self, source: &str) -> bool {
        self.all(source) || self.known.contains_key(source)
    }

    /// Is everything it exports server code?
    pub fn all(&self, source: &str) -> bool {
        (is_server_module(source) && !self.browser.contains(source))
            || matches!(self.known.get(source), Some(None))
    }

    /// `import { name } from source`
    pub fn is_server(&self, source: &str, name: &str) -> bool {
        self.all(source)
            || matches!(self.known.get(source), Some(Some(names)) if names.contains(name))
    }

    /// `import * as ns from source`: one server export makes the object unsafe.
    pub fn namespace(&self, source: &str) -> bool {
        self.all(source)
            || matches!(self.known.get(source), Some(Some(names)) if !names.is_empty())
    }

    fn sources(&self) -> HashSet<String> {
        self.known.keys().cloned().collect()
    }
}

pub(crate) fn export_name(name: &ModuleExportName) -> String {
    match name {
        ModuleExportName::Ident(i) => i.sym.to_string(),
        ModuleExportName::Str(s) => str_value(s),
    }
}

/// Everything the transformer needs to know about one top-level statement.
#[derive(Debug, Clone)]
pub(crate) struct ItemInfo {
    pub names: Vec<String>,
    /// `None` for imports, export lists and plain statements.
    pub kind: Option<DeclKind>,
    /// A function (declaration, arrow or function expression) that a stub can replace.
    pub callable: bool,
    pub exported: bool,
    /// Must not reach the browser.
    pub server: bool,
    /// Touches browser globals itself.
    pub client: bool,
    /// Top-level names this item uses at runtime (types excluded).
    pub refs: HashSet<String>,
    /// Top-level names whose value this item sets or fills.
    pub writes: HashSet<String>,
    span: Span,
    pub is_import: bool,
    /// Uses hooks or produces JSX, so it belongs to the rendered page.
    pub ui: bool,
    hook: bool,
    /// A function that returns UI. Its result cannot travel over an RPC call.
    pub component: bool,
    /// `class X extends Component`, `memo(...)`, `forwardRef(...)`.
    wrapped_component: bool,
    returns: Returns,
    /// The server imports it uses, spelled out for error messages.
    via: Vec<String>,
    class: bool,
}

impl ItemInfo {
    /// ` (`db` from "./db")`, or nothing when the item is server code by itself.
    fn via(&self) -> String {
        if self.via.is_empty() { String::new() } else { format!(" ({})", self.via.join(", ")) }
    }
}

// ---------------------------------------------------------------------------
// Internal: reference collector
// ---------------------------------------------------------------------------

/// Records the top-level names an item uses, plus whether it renders UI.
/// Needs a resolved module: locals and parameters that share a name with a
/// top-level declaration are not references to it.
struct UsageCollector {
    top_level: SyntaxContext,
    refs: HashSet<String>,
    writes: HashSet<String>,
    /// Inside a function body, which may run later, or never.
    in_function: bool,
    jsx: bool,
    hook: bool,
}

impl UsageCollector {
    fn new(top_level: SyntaxContext) -> Self {
        Self {
            top_level,
            refs: HashSet::new(),
            writes: HashSet::new(),
            in_function: false,
            jsx: false,
            hook: false,
        }
    }

    /// Records `a` for a write to `a`, `a.b` or `a.b[c]`.
    fn write_to(&mut self, expr: &Expr) {
        match unwrap_expr(expr) {
            Expr::Ident(i) if i.ctxt == self.top_level => {
                self.writes.insert(i.sym.to_string());
            }
            Expr::Member(m) => self.write_to(&m.obj),
            Expr::TsNonNull(n) => self.write_to(&n.expr),
            _ => {}
        }
    }
}

impl Visit for UsageCollector {
    fn visit_ts_type(&mut self, _: &TsType) {}
    fn visit_ts_type_ann(&mut self, _: &TsTypeAnn) {}

    fn visit_function(&mut self, f: &Function) {
        let outer = std::mem::replace(&mut self.in_function, true);
        f.visit_children_with(self);
        self.in_function = outer;
    }

    fn visit_arrow_expr(&mut self, a: &ArrowExpr) {
        let outer = std::mem::replace(&mut self.in_function, true);
        a.visit_children_with(self);
        self.in_function = outer;
    }

    fn visit_assign_expr(&mut self, a: &AssignExpr) {
        match &a.left {
            AssignTarget::Simple(SimpleAssignTarget::Ident(i)) => {
                self.write_to(&Expr::Ident(i.id.clone()));
            }
            AssignTarget::Simple(SimpleAssignTarget::Member(m)) => self.write_to(&m.obj),
            AssignTarget::Pat(p) => {
                let mut targets = PatTargets(vec![]);
                p.visit_with(&mut targets);
                for t in targets.0 {
                    self.write_to(&Expr::Ident(t));
                }
            }
            _ => {}
        }
        a.visit_children_with(self);
    }

    fn visit_ident(&mut self, ident: &Ident) {
        if ident.ctxt == self.top_level {
            self.refs.insert(ident.sym.to_string());
        }
    }

    fn visit_jsx_element(&mut self, el: &JSXElement) {
        self.jsx = true;
        el.visit_children_with(self);
    }

    fn visit_jsx_fragment(&mut self, el: &JSXFragment) {
        self.jsx = true;
        el.visit_children_with(self);
    }

    fn visit_call_expr(&mut self, call: &CallExpr) {
        if let Callee::Expr(callee) = &call.callee {
            let name = match callee.as_ref() {
                Expr::Ident(i) => Some(i.sym.as_ref()),
                Expr::Member(m) => m.prop.as_ident().map(|p| p.sym.as_ref()),
                _ => None,
            };
            self.hook |= name.is_some_and(is_hook_name);

            // While the file loads, `config.set(...)` and `Object.assign(config, ...)`
            // fill `config`. Inside a function they are everyday reads and writes.
            if let (false, Expr::Member(m)) = (self.in_function, callee.as_ref()) {
                self.write_to(&m.obj);
                if matches!(m.obj.as_ref(), Expr::Ident(o) if o.sym.as_ref() == "Object") {
                    if let Some(target) = call.args.first() {
                        self.write_to(&target.expr);
                    }
                }
            }
        }
        call.visit_children_with(self);
    }
}

fn is_hook_name(name: &str) -> bool {
    name.strip_prefix("use")
        .and_then(|rest| rest.chars().next())
        .is_some_and(|c| c.is_ascii_uppercase())
}

// ---------------------------------------------------------------------------
// Internal: name extraction helpers
// ---------------------------------------------------------------------------

/// Every variable a destructuring assignment sets: `[a, { b }] = ...`.
struct PatTargets(Vec<Ident>);

impl Visit for PatTargets {
    fn visit_binding_ident(&mut self, b: &BindingIdent) {
        self.0.push(b.id.clone());
    }
    fn visit_expr(&mut self, _: &Expr) {}
}

/// Every name a pattern binds: `a`, `{ a, b: c }`, `[a, ...rest]`.
struct BindingNames(Vec<String>);

impl Visit for BindingNames {
    fn visit_binding_ident(&mut self, b: &BindingIdent) {
        self.0.push(b.id.sym.to_string());
    }
    fn visit_expr(&mut self, _: &Expr) {}
}

fn decl_names(decl: &Decl) -> Vec<String> {
    match decl {
        Decl::Fn(f) => vec![f.ident.sym.to_string()],
        Decl::Class(c) => vec![c.ident.sym.to_string()],
        Decl::Var(v) => {
            let mut names = BindingNames(vec![]);
            for d in &v.decls {
                d.name.visit_with(&mut names);
            }
            names.0
        }
        Decl::TsEnum(e) => vec![e.id.sym.to_string()],
        Decl::TsModule(m) if !m.declare => match &m.id {
            TsModuleName::Ident(i) => vec![i.sym.to_string()],
            TsModuleName::Str(_) => vec![],
        },
        _ => vec![],
    }
}

/// Names declared by a module item. An unnamed default export is `default`.
pub(crate) fn module_item_names(item: &ModuleItem) -> Vec<String> {
    let or_default = |ident: &Option<Ident>| {
        vec![ident.as_ref().map_or("default".to_string(), |i| i.sym.to_string())]
    };
    match item {
        ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(e)) => decl_names(&e.decl),
        ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultDecl(e)) => match &e.decl {
            DefaultDecl::Fn(f) => or_default(&f.ident),
            DefaultDecl::Class(c) => or_default(&c.ident),
            _ => vec![],
        },
        ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultExpr(e))
            if !matches!(unwrap_expr(&e.expr), Expr::Ident(_)) =>
        {
            vec!["default".to_string()]
        }
        ModuleItem::Stmt(Stmt::Decl(d)) => decl_names(d),
        _ => vec![],
    }
}

/// See through `(x)`, `x as T` and `x satisfies T`.
pub(crate) fn unwrap_expr(expr: &Expr) -> &Expr {
    match expr {
        Expr::Paren(p) => unwrap_expr(&p.expr),
        Expr::TsAs(a) => unwrap_expr(&a.expr),
        Expr::TsSatisfies(s) => unwrap_expr(&s.expr),
        other => other,
    }
}

fn is_fn_expr(expr: &Expr) -> bool {
    matches!(unwrap_expr(expr), Expr::Arrow(_) | Expr::Fn(_))
}

fn is_callable(item: &ModuleItem) -> bool {
    let decl_callable = |d: &Decl| match d {
        Decl::Fn(_) => true,
        Decl::Var(v) => {
            v.decls.len() == 1 && v.decls[0].init.as_deref().is_some_and(is_fn_expr)
        }
        _ => false,
    };
    match item {
        ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(e)) => decl_callable(&e.decl),
        ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultDecl(e)) => {
            matches!(e.decl, DefaultDecl::Fn(_))
        }
        ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultExpr(e)) => is_fn_expr(&e.expr),
        ModuleItem::Stmt(Stmt::Decl(d)) => decl_callable(d),
        _ => false,
    }
}

fn is_class(item: &ModuleItem) -> bool {
    matches!(
        item,
        ModuleItem::Stmt(Stmt::Decl(Decl::Class(_)))
            | ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(ExportDecl { decl: Decl::Class(_), .. }))
            | ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultDecl(ExportDefaultDecl {
                decl: DefaultDecl::Class(_),
                ..
            }))
    )
}

/// A component that isn't a plain function.
fn is_wrapped_component(item: &ModuleItem) -> bool {
    fn last_name(expr: &Expr) -> Option<&str> {
        match unwrap_expr(expr) {
            Expr::Ident(i) => Some(i.sym.as_ref()),
            Expr::Member(m) => m.prop.as_ident().map(|p| p.sym.as_ref()),
            _ => None,
        }
    }
    let class = |c: &Class| {
        let base = c.super_class.as_deref().and_then(last_name);
        matches!(base, Some("Component" | "PureComponent"))
    };
    let wrapped = |e: &Expr| {
        matches!(unwrap_expr(e), Expr::Call(CallExpr { callee: Callee::Expr(f), .. })
            if matches!(last_name(f), Some("memo" | "forwardRef")))
    };
    let decl = |d: &Decl| match d {
        Decl::Class(c) => class(&c.class),
        Decl::Var(v) => v.decls.iter().any(|d| d.init.as_deref().is_some_and(wrapped)),
        _ => false,
    };
    match item {
        ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(e)) => decl(&e.decl),
        ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultDecl(e)) => {
            matches!(&e.decl, DefaultDecl::Class(c) if class(&c.class))
        }
        ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultExpr(e)) => wrapped(&e.expr),
        ModuleItem::Stmt(Stmt::Decl(d)) => decl(d),
        _ => false,
    }
}

/// What a call to a function hands back, before anything is awaited.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Returns {
    /// `async`, or declared as `Promise<...>`.
    Promise,
    Value,
    /// `function*`: a stream of values, which one JSON answer can't carry.
    Stream,
}

fn returns(item: &ModuleItem) -> Returns {
    struct TopFn(Returns);
    impl TopFn {
        fn set(&mut self, is_async: bool, is_generator: bool, ty: &Option<Box<TsTypeAnn>>) {
            let promise = ty.as_ref().is_some_and(|t| {
                matches!(t.type_ann.as_ref(), TsType::TsTypeRef(r)
                    if matches!(&r.type_name, TsEntityName::Ident(i) if i.sym.as_ref() == "Promise"))
            });
            self.0 = match (is_generator, is_async || promise) {
                (true, _) => Returns::Stream,
                (_, true) => Returns::Promise,
                _ => Returns::Value,
            };
        }
    }
    impl Visit for TopFn {
        fn visit_function(&mut self, f: &Function) {
            self.set(f.is_async, f.is_generator, &f.return_type);
        }
        fn visit_arrow_expr(&mut self, a: &ArrowExpr) {
            self.set(a.is_async, a.is_generator, &a.return_type);
        }
    }
    let mut v = TopFn(Returns::Value);
    if is_callable(item) {
        item.visit_with(&mut v);
    }
    v.0
}

fn is_type_only(item: &ModuleItem) -> bool {
    let type_decl = |d: &Decl| matches!(d, Decl::TsInterface(_) | Decl::TsTypeAlias(_));
    match item {
        ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(e)) => type_decl(&e.decl),
        ModuleItem::Stmt(Stmt::Decl(d)) => type_decl(d),
        _ => false,
    }
}

/// `declare const x: T`, `declare function f(): T`, `declare global { ... }`.
fn is_ambient(item: &ModuleItem) -> bool {
    let decl = match item {
        ModuleItem::Stmt(Stmt::Decl(d)) => d,
        ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(e)) => &e.decl,
        _ => return false,
    };
    match decl {
        Decl::Var(v) => v.declare,
        Decl::Fn(f) => f.declare,
        Decl::Class(c) => c.declare,
        Decl::TsEnum(e) => e.declare,
        Decl::TsModule(m) => m.declare,
        _ => false,
    }
}

/// Names exported through `export { a, b as c }` or `export default a`.
fn names_exported_elsewhere(module: &Module) -> HashSet<String> {
    let mut names = HashSet::new();
    for item in &module.body {
        match item {
            ModuleItem::ModuleDecl(ModuleDecl::ExportNamed(e)) if e.src.is_none() => {
                for s in &e.specifiers {
                    if let ExportSpecifier::Named(n) = s {
                        if let ModuleExportName::Ident(i) = &n.orig {
                            names.insert(i.sym.to_string());
                        }
                    }
                }
            }
            ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultExpr(e)) => {
                if let Expr::Ident(i) = unwrap_expr(&e.expr) {
                    names.insert(i.sym.to_string());
                }
            }
            _ => {}
        }
    }
    names
}

/// Local names bound by imports of server code, and where each comes from.
fn server_import_names(module: &Module, known: &ServerImports) -> HashMap<String, String> {
    let mut names = HashMap::new();
    for item in &module.body {
        let ModuleItem::ModuleDecl(ModuleDecl::Import(i)) = item else { continue };
        if i.type_only {
            continue;
        }
        let source = str_value(&i.src);
        for s in &i.specifiers {
            let (local, server) = match s {
                ImportSpecifier::Named(n) if n.is_type_only => continue,
                ImportSpecifier::Named(n) => {
                    let name = n.imported.as_ref().map_or(n.local.sym.to_string(), export_name);
                    (&n.local, known.is_server(&source, &name))
                }
                ImportSpecifier::Default(d) => (&d.local, known.is_server(&source, "default")),
                ImportSpecifier::Namespace(n) => (&n.local, known.namespace(&source)),
            };
            if server {
                names.insert(local.sym.to_string(), source.clone());
            }
        }
    }
    names
}

/// Local names bound by imports of functions that call the server.
fn call_import_names(module: &Module, known: &ServerImports) -> HashSet<String> {
    let mut names = HashSet::new();
    for item in &module.body {
        let ModuleItem::ModuleDecl(ModuleDecl::Import(i)) = item else { continue };
        let source = str_value(&i.src);
        for s in &i.specifiers {
            let (local, calls) = match s {
                ImportSpecifier::Named(n) => {
                    let name = n.imported.as_ref().map_or(n.local.sym.to_string(), export_name);
                    (&n.local, known.calls_server(&source, &name))
                }
                ImportSpecifier::Default(d) => (&d.local, known.calls_server(&source, "default")),
                ImportSpecifier::Namespace(n) => (&n.local, known.calls.contains_key(&source)),
            };
            if calls {
                names.insert(local.sym.to_string());
            }
        }
    }
    names
}

// ---------------------------------------------------------------------------
// Public: Classifier
// ---------------------------------------------------------------------------

pub struct Classifier {
    pub declarations: Vec<ClassifiedDecl>,
    /// Splits that would be unsafe or broken. Empty for a good module.
    pub errors: Vec<BoundaryError>,
    /// One entry per `module.body` item, in order.
    pub(crate) items: Vec<ItemInfo>,
}

impl Classifier {
    /// Classifies every named top-level declaration in a module.
    ///
    /// 1. Direct triggers: browser globals, `process`, and anything imported
    ///    from a server-only module.
    /// 2. Server code spreads to its users. A value built from server code
    ///    (`const pool = new pg.Pool()`) is server code, and so is whatever
    ///    reads it. A function that calls a *private* server helper is server
    ///    code too, so the helper never needs an endpoint. It stops at UI code
    ///    (JSX, hooks, browser globals) and at calls to *exported* server
    ///    functions, which are the points where a call crosses the network.
    /// 3. Server functions called from the client side become `BoundaryCrossing`.
    pub fn classify(module: &Module) -> Self {
        Self::classify_with(module, &ServerImports::new(&[]), true)
    }

    /// `boundary`: the file is a `.blazefw` one, so calls can cross to the
    /// server. In an ordinary file nothing can, and whatever uses server code
    /// is server code.
    pub(crate) fn classify_with(module: &Module, known: &ServerImports, boundary: bool) -> Self {
        GLOBALS.set(&Globals::new(), || {
            let unresolved = Mark::new();
            let top_level = Mark::new();
            let mut module = module.clone();
            // `declare const process: any` describes a global. The resolver would
            // take it for a variable of this file and hide the global from us.
            for item in module.body.iter_mut().filter(|i| is_ambient(i)) {
                *item = ModuleItem::Stmt(Stmt::Empty(EmptyStmt { span: item.span() }));
            }
            module.visit_mut_with(&mut resolver(unresolved, top_level, true));
            Self::classify_resolved(
                &module,
                SyntaxContext::empty().apply_mark(unresolved),
                SyntaxContext::empty().apply_mark(top_level),
                known,
                boundary,
            )
        })
    }

    fn classify_resolved(
        module: &Module,
        globals: SyntaxContext,
        top: SyntaxContext,
        known: &ServerImports,
        may_cross: bool,
    ) -> Self {
        let server_imports = server_import_names(module, known);
        let exported_elsewhere = names_exported_elsewhere(module);

        // Pass 1 — what each item does by itself
        let mut items: Vec<ItemInfo> = module
            .body
            .iter()
            .map(|item| {
                let names = module_item_names(item);
                let mut usage = UsageCollector::new(top);
                let mut cap = CapabilityScanner::for_globals(globals);
                let mut sec = SecretScanner::for_globals(globals, known.sources());
                let is_import = matches!(item, ModuleItem::ModuleDecl(ModuleDecl::Import(_)));
                if !is_import && !is_type_only(item) {
                    item.visit_with(&mut usage);
                    item.visit_with(&mut cap);
                    item.visit_with(&mut sec);
                }
                for n in &names {
                    usage.refs.remove(n);
                }
                let callable = is_callable(item);
                let capitalised = names.first().is_some_and(|n| {
                    n == "default" || n.starts_with(|c: char| c.is_ascii_uppercase())
                });
                // An async lower-case function holding JSX is server code that
                // passes markup on (an email, say), not something React renders.
                let returns = returns(item);
                let component =
                    callable && usage.jsx && (capitalised || returns != Returns::Promise);
                let ui = usage.hook || component || (usage.jsx && !callable);
                let mut via: Vec<String> = usage
                    .refs
                    .iter()
                    .filter_map(|r| Some(format!("`{r}` from \"{}\"", server_imports.get(r)?)))
                    .collect();
                via.sort();
                ItemInfo {
                    kind: None,
                    callable,
                    exported: matches!(
                        item,
                        ModuleItem::ModuleDecl(
                            ModuleDecl::ExportDecl(_)
                                | ModuleDecl::ExportDefaultDecl(_)
                                | ModuleDecl::ExportDefaultExpr(_)
                        )
                    ) || names.iter().any(|n| exported_elsewhere.contains(n)),
                    server: sec.is_server_only() || !via.is_empty(),
                    via,
                    client: cap.is_client(),
                    is_import,
                    span: item.span(),
                    refs: usage.refs,
                    writes: usage.writes,
                    names,
                    ui,
                    hook: usage.hook,
                    component,
                    wrapped_component: usage.jsx && is_wrapped_component(item),
                    returns,
                    class: is_class(item),
                }
            })
            .collect();

        let index: HashMap<String, usize> = items
            .iter()
            .enumerate()
            .filter(|(_, i)| !i.is_import)
            .flat_map(|(n, i)| i.names.iter().map(move |name| (name.clone(), n)))
            .collect();

        let mut errors = vec![];
        for item in items.iter().filter(|i| i.server && (i.client || i.hook)) {
            errors.push(BoundaryError {
                message: format!(
                    "{} uses both browser and server APIs{}. Move the server part into its own exported async function and call that.",
                    describe(item),
                    item.via()
                ),
                span: item.span,
            });
        }

        for (item, info) in module.body.iter().zip(&items).filter(|_| may_cross) {
            let ModuleItem::ModuleDecl(ModuleDecl::ExportAll(e)) = item else { continue };
            let source = str_value(&e.src);
            if !e.type_only && known.namespace(&source) && !known.all(&source) {
                errors.push(BoundaryError {
                    message: format!(
                        "`export * from \"{source}\"` passes on server code. Export the names the browser needs one by one."
                    ),
                    span: info.span,
                });
            }
        }

        // Nothing renders on the server yet, so a page could never show it.
        for item in items
            .iter()
            .filter(|i| may_cross && i.server && i.exported && (i.component || i.wrapped_component))
        {
            if !(item.client || item.hook) {
                errors.push(BoundaryError {
                    message: format!(
                        "component {} uses server code directly{}, and components run in the browser. Move that into an exported async function and call it from the component.",
                        describe(item),
                        item.via()
                    ),
                    span: item.span,
                });
            }
        }

        // Pass 2 — spread server code to its users until nothing changes
        loop {
            // `let pool; pool = new Pool(SECRET)`: what server code puts into a
            // value makes that value server code.
            let filled: HashSet<&str> = items
                .iter()
                .filter(|i| i.server)
                .flat_map(|i| i.writes.iter().map(String::as_str))
                .collect();
            let newly_server: Vec<usize> = (0..items.len())
                .filter(|&i| {
                    let item = &items[i];
                    if !item.server
                        && !item.callable
                        && !item.is_import
                        && item.names.iter().any(|n| filled.contains(n.as_str()))
                    {
                        return true;
                    }
                    !item.server
                        && !item.is_import
                        && (!may_cross || (!item.client && !item.ui))
                        && !is_reexport(&module.body[i])
                        && item.refs.iter().filter_map(|r| index.get(r)).any(|&dep| {
                            let dep = &items[dep];
                            // A plain value may hold a server function: `{ save: saveDraft }`.
                            let may_call = item.callable || item.class || item.names.is_empty();
                            dep.server
                                && (!may_cross || !dep.callable || (may_call && !dep.exported))
                        })
                })
                .collect();
            if newly_server.is_empty() {
                break;
            }
            for i in newly_server {
                items[i].server = true;
            }
        }

        // Pass 3 — client code calling server code
        let mut boundary: HashSet<usize> = HashSet::new();
        for (i, item) in items.iter().enumerate() {
            if item.server || item.is_import || is_reexport(&module.body[i]) {
                continue;
            }
            for r in &item.refs {
                let Some(&dep_index) = index.get(r) else { continue };
                let dep = &items[dep_index];
                if !dep.server {
                    continue;
                }
                if dep.callable && !dep.component {
                    boundary.insert(dep_index);
                } else if dep.component && dep.exported {
                    // Already reported, with or without a user in this file.
                } else if dep.component {
                    errors.push(BoundaryError {
                        message: format!(
                            "component `{r}` reads server data while rendering, and {} renders it in the browser. Load the data in an exported async function and call that from the component.",
                            describe(item)
                        ),
                        span: dep.span,
                    });
                } else {
                    errors.push(BoundaryError {
                        message: format!(
                            "`{r}` is a server-only value, and {} uses it in the browser. Return what the browser needs from an exported async function.",
                            describe(item)
                        ),
                        span: item.span,
                    });
                }
            }
        }

        if may_cross {
            errors.extend(skippable_checks(module, &items, top, call_import_names(module, known)));
        }

        // In the browser every server function returns a promise. TypeScript sees
        // the function as written, so it has to say so there too.
        for (i, item) in items.iter().enumerate().filter(|_| may_cross) {
            let called = item.exported || boundary.contains(&i);
            if !(item.server && item.callable && called) || item.component || item.client || item.hook {
                continue;
            }
            let problem = match item.returns {
                Returns::Promise => continue,
                Returns::Value => "is a server function, so the browser gets a promise from it. Make it `async`",
                Returns::Stream => "is a generator, and a call to the server brings back one value. Return a list",
            };
            let way_out = if item.exported { ", or don't export it if only the server uses it" } else { "" };
            // `export const api = { list: () => query() }`: the object is what
            // goes to the browser, and `query` only came along.
            let brought_by = items.iter().enumerate().find(|(n, user)| {
                !item.exported
                    && user.exported
                    && !(user.server || user.callable || user.ui || user.client)
                    && !is_reexport(&module.body[*n])
                    && item.names.iter().any(|name| user.refs.contains(name))
            });
            errors.push(match brought_by {
                Some((_, user)) => BoundaryError {
                    message: format!(
                        "{} goes to the browser and uses {}, which is server code. Only exported functions can stay on the server: export each function in {} by itself, as `export async function`.",
                        describe(user), describe(item), describe(user)
                    ),
                    span: user.span,
                },
                None => BoundaryError {
                    message: format!("{} {problem}{way_out}.", describe(item)),
                    span: item.span,
                },
            });
        }

        for (i, item) in items.iter_mut().enumerate() {
            if item.names.is_empty() || item.is_import {
                continue;
            }
            item.kind = Some(match (item.client, item.server) {
                (true, true) => DeclKind::Mixed,
                (true, false) => DeclKind::ClientOnly,
                (false, true) if boundary.contains(&i) => DeclKind::BoundaryCrossing,
                (false, true) => DeclKind::ServerOnly,
                (false, false) => DeclKind::Shared,
            });
        }

        let declarations = items
            .iter()
            .filter_map(|i| i.kind.as_ref().map(|k| (i, k)))
            .flat_map(|(i, k)| {
                i.names
                    .iter()
                    .map(move |name| ClassifiedDecl { name: name.clone(), kind: k.clone() })
            })
            .collect();

        errors.sort_by_key(|e| e.span.lo);
        Self { declarations, errors, items }
    }

    /// Exported async functions that go to the browser as they are. Someone may
    /// have taken them for server functions.
    pub(crate) fn browser_functions(&self) -> Vec<String> {
        let mut names: Vec<String> = self
            .items
            .iter()
            .filter(|i| {
                i.exported && i.callable && i.returns == Returns::Promise
                    && !(i.server || i.client || i.ui || i.component)
            })
            .map(|i| i.names[0].clone())
            // The other signatures of an overloaded server function.
            .filter(|name| !self.items.iter().any(|i| i.server && i.names.contains(name)))
            .collect();
        names.dedup();
        names
    }

    /// Exported names that lead to a server function, for the files that import
    /// this one.
    pub(crate) fn server_calls(&self, module: &Module, known: &ServerImports) -> Vec<String> {
        let mut all = ServerImports {
            known: known.known.clone(),
            browser: known.browser.clone(),
            calls: HashMap::new(),
        };
        all.known.extend(known.calls.clone());
        self.server_exports(module, &all)
    }

    /// Exported names that are server code. `*` when a package's `export *`
    /// makes the list unknowable.
    pub(crate) fn server_exports(&self, module: &Module, known: &ServerImports) -> Vec<String> {
        let local_imports = server_import_names(module, known);
        let is_local_server = |name: &str| {
            local_imports.contains_key(name)
                || self.items.iter().any(|i| i.server && i.names.iter().any(|n| n == name))
        };
        let mut out = vec![];
        for (item, info) in module.body.iter().zip(&self.items) {
            match item {
                ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(_)) if info.server => {
                    out.extend(info.names.iter().cloned());
                }
                ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultDecl(_)) if info.server => {
                    out.push("default".into());
                }
                ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultExpr(e)) => {
                    let forwarded = matches!(unwrap_expr(&e.expr), Expr::Ident(i) if is_local_server(i.sym.as_ref()));
                    if info.server || forwarded {
                        out.push("default".into());
                    }
                }
                ModuleItem::ModuleDecl(ModuleDecl::ExportNamed(e)) if !e.type_only => {
                    let source = e.src.as_ref().map(|s| str_value(s));
                    for s in &e.specifiers {
                        match s {
                            ExportSpecifier::Named(n) if !n.is_type_only => {
                                let orig = export_name(&n.orig);
                                let server = match &source {
                                    Some(src) => known.is_server(src, &orig),
                                    None => is_local_server(&orig),
                                };
                                if server {
                                    out.push(n.exported.as_ref().map_or(orig, export_name));
                                }
                            }
                            ExportSpecifier::Namespace(n)
                                if source.as_ref().is_some_and(|src| known.namespace(src)) =>
                            {
                                out.push(export_name(&n.name));
                            }
                            _ => {}
                        }
                    }
                }
                ModuleItem::ModuleDecl(ModuleDecl::ExportAll(e)) if !e.type_only => {
                    let source = str_value(&e.src);
                    if known.all(&source) {
                        out.push("*".into());
                    } else if let Some(Some(names)) = known.known.get(&source) {
                        out.extend(names.iter().filter(|n| *n != "default").cloned());
                    }
                }
                _ => {}
            }
        }
        out.sort();
        out.dedup();
        out
    }

    pub fn names_of_kind(&self, kind: &DeclKind) -> HashSet<&str> {
        self.declarations
            .iter()
            .filter(|d| &d.kind == kind)
            .map(|d| d.name.as_str())
            .collect()
    }
}

/// Functions that run in the browser and let one server call decide about the next.
fn skippable_checks(
    module: &Module,
    items: &[ItemInfo],
    top: SyntaxContext,
    mut server: HashSet<String>,
) -> Vec<BoundaryError> {
    for item in items.iter().filter(|i| i.server && i.callable && !i.component) {
        server.extend(item.names.iter().cloned());
    }
    let none = HashSet::new();
    let calls = Calls { top, server: &server, guards: &none };
    let in_browser = |i: &ItemInfo| i.callable && !i.server;
    let guards: HashSet<String> = module
        .body
        .iter()
        .zip(items)
        .filter(|(item, info)| in_browser(info) && is_guard(item, &calls))
        .flat_map(|(_, info)| info.names.iter().cloned())
        .collect();
    let calls = Calls { top, server: &server, guards: &guards };
    module
        .body
        .iter()
        .zip(items)
        // UI code asks and decides all the time, and looks like browser code.
        .filter(|(_, i)| in_browser(i) && i.exported && !(i.client || i.ui || i.component))
        .filter(|(_, i)| i.returns == Returns::Promise)
        .filter_map(|(item, info)| {
            let next = guarded_call(item, &calls)?;
            Some(BoundaryError {
                message: format!(
                    "{} runs in the browser, because all it does is call server functions. If it checks something before it calls `{next}`, a visitor can skip that and call `{next}` directly. Put the check in `{next}`, or in `before` in blazefw.server.ts. If it isn't a check, move {} to a file without .blazefw in its name.",
                    describe(info),
                    describe(info),
                ),
                span: info.span,
            })
        })
        .collect()
}

/// `export { a }` / `export default a`: forwards a name, uses nothing itself.
pub(crate) fn is_reexport(item: &ModuleItem) -> bool {
    match item {
        ModuleItem::ModuleDecl(ModuleDecl::ExportNamed(_) | ModuleDecl::ExportAll(_)) => true,
        ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultExpr(e)) => {
            matches!(unwrap_expr(&e.expr), Expr::Ident(_))
        }
        _ => false,
    }
}

fn describe(item: &ItemInfo) -> String {
    match item.names.first().map(String::as_str) {
        Some("default") => "the default export".to_string(),
        Some(name) => format!("`{name}`"),
        None => "a top-level statement".to_string(),
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use swc_core::common::{FileName, SourceMap, sync::Lrc};
    use swc_core::ecma::parser::{lexer::Lexer, Parser, StringInput, Syntax};

    fn parse(src: &str) -> Module {
        let cm: Lrc<SourceMap> = Default::default();
        let fm = cm.new_source_file(FileName::Anon.into(), src.to_string());
        let lexer = Lexer::new(
            Syntax::Es(Default::default()),
            Default::default(),
            StringInput::from(&*fm),
            None,
        );
        Parser::new_from(lexer).parse_module().expect("parse failed")
    }

    fn kind_of(c: &Classifier, name: &str) -> Option<DeclKind> {
        c.declarations.iter().find(|d| d.name == name).map(|d| d.kind.clone())
    }

    #[test]
    fn classifies_server_only() {
        let m = parse("export function getUser() { return process.env.DB_URL; }");
        assert_eq!(kind_of(&Classifier::classify(&m), "getUser"), Some(DeclKind::ServerOnly));
    }

    #[test]
    fn classifies_client_only() {
        let m = parse("export function track() { window.analytics.track('view'); }");
        assert_eq!(kind_of(&Classifier::classify(&m), "track"), Some(DeclKind::ClientOnly));
    }

    #[test]
    fn classifies_shared() {
        let m = parse("export function add(a, b) { return a + b; }");
        assert_eq!(kind_of(&Classifier::classify(&m), "add"), Some(DeclKind::Shared));
    }

    #[test]
    fn classifies_mixed() {
        let m = parse("export function bad() { window.x = process.env.SECRET; }");
        assert_eq!(kind_of(&Classifier::classify(&m), "bad"), Some(DeclKind::Mixed));
    }

    #[test]
    fn detects_boundary_crossing() {
        let src = r#"
            export function getData() { return process.env.DB_URL; }
            export function UserCard() { window.loaded = true; getData(); }
        "#;
        let m = parse(src);
        let c = Classifier::classify(&m);
        assert_eq!(kind_of(&c, "getData"), Some(DeclKind::BoundaryCrossing));
        assert_eq!(kind_of(&c, "UserCard"), Some(DeclKind::ClientOnly));
    }
}
