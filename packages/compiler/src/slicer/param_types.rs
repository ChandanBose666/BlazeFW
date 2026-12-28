//! Turns the declared types of a server function's parameters into checks that
//! run when a call arrives. TypeScript's types are gone by then, and the caller
//! may be anyone, so `getUser(id: string)` can receive `{ "$ne": null }`.
//!
//! The result is plain JSON, read by `checkArgs` in `@blazefw/server`:
//!
//! - `"string"`, `"number"`, `"boolean"`, `"null"`, `"undefined"`, `"any"`
//! - `{ "literal": 1 }`, `{ "array": T }`, `{ "record": T }`, `{ "union": [T, ...] }`
//! - `{ "object": { "name": T, ... } }`
//!
//! Only types written in the same file can be followed. The rest become `"any"`
//! and are listed, so that the build can say what it doesn't check.

use std::collections::HashMap;
use serde_json::{json, Map, Value};
use swc_core::ecma::ast::*;

use crate::secret_scanner::str_value;

/// Type aliases and interfaces declared in the file.
pub(crate) struct LocalTypes<'a>(HashMap<&'a str, Local<'a>>);

#[derive(Clone, Copy)]
enum Local<'a> {
    Alias(&'a TsTypeAliasDecl),
    Interface(&'a TsInterfaceDecl),
}

impl<'a> LocalTypes<'a> {
    pub fn new(module: &'a Module) -> Self {
        let mut types = HashMap::new();
        for item in &module.body {
            let decl = match item {
                ModuleItem::Stmt(Stmt::Decl(d)) => d,
                ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(e)) => &e.decl,
                _ => continue,
            };
            match decl {
                Decl::TsTypeAlias(a) => types.insert(a.id.sym.as_ref(), Local::Alias(a)),
                Decl::TsInterface(i) => types.insert(i.id.sym.as_ref(), Local::Interface(i)),
                _ => continue,
            };
        }
        Self(types)
    }

    /// The check for one parameter, and the names of the types it can't follow.
    pub fn check(&self, ty: Option<&TsType>) -> (Value, Vec<String>) {
        let mut reader = Reader { types: self, open: vec![], unknown: vec![] };
        let check = match ty {
            Some(ty) => reader.read(ty),
            None => reader.unknown("no type"),
        };
        reader.unknown.sort();
        reader.unknown.dedup();
        (check, reader.unknown)
    }
}

struct Reader<'a, 'b> {
    types: &'b LocalTypes<'a>,
    /// Names being read right now. A type that contains itself ends here.
    open: Vec<String>,
    unknown: Vec<String>,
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
            TsType::TsTypeLit(l) => self.members(&l.members),
            TsType::TsTypeRef(r) => self.reference(r),
            _ => self.unknown("a type the compiler doesn't read"),
        }
    }

    fn reference(&mut self, r: &TsTypeRef) -> Value {
        let TsEntityName::Ident(name) = &r.type_name else {
            return self.unknown("a type from another module");
        };
        let name = name.sym.as_ref();
        let args: &[Box<TsType>] = r.type_params.as_ref().map_or(&[], |p| &p.params);
        if let Some(local) = self.types.0.get(name).copied() {
            if self.open.iter().any(|n| n == name) {
                return self.unknown(name);
            }
            self.open.push(name.to_string());
            let check = match local {
                Local::Alias(a) if a.type_params.is_none() => self.read(&a.type_ann),
                Local::Interface(i) if i.type_params.is_none() && i.extends.is_empty() => {
                    self.members(&i.body.body)
                }
                _ => self.unknown(name),
            };
            self.open.pop();
            return check;
        }
        match (name, args) {
            ("Array" | "ReadonlyArray", [item]) => json!({ "array": self.read(item) }),
            ("Readonly", [inner]) => self.read(inner),
            ("Record", [_, value]) => json!({ "record": self.read(value) }),
            _ => self.unknown(name),
        }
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
