//! Turns the declared types of a server function's parameters into checks that
//! run when a call arrives. TypeScript's types are gone by then, and the caller
//! may be anyone, so `getUser(id: string)` can receive `{ "$ne": null }`.
//!
//! The result is plain JSON, read by `prepareArgs` in `@blazefw/server`:
//!
//! - `"string"`, `"number"`, `"boolean"`, `"null"`, `"undefined"`, `"any"`
//! - `{ "literal": 1 }`, `{ "array": T }`, `{ "record": T }`, `{ "union": [T, ...] }`
//! - `{ "object": { "name": T, ... } }`
//! - `{ "tuple": [T, ...], "rest": T }`: a list of that length; `rest` when it may go on
//! - `{ "ref": "Tree" }`: the check of that name in the parameter's `defs`, for a
//!   type that contains itself
//!
//! Types from other files are followed when the caller hands those files over
//! (`TypeSources`). What can't be read becomes `"any"` and is listed, so that the
//! build can say what it doesn't check. A wrong check would refuse an honest
//! call, so when in doubt it is `"any"`.

use std::cell::RefCell;
use std::collections::{BTreeSet, HashMap, HashSet};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use swc_core::ecma::ast::*;

use super::classifier::export_name;
use crate::secret_scanner::str_value;

/// Generic types inside generic types end here, and are listed.
const MAX_DEPTH: usize = 32;

/// Files that types are imported from, read by the caller (the Vite plugin),
/// because the compiler only ever sees text.
#[derive(Debug, Default, Deserialize)]
pub struct TypeSources {
    /// Where the imports of the file being split lead: specifier to a key of `files`.
    #[serde(default)]
    pub imports: HashMap<String, String>,
    #[serde(default)]
    pub files: HashMap<String, TypeFile>,
}

#[derive(Debug, Default, Deserialize)]
pub struct TypeFile {
    pub source: String,
    /// Where its own imports lead.
    #[serde(default)]
    pub imports: HashMap<String, String>,
}

/// An import that a parameter's type needs, and that `TypeSources` didn't have.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, serde::Serialize)]
pub struct WantedType {
    /// The key of the file that imports it. Empty for the file being split.
    pub from: String,
    pub source: String,
}

#[derive(Clone, Copy)]
enum Local<'a> {
    Alias(&'a TsTypeAliasDecl),
    Interface(&'a TsInterfaceDecl),
    Enum(&'a TsEnumDecl),
}

enum Export {
    /// `export { A as B }`
    Local(String),
    /// `export { A as B } from './a'`
    From(String, String),
}

/// The types one file declares, and the names it gets from other files.
#[derive(Default)]
struct File<'a> {
    key: &'a str,
    /// Several for one name: interfaces merge.
    decls: HashMap<String, Vec<Local<'a>>>,
    /// Local name to specifier and the name there. `None`: `import * as T`.
    imports: HashMap<String, (String, Option<String>)>,
    exports: HashMap<String, Export>,
    /// `export * from`
    stars: Vec<String>,
    links: Option<&'a HashMap<String, String>>,
}

impl<'a> File<'a> {
    fn new(key: &'a str, module: &'a Module, links: &'a HashMap<String, String>) -> Self {
        let mut file = File { key, links: Some(links), ..Default::default() };
        for item in &module.body {
            let decl = match item {
                ModuleItem::Stmt(Stmt::Decl(d)) => d,
                ModuleItem::ModuleDecl(m) => match m {
                    ModuleDecl::ExportDecl(e) => &e.decl,
                    ModuleDecl::Import(i) => {
                        let source = str_value(&i.src);
                        for s in &i.specifiers {
                            let (local, name) = match s {
                                ImportSpecifier::Named(n) => (
                                    &n.local,
                                    Some(n.imported.as_ref().map_or(n.local.sym.to_string(), export_name)),
                                ),
                                ImportSpecifier::Default(d) => (&d.local, Some("default".to_string())),
                                ImportSpecifier::Namespace(n) => (&n.local, None),
                            };
                            file.imports.insert(local.sym.to_string(), (source.clone(), name));
                        }
                        continue;
                    }
                    ModuleDecl::ExportNamed(e) => {
                        for s in &e.specifiers {
                            let ExportSpecifier::Named(n) = s else { continue };
                            let orig = export_name(&n.orig);
                            let name = n.exported.as_ref().map_or(orig.clone(), export_name);
                            let export = match &e.src {
                                Some(src) => Export::From(str_value(src), orig),
                                None => Export::Local(orig),
                            };
                            file.exports.insert(name, export);
                        }
                        continue;
                    }
                    ModuleDecl::ExportAll(a) => {
                        file.stars.push(str_value(&a.src));
                        continue;
                    }
                    ModuleDecl::ExportDefaultDecl(ExportDefaultDecl {
                        decl: DefaultDecl::TsInterfaceDecl(i),
                        ..
                    }) => {
                        file.exports.insert("default".into(), Export::Local(i.id.sym.to_string()));
                        file.decls.entry(i.id.sym.to_string()).or_default().push(Local::Interface(i));
                        continue;
                    }
                    ModuleDecl::ExportDefaultExpr(e) => {
                        if let Expr::Ident(i) = e.expr.as_ref() {
                            file.exports.insert("default".into(), Export::Local(i.sym.to_string()));
                        }
                        continue;
                    }
                    _ => continue,
                },
                _ => continue,
            };
            let (name, local) = match decl {
                Decl::TsTypeAlias(a) => (&a.id, Local::Alias(a)),
                Decl::TsInterface(i) => (&i.id, Local::Interface(i)),
                Decl::TsEnum(e) => (&e.id, Local::Enum(e)),
                _ => continue,
            };
            file.decls.entry(name.sym.to_string()).or_default().push(local);
        }
        file
    }
}

type Found<'a> = (usize, Vec<Local<'a>>);

