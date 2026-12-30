//! Finds code that calls out and doesn't say from which side.
//!
//! ```ts
//! const KEY = 'live_abc';
//! export async function refund(id: number) {
//!   return fetch('https://pay.example/refund/' + id, { headers: { authorization: KEY } });
//! }
//! ```
//!
//! `fetch` works in browsers and on servers, so nothing here shows that it was
//! meant for the server, and the key would be public. Looking for the key itself
//! is guesswork: a webhook's whole address is one. So what counts is where a
//! call goes (`address.rs`):
//!
//! - to the site's own address (`/api/x`): fine, a server can't even do that
//! - wherever the caller says (`(url) => fetch(url)`): fine, and whoever calls
//!   it is looked at instead
//! - anywhere else: it has to say where it runs, and `window.fetch` says it
//!
//! In the first two, a key written into the headers still counts.

use std::collections::HashMap;
use serde::{Deserialize, Serialize};
use swc_core::common::{Span, Spanned, SyntaxContext};
use swc_core::ecma::ast::*;
use swc_core::ecma::visit::{Visit, VisitWith};

use super::address::{see_through, Address, Scope};
use super::classifier::{describe, export_name, is_reexport, ItemInfo, ServerImports};
use crate::secret_scanner::{literal_specifier, static_prop, str_value};

/// Works on both sides and leaves the page. (`XMLHttpRequest` and `EventSource`
/// only exist in browsers, so they say where they run.)
const NETWORK: &[&str] = &["fetch", "WebSocket"];
const GLOBAL: &[&str] = &["globalThis", "global"];

/// How code calls out, from harmless to not.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "how", rename_all = "lowercase")]
pub enum Outside {
    /// Doesn't call out: a constant that holds an address of the site's own.
    Address,
    /// The site's own address only.
    Own,
    /// Wherever its caller says.
    Given,
    /// Through a package that does it: `openai`, `axios`.
    Package { package: String },
    Fetch,
}

impl Outside {
    fn rank(&self) -> u8 {
        match self {
            Outside::Address => 0,
            Outside::Own => 1,
            Outside::Given => 2,
            Outside::Package { .. } => 3,
            Outside::Fetch => 4,
        }
    }

    pub(crate) fn worst(all: impl IntoIterator<Item = Outside>) -> Option<Outside> {
        all.into_iter().max_by_key(Outside::rank)
    }
}

/// What one top-level item does.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Reach {
    pub outside: Outside,
    /// Set where the message belongs: the code that makes the call, and not
    /// everything that uses it.
    pub report: Option<Report>,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Report {
    pub span: Span,
    /// What makes the call, when it isn't this code itself.
    from: Option<String>,
    api: &'static str,
    /// For `export { pay } from './pay'`: the name, and the file.
    passes_on: Option<(String, String)>,
}

pub(crate) enum Import {
    Name { source: String, name: String },
    Namespace { source: String },
}

impl Import {
    pub(crate) fn outside(&self, known: &ServerImports) -> Option<Outside> {
        match self {
            Import::Name { source, name } => known.outside(source, name),
            Import::Namespace { source } => known.outside_any(source),
        }
    }

    pub(super) fn source(&self) -> &str {
        let (Import::Name { source, .. } | Import::Namespace { source }) = self;
        source
    }
}

/// The module, and what is known about it so far.
pub(super) struct Finder<'a> {
    pub module: &'a Module,
    pub items: &'a [ItemInfo],
    pub known: &'a ServerImports,
    pub top: SyntaxContext,
    pub globals: SyntaxContext,
    pub index: HashMap<&'a str, usize>,
    pub imports: HashMap<String, Import>,
    /// Which items fill a name: `pay.refund = ...`.
    pub writers: HashMap<&'a str, Vec<usize>>,
    done: Vec<Option<Reach>>,
}

