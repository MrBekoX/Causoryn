//! Review round 2 regressions (WP3-Rust): emission priority under the response budget, short
//! rationales, and the pre-parse nesting scan (linear time, no crash shapes, no false positives).

use std::time::{Duration, Instant};

use serde_json::{json, Value};

use super::nesting::exceeds_nesting;
use super::tests_facts::{edges_of, file, run};
use super::tests_limits::{has_diagnostic, on_big_stack, raw, size_of};
use super::{analyze_with, FileEntry};

/* ------------------------- emission priority under budget pressure ------------------------- */

/// `count` modules, each with workspace facts (IMPLEMENTS, IMPORTS, `mod`) and external ones
/// (std / serde imports, `impl Display`, `trait: Send`).
fn priority_workspace(count: usize) -> Vec<FileEntry> {
    let mut files = vec![];
    let mut lib = String::new();
    for n in 0..count {
        lib.push_str(&format!("mod m{n};\n"));
        let next = (n + 1) % count;
        files.push(raw(
            &format!("src/m{n}.rs"),
            format!(
                "use std::fmt;\nuse serde::Serialize;\nuse crate::m{next}::f{next};\npub trait T{n}: Send {{}}\npub struct S{n};\nimpl T{n} for S{n} {{}}\nimpl fmt::Display for S{n} {{}}\npub fn f{n}() {{ f{n}(); }}\n"
            ),
        ));
    }
    files.push(raw("src/lib.rs", lib));
    files
}

/// (facts that point into the workspace, facts that point at an UnknownExternal node).
fn fact_split(result: &Value) -> (usize, usize) {
    let (mut inside, mut outside) = (0, 0);
    for kind in ["IMPLEMENTS", "INHERITS", "IMPORTS"] {
        for edge in edges_of(result, kind) {
            if edge["to"]["kind"] == "UnknownExternal" {
                outside += 1;
            } else {
                inside += 1;
            }
        }
    }
    (inside, outside)
}

#[test]
fn workspace_facts_are_emitted_before_external_ones_under_budget_pressure() {
    let files = priority_workspace(80);
    let full = analyze_with(&json!("full"), &files, 0, usize::MAX);
    let (inside_full, outside_full) = fact_split(&full);
    assert!(inside_full > 0 && outside_full > 0);
    // Budgets from "no graph facts fit" up to "all fit" (the estimate tracks the real size).
    let without = analyze_with(&json!("none"), &files, 0, 0);
    assert_eq!(fact_split(&without), (0, 0));
    let (low, high) = (size_of(&without), size_of(&full));
    let mut partial_windows = 0;
    for step in 0..=30 {
        let budget = low + (high - low) * step / 30;
        let result = analyze_with(&json!("budget"), &files, 0, budget);
        let (inside, outside) = fact_split(&result);
        if outside > 0 {
            assert_eq!(
                inside, inside_full,
                "budget {budget}: an external fact was kept while a workspace fact was dropped"
            );
        }
        if inside == inside_full && outside < outside_full {
            partial_windows += 1;
        }
    }
    assert!(
        partial_windows > 0,
        "no budget kept every workspace fact and only part of the external ones"
    );
}

/* ------------------------------------ short rationales ------------------------------------ */

#[test]
fn graph_fact_rationales_stay_short() {
    let result = run(&[
        file(
            "src/lib.rs",
            &[
                "mod a;",
                "mod b;",
                "mod gone;",
                "use std::fmt;",
                "use serde::Serialize;",
                "use crate::nope::X;",
                "use crate::a::Missing;",
                "pub trait T: Send {}",
                "pub trait Sub: T {}",
                "pub struct S;",
                "impl T for S {}",
                "impl fmt::Display for S {}",
                "impl Dup for S {}",
                "impl Zzz for S {}",
                "pub fn f() {}",
                "#[test] fn t() { f(); }",
            ],
        ),
        file("src/a.rs", &["pub trait Dup {}"]),
        file("src/b.rs", &["pub trait Dup {}"]),
    ]);
    let mut seen = 0;
    for kind in ["IMPLEMENTS", "INHERITS", "IMPORTS", "TESTS"] {
        let edges = edges_of(&result, kind);
        assert!(!edges.is_empty(), "{kind}: no edge in the fixture");
        for edge in edges {
            for evidence in edge["evidence"].as_array().unwrap() {
                let rationale = evidence["rationale"].as_str().unwrap();
                assert!(
                    rationale.len() <= 110,
                    "{kind} rationale is {} chars: {rationale}",
                    rationale.len()
                );
                seen += 1;
            }
        }
    }
    assert!(seen >= 12, "fixture produced too few rationales: {seen}");
}

/* --------------------------------------- nesting scan --------------------------------------- */

