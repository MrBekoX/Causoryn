//! Shared data model, symbol tables, and deterministic graph/evidence helpers.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{json, Value};
use syn::spanned::Spanned;

use crate::protocol::{ANALYZER_ID, ANALYZER_VERSION};

use super::cfgs::Gates;
use super::modtree::{ModId, ModuleTree};
use super::resolve::ModTypes;
use super::routes::RouteDecl;

pub struct FileEntry {
    pub path: String,
    pub content: String,
}

pub struct Diagnostic {
    pub relative_path: String,
    pub code: String,
    pub message: String,
    pub line: usize,
}

/// Node identity (domain NodeRef counterpart; empty `rel_path` omits `relativePath`).
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct NodeKey {
    pub(super) kind: &'static str,
    pub(super) qualified: String,
    pub(super) rel_path: String,
}

impl NodeKey {
    pub(super) fn with_path(kind: &'static str, qualified: String, rel_path: &str) -> Self {
        NodeKey {
            kind,
            qualified,
            rel_path: rel_path.to_string(),
        }
    }

    pub(super) fn virtual_(kind: &'static str, qualified: String) -> Self {
        NodeKey {
            kind,
            qualified,
            rel_path: String::new(),
        }
    }
}

#[derive(Clone)]
pub(super) struct EdgeRec {
    pub(super) kind: &'static str,
    pub(super) from: NodeKey,
    pub(super) to: NodeKey,
    pub(super) resolution: &'static str,
    pub(super) evidence: Vec<Value>,
    /// Serialized evidence already on this edge (O(log n) duplicate check on merge).
    evidence_keys: BTreeSet<String>,
    pub(super) ambiguity: Option<Value>,
}

/// Edge merge key: (kind, from, to, resolution).
/// Edges with the same key merge into a single `EdgeRec`; canonical output
/// ordering uses the same tuple.
#[derive(PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct EdgeKey {
    kind: &'static str,
    from: NodeKey,
    to: NodeKey,
    resolution: &'static str,
}

/// Constructs intentionally not modelled by this analyzer (`unsupportedConstructs`).
pub(super) const UNSUPPORTED_CONSTRUCTS: [&str; 8] = [
    // Method call receiver types are not resolved: trait method dispatch is not
    // answered (single candidate -> heuristic; multiple -> unresolved + ambiguity).
    "trait-method-dispatch",
    // Macro bodies are not walked (except the assert family); macro-defined items are skipped.
    "macro-defined-items",
    // `use` paths map to module files only through the module tree built from `mod`
    // declarations; re-export chains, `cfg_attr(path)` and macro-generated `use` are not followed.
    "use-reexport-resolution",
    // Symbols outside the analysis set are not resolved (UnknownExternal); workspace
    // crates are not matched by name because Cargo.toml is not part of the analysis set.
    "cross-crate-symbol-resolution",
    // Bodies of nested fn/trait/impl items inside a function are not walked.
    "nested-fn-items",
    // Struct literals (`Order { .. }`) do not emit REFERENCES edges.
    "struct-literal-references",
    // `#[derive(...)]` generated impls produce no IMPLEMENTS edges.
    "derive-generated-impls",
    // `where Self: Trait` supertraits and blanket impls (`impl<T: A> B for T`) are not modelled.
    "where-clause-heritage",
];

/// Estimated response bytes after which graph-fact edges (heritage, IMPORTS) are no longer
/// emitted. They are emitted after CALLS / ROUTES_TO / TESTS, so the facts that existed before
/// the graph-fact passes are never starved (K-036); 64 MiB (67.1 MB) is the adapter's response
/// limit. On real code the estimate is 1-3% BELOW the real size (est/real 0.975-0.988 over
/// the cargo registry), on the synthetic fixtures it runs above it; 54 MB estimated is about
/// 55 MB real on real code, 17% under the limit.
pub(super) const RESPONSE_SOFT_BYTES: usize = 54_000_000;

/// Candidate names listed per ambiguity block (CALLS, IMPLEMENTS, INHERITS); the total is
/// always stated next to them.
pub(super) const MAX_CANDIDATES: usize = 20;

/// Where a graph fact points. Under the response budget the facts that point into the workspace
/// are emitted before the heuristic ones to `UnknownExternal` nodes (std / external crates):
/// the latter cost about 1 KB each and carry the least information.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Reach {
    Workspace,
    Outside,
}

/// Rough JSON size of a node / edge excluding evidence (response size estimate).
const NODE_BYTES: usize = 250;
const EDGE_BYTES: usize = 300;

/// Longest source-derived text echoed into a rationale, warning or diagnostic.
const MAX_ECHO_CHARS: usize = 160;

/// Identifier text without the raw prefix (`r#type` -> `type`), so one name has one spelling.
pub(super) fn raw_name(ident: &syn::Ident) -> String {
    let text = ident.to_string();
    text.strip_prefix("r#").unwrap_or(&text).to_string()
}

/// Source-derived text clipped for echoing (char-boundary safe).
pub(super) fn clip(text: &str) -> String {
    match text.char_indices().nth(MAX_ECHO_CHARS) {
        None => text.to_string(),
        Some((end, _)) => format!("{}... ({} chars)", &text[..end], text.chars().count()),
    }
}

