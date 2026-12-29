use std::collections::HashSet;
use swc_core::common::SyntaxContext;
use swc_core::ecma::ast::{
    CallExpr, Callee, Expr, Ident, ImportDecl, Lit, MemberExpr, MemberProp, TsType, TsTypeAnn,
    UnaryExpr, UnaryOp,
};
use swc_core::ecma::visit::{Visit, VisitWith};
use crate::slicer::classifier::unwrap_expr;
use crate::triggers::{is_server_module, Trigger, SERVER_ENV_TRIGGERS};

/// Walks the AST and collects server-only triggers:
/// - `process.env` access
/// - imports from known server/database packages
pub struct SecretScanner {
    pub triggers: Vec<Trigger>,
    /// See `CapabilityScanner::globals`.
    globals: Option<SyntaxContext>,
    /// Import specifiers the caller knows lead to server code.
    server_sources: HashSet<String>,
}

impl SecretScanner {
    pub fn new() -> Self {
        Self { triggers: vec![], globals: None, server_sources: HashSet::new() }
    }

    /// Scanner for a module that has been through SWC's resolver.
    pub fn for_globals(globals: SyntaxContext, server_sources: HashSet<String>) -> Self {
        Self { triggers: vec![], globals: Some(globals), server_sources }
    }

    fn is_env_global(&self, ident: &Ident) -> bool {
        SERVER_ENV_TRIGGERS.contains(&ident.sym.as_ref())
            && self.globals.is_none_or(|g| ident.ctxt == g)
    }

    /// Returns true if any server triggers were detected.
    pub fn is_server_only(&self) -> bool {
        !self.triggers.is_empty()
    }

    fn check_import(&mut self, src: &str) {
        if is_server_module(src) || self.server_sources.contains(src) {
            self.triggers.push(Trigger::Server(src.to_string()));
        }
    }
}

/// Source text of a string literal, without its quotes.
pub(crate) fn str_value(s: &swc_core::ecma::ast::Str) -> String {
    s.value.to_string_lossy().into_owned()
}

/// The module name in `import("x")`, `require("x")` or the same with backquotes.
pub(crate) fn literal_specifier(expr: &Expr) -> Option<String> {
    match expr {
        Expr::Lit(Lit::Str(s)) => Some(str_value(s)),
        Expr::Tpl(t) if t.exprs.is_empty() => {
            t.quasis.first().map(|q| q.raw.to_string())
        }
        _ => None,
    }
}

/// `process.env.NODE_ENV`, which bundlers replace with a plain string.
fn is_node_env(expr: &MemberExpr) -> bool {
    let MemberProp::Ident(leaf) = &expr.prop else { return false };
    let Expr::Member(env) = expr.obj.as_ref() else { return false };
    let MemberProp::Ident(env_prop) = &env.prop else { return false };
    leaf.sym.as_ref() == "NODE_ENV"
        && env_prop.sym.as_ref() == "env"
        && matches!(env.obj.as_ref(), Expr::Ident(p) if p.sym.as_ref() == "process")
}

/// The property name in `a.b` and `a["b"]`.
pub(crate) fn static_prop(prop: &MemberProp) -> Option<String> {
    match prop {
        MemberProp::Ident(i) => Some(i.sym.to_string()),
        MemberProp::Computed(c) => literal_specifier(&c.expr),
        MemberProp::PrivateName(_) => None,
    }
}

impl Visit for SecretScanner {
    fn visit_ts_type(&mut self, _: &TsType) {}
    fn visit_ts_type_ann(&mut self, _: &TsTypeAnn) {}

    fn visit_unary_expr(&mut self, expr: &UnaryExpr) {
        if expr.op == UnaryOp::TypeOf && matches!(expr.arg.as_ref(), Expr::Ident(_)) {
            return;
        }
        expr.visit_children_with(self);
    }

    /// Catches: import pg from 'pg'  /  import { PrismaClient } from '@prisma/client'
    fn visit_import_decl(&mut self, decl: &ImportDecl) {
        if !decl.type_only {
            self.check_import(&str_value(&decl.src));
        }
    }

    /// Catches: require('pg') and await import('node:fs')
    fn visit_call_expr(&mut self, call: &CallExpr) {
        let loads_module = match &call.callee {
            Callee::Import(_) => true,
            Callee::Expr(e) => matches!(e.as_ref(), Expr::Ident(i) if i.sym.as_ref() == "require"),
            _ => false,
        };
        if loads_module {
            if let Some(src) = call.args.first().and_then(|a| literal_specifier(&a.expr)) {
                self.check_import(&src);
            }
        }
        call.visit_children_with(self);
    }

    fn visit_member_expr(&mut self, expr: &MemberExpr) {
        if is_node_env(expr) {
            return;
        }
        // `globalThis.process`: the name is a property here, not an identifier.
        if let (Expr::Ident(obj), Some(prop)) = (unwrap_expr(&expr.obj), static_prop(&expr.prop)) {
            let is_global = matches!(obj.sym.as_ref(), "globalThis" | "global" | "self")
                && self.globals.is_none_or(|g| obj.ctxt == g);
            if is_global && SERVER_ENV_TRIGGERS.contains(&prop.as_str()) {
                self.triggers.push(Trigger::Server(prop));
            }
        }
        expr.visit_children_with(self);
    }

    /// Catches every other use of `process`: `process.env.X`, `const { X } = process.env`.
    fn visit_ident(&mut self, ident: &Ident) {
        if self.is_env_global(ident) {
            self.triggers.push(Trigger::Server(ident.sym.to_string()));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use swc_core::common::{FileName, SourceMap, sync::Lrc};
    use swc_core::ecma::parser::{lexer::Lexer, Parser, StringInput, Syntax};

    fn scan(src: &str) -> SecretScanner {
        let cm: Lrc<SourceMap> = Default::default();
        let fm = cm.new_source_file(FileName::Anon.into(), src.to_string());
        let lexer = Lexer::new(
            Syntax::Es(Default::default()),
            Default::default(),
            StringInput::from(&*fm),
            None,
        );
        let mut parser = Parser::new_from(lexer);
        let module = parser.parse_module().expect("failed to parse");

        let mut scanner = SecretScanner::new();
        scanner.visit_module(&module);
        scanner
    }

    #[test]
    fn detects_process_env() {
        let s = scan("const url = process.env.DATABASE_URL;");
        assert!(s.is_server_only());
        assert!(s.triggers.iter().any(|t| t == &Trigger::Server("process".into())));
    }

    #[test]
    fn detects_pg_import() {
        let s = scan("import pg from 'pg';");
        assert!(s.is_server_only());
        assert!(s.triggers.iter().any(|t| t == &Trigger::Server("pg".into())));
    }

    #[test]
    fn detects_prisma_import() {
        let s = scan("import { PrismaClient } from '@prisma/client';");
        assert!(s.is_server_only());
        assert!(s.triggers.iter().any(|t| t == &Trigger::Server("@prisma/client".into())));
    }

    #[test]
    fn detects_require_fs() {
        let s = scan("const fs = require('fs');");
        assert!(s.is_server_only());
        assert!(s.triggers.iter().any(|t| t == &Trigger::Server("fs".into())));
    }

    #[test]
    fn detects_node_protocol_import() {
        let s = scan("import { readFile } from 'node:fs';");
        assert!(s.is_server_only());
    }

    #[test]
    fn clean_client_module_has_no_server_triggers() {
        let s = scan("const x = document.title;");
        assert!(!s.is_server_only());
        assert!(s.triggers.is_empty());
    }
}