/// One entry per item. `None`: it doesn't call out, or it is plain which side
/// it runs on (server code, browser code, a component).
pub(crate) fn find(
    module: &Module,
    items: &[ItemInfo],
    known: &ServerImports,
    top: SyntaxContext,
    globals: SyntaxContext,
) -> Vec<Option<Reach>> {
    let index = items
        .iter()
        .enumerate()
        .filter(|(_, i)| !i.is_import)
        .flat_map(|(n, i)| i.names.iter().map(move |name| (name.as_str(), n)))
        .collect();
    let mut writers: HashMap<&str, Vec<usize>> = HashMap::new();
    for (n, item) in items.iter().enumerate() {
        for name in &item.writes {
            writers.entry(name).or_default().push(n);
        }
    }
    let done = vec![None; items.len()];
    let mut finder =
        Finder { module, items, known, top, globals, index, imports: imports(module), writers, done };

    // What an item uses first, so that one round is nearly always enough. Items
    // that use each other in a circle take another.
    let order = finder.order();
    for _ in 0..=items.len() {
        let mut changed = false;
        for &i in &order {
            let reach = finder.work_out(i);
            changed |= reach != finder.done[i];
            finder.done[i] = reach;
        }
        if !changed {
            break;
        }
    }
    // For the files that import it: `export const API = '/api'`.
    (0..items.len())
        .map(|i| {
            finder.done[i].clone().or_else(|| {
                let info = &items[i];
                let harmless = info.exported && !(info.server || info.client || info.page);
                (harmless && Scope::new(&finder, &module.body[i]).is_own_address())
                    .then_some(Reach { outside: Outside::Address, report: None })
            })
        })
        .collect()
}

pub(crate) fn imports(module: &Module) -> HashMap<String, Import> {
    let mut out = HashMap::new();
    for item in &module.body {
        let ModuleItem::ModuleDecl(ModuleDecl::Import(i)) = item else { continue };
        if i.type_only {
            continue;
        }
        let source = str_value(&i.src);
        for s in &i.specifiers {
            let (local, import) = match s {
                ImportSpecifier::Named(n) if n.is_type_only => continue,
                ImportSpecifier::Named(n) => {
                    let name = n.imported.as_ref().map_or(n.local.sym.to_string(), export_name);
                    (&n.local, Import::Name { source: source.clone(), name })
                }
                ImportSpecifier::Default(d) => {
                    (&d.local, Import::Name { source: source.clone(), name: "default".into() })
                }
                ImportSpecifier::Namespace(n) => {
                    (&n.local, Import::Namespace { source: source.clone() })
                }
            };
            out.insert(local.sym.to_string(), import);
        }
    }
    out
}

/// One place that calls out.
struct Use {
    outside: Outside,
    span: Span,
    /// The item of this file it goes through.
    item: Option<usize>,
    /// What it goes through: `getJson`, or `pay` from "./pay".
    from: Option<String>,
    api: &'static str,
    address: Address,
    /// The package itself (`axios.get(...)`), and not something made with it.
    is_package: bool,
    /// Inside a function, so it runs for whoever calls that.
    in_function: bool,
}

impl<'a> Finder<'a> {
    fn order(&self) -> Vec<usize> {
        let uses = |i: usize| -> Vec<usize> {
            let info = &self.items[i];
            let filled_by = info.names.iter().filter_map(|n| self.writers.get(n.as_str())).flatten();
            info.refs.iter().filter_map(|r| self.index.get(r.as_str())).chain(filled_by).copied().collect()
        };
        let mut order = vec![];
        let mut seen = vec![false; self.items.len()];
        for start in 0..self.items.len() {
            let mut stack = vec![(start, false)];
            while let Some((i, leave)) = stack.pop() {
                if leave {
                    order.push(i);
                } else if !std::mem::replace(&mut seen[i], true) {
                    stack.push((i, true));
                    stack.extend(uses(i).into_iter().map(|n| (n, false)));
                }
            }
        }
        order
    }

