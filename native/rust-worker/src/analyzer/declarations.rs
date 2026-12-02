//! Pass 2: top-level declaration extraction (nodes, CONTAINS edges, symbol tables, routes).

use serde_json::json;
use syn::Item;

use super::routes::emit_route;
use super::tables::{
    insert_node, join_q, push_edge, push_evidence, span_lines, widen_node_span, Diagnostic,
    NodeKey, Tables,
};

/// Declaration pass for a single parsed file: emits nodes, CONTAINS edges,
/// symbol-table entries, route bindings, and item-level diagnostics.
pub(super) fn process_items(
    tables: &mut Tables,
    module: &str,
    rel_path: &str,
    source_hash: &str,
    items: &[Item],
) {
    let file_key = NodeKey::with_path("File", rel_path.to_string(), rel_path);
    for item in items {
        match item {
            Item::Fn(item_fn) => {
                let name = item_fn.sig.ident.to_string();
                let key = insert_node(
                    tables,
                    NodeKey::with_path("Function", join_q(module, &name), rel_path),
                    json!({}),
                );
                let (start_line, end_line) = span_lines(item_fn);
                widen_node_span(tables, &key, start_line, end_line);
                let evidence = push_evidence(
                    tables,
                    "ast-span",
                    rel_path,
                    start_line,
                    end_line,
                    source_hash,
                    format!(
                        "CONTAINS: '{rel_path}' contains the fn declaration '{name}' (syn AST)."
                    ),
                );
                push_edge(
                    tables,
                    "CONTAINS",
                    file_key.clone(),
                    key.clone(),
                    "verified",
                    evidence,
                    None,
                );

                if let Some((_, file_fns)) =
                    tables.free_fn_by_file.iter_mut().find(|(m, _)| m == module)
                {
                    file_fns.insert(name.clone(), key.clone());
                }
                let last_module_segment = module.rsplit("::").next().unwrap_or(module).to_string();
                tables
                    .free_fn_global
                    .entry((last_module_segment, name.clone()))
                    .or_default()
                    .push(key.clone());
                tables
                    .free_fn_bare
                    .entry(name.clone())
                    .or_default()
                    .push(key.clone());

                for attr in &item_fn.attrs {
                    emit_route(tables, attr, &key, rel_path, source_hash);
                }
            }
            Item::Struct(_) | Item::Enum(_) => {
                let name = match item {
                    Item::Struct(s) => s.ident.to_string(),
                    Item::Enum(e) => e.ident.to_string(),
                    _ => unreachable!(),
                };
                let key = insert_node(
                    tables,
                    NodeKey::with_path("Class", join_q(module, &name), rel_path),
                    json!({}),
                );
                let (start_line, end_line) = span_lines(item);
                widen_node_span(tables, &key, start_line, end_line);
                let evidence = push_evidence(
                    tables,
                    "ast-span",
                    rel_path,
                    start_line,
                    end_line,
                    source_hash,
                    format!("CONTAINS: '{rel_path}' contains the declaration '{name}' (syn AST)."),
                );
                push_edge(
                    tables,
                    "CONTAINS",
                    file_key.clone(),
                    key.clone(),
                    "verified",
                    evidence,
                    None,
                );
                tables.declared_types.insert(name, key);
            }
            Item::Trait(item_trait) => {
                let name = item_trait.ident.to_string();
                let key = insert_node(
                    tables,
                    NodeKey::with_path("Interface", join_q(module, &name), rel_path),
                    json!({}),
                );
                let (start_line, end_line) = span_lines(item_trait);
                widen_node_span(tables, &key, start_line, end_line);
                let evidence = push_evidence(
                    tables,
                    "ast-span",
                    rel_path,
                    start_line,
                    end_line,
                    source_hash,
                    format!(
                        "CONTAINS: '{rel_path}' contains the trait declaration '{name}' (syn AST)."
                    ),
                );
                push_edge(
                    tables,
                    "CONTAINS",
                    file_key.clone(),
                    key.clone(),
                    "verified",
                    evidence,
                    None,
                );
                tables.declared_types.insert(name.clone(), key.clone());

                for trait_item in &item_trait.items {
                    if let syn::TraitItem::Fn(method) = trait_item {
                        let method_name = method.sig.ident.to_string();
                        let method_key = insert_node(
                            tables,
                            NodeKey::with_path(
                                "Method",
                                join_q(module, &format!("{name}::{method_name}")),
                                rel_path,
                            ),
                            json!({}),
                        );
                        let (ms, me) = span_lines(method);
                        widen_node_span(tables, &method_key, ms, me);
                        let evidence = push_evidence(
                            tables,
                            "ast-span",
                            rel_path,
                            ms,
                            me,
                            source_hash,
                            format!("CONTAINS: trait '{name}' contains the method declaration '{method_name}' (syn AST)."),
                        );
                        push_edge(
                            tables,
                            "CONTAINS",
                            key.clone(),
                            method_key.clone(),
                            "verified",
                            evidence,
                            None,
                        );
                        tables
                            .methods
                            .entry((name.clone(), method_name.clone()))
                            .or_default()
                            .push(method_key.clone());
                        tables
                            .methods_bare
                            .entry(method_name.clone())
                            .or_default()
                            .push(method_key.clone());
                        for attr in &method.attrs {
                            emit_route(tables, attr, &method_key, rel_path, source_hash);
                        }
                    }
                }
            }
            Item::Impl(item_impl) => {
                let type_name = match &*item_impl.self_ty {
                    syn::Type::Path(tp) => tp
                        .path
                        .segments
                        .last()
                        .map(|segment| segment.ident.to_string()),
                    _ => None,
                };
                let Some(type_name) = type_name else {
                    continue;
                };
                let Some(type_key) = tables.declared_types.get(&type_name).cloned() else {
                    // Impl blocks for types outside the analysis set are not modelled
                    // (reported via an explicit diagnostic, never silently dropped).
                    let (line, _) = span_lines(item_impl);
                    tables.diagnostics.push(Diagnostic {
                        relative_path: rel_path.to_string(),
                        code: "IMPL_UNKNOWN_TYPE".to_string(),
                        message: format!(
                            "'{type_name}' is not declared in the analysis set; its impl methods were not modelled"
                        ),
                        line,
                    });
                    continue;
                };

                for impl_item in &item_impl.items {
                    if let syn::ImplItem::Fn(method) = impl_item {
                        let method_name = method.sig.ident.to_string();
                        let method_key = insert_node(
                            tables,
                            NodeKey::with_path(
                                "Method",
                                join_q(module, &format!("{type_name}::{method_name}")),
                                rel_path,
                            ),
                            json!({}),
                        );
                        let (ms, me) = span_lines(method);
                        widen_node_span(tables, &method_key, ms, me);
                        let evidence = push_evidence(
                            tables,
                            "ast-span",
                            rel_path,
                            ms,
                            me,
                            source_hash,
                            format!("CONTAINS: '{type_name}' contains the method definition '{method_name}' (syn AST)."),
                        );
                        push_edge(
                            tables,
                            "CONTAINS",
                            type_key.clone(),
                            method_key.clone(),
                            "verified",
                            evidence,
                            None,
                        );
                        tables
                            .methods
                            .entry((type_name.clone(), method_name.clone()))
                            .or_default()
                            .push(method_key.clone());
                        tables
                            .methods_bare
                            .entry(method_name.clone())
                            .or_default()
                            .push(method_key.clone());
                        for attr in &method.attrs {
                            emit_route(tables, attr, &method_key, rel_path, source_hash);
                        }
                    }
                }
            }
            Item::Macro(item_macro) => {
                // Macro-defined items are skipped (documented unsupported construct).
                let (line, _) = span_lines(item_macro);
                tables.diagnostics.push(Diagnostic {
                    relative_path: rel_path.to_string(),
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
            // mod/use/const/static/extern/verbatim items emit no nodes
            // (documented unsupported: use-import-resolution).
            _ => {}
        }
    }
}
