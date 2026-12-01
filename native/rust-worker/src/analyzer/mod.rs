//! Deterministic analysis based on syn 3 (Cargo.lock pins 3.0.10).
//!
//! Extraction contract (native/rust-worker/PROTOCOL.md v1):
//! - Declarations: fn → Function, struct/enum → Class, trait → Interface,
//!   impl fn → Method (CONTAINS File→type, type→Method).
//! - CALLS resolution:
//!     * bare call to a fn defined in the same module → verified; a single
//!       match in another file → heuristic; several matches → no edge to any
//!       candidate: unresolved + UnknownExternal + multi-candidate ambiguity,
//!     * qualified path call (a::B::c / B::c) → matched on the last 2 segments,
//!       which checks neither module prefixes nor `use` imports, so a single
//!       match is heuristic + explicit ambiguity
//!       ("unverified-module-prefix-suffix-match"), several matches draw no
//!       edge to any candidate (unresolved + UnknownExternal + multi-candidate
//!       ambiguity), and no match is unresolved + UnknownExternal,
//!     * method call (x.foo()) → the receiver type is not resolved (no trait
//!       dispatch) → heuristic; a single name-table candidate is the target,
//!       several candidates → unresolved + ambiguity (no arbitrary target),
//!       none → unresolved.
//!
//!   verified/heuristic edges carry "semantic-symbol" evidence, unresolved
//!   edges and CONTAINS carry "ast-span", ROUTES_TO carries "route-attribute"
//!   (the rationale text states honestly that the basis is a name table —
//!   there is no semantic resolver).
//! - Route detection: #[get/post/put/delete/patch/head/options/connect/trace("…")]
//!   and #[route("…", method = …)] (axum/actix/rocket patterns) → Endpoint
//!   node + ROUTES_TO (verified, syntactic binding).
//! - Determinism: BTreeMap/BTreeSet, canonical ordering, no clock reads.

mod calls;
mod declarations;
mod routes;
mod tables;

#[cfg(test)]
mod tests;

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{json, Value};

use crate::protocol::{
    ANALYZER_ID, ANALYZER_VERSION, MAX_RESPONSE_NODES, PROTOCOL_VERSION, ROUTE_DETECTION,
};
use crate::sha256::sha256_hex;

pub use tables::{Diagnostic, FileEntry};

use tables::{
    insert_node, module_path_of, node_ref_value, NodeKey, Tables, UNSUPPORTED_CONSTRUCTS,
};

fn round4(value: f64) -> f64 {
    (value * 10_000.0).round() / 10_000.0
}

