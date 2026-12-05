//! Cyclomatic complexity (WP9c): `attributes.cyclomatic` = 1 + the decision points of a body.
//!
//! The decision points are counted by `CallVisitor` (`calls.rs`) in the same walk that collects
//! the calls: no second visitor, no second parse and no recursion beyond the existing walk (so
//! the nesting guard of `nesting.rs` still bounds the stack). This module holds the per-construct
//! rules and the node bookkeeping.
//!
//! Counted, each occurrence once: `if` (an `else if` is a nested `if`, an `if let` is an `if`),
//! `let ... else`, `while` (and `while let`), `loop`, `for`, every `match` arm except a bare `_`
//! (an or-pattern arm is one arm; a guard counts one more), and the short-circuit operators
//! `&&` / `||`. Not counted: `?`, `break` / `continue` / `return`, plain `else`.
//!
//! Nested bodies: closures and `async` blocks are not nodes, so their decision points count
//! toward the enclosing node. Nested `fn` / `impl` / `trait` / `mod` items are neither nodes nor
//! walked (`nested-fn-items`), so their decision points are counted nowhere. Only the `assert*!`
//! macros are parsed by the walk; every other macro body is opaque and counts nothing.
//!
//! Bounds: one linear pass per body (a body is walked once; bodies never overlap). The value is
//! capped at `MAX_CYCLOMATIC` without any diagnostic. A node that several bodies share (one
//! method name in two impl blocks) is already one node with a widened span; its value is
//! `1 + D1 + D2 ...`, capped.

use serde_json::json;
use syn::{BinOp, Pat};

use super::tables::{NodeKey, Tables};

/// Cap of `attributes.cyclomatic` (spec section 4).
pub(super) const MAX_CYCLOMATIC: usize = 100_000;

/// Decision points of one `match` arm: +1 unless its pattern is exactly `_`, +1 more for a guard.
pub(super) fn arm_decisions(arm: &syn::Arm) -> usize {
    let (pattern, guard) = match &arm.pat {
        Pat::Guard(guarded) => (&*guarded.pat, 1),
        other => (other, 0),
    };
    guard + usize::from(!matches!(pattern, Pat::Wild(_)))
}

/// `let PAT = EXPR else { ... };` counts one decision point.
pub(super) fn let_else_decisions(local: &syn::Local) -> usize {
    usize::from(
        local
            .init
            .as_ref()
            .is_some_and(|init| init.diverge.is_some()),
    )
}

/// `&&` and `||` count one decision point each.
pub(super) fn short_circuit_decisions(op: &BinOp) -> usize {
    usize::from(matches!(op, BinOp::And(_) | BinOp::Or(_)))
}

/// Adds the decision points of one walked body to its node: `1 + decisions`, or, when an earlier
/// body already set the value of this (shared) node, the sum over all its bodies. Capped at
/// `MAX_CYCLOMATIC`. A key without a node is ignored (the declaration pass did not model it).
pub(super) fn record(tables: &mut Tables, key: &NodeKey, decisions: usize) {
    let Some(node) = tables.nodes.get_mut(key) else {
        return;
    };
    let total = match node["attributes"]["cyclomatic"].as_u64() {
        Some(earlier) => earlier as usize + decisions,
        None => 1 + decisions,
    };
    node["attributes"]["cyclomatic"] = json!(total.min(MAX_CYCLOMATIC));
}
