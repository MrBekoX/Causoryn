//! Pass 3: AST body traversal and CALLS edge resolution against symbol tables.

use serde_json::{json, Value};
use syn::visit::Visit;
use syn::{Expr, Item};

use super::tables::{
    insert_node, join_q, module_path_of, push_edge, push_evidence, span_lines, NodeKey, Tables,
};

struct CallVisitor<'a> {
    rel_path: &'a str,
    source_hash: &'a str,
    tables: &'a mut Tables,
    caller: NodeKey,
}

impl<'a> CallVisitor<'a> {
    fn resolve_candidates(&mut self, mut candidates: Vec<NodeKey>) -> Vec<NodeKey> {
        candidates.sort();
        candidates.dedup();
        candidates
    }

    fn emit_call_edge(
        &mut self,
        target: NodeKey,
        resolution: &'static str,
        start_line: usize,
        end_line: usize,
        rationale: String,
        ambiguity: Option<Value>,
    ) {
        let evidence = push_evidence(
            self.tables,
            if resolution == "unresolved" {
                "ast-span"
            } else {
                "semantic-symbol"
            },
            self.rel_path,
            start_line,
            end_line,
            self.source_hash,
            rationale,
        );
        push_edge(
            self.tables,
            "CALLS",
            self.caller.clone(),
            target,
            resolution,
            evidence,
            ambiguity,
        );
    }

    /// Unresolved call: creates/reuses an UnknownExternal node and emits an
    /// unresolved CALLS edge without inventing a target symbol.
    fn emit_unresolved(
        &mut self,
        qualified_name: String,
        call_text: &str,
        start_line: usize,
        end_line: usize,
    ) {
        let target = insert_node(
            self.tables,
            NodeKey::virtual_("UnknownExternal", qualified_name),
            json!({}),
        );
        let rationale = format!(
            "CALLS: call '{call_text}' matched no symbol in the analysis set (unresolved); the target is UnknownExternal and no symbol is invented."
        );
        self.emit_call_edge(target, "unresolved", start_line, end_line, rationale, None);
    }

    /// Multi-candidate call: draws no edge to any candidate; points an
    /// unresolved edge at UnknownExternal and records all candidates in both
    /// rationale and `ambiguity`.
    fn emit_ambiguous_unresolved(
        &mut self,
        qualified_name: String,
        call_description: &str,
        candidates: &[NodeKey],
        reason: String,
        start_line: usize,
        end_line: usize,
    ) {
        let candidates_names: Vec<String> =
            candidates.iter().map(|c| c.qualified.clone()).collect();
        let target = insert_node(
            self.tables,
            NodeKey::virtual_("UnknownExternal", qualified_name),
            json!({}),
        );
        let rationale = format!(
            "CALLS: {call_description} matched {count} candidates ({list}); no edge is drawn to any single candidate (unresolved; ambiguity).",
            count = candidates_names.len(),
            list = candidates_names.join(", ")
        );
        let ambiguity = json!({
            "candidates": candidates_names,
            "reason": reason,
        });
        self.emit_call_edge(
            target,
            "unresolved",
            start_line,
            end_line,
            rationale,
            Some(ambiguity),
        );
    }

    fn resolve_path_call(&mut self, idents: &[String], start_line: usize, end_line: usize) {
        let call_text = idents.join("::");
        if idents.len() == 1 {
            let name = &idents[0];
            // 1) Direct call to a free fn in the same module -> verified.
            if let Some((_, file_fns)) = self
                .tables
                .free_fn_by_file
                .iter()
                .find(|(module, _)| *module == self.caller_module_of())
            {
                if let Some(target) = file_fns.get(name) {
                    let target = target.clone();
                    let rationale = format!(
                        "CALLS: direct call '{name}' resolved to '{t}', defined in the same module (verified; syn AST, no semantic resolver).",
                        t = target.qualified
                    );
                    self.emit_call_edge(target, "verified", start_line, end_line, rationale, None);
                    return;
                }
            }
            // 2) Single match in another file -> heuristic (no import evidence).
            let candidates = self.resolve_candidates(
                self.tables
                    .free_fn_bare
                    .get(name)
                    .cloned()
                    .unwrap_or_default(),
            );
            match candidates.len() {
                0 => self.emit_unresolved(name.clone(), &call_text, start_line, end_line),
                1 => {
                    let target = candidates[0].clone();
                    let rationale = format!(
                        "CALLS: call '{name}' found a single name-table match '{t}' without import evidence (heuristic; module and import verification is not implemented).",
                        t = target.qualified
                    );
                    self.emit_call_edge(target, "heuristic", start_line, end_line, rationale, None);
                }
                _ => {
                    // Multiple candidates: never pick an arbitrary target -> unresolved.
                    self.emit_ambiguous_unresolved(
                        name.clone(),
                        &format!("call '{name}'"),
                        &candidates,
                        format!(
                            "'{name}' matches several free functions in the analysis set; there is no receiver or module evidence to pick one"
                        ),
                        start_line,
                        end_line,
                    );
                }
            }
            return;
        }

        // Qualified path call: match on the last two segments (type/module, name).
        let type_name = &idents[idents.len() - 2];
        let name = &idents[idents.len() - 1];
        let mut candidates: Vec<NodeKey> = Vec::new();
        if let Some(list) = self.tables.methods.get(&(type_name.clone(), name.clone())) {
            candidates.extend(list.iter().cloned());
        }
        if let Some(list) = self
            .tables
            .free_fn_global
            .get(&(type_name.clone(), name.clone()))
        {
            candidates.extend(list.iter().cloned());
        }
        let candidates = self.resolve_candidates(candidates);
        match candidates.len() {
            0 => self.emit_unresolved(call_text.clone(), &call_text, start_line, end_line),
            1 => {
                let target = candidates[0].clone();
                let rationale = format!(
                    "CALLS: qualified path call '{call_text}' → '{t}' matched on the last 2 segments ('{type_name}::{name}'); marked heuristic because module prefixes and use imports are not verified (unverified-module-prefix-suffix-match).",
                    t = target.qualified
                );
                let ambiguity = json!({
                    "candidates": [target.qualified.clone()],
                    "reason": format!(
                        "unverified-module-prefix-suffix-match: '{call_text}' → '{t}' relies only on a match of the last 2 segments ('{type_name}::{name}'); module prefixes and use imports were not verified",
                        t = target.qualified
                    ),
                });
                self.emit_call_edge(
                    target,
                    "heuristic",
                    start_line,
                    end_line,
                    rationale,
                    Some(ambiguity),
                );
            }
            _ => {
                // Multiple candidates: never pick an arbitrary target -> unresolved.
                self.emit_ambiguous_unresolved(
                    call_text.clone(),
                    &format!("qualified path call '{call_text}'"),
                    &candidates,
                    format!(
                        "'{type_name}::{name}' matches several symbols in the analysis set; module prefixes and use imports are not verified, so none can be chosen"
                    ),
                    start_line,
                    end_line,
                );
            }
        }
    }