#[test]
fn unterminated_raw_strings_are_scanned_in_linear_time() {
    // `r` + N `#` + `"` + junk never closes; the closing-delimiter test must not cost N per byte.
    let source = format!(
        "fn f() {{ let s = r{}\"{}",
        "#".repeat(20_000),
        "x".repeat(100_000)
    );
    let started = Instant::now();
    assert!(!exceeds_nesting(&source));
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_secs(2),
        "raw string scan took {elapsed:?}"
    );
}

#[test]
fn raw_strings_still_close_on_the_matching_hash_count() {
    let source = "fn f() { let s = r##\"a \"# { { { \"##; let t = r#\"{{{{\"#; }\n".repeat(2000);
    assert!(!exceeds_nesting(&source));
    let deep = format!(
        "fn f() {{ let s = r#\"{}\"#; }}{}",
        "{".repeat(5000),
        "{".repeat(2500)
    );
    assert!(exceeds_nesting(&deep), "braces after the raw string count");
}

/// Prefix chains that recurse once per link without any bracket (checked against the release
/// binary: 100 000 repeats overflow the stack of the 256 MiB worker thread).
const CHAIN_SHAPES: [(&str, &str); 7] = [
    ("fn f() { ", "return "),
    ("fn f() { let _ = ", "|a| "),
    ("fn f() { let _ = ", "|a: u8| "),
    ("fn f() { let _ = ", "move |a| "),
    ("type T = ", "fn() -> "),
    ("type T = ", "impl Fn() -> "),
    ("type T = ", "&'a "),
];

#[test]
fn token_chains_without_separators_are_rejected_before_parsing() {
    for (head, link) in CHAIN_SHAPES {
        let hostile = format!("{head}{}1; }}", link.repeat(100_000));
        assert!(
            exceeds_nesting(&hostile),
            "100000 x {link:?} must be rejected"
        );
        let modest = format!("{head}{}1; }}", link.repeat(2_000));
        assert!(!exceeds_nesting(&modest), "2000 x {link:?} is fine");
    }
}

#[test]
fn the_hostile_chains_end_in_a_diagnostic_not_an_abort() {
    for (head, link) in CHAIN_SHAPES {
        let source = format!("{head}{}1; }}", link.repeat(100_000));
        let result = on_big_stack(move || run(&[raw("src/lib.rs", source)]));
        assert!(has_diagnostic(&result, "PARSE_ERROR"), "{link:?}");
    }
}

#[test]
fn valid_code_with_many_comparisons_and_shifts_is_not_rejected() {
    let cases = [
        format!(
            "fn f(x: i32) -> i32 {{ match x {{ {}_ => 0 }} }}",
            "n if n < 5 => 1, ".repeat(2500)
        ),
        format!("fn f(a: u32) {{ let x = {}0; }}", "a << 1 | ".repeat(2500)),
        format!("fn f(a: i32) {{ {} }}", "if a < 1 {} ".repeat(3000)),
        format!(
            "fn f(a: i32) {{ let ok = {}false; }}",
            "a < 1 || ".repeat(2500)
        ),
        format!("fn f(a: u32) {{ let x = 1{}; }}", " << 1".repeat(5000)),
        format!("fn f(a: i32) {{ foo({}0); }}", "a < 1, ".repeat(5000)),
        format!(
            "fn f() {{ {} }}",
            "let _x: Vec<u8> = Vec::<u8>::new(); ".repeat(3000)
        ),
        format!(
            "fn f(a: i32) {{ let v = [{}]; }}",
            "(a < 1, a > 2), ".repeat(3000)
        ),
    ];
    for (index, source) in cases.iter().enumerate() {
        assert!(!exceeds_nesting(source), "case {index} was rejected");
    }
}

#[test]
fn nested_generics_are_still_rejected_in_every_spelling() {
    let cases = [
        format!("type T = {}u8{};", "Vec<".repeat(5000), ">".repeat(5000)),
        format!("type T = {}u8;", "Vec<".repeat(100_000)),
        format!("type T = {}u8;", "Foo<A, ".repeat(5000)),
        format!("type T = {}u8;", "Foo<A=".repeat(5000)),
        format!("type T = {}u8;", "Vec <".repeat(5000)),
        format!("type T = {}u8;", "Vec < ".repeat(50_000)),
        format!("type T = {}u8;", "Vec< ".repeat(5000)),
    ];
    for (index, source) in cases.iter().enumerate() {
        assert!(exceeds_nesting(source), "case {index} was not rejected");
    }
    let ok = format!("type T = {}u8{};", "Vec<".repeat(1990), ">".repeat(1990));
    assert!(!exceeds_nesting(&ok));
}
