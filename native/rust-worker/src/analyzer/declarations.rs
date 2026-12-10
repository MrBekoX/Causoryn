//! Pass 2: declaration extraction (nodes, CONTAINS edges, symbol tables, routes, heritage).
//!
//! Runs in phases over every file so results never depend on file order: `Decls` registers
//! fns, tests, types and traits; `Impls` binds impl blocks (needs every type); `Heritage`
//! emits IMPLEMENTS / INHERITS after the CALLS pass. Inline `mod name { .. }` blocks are
//! walked in every phase.

use serde_json::json;
use syn::{Item, TypeParamBound};

use super::cfgs::{gate_predicates, gate_set, union, Gates};
use super::heritage::{emit_heritage, Site};
use super::modtree::{ModId, MAX_INLINE_DEPTH};
use super::resolve::{Scope, TypeRes};
use super::routes::{collect_route_decl, scope_prefix_of, RouteOwner, ScopePrefix};
use super::tables::{
    clip, insert_node, join_q, push_edge, push_evidence, raw_name, span_lines, widen_node_span,
    Diagnostic, NodeKey, Reach, Tables,
};
use super::testfns::{has_other_attribute_macro, test_attr, TestAttr};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Phase {
    Decls,
    Impls,
    /// IMPLEMENTS / INHERITS, run after the CALLS pass so they never starve earlier facts; once
    /// per `Reach` (workspace targets first).
    Heritage(Reach),
}

/// Where a list of items lives: symbol-name module, resolution identity and file.
pub(super) struct ItemCtx<'a> {
    pub(super) module: String,
    pub(super) modid: ModId,
    pub(super) rel_path: &'a str,
    pub(super) source_hash: &'a str,
    /// Number of inline `mod` blocks entered since the file root (bounded by `MAX_INLINE_DEPTH`).
    pub(super) depth: usize,
    /// The normalised cfg predicates of the module, the modules above it and its file's
    /// `#![cfg]`; `cfg(test)` alone is not a gate (`cfgs.rs`).
    pub(super) gates: Gates,
    /// The `#[scope("/prefix")]` of the inline module the items are directly in (`routes.rs`).
    pub(super) scope_prefix: ScopePrefix,
}

impl<'a> ItemCtx<'a> {
    pub(super) fn inline(&self, name: &str, attrs: &[syn::Attribute]) -> ItemCtx<'a> {
        ItemCtx {
            module: join_q(&self.module, name),
            modid: self.modid.child(name),
            rel_path: self.rel_path,
            source_hash: self.source_hash,
            depth: self.depth + 1,
            gates: self.with(attrs),
            scope_prefix: scope_prefix_of(attrs),
        }
    }

    /// The gates of an item declared here: the module's plus the item's own attributes.
    pub(super) fn with(&self, attrs: &[syn::Attribute]) -> Gates {
        union(&self.gates, &gate_set(attrs))
    }

    pub(super) fn file_key(&self) -> NodeKey {
        NodeKey::with_path("File", self.rel_path.to_string(), self.rel_path)
    }
}

