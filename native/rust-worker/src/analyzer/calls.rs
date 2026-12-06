//! Pass 3: AST body traversal and CALLS edge resolution against symbol tables.

use serde_json::{json, Value};
use syn::visit::Visit;
use syn::{Expr, Item};

use super::complexity;
use super::modtree::MAX_INLINE_DEPTH;
use super::tables::{
    insert_node, join_q, push_edge, push_evidence, raw_name, span_lines, NodeKey, Tables,
    MAX_CANDIDATES,
};
use super::testfns::is_test_fn;

/// `assert*!` macros nested inside walked macros are re-parsed at most this many levels deep
/// (every level re-parses its whole body, so unbounded nesting would be quadratic).
const MAX_MACRO_DEPTH: usize = 2;

/// Candidate names spelled out in a CALLS rationale (the full capped list is `ambiguity.candidates`).
const MAX_INLINE_CANDIDATES: usize = 3;

struct CallVisitor<'a> {
    rel_path: &'a str,
    source_hash: &'a str,
    /// Symbol-name module of the caller (file module plus inline `mod` segments).
    module: &'a str,
    tables: &'a mut Tables,
    caller: NodeKey,
    /// Walked macros currently being visited (nested asserts).
    macro_depth: usize,
    /// Decision points of the body walked so far (cyclomatic complexity, `complexity.rs`).
    decisions: usize,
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
            target.clone(),
            resolution,
            evidence,
            ambiguity.clone(),
        );
        // TESTS: a test calls a workspace symbol. The edge carries the CALLS resolution label
        // (Rust call resolution is syntactic, so heuristic CALLS stay heuristic TESTS).
        if self.caller.kind == "Test"
            && resolution != "unresolved"
            && !matches!(target.kind, "Test" | "UnknownExternal")
        {
            let rationale = format!(
                "TESTS: test '{}' calls '{}' ({resolution}, as the CALLS edge).",
                self.caller.qualified, target.qualified
            );
            let evidence = push_evidence(
                self.tables,
                "semantic-symbol",
                self.rel_path,
                start_line,
                end_line,
                self.source_hash,
                rationale,
            );
            push_edge(
                self.tables,
                "TESTS",
                self.caller.clone(),
                target,
                resolution,
                evidence,
                ambiguity,
            );
        }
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
        // `candidates` is sorted; only the first `MAX_CANDIDATES` are listed and the total is
        // always stated, so one popular name cannot multiply the response by the workspace size.
        let total = candidates.len();
        let candidates_names: Vec<String> = candidates
            .iter()
            .take(MAX_CANDIDATES)
            .map(|c| c.qualified.clone())
            .collect();
        let target = insert_node(
            self.tables,
            NodeKey::virtual_("UnknownExternal", qualified_name),
            json!({}),
        );
        let inline = &candidates_names[..candidates_names.len().min(MAX_INLINE_CANDIDATES)];
        let more = if total > inline.len() { ", ..." } else { "" };
        let rationale = format!(
            "CALLS: {call_description} matched {total} candidates ({list}{more}); none chosen (unresolved; ambiguity).",
            list = inline.join(", ")
        );
        let reason = if total > candidates_names.len() {
            format!(
                "{reason} ({} of {total} candidates shown)",
                candidates_names.len()
            )
        } else {
            reason
        };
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
            if let Some(target) = self
                .tables
                .free_fn_by_file
                .get(&(self.rel_path.to_string(), self.module.to_string()))
                .and_then(|file_fns| file_fns.get(name))
            {
                let target = target.clone();
                let rationale = format!(
                    "CALLS: direct call '{name}' resolved to '{t}', defined in the same module (verified; syn AST, no semantic resolver).",
                    t = target.qualified
                );
                self.emit_call_edge(target, "verified", start_line, end_line, rationale, None);
                return;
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
}

/// Macros whose arguments are plain expressions and are walked for calls (`assert!(f(x))`).
/// Other macro bodies stay opaque (documented unsupported construct).
const WALKED_MACROS: [&str; 6] = [
    "assert",
    "assert_eq",
    "assert_ne",
    "debug_assert",
    "debug_assert_eq",
    "debug_assert_ne",
];