    /// `export { pay } from './pay'`: only passes a name on, but it does put that
    /// function next to the server functions of this file.
    fn reexport(&self, item: &ModuleItem) -> Option<Reach> {
        let found = |name: String, import: &Import, span: Span| {
            let source = import.source();
            let outside = import.outside(self.known)?;
            let own_package = matches!(&outside, Outside::Package { package } if is_from(source, package));
            if outside.rank() < 3 || own_package {
                return None;
            }
            let passes_on = Some((name, source.to_string()));
            let report = Report { span, from: None, api: "fetch", passes_on };
            Some(Reach { outside, report: Some(report) })
        };
        let ModuleItem::ModuleDecl(decl) = item else { return None };
        match decl {
            ModuleDecl::ExportNamed(e) if !e.type_only => e.specifiers.iter().find_map(|s| {
                let ExportSpecifier::Named(n) = s else { return None };
                if n.is_type_only {
                    return None;
                }
                let name = export_name(&n.orig);
                let shown = n.exported.as_ref().map_or(name.clone(), export_name);
                match e.src.as_ref().map(|s| str_value(s)) {
                    Some(source) => found(shown, &Import::Name { source, name }, n.span),
                    None => found(shown, self.imports.get(&name)?, n.span),
                }
            }),
            ModuleDecl::ExportAll(e) if !e.type_only => {
                let source = str_value(&e.src);
                let name = self.known.outside_of(&source).find_map(|(names, how)| {
                    names.as_ref().filter(|_| how.rank() >= 3)?.iter().min().cloned()
                })?;
                found(name.clone(), &Import::Name { source, name }, e.span)
            }
            ModuleDecl::ExportDefaultExpr(e) => {
                let Expr::Ident(i) = see_through(&e.expr) else { return None };
                found(i.sym.to_string(), self.imports.get(i.sym.as_ref())?, e.span)
            }
            _ => None,
        }
    }

    fn work_out(&self, i: usize) -> Option<Reach> {
        let info = &self.items[i];
        let item = &self.module.body[i];
        if is_reexport(item) {
            return self.reexport(item);
        }
        if info.server || info.client || info.page || info.is_import {
            return None;
        }
        let scope = Scope::new(self, item);
        let mut uses = Uses { finder: self, scope: &scope, found: vec![], in_function: info.callable };
        item.visit_with(&mut uses);
        let uses = uses.found;
        let report = |u: &Use| {
            Some(Report { span: u.span, from: u.from.clone(), api: u.api, passes_on: None })
        };
        // `pay.refund = async () => fetch(...)` below `const pay = {}`.
        let filled = info
            .names
            .iter()
            .filter_map(|n| self.writers.get(n.as_str()))
            .flatten()
            .filter(|&&n| n != i)
            .filter_map(|&n| Some(self.done[n].as_ref()?.outside.clone()));
        let worst = Outside::worst(uses.iter().map(|u| u.outside.clone()).chain(filled))?;

        let foreign = uses.iter().find(|u| match u.outside {
            // Code that uses a reported function isn't reported again.
            Outside::Fetch => u.item.is_none(),
            Outside::Given => u.address == Address::Foreign,
            _ => false,
        });
        let has_key = || scope.holds_key(item);
        if let Some(u) = foreign {
            return Some(Reach { outside: Outside::Fetch, report: report(u) });
        }
        if worst.rank() < 3 {
            if let (Some(u), true) = (uses.first(), has_key()) {
                return Some(Reach { outside: Outside::Fetch, report: report(u) });
            }
            let given = uses.iter().any(|u| u.address == Address::Given);
            let outside = if given { Outside::Given } else { Outside::Own };
            return Some(Reach { outside, report: None });
        }
        if !matches!(worst, Outside::Package { .. }) {
            return Some(Reach { outside: worst, report: None });
        }
        // A client (`const api = createApi()`) counts once a function uses it, or
        // when a key is written into it.
        let package = uses.iter().find(|u| {
            let reported = |n: usize| self.done[n].as_ref().is_some_and(|r| r.report.is_some());
            matches!(u.outside, Outside::Package { .. }) && u.item.is_none_or(|n| !reported(n))
        });
        let package = package.filter(|u| u.in_function || uses.iter().any(|u| u.in_function) || has_key());
        Some(Reach { outside: worst, report: package.and_then(report) })
    }

