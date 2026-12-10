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
//!   and #[route("…", method = …)] (axum/actix/rocket patterns) declare handlers; the
//!   registrations of the request (`.service`, `web::scope`, `configure`, `mount`) decide
//!   the path and whether a route exists (`routes.rs`): verified only for a readable
//!   registration, heuristic when a prefix is unreadable, none for a handler nobody serves.
//! - Test intelligence: `#[test]` / `#[tokio::test]` / `#[async_std::test]` / `#[rstest]` fns
//!   are `Test` nodes (any module, inline `mod tests`, `tests/*.rs`); each resolved (verified or
//!   heuristic) call from a test body also yields a TESTS edge with the same resolution label.
//! - Heritage: `impl Trait for Type` -> IMPLEMENTS, `trait A: B` -> INHERITS (type/trait ->
//!   trait). `verified` only on an exact module-tree path; std/external traits are explicit
//!   `UnknownExternal` nodes (heuristic); ambiguous names draw no edge to any candidate.
//! - IMPORTS (File -> File): `mod x;` (incl. confined `#[path]`) and `use crate/self/super`
//!   paths mapped through the module tree built from the crate roots (`modtree.rs`). One edge
//!   per (file, target, resolution) with at most 8 evidence spans.
//! - Emission priority (K-036): CALLS / ROUTES_TO / TESTS are emitted first; IMPLEMENTS /
//!   INHERITS / IMPORTS afterwards, and only while the estimated response size is under
//!   `RESPONSE_SOFT_BYTES` (`FACT_BUDGET_EXCEEDED` is raised after the last phase). Among the
//!   graph facts, those that point into the workspace come before the heuristic ones to
//!   UnknownExternal nodes. Under the node budget, placeholders only graph facts point at are
//!   dropped first.
//! - Hostile input: files that exceed the bounds of `nesting.rs` (bracket / angle-bracket
//!   nesting, prefix-operator chains, token runs) are rejected with a diagnostic before
//!   parsing; inline `mod` nesting, `use` leaves and nested `assert!` re-parsing are bounded.
//! - Cyclomatic complexity (WP9c, `complexity.rs`): every Function / Method / Test with a body
//!   carries `attributes.cyclomatic` = 1 + decision points, counted inside the existing
//!   `CallVisitor` walk (no second walk); a trait method without a default body has no key.
//! - Determinism: BTreeMap/BTreeSet, canonical ordering, no clock reads.

mod aliases;
mod altcalls;
mod call_bodies;
mod call_paths;
mod call_scopes;
mod calls;
mod cfgs;
mod complexity;
mod declarations;
mod heritage;
mod imports;
mod modpaths;
mod modtree;
mod nesting;
mod resolve;
mod route_emit;
mod route_scan;
mod route_walk;
mod routes;
mod tables;
mod testfns;
mod uses;

#[cfg(test)]
mod tests;
#[cfg(test)]
mod tests_cfg_routes;
#[cfg(test)]
mod tests_complexity;
#[cfg(test)]
mod tests_facts;
#[cfg(test)]
mod tests_imports;
#[cfg(test)]
mod tests_limits;
#[cfg(test)]
mod tests_round2;
#[cfg(test)]
mod tests_round3;
#[cfg(test)]
mod tests_round4;
#[cfg(test)]
mod tests_scoping;

use std::collections::BTreeSet;

use serde_json::{json, Value};

use crate::protocol::{
    ANALYZER_ID, ANALYZER_VERSION, MAX_RESPONSE_NODES, PROTOCOL_VERSION, ROUTE_DETECTION,
};
use crate::sha256::sha256_hex;

pub use tables::{Diagnostic, FileEntry};

use declarations::{process_items, ItemCtx, Phase};
use routes::ScopePrefix;
use tables::{
    insert_node, module_path_of, node_ref_value, NodeKey, Reach, Tables, RESPONSE_SOFT_BYTES,
    UNSUPPORTED_CONSTRUCTS,
};

fn round4(value: f64) -> f64 {
    (value * 10_000.0).round() / 10_000.0
}

/// Edge kinds added by the graph-fact passes (K-036: emitted after, and dropped before, the
/// CALLS / ROUTES_TO / TESTS facts that existed earlier).
const FACT_EDGE_KINDS: [&str; 3] = ["IMPORTS", "IMPLEMENTS", "INHERITS"];

