//! Unit tests for graph facts beyond CALLS: Test/TESTS, IMPLEMENTS/INHERITS and IMPORTS
//! (WP3-Rust; mirrors the TypeScript adapter conventions, CD2).

use serde_json::{json, Value};

use super::{analyze, FileEntry};

pub(super) fn file(path: &str, content: &[&str]) -> FileEntry {
    FileEntry {
        path: path.to_string(),
        content: content.join("\n"),
    }
}

pub(super) fn run(files: &[FileEntry]) -> Value {
    analyze(&json!("facts"), files, 0)
}

pub(super) fn edge<'a>(result: &'a Value, kind: &str, from: &str, to: &str) -> Option<&'a Value> {
    result["edges"].as_array().unwrap().iter().find(|e| {
        e["kind"] == kind && e["from"]["qualifiedName"] == from && e["to"]["qualifiedName"] == to
    })
}

pub(super) fn edges_of<'a>(result: &'a Value, kind: &str) -> Vec<&'a Value> {
    result["edges"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["kind"] == kind)
        .collect()
}

fn node<'a>(result: &'a Value, kind: &str, qualified: &str) -> Option<&'a Value> {
    result["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|n| n["kind"] == kind && n["qualifiedName"] == qualified)
}

pub(super) fn has_warning(result: &Value, needle: &str) -> bool {
    result["warnings"]
        .as_array()
        .unwrap()
        .iter()
        .any(|w| w.as_str().unwrap_or("").contains(needle))
}

/* ----------------------------- Test / TESTS ----------------------------- */

#[test]
fn test_attributes_make_test_nodes_not_function_nodes() {
    let result = run(&[file(
        "src/lib.rs",
        &[
            "pub fn add(a: u32, b: u32) -> u32 { a + b }",
            "#[test]",
            "fn it_adds() { add(1, 2); }",
            "#[tokio::test]",
            "async fn async_one() { add(1, 2); }",
            "#[async_std::test(flavor = \"x\")]",
            "async fn async_two() {}",
            "#[rstest]",
            "fn parametrized() {}",
            "#[rstest::rstest]",
            "fn qualified_rstest() {}",
            "#[cfg(test)]",
            "fn only_cfg() {}",
            "#[tokio::main]",
            "async fn not_a_test() {}",
        ],
    )]);
    for name in [
        "it_adds",
        "async_one",
        "async_two",
        "parametrized",
        "qualified_rstest",
    ] {
        let qn = format!("crate::{name}");
        assert!(node(&result, "Test", &qn).is_some(), "missing Test {qn}");
        assert!(
            node(&result, "Function", &qn).is_none(),
            "{qn} must not be a Function"
        );
        assert!(
            edge(&result, "CONTAINS", "src/lib.rs", &qn).is_some(),
            "missing CONTAINS File -> Test {qn}"
        );
    }
    assert!(node(&result, "Function", "crate::only_cfg").is_some());
    assert!(node(&result, "Function", "crate::not_a_test").is_some());
    assert!(node(&result, "Test", "crate::only_cfg").is_none());
    assert!(node(&result, "Test", "crate::not_a_test").is_none());
    let test_node = node(&result, "Test", "crate::it_adds").unwrap();
    assert_eq!(test_node["span"]["startLine"], 2);
}

#[test]
fn tests_edges_follow_resolved_calls_with_the_call_resolution_label() {
    let result = run(&[
        file(
            "src/lib.rs",
            &[
                "mod util;",
                "pub fn add(a: u32, b: u32) -> u32 { a + b }",
                "#[test]",
                "fn it_adds() {",
                "    assert_eq!(add(1, 2), 3);",
                "    util::compute();",
                "    std::env::var(\"X\");",
                "}",
            ],
        ),
        file("src/util.rs", &["pub fn compute() -> u32 { 1 }"]),
    ]);
    let direct = edge(&result, "TESTS", "crate::it_adds", "crate::add").expect("TESTS to add");
    assert_eq!(direct["resolution"], "verified");
    assert!(!direct["evidence"].as_array().unwrap().is_empty());
    let qualified = edge(&result, "TESTS", "crate::it_adds", "crate::util::compute")
        .expect("TESTS to util::compute");
    assert_eq!(qualified["resolution"], "heuristic");
    assert!(qualified["ambiguity"]["reason"]
        .as_str()
        .unwrap()
        .contains("unverified-module-prefix-suffix-match"));
    // The unresolved std call draws no TESTS edge.
    let tests = edges_of(&result, "TESTS");
    assert_eq!(tests.len(), 2, "unexpected TESTS edges: {tests:?}");
    assert!(edge(&result, "CALLS", "crate::it_adds", "crate::add").is_some());
}