#[derive(Default)]
pub(super) struct Tables {
    pub(super) nodes: BTreeMap<NodeKey, Value>,
    /// Free functions per (file, module): ident -> node key. The file is part of the key so
    /// `lib.rs` and `main.rs` (both module `crate`) never merge.
    pub(super) free_fn_by_file: BTreeMap<(String, String), BTreeMap<String, NodeKey>>,
    /// (last module segment, fn name) -> candidates for qualified path calls.
    pub(super) free_fn_global: BTreeMap<(String, String), Vec<NodeKey>>,
    /// Bare fn name -> candidates for cross-file matches without import evidence.
    pub(super) free_fn_bare: BTreeMap<String, Vec<NodeKey>>,
    /// (owning type/trait name, method name) -> candidates.
    pub(super) methods: BTreeMap<(String, String), Vec<NodeKey>>,
    /// Bare method name -> candidates for method-call resolution.
    pub(super) methods_bare: BTreeMap<String, Vec<NodeKey>>,
    /// Declared structs/enums by name (name-based fallback when binding `impl` blocks).
    pub(super) declared_types: BTreeMap<String, Vec<NodeKey>>,
    /// Module tree (crate roots, `mod` files, `use` entries) built before the declaration pass.
    pub(super) tree: ModuleTree,
    /// (module, name) -> struct/enum/trait nodes declared there (exact path resolution).
    pub(super) mod_types: ModTypes,
    /// (module, name) -> free fn nodes declared there (exact path resolution of handlers).
    pub(super) mod_fns: BTreeMap<(ModId, String), Vec<NodeKey>>,
    /// (file, module, fn name) -> the own cfg predicates of each declaration of the name
    /// (an empty list is an ungated declaration), for the `verified` check of a bare call.
    pub(super) fn_gates: BTreeMap<(String, String, String), Vec<Vec<String>>>,
    /// Node -> the normalised cfg predicates it exists under (its own, its modules', its file's;
    /// the common ones when the node is declared more than once).
    pub(super) item_gates: BTreeMap<NodeKey, Gates>,
    /// Callers declared more than once, with what their declarations have in common
    /// (`altcalls.rs`).
    pub(super) alternatives: BTreeMap<NodeKey, super::altcalls::Alternatives>,
    /// Handlers with a route attribute, resolved against the registrations in `routes.rs`.
    pub(super) route_decls: Vec<RouteDecl>,
    /// Trait name -> trait nodes anywhere in the analysis set (name-based fallback).
    pub(super) traits_by_name: BTreeMap<String, Vec<NodeKey>>,
    /// File path -> SHA-256 of its content (evidence `sourceHash`).
    pub(super) hashes: BTreeMap<String, String>,
    pub(super) warnings: Vec<String>,
    pub(super) warnings_dropped: usize,
    /// Estimated response size so far, the budget for graph facts, and how many were refused.
    pub(super) est_bytes: usize,
    pub(super) fact_budget: usize,
    pub(super) facts_dropped: usize,
    pub(super) edges: Vec<EdgeRec>,
    /// EdgeKey -> index in `edges`, giving O(E log E) merging instead of O(E^2).
    pub(super) edge_index: BTreeMap<EdgeKey, usize>,
    evidence_seen: BTreeSet<String>,
    pub(super) evidence: Vec<Value>,
    pub(super) diagnostics: Vec<Diagnostic>,
}

/// Individually listed warnings are capped; the rest is summarised in one line.
const MAX_WARNINGS: usize = 50;

impl Tables {
    /// Records the cfg predicates a node exists under; a node declared twice (competing
    /// declarations) keeps the predicates both share.
    pub(super) fn note_gates(&mut self, key: &NodeKey, gates: Gates) {
        match self.item_gates.get_mut(key) {
            Some(known) => known.retain(|predicate| gates.contains(predicate)),
            None => {
                self.item_gates.insert(key.clone(), gates);
            }
        }
    }

    pub(super) fn with_fact_budget(fact_budget: usize) -> Self {
        Tables {
            fact_budget,
            ..Tables::default()
        }
    }

    pub(super) fn warn(&mut self, message: String) {
        if self.warnings.len() < MAX_WARNINGS {
            self.warnings.push(message);
        } else {
            self.warnings_dropped += 1;
        }
    }

    /// Whether one more graph-fact edge fits the response budget; `false` (and a counted drop)
    /// once the estimated response size reached it.
    pub(super) fn reserve_fact(&mut self) -> bool {
        if self.est_bytes >= self.fact_budget {
            self.facts_dropped += 1;
            return false;
        }
        true
    }

    /// Sorts the name tables that candidate lists are cut from (once, after declarations).
    pub(super) fn finish_declarations(&mut self) {
        for list in self.traits_by_name.values_mut() {
            list.sort();
            list.dedup();
        }
    }
}

pub(super) fn span_lines<T: Spanned>(item: &T) -> (usize, usize) {
    let span = item.span();
    let start = span.start().line.max(1);
    let end = span.end().line.max(start);
    (start, end)
}

