//! Unit tests pinning Rust analyzer call-resolution honesty, ambiguity handling, and node spans.

use serde_json::{json, Value};

use super::{analyze, FileEntry};

fn find_call<'a>(edges: &'a [Value], from: &str, to: &str) -> Option<&'a Value> {
    edges.iter().find(|e| {
        e["kind"] == "CALLS" && e["from"]["qualifiedName"] == from && e["to"]["qualifiedName"] == to
    })
}

#[test]
fn two_segment_suffix_match_emits_heuristic_with_explicit_ambiguity_never_verified() {
    let files = vec![
        FileEntry {
            path: "src/main.rs".to_string(),
            content: [
                "fn local_helper() {}",
                "fn entry() {",
                "    local_helper();",
                "    let _s = other::services::OrdersService::new();",
                "    other_mod::util::compute();",
                "}",
            ]
            .join("\n"),
        },
        FileEntry {
            path: "src/services.rs".to_string(),
            content: [
                "pub struct OrdersService;",
                "impl OrdersService {",
                "    pub fn new() -> Self { OrdersService }",
                "}",
            ]
            .join("\n"),
        },
        FileEntry {
            path: "src/util.rs".to_string(),
            content: "pub fn compute() -> u32 { 42 }\n".to_string(),
        },
    ];

    let result = analyze(&json!("rust-honesty-1"), &files, 0);
    let edges = result["edges"].as_array().expect("edges array");

    // 1) Same-module bare call remains verified.
    let local = find_call(edges, "crate::entry", "crate::local_helper")
        .expect("same-module bare call edge");
    assert_eq!(local["resolution"], "verified");

    // 2) 2-segment suffix match for Type::method MUST be heuristic + explicit ambiguity (NEVER verified).
    let svc_new = find_call(edges, "crate::entry", "crate::services::OrdersService::new")
        .expect("OrdersService::new edge");
    assert_eq!(svc_new["resolution"], "heuristic");
    assert_eq!(
        svc_new["ambiguity"]["candidates"],
        json!(["crate::services::OrdersService::new"])
    );
    assert!(
        svc_new["ambiguity"]["reason"]
            .as_str()
            .unwrap_or("")
            .contains("unverified-module-prefix-suffix-match"),
        "expected unverified-module-prefix-suffix-match reason, got: {:?}",
        svc_new["ambiguity"]
    );

    // 3) 2-segment suffix match for mod::fn MUST be heuristic + explicit ambiguity (NEVER verified).
    let util_fn =
        find_call(edges, "crate::entry", "crate::util::compute").expect("util::compute edge");
    assert_eq!(util_fn["resolution"], "heuristic");
    assert_eq!(
        util_fn["ambiguity"]["candidates"],
        json!(["crate::util::compute"])
    );
    assert!(
        util_fn["ambiguity"]["reason"]
            .as_str()
            .unwrap_or("")
            .contains("unverified-module-prefix-suffix-match"),
        "expected unverified-module-prefix-suffix-match reason, got: {:?}",
        util_fn["ambiguity"]
    );
}

fn calls_from<'a>(edges: &'a [Value], from: &str) -> Vec<&'a Value> {
    edges
        .iter()
        .filter(|e| e["kind"] == "CALLS" && e["from"]["qualifiedName"] == from)
        .collect()
}

