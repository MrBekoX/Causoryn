//! Resolution of path calls (`f()`, `m::f()`, `Type::f()`) against the symbol tables.

use serde_json::json;

use super::calls::CallVisitor;
use super::cfgs::{alternatives_exhaust, Gates};
use super::tables::NodeKey;

impl CallVisitor<'_> {
    pub(super) fn resolve_path_call(
        &mut self,
        idents: &[String],
        start_line: usize,
        end_line: usize,
    ) {
        let call_text = idents.join("::");
        if idents.len() == 1 {
            let name = &idents[0];
            // 0) A local binding of that name in scope: the call reaches it.
            if self.is_local(name) {
                self.emit_local_call(name, start_line, end_line);
                return;
            }
            // 1) Direct call to a free fn in the same module -> verified, unless a declaration
            //    of that name exists only in some build configurations.
            if let Some(target) = self
                .tables
                .free_fn_by_file
                .get(&(self.rel_path.to_string(), self.module.to_string()))
                .and_then(|file_fns| file_fns.get(name))
            {
                let target = target.clone();
                let decls = self
                    .tables
                    .fn_gates
                    .get(&(
                        self.rel_path.to_string(),
                        self.module.to_string(),
                        name.clone(),
                    ))
                    .cloned()
                    .unwrap_or_default();
                // Competing declarations of the name (one per configuration) are verified only
                // when they are exhaustive; a single declaration is judged by its gates against
                // the caller's (`emit_gated_call_edge`).
                // A `use` that binds the name under a gate of its own competes with the fn too.
                let gated_use = self.tables.tree.gated_use_names.contains(&(
                    self.rel_path.to_string(),
                    self.module.to_string(),
                    name.clone(),
                ));
                let competing = decls.len() > 1 || gated_use;
                let exhaustive =
                    !gated_use && (decls.iter().any(Vec::is_empty) || alternatives_exhaust(&decls));
                if competing && !exhaustive {
                    let reason = "the callee is declared only in some build configurations (competing cfg-gated declarations of the name, with no `not(..)` alternative)";
                    let rationale = format!(
                        "CALLS: direct call '{name}' resolved to '{t}' in the same module; capped to heuristic: {reason}.",
                        t = target.qualified
                    );
                    let ambiguity =
                        Some(json!({ "candidates": [target.qualified.clone()], "reason": reason }));
                    self.emit_call_edge(
                        target,
                        "heuristic",
                        start_line,
                        end_line,
                        rationale,
                        ambiguity,
                    );
                    return;
                }
                let rationale = format!(
                    "CALLS: direct call '{name}' resolved to '{t}', defined in the same module (verified; syn AST, no semantic resolver).",
                    t = target.qualified
                );
                // Made by some declarations of a caller declared under competing build
                // configurations only: the call exists in their configurations only.
                let alternative = self
                    .alt_common
                    .as_ref()
                    .is_some_and(|common| !common.contains(name));
                if alternative {
                    self.fact_gates
                        .push(Gates::from([super::altcalls::DECLARATION_GATE.to_string()]));
                }
                self.emit_gated_call_edge(
                    (target, competing),
                    "verified",
                    (start_line, end_line),
                    rationale,
                    None,
                );
                if alternative {
                    self.fact_gates.pop();
                }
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

        // A path that starts at a type parameter reaches the argument type's item.
        if self.type_params.contains(&idents[0]) {
            self.emit_unresolved(call_text.clone(), &call_text, start_line, end_line);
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
}