/// Executes the full three-pass analysis and produces the protocol response JSON.
/// `max_nodes` == 0 or > `MAX_RESPONSE_NODES` clamps to `MAX_RESPONSE_NODES`
/// (defense-in-depth alongside protocol validation).
pub fn analyze(id: &Value, files: &[FileEntry], max_nodes: usize) -> Value {
    let budget = if max_nodes == 0 || max_nodes > MAX_RESPONSE_NODES {
        MAX_RESPONSE_NODES
    } else {
        max_nodes
    };
    let mut tables = Tables::default();

    // Pass 1: parse files and register File nodes (even unparseable files emit
    // a File node with sourceHash plus a PARSE_ERROR diagnostic).
    let mut parsed_trees: Vec<Option<syn::File>> = Vec::with_capacity(files.len());
    for entry in files {
        let module = module_path_of(&entry.path);
        let source_hash = sha256_hex(entry.content.as_bytes());

        let file_key = NodeKey::with_path("File", entry.path.clone(), &entry.path);
        insert_node(&mut tables, file_key, json!({ "sourceHash": source_hash }));
        tables
            .free_fn_by_file
            .push((module.clone(), BTreeMap::new()));

        match syn::parse_file(&entry.content) {
            Ok(tree) => {
                parsed_trees.push(Some(tree));
            }
            Err(err) => {
                let line = err.span().start().line.max(1);
                tables.diagnostics.push(Diagnostic {
                    relative_path: entry.path.clone(),
                    code: "PARSE_ERROR".to_string(),
                    message: format!("file could not be parsed: {err}"),
                    line,
                });
                parsed_trees.push(None);
                continue;
            }
        }
    }

    // Pass 2: CONTAINS + symbol tables + route attributes (parsed files only).
    for (idx, entry) in files.iter().enumerate() {
        let Some(tree) = &parsed_trees[idx] else {
            continue;
        };
        let module = module_path_of(&entry.path);
        let source_hash = sha256_hex(entry.content.as_bytes());
        declarations::process_items(&mut tables, &module, &entry.path, &source_hash, &tree.items);
    }

    // Pass 3: calls inside function/method bodies (after all tables are populated).
    for (idx, entry) in files.iter().enumerate() {
        let Some(tree) = &parsed_trees[idx] else {
            continue;
        };
        let module = module_path_of(&entry.path);
        let source_hash = sha256_hex(entry.content.as_bytes());
        calls::process_bodies(&mut tables, &module, &entry.path, &source_hash, &tree.items);
    }

    // Canonical output ordering and response node budget enforcement.
    let mut nodes: Vec<Value> = tables.nodes.values().cloned().collect();
    if nodes.len() > budget {
        let kept: BTreeSet<NodeKey> = tables.nodes.keys().take(budget).cloned().collect();
        nodes.truncate(budget);
        tables
            .edges
            .retain(|edge| kept.contains(&edge.from) && kept.contains(&edge.to));
        let mut kept_evidence: Vec<Value> = Vec::new();
        for edge in &tables.edges {
            kept_evidence.extend(edge.evidence.iter().cloned());
        }
        tables.evidence = kept_evidence;
        tables.diagnostics.push(Diagnostic {
            relative_path: String::new(),
            code: "RESPONSE_TRUNCATED".to_string(),
            message: format!(
                "response node budget ({budget}) exceeded; {budget} nodes were published and {} edges with unpublished endpoints were dropped (no dangling edges)",
                tables.edge_index.len() - tables.edges.len()
            ),
            line: 0,
        });
    }
    tables.edges.sort_by(|a, b| {
        let key_a = (a.kind, a.from.clone(), a.to.clone(), a.resolution);
        let key_b = (b.kind, b.from.clone(), b.to.clone(), b.resolution);
        key_a.cmp(&key_b)
    });
    let edges: Vec<Value> = tables
        .edges
        .iter()
        .map(|edge| {
            let mut value = json!({
                "kind": edge.kind,
                "from": node_ref_value(&edge.from),
                "to": node_ref_value(&edge.to),
                "resolution": edge.resolution,
                "evidence": edge.evidence,
            });
            if let Some(ambiguity) = &edge.ambiguity {
                value["ambiguity"] = ambiguity.clone();
            }
            value
        })
        .collect();
    let mut evidence: Vec<Value> = tables.evidence.clone();
    evidence.sort_by(|a, b| {
        let key_a = serde_json::to_string(a).unwrap_or_default();
        let key_b = serde_json::to_string(b).unwrap_or_default();
        key_a.cmp(&key_b)
    });
    evidence.dedup_by(|a, b| a == b);

    let diagnostics: Vec<Value> = tables
        .diagnostics
        .iter()
        .map(|diagnostic| {
            json!({
                "relativePath": diagnostic.relative_path,
                "code": diagnostic.code,
                "message": diagnostic.message,
                "line": diagnostic.line,
            })
        })
        .collect();

    let total_edges = edges.len();
    let verified_edges = tables
        .edges
        .iter()
        .filter(|edge| edge.resolution == "verified")
        .count();
    let coverage = if total_edges == 0 {
        0.0
    } else {
        round4(verified_edges as f64 / total_edges as f64)
    };

    let status = if tables.diagnostics.is_empty() {
        "ready"
    } else {
        "partial"
    };

    json!({
        "id": id,
        "protocolVersion": PROTOCOL_VERSION,
        "status": status,
        "worker": {
            "analyzerId": ANALYZER_ID,
            "analyzerVersion": ANALYZER_VERSION,
        },
        "capabilities": {
            "astParse": true,
            "symbolResolution": true,
            "containsEdges": true,
            "callEdges": true,
            "importEdges": false,
            "routeDetection": ROUTE_DETECTION,
            "frameworkLinkers": false,
        },
        "coverageRatio": coverage,
        "unsupportedConstructs": UNSUPPORTED_CONSTRUCTS,
        "warnings": [],
        "diagnostics": diagnostics,
        "nodes": nodes,
        "edges": edges,
        "evidence": evidence,
    })
}
