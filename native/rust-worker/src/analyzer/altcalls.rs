//! Callers declared more than once under different build configurations (`#[cfg(unix)] fn go`
//! and `#[cfg(windows)] fn go` are one node). A call that only some of the declarations make
//! exists only in the configurations of those declarations, so it is not `verified`; a call
//! every declaration makes (the same bare name in each body) is.

use std::collections::BTreeSet;

use syn::visit::Visit;
use syn::Expr;

use super::cfgs::Gates;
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

struct BareCalls(BTreeSet<String>);

impl<'ast> Visit<'ast> for BareCalls {
    fn visit_item(&mut self, _item: &'ast syn::Item) {}

    fn visit_expr_call(&mut self, call: &'ast syn::ExprCall) {
        if let Expr::Path(path) = &*call.func {
            if path.qself.is_none() && path.path.segments.len() == 1 {
                self.0.insert(raw_name(&path.path.segments[0].ident));
            }
        }
        syn::visit::visit_expr_call(self, call);
    }
}

/// Records one declaration of `caller` (its own gates and the bare names its body calls).
pub(super) fn note(tables: &mut Tables, caller: &NodeKey, own: &Gates, block: &syn::Block) {
    let mut calls = BareCalls(BTreeSet::new());
    calls.visit_block(block);
    match tables.alternatives.get_mut(caller) {
        Some(known) => {
            known.declarations.insert(own.clone());
            known.common.retain(|name| calls.0.contains(name));
        }
        None => {
            tables.alternatives.insert(
                caller.clone(),
                Alternatives {
                    declarations: BTreeSet::from([own.clone()]),
                    common: calls.0,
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