#[test]
fn non_test_callers_never_emit_tests_edges() {
    let result = run(&[file(
        "src/lib.rs",
        &["pub fn add() {}", "pub fn caller() { add(); }"],
    )]);
    assert!(edges_of(&result, "TESTS").is_empty());
    assert!(edge(&result, "CALLS", "crate::caller", "crate::add").is_some());
}

#[test]
fn inline_test_modules_and_integration_tests_are_modelled() {
    let result = run(&[
        file(
            "src/lib.rs",
            &[
                "pub fn helper() -> u32 { 1 }",
                "#[cfg(test)]",
                "mod tests {",
                "    use super::*;",
                "    fn local() -> u32 { 2 }",
                "    #[test]",
                "    fn checks() { helper(); local(); }",
                "}",
            ],
        ),
        file(
            "tests/api.rs",
            &[
                "fn setup() -> u32 { 1 }",
                "#[test]",
                "fn works() { setup(); mycrate::run(); }",
            ],
        ),
    ]);
    assert!(node(&result, "Test", "crate::tests::checks").is_some());
    assert!(node(&result, "Function", "crate::tests::local").is_some());
    let to_helper = edge(&result, "TESTS", "crate::tests::checks", "crate::helper")
        .expect("inline test -> helper");
    assert_eq!(to_helper["resolution"], "heuristic");
    let to_local = edge(
        &result,
        "TESTS",
        "crate::tests::checks",
        "crate::tests::local",
    )
    .expect("inline test -> local fn in the same inline module");
    assert_eq!(to_local["resolution"], "verified");

    assert!(node(&result, "Test", "crate::tests::api::works").is_some());
    let setup = edge(
        &result,
        "TESTS",
        "crate::tests::api::works",
        "crate::tests::api::setup",
    )
    .expect("integration test -> setup");
    assert_eq!(setup["resolution"], "verified");
    // `mycrate::run()` is not in the analysis set: no TESTS edge, an unresolved CALLS edge.
    assert_eq!(edges_of(&result, "TESTS").len(), 3);
}

#[test]
fn test_nodes_are_deterministic_and_input_order_independent() {
    let a = file("src/lib.rs", &["#[test] fn t() { f(); }", "fn f() {}"]);
    let b = file("src/b.rs", &["pub fn g() {}"]);
    let first = run(&[
        file("src/lib.rs", &["#[test] fn t() { f(); }", "fn f() {}"]),
        file("src/b.rs", &["pub fn g() {}"]),
    ]);
    let second = run(&[b, a]);
    assert_eq!(first.to_string(), second.to_string());
}

/* --------------------------- IMPLEMENTS / INHERITS --------------------------- */

fn shapes_workspace() -> Vec<FileEntry> {
    vec![
        file("src/lib.rs", &["mod shapes;", "mod circle;"]),
        file(
            "src/shapes.rs",
            &["pub trait Shape { fn area(&self) -> f64; }"],
        ),
        file(
            "src/circle.rs",
            &[
                "use crate::shapes::Shape;",
                "pub struct Circle;",
                "impl Shape for Circle { fn area(&self) -> f64 { 1.0 } }",
            ],
        ),
    ]
}

#[test]
fn implements_is_verified_when_both_sides_resolve_through_the_module_tree() {
    let result = run(&shapes_workspace());
    let implements = edge(
        &result,
        "IMPLEMENTS",
        "crate::circle::Circle",
        "crate::shapes::Shape",
    )
    .expect("IMPLEMENTS edge");
    assert_eq!(implements["resolution"], "verified");
    assert!(!implements["evidence"].as_array().unwrap().is_empty());
    assert_eq!(implements["from"]["kind"], "Class");
    assert_eq!(implements["to"]["kind"], "Interface");
    // Impl methods are still modelled even though `circle.rs` sorts before `shapes.rs`.
    assert!(node(&result, "Method", "crate::circle::Circle::area").is_some());
    assert!(result["diagnostics"].as_array().unwrap().is_empty());
}

