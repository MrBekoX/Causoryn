//! Lexical scopes of a fn body for call resolution: which names a block, a pattern or a
//! parameter list binds (Reference `names.scopes.*`), so a bare call is never `verified` to a
//! module-level fn that a local binding hides.

use std::collections::BTreeSet;

use syn::{Attribute, Expr, Item, Pat};

use super::tables::raw_name;
use super::uses::flatten_use;

/// Names bound in one lexical scope of a body (Reference "Scopes"): the pattern bindings and
/// the items of a block, the parameters of a fn or closure, the bindings of an `if let` /
/// `while let` / `for` / `match` arm.
#[derive(Default)]
pub(super) struct BindScope {
    pub(super) names: BTreeSet<String>,
    /// The scope may bind names the walker cannot list (a glob import or a pattern macro in
    /// the block): every bare name may be shadowed in it.
    pub(super) opaque: bool,
}

/// Ident, glob and macro bindings of one block-level item (items are in scope in the whole
/// block, before and after their declaration: Reference `names.scopes.items.statement`).
pub(super) fn hoist_item(item: &Item, scope: &mut BindScope) {
    match item {
        Item::Fn(f) => {
            scope.names.insert(raw_name(&f.sig.ident));
        }
        Item::Const(c) => {
            scope.names.insert(raw_name(&c.ident));
        }
        Item::Static(st) => {
            scope.names.insert(raw_name(&st.ident));
        }
        Item::Struct(st) => {
            if !matches!(st.fields, syn::Fields::Named(_)) {
                scope.names.insert(raw_name(&st.ident));
            }
        }
        Item::ForeignMod(block) => {
            for foreign in &block.items {
                match foreign {
                    syn::ForeignItem::Fn(f) => {
                        scope.names.insert(raw_name(&f.sig.ident));
                    }
                    syn::ForeignItem::Static(st) => {
                        scope.names.insert(raw_name(&st.ident));
                    }
                    _ => scope.opaque = true,
                }
            }
        }
        Item::Use(u) => {
            let mut leaves = Vec::new();
            let complete = flatten_use(
                &u.tree,
                u.leading_colon.is_some(),
                "",
                (0, 0),
                4096,
                &mut leaves,
            );
            if !complete {
                scope.opaque = true;
            }
            for leaf in leaves {
                if leaf.glob {
                    scope.opaque = true;
                } else if let Some(alias) = leaf.alias {
                    scope.names.insert(alias);
                }
            }
        }
        _ => {}
    }
}

/// The outer attributes of an expression, for every `syn::Expr` variant of syn 3 that has an
/// `attrs` field. The list is exhaustive on purpose: a `#[cfg]` on any expression (a `return`,
/// a `break`, an operand, an array or tuple element, a call argument) gates the calls inside it.
/// The only variant left out is `Verbatim` (tokens syn could not parse: no attributes) and the
/// variants a later syn adds to this non-exhaustive enum; a syn bump must re-list them here.
pub(super) fn expr_attrs(expr: &Expr) -> &[Attribute] {
    match expr {
        Expr::Array(e) => &e.attrs,
        Expr::Assign(e) => &e.attrs,
        Expr::Async(e) => &e.attrs,
        Expr::Await(e) => &e.attrs,
        Expr::Binary(e) => &e.attrs,
        Expr::Block(e) => &e.attrs,
        Expr::Break(e) => &e.attrs,
        Expr::Call(e) => &e.attrs,
        Expr::Cast(e) => &e.attrs,
        Expr::Closure(e) => &e.attrs,
        Expr::Const(e) => &e.attrs,
        Expr::Continue(e) => &e.attrs,
        Expr::Field(e) => &e.attrs,
        Expr::ForLoop(e) => &e.attrs,
        Expr::Group(e) => &e.attrs,
        Expr::If(e) => &e.attrs,
        Expr::Index(e) => &e.attrs,
        Expr::Infer(e) => &e.attrs,
        Expr::Let(e) => &e.attrs,
        Expr::Lit(e) => &e.attrs,
        Expr::Loop(e) => &e.attrs,
        Expr::Macro(e) => &e.attrs,
        Expr::Match(e) => &e.attrs,
        Expr::MethodCall(e) => &e.attrs,
        Expr::Paren(e) => &e.attrs,
        Expr::Path(e) => &e.attrs,
        Expr::Range(e) => &e.attrs,
        Expr::RawAddr(e) => &e.attrs,
        Expr::Reference(e) => &e.attrs,
        Expr::Repeat(e) => &e.attrs,
        Expr::Return(e) => &e.attrs,
        Expr::Struct(e) => &e.attrs,
        Expr::Try(e) => &e.attrs,
        Expr::TryBlock(e) => &e.attrs,
        Expr::Tuple(e) => &e.attrs,
        Expr::Unary(e) => &e.attrs,
        Expr::Unsafe(e) => &e.attrs,
        Expr::While(e) => &e.attrs,
        Expr::Yield(e) => &e.attrs,
        Expr::Verbatim(_) => &[],
        _ => &[],
    }
}

/// Every name a pattern binds, added to `scope` (a pattern macro makes the scope opaque).
pub(super) fn pattern_names(pat: &Pat, scope: &mut BindScope) {
    match pat {
        Pat::Ident(ident) => {
            scope.names.insert(raw_name(&ident.ident));
            if let Some((_, sub)) = &ident.subpat {
                pattern_names(sub, scope);
            }
        }
        Pat::Guard(guarded) => pattern_names(&guarded.pat, scope),
        Pat::Or(or) => or.cases.iter().for_each(|case| pattern_names(case, scope)),
        Pat::Paren(paren) => pattern_names(&paren.pat, scope),
        Pat::Reference(reference) => pattern_names(&reference.pat, scope),
        Pat::Slice(slice) => slice
            .elems
            .iter()
            .for_each(|elem| pattern_names(elem, scope)),
        Pat::Struct(st) => st
            .fields
            .iter()
            .for_each(|field| pattern_names(&field.pat, scope)),
        Pat::Tuple(tuple) => tuple
            .elems
            .iter()
            .for_each(|elem| pattern_names(elem, scope)),
        Pat::TupleStruct(ts) => ts.elems.iter().for_each(|elem| pattern_names(elem, scope)),
        Pat::Type(typed) => pattern_names(&typed.pat, scope),
        Pat::Macro(_) | Pat::Verbatim(_) => scope.opaque = true,
        _ => {}
    }
}