fn assert_ambiguous_unresolved(
    edges: &[Value],
    from: &str,
    unknown_name: &str,
    candidates: &[&str],
) {
    // No CALLS edge may point at any one of the candidates.
    for candidate in candidates {
        assert!(
            find_call(edges, from, candidate).is_none(),
            "multi-candidate call must not draw an edge to {candidate}; edges: {:?}",
            calls_from(edges, from)
        );
    }
    let edge = edges
        .iter()
        .find(|e| {
            e["kind"] == "CALLS"
                && e["from"]["qualifiedName"] == from
                && e["to"]["kind"] == "UnknownExternal"
                && e["to"]["qualifiedName"] == unknown_name
        })
        .unwrap_or_else(|| {
            panic!(
                "expected an unresolved CALLS edge {from} -> UnknownExternal {unknown_name}; edges: {:?}",
                calls_from(edges, from)
            )
        });
    assert_eq!(edge["resolution"], "unresolved");
    assert!(edge["to"].get("relativePath").is_none());
    let expected: Vec<Value> = candidates.iter().map(|c| json!(c)).collect();
    assert_eq!(edge["ambiguity"]["candidates"], Value::Array(expected));
    let reason = edge["ambiguity"]["reason"].as_str().unwrap_or("");
    assert!(!reason.is_empty(), "ambiguity reason must not be empty");
    let rationale = edge["evidence"][0]["rationale"].as_str().unwrap_or("");
    assert!(rationale.starts_with("CALLS: "), "rationale: {rationale}");
    assert!(rationale.contains("(unresolved"), "rationale: {rationale}");
    for candidate in candidates {
        assert!(
            rationale.contains(candidate),
            "rationale must list candidate {candidate}: {rationale}"
        );
    }
    assert_eq!(edge["evidence"][0]["kind"], "ast-span");
}

#[test]
fn multi_candidate_calls_are_unresolved_and_never_bound_to_an_arbitrary_candidate() {
    let files = vec![
        FileEntry {
            path: "src/caller.rs".to_string(),
            content: [
                "fn run(store: &dyn Thing) {",
                "    helper();",
                "    util::compute();",
                "    store.save();",
                "}",
            ]
            .join("\n"),
        },
        FileEntry {
            path: "src/lib_a.rs".to_string(),
            content: "pub fn helper() -> u32 { 1 }\n".to_string(),
        },
        FileEntry {
            path: "src/lib_b.rs".to_string(),
            content: "pub fn helper() -> u32 { 2 }\n".to_string(),
        },
        FileEntry {
            path: "src/a/util.rs".to_string(),
            content: "pub fn compute() -> u32 { 3 }\n".to_string(),
        },
        FileEntry {
            path: "src/b/util.rs".to_string(),
            content: "pub fn compute() -> u32 { 4 }\n".to_string(),
        },
        FileEntry {
            path: "src/store.rs".to_string(),
            content: [
                "pub struct Disk;",
                "impl Disk { pub fn save(&self) {} }",
                "pub struct Memory;",
                "impl Memory { pub fn save(&self) {} }",
            ]
            .join("\n"),
        },
    ];

    let result = analyze(&json!("rust-ambiguity-1"), &files, 0);
    let edges = result["edges"].as_array().expect("edges array");
    let caller = "crate::caller::run";

    // Bare free-fn call with two candidates in other modules.
    assert_ambiguous_unresolved(
        edges,
        caller,
        "helper",
        &["crate::lib_a::helper", "crate::lib_b::helper"],
    );
    // Qualified path call whose last two segments match two functions.
    assert_ambiguous_unresolved(
        edges,
        caller,
        "util::compute",
        &["crate::a::util::compute", "crate::b::util::compute"],
    );
    // Method call whose name matches two impl methods.
    assert_ambiguous_unresolved(
        edges,
        caller,
        "save",
        &["crate::store::Disk::save", "crate::store::Memory::save"],
    );
    // No heuristic CALLS edge survives for these three calls.
    assert!(
        calls_from(edges, caller)
            .iter()
            .all(|e| e["resolution"] == "unresolved"),
        "edges: {:?}",
        calls_from(edges, caller)
    );
}