/// The types of the file being split (number 0), and of the files it was given.
pub(crate) struct Types<'a> {
    files: Vec<File<'a>>,
    by_key: HashMap<&'a str, usize>,
    wanted: RefCell<BTreeSet<WantedType>>,
}

impl<'a> Types<'a> {
    /// `parsed`: the files of `sources` that could be read, by key.
    pub fn new(module: &'a Module, sources: &'a TypeSources, parsed: &'a [(String, Module)]) -> Self {
        let mut files = vec![File::new("", module, &sources.imports)];
        let mut by_key = HashMap::new();
        for (key, module) in parsed {
            let Some(source) = sources.files.get(key) else { continue };
            by_key.insert(key.as_str(), files.len());
            files.push(File::new(key, module, &source.imports));
        }
        Self { files, by_key, wanted: Default::default() }
    }

    /// Imports that would have been followed, had their files been there.
    pub fn wanted(&self) -> Vec<WantedType> {
        self.wanted.borrow().iter().cloned().collect()
    }

    /// The file that an import of `file` leads to.
    fn target(&self, file: usize, source: &str) -> Option<usize> {
        let f = &self.files[file];
        let found = f.links.and_then(|l| l.get(source)).and_then(|key| self.by_key.get(key.as_str()));
        if found.is_none() {
            self.wanted
                .borrow_mut()
                .insert(WantedType { from: f.key.to_string(), source: source.to_string() });
        }
        found.copied()
    }

