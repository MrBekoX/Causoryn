//! Callers declared more than once under different build configurations (`#[cfg(unix)] fn go`
//! and `#[cfg(windows)] fn go` are one node). A call that only some of the declarations make
//! exists only in the configurations of those declarations, so it is not `verified`; a call
//! every declaration makes (the same bare name in each body) is.

use std::collections::BTreeSet;

use syn::visit::Visit;
use syn::Expr;

use super::call_scopes::{expr_attrs, hoist_item, pattern_names, BindScope};
use super::cfgs::{gate_set, Gates};
use super::tables::{raw_name, NodeKey, Tables};

/// The gate a call made by only some declarations of its caller carries.
pub(super) const DECLARATION_GATE: &str = "(a declaration of the caller)";

#[derive(Default)]
pub(super) struct Alternatives {
    /// The gate sets of the declarations of the caller.
    pub(super) declarations: BTreeSet<Gates>,
    /// Bare names called in every declaration.
    pub(super) common: BTreeSet<String>,
}

/// The bare names a declaration's body calls, outside every subtree whose in-body `#[cfg]`
/// gates are not already among the declaration's own: a call made only under such a gate does
/// not exist in every configuration of the declaration, so it is not a call "the declaration
/// makes" (a gate the declaration itself carries, as in `#[cfg(unix)] mod m { #[cfg(unix)] .. }`,
/// holds wherever the declaration exists and is walked).
struct BareCalls<'a> {
    names: BTreeSet<String>,
    own: &'a Gates,
}

impl BareCalls<'_> {
    /// Whether a subtree carrying `attrs` exists in every configuration of the declaration.
    fn always(&self, attrs: &[syn::Attribute]) -> bool {
        gate_set(attrs).is_subset(self.own)
    }
}

impl<'ast> Visit<'ast> for BareCalls<'_> {
    fn visit_item(&mut self, _item: &'ast syn::Item) {}

    fn visit_expr(&mut self, expr: &'ast Expr) {
        if self.always(expr_attrs(expr)) {
            syn::visit::visit_expr(self, expr);
        }
    }

    fn visit_local(&mut self, local: &'ast syn::Local) {
        if self.always(&local.attrs) {
            syn::visit::visit_local(self, local);
        }
    }

    fn visit_arm(&mut self, arm: &'ast syn::Arm) {
        if self.always(&arm.attrs) {
            syn::visit::visit_arm(self, arm);
        }
    }

    fn visit_field_value(&mut self, field: &'ast syn::FieldValue) {
        if self.always(&field.attrs) {
            syn::visit::visit_field_value(self, field);
        }
    }

    // Macro tokens are never entered (`syn::visit` does not parse them), so a gated statement
    // macro contributes no name; the override only keeps that true if a walk is ever added.
    fn visit_stmt_macro(&mut self, mac: &'ast syn::StmtMacro) {
        if self.always(&mac.attrs) {
            syn::visit::visit_stmt_macro(self, mac);
        }
    }

    fn visit_expr_call(&mut self, call: &'ast syn::ExprCall) {
        if let Expr::Path(path) = &*call.func {
            if path.qself.is_none() && path.path.segments.len() == 1 {
                self.names.insert(raw_name(&path.path.segments[0].ident));
            }
        }
        syn::visit::visit_expr_call(self, call);
    }
}

/// Every name a declaration binds locally anywhere in its signature or body: parameters,
/// `let` and other pattern bindings, closure parameters, nested items and block-level `use`
/// (the helpers `CallVisitor` scopes with). A bare call to such a name may reach the binding
/// instead of the module's fn of that name, so the declaration does not "make" that call; the
/// walk ignores positions, so it only over-approximates (more caps, never fewer).
#[derive(Default)]
struct LocalNames {
    scope: BindScope,
}

impl<'ast> Visit<'ast> for LocalNames {
    fn visit_item(&mut self, _item: &'ast syn::Item) {}

    fn visit_block(&mut self, block: &'ast syn::Block) {
        for stmt in &block.stmts {
            if let syn::Stmt::Item(item) = stmt {
                hoist_item(item, &mut self.scope);
            }
        }
        syn::visit::visit_block(self, block);
    }

    fn visit_local(&mut self, local: &'ast syn::Local) {
        pattern_names(&local.pat, &mut self.scope);
        syn::visit::visit_local(self, local);
    }

    fn visit_arm(&mut self, arm: &'ast syn::Arm) {
        pattern_names(&arm.pat, &mut self.scope);
        syn::visit::visit_arm(self, arm);
    }

    fn visit_expr_let(&mut self, expr: &'ast syn::ExprLet) {
        pattern_names(&expr.pat, &mut self.scope);
        syn::visit::visit_expr_let(self, expr);
    }

    fn visit_expr_for_loop(&mut self, expr: &'ast syn::ExprForLoop) {
        pattern_names(&expr.pat, &mut self.scope);
        syn::visit::visit_expr_for_loop(self, expr);
    }

    fn visit_expr_closure(&mut self, closure: &'ast syn::ExprClosure) {
        for input in &closure.inputs {
            pattern_names(input, &mut self.scope);
        }
        syn::visit::visit_expr_closure(self, closure);
    }
}

/// Records one declaration of `caller` (its own gates and the bare names its body calls
/// that the declaration does not bind locally).
pub(super) fn note(
    tables: &mut Tables,
    caller: &NodeKey,
    own: &Gates,
    (sig, block): (&syn::Signature, &syn::Block),
) {
    let mut calls = BareCalls {
        names: BTreeSet::new(),
        own,
    };
    calls.visit_block(block);
    let mut locals = LocalNames::default();
    for input in &sig.inputs {
        match input {
            syn::FnArg::Typed(typed) => pattern_names(&typed.pat, &mut locals.scope),
            syn::FnArg::Receiver(_) => {
                locals.scope.names.insert("self".to_string());
            }
        }
    }
    locals.visit_block(block);
    let mut names = calls.names;
    if locals.scope.opaque {
        // A glob import or a pattern macro may bind any name.
        names.clear();
    } else {
        names.retain(|name| !locals.scope.names.contains(name));
    }
    record(tables, caller, own, names);
}

/// Records a trait method declared without a body: it is a declaration of the node that
/// calls nothing, so a default body under another alternative is one that only some
/// declarations make.
pub(super) fn note_bodyless(tables: &mut Tables, caller: &NodeKey, own: &Gates) {
    record(tables, caller, own, BTreeSet::new());
}

fn record(tables: &mut Tables, caller: &NodeKey, own: &Gates, calls: BTreeSet<String>) {
    match tables.alternatives.get_mut(caller) {
        Some(known) => {
            known.declarations.insert(own.clone());
            known.common.retain(|name| calls.contains(name));
        }
        None => {
            tables.alternatives.insert(
                caller.clone(),
                Alternatives {
                    declarations: BTreeSet::from([own.clone()]),
                    common: calls,
                },
            );
        }
    }
}

/// The names every declaration of `caller` calls, when its declarations differ in their gates.
pub(super) fn common_calls(tables: &Tables, caller: &NodeKey) -> Option<BTreeSet<String>> {
    let known = tables.alternatives.get(caller)?;
    (known.declarations.len() > 1).then(|| known.common.clone())
}
