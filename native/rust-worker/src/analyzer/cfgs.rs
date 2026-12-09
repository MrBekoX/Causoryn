//! Build-configuration gates (`#[cfg(..)]`, `#![cfg(..)]`, `#[cfg_attr(.., cfg(..))]`).
//!
//! The graph is a view of the code in every build configuration, so a fact that holds only
//! in some of them is never `verified`. `cfg(test)` alone is not such a gate for the facts of
//! the analysis: the test build compiles it and the Test intelligence needs it (Reference,
//! "Conditional compilation": a `cfg(test)` item exists exactly when the crate is built for
//! the test harness). Every other predicate (`unix`, `windows`, `feature = ".."`, `not(..)`,
//! `all(test, ..)`, `debug_assertions`, an unknown `--cfg` flag) is a gate.

use std::collections::BTreeSet;

use syn::punctuated::Punctuated;
use syn::{Attribute, Meta, Token};

/// The token text of a predicate with its whitespace removed (`not ( unix )` -> `not(unix)`).
fn normalized(tokens: &proc_macro2::TokenStream) -> String {
    tokens
        .to_string()
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect()
}

/// The predicate of a `#[cfg(PRED)]` attribute (`None` for any other attribute).
fn cfg_predicate(attr: &Attribute) -> Option<String> {
    if !attr.path().is_ident("cfg") {
        return None;
    }
    match &attr.meta {
        Meta::List(list) => Some(normalized(&list.tokens)),
        _ => None,
    }
}

/// Whether `attr` is a `cfg_attr` that can add a `cfg` or a `path` attribute (the item then
/// exists, or lives in a file, only in some configurations).
fn cfg_attr_gates(attr: &Attribute) -> bool {
    if !attr.path().is_ident("cfg_attr") {
        return false;
    }
    let Ok(parts) = attr.parse_args_with(Punctuated::<Meta, Token![,]>::parse_terminated) else {
        // Unreadable arguments: the worker cannot tell what the attribute adds.
        return true;
    };
    parts.iter().skip(1).any(|meta| {
        let path = meta.path();
        path.is_ident("cfg") || path.is_ident("cfg_attr") || path.is_ident("path")
    })
}

/// The predicates of the configuration gates in `attrs`, as normalized token text; an item
/// that carries `cfg(test)` only has none. A `cfg_attr` gate appears as `cfg_attr`.
pub(super) fn gate_predicates(attrs: &[Attribute]) -> Vec<String> {
    let mut found = Vec::new();
    for attr in attrs {
        if let Some(predicate) = cfg_predicate(attr) {
            if predicate != "test" {
                found.push(predicate);
            }
        } else if cfg_attr_gates(attr) {
            found.push(match &attr.meta {
                Meta::List(list) => format!("cfg_attr({})", normalized(&list.tokens)),
                _ => "cfg_attr".to_string(),
            });
        }
    }
    found
}

/// The set of gate predicates (normalized text) of an item or of a chain of enclosing modules.
/// Two facts are compared by the text of their predicates only (no cfg logic beyond the
/// `P` / `not(P)` pair of `alternatives_exhaust`).
pub(super) type Gates = BTreeSet<String>;

pub(super) fn gate_set(attrs: &[Attribute]) -> Gates {
    gate_predicates(attrs).into_iter().collect()
}

/// `a` plus `b`.
pub(super) fn union(a: &Gates, b: &Gates) -> Gates {
    a.union(b).cloned().collect()
}

/// Whether the item exists only in some build configurations (`cfg(test)` is not a gate).
pub(super) fn is_gated(attrs: &[Attribute]) -> bool {
    attrs.iter().any(|attr| {
        cfg_predicate(attr).is_some_and(|predicate| predicate != "test") || cfg_attr_gates(attr)
    })
}

/// Whether two alternative declarations of one name together cover every configuration: the
/// predicate `P` and `not(P)` (the same token text), the only two alternatives of one name.
pub(super) fn alternatives_exhaust(gates: &[Vec<String>]) -> bool {
    gates.iter().any(|one| {
        let [only] = one.as_slice() else {
            return false;
        };
        gates.iter().any(|other| {
            matches!(other.as_slice(), [second]
                if *second == format!("not({only})") || *only == format!("not({second})"))
        })
    })
}