    /// A name as `file` may use it. `Err`: imported, from a file that isn't there.
    fn find(&self, file: usize, name: &str) -> Result<Option<Found<'a>>, ()> {
        let f = &self.files[file];
        if let Some(locals) = f.decls.get(name) {
            return Ok(Some((file, locals.clone())));
        }
        match f.imports.get(name) {
            Some((source, Some(imported))) => self.exported(file, source, imported),
            _ => Ok(None),
        }
    }

    /// `T.Order`, with `import * as T`.
    fn member(&self, file: usize, namespace: &str, name: &str) -> Result<Option<Found<'a>>, ()> {
        match self.files[file].imports.get(namespace) {
            Some((source, None)) => self.exported(file, source, name),
            _ => Err(()),
        }
    }

    fn exported(&self, file: usize, source: &str, name: &str) -> Result<Option<Found<'a>>, ()> {
        let target = self.target(file, source).ok_or(())?;
        self.export_of(target, name, &mut HashSet::new())
    }

    fn export_of(
        &self,
        file: usize,
        name: &str,
        seen: &mut HashSet<(usize, String)>,
    ) -> Result<Option<Found<'a>>, ()> {
        // Files that export each other in a circle.
        if !seen.insert((file, name.to_string())) {
            return Ok(None);
        }
        let f = &self.files[file];
        match f.exports.get(name) {
            Some(Export::Local(local)) => return self.find(file, local),
            Some(Export::From(source, orig)) => {
                let target = self.target(file, source).ok_or(())?;
                return self.export_of(target, orig, seen);
            }
            None => {}
        }
        if let Some(locals) = f.decls.get(name) {
            return Ok(Some((file, locals.clone())));
        }
        let mut missing = false;
        for source in &f.stars {
            match self.target(file, source).map(|t| self.export_of(t, name, seen)) {
                Some(Ok(Some(found))) => return Ok(Some(found)),
                Some(Ok(None)) => {}
                _ => missing = true,
            }
        }
        if missing { Err(()) } else { Ok(None) }
    }

    /// The check for one parameter, the checks it refers to by name, and the
    /// names of the types it can't follow.
    pub fn check(&self, ty: Option<&TsType>) -> (Value, Map<String, Value>, Vec<String>) {
        let mut reader = Reader {
            types: self,
            file: 0,
            bound: HashMap::new(),
            open: vec![],
            referred: HashSet::new(),
            defs: Map::new(),
            unknown: vec![],
        };
        let check = match ty {
            Some(ty) => reader.read(ty),
            None => reader.unknown("no type"),
        };
        reader.unknown.sort();
        reader.unknown.dedup();
        (check, reader.defs, reader.unknown)
    }
}

struct Reader<'a, 'b> {
    types: &'b Types<'a>,
    /// The file whose text is being read.
    file: usize,
    /// The type parameters of the declaration being read: `T` in `Box<T>`.
    bound: HashMap<String, Value>,
    /// Names being read right now. A type that contains itself is found here.
    open: Vec<String>,
    /// Names that a `ref` points at.
    referred: HashSet<String>,
    defs: Map<String, Value>,
    unknown: Vec<String>,
}

fn number(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() < 9e15 { json!(n as i64) } else { json!(n) }
}

fn optional(check: Value) -> Value {
    if is_optional(&check) { check } else { json!({ "union": [check, "undefined"] }) }
}

fn is_optional(check: &Value) -> bool {
    check.get("union").and_then(Value::as_array).is_some_and(|u| u.contains(&json!("undefined")))
}

fn required(check: Value) -> Value {
    if !is_optional(&check) {
        return check;
    }
    let mut options: Vec<Value> = check["union"].as_array().cloned().unwrap_or_default();
    options.retain(|o| o != "undefined");
    if options.len() == 1 { options.remove(0) } else { json!({ "union": options }) }
}

/// `"id" | "role"` as a list of names.
fn literals(check: &Value) -> Option<Vec<String>> {
    let one = |c: &Value| Some(c.get("literal")?.as_str()?.to_string());
    match check.get("union").and_then(Value::as_array) {
        Some(options) => options.iter().map(one).collect(),
        None => one(check).map(|name| vec![name]),
    }
}

impl Reader<'_, '_> {
    fn unknown(&mut self, name: &str) -> Value {
        self.unknown.push(name.to_string());
        json!("any")
    }

