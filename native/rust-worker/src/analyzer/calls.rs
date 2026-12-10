//! Pass 3: AST body traversal and CALLS edge resolution against symbol tables.

use std::collections::BTreeSet;

use serde_json::{json, Value};
use syn::visit::Visit;
use syn::{Expr, Item, Pat, Stmt};

use super::call_scopes::{expr_attrs, hoist_item, BindScope};
use super::cfgs::{gate_set, union, Gates};
use super::complexity;
use super::tables::{
    insert_node, push_edge, push_evidence, raw_name, span_lines, NodeKey, Tables, MAX_CANDIDATES,
};

/// `assert*!` macros nested inside walked macros are re-parsed at most this many levels deep
/// (every level re-parses its whole body, so unbounded nesting would be quadratic).
const MAX_MACRO_DEPTH: usize = 2;

/// Candidate names spelled out in a CALLS rationale (the full capped list is `ambiguity.candidates`).
const MAX_INLINE_CANDIDATES: usize = 3;

pub(super) struct CallVisitor<'a> {
    pub(super) rel_path: &'a str,
    pub(super) source_hash: &'a str,
    /// Symbol-name module of the caller (file module plus inline `mod` segments).
    pub(super) module: &'a str,
    pub(super) tables: &'a mut Tables,
    pub(super) caller: NodeKey,
    /// Walked macros currently being visited (nested asserts).
    pub(super) macro_depth: usize,
    /// Decision points of the body walked so far (cyclomatic complexity, `complexity.rs`).
    pub(super) decisions: usize,
    /// Lexical scopes of the body, innermost last; a bare call whose name is bound in one of
    /// them reaches that binding, not the module-level fn of the same name.
    pub(super) scopes: Vec<BindScope>,
    /// The cfg predicates the caller exists under (its fn, impl or trait, modules and file).
    pub(super) caller_gates: Gates,
    /// The caller is declared under competing build configurations: the bare names every
    /// declaration calls (`altcalls.rs`).
    pub(super) alt_common: Option<BTreeSet<String>>,
    /// The predicates of the statements, expressions and arms around the call being resolved,
    /// innermost last (the syntax that creates the fact).
    pub(super) fact_gates: Vec<Gates>,
    /// Type parameters of the fn and of its impl or trait: `T::f()` calls an item of whatever
    /// `T` is instantiated with, never of a workspace type that happens to be named `T`.
    pub(super) type_params: BTreeSet<String>,
}

impl<'a> CallVisitor<'a> {
    /// Enters a statement, expression or arm; true when its attributes carry a gate.
    pub(super) fn enter_gates(&mut self, attrs: &[syn::Attribute]) -> bool {
        let gates = gate_set(attrs);
        if gates.is_empty() {
            return false;
        }
        self.fact_gates.push(gates);
        true
    }

    pub(super) fn leave_gates(&mut self, entered: bool) {
        if entered {
            self.fact_gates.pop();
        }
    }

    pub(super) fn resolve_candidates(&mut self, mut candidates: Vec<NodeKey>) -> Vec<NodeKey> {
        candidates.sort();
        candidates.dedup();
        candidates
    }

    pub(super) fn emit_call_edge(
        &mut self,
        target: NodeKey,
        resolution: &'static str,
        start_line: usize,
        end_line: usize,
        rationale: String,
        ambiguity: Option<Value>,
    ) {
        self.emit_gated_call_edge(
            (target, false),
            resolution,
            (start_line, end_line),
            rationale,
            ambiguity,
        );
    }

