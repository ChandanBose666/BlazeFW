//! Where a call goes, as far as the text shows, and whether a key is written
//! into it. Used by `reach.rs` for code that calls out.

use std::cell::RefCell;
use std::collections::HashMap;
use swc_core::ecma::ast::*;
use swc_core::ecma::visit::{Visit, VisitWith};

use super::classifier::unwrap_expr;
use super::reach::{Finder, Outside};
use crate::secret_scanner::{literal_specifier, static_prop, str_value};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Address {
    /// `/api/x`, which only a browser can complete.
    Own,
    /// Comes from outside the function, or from an answer.
    Given,
    /// Another site, or something this file doesn't show.
    Foreign,
}

/// Constants may refer to each other. Nobody writes chains this long.
const DEPTH: u8 = 12;

#[derive(Default)]
struct Local {
    /// A parameter, or anything else that gets its value from elsewhere.
    given: bool,
    values: Vec<Expr>,
}

/// The variables inside one top-level item.
pub(super) struct Scope<'a> {
    finder: &'a Finder<'a>,
    locals: HashMap<Id, Local>,
    item: &'a ModuleItem,
    /// Variables being followed: `get(path)` inside `get` leads back to `path`.
    following: RefCell<Vec<Id>>,
}

/// `unwrap_expr`, and `x!` and `(0, x)`.
pub(super) fn see_through(expr: &Expr) -> &Expr {
    match unwrap_expr(expr) {
        Expr::TsNonNull(n) => see_through(&n.expr),
        Expr::Seq(s) => s.exprs.last().map_or(expr, |e| see_through(e)),
        other => other,
    }
}

/// The value of `const x = ...`.
fn const_value(item: &ModuleItem) -> Option<&Expr> {
    let decl = match item {
        ModuleItem::Stmt(Stmt::Decl(d)) => d,
        ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(e)) => &e.decl,
        _ => return None,
    };
    match decl {
        Decl::Var(v) if v.kind == VarDeclKind::Const && v.decls.len() == 1 => {
            v.decls[0].name.as_ident()?;
            v.decls[0].init.as_deref()
        }
        _ => None,
    }
}

/// What `const url = (id) => '/api/' + id` or its longer forms return.
fn returned(item: &ModuleItem) -> Option<&Expr> {
    fn only(b: &BlockStmt) -> Option<&Expr> {
        match &b.stmts[..] {
            [Stmt::Return(r)] => r.arg.as_deref(),
            _ => None,
        }
    }
    let function = match item {
        ModuleItem::Stmt(Stmt::Decl(Decl::Fn(f))) => Some(&f.function),
        ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(ExportDecl { decl: Decl::Fn(f), .. })) => {
            Some(&f.function)
        }
        _ => None,
    };
    if let Some(f) = function {
        return only(f.body.as_ref()?);
    }
    match see_through(const_value(item)?) {
        Expr::Arrow(a) => match &*a.body {
            BlockStmtOrExpr::Expr(e) => Some(e),
            BlockStmtOrExpr::BlockStmt(b) => only(b),
        },
        Expr::Fn(f) => only(f.function.body.as_ref()?),
        _ => None,
    }
}

fn prop_name(name: &PropName) -> String {
    match name {
        PropName::Ident(i) => i.sym.to_string(),
        PropName::Str(s) => str_value(s),
        PropName::Computed(c) => literal_specifier(&c.expr).unwrap_or_default(),
        _ => String::new(),
    }
}

/// `{ name: value }` pairs, without spreads and methods.
fn props(o: &ObjectLit) -> impl Iterator<Item = (String, &Expr)> {
    o.props.iter().filter_map(|p| match p {
        PropOrSpread::Prop(p) => match &**p {
            Prop::KeyValue(kv) => Some((prop_name(&kv.key), &*kv.value)),
            _ => None,
        },
        _ => None,
    })
}

fn is_import_meta(expr: &Expr) -> bool {
    match see_through(expr) {
        Expr::MetaProp(_) => true,
        Expr::Member(m) => is_import_meta(&m.obj),
        _ => false,
    }
}

fn root(expr: &Expr) -> &Expr {
    match see_through(expr) {
        Expr::Member(m) => root(&m.obj),
        other => other,
    }
}

/// `whole`: nothing is added behind it.
fn text_address(text: &str, whole: bool) -> Address {
    // Browsers read `/\` like `//`, and skip tabs and line breaks.
    if text.contains(['\\', '\t', '\n', '\r']) || text.starts_with("//") {
        return Address::Foreign;
    }
    if text.starts_with(['/', '?', '#']) || text.starts_with("./") || text.starts_with("../") {
        return Address::Own;
    }
    // `data/list.json`
    let first = text.split(['/', '?', '#']).next().unwrap_or("");
    let plain = first.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c));
    if !first.is_empty() && plain && (whole || first.len() < text.len()) {
        Address::Own
    } else {
        Address::Foreign
    }
}

