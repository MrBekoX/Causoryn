//! Shared data model, symbol tables, and deterministic graph/evidence helpers.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{json, Value};
use syn::spanned::Spanned;

use crate::protocol::{ANALYZER_ID, ANALYZER_VERSION};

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
pub(super) const UNSUPPORTED_CONSTRUCTS: [&str; 6] = [
    // Method call receiver types are not resolved: trait method dispatch is not
    // answered (single candidate -> heuristic; multiple -> unresolved + ambiguity).
    "trait-method-dispatch",
    // Macro bodies are not walked; macro-defined top-level items are skipped.
    "macro-defined-items",
    // `use` imports do not produce IMPORTS edges and are not resolved.
    "use-import-resolution",
    // Symbols outside the analysis set are not resolved (UnknownExternal).
    "cross-crate-symbol-resolution",
    // Bodies of nested fn/trait/impl items inside a function are not walked.
    "nested-fn-items",
    // Struct literals (`Order { .. }`) do not emit REFERENCES edges.
    "struct-literal-references",
];

#[derive(Default)]
pub(super) struct Tables {
    pub(super) nodes: BTreeMap<NodeKey, Value>,
    /// Free functions within the same module (file): ident -> node key.
    pub(super) free_fn_by_file: Vec<(String, BTreeMap<String, NodeKey>)>,
    /// (last module segment, fn name) -> candidates for qualified path calls.
    pub(super) free_fn_global: BTreeMap<(String, String), Vec<NodeKey>>,
    /// Bare fn name -> candidates for cross-file matches without import evidence.
    pub(super) free_fn_bare: BTreeMap<String, Vec<NodeKey>>,
    /// (owning type/trait name, method name) -> candidates.
    pub(super) methods: BTreeMap<(String, String), Vec<NodeKey>>,
    /// Bare method name -> candidates for method-call resolution.
    pub(super) methods_bare: BTreeMap<String, Vec<NodeKey>>,
    /// Declared types: type name -> node key (for binding `impl` blocks).
    pub(super) declared_types: BTreeMap<String, NodeKey>,
    pub(super) edges: Vec<EdgeRec>,
    /// EdgeKey -> index in `edges`, giving O(E log E) merging instead of O(E^2).
    pub(super) edge_index: BTreeMap<EdgeKey, usize>,
    evidence_seen: BTreeSet<String>,
    pub(super) evidence: Vec<Value>,
    pub(super) diagnostics: Vec<Diagnostic>,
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
    tables
        .nodes
        .entry(key.clone())
        .or_insert_with(|| node_value(&key, attributes));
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
    if tables.evidence_seen.insert(key) {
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
        if !existing.evidence.contains(&evidence) {
            existing.evidence.push(evidence);
            existing.evidence.sort_by(|a, b| {
                let key_a = serde_json::to_string(a).unwrap_or_default();
                let key_b = serde_json::to_string(b).unwrap_or_default();
                key_a.cmp(&key_b)
            });
        }
        return;
    }
    tables.edge_index.insert(key, tables.edges.len());
    tables.edges.push(EdgeRec {
        kind,
        from,
        to,
        resolution,
        evidence: vec![evidence],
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