/// Inserts a symbol node under the file with its span and CONTAINS evidence.
fn declare_in_file<T: syn::spanned::Spanned>(
    tables: &mut Tables,
    ctx: &ItemCtx,
    (kind, name, gates): (&'static str, &str, Gates),
    item: &T,
    rationale: String,
) -> NodeKey {
    let key = insert_node(
        tables,
        NodeKey::with_path(kind, join_q(&ctx.module, name), ctx.rel_path),
        json!({}),
    );
    tables.note_gates(&key, gates);
    let (start, end) = span_lines(item);
    widen_node_span(tables, &key, start, end);
    let evidence = push_evidence(
        tables,
        "ast-span",
        ctx.rel_path,
        start,
        end,
        ctx.source_hash,
        rationale,
    );
    push_edge(
        tables,
        "CONTAINS",
        ctx.file_key(),
        key.clone(),
        "verified",
        evidence,
        None,
    );
    key
}

/// Declares a method node below its owner (trait or type) and registers it in the name tables.
fn declare_method<T: syn::spanned::Spanned>(
    tables: &mut Tables,
    ctx: &ItemCtx,
    owner: &NodeKey,
    (owner_name, method_name): (&str, &str),
    (item, gates): (&T, Gates),
    rationale: String,
) -> NodeKey {
    let key = insert_node(
        tables,
        NodeKey::with_path(
            "Method",
            join_q(&ctx.module, &format!("{owner_name}::{method_name}")),
            ctx.rel_path,
        ),
        json!({}),
    );
    tables.note_gates(&key, gates);
    let (start, end) = span_lines(item);
    widen_node_span(tables, &key, start, end);
    let evidence = push_evidence(
        tables,
        "ast-span",
        ctx.rel_path,
        start,
        end,
        ctx.source_hash,
        rationale,
    );
    push_edge(
        tables,
        "CONTAINS",
        owner.clone(),
        key.clone(),
        "verified",
        evidence,
        None,
    );
    tables
        .methods
        .entry((owner_name.to_string(), method_name.to_string()))
        .or_default()
        .push(key.clone());
    tables
        .methods_bare
        .entry(method_name.to_string())
        .or_default()
        .push(key.clone());
    key
}

pub(super) fn process_items(tables: &mut Tables, ctx: &ItemCtx, items: &[Item], phase: Phase) {
    for item in items {
        match (item, phase) {
            (Item::Fn(item_fn), Phase::Decls) => declare_fn(tables, ctx, item_fn),
            (Item::Struct(_) | Item::Enum(_), Phase::Decls) => {
                let (name, attrs) = match item {
                    Item::Struct(s) => (raw_name(&s.ident), &s.attrs),
                    Item::Enum(e) => (raw_name(&e.ident), &e.attrs),
                    _ => unreachable!(),
                };
                let key = declare_in_file(
                    tables,
                    ctx,
                    ("Class", &name, ctx.with(attrs)),
                    item,
                    format!(
                        "CONTAINS: '{}' contains the declaration '{name}' (syn AST).",
                        ctx.rel_path
                    ),
                );
                register_type(tables, ctx, &name, &key);
            }
            (Item::Trait(item_trait), Phase::Decls) => declare_trait(tables, ctx, item_trait),
            (Item::Trait(item_trait), Phase::Heritage(reach)) => {
                declare_supertraits(tables, ctx, item_trait, reach)
            }
            (Item::Impl(item_impl), Phase::Impls) => bind_impl(tables, ctx, item_impl),
            (Item::Impl(item_impl), Phase::Heritage(reach)) => {
                impl_heritage(tables, ctx, item_impl, reach)
            }
            (Item::Mod(item_mod), _) => {
                if let Some((_, inner)) = &item_mod.content {
                    // Same bound as the module tree: deeper blocks are not analyzed (it warned).
                    if ctx.depth < MAX_INLINE_DEPTH {
                        let name = raw_name(&item_mod.ident);
                        process_items(tables, &ctx.inline(&name, &item_mod.attrs), inner, phase);
                    }
                }
            }
            (Item::Macro(item_macro), Phase::Decls) => {
                // Macro-defined items are skipped (documented unsupported construct).
                let (line, _) = span_lines(item_macro);
                tables.diagnostics.push(Diagnostic {
                    relative_path: ctx.rel_path.to_string(),
                    code: "MACRO_ITEM_SKIPPED".to_string(),
                    message: format!(
                        "macro item '{}' was not modelled (macro-defined-items)",
                        item_macro
                            .mac
                            .path
                            .segments
                            .last()
                            .map(|segment| segment.ident.to_string())
                            .unwrap_or_default()
                    ),
                    line,
                });
            }
            // use/const/static/extern/verbatim items emit no nodes here (`use` and `mod`
            // files are handled by the module tree and the IMPORTS pass).
            _ => {}
        }
    }
}

fn register_type(tables: &mut Tables, ctx: &ItemCtx, name: &str, key: &NodeKey) {
    tables
        .mod_types
        .entry((ctx.modid.clone(), name.to_string()))
        .or_default()
        .push(key.clone());
    // Only structs/enums can own impl blocks (name-based fallback of `bind_impl`).
    if key.kind == "Class" {
        tables
            .declared_types
            .entry(name.to_string())
            .or_default()
            .push(key.clone());
    }
}

/// The node kind of a fn and, for a fn marked as a test that the runner does not list, the
/// reason. A `#[test]` fn is a `Test` only when `cargo test` collects it in its default
/// configuration: the fn and its modules carry no configuration gate (`cfgs.rs`; a gated test
/// exists only when the cfg holds, e.g. `#[cfg(feature = "slow")]` with the feature off), the
/// file is reached by a crate root (a file that no `mod` declares is not compiled), the crate
/// root does not lie in an `examples/` or `benches/` target or a deeper folder of `tests/`, `examples/`
/// or `benches/` (not run by `cargo test`, or not known to be), and a plain
/// `#[test]` takes no arguments (when another attribute macro such as `#[test_case]` sits on it, the
/// reason says that macro rewrites the fn instead). Anything else stays a `Function`; the reason goes to a warning.
pub(super) fn classify_fn(
    ctx: &ItemCtx,
    item_fn: &syn::ItemFn,
) -> (&'static str, Option<&'static str>) {
    let attr = test_attr(&item_fn.attrs);
    if attr == TestAttr::No {
        return ("Function", None);
    }
    let reason = if !ctx.with(&item_fn.attrs).is_empty() {
        Some("it exists only in some build configurations (cfg gate on the fn, its module or its file)")
    } else if ctx.modid.is_orphan() {
        Some("its file is reached by no crate root (no `mod` declaration, not a Cargo target)")
    } else if !ctx.modid.runs_tests() {
        Some("its crate root lies inside a `tests/`, `examples/` or `benches/` folder, and without Cargo.toml it cannot be told whether `cargo test` builds and runs it")
    } else if attr == TestAttr::Plain
        && !item_fn.sig.inputs.is_empty()
        && has_other_attribute_macro(&item_fn.attrs)
    {
        Some("another attribute macro rewrites the fn; the tests it generates are not modelled")
    } else if attr == TestAttr::Plain && !item_fn.sig.inputs.is_empty() {
        Some("a plain `#[test]` fn takes no arguments (rustc rejects it)")
    } else {
        None
    };
    match reason {
        None => ("Test", None),
        Some(_) => ("Function", reason),
    }
}

fn declare_fn(tables: &mut Tables, ctx: &ItemCtx, item_fn: &syn::ItemFn) {
    let name = raw_name(&item_fn.sig.ident);
    let (kind, not_collected) = classify_fn(ctx, item_fn);
    if kind == "Test" {
        // A test function is a `Test` node (not also a Function), like the TS adapter's test blocks.
        declare_in_file(
            tables,
            ctx,
            ("Test", &name, ctx.with(&item_fn.attrs)),
            item_fn,
            format!(
                "CONTAINS: test function '{name}' in '{}' marked by a test attribute (syn AST).",
                ctx.rel_path
            ),
        );
        return;
    }
    if let Some(reason) = not_collected {
        let (line, _) = span_lines(item_fn);
        tables.warn(format!(
            "RUST_TEST_NOT_COLLECTED: {}:{line} fn '{}' carries a test attribute but is kept as a Function: {reason}",
            ctx.rel_path,
            clip(&name)
        ));
    }
    let key = declare_in_file(
        tables,
        ctx,
        ("Function", &name, ctx.with(&item_fn.attrs)),
        item_fn,
        format!(
            "CONTAINS: '{}' contains the fn declaration '{name}' (syn AST).",
            ctx.rel_path
        ),
    );
    tables
        .free_fn_by_file
        .entry((ctx.rel_path.to_string(), ctx.module.clone()))
        .or_default()
        .insert(name.clone(), key.clone());
    tables
        .fn_gates
        .entry((ctx.rel_path.to_string(), ctx.module.clone(), name.clone()))
        .or_default()
        .push(gate_predicates(&item_fn.attrs));
    tables
        .mod_fns
        .entry((ctx.modid.clone(), name.clone()))
        .or_default()
        .push(key.clone());
    let last_module_segment = ctx
        .module
        .rsplit("::")
        .next()
        .unwrap_or(&ctx.module)
        .to_string();
    tables
        .free_fn_global
        .entry((last_module_segment, name.clone()))
        .or_default()
        .push(key.clone());
    tables
        .free_fn_bare
        .entry(name)
        .or_default()
        .push(key.clone());
    collect_route_decl(tables, ctx, &item_fn.attrs, &key, RouteOwner::FreeFn);
}

fn declare_trait(tables: &mut Tables, ctx: &ItemCtx, item_trait: &syn::ItemTrait) {
    let name = raw_name(&item_trait.ident);
    let key = declare_in_file(
        tables,
        ctx,
        ("Interface", &name, ctx.with(&item_trait.attrs)),
        item_trait,
        format!(
            "CONTAINS: '{}' contains the trait declaration '{name}' (syn AST).",
            ctx.rel_path
        ),
    );
    register_type(tables, ctx, &name, &key);
    tables
        .traits_by_name
        .entry(name.clone())
        .or_default()
        .push(key.clone());
    for trait_item in &item_trait.items {
        if let syn::TraitItem::Fn(method) = trait_item {
            let method_name = raw_name(&method.sig.ident);
            let method_key = declare_method(
                tables,
                ctx,
                &key,
                (&name, &method_name),
                (
                    method,
                    union(&ctx.with(&item_trait.attrs), &gate_set(&method.attrs)),
                ),
                format!("CONTAINS: trait '{name}' contains the method declaration '{method_name}' (syn AST)."),
            );
            collect_route_decl(tables, ctx, &method.attrs, &method_key, RouteOwner::Method);
        }
    }
}

/// INHERITS: trait -> each supertrait of `trait A: B + C`.
fn declare_supertraits(
    tables: &mut Tables,
    ctx: &ItemCtx,
    item_trait: &syn::ItemTrait,
    reach: Reach,
) {
    let name = raw_name(&item_trait.ident);
    let owner = NodeKey::with_path("Interface", join_q(&ctx.module, &name), ctx.rel_path);
    let site = Site {
        kind: "INHERITS",
        owner: &owner,
        owner_exact: true,
        fact_gates: ctx.with(&item_trait.attrs),
        source_gates: ctx.gates.clone(),
    };
    for bound in &item_trait.supertraits {
        if let TypeParamBound::Trait(bound) = bound {
            if bound.maybe.is_some() {
                continue;
            }
            let lines = span_lines(&bound.path);
            emit_heritage(tables, ctx, reach, &site, &bound.path, lines);
        }
    }
}

/// The struct/enum an impl block belongs to and whether the module tree proved it. A name
/// match is only used when the path is not provable AND exactly one type has that name; a type
/// that resolves outside the analysis set, or an ambiguous name, never binds to a workspace type.
fn impl_owner(
    tables: &Tables,
    type_name: &str,
    resolved: TypeRes,
) -> Result<(NodeKey, bool), (&'static str, &'static str)> {
    match resolved {
        TypeRes::Item(key) if key.kind == "Class" => Ok((key, true)),
        TypeRes::External(_) => Err((
            "IMPL_UNKNOWN_TYPE",
            "resolves to a type outside the analysis set",
        )),
        _ => match tables.declared_types.get(type_name).map(Vec::as_slice) {
            Some([only]) => Ok((only.clone(), false)),
            Some(_) => Err((
                "IMPL_AMBIGUOUS_TYPE",
                "matches several types of the analysis set and the module tree cannot choose one",
            )),
            None => Err(("IMPL_UNKNOWN_TYPE", "is not declared in the analysis set")),
        },
    }
}

type Owner = Result<(NodeKey, bool), (&'static str, &'static str)>;

/// The self type path of an impl block, its name and its owner (`None` unless the self type is
/// a path).
fn impl_target<'i>(
    tables: &Tables,
    ctx: &ItemCtx,
    item_impl: &'i syn::ItemImpl,
) -> Option<(&'i syn::TypePath, String, Owner)> {
    let syn::Type::Path(type_path) = &*item_impl.self_ty else {
        return None;
    };
    let last = type_path.path.segments.last()?;
    let type_name = raw_name(&last.ident);
    // A type parameter of the impl (`impl<T: Marker> Tr for T`) is in scope inside it and
    // shadows an item of the same name (Reference: names.scopes.generic-parameters); the
    // impl is a blanket impl, not an impl for the struct (blanket impls are not modelled).
    let is_type_param = type_path.qself.is_none()
        && type_path.path.leading_colon.is_none()
        && type_path.path.segments.len() == 1
        && item_impl.generics.params.iter().any(|param| {
            matches!(param, syn::GenericParam::Type(tp) if raw_name(&tp.ident) == type_name)
                || matches!(param, syn::GenericParam::Const(cp) if raw_name(&cp.ident) == type_name)
        });
    if is_type_param {
        return None;
    }
    let segs: Vec<String> = type_path
        .path
        .segments
        .iter()
        .map(|segment| raw_name(&segment.ident))
        .collect();
    let resolved = Scope::new(&tables.tree, &tables.mod_types).resolve_type(
        &ctx.modid,
        type_path.path.leading_colon.is_some(),
        &segs,
        0,
    );
    let owner = impl_owner(tables, &type_name, resolved);
    Some((type_path, type_name, owner))
}

