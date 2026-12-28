//! Finds a check that anyone can skip.
//!
//! An exported function that only calls server functions stays in the browser:
//!
//! ```ts
//! export async function adminClose(id: number) {
//!   const user = await me();
//!   if (user.role !== 'admin') throw new Error('Admins only');
//!   return closeAccount(id);
//! }
//! ```
//!
//! It reads like a guard, but a visitor can call `closeAccount` without it. What
//! gives it away: the answer of one server call decides about another.

use std::collections::{HashMap, HashSet};
use swc_core::common::SyntaxContext;
use swc_core::ecma::ast::*;
use swc_core::ecma::visit::{Visit, VisitWith};

use super::classifier::unwrap_expr;

pub(crate) struct Calls<'a> {
    pub top: SyntaxContext,
    /// Top-level names that call the server, in this file or imported.
    pub server: &'a HashSet<String>,
    /// Private functions of this file that ask the server and may throw.
    pub guards: &'a HashSet<String>,
}

impl Calls<'_> {
    /// The server function a call goes to: `me()`, `api.me()`.
    fn target(&self, call: &CallExpr) -> Option<String> {
        let Callee::Expr(callee) = &call.callee else { return None };
        match unwrap_expr(callee) {
            Expr::Ident(i) if self.is_top(i) && self.server.contains(i.sym.as_ref()) => {
                Some(i.sym.to_string())
            }
            Expr::Member(m) => match (unwrap_expr(&m.obj), &m.prop) {
                (Expr::Ident(o), MemberProp::Ident(p))
                    if self.is_top(o) && self.server.contains(o.sym.as_ref()) =>
                {
                    Some(p.sym.to_string())
                }
                _ => None,
            },
            _ => None,
        }
    }

    fn is_top(&self, i: &Ident) -> bool {
        i.ctxt == self.top
    }
}

/// `requireAdmin()`: a server function that says it throws, by its name.
fn is_named_guard(name: &str) -> bool {
    ["require", "assert", "ensure", "authorize"].iter().any(|p| {
        name.strip_prefix(p)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with(|c: char| c.is_ascii_uppercase()))
    })
}

type Local = (String, SyntaxContext);

struct Finder<'a, 'b> {
    calls: &'a Calls<'b>,
    /// Variables that hold an answer of the server.
    answers: HashSet<Local>,
    decided: bool,
    found: Option<String>,
}

/// Does `node` use an answer of the server, or ask for one?
struct Uses<'a, 'b> {
    calls: &'a Calls<'b>,
    answers: &'a HashSet<Local>,
    yes: bool,
}

impl Visit for Uses<'_, '_> {
    fn visit_ident(&mut self, i: &Ident) {
        self.yes |= self.answers.contains(&(i.sym.to_string(), i.ctxt));
    }
    fn visit_call_expr(&mut self, call: &CallExpr) {
        self.yes |= self.calls.target(call).is_some();
        call.visit_children_with(self);
    }
}

struct Bound(Vec<Local>);

impl Visit for Bound {
    fn visit_binding_ident(&mut self, b: &BindingIdent) {
        self.0.push((b.id.sym.to_string(), b.id.ctxt));
    }
    fn visit_expr(&mut self, _: &Expr) {}
}

impl Finder<'_, '_> {
    fn uses_answer(&self, expr: &Expr) -> bool {
        let mut uses = Uses { calls: self.calls, answers: &self.answers, yes: false };
        expr.visit_with(&mut uses);
        uses.yes
    }

    fn keep_answer(&mut self, target: &impl VisitWith<Bound>, value: &Expr) {
        if self.uses_answer(value) {
            let mut bound = Bound(vec![]);
            target.visit_with(&mut bound);
            self.answers.extend(bound.0);
        }
    }

    /// Everything after a condition on an answer counts as decided by it: the
    /// branches, and what follows an early `return` or `throw`.
    fn decide(&mut self, test: &Expr) {
        test.visit_with(self);
        self.decided |= self.uses_answer(test);
    }
}

impl Visit for Finder<'_, '_> {
    fn visit_var_declarator(&mut self, d: &VarDeclarator) {
        d.visit_children_with(self);
        if let Some(init) = &d.init {
            self.keep_answer(&d.name, init);
        }
    }

    fn visit_assign_expr(&mut self, a: &AssignExpr) {
        a.visit_children_with(self);
        self.keep_answer(&a.left, &a.right);
    }

    fn visit_if_stmt(&mut self, s: &IfStmt) {
        self.decide(&s.test);
        s.cons.visit_with(self);
        s.alt.visit_with(self);
    }

    fn visit_switch_stmt(&mut self, s: &SwitchStmt) {
        self.decide(&s.discriminant);
        s.cases.visit_with(self);
    }

    fn visit_cond_expr(&mut self, c: &CondExpr) {
        self.decide(&c.test);
        c.cons.visit_with(self);
        c.alt.visit_with(self);
    }

    fn visit_bin_expr(&mut self, b: &BinExpr) {
        if matches!(b.op, BinaryOp::LogicalAnd | BinaryOp::LogicalOr) {
            // `isAdmin && close(id)`. The left side of a longer test is no check
            // on the test's own right side, so only what follows is decided.
            b.left.visit_with(self);
            let before = self.decided;
            self.decided |= self.uses_answer(&b.left);
            b.right.visit_with(self);
            self.decided = before;
        } else {
            b.visit_children_with(self);
        }
    }

    fn visit_expr_stmt(&mut self, s: &ExprStmt) {
        s.visit_children_with(self);
        let expr = match unwrap_expr(&s.expr) {
            Expr::Await(a) => unwrap_expr(&a.arg),
            other => other,
        };
        let Expr::Call(call) = expr else { return };
        self.decided |= self.calls.target(call).is_some_and(|name| is_named_guard(&name));
    }

    fn visit_call_expr(&mut self, call: &CallExpr) {
        call.visit_children_with(self);
        if let Some(name) = self.calls.target(call) {
            if self.decided && self.found.is_none() {
                self.found = Some(name);
            }
        }
        if let Callee::Expr(callee) = &call.callee {
            if let Expr::Ident(i) = unwrap_expr(callee) {
                self.decided |= self.calls.is_top(i) && self.calls.guards.contains(i.sym.as_ref());
            }
        }
    }
}

/// The server function that is only called when an earlier answer allows it.
pub(crate) fn guarded_call(item: &ModuleItem, calls: &Calls) -> Option<String> {
    let mut finder = Finder { calls, answers: HashSet::new(), decided: false, found: None };
    item.visit_with(&mut finder);
    finder.found
}

/// Does it ask the server something and throw? Then calling it is a check.
pub(crate) fn is_guard(item: &ModuleItem, calls: &Calls) -> bool {
    struct Throws(bool);
    impl Visit for Throws {
        fn visit_throw_stmt(&mut self, _: &ThrowStmt) {
            self.0 = true;
        }
    }
    let mut throws = Throws(false);
    item.visit_with(&mut throws);
    let answers = HashSet::new();
    let mut uses = Uses { calls, answers: &answers, yes: false };
    item.visit_with(&mut uses);
    throws.0 && uses.yes
}

/// Which names of each import call the server: from `./api.blazefw`, `me`.
pub(crate) type CallImports = HashMap<String, Option<HashSet<String>>>;