    fn read(&mut self, ty: &TsType) -> Value {
        match ty {
            TsType::TsKeywordType(k) => match k.kind {
                TsKeywordTypeKind::TsStringKeyword => json!("string"),
                TsKeywordTypeKind::TsNumberKeyword => json!("number"),
                TsKeywordTypeKind::TsBooleanKeyword => json!("boolean"),
                TsKeywordTypeKind::TsNullKeyword => json!("null"),
                TsKeywordTypeKind::TsUndefinedKeyword | TsKeywordTypeKind::TsVoidKeyword => {
                    json!("undefined")
                }
                TsKeywordTypeKind::TsAnyKeyword => self.unknown("any"),
                TsKeywordTypeKind::TsUnknownKeyword => self.unknown("unknown"),
                TsKeywordTypeKind::TsObjectKeyword => self.unknown("object"),
                TsKeywordTypeKind::TsBigIntKeyword => self.unknown("bigint"),
                _ => self.unknown("a type that JSON can't carry"),
            },
            TsType::TsParenthesizedType(p) => self.read(&p.type_ann),
            TsType::TsOptionalType(o) => json!({ "union": [self.read(&o.type_ann), "undefined"] }),
            TsType::TsArrayType(a) => json!({ "array": self.read(&a.elem_type) }),
            TsType::TsTupleType(t) => self.tuple(t),
            TsType::TsTypeOperator(o) if o.op == TsTypeOperatorOp::ReadOnly => {
                self.read(&o.type_ann)
            }
            TsType::TsLitType(l) => match &l.lit {
                TsLit::Str(s) => json!({ "literal": str_value(s) }),
                TsLit::Bool(b) => json!({ "literal": b.value }),
                TsLit::Number(n) if n.value.fract() == 0.0 && n.value.abs() < 9e15 => {
                    json!({ "literal": n.value as i64 })
                }
                TsLit::Number(n) => json!({ "literal": n.value }),
                TsLit::Tpl(_) => json!("string"),
                TsLit::BigInt(_) => self.unknown("bigint"),
            },
            TsType::TsUnionOrIntersectionType(TsUnionOrIntersectionType::TsUnionType(u)) => {
                let options: Vec<Value> = u.types.iter().map(|t| self.read(t)).collect();
                json!({ "union": options })
            }
            TsType::TsUnionOrIntersectionType(TsUnionOrIntersectionType::TsIntersectionType(i)) => {
                let parts = i.types.iter().map(|t| self.read(t)).collect();
                self.all_of(parts)
            }
            TsType::TsTypeLit(l) => self.members(&l.members),
            TsType::TsTypeRef(r) => self.reference(r),
            _ => self.unknown("a type the compiler doesn't read"),
        }
    }

    fn tuple(&mut self, t: &TsTupleType) -> Value {
        let mut items = vec![];
        let mut rest = None;
        for (i, e) in t.elem_types.iter().enumerate() {
            // `[id: number, note?: string, ...tags: string[]]` says it on the name.
            let (ty, is_rest) = match (e.ty.as_ref(), &e.label) {
                (TsType::TsRestType(r), _) => (r.type_ann.as_ref(), true),
                (ty, Some(Pat::Rest(_))) => (ty, true),
                (ty, _) => (ty, false),
            };
            if !is_rest {
                let check = self.read(ty);
                let named_optional = matches!(&e.label, Some(Pat::Ident(l)) if l.id.optional);
                items.push(if named_optional { optional(check) } else { check });
                continue;
            }
            if i + 1 != t.elem_types.len() {
                return self.unknown("a tuple with ... before its end");
            }
            let list = self.read(ty);
            match list.get("array") {
                Some(item) => rest = Some(item.clone()),
                None if list == json!("any") => return list,
                None => return self.unknown("a tuple that ends in another tuple"),
            }
        }
        match rest {
            Some(rest) => json!({ "tuple": items, "rest": rest }),
            None => json!({ "tuple": items }),
        }
    }

    fn reference(&mut self, r: &TsTypeRef) -> Value {
        let args = r.type_params.as_deref();
        match &r.type_name {
            TsEntityName::Ident(name) => self.named(name.sym.as_ref(), args),
            TsEntityName::TsQualifiedName(q) => match &q.left {
                TsEntityName::Ident(namespace) => {
                    let name = q.right.sym.as_ref();
                    match self.types.member(self.file, namespace.sym.as_ref(), name) {
                        Ok(Some(found)) => self.declared(name, found, args),
                        _ => self.unknown(&format!("{}.{name}", namespace.sym)),
                    }
                }
                _ => self.unknown("a type from a namespace"),
            },
        }
    }

