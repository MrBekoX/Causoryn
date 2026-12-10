//! Walk of a fn body for registrations (`route_scan.rs`): the lexical scopes of the body (a
//! handler or `configure` name that a block-level `use`, a `let` or a parameter binds is not
//! the module-level fn), the Rocket instances built in the body, and the statements, `if`
//! branches and arms that exist only in some build configurations.

use std::collections::BTreeSet;

use syn::punctuated::Punctuated;
use syn::visit::Visit;
use syn::{Expr, ExprMethodCall, Item, Pat, Token};

use super::call_scopes::{expr_attrs, hoist_item, pattern_names, BindScope};
use super::cfgs::is_gated;
use super::route_scan::{
    ends_with, flatten, is_rocket_ctor, path_names, unwrap_expr, Cx, RegScope, RegVisitor, Regs,
};
use super::tables::raw_name;

/// Whether a condition contains a `cfg!(..)` macro (the branches it selects exist only in
/// some build configurations).
fn has_cfg_macro(expr: &Expr) -> bool {
    struct Finder(bool);
    impl<'ast> Visit<'ast> for Finder {
        fn visit_macro(&mut self, mac: &'ast syn::Macro) {
            if mac.path.is_ident("cfg") {
                self.0 = true;
            }
        }
    }
    let mut finder = Finder(false);
    finder.visit_expr(expr);
    finder.0
}

impl RegVisitor<'_, '_> {
    /// Binds the names of a pattern in the innermost scope; `rocket` when the value is a
    /// Rocket instance built here and the pattern is one name.
    fn bind_pat(&mut self, pat: &Pat, rocket: bool) {
        let Some(scope) = self.scopes.last_mut() else {
            return;
        };
        let mut bound = BindScope::default();
        pattern_names(pat, &mut bound);
        for name in &bound.names {
            scope.rocket.remove(name);
        }
        if rocket {
            if let Pat::Ident(ident) = pat {
                scope.rocket.insert(raw_name(&ident.ident));
            }
        }
        scope.bind.names.extend(bound.names);
        scope.bind.opaque |= bound.opaque;
    }

    fn gated<R>(&mut self, gated: bool, body: impl FnOnce(&mut Self) -> R) -> R {
        self.gate_depth += usize::from(gated);
        let out = body(self);
        self.gate_depth -= usize::from(gated);
        out
    }

    fn scoped<R>(&mut self, body: impl FnOnce(&mut Self) -> R) -> R {
        self.scopes.push(RegScope::default());
        let out = body(self);
        self.scopes.pop();
        out
    }
}