/// The parts of `a + b + c` and of a template, in order.
fn pieces<'e>(expr: &'e Expr, out: &mut Vec<Piece<'e>>) {
    match see_through(expr) {
        Expr::Bin(b) if b.op == BinaryOp::Add => {
            pieces(&b.left, out);
            pieces(&b.right, out);
        }
        Expr::Tpl(t) => {
            for (i, q) in t.quasis.iter().enumerate() {
                out.push(Piece::Text(q.raw.to_string()));
                if let Some(e) = t.exprs.get(i) {
                    out.push(Piece::Value(e));
                }
            }
        }
        Expr::Lit(Lit::Str(s)) => out.push(Piece::Text(str_value(s))),
        other => out.push(Piece::Value(other)),
    }
}

enum Piece<'e> {
    Text(String),
    Value(&'e Expr),
}

impl<'a> Scope<'a> {
    pub fn new(finder: &'a Finder<'a>, item: &'a ModuleItem) -> Self {
        let mut locals = Locals { functions: HashMap::new(), calls: vec![], found: HashMap::new() };
        item.visit_with(&mut locals);
        Self { finder, locals: locals.finish(finder.top), item, following: RefCell::default() }
    }

    /// What a local variable holds, when it only ever gets one value.
    pub fn only_value(&self, i: &Ident) -> Option<&Expr> {
        match self.locals.get(&i.to_id())? {
            Local { given: false, values } if values.len() == 1 => values.first(),
            _ => None,
        }
    }

    /// Asks `f` about every value of a local variable. `None`: it isn't one.
    fn of_values<T>(&self, i: &Ident, f: impl Fn(&Expr) -> T) -> Option<(Vec<T>, bool)> {
        let id = i.to_id();
        let local = self.locals.get(&id)?;
        if self.following.borrow().contains(&id) {
            return Some((vec![], local.given));
        }
        self.following.borrow_mut().push(id);
        let answers = local.values.iter().map(f).collect();
        self.following.borrow_mut().pop();
        Some((answers, local.given))
    }

    /// `const API = '/api'`
    pub fn is_own_address(&self) -> bool {
        match returned(self.item).or_else(|| const_value(self.item)) {
            Some(value) => self.is_own_value(value, DEPTH),
            None => false,
        }
    }

    /// `'/api'`, `{ me: '/api/me', user: (id) => `/api/users/${id}` }`
    fn is_own_value(&self, value: &Expr, depth: u8) -> bool {
        let Some(depth) = depth.checked_sub(1) else { return false };
        match see_through(value) {
            Expr::Object(o) => {
                !o.props.is_empty()
                    && props(o).count() == o.props.len()
                    && props(o).all(|(_, v)| self.is_own_value(v, depth))
            }
            Expr::Arrow(a) => match &*a.body {
                BlockStmtOrExpr::Expr(e) => self.is_own_value(e, depth),
                _ => false,
            },
            value => {
                let mut parts = vec![];
                pieces(value, &mut parts);
                parts.retain(|p| !matches!(p, Piece::Text(t) if t.is_empty()));
                let slash = match parts.first() {
                    Some(Piece::Text(t)) => t.starts_with(['/', '.']),
                    Some(Piece::Value(e)) => parts.len() > 1 && see_through(e).is_ident(),
                    None => false,
                };
                slash && self.address(value, true, DEPTH) == Address::Own
            }
        }
    }

    /// `fetch(url, ...)`
    pub fn first_address(&self, args: &[ExprOrSpread]) -> Address {
        args.first().map_or(Address::Foreign, |a| self.address(&a.expr, true, DEPTH))
    }

