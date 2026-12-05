//! Review round 3 regressions (WP3-Rust): candidate lists of ambiguous CALLS edges are capped,
//! so a popular name (`new`, `fmt`, `run`) cannot multiply the response by the workspace size.

use serde_json::Value;

use super::tests_facts::{edges_of, run};
use super::tests_limits::{raw, size_of};
use super::FileEntry;

const DEFINITIONS: usize = 400;
const CALLERS: usize = 50;

/// `DEFINITIONS` modules that each define `run` (free fn, also reachable as `util::run`) and a
/// `save` method, plus (optionally) `CALLERS` functions that call all three ambiguous names.
fn workspace(with_callers: bool) -> Vec<FileEntry> {
    let mut files: Vec<FileEntry> = (0..DEFINITIONS)
        .map(|n| {
            raw(
                &format!("src/d{n:03}/util.rs"),
                format!("pub fn run() {{}}\npub struct S{n};\nimpl S{n} {{ pub fn save(&self) {{}} }}\n"),
            )
        })
        .collect();
    if with_callers {
        let body: String = (0..CALLERS)
            .map(|k| format!("pub fn f{k}(x: &T) {{ run(); util::run(); x.save(); }}\n"))
            .collect();
        files.push(raw("src/caller.rs", body));
    }
    files
}

fn ambiguous_calls(result: &Value) -> Vec<&Value> {
    edges_of(result, "CALLS")
        .into_iter()
        .filter(|edge| edge["ambiguity"]["candidates"].is_array())
        .collect()
}

#[test]
fn ambiguous_call_candidate_lists_are_capped_and_state_the_total() {
    let with = run(&workspace(true));
    let without = run(&workspace(false));
    let calls = ambiguous_calls(&with);
    assert_eq!(
        calls.len(),
        CALLERS * 3,
        "one ambiguous edge per caller and name"
    );
    for edge in calls {
        assert_eq!(edge["resolution"], "unresolved");
        assert_eq!(
            edge["to"]["kind"], "UnknownExternal",
            "no edge to any candidate"
        );
        let candidates = edge["ambiguity"]["candidates"].as_array().unwrap();
        assert_eq!(candidates.len(), 20, "{edge}");
        let names: Vec<&str> = candidates.iter().map(|c| c.as_str().unwrap()).collect();
        let mut sorted = names.clone();
        sorted.sort_unstable();
        assert_eq!(names, sorted, "candidates are listed in sorted order");
        let reason = edge["ambiguity"]["reason"].as_str().unwrap();
        assert!(
            reason.contains("20 of 400 candidates shown"),
            "reason must state the total: {reason}"
        );
        let rationale = edge["evidence"][0]["rationale"].as_str().unwrap();
        assert!(
            rationale.contains("400"),
            "rationale must state the total: {rationale}"
        );
        assert!(
            rationale.len() < 400,
            "rationale too long: {}",
            rationale.len()
        );
    }
    // 150 ambiguous calls against 400 candidates each: the answer grows with the calls, not with
    // calls x candidates (uncapped, the 150 edges alone were over 8 MB).
    let growth = size_of(&with) - size_of(&without);
    assert!(growth < 700_000, "ambiguous calls added {growth} bytes");
}

#[test]
fn few_candidates_are_all_listed_without_a_cap_note() {
    let files = vec![
        raw("src/a.rs", "pub fn go() {}".to_string()),
        raw("src/b.rs", "pub fn go() {}".to_string()),
        raw("src/c.rs", "pub fn use_it() { go(); }".to_string()),
    ];
    let result = run(&files);
    let calls = ambiguous_calls(&result);
    assert_eq!(calls.len(), 1);
    assert_eq!(
        calls[0]["ambiguity"]["candidates"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    let reason = calls[0]["ambiguity"]["reason"].as_str().unwrap();
    assert!(
        !reason.contains("candidates shown"),
        "no cap note below the cap: {reason}"
    );
}
