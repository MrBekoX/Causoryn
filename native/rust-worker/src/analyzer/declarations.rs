//! Pass 2: declaration extraction (nodes, CONTAINS edges, symbol tables, routes, heritage).
//!
//! Runs in phases over every file so results never depend on file order: `Decls` registers
//! fns, tests, types and traits; `Impls` binds impl blocks (needs every type); `Heritage`
//! emits IMPLEMENTS / INHERITS after the CALLS pass. Inline `mod name { .. }` blocks are
//! walked in every phase.

use serde_json::json;
use syn::{Item, TypeParamBound};

use super::heritage::{emit_heritage, Site};
use super::modtree::{ModId, MAX_INLINE_DEPTH};
use super::resolve::{Scope, TypeRes};
use super::routes::emit_route;
use super::tables::{
    clip, insert_node, join_q, push_edge, push_evidence, raw_name, span_lines, widen_node_span,
    Diagnostic, NodeKey, Reach, Tables,
};
use super::testfns::is_test_fn;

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
}

impl<'a> ItemCtx<'a> {
    pub(super) fn inline(&self, name: &str) -> ItemCtx<'a> {
        ItemCtx {
            module: join_q(&self.module, name),
            modid: self.modid.child(name),
            rel_path: self.rel_path,
            source_hash: self.source_hash,
            depth: self.depth + 1,
        }
    }

    pub(super) fn file_key(&self) -> NodeKey {
        NodeKey::with_path("File", self.rel_path.to_string(), self.rel_path)
    }
}

/// Inserts a symbol node under the file with its span and CONTAINS evidence.
fn declare_in_file<T: syn::spanned::Spanned>(
    tables: &mut Tables,
    ctx: &ItemCtx,
    kind: &'static str,
    name: &str,
    item: &T,
    rationale: String,
) -> NodeKey {
    let key = insert_node(
        tables,
        NodeKey::with_path(kind, join_q(&ctx.module, name), ctx.rel_path),
        json!({}),
    );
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
    owner_name: &str,
    method_name: &str,
    item: &T,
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
                let name = match item {
                    Item::Struct(s) => raw_name(&s.ident),
                    Item::Enum(e) => raw_name(&e.ident),
                    _ => unreachable!(),
                };
                let key = declare_in_file(
                    tables,
                    ctx,
                    "Class",
                    &name,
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
                        process_items(tables, &ctx.inline(&name), inner, phase);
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

fn declare_fn(tables: &mut Tables, ctx: &ItemCtx, item_fn: &syn::ItemFn) {
    let name = raw_name(&item_fn.sig.ident);
    if is_test_fn(&item_fn.attrs) {
        // A test function is a `Test` node (not also a Function), like the TS adapter's test blocks.
        declare_in_file(
            tables,
            ctx,
            "Test",
            &name,
            item_fn,
            format!(
                "CONTAINS: test function '{name}' in '{}' marked by a test attribute (syn AST).",
                ctx.rel_path
            ),
        );
        return;
    }
    let key = declare_in_file(
        tables,
        ctx,
        "Function",
        &name,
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
    for attr in &item_fn.attrs {
        emit_route(tables, attr, &key, ctx.rel_path, ctx.source_hash);
    }
}

fn declare_trait(tables: &mut Tables, ctx: &ItemCtx, item_trait: &syn::ItemTrait) {
    let name = raw_name(&item_trait.ident);
    let key = declare_in_file(
        tables,
        ctx,
        "Interface",
        &name,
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
                &name,
                &method_name,
                method,
                format!("CONTAINS: trait '{name}' contains the method declaration '{method_name}' (syn AST)."),
            );
            for attr in &method.attrs {
                emit_route(tables, attr, &method_key, ctx.rel_path, ctx.source_hash);
            }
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
                &type_name,
                &method_name,
                method,
                format!("CONTAINS: '{type_name}' contains the method definition '{method_name}' (syn AST)."),
            );
            for attr in &method.attrs {
                emit_route(tables, attr, &method_key, ctx.rel_path, ctx.source_hash);
            }
        }
    }
}