    fn resolve_method_call(&mut self, name: &str, start_line: usize, end_line: usize) {
        let candidates = self.resolve_candidates(
            self.tables
                .methods_bare
                .get(name)
                .cloned()
                .unwrap_or_default(),
        );
        match candidates.len() {
            0 => self.emit_unresolved(name.to_string(), name, start_line, end_line),
            1 => {
                let target = candidates[0].clone();
                let rationale = format!(
                    "CALLS: method call '{name}' — the receiver type is not resolved (no trait dispatch resolution); name-table match '{t}' (heuristic).",
                    t = target.qualified
                );
                self.emit_call_edge(target, "heuristic", start_line, end_line, rationale, None);
            }
            _ => {
                // Multiple candidates: without receiver type, trait/impl cannot be distinguished.
                self.emit_ambiguous_unresolved(
                    name.to_string(),
                    &format!("method call '{name}'"),
                    &candidates,
                    format!(
                        "several trait or impl methods are named '{name}'; the receiver type is unknown, so none can be chosen"
                    ),
                    start_line,
                    end_line,
                );
            }
        }
    }

    fn caller_module_of(&self) -> String {
        module_path_of(self.rel_path)
    }
}

impl<'a> Visit<'a> for CallVisitor<'a> {
    // Nested items inside functions are not walked (documented unsupported).
    fn visit_item(&mut self, _item: &'a Item) {}

    fn visit_expr_call(&mut self, call: &'a syn::ExprCall) {
        let (start_line, end_line) = span_lines(call);
        match &*call.func {
            Expr::Path(path) => {
                let idents: Vec<String> = path
                    .path
                    .segments
                    .iter()
                    .map(|segment| segment.ident.to_string())
                    .collect();
                self.resolve_path_call(&idents, start_line, end_line);
            }
            _ => {
                self.emit_unresolved(
                    "(anonymous-call)".to_string(),
                    "(anonymous-call)",
                    start_line,
                    end_line,
                );
            }
        }
        // Walk calls nested inside arguments (e.g. `f(g())`, closures).
        syn::visit::visit_expr_call(self, call);
    }

    fn visit_expr_method_call(&mut self, call: &'a syn::ExprMethodCall) {
        let (start_line, end_line) = span_lines(call);
        let name = call.method.to_string();
        self.resolve_method_call(&name, start_line, end_line);
        // Walk receiver chains and arguments (e.g. `a.b().c()`).
        syn::visit::visit_expr_method_call(self, call);
    }
}

/// Body pass for a single file: runs `CallVisitor` over each fn, trait default
/// method, and modelled impl method body.
pub(super) fn process_bodies(
    tables: &mut Tables,
    module: &str,
    rel_path: &str,
    source_hash: &str,
    items: &[Item],
) {
    for item in items {
        match item {
            Item::Fn(item_fn) => {
                let name = item_fn.sig.ident.to_string();
                let caller = NodeKey::with_path("Function", join_q(module, &name), rel_path);
                let mut visitor = CallVisitor {
                    rel_path,
                    source_hash,
                    tables,
                    caller,
                };
                visitor.visit_block(&item_fn.block);
            }
            Item::Trait(item_trait) => {
                let name = item_trait.ident.to_string();
                for trait_item in &item_trait.items {
                    if let syn::TraitItem::Fn(method) = trait_item {
                        if let Some(block) = &method.default {
                            let method_name = method.sig.ident.to_string();
                            let caller = NodeKey::with_path(
                                "Method",
                                join_q(module, &format!("{name}::{method_name}")),
                                rel_path,
                            );
                            let mut visitor = CallVisitor {
                                rel_path,
                                source_hash,
                                tables,
                                caller,
                            };
                            visitor.visit_block(block);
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
                let Some(_) = tables.declared_types.get(&type_name) else {
                    continue;
                };
                for impl_item in &item_impl.items {
                    if let syn::ImplItem::Fn(method) = impl_item {
                        let method_name = method.sig.ident.to_string();
                        let caller = NodeKey::with_path(
                            "Method",
                            join_q(module, &format!("{type_name}::{method_name}")),
                            rel_path,
                        );
                        let mut visitor = CallVisitor {
                            rel_path,
                            source_hash,
                            tables,
                            caller,
                        };
                        visitor.visit_block(&method.block);
                    }
                }
            }
            _ => {}
        }
    }
}