    /// `request('POST', '/x', data)`: a function of the app, where the address,
    /// or a key, may be any of the arguments.
    pub fn any_address(&self, args: &[ExprOrSpread]) -> Address {
        let of = |(n, a): (usize, &ExprOrSpread)| match see_through(&a.expr) {
            Expr::Lit(Lit::Str(s)) => {
                let text = str_value(s);
                if text.contains("://") || text.starts_with("//") {
                    Address::Foreign
                } else if text.starts_with(['/', '.', '?']) {
                    Address::Own
                } else if looks_random(&text) {
                    Address::Foreign
                } else {
                    Address::Given
                }
            }
            Expr::Ident(_) | Expr::Member(_) if n > 0 => {
                let key = self.is_key(&a.expr, false, true, DEPTH);
                if key { Address::Foreign } else { Address::Given }
            }
            Expr::Ident(_) | Expr::Member(_) | Expr::Tpl(_) | Expr::Bin(_) | Expr::Cond(_) => {
                self.address(&a.expr, false, DEPTH)
            }
            Expr::Object(o) => self.option_address(o).unwrap_or(Address::Given),
            _ => Address::Given,
        };
        let all: Vec<Address> = args.iter().enumerate().map(of).collect();
        match all.iter().max() {
            Some(Address::Foreign) => Address::Foreign,
            _ if all.contains(&Address::Own) => Address::Own,
            _ => Address::Given,
        }
    }

    /// `{ baseURL: '/api' }`
    fn option_address(&self, o: &ObjectLit) -> Option<Address> {
        props(o)
            .filter(|(name, _)| {
                matches!(name.to_ascii_lowercase().as_str(), "url" | "uri" | "href" | "baseurl" | "base" | "prefixurl" | "prefix" | "endpoint" | "host" | "origin" | "server")
            })
            .map(|(_, value)| self.address(value, true, DEPTH))
            .max()
    }

    /// `axios.get('/api/me')`, `axios.create({ baseURL: '/api' })`: the site's own
    /// address, and nothing in this file sends the package elsewhere.
    pub fn package_goes_home(&self, callee: &Expr, args: &[ExprOrSpread]) -> bool {
        let slash = |e: &Expr| {
            let mut parts = vec![];
            pieces(e, &mut parts);
            !matches!(&parts[..], [Piece::Text(t), ..] if !t.is_empty() && !t.starts_with('/'))
                && self.address(e, true, DEPTH) == Address::Own
        };
        let options: Vec<Option<Address>> = args
            .iter()
            .filter_map(|a| match see_through(&a.expr) {
                Expr::Object(o) => Some(self.option_address(o)),
                _ => None,
            })
            .collect();
        let named = options.iter().flatten().max();
        let first = args.first().is_some_and(|a| slash(&a.expr));
        let Expr::Ident(package) = root(callee) else { return false };
        named.map_or(first, |worst| *worst == Address::Own) && !self.sets_defaults(package)
    }

