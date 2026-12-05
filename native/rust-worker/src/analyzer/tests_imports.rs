//! Unit tests for IMPORTS facts (`mod x;`, `#[path]`, `use crate/self/super`, externals).

use serde_json::Value;

use super::tests_facts::{edge, edges_of, file, has_warning, run};
use super::FileEntry;

/* ------------------------------------ IMPORTS ------------------------------------ */

#[test]
fn mod_declarations_import_their_files_and_use_paths_map_to_module_files() {
    let result = run(&[
        file("src/lib.rs", &["mod a;", "mod dir;"]),
        file(
            "src/a.rs",
            &[
                "mod inner;",
                "use crate::dir::Thing;",
                "use super::dir;",
                "pub fn f() {}",
            ],
        ),
        file(
            "src/a/inner.rs",
            &["use super::f;", "use self::deep::X;", "mod deep;"],
        ),
        file("src/a/inner/deep.rs", &["pub struct X;"]),
        file("src/dir/mod.rs", &["pub struct Thing;"]),
    ]);
    for (from, to) in [
        ("src/lib.rs", "src/a.rs"),
        ("src/lib.rs", "src/dir/mod.rs"),
        ("src/a.rs", "src/a/inner.rs"),
        ("src/a.rs", "src/dir/mod.rs"),
        ("src/a/inner.rs", "src/a.rs"),
        ("src/a/inner.rs", "src/a/inner/deep.rs"),
    ] {
        let found = edge(&result, "IMPORTS", from, to)
            .unwrap_or_else(|| panic!("missing IMPORTS {from} -> {to}"));
        assert_eq!(found["resolution"], "verified", "{from} -> {to}");
        assert_eq!(found["from"]["kind"], "File");
        assert_eq!(found["to"]["kind"], "File");
        assert!(!found["evidence"].as_array().unwrap().is_empty());
    }
    assert_eq!(result["capabilities"]["importEdges"], true);
    assert!(edges_of(&result, "IMPORTS")
        .iter()
        .all(|e| e["from"] != e["to"]));
}

#[test]
fn use_of_an_undeclared_item_in_a_known_module_is_heuristic() {
    let result = run(&[
        file("src/lib.rs", &["mod a;", "mod b;"]),
        file("src/a.rs", &["pub use crate::b::Thing;"]),
        file("src/b.rs", &["macro_rules! m { () => {} }"]),
    ]);
    let found = edge(&result, "IMPORTS", "src/a.rs", "src/b.rs").expect("IMPORTS a -> b");
    assert_eq!(found["resolution"], "heuristic");
    assert!(found["ambiguity"].is_object());
}

#[test]
fn external_crates_and_missing_modules_are_explicit() {
    let result = run(&[file(
        "src/lib.rs",
        &[
            "mod missing;",
            "use std::collections::HashMap;",
            "use serde::Serialize;",
            "use crate::nope::X;",
        ],
    )]);
    let std = edge(&result, "IMPORTS", "src/lib.rs", "std").expect("std import");
    assert_eq!(std["resolution"], "heuristic");
    assert_eq!(std["to"]["kind"], "UnknownExternal");
    let serde = edge(&result, "IMPORTS", "src/lib.rs", "serde").expect("serde import");
    assert_eq!(serde["resolution"], "heuristic");
    let missing = edge(&result, "IMPORTS", "src/lib.rs", "crate::missing").expect("missing mod");
    assert_eq!(missing["resolution"], "unresolved");
    let nope = edge(&result, "IMPORTS", "src/lib.rs", "crate::nope::X").expect("unresolved use");
    assert_eq!(nope["resolution"], "unresolved");
    assert!(has_warning(&result, "IMPORTS unresolved"));
}

#[test]
fn path_attribute_is_honoured_inside_the_crate_root_and_skipped_when_it_escapes() {
    let result = run(&[
        file(
            "crate_a/src/lib.rs",
            &[
                "#[path = \"gen/real.rs\"]",
                "mod renamed;",
                "#[path = \"../outside.rs\"]",
                "mod escaped;",
                "#[path = \"/abs.rs\"]",
                "mod absolute;",
                "#[path = \"lib.rs\"]",
                "mod me;",
            ],
        ),
        file("crate_a/src/gen/real.rs", &["pub fn r() {}"]),
        file("crate_a/outside.rs", &["pub fn o() {}"]),
    ]);
    let ok = edge(
        &result,
        "IMPORTS",
        "crate_a/src/lib.rs",
        "crate_a/src/gen/real.rs",
    )
    .expect("#[path] inside the crate root");
    assert_eq!(ok["resolution"], "verified");
    assert!(edge(
        &result,
        "IMPORTS",
        "crate_a/src/lib.rs",
        "crate_a/outside.rs"
    )
    .is_none());
    assert!(has_warning(&result, "RUST_PATH_ATTR_SKIPPED"));
    assert!(edges_of(&result, "IMPORTS")
        .iter()
        .all(|e| e["from"] != e["to"]));
}