fn node_value(key: &NodeKey, attributes: Value) -> Value {
    let mut value = json!({
        "kind": key.kind,
        "qualifiedName": key.qualified,
        "language": "rust",
        "attributes": attributes,
    });
    if !key.rel_path.is_empty() {
        value["relativePath"] = Value::String(key.rel_path.clone());
    }
    value
}

pub(super) fn node_ref_value(key: &NodeKey) -> Value {
    let mut value = json!({
        "kind": key.kind,
        "qualifiedName": key.qualified,
    });
    if !key.rel_path.is_empty() {
        value["relativePath"] = Value::String(key.rel_path.clone());
    }
    value
}

pub(super) fn insert_node(tables: &mut Tables, key: NodeKey, attributes: Value) -> NodeKey {
    if !tables.nodes.contains_key(&key) {
        tables.est_bytes += NODE_BYTES + key.qualified.len();
        tables
            .nodes
            .insert(key.clone(), node_value(&key, attributes));
    }
    key
}

/// Records a 1-based declaration line range on a symbol node (PROTOCOL.md
/// "Node fields": `span`). A node declared more than once (one method name in
/// two impl blocks of the same type) gets the smallest range that covers every
/// declaration, so the result does not depend on visit order.
pub(super) fn widen_node_span(
    tables: &mut Tables,
    key: &NodeKey,
    start_line: usize,
    end_line: usize,
) {
    let Some(node) = tables.nodes.get_mut(key) else {
        return;
    };
    let (start, end) = match node.get("span") {
        Some(current) => (
            current["startLine"]
                .as_u64()
                .map_or(start_line, |line| (line as usize).min(start_line)),
            current["endLine"]
                .as_u64()
                .map_or(end_line, |line| (line as usize).max(end_line)),
        ),
        None => (start_line, end_line),
    };
    node["span"] = json!({ "startLine": start, "endLine": end });
}

pub(super) fn push_evidence(
    tables: &mut Tables,
    kind: &str,
    rel_path: &str,
    start_line: usize,
    end_line: usize,
    source_hash: &str,
    rationale: String,
) -> Value {
    let evidence = json!({
        "kind": kind,
        "span": {
            "relativePath": rel_path,
            "startLine": start_line,
            "endLine": end_line,
            "sourceHash": source_hash,
        },
        "analyzerId": ANALYZER_ID,
        "analyzerVersion": ANALYZER_VERSION,
        "rationale": rationale,
    });
    let key = serde_json::to_string(&evidence).unwrap_or_default();
    // Each distinct evidence appears inline on its edge and once in the top-level list.
    let size = key.len() * 2;
    if tables.evidence_seen.insert(key) {
        tables.est_bytes += size;
        tables.evidence.push(evidence.clone());
    }
    evidence
}

#[allow(clippy::too_many_arguments)]
pub(super) fn push_edge(
    tables: &mut Tables,
    kind: &'static str,
    from: NodeKey,
    to: NodeKey,
    resolution: &'static str,
    evidence: Value,
    ambiguity: Option<Value>,
) {
    let key = EdgeKey {
        kind,
        from: from.clone(),
        to: to.clone(),
        resolution,
    };
    if let Some(&index) = tables.edge_index.get(&key) {
        let existing = &mut tables.edges[index];
        if existing.ambiguity.is_none() {
            existing.ambiguity = ambiguity;
        }
        // Evidence is sorted once per edge when the response is assembled (sorting here on
        // every merge made heavily shared edges quadratic).
        let evidence_key = serde_json::to_string(&evidence).unwrap_or_default();
        if existing.evidence_keys.insert(evidence_key) {
            existing.evidence.push(evidence);
        }
        return;
    }
    tables.est_bytes += EDGE_BYTES + from.qualified.len() + to.qualified.len();
    tables.edge_index.insert(key, tables.edges.len());
    let evidence_keys = BTreeSet::from([serde_json::to_string(&evidence).unwrap_or_default()]);
    tables.edges.push(EdgeRec {
        kind,
        from,
        to,
        resolution,
        evidence: vec![evidence],
        evidence_keys,
        ambiguity,
    });
}

/// Converts a workspace-relative `.rs` path into a canonical module path
/// (`src/` prefix dropped; trailing `main`/`lib`/`mod` dropped; empty -> `"crate"`).
pub(super) fn module_path_of(rel_path: &str) -> String {
    let trimmed = rel_path.strip_suffix(".rs").unwrap_or(rel_path);
    let mut segments: Vec<&str> = trimmed
        .split('/')
        .filter(|s| !s.is_empty() && *s != ".")
        .collect();
    if segments.first() == Some(&"src") {
        segments.remove(0);
    }
    if let Some(last) = segments.last() {
        if *last == "main" || *last == "lib" || *last == "mod" {
            segments.pop();
        }
    }
    if segments.is_empty() {
        "crate".to_string()
    } else {
        format!("crate::{}", segments.join("::"))
    }
}

pub(super) fn join_q(module: &str, name: &str) -> String {
    format!("{module}::{name}")
}
