//! WP9c: `attributes.cyclomatic` = 1 + the decision points of a body (spec
//! docs/superpowers/plans/2026-12-05-wp9c-complexity.md sections 1-4). Golden values are written in
//! the test; every row of spec section 2 that exists in Rust is covered.

use serde_json::{json, Value};

use super::tests_facts::{file, run};
use super::tests_limits::{has_diagnostic, on_big_stack, raw};
use super::{analyze, FileEntry};

fn node<'a>(result: &'a Value, kind: &str, qualified: &str) -> &'a Value {
    result["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|n| n["kind"] == kind && n["qualifiedName"] == qualified)
        .unwrap_or_else(|| panic!("node {kind} {qualified} not found"))
}

fn cyclomatic(result: &Value, kind: &str, qualified: &str) -> Option<u64> {
    node(result, kind, qualified)["attributes"]
        .get("cyclomatic")
        .map(|value| value.as_u64().expect("cyclomatic must be an integer"))
}

fn assert_cyclomatic(result: &Value, kind: &str, qualified: &str, want: u64) {
    assert_eq!(
        cyclomatic(result, kind, qualified),
        Some(want),
        "{kind} {qualified}"
    );
}

const GOLDEN: &[&str] = &[
    "fn empty() {}",
    "fn if_chain(a: i32) -> i32 { if a > 0 { 1 } else if a < 0 { 2 } else { 3 } }",
    "fn if_let(o: Option<i32>) { if let Some(x) = o { drop(x); } }",
    "fn let_else(o: Option<i32>) -> i32 { let Some(x) = o else { return 0 }; x }",
    "fn loops(v: Vec<i32>) {",
    "    for _ in &v {}",
    "    while v.len() > 3 {}",
    "    loop { break; }",
    "    while let Some(_) = v.first() {}",
    "}",
    "fn arms(x: i32) -> i32 { match x { 1 => 1, 2 | 3 => 2, n if n > 10 => 3, _ => 4 } }",
    "fn wild_guard(x: i32) -> i32 { match x { _ if x > 1 => 1, _ => 0 } }",
    "fn ident_catch_all(x: i32) -> i32 { match x { 1 => 1, other => other } }",
    "fn logic(a: bool, b: bool, c: bool) -> bool { a && b || c }",
    "fn question(a: Option<i32>) -> Option<i32> { let v = a?; Some(v) }",
    "fn control_flow(v: &[i32]) -> i32 { for x in v { if *x > 0 { return *x; } continue; } 0 }",
    "fn closures(v: Vec<i32>) -> Vec<i32> {",
    "    v.into_iter().filter(|x| *x > 0 && *x < 9).map(|x| if x > 1 { x } else { 0 }).collect()",
    "}",
    "fn nested_item() { fn inner(a: bool) { if a {} } inner(true); }",
    "async fn async_fn(a: bool) { if a {} }",
    "fn asserts(a: i32) { assert!(a > 0 && a < 9); }",
    "fn macros(a: bool) { println!(\"{}\", if a { 1 } else { 2 }); let _ = matches!(a, true | false); }",
    "struct S;",
    "impl S {",
    "    fn method(&self, a: bool) { if a {} }",
    "    fn twin(&self, a: bool) { if a {} }",
    "}",
    "impl S {",
    "    fn twin(&self, b: bool) { if b {} }",
    "}",
    "trait T {",
    "    fn required(&self);",
    "    fn provided(&self, a: bool) { if a {} }",
    "}",
    "#[test]",
    "fn it_works() { for _ in 0..3 { if true {} } }",
    "mod inline {",
    "    pub fn g(a: bool) { if a {} }",
    "}",
];

#[test]
fn golden_functions_and_methods() {
    let result = run(&[file("src/lib.rs", GOLDEN)]);
    assert_eq!(result["diagnostics"], json!([]));
    for (kind, name, want) in [
        ("Function", "crate::empty", 1),
        ("Function", "crate::if_chain", 3), // if, else if (plain else adds nothing)
        ("Function", "crate::if_let", 2),   // if let
        ("Function", "crate::let_else", 2), // let ... else
        ("Function", "crate::loops", 5),    // for, while, loop, while let
        ("Function", "crate::arms", 5), // 1, 2|3 (one arm), n if (arm + guard), `_` adds nothing
        ("Function", "crate::wild_guard", 2), // `_ if g` is not an arm, its guard counts; `_` adds nothing
        ("Function", "crate::ident_catch_all", 3), // `other =>` is an ordinary arm
        ("Function", "crate::logic", 3),      // && and ||
        ("Function", "crate::question", 1),   // `?` is not counted
        ("Function", "crate::control_flow", 3), // for, if; break/continue/return add nothing
        ("Function", "crate::closures", 3),   // closures are not nodes: && and the `if` count here
        ("Function", "crate::nested_item", 1), // a nested fn item is neither a node nor walked
        ("Function", "crate::async_fn", 2),
        ("Function", "crate::asserts", 2), // the assert! family is walked: its && counts
        ("Function", "crate::macros", 1),  // other macro bodies stay opaque
        ("Method", "crate::S::method", 2),
        ("Method", "crate::S::twin", 3), // two impl blocks share one node: 1 + 1 + 1
        ("Method", "crate::T::provided", 2),
        ("Test", "crate::it_works", 3),
        ("Function", "crate::inline::g", 2), // an inline module's fn is its own node
    ] {
        assert_cyclomatic(&result, kind, name, want);
    }
}