#[test]
fn ambiguous_mod_files_draw_no_edge_and_cycles_terminate() {
    let result = run(&[
        file("src/lib.rs", &["mod dup;", "mod a;"]),
        file("src/dup.rs", &[""]),
        file("src/dup/mod.rs", &[""]),
        file("src/a.rs", &["#[path = \"b.rs\"] mod b;"]),
        file("src/b.rs", &["#[path = \"a.rs\"] mod a2;"]),
    ]);
    assert!(edge(&result, "IMPORTS", "src/lib.rs", "src/dup.rs").is_none());
    assert!(edge(&result, "IMPORTS", "src/lib.rs", "src/dup/mod.rs").is_none());
    assert!(result["diagnostics"]
        .as_array()
        .unwrap()
        .iter()
        .any(|d| d["code"] == "MOD_FILE_AMBIGUOUS"));
    assert!(edge(&result, "IMPORTS", "src/a.rs", "src/b.rs").is_some());
}

#[test]
fn many_use_statements_merge_into_one_edge_with_bounded_evidence() {
    let mut lines: Vec<String> = vec!["mod other;".to_string()];
    for index in 0..3000 {
        lines.push(format!("use crate::other::Item{index};"));
    }
    let content = lines.join("\n");
    let result = run(&[
        FileEntry {
            path: "src/lib.rs".to_string(),
            content,
        },
        file("src/other.rs", &["pub struct Item0;"]),
    ]);
    let imports: Vec<&Value> = edges_of(&result, "IMPORTS")
        .into_iter()
        .filter(|e| e["to"]["qualifiedName"] == "src/other.rs")
        .collect();
    // verified (mod decl + Item0) and heuristic (undeclared items) are separate edges.
    assert_eq!(imports.len(), 2);
    // Evidence per edge is capped (first 8 spans) and the rationale states the total.
    for edge in &imports {
        assert!(edge["evidence"].as_array().unwrap().len() <= 8, "{edge:?}");
    }
    let heuristic = imports
        .iter()
        .find(|e| e["resolution"] == "heuristic")
        .expect("heuristic edge");
    assert_eq!(heuristic["evidence"].as_array().unwrap().len(), 8);
    assert!(heuristic["evidence"][0]["rationale"]
        .as_str()
        .unwrap()
        .contains("2999 declarations"));
}

#[test]
fn integration_test_roots_own_their_helper_modules_and_inline_path_attrs_follow_the_reference() {
    let result = run(&[
        file(
            "tests/api.rs",
            &[
                "mod common;",
                "use common::setup;",
                "use crate::common::setup as again;",
            ],
        ),
        file("tests/common/mod.rs", &["pub fn setup() {}"]),
        file(
            "src/lib.rs",
            &[
                "mod outer {",
                "    #[path = \"deep.rs\"]",
                "    mod inner;",
                "}",
            ],
        ),
        file("src/outer/deep.rs", &["pub fn d() {}"]),
    ]);
    let helper = edge(&result, "IMPORTS", "tests/api.rs", "tests/common/mod.rs").expect("common");
    assert_eq!(helper["resolution"], "verified");
    // `#[path]` inside an inline block of a mod-rs root is relative to `src/outer/`.
    let inner = edge(&result, "IMPORTS", "src/lib.rs", "src/outer/deep.rs").expect("inline path");
    assert_eq!(inner["resolution"], "verified");
}

#[test]
fn unresolved_warnings_are_capped_with_a_summary_line() {
    let lines: Vec<String> = (0..80).map(|i| format!("use crate::nope{i}::X;")).collect();
    let result = run(&[FileEntry {
        path: "src/lib.rs".to_string(),
        content: lines.join("\n"),
    }]);
    let warnings = result["warnings"].as_array().unwrap();
    assert_eq!(warnings.len(), 51, "50 listed warnings plus one summary");
    assert!(warnings[50]
        .as_str()
        .unwrap()
        .contains("30 further warnings"));
}

#[test]
fn dense_glob_and_use_files_stay_bounded_and_fall_back_to_name_matching() {
    let mut lines: Vec<String> = Vec::new();
    for i in 0..1000 {
        lines.push(format!("use crate::m{i}::*;"));
        lines.push(format!("use other{i}::Thing{i};"));
    }
    for i in 0..300 {
        lines.push(format!("pub trait T{i} {{}}"));
        lines.push(format!("pub struct S{i};"));
        lines.push(format!("impl T{i} for S{i} {{}}"));
    }
    let result = run(&[FileEntry {
        path: "src/lib.rs".to_string(),
        content: lines.join("\n"),
    }]);
    // Locally declared traits are found before any glob is consulted.
    let found = edge(&result, "IMPLEMENTS", "crate::S7", "crate::T7").expect("local impl");
    assert_eq!(found["resolution"], "verified");
    // With more globs than the scan limit the module is "blind": a name that no explicit
    // binding provides cannot be classified, so it stays unresolved (never guessed external).
    let blind = edge(&result, "IMPORTS", "src/lib.rs", "other999::Thing999").expect("blind import");
    assert_eq!(blind["resolution"], "unresolved");
}