    /// `axios.defaults.baseURL = ...`
    fn sets_defaults(&self, package: &Ident) -> bool {
        struct Defaults<'x>(&'x Ident, bool);
        impl Visit for Defaults<'_> {
            fn visit_member_expr(&mut self, m: &MemberExpr) {
                self.1 |= matches!(see_through(&m.obj), Expr::Ident(i) if i.to_id() == self.0.to_id())
                    && static_prop(&m.prop).is_some_and(|p| p == "defaults");
                m.visit_children_with(self);
            }
        }
        let mut found = Defaults(package, false);
        self.finder.module.visit_with(&mut found);
        found.1
    }

    /// For a `fetch` that is handed on, where no address is in sight: is there
    /// one of another site anywhere near it?
    pub fn loose_address(&self) -> Address {
        struct Texts<'x, 'y>(&'x Scope<'y>, bool, u8);
        impl Visit for Texts<'_, '_> {
            fn visit_str(&mut self, s: &Str) {
                self.1 |= str_value(s).contains("//");
            }
            fn visit_tpl_element(&mut self, q: &TplElement) {
                self.1 |= q.raw.contains("//");
            }
            fn visit_ident(&mut self, i: &Ident) {
                if let (Some(n), true) = (self.0.top_item(i), self.2 > 0) {
                    if let Some(value) = const_value(&self.0.finder.module.body[n]) {
                        self.2 -= 1;
                        value.visit_with(self);
                    }
                }
            }
        }
        let mut texts = Texts(self, false, DEPTH);
        self.item.visit_with(&mut texts);
        if texts.1 { Address::Foreign } else { Address::Given }
    }

    fn top_item(&self, i: &Ident) -> Option<usize> {
        (i.ctxt == self.finder.top).then(|| self.finder.index.get(i.sym.as_ref()).copied())?
    }

    /// The value behind `x`, `config.url` or `routes.me`, if this file shows it.
    fn member_value(&self, m: &MemberExpr) -> Option<&Expr> {
        let Expr::Ident(obj) = see_through(&m.obj) else { return None };
        let value = match self.top_item(obj) {
            Some(n) => const_value(&self.finder.module.body[n])?,
            None => self.only_value(obj)?,
        };
        let (Expr::Object(o), Some(prop)) = (see_through(value), static_prop(&m.prop)) else { return None };
        props(o).find(|(name, _)| *name == prop).map(|(_, v)| v)
    }

    /// `Keys.Pay` of `enum Keys { Pay = 'live_abc123' }`
    fn enum_value(&self, m: &MemberExpr) -> Option<&Expr> {
        let Expr::Ident(obj) = see_through(&m.obj) else { return None };
        let (ModuleItem::Stmt(Stmt::Decl(Decl::TsEnum(e)))
        | ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(ExportDecl { decl: Decl::TsEnum(e), .. }))) =
            &self.finder.module.body[self.top_item(obj)?]
        else {
            return None;
        };
        let name = member_name(m);
        let member = e.members.iter().find(|x| match &x.id {
            TsEnumMemberId::Ident(i) => i.sym.as_ref() == name,
            TsEnumMemberId::Str(s) => str_value(s) == name,
        })?;
        member.init.as_deref()
    }

    fn address(&self, expr: &Expr, whole: bool, depth: u8) -> Address {
        let Some(depth) = depth.checked_sub(1) else { return Address::Foreign };
        let expr = see_through(expr);
        match expr {
            Expr::Lit(Lit::Str(s)) => text_address(&str_value(s), whole),
            Expr::Tpl(_) | Expr::Bin(BinExpr { op: BinaryOp::Add, .. }) => {
                let mut parts = vec![];
                pieces(expr, &mut parts);
                parts.retain(|p| !matches!(p, Piece::Text(t) if t.is_empty()));
                let whole = whole && parts.len() == 1;
                match parts.first() {
                    Some(Piece::Text(t)) => text_address(t, whole),
                    Some(Piece::Value(e)) => self.address(e, whole, depth),
                    None => Address::Own,
                }
            }
            Expr::Bin(b) if matches!(b.op, BinaryOp::LogicalOr | BinaryOp::NullishCoalescing) => {
                self.address(&b.left, whole, depth).max(self.address(&b.right, whole, depth))
            }
            Expr::Cond(c) => self.address(&c.cons, whole, depth).max(self.address(&c.alt, whole, depth)),
            Expr::Ident(i) => {
                if let Some((values, given)) = self.of_values(i, |v| self.address(v, whole, depth)) {
                    let least = if given || values.is_empty() { Address::Given } else { Address::Own };
                    return values.into_iter().fold(least, Address::max);
                }
                if i.ctxt != self.finder.top {
                    return Address::Given;
                }
                if let Some(n) = self.top_item(i) {
                    return const_value(&self.finder.module.body[n])
                        .map_or(Address::Foreign, |v| self.address(v, whole, depth));
                }
                let import = self.finder.imports.get(i.sym.as_ref());
                match import.and_then(|import| import.outside(self.finder.known)) {
                    Some(Outside::Address) => Address::Own,
                    _ => Address::Foreign,
                }
            }
            // Vite's own setting for where the site lives. All others are the app's.
            Expr::Member(m) if is_import_meta(expr) => match static_prop(&m.prop).as_deref() {
                Some("BASE_URL") => Address::Own,
                _ => Address::Foreign,
            },
            Expr::Member(m) => {
                if let Some(value) = self.member_value(m) {
                    return self.address(value, whole, depth);
                }
                match root(expr) {
                    Expr::Ident(i) => self.address(&Expr::Ident(i.clone()), whole, depth).max(Address::Given),
                    _ => Address::Given,
                }
            }
            Expr::Array(a) => a
                .elems
                .iter()
                .flatten()
                .map(|e| self.address(&e.expr, true, depth))
                .max()
                .unwrap_or(Address::Given),
            Expr::Object(o) => self.option_address(o).unwrap_or(Address::Given),
            Expr::New(n) => self.made_address(&n.callee, n.args.as_deref().unwrap_or(&[]), depth),
            Expr::Call(CallExpr { callee: Callee::Expr(callee), args, .. }) => {
                match see_through(callee) {
                    // `url.toString()`, `path.replace(...)`
                    Expr::Member(m) if root(&m.obj).is_ident() || !m.obj.is_member() => {
                        self.address(&m.obj, whole, depth)
                    }
                    Expr::Ident(i) if i.ctxt == self.finder.top => {
                        // `userUrl(id)` of another file is one as its value is.
                        let Some(n) = self.top_item(i) else { return self.address(callee, whole, depth) };
                        if self.finder.items[n].server {
                            return Address::Given;
                        }
                        returned(&self.finder.module.body[n])
                            .map_or(Address::Foreign, |e| self.address(e, whole, depth))
                    }
                    callee => self.made_address(callee, args, depth),
                }
            }
            _ => Address::Given,
        }
    }

    /// `new URL('/x', base)`, `new Request(url)`, `String(url)`.
    fn made_address(&self, callee: &Expr, args: &[ExprOrSpread], depth: u8) -> Address {
        let mut args = args.iter().map(|a| &*a.expr);
        let first = args.next().map_or(Address::Given, |a| self.address(a, true, depth));
        let is_url = matches!(callee, Expr::Ident(i) if i.sym.as_ref() == "URL");
        match args.next() {
            // The file next to this one.
            Some(base) if is_url && is_import_meta(base) => first,
            Some(base) if is_url && first == Address::Own => self.address(base, true, depth),
            _ => first,
        }
    }

    // -----------------------------------------------------------------------
    // A key next to the call
    // -----------------------------------------------------------------------

    /// `headers: { authorization: KEY }`, `apiKey: 'live_abc123'`, `?key=${KEY}`,
    /// in this item or in a constant or helper of this file that it uses.
    pub fn holds_key(&self, item: &ModuleItem) -> bool {
        let mut keys = Keys { scope: self, seen: vec![], found: false };
        item.visit_with(&mut keys);
        keys.found
    }

    /// Is a key written here? `header`: a header's value, where a name from
    /// another file counts too. `named`: it is called a key, so that any word is one.
    fn is_key(&self, expr: &Expr, header: bool, named: bool, depth: u8) -> bool {
        let Some(depth) = depth.checked_sub(1) else { return false };
        let expr = see_through(expr);
        let go = |e: &Expr| self.is_key(e, header, named, depth);
        match expr {
            Expr::Lit(Lit::Str(s)) => is_key_text(&str_value(s), named),
            Expr::Tpl(t) => {
                t.quasis.iter().any(|q| is_key_text(&q.raw, named)) || t.exprs.iter().any(|e| go(e))
            }
            Expr::Bin(b) => go(&b.left) || go(&b.right),
            Expr::Cond(c) => go(&c.cons) || go(&c.alt),
            Expr::Ident(i) => {
                if let Some((values, _)) = self.of_values(i, go) {
                    return values.contains(&true);
                }
                let named = named && (header || is_key_name(&i.sym));
                let Some(n) = self.top_item(i) else {
                    return i.ctxt == self.finder.top && (header || named);
                };
                let filled = self.finder.writers.get(i.sym.as_ref()).into_iter().flatten();
                let mut assigned = filled.filter_map(|&w| match &self.finder.module.body[w] {
                    ModuleItem::Stmt(Stmt::Expr(e)) => e.expr.as_assign().map(|a| &*a.right),
                    _ => None,
                });
                match const_value(&self.finder.module.body[n]) {
                    Some(v) => self.is_key(v, header, named, depth),
                    None => assigned.any(go),
                }
            }
            Expr::Member(m) => match (self.member_value(m).or_else(|| self.enum_value(m)), root(expr)) {
                (Some(value), _) => {
                    let named = named && (header || is_key_name(&member_name(m)));
                    self.is_key(value, header, named, depth)
                }
                (_, Expr::Ident(i)) if i.ctxt == self.finder.top => {
                    let imported = self.top_item(i).is_none();
                    imported && (header || is_key_name(&member_name(m)))
                }
                _ => header && is_import_meta(expr),
            },
            // What `getToken()` finds is not in the text. `btoa('user:pass')` is.
            Expr::Call(CallExpr { callee: Callee::Expr(callee), args, .. }) => match see_through(callee) {
                Expr::Ident(i) => match self.top_item(i) {
                    Some(n) => returned(&self.finder.module.body[n]).is_some_and(go),
                    None => i.ctxt == self.finder.globals && args.iter().any(|a| go(&a.expr)),
                },
                _ => false,
            },
            _ => false,
        }
    }

    fn headers_hold_key(&self, expr: &Expr, depth: u8) -> bool {
        let Some(depth) = depth.checked_sub(1) else { return false };
        let value = |name: &str, e: &Expr| self.is_key(e, true, is_key_name(name), depth);
        match see_through(expr) {
            Expr::Object(o) => o.props.iter().any(|p| match p {
                PropOrSpread::Spread(s) => self.headers_hold_key(&s.expr, depth),
                PropOrSpread::Prop(p) => match &**p {
                    Prop::KeyValue(kv) => value(&prop_name(&kv.key), &kv.value),
                    Prop::Shorthand(i) => value(&i.sym, &Expr::Ident(i.clone())),
                    _ => false,
                },
            }),
            Expr::Array(a) => a.elems.iter().flatten().any(|pair| match see_through(&pair.expr) {
                Expr::Array(p) => match &p.elems[..] {
                    [Some(n), Some(v)] => value(&literal_specifier(&n.expr).unwrap_or_default(), &v.expr),
                    _ => false,
                },
                _ => false,
            }),
            Expr::New(n) => n.args.iter().flatten().any(|a| self.headers_hold_key(&a.expr, depth)),
            Expr::Cond(c) => self.headers_hold_key(&c.cons, depth) || self.headers_hold_key(&c.alt, depth),
            Expr::Bin(b) => self.headers_hold_key(&b.left, depth) || self.headers_hold_key(&b.right, depth),
            Expr::Ident(i) => match (self.of_values(i, |v| self.headers_hold_key(v, depth)), self.top_item(i)) {
                (Some((values, _)), _) => values.contains(&true),
                (_, Some(n)) => const_value(&self.finder.module.body[n])
                    .is_some_and(|v| self.headers_hold_key(v, depth)),
                _ => false,
            },
            Expr::Call(CallExpr { callee: Callee::Expr(callee), .. }) => match see_through(callee) {
                Expr::Ident(i) => self
                    .top_item(i)
                    .and_then(|n| returned(&self.finder.module.body[n]))
                    .is_some_and(|e| self.headers_hold_key(e, depth)),
                _ => false,
            },
            _ => false,
        }
    }
}