/// Nodes kept under the node budget, in canonical key order. External placeholders that only
/// graph-fact edges point at are dropped first, so a budget never removes the target of a CALLS
/// edge to make room for a std/crate placeholder.
fn kept_nodes(tables: &Tables, budget: usize) -> BTreeSet<NodeKey> {
    let core: BTreeSet<&NodeKey> = tables
        .edges
        .iter()
        .filter(|edge| !FACT_EDGE_KINDS.contains(&edge.kind))
        .flat_map(|edge| [&edge.from, &edge.to])
        .collect();
    let (early, late): (Vec<&NodeKey>, Vec<&NodeKey>) = tables
        .nodes
        .keys()
        .partition(|key| key.kind != "UnknownExternal" || core.contains(key));
    early
        .into_iter()
        .chain(late)
        .take(budget)
        .cloned()
        .collect()
}

/// Runs one declaration phase over every parsed file.
fn run_phase(
    tables: &mut Tables,
    files: &[FileEntry],
    parsed_trees: &[Option<syn::File>],
    phase: Phase,
) {
    for (idx, entry) in files.iter().enumerate() {
        let Some(tree) = &parsed_trees[idx] else {
            continue;
        };
        let Some(modid) = tables.tree.file_mod.get(&entry.path).cloned() else {
            continue;
        };
        let source_hash = tables.hashes[&entry.path].clone();
        let gates = tables.tree.gates_of(&modid).clone();
        let ctx = ItemCtx {
            module: module_path_of(&entry.path),
            modid,
            rel_path: &entry.path,
            source_hash: &source_hash,
            depth: 0,
            gates,
            scope_prefix: ScopePrefix::None,
        };
        process_items(tables, &ctx, &tree.items, phase);
    }
}

/// Executes the full analysis and produces the protocol response JSON.
/// `max_nodes` == 0 or > `MAX_RESPONSE_NODES` clamps to `MAX_RESPONSE_NODES`
/// (defense-in-depth alongside protocol validation).
pub fn analyze(id: &Value, files: &[FileEntry], max_nodes: usize) -> Value {
    analyze_with(id, files, max_nodes, RESPONSE_SOFT_BYTES)
}