#[test]
fn implements_with_super_self_and_qualified_paths_is_verified() {
    let result = run(&[
        file("src/lib.rs", &["mod a;"]),
        file(
            "src/a.rs",
            &[
                "pub trait Base {}",
                "mod b;",
                "pub struct Top;",
                "impl self::Base for Top {}",
            ],
        ),
        file(
            "src/a/b.rs",
            &[
                "pub struct Leaf;",
                "impl super::Base for Leaf {}",
                "pub struct Other;",
                "impl crate::a::Base for Other {}",
            ],
        ),
    ]);
    for from in ["crate::a::Top", "crate::a::b::Leaf", "crate::a::b::Other"] {
        let found = edge(&result, "IMPLEMENTS", from, "crate::a::Base")
            .unwrap_or_else(|| panic!("missing IMPLEMENTS for {from}"));
        assert_eq!(found["resolution"], "verified", "{from}");
    }
}

#[test]
fn implements_external_traits_use_unknown_external_with_honest_labels() {
    let result = run(&[file(
        "src/lib.rs",
        &[
            "use std::fmt;",
            "use serde::Serialize;",
            "pub struct A;",
            "impl std::fmt::Display for A {}",
            "impl fmt::Debug for A {}",
            "impl Default for A {}",
            "impl Serialize for A {}",
            "impl ::core::clone::Clone for A {}",
        ],
    )]);
    for name in [
        "std::fmt::Display",
        "std::fmt::Debug",
        "Default",
        "core::clone::Clone",
        "serde::Serialize",
    ] {
        let found = edge(&result, "IMPLEMENTS", "crate::A", name)
            .unwrap_or_else(|| panic!("missing external IMPLEMENTS {name}"));
        assert_eq!(found["resolution"], "heuristic", "{name}");
        assert_eq!(found["to"]["kind"], "UnknownExternal");
        assert!(found["ambiguity"]["candidates"]
            .as_array()
            .unwrap()
            .contains(&json!(name)));
    }
    // A bare name that is neither in scope, a prelude trait nor in the analysis set stays unresolved.
    let unresolved = run(&[file(
        "src/lib.rs",
        &["pub struct A;", "impl Mystery for A {}"],
    )]);
    let mystery = edge(&unresolved, "IMPLEMENTS", "crate::A", "Mystery").expect("unresolved edge");
    assert_eq!(mystery["resolution"], "unresolved");
    assert_eq!(mystery["to"]["kind"], "UnknownExternal");
    assert!(has_warning(&unresolved, "IMPLEMENTS unresolved"));
}

#[test]
fn glob_imports_of_a_known_module_resolve_exactly() {
    let result = run(&[
        file("src/lib.rs", &["mod t;", "mod c;"]),
        file("src/t.rs", &["pub trait Shape {}"]),
        file(
            "src/c.rs",
            &[
                "use crate::t::*;",
                "pub struct Circle;",
                "impl Shape for Circle {}",
            ],
        ),
    ]);
    let found = edge(&result, "IMPLEMENTS", "crate::c::Circle", "crate::t::Shape")
        .expect("glob-resolved IMPLEMENTS");
    assert_eq!(found["resolution"], "verified");
}