fn member_name(m: &MemberExpr) -> String {
    static_prop(&m.prop).unwrap_or_default()
}

/// Letters and digits mixed, or a long run of either: `live_abc123`.
fn looks_random(text: &str) -> bool {
    text.split(|c: char| !c.is_alphanumeric()).any(|word| {
        let digits = word.chars().filter(char::is_ascii_digit).count();
        let letters = word.chars().count() - digits;
        // `v2`, `utf8`, `sha256`, `2024`
        (letters > 0 && digits > 0 && letters + digits > 6) || letters > 24 || digits > 8
    })
}

/// `named`: any word will do, apart from `Bearer ` and the like.
fn is_key_text(text: &str, named: bool) -> bool {
    let t = text.trim().to_ascii_lowercase();
    let kind = t.split('/').next().unwrap_or("");
    if matches!(kind, "application" | "text" | "image" | "audio" | "video" | "multipart" | "font" | "*") && t.contains('/') {
        return false;
    }
    let scheme = matches!(t.as_str(), "" | "bearer" | "basic" | "token" | "digest" | "apikey" | "null" | "undefined");
    looks_random(text) || (named && !scheme && t.contains(char::is_alphanumeric))
}

/// A name that says its value is a key: `Authorization`, `X-Api-Key`, `clientSecret`.
fn is_key_name(name: &str) -> bool {
    let n: String = name.chars().filter(char::is_ascii_alphanumeric).collect::<String>().to_ascii_lowercase();
    n == "key"
        // At the end: `passwordLabel` and `max_tokens` are something else.
        || ["authorization", "apikey", "accesskey", "privatekey", "secretkey", "secret", "token", "password", "passwd", "auth"]
            .iter()
            .any(|k| n.ends_with(k))
        // `KEY`, `PAY_KEY`
        || name.ends_with("_KEY")
}