impl<'a, 'ast> Visit<'ast> for CallVisitor<'a> {
    // Nested items inside functions are not walked (documented unsupported).
    fn visit_item(&mut self, _item: &'ast Item) {}

    fn visit_macro(&mut self, mac: &'ast syn::Macro) {
        let walked = mac
            .path
            .segments
            .last()
            .is_some_and(|segment| WALKED_MACROS.contains(&raw_name(&segment.ident).as_str()));
        if !walked || self.macro_depth >= MAX_MACRO_DEPTH {
            return;
        }
        let Ok(args) = mac.parse_body_with(
            syn::punctuated::Punctuated::<Expr, syn::token::Comma>::parse_terminated,
        ) else {
            return;
        };
        self.macro_depth += 1;
        for arg in &args {
            self.visit_expr(arg);
        }
        self.macro_depth -= 1;
    }

    fn visit_expr_call(&mut self, call: &'ast syn::ExprCall) {
        let (start_line, end_line) = span_lines(call);
        match &*call.func {
            Expr::Path(path) => {
                let idents: Vec<String> = path
                    .path
                    .segments
                    .iter()
                    .map(|segment| raw_name(&segment.ident))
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

    fn visit_expr_method_call(&mut self, call: &'ast syn::ExprMethodCall) {
        let (start_line, end_line) = span_lines(call);
        let name = raw_name(&call.method);
        self.resolve_method_call(&name, start_line, end_line);
        // Walk receiver chains and arguments (e.g. `a.b().c()`).
        syn::visit::visit_expr_method_call(self, call);
    }

    // Decision points (cyclomatic complexity): counted in this one walk, then the default
    // visitor continues, so the recursion is the existing one.
    fn visit_expr_if(&mut self, expr: &'ast syn::ExprIf) {
        self.decisions += 1;
        syn::visit::visit_expr_if(self, expr);
    }

    fn visit_expr_while(&mut self, expr: &'ast syn::ExprWhile) {
        self.decisions += 1;
        syn::visit::visit_expr_while(self, expr);
    }

    fn visit_expr_loop(&mut self, expr: &'ast syn::ExprLoop) {
        self.decisions += 1;
        syn::visit::visit_expr_loop(self, expr);
    }

    fn visit_expr_for_loop(&mut self, expr: &'ast syn::ExprForLoop) {
        self.decisions += 1;
        syn::visit::visit_expr_for_loop(self, expr);
    }

    fn visit_arm(&mut self, arm: &'ast syn::Arm) {
        self.decisions += complexity::arm_decisions(arm);
        syn::visit::visit_arm(self, arm);
    }

    fn visit_local(&mut self, local: &'ast syn::Local) {
        self.decisions += complexity::let_else_decisions(local);
        syn::visit::visit_local(self, local);
    }

    fn visit_expr_binary(&mut self, expr: &'ast syn::ExprBinary) {
        self.decisions += complexity::short_circuit_decisions(&expr.op);
        syn::visit::visit_expr_binary(self, expr);
    }
}

/// Body pass for one list of items: runs `CallVisitor` over each fn, test, trait default
/// method and modelled impl method body; inline `mod` blocks recurse with their module path.
pub(super) fn process_bodies(
    tables: &mut Tables,
    module: &str,
    rel_path: &str,
    source_hash: &str,
    items: &[Item],
    depth: usize,
) {
    let run = |tables: &mut Tables, caller: NodeKey, block: &syn::Block| {
        let mut visitor = CallVisitor {
            rel_path,
            source_hash,
            module,
            tables: &mut *tables,
            caller,
            macro_depth: 0,
            decisions: 0,
        };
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
                let kind = if is_test_fn(&item_fn.attrs) {
                    "Test"
                } else {
                    "Function"
                };
                let caller = NodeKey::with_path(kind, join_q(module, &name), rel_path);
                run(tables, caller, &item_fn.block);
            }
            Item::Trait(item_trait) => {
                let name = raw_name(&item_trait.ident);
                for trait_item in &item_trait.items {
                    if let syn::TraitItem::Fn(method) = trait_item {
                        if let Some(block) = &method.default {
                            let method_name = raw_name(&method.sig.ident);
                            let caller = NodeKey::with_path(
                                "Method",
                                join_q(module, &format!("{name}::{method_name}")),
                                rel_path,
                            );
                            run(tables, caller, block);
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
                            join_q(module, &format!("{type_name}::{method_name}")),
                            rel_path,
                        );
                        // Only methods the declaration pass modelled (type in the analysis set).
                        if run_if_modelled(tables, &caller) {
                            run(tables, caller, &method.block);
                        }
                    }
                }
            }
            Item::Mod(item_mod) => {
                if let Some((_, inner)) = &item_mod.content {
                    if depth < MAX_INLINE_DEPTH {
                        let inner_module = join_q(module, &raw_name(&item_mod.ident));
                        process_bodies(
                            tables,
                            &inner_module,
                            rel_path,
                            source_hash,
                            inner,
                            depth + 1,
                        );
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