#[test]
fn trait_method_without_a_default_body_has_no_key() {
    let result = run(&[file("src/lib.rs", GOLDEN)]);
    assert_eq!(cyclomatic(&result, "Method", "crate::T::required"), None);
}

#[test]
fn nested_fn_items_are_not_nodes() {
    let result = run(&[file("src/lib.rs", GOLDEN)]);
    // The call `inner(true)` is unresolved (UnknownExternal), but no symbol node exists for it.
    let symbols = result["nodes"].as_array().unwrap().iter().filter(|n| {
        matches!(n["kind"].as_str(), Some("Function" | "Method" | "Test"))
            && n["qualifiedName"]
                .as_str()
                .is_some_and(|name| name.ends_with("inner"))
    });
    assert_eq!(
        symbols.count(),
        0,
        "a nested fn item must not become a node"
    );
}

#[test]
fn only_symbol_nodes_carry_cyclomatic_and_nothing_else_is_added() {
    let result = run(&[file("src/lib.rs", GOLDEN)]);
    for n in result["nodes"].as_array().unwrap() {
        let kind = n["kind"].as_str().unwrap();
        let attributes = n["attributes"].as_object().unwrap();
        match kind {
            "Function" | "Method" | "Test" => {
                for key in attributes.keys() {
                    assert_eq!(key, "cyclomatic", "{kind} {}", n["qualifiedName"]);
                }
            }
            "File" => assert_eq!(attributes.keys().collect::<Vec<_>>(), ["sourceHash"]),
            _ => assert!(
                !attributes.contains_key("cyclomatic"),
                "{kind} must not carry cyclomatic"
            ),
        }
    }
}

#[test]
fn the_analyzer_version_that_enters_the_fingerprint_moved() {
    let result = run(&[file("src/lib.rs", &["fn f() {}"])]);
    assert_eq!(result["worker"]["analyzerVersion"], "0.2.0");
    for evidence in result["evidence"].as_array().unwrap() {
        assert_eq!(evidence["analyzerVersion"], "0.2.0");
    }
}

#[test]
fn output_is_deterministic_across_file_order() {
    let a = file("src/lib.rs", GOLDEN);
    let b = file("src/other.rs", &["pub fn g(x: bool) { if x && x {} }"]);
    let first = run(&[
        FileEntry {
            path: a.path.clone(),
            content: a.content.clone(),
        },
        FileEntry {
            path: b.path.clone(),
            content: b.content.clone(),
        },
    ]);
    let second = run(&[b, a]);
    assert_eq!(first["nodes"], second["nodes"]);
}

fn big_body(statements: usize) -> FileEntry {
    raw(
        "src/lib.rs",
        format!("fn big(a: bool) {{\n{}}}\n", "if a {}\n".repeat(statements)),
    )
}

#[test]
fn cyclomatic_is_capped_at_one_hundred_thousand_without_a_diagnostic() {
    for (statements, want) in [(99_998, 99_999), (99_999, 100_000), (100_005, 100_000)] {
        let result = analyze(&json!("cap"), &[big_body(statements)], 0);
        assert_cyclomatic(&result, "Function", "crate::big", want);
        assert_eq!(result["diagnostics"], json!([]), "{statements} ifs");
        assert_eq!(result["warnings"], json!([]), "{statements} ifs");
        assert_eq!(result["status"], "ready");
    }
}

#[test]
fn counting_adds_no_recursion_beyond_the_existing_walk_deep_nesting() {
    // 1500 nested `if` blocks stay below the nesting guard (2000 brackets).
    let levels = 1_500;
    let source = format!(
        "fn deep(a: bool) {{\n{}{}}}\n",
        "if a {".repeat(levels),
        "}".repeat(levels)
    );
    let result = on_big_stack(move || analyze(&json!("deep"), &[raw("src/lib.rs", source)], 0));
    assert!(
        !has_diagnostic(&result, "PARSE_ERROR"),
        "{:?}",
        result["diagnostics"]
    );
    assert_cyclomatic(&result, "Function", "crate::deep", levels as u64 + 1);
}

#[test]
fn long_else_if_chains_and_match_arm_tables_are_counted() {
    let chain = format!(
        "fn chain(a: i32) -> i32 {{\n if a == 0 {{ 0 }}{} else {{ -1 }}\n}}\n",
        (1..20_000)
            .map(|i| format!(" else if a == {i} {{ {i} }}"))
            .collect::<String>()
    );
    let table = format!(
        "fn table(a: i32) -> i32 {{\n match a {{\n{} _ => 0,\n }}\n}}\n",
        (0..20_000)
            .map(|i| format!("  {i} => {},\n", i + 1))
            .collect::<String>()
    );
    let result = on_big_stack(move || {
        analyze(
            &json!("wide"),
            &[
                file("src/lib.rs", &["mod a;", "mod b;"]),
                raw("src/a.rs", chain),
                raw("src/b.rs", table),
            ],
            0,
        )
    });
    assert_cyclomatic(&result, "Function", "crate::a::chain", 20_001);
    assert_cyclomatic(&result, "Function", "crate::b::table", 20_001);
}
