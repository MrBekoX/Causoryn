//! Body pass: runs the call visitor over every fn, test, trait default method and modelled
//! impl method of a list of items.

use syn::visit::Visit;
use syn::Item;

use super::altcalls;
use super::call_scopes::BindScope;
use super::calls::CallVisitor;
use super::cfgs::{gate_set, union, Gates};
use super::complexity;
use super::declarations::{classify_fn, ItemCtx};
use super::modtree::MAX_INLINE_DEPTH;
use super::tables::{join_q, raw_name, NodeKey, Tables};

/// Body pass for one list of items: runs `CallVisitor` over each fn, test, trait default
/// method and modelled impl method body; inline `mod` blocks recurse with their module path.
pub(super) fn process_bodies(tables: &mut Tables, ctx: &ItemCtx, items: &[Item], scan: bool) {
    let run = |tables: &mut Tables,
               caller: NodeKey,
               sig: &syn::Signature,
               block: &syn::Block,
               (caller_gates, generics): (Gates, &[&syn::Generics])| {
        if scan {
            altcalls::note(tables, &caller, &caller_gates, (sig, block));
            return;
        }
        // A fn declared under competing alternatives is one node: the gates it exists under
        // are the ones every declaration shares (`Tables::item_gates`).
        let shared = tables.item_gates.get(&caller).cloned();
        // A declaration that carries no gate beyond the shared ones exists wherever the node
        // does, so every call it makes holds there: only declarations with extra gates are
        // capped to the calls all declarations make.
        let alt_common = if shared.as_ref().is_some_and(|g| *g == caller_gates) {
            None
        } else {
            altcalls::common_calls(tables, &caller)
        };
        let caller_gates = shared.unwrap_or(caller_gates);
        let mut visitor = CallVisitor {
            alt_common,
            rel_path: ctx.rel_path,
            source_hash: ctx.source_hash,
            module: &ctx.module,
            tables: &mut *tables,
            macro_depth: 0,
            decisions: 0,
            scopes: vec![BindScope::default()],
            caller_gates,
            caller,
            fact_gates: Vec::new(),
            type_params: generics
                .iter()
                .flat_map(|g| g.params.iter())
                .filter_map(|param| match param {
                    syn::GenericParam::Type(tp) => Some(raw_name(&tp.ident)),
                    _ => None,
                })
                .collect(),
        };
        // The parameters are bound in the outermost scope of the body.
        for input in &sig.inputs {
            match input {
                syn::FnArg::Typed(typed) => visitor.bind_pat(&typed.pat),
                syn::FnArg::Receiver(_) => visitor.bind("self".to_string()),
            }
        }
        visitor.visit_block(block);
        let CallVisitor {
            caller, decisions, ..
        } = visitor;
        complexity::record(tables, &caller, decisions);
    };
    for item in items {
        match item {
            Item::Fn(item_fn) => {
                let name = raw_name(&item_fn.sig.ident);
                let (kind, _) = classify_fn(ctx, item_fn);
                let caller = NodeKey::with_path(kind, join_q(&ctx.module, &name), ctx.rel_path);
                let gated = ctx.with(&item_fn.attrs);
                run(
                    tables,
                    caller,
                    &item_fn.sig,
                    &item_fn.block,
                    (gated, &[&item_fn.sig.generics]),
                );
            }
            Item::Trait(item_trait) => {
                let name = raw_name(&item_trait.ident);
                for trait_item in &item_trait.items {
                    if let syn::TraitItem::Fn(method) = trait_item {
                        let method_name = raw_name(&method.sig.ident);
                        let caller = NodeKey::with_path(
                            "Method",
                            join_q(&ctx.module, &format!("{name}::{method_name}")),
                            ctx.rel_path,
                        );
                        let gated = union(&ctx.with(&item_trait.attrs), &gate_set(&method.attrs));
                        match &method.default {
                            None if scan => altcalls::note_bodyless(tables, &caller, &gated),
                            None => {}
                            Some(block) => {
                                run(
                                    tables,
                                    caller,
                                    &method.sig,
                                    block,
                                    (gated, &[&item_trait.generics, &method.sig.generics]),
                                );
                            }
                        }
                    }
                }
            }
            Item::Impl(item_impl) => {
                let syn::Type::Path(type_path) = &*item_impl.self_ty else {
                    continue;
                };
                let Some(last) = type_path.path.segments.last() else {
                    continue;
                };
                let type_name = raw_name(&last.ident);
                for impl_item in &item_impl.items {
                    if let syn::ImplItem::Fn(method) = impl_item {
                        let method_name = raw_name(&method.sig.ident);
                        let caller = NodeKey::with_path(
                            "Method",
                            join_q(&ctx.module, &format!("{type_name}::{method_name}")),
                            ctx.rel_path,
                        );
                        // Only methods the declaration pass modelled (type in the analysis set).
                        if run_if_modelled(tables, &caller) {
                            let gated =
                                union(&ctx.with(&item_impl.attrs), &gate_set(&method.attrs));
                            run(
                                tables,
                                caller,
                                &method.sig,
                                &method.block,
                                (gated, &[&item_impl.generics, &method.sig.generics]),
                            );
                        }
                    }
                }
            }
            Item::Mod(item_mod) => {
                if let Some((_, inner)) = &item_mod.content {
                    if ctx.depth < MAX_INLINE_DEPTH {
                        let inner_ctx = ctx.inline(&raw_name(&item_mod.ident), &item_mod.attrs);
                        process_bodies(tables, &inner_ctx, inner, scan);
                    }
                }
            }
            _ => {}
        }
    }
}

fn run_if_modelled(tables: &Tables, caller: &NodeKey) -> bool {
    tables.nodes.contains_key(caller)
}