    /// `target_exempt`: the callee's own gates were already judged (competing declarations of
    /// one name, `call_paths.rs`).
    pub(super) fn emit_gated_call_edge(
        &mut self,
        (target, target_exempt): (NodeKey, bool),
        resolution: &'static str,
        (start_line, end_line): (usize, usize),
        rationale: String,
        ambiguity: Option<Value>,
    ) {
        // A call keeps its resolution when it holds in every configuration in which its caller
        // exists: the gates of the call syntax and of the callee are all gates of the caller.
        let call_gates = self
            .fact_gates
            .iter()
            .fold(Gates::new(), |all, g| union(&all, g));
        let target_gates = if target_exempt {
            Gates::new()
        } else {
            self.tables
                .item_gates
                .get(&target)
                .cloned()
                .unwrap_or_default()
        };
        let (resolution, rationale, ambiguity) = if resolution == "verified"
            && !union(&call_gates, &target_gates).is_subset(&self.caller_gates)
        {
            let reason = "the call or its callee exists under a build configuration (cfg gate) that does not hold wherever the caller exists";
            (
                "heuristic",
                format!("{rationale} Capped to heuristic: {reason}."),
                Some(json!({ "candidates": [target.qualified.clone()], "reason": reason })),
            )
        } else {
            (resolution, rationale, ambiguity)
        };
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
    pub(super) fn emit_unresolved(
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
    pub(super) fn emit_ambiguous_unresolved(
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

    /// Whether a bare name is bound by a local binding at this point of the body (parameter,
    /// `let`, pattern binding, closure parameter, block-level item or `use`).
    pub(super) fn is_local(&self, name: &str) -> bool {
        self.scopes
            .iter()
            .any(|scope| scope.opaque || scope.names.contains(name))
    }

    pub(super) fn bind(&mut self, name: String) {
        if let Some(scope) = self.scopes.last_mut() {
            scope.names.insert(name);
        }
    }

    /// Binds every name of a pattern in the innermost scope. A guard expression sees the
    /// bindings of its pattern and is walked after them.
    pub(super) fn bind_pat(&mut self, pat: &Pat) {
        match pat {
            Pat::Ident(ident) => {
                self.bind(raw_name(&ident.ident));
                if let Some((_, sub)) = &ident.subpat {
                    self.bind_pat(sub);
                }
            }
            Pat::Guard(guarded) => {
                self.bind_pat(&guarded.pat);
                self.visit_expr(&guarded.guard);
            }
            Pat::Or(or) => or.cases.iter().for_each(|case| self.bind_pat(case)),
            Pat::Paren(paren) => self.bind_pat(&paren.pat),
            Pat::Reference(reference) => self.bind_pat(&reference.pat),
            Pat::Slice(slice) => slice.elems.iter().for_each(|elem| self.bind_pat(elem)),
            Pat::Struct(st) => st.fields.iter().for_each(|field| self.bind_pat(&field.pat)),
            Pat::Tuple(tuple) => tuple.elems.iter().for_each(|elem| self.bind_pat(elem)),
            Pat::TupleStruct(ts) => ts.elems.iter().for_each(|elem| self.bind_pat(elem)),
            Pat::Type(typed) => self.bind_pat(&typed.pat),
            Pat::Macro(_) | Pat::Verbatim(_) => {
                if let Some(scope) = self.scopes.last_mut() {
                    scope.opaque = true;
                }
            }
            _ => {}
        }
    }

    /// Calls reached through a call to `f(..)` whose name is bound locally: the callee is the
    /// local binding (a closure, a fn pointer, a nested fn or an imported item), not an item of
    /// the module, so no edge to a workspace symbol is drawn.
    pub(super) fn emit_local_call(&mut self, name: &str, start_line: usize, end_line: usize) {
        let target = insert_node(
            self.tables,
            NodeKey::virtual_("UnknownExternal", "(anonymous-call)".to_string()),
            json!({}),
        );
        let rationale = format!(
            "CALLS: call '{name}' reaches a local binding (parameter, `let`, pattern binding, closure parameter, nested fn or block-level `use`) that shadows any item of that name; no workspace symbol is claimed (unresolved)."
        );
        self.emit_call_edge(target, "unresolved", start_line, end_line, rationale, None);
    }

    pub(super) fn resolve_method_call(&mut self, name: &str, start_line: usize, end_line: usize) {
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

/// The segment names a call path is resolved by. A qualified-self path (`<X>::f`,
/// `<X as Trait>::f`) is type-relative: `<Type>::f` becomes `Type::f`, `<X as Trait>::f`
/// becomes `Trait::f`, so it always has two or more names and never reaches the bare-call
/// branch. When the self type is no path (`<[T]>::f`, `<_>::f`, `<(A, B)>::f`) there is no
/// name to match on and the call is unresolved (`Err` carries its text).
fn qualified_self_idents(path: &syn::ExprPath) -> Result<Vec<String>, String> {
    let names = |path: &syn::Path| -> Vec<String> {
        path.segments
            .iter()
            .map(|segment| raw_name(&segment.ident))
            .collect()
    };
    let Some(qself) = &path.qself else {
        return Ok(names(&path.path));
    };
    let tail = names(&path.path);
    if qself.position > 0 {
        return Ok(tail);
    }
    match &*qself.ty {
        syn::Type::Path(ty) if ty.qself.is_none() => {
            let Some(last) = ty.path.segments.last() else {
                return Err(format!("<_>::{}", tail.join("::")));
            };
            let mut idents = vec![raw_name(&last.ident)];
            idents.extend(tail);
            Ok(idents)
        }
        _ => Err(format!("<_>::{}", tail.join("::"))),
    }
}

impl<'a, 'ast> Visit<'ast> for CallVisitor<'a> {
    // Nested items inside functions are not walked (documented unsupported).
    fn visit_item(&mut self, _item: &'ast Item) {}

    /// A block is a scope: its items are visible in all of it (also before their declaration);
    /// its `let` bindings are visible after their statement.
    fn visit_block(&mut self, block: &'ast syn::Block) {
        let mut scope = BindScope::default();
        for stmt in &block.stmts {
            if let Stmt::Item(item) = stmt {
                hoist_item(item, &mut scope);
            }
        }
        self.scopes.push(scope);
        for stmt in &block.stmts {
            self.visit_stmt(stmt);
        }
        self.scopes.pop();
    }

    fn visit_expr(&mut self, expr: &'ast Expr) {
        let entered = self.enter_gates(expr_attrs(expr));
        syn::visit::visit_expr(self, expr);
        self.leave_gates(entered);
    }

    /// A statement macro (`#[cfg(..)] assert_eq!(..);`): its own attributes gate its arguments.
    fn visit_stmt_macro(&mut self, mac: &'ast syn::StmtMacro) {
        let entered = self.enter_gates(&mac.attrs);
        syn::visit::visit_stmt_macro(self, mac);
        self.leave_gates(entered);
    }

    /// A struct-literal field (`S { #[cfg(..)] a: f(), .. }`): its attributes gate its value.
    fn visit_field_value(&mut self, field: &'ast syn::FieldValue) {
        let entered = self.enter_gates(&field.attrs);
        syn::visit::visit_field_value(self, field);
        self.leave_gates(entered);
    }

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
            Expr::Path(path) => match qualified_self_idents(path) {
                // `<X>::f(..)` and `<X as Trait>::f(..)` call an item of `X` (or of the trait):
                // never the module's own bare `f`, whatever its path segments alone look like.
                Err(text) => self.emit_unresolved(text.clone(), &text, start_line, end_line),
                Ok(idents) => self.resolve_path_call(&idents, start_line, end_line),
            },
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

    // Decision points (cyclomatic complexity): counted in this one walk, then the walk
    // continues, so the recursion is the existing one. The scope rules of the construct
    // (Reference `names.scopes.pattern-bindings`) are applied in the same methods.

    /// `if` / `if let`: the bindings of the condition are visible in the then-block (and the
    /// rest of the condition), not in the else branch.
    fn visit_expr_if(&mut self, expr: &'ast syn::ExprIf) {
        self.decisions += 1;
        self.scopes.push(BindScope::default());
        self.visit_expr(&expr.cond);
        self.visit_block(&expr.then_branch);
        self.scopes.pop();
        if let Some((_, otherwise)) = &expr.else_branch {
            self.visit_expr(otherwise);
        }
    }

    /// `while` / `while let`: the bindings of the condition are visible in the body.
    fn visit_expr_while(&mut self, expr: &'ast syn::ExprWhile) {
        self.decisions += 1;
        self.scopes.push(BindScope::default());
        self.visit_expr(&expr.cond);
        self.visit_block(&expr.body);
        self.scopes.pop();
    }

    fn visit_expr_loop(&mut self, expr: &'ast syn::ExprLoop) {
        self.decisions += 1;
        syn::visit::visit_expr_loop(self, expr);
    }

    /// `for PAT in EXPR { .. }`: the iterator expression is evaluated outside the pattern's scope.
    fn visit_expr_for_loop(&mut self, expr: &'ast syn::ExprForLoop) {
        self.decisions += 1;
        self.visit_expr(&expr.expr);
        self.scopes.push(BindScope::default());
        self.bind_pat(&expr.pat);
        self.visit_block(&expr.body);
        self.scopes.pop();
    }

    /// An `if let` / `while let` condition: the scrutinee first, then the bindings.
    fn visit_expr_let(&mut self, expr: &'ast syn::ExprLet) {
        self.visit_expr(&expr.expr);
        self.bind_pat(&expr.pat);
    }

    /// A closure's parameters are visible in its body only.
    fn visit_expr_closure(&mut self, closure: &'ast syn::ExprClosure) {
        self.scopes.push(BindScope::default());
        for input in &closure.inputs {
            self.bind_pat(input);
        }
        self.visit_expr(&closure.body);
        self.scopes.pop();
    }

    /// A match arm's bindings are visible in its guard and its body.
    fn visit_arm(&mut self, arm: &'ast syn::Arm) {
        self.decisions += complexity::arm_decisions(arm);
        let entered = self.enter_gates(&arm.attrs);
        self.scopes.push(BindScope::default());
        self.bind_pat(&arm.pat);
        self.visit_expr(&arm.body);
        self.scopes.pop();
        self.leave_gates(entered);
    }

    /// `let PAT = EXPR [else { .. }];`: the initializer (and the `else` block) cannot see the
    /// bindings of the pattern; the rest of the block does.
    fn visit_local(&mut self, local: &'ast syn::Local) {
        self.decisions += complexity::let_else_decisions(local);
        let entered = self.enter_gates(&local.attrs);
        if let Some(init) = &local.init {
            self.visit_expr(&init.expr);
            if let Some((_, diverge)) = &init.diverge {
                self.visit_expr(diverge);
            }
        }
        self.leave_gates(entered);
        self.bind_pat(&local.pat);
    }

    fn visit_expr_binary(&mut self, expr: &'ast syn::ExprBinary) {
        self.decisions += complexity::short_circuit_decisions(&expr.op);
        syn::visit::visit_expr_binary(self, expr);
    }
}