    pub(super) fn calls_out(&self, i: usize) -> bool {
        self.done[i].is_some()
    }

    fn is_global(&self, i: &Ident, names: &[&str]) -> bool {
        i.ctxt == self.globals && names.contains(&i.sym.as_ref())
    }

    /// How `expr` calls out when it is called or handed on: `fetch`,
    /// `globalThis.fetch`, `pay`, `api.pay`.
    fn target(&self, scope: &Scope, expr: &Expr) -> Option<Use> {
        let hit = |outside: Outside, item: Option<usize>, from: Option<String>| Use {
            address: if outside == Outside::Own { Address::Own } else { Address::Given },
            outside,
            span: expr.span(),
            item,
            from,
            api: "fetch",
            is_package: false,
            in_function: false,
        };
        match see_through(expr) {
            // On its own `fetch` goes wherever it is told.
            Expr::Ident(i) if self.is_global(i, NETWORK) => {
                Some(Use { api: network_api(&i.sym), ..hit(Outside::Given, None, None) })
            }
            Expr::Ident(i) if self.is_global(i, GLOBAL) => Some(hit(Outside::Given, None, None)),
            Expr::Ident(i) if i.ctxt == self.top => {
                let name = i.sym.as_ref();
                if let Some(&n) = self.index.get(name) {
                    let outside = self.done[n].as_ref()?.outside.clone();
                    return Some(hit(outside, Some(n), Some(format!("`{name}`"))));
                }
                let import = self.imports.get(name)?;
                self.imported(import.outside(self.known)?, name, import.source(), hit)
            }
            // `const f = fetch; f(url)`
            Expr::Ident(i) => {
                let value = scope.only_value(i)?;
                Some(Use { span: expr.span(), ..self.target(scope, value)? })
            }
            Expr::Member(m) => {
                let mut obj = see_through(&m.obj);
                if let Expr::Ident(i) = obj {
                    obj = scope.only_value(i).map_or(obj, see_through);
                }
                let Expr::Ident(obj) = obj else { return None };
                let prop = static_prop(&m.prop);
                if self.is_global(obj, GLOBAL) {
                    let api = prop.as_deref().map_or("fetch", network_api);
                    let network = prop.is_none_or(|p| NETWORK.contains(&p.as_str()));
                    return network.then(|| Use { api, ..hit(Outside::Given, None, None) });
                }
                match (self.imports.get(obj.sym.as_ref()), prop) {
                    (Some(Import::Namespace { source }), Some(prop)) if obj.ctxt == self.top => {
                        let outside = self.known.outside(source, &prop)?;
                        self.imported(outside, &format!("{}.{prop}", obj.sym), source, hit)
                    }
                    _ => None,
                }
            }
            _ => None,
        }
    }

    fn imported(
        &self,
        outside: Outside,
        name: &str,
        source: &str,
        hit: impl Fn(Outside, Option<usize>, Option<String>) -> Use,
    ) -> Option<Use> {
        let is_package = matches!(&outside, Outside::Package { package } if is_from(source, package));
        let from = Some(format!("`{name}` from \"{source}\""));
        (outside != Outside::Address).then(|| Use { is_package, ..hit(outside, None, from) })
    }

    /// `globalThis.cache`, `WebSocket.OPEN`, or `utils.format` next to
    /// `utils.pay`: a harmless part of something that also calls out. (`target`
    /// has seen the others.)
    fn is_other_member(&self, scope: &Scope, m: &MemberExpr) -> bool {
        let Expr::Ident(obj) = see_through(&m.obj) else { return false };
        let whole = self.is_global(obj, GLOBAL)
            || self.is_global(obj, &["WebSocket"])
            || (obj.ctxt == self.top
                && matches!(self.imports.get(obj.sym.as_ref()), Some(Import::Namespace { .. })));
        whole && static_prop(&m.prop).is_some() && self.target(scope, &Expr::Member(m.clone())).is_none()
    }
}