/// IMPLEMENTS for `impl Trait for Type`, emitted after the CALLS pass (graph-fact priority).
fn impl_heritage(tables: &mut Tables, ctx: &ItemCtx, item_impl: &syn::ItemImpl, reach: Reach) {
    let Some((type_path, _, Ok((type_key, is_exact)))) = impl_target(tables, ctx, item_impl) else {
        return;
    };
    if let Some((trait_path, _)) = &item_impl.trait_ {
        if item_impl.modifiers.polarity.is_none() && type_path.qself.is_none() {
            let lines = span_lines(trait_path);
            let site = Site {
                kind: "IMPLEMENTS",
                owner: &type_key,
                owner_exact: is_exact,
                fact_gates: ctx.with(&item_impl.attrs),
                source_gates: tables
                    .item_gates
                    .get(&type_key)
                    .cloned()
                    .unwrap_or_default(),
            };
            emit_heritage(tables, ctx, reach, &site, trait_path, lines);
        }
    }
}

/// Binds an impl block: models its methods under the (exactly or by name) resolved type.
fn bind_impl(tables: &mut Tables, ctx: &ItemCtx, item_impl: &syn::ItemImpl) {
    let Some((_, type_name, owner)) = impl_target(tables, ctx, item_impl) else {
        return;
    };
    let (type_key, _) = match owner {
        Ok(owner) => owner,
        Err((code, message)) => {
            // Impl blocks whose owner type is not provable are not modelled
            // (reported via an explicit diagnostic, never silently dropped).
            let (line, _) = span_lines(item_impl);
            tables.diagnostics.push(Diagnostic {
                relative_path: ctx.rel_path.to_string(),
                code: code.to_string(),
                message: format!(
                    "'{}' {message}; its impl methods were not modelled",
                    clip(&type_name)
                ),
                line,
            });
            return;
        }
    };

    for impl_item in &item_impl.items {
        if let syn::ImplItem::Fn(method) = impl_item {
            let method_name = raw_name(&method.sig.ident);
            let method_key = declare_method(
                tables,
                ctx,
                &type_key,
                (&type_name, &method_name),
                (
                    method,
                    union(&ctx.with(&item_impl.attrs), &gate_set(&method.attrs)),
                ),
                format!("CONTAINS: '{type_name}' contains the method definition '{method_name}' (syn AST)."),
            );
            collect_route_decl(tables, ctx, &method.attrs, &method_key, RouteOwner::Method);
        }
    }
}