    /// A type that some file declares, read where it is declared.
    fn declared(
        &mut self,
        name: &str,
        (file, locals): Found<'_>,
        args: Option<&TsTypeParamInstantiation>,
    ) -> Value {
        // The arguments are written where the type is used, so they are read there.
        let args: Vec<Value> = args.map_or(vec![], |p| p.params.iter().map(|a| self.read(a)).collect());
        let key = if file == 0 && args.is_empty() {
            name.to_string()
        } else {
            format!("{name}:{file}{}", if args.is_empty() { String::new() } else { json!(args).to_string() })
        };
        if self.open.contains(&key) {
            self.referred.insert(key.clone());
            return json!({ "ref": key });
        }
        if self.open.len() >= MAX_DEPTH {
            return self.unknown(name);
        }
        self.open.push(key.clone());
        let outer = (self.file, std::mem::take(&mut self.bound));
        self.file = file;
        let check = self.body(name, &locals, args);
        (self.file, self.bound) = outer;
        self.open.pop();
        if self.referred.contains(&key) {
            self.defs.insert(key, check.clone());
        }
        check
    }

    /// `Box<number>`: `T` stands for the check of `number` while `Box` is read.
    fn bind(&mut self, params: Option<&TsTypeParamDecl>, args: Vec<Value>) -> bool {
        let params = params.map_or(&[][..], |p| &p.params[..]);
        if args.len() > params.len() {
            return false;
        }
        let mut args = args.into_iter();
        for p in params {
            let check = match (args.next(), &p.default) {
                (Some(check), _) => check,
                (None, Some(default)) => self.read(default),
                (None, None) => return false,
            };
            self.bound.insert(p.name.sym.to_string(), check);
        }
        true
    }