/// Collects the variables of one item, and everything written to them.
struct Locals {
    found: HashMap<Id, Local>,
    /// `const get = (url) => ...` inside a function: the names of its parameters.
    functions: HashMap<Id, Vec<Option<Id>>>,
    calls: Vec<(Id, Vec<Expr>)>,
}

struct Bound(Vec<Id>);

impl Visit for Bound {
    fn visit_binding_ident(&mut self, b: &BindingIdent) {
        self.0.push(b.id.to_id());
    }
    fn visit_assign_pat_prop(&mut self, p: &AssignPatProp) {
        self.0.push(p.key.id.to_id());
    }
    fn visit_expr(&mut self, _: &Expr) {}
}

fn param_id(pat: &Pat) -> Option<Id> {
    match pat {
        Pat::Ident(b) => Some(b.id.to_id()),
        Pat::Assign(a) => param_id(&a.left),
        Pat::Rest(r) => param_id(&r.arg),
        _ => None,
    }
}

impl Locals {
    fn put(&mut self, target: &Pat, value: Option<&Expr>) {
        // `const { url } = CONFIG`, `const [a] = list`: a part of the value.
        let mut bound = Bound(vec![]);
        target.visit_with(&mut bound);
        for id in bound.0 {
            let local = self.found.entry(id).or_default();
            match value {
                Some(value) => local.values.push(value.clone()),
                None => local.given = true,
            }
        }
    }