#[test]
fn single_candidate_calls_stay_heuristic() {
    let files = vec![
        FileEntry {
            path: "src/caller.rs".to_string(),
            content: [
                "fn run(store: &Disk) {",
                "    helper();",
                "    store.save();",
                "}",
            ]
            .join("\n"),
        },
        FileEntry {
            path: "src/lib_a.rs".to_string(),
            content: "pub fn helper() -> u32 { 1 }\n".to_string(),
        },
        FileEntry {
            path: "src/store.rs".to_string(),
            content: "pub struct Disk;\nimpl Disk { pub fn save(&self) {} }\n".to_string(),
        },
    ];

    let result = analyze(&json!("rust-ambiguity-2"), &files, 0);
    let edges = result["edges"].as_array().expect("edges array");
    let helper = find_call(edges, "crate::caller::run", "crate::lib_a::helper")
        .expect("single-candidate bare call edge");
    assert_eq!(helper["resolution"], "heuristic");
    let save = find_call(edges, "crate::caller::run", "crate::store::Disk::save")
        .expect("single-candidate method call edge");
    assert_eq!(save["resolution"], "heuristic");
}

fn find_node<'a>(nodes: &'a [Value], kind: &str, qualified: &str) -> Option<&'a Value> {
    nodes
        .iter()
        .find(|n| n["kind"] == kind && n["qualifiedName"] == qualified)
}

/// Symbol nodes carry their 1-based declaration span (the same range as the
/// CONTAINS evidence: syn item spans include outer attributes and doc
/// comments); one method name in two impl blocks is widened over both; File,
/// Endpoint and UnknownExternal nodes carry none.
#[test]
fn symbol_nodes_carry_declaration_spans() {
    let files = vec![FileEntry {
        path: "src/ledger.rs".to_string(),
        content: [
            "/// Sums the items.",                                  // 1
            "pub fn total(items: &[u32]) -> u32 {",                 // 2
            "    missing(items)",                                   // 3
            "}",                                                    // 4
            "",                                                     // 5
            "#[derive(Debug)]",                                     // 6
            "pub struct Ledger {",                                  // 7
            "    amount: u32,",                                     // 8
            "}",                                                    // 9
            "",                                                     // 10
            "pub trait Store {",                                    // 11
            "    fn save(&self);",                                  // 12
            "}",                                                    // 13
            "",                                                     // 14
            "impl Ledger {",                                        // 15
            "    #[get(\"/ledger\")]",                              // 16
            "    pub fn show(&self) -> u32 {",                      // 17
            "        self.amount",                                  // 18
            "    }",                                                // 19
            "}",                                                    // 20
            "",                                                     // 21
            "impl Clone for Ledger {",                              // 22
            "    fn clone(&self) -> Self {",                        // 23
            "        Ledger { amount: self.amount }",               // 24
            "    }",                                                // 25
            "}",                                                    // 26
            "",                                                     // 27
            "impl Ledger {",                                        // 28
            "    fn clone(&self) -> Self { Ledger { amount: 0 } }", // 29
            "}",                                                    // 30
        ]
        .join("\n"),
    }];

    let result = analyze(&json!("rust-spans-1"), &files, 0);
    let nodes = result["nodes"].as_array().expect("nodes array");
    let expected = [
        ("Function", "crate::ledger::total", 1, 4),
        ("Class", "crate::ledger::Ledger", 6, 9),
        ("Interface", "crate::ledger::Store", 11, 13),
        ("Method", "crate::ledger::Store::save", 12, 12),
        ("Method", "crate::ledger::Ledger::show", 16, 19),
        ("Method", "crate::ledger::Ledger::clone", 23, 29),
    ];
    for (kind, qualified, start, end) in expected {
        let node = find_node(nodes, kind, qualified)
            .unwrap_or_else(|| panic!("node {kind} {qualified} not found"));
        assert_eq!(
            node["span"],
            json!({ "startLine": start, "endLine": end }),
            "span of {qualified}"
        );
    }
    for (kind, qualified) in [
        ("File", "src/ledger.rs"),
        ("Endpoint", "GET /ledger"),
        ("UnknownExternal", "missing"),
    ] {
        let node = find_node(nodes, kind, qualified)
            .unwrap_or_else(|| panic!("node {kind} {qualified} not found"));
        assert!(
            node.get("span").is_none(),
            "{kind} {qualified} must carry no span"
        );
    }
}