impl<'a, 'r, 'ast> Visit<'ast> for RegVisitor<'a, 'r> {
    fn visit_item(&mut self, _item: &'ast Item) {}

    /// A block is a scope: its items (and `use`s) are visible in all of it.
    fn visit_block(&mut self, block: &'ast syn::Block) {
        let mut scope = RegScope::default();
        for stmt in &block.stmts {
            if let syn::Stmt::Item(item) = stmt {
                hoist_item(item, &mut scope.bind);
            }
        }
        self.scopes.push(scope);
        for stmt in &block.stmts {
            self.visit_stmt(stmt);
        }
        self.scopes.pop();
    }

    fn visit_expr(&mut self, expr: &'ast Expr) {
        let gated = expr_attrs(expr)
            .iter()
            .any(|attr| is_gated(std::slice::from_ref(attr)));
        self.gated(gated, |this| syn::visit::visit_expr(this, expr));
    }

    fn visit_stmt_macro(&mut self, mac: &'ast syn::StmtMacro) {
        let gated = mac
            .attrs
            .iter()
            .any(|attr| is_gated(std::slice::from_ref(attr)));
        self.gated(gated, |this| syn::visit::visit_stmt_macro(this, mac));
    }

    /// `let PAT = EXPR;`: the initializer does not see the pattern's bindings.
    fn visit_local(&mut self, local: &'ast syn::Local) {
        let gated = is_gated(&local.attrs);
        let mut rocket = false;
        if let Some(init) = &local.init {
            rocket = self.is_rocket_root(&init.expr);
            self.gated(gated, |this| {
                this.visit_expr(&init.expr);
                if let Some((_, diverge)) = &init.diverge {
                    this.visit_expr(diverge);
                }
            });
        }
        self.bind_pat(&local.pat, rocket);
    }

    /// `if`: the bindings of an `if let` condition are visible in the then-block; the branches
    /// of an `if cfg!(..)` exist in some configurations only.
    fn visit_expr_if(&mut self, expr: &'ast syn::ExprIf) {
        let gated = has_cfg_macro(&expr.cond);
        self.scoped(|this| {
            this.visit_expr(&expr.cond);
            this.gated(gated, |this| this.visit_block(&expr.then_branch));
        });
        if let Some((_, otherwise)) = &expr.else_branch {
            self.gated(gated, |this| this.visit_expr(otherwise));
        }
    }

    fn visit_expr_while(&mut self, expr: &'ast syn::ExprWhile) {
        self.scoped(|this| {
            this.visit_expr(&expr.cond);
            this.visit_block(&expr.body);
        });
    }

    fn visit_expr_for_loop(&mut self, expr: &'ast syn::ExprForLoop) {
        self.visit_expr(&expr.expr);
        self.scoped(|this| {
            this.bind_pat(&expr.pat, false);
            this.visit_block(&expr.body);
        });
    }

    fn visit_expr_let(&mut self, expr: &'ast syn::ExprLet) {
        self.visit_expr(&expr.expr);
        self.bind_pat(&expr.pat, false);
    }

    fn visit_expr_closure(&mut self, closure: &'ast syn::ExprClosure) {
        self.scoped(|this| {
            for input in &closure.inputs {
                this.bind_pat(input, false);
            }
            this.visit_expr(&closure.body);
        });
    }

    fn visit_arm(&mut self, arm: &'ast syn::Arm) {
        let gated = is_gated(&arm.attrs);
        self.gated(gated, |this| {
            this.scoped(|this| {
                this.bind_pat(&arm.pat, false);
                this.visit_expr(&arm.body);
            })
        });
    }

    fn visit_expr_call(&mut self, call: &'ast syn::ExprCall) {
        if let Expr::Path(func) = unwrap_expr(&call.func) {
            let names = path_names(&func.path);
            if ends_with(&names, &["HttpServer", "new"])
                || is_rocket_ctor(&names)
                || ends_with(&names, &["rocket", "ignite"])
            {
                self.regs.seen = true;
            }
        }
        syn::visit::visit_expr_call(self, call);
    }

    fn visit_expr_method_call(&mut self, call: &'ast ExprMethodCall) {
        let (calls, start) = flatten(call);
        let has_mount = calls
            .iter()
            .any(|c| c.args.len() == 2 && c.method == "mount");
        let container = self.start_container(start);
        if container.is_none() && !has_mount {
            syn::visit::visit_expr_method_call(self, call);
            return;
        }
        let container = container.unwrap_or_else(|| self.unknown_container());
        let rooted = self.is_rocket_root(start);
        let outer = std::mem::replace(&mut self.rocket_chain, rooted);
        self.eval_calls(&calls, &container);
        self.rocket_chain = outer;
        self.visit_expr(start);
    }

    fn visit_macro(&mut self, mac: &'ast syn::Macro) {
        // A `routes![..]` that is not the argument of a `mount(..)`: mounted somewhere unreadable.
        if mac
            .path
            .segments
            .last()
            .is_some_and(|segment| segment.ident == "routes")
        {
            self.regs.seen = true;
            let container = self.unmounted_container();
            if let Ok(paths) =
                mac.parse_body_with(Punctuated::<syn::Path, Token![,]>::parse_terminated)
            {
                for path in &paths {
                    self.handler(path, &container);
                }
            }
        }
    }
}

pub(super) fn scan_fn(regs: &mut Regs, cx: &Cx, sig: &syn::Signature, block: &syn::Block) {
    let mut cfg_params = BTreeSet::new();
    let mut params = RegScope::default();
    for input in &sig.inputs {
        match input {
            syn::FnArg::Typed(typed) => {
                pattern_names(&typed.pat, &mut params.bind);
                if let syn::Pat::Ident(ident) = &*typed.pat {
                    if super::route_scan::is_service_config(&typed.ty) {
                        cfg_params.insert(raw_name(&ident.ident));
                        regs.seen = true;
                    }
                }
            }
            syn::FnArg::Receiver(_) => {
                params.bind.names.insert("self".to_string());
            }
        }
    }
    let mut visitor = RegVisitor {
        cx,
        cfg_params,
        regs,
        scopes: vec![params],
        gate_depth: 0,
        rocket_chain: false,
    };
    visitor.visit_block(block);
}