    fn params<'p>(&mut self, params: impl Iterator<Item = &'p Pat>) -> Vec<Option<Id>> {
        params
            .map(|p| {
                self.put(p, None);
                if let Pat::Assign(a) = p {
                    self.put(&a.left, Some(&a.right));
                }
                param_id(p)
            })
            .collect()
    }

    fn names(function: &Expr) -> Option<Vec<Option<Id>>> {
        match see_through(function) {
            Expr::Arrow(a) => Some(a.params.iter().map(param_id).collect()),
            Expr::Fn(f) => Some(f.function.params.iter().map(|p| param_id(&p.pat)).collect()),
            _ => None,
        }
    }

    /// What a function inside this one is called with, its parameters hold.
    fn finish(mut self, top: swc_core::common::SyntaxContext) -> HashMap<Id, Local> {
        for (callee, args) in self.calls {
            for (param, arg) in self.functions.get(&callee).into_iter().flatten().zip(args) {
                if let Some(param) = param {
                    self.found.entry(param.clone()).or_default().values.push(arg);
                }
            }
        }
        // The item's own name isn't one of its variables.
        self.found.retain(|id, _| id.1 != top);
        self.found
    }
}

impl Visit for Locals {
    fn visit_ts_type(&mut self, _: &TsType) {}

    fn visit_function(&mut self, f: &Function) {
        self.params(f.params.iter().map(|p| &p.pat));
        f.visit_children_with(self);
    }
    fn visit_arrow_expr(&mut self, a: &ArrowExpr) {
        self.params(a.params.iter());
        a.visit_children_with(self);
    }
    fn visit_constructor(&mut self, c: &Constructor) {
        for p in &c.params {
            match p {
                ParamOrTsParamProp::Param(p) => self.put(&p.pat, None),
                ParamOrTsParamProp::TsParamProp(_) => {}
            }
        }
        c.visit_children_with(self);
    }
    fn visit_catch_clause(&mut self, c: &CatchClause) {
        if let Some(p) = &c.param {
            self.put(p, None);
        }
        c.visit_children_with(self);
    }
    fn visit_fn_decl(&mut self, f: &FnDecl) {
        let params = f.function.params.iter().map(|p| param_id(&p.pat)).collect();
        self.functions.insert(f.ident.to_id(), params);
        f.visit_children_with(self);
    }
    fn visit_var_declarator(&mut self, d: &VarDeclarator) {
        if let Some(init) = &d.init {
            match (Self::names(init), d.name.as_ident()) {
                (Some(params), Some(name)) => {
                    self.functions.insert(name.id.to_id(), params);
                }
                _ => self.put(&d.name, Some(init)),
            }
        }
        d.visit_children_with(self);
    }
    fn visit_assign_expr(&mut self, a: &AssignExpr) {
        // `url += '/x'` leaves the start of an address as it was.
        if let (AssignOp::Assign, AssignTarget::Simple(SimpleAssignTarget::Ident(i))) = (a.op, &a.left) {
            self.found.entry(i.id.to_id()).or_default().values.push((*a.right).clone());
        }
        a.visit_children_with(self);
    }
    fn visit_for_of_stmt(&mut self, f: &ForOfStmt) {
        if let ForHead::VarDecl(v) = &f.left {
            for d in &v.decls {
                self.put(&d.name, Some(&f.right));
            }
        }
        f.visit_children_with(self);
    }
    fn visit_call_expr(&mut self, call: &CallExpr) {
        if let Callee::Expr(callee) = &call.callee {
            match see_through(callee) {
                Expr::Ident(i) => {
                    let args = call.args.iter().map(|a| (*a.expr).clone()).collect();
                    self.calls.push((i.to_id(), args));
                }
                // `urls.map((url) => fetch(url))`
                Expr::Member(m) => {
                    let names = call.args.first().and_then(|a| Self::names(&a.expr));
                    if let Some(Some(id)) = names.and_then(|n| n.into_iter().next()) {
                        self.found.entry(id).or_default().values.push((*m.obj).clone());
                    }
                }
                _ => {}
            }
        }
        call.visit_children_with(self);
    }
}

/// Looks for keys in an item, and in the constants and helpers it uses.
struct Keys<'x, 'a> {
    scope: &'x Scope<'a>,
    seen: Vec<usize>,
    found: bool,
}