    fn body(&mut self, name: &str, locals: &[Local<'_>], args: Vec<Value>) -> Value {
        match locals {
            [Local::Alias(a)] => {
                if !self.bind(a.type_params.as_deref(), args) {
                    return self.unknown(name);
                }
                self.read(&a.type_ann)
            }
            [Local::Enum(e)] if args.is_empty() => self.enumeration(e),
            [Local::Interface(first), ..] => {
                if !self.bind(first.type_params.as_deref(), args) {
                    return self.unknown(name);
                }
                let mut parts = vec![];
                // Interfaces of one name are one type.
                for local in locals {
                    let Local::Interface(i) = local else { return self.unknown(name) };
                    for e in &i.extends {
                        let args = e.type_args.as_deref();
                        parts.push(match e.expr.as_ref() {
                            Expr::Ident(base) => self.named(base.sym.as_ref(), args),
                            Expr::Member(MemberExpr { obj, prop: MemberProp::Ident(base), .. }) => {
                                let found = match obj.as_ref() {
                                    Expr::Ident(ns) => self.types.member(self.file, ns.sym.as_ref(), base.sym.as_ref()),
                                    _ => Err(()),
                                };
                                match found {
                                    Ok(Some(found)) => self.declared(base.sym.as_ref(), found, args),
                                    _ => self.unknown(base.sym.as_ref()),
                                }
                            }
                            _ => self.unknown("a type from a namespace"),
                        });
                    }
                    parts.push(self.members(&i.body.body));
                }
                self.all_of(parts)
            }
            _ => self.unknown(name),
        }
    }

    fn named(&mut self, name: &str, args: Option<&TsTypeParamInstantiation>) -> Value {
        if let Some(check) = self.bound.get(name).filter(|_| args.is_none()) {
            return check.clone();
        }
        match self.types.find(self.file, name) {
            Ok(Some(found)) => return self.declared(name, found, args),
            Err(()) => return self.unknown(name),
            Ok(None) => {}
        }
        let args: &[Box<TsType>] = args.map_or(&[], |p| &p.params);
        match (name, args) {
            ("Array" | "ReadonlyArray", [item]) => json!({ "array": self.read(item) }),
            ("Readonly", [inner]) => self.read(inner),
            ("Record", [_, value]) => json!({ "record": self.read(value) }),
            ("Partial" | "Required", [inner]) => {
                let inner = self.read(inner);
                self.change_fields(name, inner, |_, check| {
                    Some(if name == "Partial" { optional(check) } else { required(check) })
                })
            }
            ("Pick" | "Omit", [inner, keys]) => {
                let inner = self.read(inner);
                let Some(keys) = literals(&self.read(keys)) else { return self.unknown(name) };
                self.change_fields(name, inner, |key, check| {
                    (keys.iter().any(|k| k == key) == (name == "Pick")).then_some(check)
                })
            }
            _ => self.unknown(name),
        }
    }

    /// An object type with some of its fields changed or left out.
    fn change_fields(
        &mut self,
        name: &str,
        check: Value,
        change: impl Fn(&str, Value) -> Option<Value>,
    ) -> Value {
        let Value::Object(mut outer) = check else {
            // `Partial<Order>`, with `Order` already on the list.
            return if check == json!("any") { check } else { self.unknown(name) };
        };
        let Some(Value::Object(fields)) = outer.remove("object") else {
            return self.unknown(name);
        };
        let fields: Map<String, Value> = fields
            .into_iter()
            .filter_map(|(key, check)| change(&key, check).map(|c| (key, c)))
            .collect();
        json!({ "object": fields })
    }

    /// `A & B`, and an interface with what it extends.
    fn all_of(&mut self, mut parts: Vec<Value>) -> Value {
        if parts.len() == 1 {
            return parts.remove(0);
        }
        let mut all = Map::new();
        for part in parts {
            let Some(fields) = part.get("object").and_then(Value::as_object) else {
                return if part == json!("any") { part } else { self.unknown("a type made with &") };
            };
            for (key, check) in fields {
                // The later one is the narrower one, or TypeScript would complain.
                all.insert(key.clone(), check.clone());
            }
        }
        json!({ "object": all })
    }

    fn enumeration(&mut self, e: &TsEnumDecl) -> Value {
        let mut next = Some(0.0);
        let mut options = vec![];
        for m in &e.members {
            let value = match m.init.as_deref() {
                None => next.map(number),
                Some(Expr::Lit(Lit::Str(s))) => Some(json!(str_value(s))),
                Some(Expr::Lit(Lit::Num(n))) => Some(number(n.value)),
                Some(_) => None,
            };
            let Some(value) = value else { return self.unknown(e.id.sym.as_ref()) };
            next = value.as_f64().map(|v| v + 1.0);
            options.push(json!({ "literal": value }));
        }
        json!({ "union": options })
    }

    fn members(&mut self, members: &[TsTypeElement]) -> Value {
        let mut fields = Map::new();
        for m in members {
            match m {
                TsTypeElement::TsPropertySignature(p) if !p.computed => {
                    let key = match p.key.as_ref() {
                        Expr::Ident(i) => i.sym.to_string(),
                        Expr::Lit(Lit::Str(s)) => str_value(s),
                        Expr::Lit(Lit::Num(n)) => n.value.to_string(),
                        _ => return self.unknown("an object with computed names"),
                    };
                    let check = match &p.type_ann {
                        Some(t) => self.read(&t.type_ann),
                        None => self.unknown("no type"),
                    };
                    let check =
                        if p.optional { json!({ "union": [check, "undefined"] }) } else { check };
                    fields.insert(key, check);
                }
                TsTypeElement::TsIndexSignature(i) if members.len() == 1 => {
                    let value = match &i.type_ann {
                        Some(t) => self.read(&t.type_ann),
                        None => self.unknown("no type"),
                    };
                    return json!({ "record": value });
                }
                // Functions and constructors can't arrive as JSON.
                _ => return self.unknown("an object with methods or index signatures"),
            }
        }
        json!({ "object": fields })
    }
}

/// The check that a default value stands for: `limit = 10` is a number.
pub(crate) fn check_of_default(value: &Expr) -> Option<Value> {
    match super::classifier::unwrap_expr(value) {
        Expr::Lit(Lit::Str(_)) | Expr::Tpl(_) => Some(json!("string")),
        Expr::Lit(Lit::Num(_)) => Some(json!("number")),
        Expr::Unary(u) if u.op == UnaryOp::Minus => Some(json!("number")),
        Expr::Lit(Lit::Bool(_)) => Some(json!("boolean")),
        _ => None,
    }
}
