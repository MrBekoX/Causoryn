//! Review round 1 regressions (WP3-Rust): bounded output and work on hostile input, and the
//! precision fixes for IMPLEMENTS owners, same-named free functions, crate roots and raw idents.

use std::time::Instant;

use serde_json::{json, Value};

use super::tests_facts::{edge, edges_of, file, has_warning, run};
use super::{analyze, analyze_with, FileEntry};

/// The worker runs the analysis on a 256 MiB thread; hostile-depth tests do the same.
pub(super) fn on_big_stack<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> T {
    std::thread::Builder::new()
        .stack_size(256 * 1024 * 1024)
        .spawn(work)
        .expect("spawn")
        .join()
        .expect("analysis thread must not panic")
}

pub(super) fn raw(path: &str, content: String) -> FileEntry {
    FileEntry {
        path: path.to_string(),
        content,
    }
}

pub(super) fn size_of(result: &Value) -> usize {
    serde_json::to_string(result).unwrap().len()
}

fn has_node(result: &Value, kind: &str, qualified: &str) -> bool {
    result["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .any(|n| n["kind"] == kind && n["qualifiedName"] == qualified)
}

pub(super) fn has_diagnostic(result: &Value, code: &str) -> bool {
    result["diagnostics"]
        .as_array()
        .unwrap()
        .iter()
        .any(|d| d["code"] == code)
}

/* ------------------------- bounded output (RS-C1, SEC-3, SEC-4) ------------------------- */

#[test]
fn imports_evidence_is_capped_per_edge_and_the_response_stays_small() {
    let uses: String = "use crate::o::IN;\n".repeat(20_000);
    let result = run(&[
        file("src/lib.rs", &["mod o;", "mod u;"]),
        file("src/o.rs", &["pub struct IN;"]),
        raw("src/u.rs", uses),
    ]);
    let imports = edges_of(&result, "IMPORTS");
    let to_o = imports
        .iter()
        .find(|e| {
            e["from"]["qualifiedName"] == "src/u.rs" && e["to"]["qualifiedName"] == "src/o.rs"
        })
        .expect("u.rs -> o.rs");
    let evidence = to_o["evidence"].as_array().unwrap().len();
    assert!(
        (1..=8).contains(&evidence),
        "evidence per IMPORTS edge must be capped, got {evidence}"
    );
    assert!(
        to_o["evidence"][0]["rationale"].as_str().unwrap().len() < 400,
        "rationale must stay short"
    );
    assert!(
        has_warning(&result, "RUST_USE_LIMIT"),
        "{:?}",
        result["warnings"]
    );
    let size = size_of(&result);
    assert!(size < 200_000, "response too large: {size}");
}

#[test]
fn deep_and_wide_use_trees_stay_bounded() {
    let mut source = String::new();
    for _ in 0..5 {
        let leaves: Vec<String> = (0..1000).map(|i| format!("x{i}")).collect();
        source.push_str(&format!(
            "use a::{}{{{}}}{};\n",
            "a::{".repeat(200),
            leaves.join(","),
            "}".repeat(200)
        ));
    }
    let result = on_big_stack(move || run(&[raw("src/lib.rs", source)]));
    let size = size_of(&result);
    assert!(size < 500_000, "response too large: {size}");
}

#[test]
fn ambiguous_heritage_candidate_lists_are_capped() {
    let mut files = vec![];
    let mut lib = String::new();
    for i in 0..300 {
        lib.push_str(&format!(
            "mod t{i};\nstruct S{i};\nimpl Foo for S{i} {{}}\n"
        ));
        files.push(raw(&format!("src/t{i}.rs"), "pub trait Foo {}".to_string()));
    }
    files.push(raw("src/lib.rs", lib));
    let result = run(&files);
    let implements = edges_of(&result, "IMPLEMENTS");
    assert_eq!(implements.len(), 300);
    for edge in implements {
        assert_eq!(edge["resolution"], "unresolved");
        let candidates = edge["ambiguity"]["candidates"].as_array().unwrap().len();
        assert!(candidates <= 20, "candidates not capped: {candidates}");
        assert!(edge["ambiguity"]["reason"]
            .as_str()
            .unwrap()
            .contains("300"));
        let rationale = edge["evidence"][0]["rationale"].as_str().unwrap();
        assert!(
            rationale.len() < 500,
            "rationale not capped: {}",
            rationale.len()
        );
    }
    let size = size_of(&result);
    assert!(size < 1_500_000, "response too large: {size}");
}

#[test]
fn a_3000_module_workspace_stays_ready_and_under_the_adapter_response_limit() {
    let mut files = vec![];
    let mut lib = String::new();
    for n in 0..3000 {
        lib.push_str(&format!("mod m{n};\n"));
        let next = (n + 1) % 3000;
        files.push(raw(
            &format!("src/m{n}.rs"),
            format!(
                "use std::fmt;\nuse std::collections::HashMap;\nuse crate::m{next}::{{T{next}, f{next}}};\npub trait T{n} {{}}\npub struct S{n};\nimpl T{n} for S{n} {{}}\nimpl fmt::Display for S{n} {{ fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {{ Ok(()) }} }}\npub fn f{n}() {{ f{n}(); }}\n#[cfg(test)] mod tests {{ use super::*; #[test] fn t() {{ f{n}(); }} }}\n"
            ),
        ));
    }
    files.push(raw("src/lib.rs", lib));
    let started = Instant::now();
    let result = run(&files);
    let size = size_of(&result);
    eprintln!(
        "3000-file response: {size} bytes in {:?}",
        started.elapsed()
    );
    let all: Vec<&Value> = result["edges"].as_array().unwrap().iter().collect();
    let evidence_max = all
        .iter()
        .filter(|e| e["kind"] == "IMPORTS")
        .map(|e| e["evidence"].as_array().unwrap().len())
        .max()
        .unwrap_or(0);
    assert!(
        evidence_max <= 8,
        "IMPORTS evidence per edge: {evidence_max}"
    );
    assert!(size < ADAPTER_RESPONSE_LIMIT, "response too large: {size}");
    // The budget leaves room for every graph fact of this workspace: nothing was dropped.
    assert_eq!(result["status"], "ready", "{:?}", result["diagnostics"]);
    assert!(!has_diagnostic(&result, "FACT_BUDGET_EXCEEDED"));
}

/// The adapter discards a response line longer than 64 MiB (and with it every Rust fact). The
/// pre-graph-fact worker answered this workspace with about 19 MB and the first WP3 build with
/// 71 MB; with the evidence caps it needs about 49 MB, which the graph-fact budget allows.
const ADAPTER_RESPONSE_LIMIT: usize = 64 * 1024 * 1024;

/* ------------------------------ IMPLEMENTS owner (RS-C2) ------------------------------ */

#[test]
fn impl_for_an_external_type_never_binds_to_a_same_named_workspace_type() {
    let result = run(&[
        file("src/lib.rs", &["mod a;", "mod b;"]),
        file(
            "src/a.rs",
            &[
                "use std::io::Error;",
                "impl std::fmt::Display for Error { fn fmt(&self) {} }",
            ],
        ),
        file("src/b.rs", &["pub struct Error;"]),
    ]);
    assert!(
        edges_of(&result, "IMPLEMENTS").is_empty(),
        "{:?}",
        edges_of(&result, "IMPLEMENTS")
    );
    assert!(!has_node(&result, "Method", "crate::a::Error::fmt"));
    assert!(has_diagnostic(&result, "IMPL_UNKNOWN_TYPE"));
}

#[test]
fn impl_for_an_ambiguous_type_name_draws_no_edge_to_any_candidate() {
    let result = run(&[
        file(
            "src/lib.rs",
            &["mod a;", "mod b;", "mod c;", "pub trait T {}"],
        ),
        file("src/a.rs", &["pub struct Foo;"]),
        file("src/b.rs", &["pub struct Foo;"]),
        file("src/c.rs", &["impl crate::T for Foo {}"]),
    ]);
    assert!(
        edges_of(&result, "IMPLEMENTS").is_empty(),
        "{:?}",
        edges_of(&result, "IMPLEMENTS")
    );
}

#[test]
fn impl_for_one_unique_type_name_still_binds_heuristically() {
    let result = run(&[
        file("src/lib.rs", &["mod a;", "mod c;", "pub trait T {}"]),
        file("src/a.rs", &["pub struct Foo;"]),
        file("src/c.rs", &["impl crate::T for Foo {}"]),
    ]);
    let implements = edge(&result, "IMPLEMENTS", "crate::a::Foo", "crate::T").expect("edge");
    assert_eq!(implements["resolution"], "heuristic");
}

/* --------------------------- same-named free functions (RS-C3) --------------------------- */

#[test]
fn lib_and_main_helpers_with_the_same_name_do_not_merge() {
    let result = run(&[
        file(
            "src/lib.rs",
            &[
                "pub fn helper() {}",
                "#[test]",
                "fn t() { helper(); }",
                "pub fn caller() { helper(); }",
            ],
        ),
        file(
            "src/main.rs",
            &["fn helper() {}", "fn main() { helper(); }"],
        ),
    ]);
    let edge_to = |kind: &str, from: &str, from_file: &str, to_file: &str| {
        result["edges"].as_array().unwrap().iter().any(|e| {
            e["kind"] == kind
                && e["from"]["qualifiedName"] == from
                && e["from"]["relativePath"] == from_file
                && e["to"]["qualifiedName"] == "crate::helper"
                && e["to"]["relativePath"] == to_file
                && e["resolution"] == "verified"
        })
    };
    assert!(edge_to("TESTS", "crate::t", "src/lib.rs", "src/lib.rs"));
    assert!(edge_to(
        "CALLS",
        "crate::caller",
        "src/lib.rs",
        "src/lib.rs"
    ));
    assert!(edge_to(
        "CALLS",
        "crate::main",
        "src/main.rs",
        "src/main.rs"
    ));
    assert!(!edge_to(
        "CALLS",
        "crate::caller",
        "src/lib.rs",
        "src/main.rs"
    ));
    assert!(!edge_to("TESTS", "crate::t", "src/lib.rs", "src/main.rs"));
}

/* ------------------------------ crate roots and raw idents ------------------------------ */

#[test]
fn a_module_file_named_main_rs_is_not_a_crate_root() {
    let result = run(&[
        file("src/main.rs", &["mod util;", "mod commands;"]),
        file("src/util.rs", &["pub trait Tr {}"]),
        file("src/commands/mod.rs", &["mod main;"]),
        file(
            "src/commands/main.rs",
            &["use crate::util::Tr;", "struct C;", "impl Tr for C {}"],
        ),
    ]);
    let import = edge(&result, "IMPORTS", "src/commands/main.rs", "src/util.rs")
        .expect("main.rs inside commands/ imports util.rs");
    assert_eq!(import["resolution"], "verified");
    // `module_path_of` drops a trailing `main`, so the symbol is `crate::commands::C`.
    let implements = edge(
        &result,
        "IMPLEMENTS",
        "crate::commands::C",
        "crate::util::Tr",
    )
    .expect("IMPLEMENTS");
    assert_eq!(implements["resolution"], "verified");
}

#[test]
fn raw_identifiers_are_spelled_once_across_all_passes() {
    let result = run(&[file(
        "src/lib.rs",
        &[
            "mod r#type { pub trait T {} }",
            "use crate::r#type::T;",
            "pub struct S;",
            "pub struct Q;",
            "impl T for S {}",
            "impl crate::r#type::T for Q {}",
        ],
    )]);
    let implements = edges_of(&result, "IMPLEMENTS");
    assert_eq!(implements.len(), 2, "{implements:?}");
    for edge in implements {
        assert_eq!(edge["resolution"], "verified", "{edge:?}");
        assert_eq!(edge["to"]["qualifiedName"], "crate::type::T");
    }
}

/* ----------------------------- bounded work (SEC-1, SEC-2, SEC-5) ----------------------------- */

#[test]
fn inline_module_nesting_is_bounded_in_every_pass() {
    let depth = 1500;
    let mut source = "mod a{".repeat(depth);
    source.push_str("pub fn deep() {}");
    source.push_str(&"}".repeat(depth));
    source.push_str("\npub fn top() {}\n");
    let started = Instant::now();
    let result = on_big_stack(move || run(&[raw("src/lib.rs", source)]));
    assert!(
        started.elapsed().as_secs() < 20,
        "took {:?}",
        started.elapsed()
    );
    assert!(has_node(&result, "Function", "crate::top"));
    let deepest = format!("crate::{}deep", "a::".repeat(depth));
    assert!(!has_node(&result, "Function", &deepest));
    assert!(
        has_warning(&result, "RUST_INLINE_MOD_DEPTH"),
        "{:?}",
        result["warnings"]
    );
}

#[test]
fn nested_assert_macros_do_not_reparse_quadratically() {
    let depth = 1500;
    let source = format!(
        "fn g() {{}}\nfn f() {{ {}g(){}; }}\n",
        "assert!(".repeat(depth),
        ")".repeat(depth)
    );
    let started = Instant::now();
    let result = on_big_stack(move || run(&[raw("src/lib.rs", source)]));
    assert!(
        started.elapsed().as_secs() < 5,
        "took {:?}",
        started.elapsed()
    );
    assert!(has_node(&result, "Function", "crate::f"));
}

#[test]
fn oversized_path_attribute_values_are_clipped_in_warnings() {
    let value = "é".repeat(200_000);
    let source = format!("#[path = \"../../{value}.rs\"]\nmod x;\n");
    let result = run(&[raw("src/lib.rs", source)]);
    let warnings = result["warnings"].as_array().unwrap();
    let warning = warnings
        .iter()
        .find(|w| w.as_str().unwrap().contains("RUST_PATH_ATTR_SKIPPED"))
        .expect("skip warning")
        .as_str()
        .unwrap();
    assert!(
        warning.len() < 600,
        "warning not clipped: {}",
        warning.len()
    );
}

#[test]
fn hostile_nesting_is_rejected_with_a_diagnostic_instead_of_aborting() {
    let braces = format!("fn f() {}{}", "{".repeat(5000), "}".repeat(5000));
    let parens = format!("fn f() {{ g{}{} }}", "(".repeat(5000), ")".repeat(5000));
    let generics = format!("type T = {}u8{};", "Vec<".repeat(5000), ">".repeat(5000));
    let refs = format!("type T = {}u8;", "&".repeat(5000));
    let result = on_big_stack(move || {
        run(&[
            raw(
                "src/lib.rs",
                "mod b;\nmod p;\nmod g;\nmod r;\npub fn ok() {}\n".to_string(),
            ),
            raw("src/b.rs", braces),
            raw("src/p.rs", parens),
            raw("src/g.rs", generics),
            raw("src/r.rs", refs),
        ])
    });
    let rejected = result["diagnostics"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|d| {
            d["code"] == "PARSE_ERROR" && d["message"].as_str().unwrap().contains("nesting limit")
        })
        .count();
    assert_eq!(rejected, 4, "{:?}", result["diagnostics"]);
    assert!(has_node(&result, "Function", "crate::ok"));
}

#[test]
fn nesting_scan_ignores_brackets_inside_strings_comments_and_chars() {
    let noise = format!(
        "pub fn ok() {{ let _ = \"{}\"; let _ = '('; let _ = r#\"{}\"#; }}\n// {}\n/* {} /* {} */ */\nfn lt<'a>(x: &'a str) {{}}\n",
        "(".repeat(5000),
        "{".repeat(5000),
        "[".repeat(5000),
        "(".repeat(5000),
        "(".repeat(5000)
    );
    let result = run(&[raw("src/lib.rs", noise)]);
    assert!(!has_diagnostic(&result, "PARSE_ERROR"));
    assert!(has_node(&result, "Function", "crate::ok"));
    assert!(has_node(&result, "Function", "crate::lt"));
}

/* ------------------------------ response budget (K-036) ------------------------------ */

#[test]
fn the_node_budget_never_starves_calls_for_new_graph_facts() {
    let files = [file(
        "src/lib.rs",
        &[
            "pub struct S;",
            "impl std::fmt::Display for S {}",
            "pub fn f() { zzz(); }",
        ],
    )];
    let result = analyze(&json!("budget"), &files, 4);
    assert!(
        edge(&result, "CALLS", "crate::f", "zzz").is_some(),
        "CALLS to the unresolved target must survive the node budget: {:?}",
        result["edges"]
    );
    assert!(has_diagnostic(&result, "RESPONSE_TRUNCATED"));
}

/// `count` small modules with CALLS, TESTS, IMPLEMENTS and IMPORTS content.
fn fact_workspace(count: usize) -> Vec<FileEntry> {
    let mut files = vec![];
    let mut lib = String::new();
    for n in 0..count {
        lib.push_str(&format!("mod m{n};\n"));
        let next = (n + 1) % count;
        files.push(raw(
            &format!("src/m{n}.rs"),
            format!(
                "use crate::m{next}::{{T{next}, f{next}}};\npub trait T{n} {{}}\npub struct S{n};\nimpl T{n} for S{n} {{}}\npub fn f{n}() {{ f{n}(); }}\n#[cfg(test)] mod tests {{ use super::*; #[test] fn t() {{ f{n}(); }} }}\n"
            ),
        ));
    }
    files.push(raw("src/lib.rs", lib));
    files
}

#[test]
fn graph_facts_are_budgeted_after_the_earlier_facts_and_truncation_is_reported_last() {
    let files = fact_workspace(300);
    let full = analyze_with(&json!("full"), &files, 0, usize::MAX);
    // About 2.7 MB of estimated bytes belong to the earlier facts, so this budget leaves room
    // for only part of the graph facts.
    let budgeted = analyze_with(&json!("budget"), &files, 0, 3_000_000);
    for kind in ["CALLS", "CONTAINS", "TESTS"] {
        assert_eq!(
            edges_of(&budgeted, kind).len(),
            edges_of(&full, kind).len(),
            "{kind} must never be starved by graph facts"
        );
    }
    let facts =
        |result: &Value| edges_of(result, "IMPLEMENTS").len() + edges_of(result, "IMPORTS").len();
    assert!(
        facts(&budgeted) > 0,
        "the budget must leave room for some graph facts"
    );
    assert!(
        facts(&budgeted) < facts(&full),
        "the budget must drop some graph facts"
    );
    assert!(
        size_of(&budgeted) < size_of(&full),
        "{} !< {}",
        size_of(&budgeted),
        size_of(&full)
    );
    let diagnostics = budgeted["diagnostics"].as_array().unwrap();
    assert_eq!(diagnostics.last().unwrap()["code"], "FACT_BUDGET_EXCEEDED");
    assert!(!has_diagnostic(&full, "FACT_BUDGET_EXCEEDED"));
}