impl Keys<'_, '_> {
    fn query(&mut self, expr: &Expr) {
        let mut parts = vec![];
        pieces(expr, &mut parts);
        for (n, part) in parts.iter().enumerate() {
            let Piece::Text(text) = part else { continue };
            for pair in text.split(['?', '&']).skip(1) {
                let Some((name, value)) = pair.split_once('=') else { continue };
                if !is_key_name(name) {
                    continue;
                }
                self.found |= !value.is_empty();
                if let (true, Some(Piece::Value(e))) = (text.ends_with(pair), parts.get(n + 1)) {
                    self.found |= self.scope.is_key(e, true, true, DEPTH);
                }
            }
        }
    }
}

impl Visit for Keys<'_, '_> {
    fn visit_ts_type(&mut self, _: &TsType) {}
    fn visit_ts_type_ann(&mut self, _: &TsTypeAnn) {}

    fn visit_key_value_prop(&mut self, p: &KeyValueProp) {
        let name = prop_name(&p.key);
        self.found |= if name.eq_ignore_ascii_case("headers") {
            self.scope.headers_hold_key(&p.value, DEPTH)
        } else {
            // `{ key: 'theme' }` is an everyday name, so there a word isn't enough.
            is_key_name(&name) && self.scope.is_key(&p.value, false, name != "key", DEPTH)
        };
        p.visit_children_with(self);
    }

    /// `headers.authorization = KEY`
    fn visit_assign_expr(&mut self, a: &AssignExpr) {
        if let AssignTarget::Simple(SimpleAssignTarget::Member(m)) = &a.left {
            let name = member_name(m);
            let of_headers = matches!(see_through(&m.obj), Expr::Member(o) if member_name(o) == "headers")
                || matches!(see_through(&m.obj), Expr::Ident(o) if o.sym.to_ascii_lowercase().ends_with("headers"));
            if name == "headers" {
                self.found |= self.scope.headers_hold_key(&a.right, DEPTH);
            } else if of_headers || is_key_name(&name) {
                self.found |= self.scope.is_key(&a.right, of_headers, is_key_name(&name), DEPTH);
            }
        }
        a.visit_children_with(self);
    }

    /// `class Pay extends Client { apiKey = 'live_abc123' }`
    fn visit_class_prop(&mut self, p: &ClassProp) {
        if let Some(value) = &p.value {
            let name = prop_name(&p.key);
            self.found |= is_key_name(&name) && self.scope.is_key(value, false, true, DEPTH);
        }
        p.visit_children_with(self);
    }

    fn visit_new_expr(&mut self, n: &NewExpr) {
        if matches!(see_through(&n.callee), Expr::Ident(i) if i.sym.as_ref() == "Headers") {
            self.found |= n.args.iter().flatten().any(|a| self.scope.headers_hold_key(&a.expr, DEPTH));
        }
        n.visit_children_with(self);
    }

    fn visit_call_expr(&mut self, call: &CallExpr) {
        // `headers.set('Authorization', KEY)`
        if let [name, value] = &call.args[..] {
            if let Some(name) = literal_specifier(&name.expr) {
                let sets = matches!(&call.callee, Callee::Expr(e) if matches!(see_through(e),
                    Expr::Member(m) if matches!(member_name(m).as_str(), "set" | "append" | "header")));
                self.found |= sets
                    && (is_key_name(&name) || name.contains('-'))
                    && self.scope.is_key(&value.expr, true, is_key_name(&name), DEPTH);
            }
        }
        call.visit_children_with(self);
    }

    fn visit_expr(&mut self, e: &Expr) {
        if matches!(e, Expr::Tpl(_) | Expr::Lit(Lit::Str(_)) | Expr::Bin(_)) {
            self.query(e);
        }
        e.visit_children_with(self);
    }

    fn visit_ident(&mut self, i: &Ident) {
        let Some(n) = self.scope.top_item(i) else { return };
        let info = &self.scope.finder.items[n];
        // Code that calls out itself is looked at in its own turn.
        let own_turn = info.callable && self.scope.finder.calls_out(n);
        if info.server || info.page || own_turn || self.seen.contains(&n) {
            return;
        }
        self.seen.push(n);
        self.scope.finder.module.body[n].visit_with(self);
        // `const headers = new Headers()`, and `headers.set(...)` in another place.
        if info.callable {
            return;
        }
        for (w, user) in self.scope.finder.items.iter().enumerate() {
            let fills = user.refs.contains(i.sym.as_ref()) && !(user.server || user.client || user.page);
            if fills && !self.seen.contains(&w) && !self.scope.finder.calls_out(w) {
                self.seen.push(w);
                self.scope.finder.module.body[w].visit_with(self);
            }
        }
    }
}