#[test]
fn implements_by_name_without_path_evidence_is_heuristic_and_ambiguity_is_not_guessed() {
    // Orphan files (no crate root in the set): `crate::` cannot be resolved, so only the
    // name table remains -> a single match is heuristic.
    let single = run(&[
        file("misc/t.rs", &["pub trait Shape {}"]),
        file(
            "misc/c.rs",
            &[
                "use crate::t::*;",
                "pub struct Circle;",
                "impl Shape for Circle {}",
            ],
        ),
    ]);
    let found = edge(
        &single,
        "IMPLEMENTS",
        "crate::misc::c::Circle",
        "crate::misc::t::Shape",
    )
    .expect("name-based IMPLEMENTS");
    assert_eq!(found["resolution"], "heuristic");
    assert!(found["ambiguity"].is_object());

    // Two traits with the same name: no edge to any candidate.
    let multi = run(&[
        file("misc/t1.rs", &["pub trait Shape {}"]),
        file("misc/t2.rs", &["pub trait Shape {}"]),
        file(
            "misc/c.rs",
            &[
                "use crate::t1::*;",
                "pub struct Circle;",
                "impl Shape for Circle {}",
            ],
        ),
    ]);
    assert!(edge(
        &multi,
        "IMPLEMENTS",
        "crate::misc::c::Circle",
        "crate::misc::t1::Shape"
    )
    .is_none());
    assert!(edge(
        &multi,
        "IMPLEMENTS",
        "crate::misc::c::Circle",
        "crate::misc::t2::Shape"
    )
    .is_none());
    let unresolved =
        edge(&multi, "IMPLEMENTS", "crate::misc::c::Circle", "Shape").expect("ambiguous edge");
    assert_eq!(unresolved["resolution"], "unresolved");
    assert_eq!(
        unresolved["ambiguity"]["candidates"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
}

#[test]
fn implements_in_orphan_files_never_claims_verified_through_crate_paths() {
    let result = run(&[
        file("misc/shapes.rs", &["pub trait Shape {}"]),
        file(
            "misc/circle.rs",
            &[
                "use crate::shapes::Shape;",
                "pub struct Circle;",
                "impl Shape for Circle {}",
            ],
        ),
    ]);
    let found = edge(
        &result,
        "IMPLEMENTS",
        "crate::misc::circle::Circle",
        "crate::misc::shapes::Shape",
    )
    .expect("name-based edge in orphans");
    assert_eq!(found["resolution"], "heuristic");
}

#[test]
fn negative_impl_and_non_path_self_types_emit_no_implements_edge() {
    let result = run(&[file(
        "src/lib.rs",
        &[
            "pub trait Shape {}",
            "pub struct A;",
            "impl Shape for &A {}",
            "impl Shape for [A; 2] {}",
            "impl A { pub fn inherent(&self) {} }",
        ],
    )]);
    assert!(edges_of(&result, "IMPLEMENTS").is_empty());
}

#[test]
fn inherits_links_trait_to_supertraits() {
    let result = run(&[
        file(
            "src/lib.rs",
            &[
                "mod base;",
                "pub trait Special: base::Base + Send + Sync + 'static {}",
                "pub trait Plain {}",
            ],
        ),
        file("src/base.rs", &["pub trait Base {}"]),
    ]);
    let base =
        edge(&result, "INHERITS", "crate::Special", "crate::base::Base").expect("INHERITS Base");
    assert_eq!(base["resolution"], "verified");
    assert_eq!(base["from"]["kind"], "Interface");
    let send = edge(&result, "INHERITS", "crate::Special", "Send").expect("INHERITS Send");
    assert_eq!(send["resolution"], "heuristic");
    assert_eq!(send["to"]["kind"], "UnknownExternal");
    assert!(edges_of(&result, "INHERITS")
        .iter()
        .all(|e| e["from"]["qualifiedName"] != "crate::Plain"));
}

#[test]
fn assert_macro_arguments_are_walked_for_calls_but_other_macros_stay_opaque() {
    let result = run(&[file(
        "src/lib.rs",
        &[
            "fn checked() -> bool { true }",
            "fn hidden() -> bool { true }",
            "pub fn run() {",
            "    assert!(checked(), \"message {}\", 1);",
            "    println!(\"{}\", hidden());",
            "}",
        ],
    )]);
    assert!(edge(&result, "CALLS", "crate::run", "crate::checked").is_some());
    assert!(edge(&result, "CALLS", "crate::run", "crate::hidden").is_none());
}

#[test]
fn generic_trait_paths_and_generic_impls_resolve_on_identifiers_only() {
    let result = run(&[file(
        "src/lib.rs",
        &[
            "pub trait Convert<T> {}",
            "pub struct Wrapper<T>(T);",
            "impl<T> Convert<u32> for Wrapper<T> {}",
        ],
    )]);
    let found =
        edge(&result, "IMPLEMENTS", "crate::Wrapper", "crate::Convert").expect("generic impl");
    assert_eq!(found["resolution"], "verified");
}