fn network_api(name: &str) -> &'static str {
    NETWORK.iter().find(|n| **n == name).unwrap_or(&"fetch")
}

/// Is `source` this package, or a part of it?
fn is_from(source: &str, package: &str) -> bool {
    source.strip_prefix(package).is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

struct Uses<'a, 'b> {
    finder: &'a Finder<'b>,
    scope: &'a Scope<'a>,
    found: Vec<Use>,
    in_function: bool,
}

impl Uses<'_, '_> {
    fn push(&mut self, found: Use) {
        self.found.push(Use { in_function: self.in_function, ..found });
    }

    /// Returns whether `callee` calls out, so that it isn't looked at twice.
    fn call(&mut self, callee: &Expr, args: &[ExprOrSpread]) -> bool {
        // `api.get('/x')`, where `api` is an object of this file or another. Of
        // `f.call(null, url)` the first argument isn't the address.
        let mut args = args;
        let target = self.finder.target(self.scope, callee).or_else(|| match see_through(callee) {
            Expr::Member(m) if !self.finder.is_other_member(self.scope, m) => {
                let method = static_prop(&m.prop);
                if matches!(method.as_deref(), Some("call" | "apply" | "bind")) {
                    args = args.get(1..).unwrap_or(&[]);
                }
                self.finder.target(self.scope, &m.obj)
            }
            _ => None,
        });
        let Some(mut target) = target else { return false };
        match &target.outside {
            Outside::Given if target.from.is_none() => target.address = self.scope.first_address(args),
            Outside::Given => target.address = self.scope.any_address(args),
            Outside::Package { .. } if target.is_package => {
                if self.scope.package_goes_home(callee, args) {
                    (target.outside, target.address) = (Outside::Own, Address::Own);
                }
            }
            _ => {}
        }
        self.push(target);
        true
    }

    fn function(&mut self, f: &impl VisitWith<Self>) {
        let outer = std::mem::replace(&mut self.in_function, true);
        f.visit_children_with(self);
        self.in_function = outer;
    }
}

impl Visit for Uses<'_, '_> {
    fn visit_ts_type(&mut self, _: &TsType) {}
    fn visit_ts_type_ann(&mut self, _: &TsTypeAnn) {}

    fn visit_function(&mut self, f: &Function) {
        self.function(f);
    }
    fn visit_arrow_expr(&mut self, f: &ArrowExpr) {
        self.function(f);
    }

    fn visit_unary_expr(&mut self, e: &UnaryExpr) {
        if e.op == UnaryOp::TypeOf && matches!(e.arg.as_ref(), Expr::Ident(_)) {
            return;
        }
        e.visit_children_with(self);
    }

    fn visit_call_expr(&mut self, call: &CallExpr) {
        let loads = match &call.callee {
            Callee::Import(_) => true,
            Callee::Expr(e) => matches!(e.as_ref(), Expr::Ident(i) if i.sym.as_ref() == "require"),
            _ => false,
        };
        if let (true, Some(source)) = (loads, call.args.first().and_then(|a| literal_specifier(&a.expr))) {
            let outside = self.finder.known.outside_any(&source).filter(|o| o.rank() > 0);
            if let Some(outside) = outside {
                self.push(Use {
                    address: if outside == Outside::Own { Address::Own } else { Address::Given },
                    outside,
                    span: call.span,
                    item: None,
                    from: Some(format!("\"{source}\"")),
                    api: "fetch",
                    is_package: false,
                    in_function: false,
                });
            }
        }
        if let Callee::Expr(callee) = &call.callee {
            if self.call(callee, &call.args) {
                return call.args.visit_with(self);
            }
        }
        call.visit_children_with(self);
    }

    fn visit_opt_call(&mut self, call: &OptCall) {
        if self.call(&call.callee, &call.args) {
            return call.args.visit_with(self);
        }
        call.visit_children_with(self);
    }

    fn visit_new_expr(&mut self, new: &NewExpr) {
        if self.call(&new.callee, new.args.as_deref().unwrap_or(&[])) {
            return new.args.visit_with(self);
        }
        new.visit_children_with(self);
    }

    fn visit_var_declarator(&mut self, d: &VarDeclarator) {
        // `const f = fetch` inside a function: `f(url)` is looked at instead.
        let alias = d.name.as_ident().is_some_and(|i| self.scope.only_value(&i.id).is_some())
            && d.init.as_ref().is_some_and(|e| matches!(see_through(e), Expr::Ident(_)));
        if !alias {
            d.visit_children_with(self);
        }
    }

    fn visit_expr(&mut self, expr: &Expr) {
        if let Expr::Ident(_) | Expr::Member(_) = expr {
            if let Some(mut target) = self.finder.target(self.scope, expr) {
                // Handed on: `urls.map(fetch)`, `createClient({ fetch })`.
                if target.outside == Outside::Given && target.from.is_none() {
                    target.address = self.scope.loose_address();
                }
                return self.push(target);
            }
        }
        expr.visit_children_with(self);
    }

    fn visit_member_expr(&mut self, m: &MemberExpr) {
        if !self.finder.is_other_member(self.scope, m) {
            m.visit_children_with(self);
        }
    }

    fn visit_prop(&mut self, prop: &Prop) {
        // `{ fetch }`
        if let Prop::Shorthand(i) = prop {
            return self.visit_expr(&Expr::Ident(i.clone()));
        }
        prop.visit_children_with(self);
    }
}

// ---------------------------------------------------------------------------
// What to say about it
// ---------------------------------------------------------------------------

pub(crate) fn message(info: &ItemInfo, reach: &Reach, report: &Report, server_uses_it: bool) -> String {
    const UNCLEAR: &str = "works in the browser and on the server. BlazeFW can't tell which you mean, and in the browser everything in it is public, a key too.";
    let package = match &reach.outside {
        Outside::Package { package } => Some(package),
        _ => None,
    };
    let allow = |p: &String| format!(" Or allow \"{p}\" everywhere: add it to packages.browser in the options of blazefw() in your Vite config.");

    if let Some((name, source)) = &report.passes_on {
        let calls = package.map_or("`fetch`".to_string(), |p| format!("\"{p}\""));
        return format!(
            "`{name}` comes from \"{source}\" and calls out with {calls}. That {UNCLEAR}\n    For the server: import it, and export an async function of this file that calls it and returns the data. Read the key in \"{source}\" from process.env.\n    For the browser: import it from \"{source}\" where you use it, and take it out of this file.{}",
            package.map(allow).unwrap_or_default(),
        );
    }

    let name = describe(info);
    let into_function = match (info.callable, info.names.is_empty()) {
        (true, _) => "",
        (_, true) => ", in an exported async function",
        _ if !info.exported => "",
        _ => ". Only exported functions can stay on the server, so write each one as `export async function`",
    };
    let private = if info.exported && server_uses_it {
        " If only server functions use it, don't export it."
    } else {
        ""
    };
    if let Some(package) = package {
        let through = report.from.as_ref().filter(|f| !f.ends_with(&format!("\"{package}\"")));
        let through = through.map(|f| format!(" (as {f})")).unwrap_or_default();
        return format!(
            "{name} calls out through \"{package}\"{through}, which {UNCLEAR}\n    For the server: read the key from process.env{into_function}.\n    For the browser: move it to a file without .blazefw in its name.{}{private}",
            allow(package),
        );
    }
    let api = report.api;
    let (what, change) = match &report.from {
        Some(from) => (
            format!("{name} calls out through {from}. That"),
            "where the call is made, write `window.fetch` instead of `fetch` (or `window.WebSocket`)".to_string(),
        ),
        None => (
            format!("{name} uses `{api}`, which"),
            format!("write `window.{api}` instead of `{api}`"),
        ),
    };
    format!(
        "{what} {UNCLEAR}\n    For the server: read the key or the address from process.env or from a *.server.ts file{into_function}.\n    For the browser: {change}.{private}"
    )
}