/// `analyze` with an explicit response-size budget for the graph-fact passes.
fn analyze_with(id: &Value, files: &[FileEntry], max_nodes: usize, fact_budget: usize) -> Value {
    let budget = if max_nodes == 0 || max_nodes > MAX_RESPONSE_NODES {
        MAX_RESPONSE_NODES
    } else {
        max_nodes
    };
    let mut tables = Tables::with_fact_budget(fact_budget);

    // Pass 1: parse files and register File nodes (even unparseable files emit
    // a File node with sourceHash plus a PARSE_ERROR diagnostic).
    let mut parsed_trees: Vec<Option<syn::File>> = Vec::with_capacity(files.len());
    for entry in files {
        let source_hash = sha256_hex(entry.content.as_bytes());

        let file_key = NodeKey::with_path("File", entry.path.clone(), &entry.path);
        insert_node(&mut tables, file_key, json!({ "sourceHash": source_hash }));
        tables.hashes.insert(entry.path.clone(), source_hash);

        // Hostile nesting would overflow the recursive parser; reject the file, keep the rest.
        if nesting::exceeds_nesting(&entry.content) {
            tables.diagnostics.push(Diagnostic {
                relative_path: entry.path.clone(),
                code: "PARSE_ERROR".to_string(),
                message: format!(
                    "file could not be parsed: nesting limit exceeded (bracket nesting or a prefix-operator chain deeper than {} levels)",
                    nesting::MAX_NESTING
                ),
                line: 1,
            });
            parsed_trees.push(None);
            continue;
        }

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

    // Pass 1b: module tree (crate roots, `mod` files, `use` entries, declared names).
    tables.tree = modtree::build(files, &parsed_trees);
    let tree_warnings = std::mem::take(&mut tables.tree.warnings);
    for warning in tree_warnings {
        tables.warn(warning);
    }
    for (file, name, line) in std::mem::take(&mut tables.tree.ambiguous) {
        tables.diagnostics.push(Diagnostic {
            relative_path: file,
            code: "MOD_FILE_AMBIGUOUS".to_string(),
            message: format!(
                "'mod {name};' matches both '{name}.rs' and '{name}/mod.rs'; no module file was chosen"
            ),
            line,
        });
    }

    // Pass 2: CONTAINS + symbol tables + route attributes (parsed files only).
    // Phase `Decls` registers every type first so impl blocks never depend on file order.
    for phase in [Phase::Decls, Phase::Impls] {
        run_phase(&mut tables, files, &parsed_trees, phase);
        if phase == Phase::Decls {
            tables.finish_declarations();
        }
    }

    // Pass 3: calls inside function/method bodies (after all tables are populated). The first
    // pass only notes what the declarations of one caller have in common (`altcalls.rs`).
    for (scan, (idx, entry)) in [true, false]
        .into_iter()
        .flat_map(|scan| files.iter().enumerate().map(move |item| (scan, item)))
    {
        let Some(tree) = &parsed_trees[idx] else {
            continue;
        };
        let Some(modid) = tables.tree.file_mod.get(&entry.path).cloned() else {
            continue;
        };
        let source_hash = tables.hashes[&entry.path].clone();
        let gates = tables.tree.gates_of(&modid).clone();
        let ctx = ItemCtx {
            module: module_path_of(&entry.path),
            modid,
            rel_path: &entry.path,
            source_hash: &source_hash,
            depth: 0,
            gates,
            scope_prefix: ScopePrefix::None,
        };
        call_bodies::process_bodies(&mut tables, &ctx, &tree.items, scan);
    }

    // Pass 3b: ROUTES_TO from the route attributes and the registrations of the request
    // (scopes, mounts, `configure` functions; `routes.rs`).
    route_emit::emit_routes(&mut tables, files, &parsed_trees);

    // Pass 4: graph facts, emitted after CALLS / ROUTES_TO / TESTS (K-036 emission priority):
    // IMPLEMENTS / INHERITS, then IMPORTS from `mod x;` declarations and `use` paths. Facts
    // that point into the workspace come before the heuristic ones to UnknownExternal nodes
    // (std / external crates), which are the first to be dropped under the response budget.
    let mut import_plan = imports::plan_imports(&tables);
    for reach in [Reach::Workspace, Reach::Outside] {
        run_phase(&mut tables, files, &parsed_trees, Phase::Heritage(reach));
        import_plan.emit(&mut tables, reach);
    }

    // Budget notices are raised after the last phase: the graph-fact families (IMPORTS,
    // heritage) have their own edge budgets, so they never starve CALLS / ROUTES_TO / TESTS.
    if tables.facts_dropped > 0 {
        tables.diagnostics.push(Diagnostic {
            relative_path: String::new(),
            code: "FACT_BUDGET_EXCEEDED".to_string(),
            message: format!(
                "{} IMPORTS / IMPLEMENTS / INHERITS edges were not emitted: the estimated response size reached the {} byte budget for graph facts (CALLS, ROUTES_TO and TESTS are emitted first and are unaffected)",
                tables.facts_dropped, tables.fact_budget
            ),
            line: 0,
        });
    }

    // Canonical output ordering and response node budget enforcement.
    let mut nodes: Vec<Value> = tables.nodes.values().cloned().collect();
    if nodes.len() > budget {
        let kept = kept_nodes(&tables, budget);
        nodes = tables
            .nodes
            .iter()
            .filter(|(key, _)| kept.contains(key))
            .map(|(_, value)| value.clone())
            .collect();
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
    for edge in &mut tables.edges {
        edge.evidence
            .sort_by_cached_key(|value| serde_json::to_string(value).unwrap_or_default());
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

    let mut warnings: Vec<String> = tables.warnings.clone();
    if tables.warnings_dropped > 0 {
        warnings.push(format!(
            "{} further warnings were omitted (only the first {} are listed)",
            tables.warnings_dropped,
            tables.warnings.len()
        ));
    }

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
            "importEdges": true,
            "routeDetection": ROUTE_DETECTION,
            "frameworkLinkers": false,
        },
        "coverageRatio": coverage,
        "unsupportedConstructs": UNSUPPORTED_CONSTRUCTS,
        "warnings": warnings,
        "diagnostics": diagnostics,
        "nodes": nodes,
        "edges": edges,
        "evidence": evidence,
    })
}
