//! Unit tests of the scoping, build-configuration, route-registration and test-collection rules
//! (PROTOCOL.md "Scoping", "Build configuration", "Routes", "Tests"). Every case is a form of the
//! Rust standard table (`tests/fixtures/standard/rust`) or a variant of it.

use serde_json::{json, Value};

use super::{analyze, FileEntry};

fn run(files: &[(&str, &str)]) -> Value {
    let files: Vec<FileEntry> = files
        .iter()
        .map(|(path, content)| FileEntry {
            path: (*path).to_string(),
            content: (*content).to_string(),
        })
        .collect();
    analyze(&json!("t"), &files, 0)
}

fn edges<'a>(result: &'a Value, kind: &str, from: &str) -> Vec<&'a Value> {
    result["edges"]
        .as_array()
        .expect("edges")
        .iter()
        .filter(|e| e["kind"] == kind && e["from"]["qualifiedName"] == from)
        .collect()
}

fn verified_targets(result: &Value, from: &str) -> Vec<String> {
    edges(result, "CALLS", from)
        .iter()
        .filter(|e| e["resolution"] == "verified")
        .map(|e| e["to"]["qualifiedName"].as_str().unwrap().to_string())
        .collect()
}

fn routes(result: &Value) -> Vec<(String, String, String)> {
    result["edges"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["kind"] == "ROUTES_TO")
        .map(|e| {
            (
                e["from"]["qualifiedName"].as_str().unwrap().to_string(),
                e["to"]["qualifiedName"].as_str().unwrap().to_string(),
                e["resolution"].as_str().unwrap().to_string(),
            )
        })
        .collect()
}

fn tests(result: &Value) -> Vec<String> {
    result["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|n| n["kind"] == "Test")
        .map(|n| n["qualifiedName"].as_str().unwrap().to_string())
        .collect()
}

fn warned(result: &Value, code: &str) -> bool {
    result["warnings"]
        .as_array()
        .unwrap()
        .iter()
        .any(|w| w.as_str().is_some_and(|w| w.starts_with(code)))
}

const HELPER: &str = "fn helper() {}\n";

#[test]
fn local_bindings_hide_the_module_fn() {
    let cases = [
        "let helper = || (); helper();",
        "fn inner() {} fn probe_in() { helper(); } fn helper() {} helper();",
        "match Some(f) { Some(helper) => helper(), None => {} }",
        "let g = |helper: fn()| helper(); g(f);",
        "if let Some(helper) = Some(f) { helper(); }",
        "use other::helper; helper();",
        "for helper in [f] { helper(); }",
        "let Some(helper) = Some(f) else { return; }; helper();",
        "while let Some(helper) = None::<fn()> { helper(); }",
    ];
    for (n, body) in cases.iter().enumerate() {
        let src = format!(
            "{HELPER}fn f() {{}}\nmod other {{ pub fn helper() {{}} }}\nfn probe() {{ {body} }}\n"
        );
        let result = run(&[("src/main.rs", &src)]);
        assert!(
            !verified_targets(&result, "crate::probe").contains(&"crate::helper".to_string()),
            "case {n}: {body}"
        );
    }
}

#[test]
fn a_binding_that_ended_keeps_the_module_fn_verified() {
    let src =
        format!("{HELPER}fn probe() {{ {{ let helper = || (); let _ = &helper; }} helper(); }}\n");
    let result = run(&[("src/main.rs", &src)]);
    assert_eq!(verified_targets(&result, "crate::probe"), ["crate::helper"]);
    let src =
        format!("{HELPER}fn probe() {{ let f = |x: u8| {{ let _ = x; helper(); }}; f(1); }}\n");
    let result = run(&[("src/main.rs", &src)]);
    assert_eq!(verified_targets(&result, "crate::probe"), ["crate::helper"]);
}

#[test]
fn type_parameter_paths_never_reach_a_workspace_type_of_that_name() {
    let src = "struct T;\nimpl T { fn make() {} }\ntrait Mk { fn make(); }\nfn probe<T: Mk>() { T::make(); }\n";
    let result = run(&[("src/main.rs", src)]);
    let calls = edges(&result, "CALLS", "crate::probe");
    assert!(calls
        .iter()
        .all(|e| e["to"]["qualifiedName"] != "crate::T::make"));
}

#[test]
fn cfg_gated_modules_impls_and_supertraits_are_never_verified() {
    let src = "trait Tr {}\ntrait A {}\nstruct S;\n#[cfg(windows)]\ntrait B: A {}\n#[cfg(feature = \"x\")]\nimpl Tr for S {}\n#[cfg(unix)]\n#[path = \"u.rs\"]\nmod sys;\n#[cfg(windows)]\n#[path = \"w.rs\"]\nmod sys;\nuse sys::f;\n";
    let result = run(&[
        ("src/main.rs", src),
        ("src/u.rs", "pub fn f() {}\n"),
        ("src/w.rs", "pub fn f() {}\n"),
    ]);
    for kind in ["INHERITS", "IMPLEMENTS", "IMPORTS"] {
        for e in result["edges"].as_array().unwrap() {
            if e["kind"] == kind {
                assert_ne!(e["resolution"], "verified", "{kind}: {e}");
            }
        }
    }
}

#[test]
fn exhaustive_cfg_alternatives_keep_the_call_verified() {
    let src = "#[cfg(unix)]\nfn helper() {}\n#[cfg(not(unix))]\nfn helper() {}\nfn probe() { helper(); }\n#[cfg(windows)]\nfn only() {}\nfn probe2() { only(); }\n";
    let result = run(&[("src/main.rs", src)]);
    assert_eq!(verified_targets(&result, "crate::probe"), ["crate::helper"]);
    assert!(verified_targets(&result, "crate::probe2").is_empty());
}

#[test]
fn a_generic_parameter_named_like_a_type_is_not_that_type() {
    let src = "trait Tr {}\ntrait Marker {}\nstruct T;\nstruct U;\nimpl Marker for U {}\nimpl<T: Marker> Tr for T {}\n";
    let result = run(&[("src/main.rs", src)]);
    assert!(edges(&result, "IMPLEMENTS", "crate::T").is_empty());
    let src = "trait Tr {}\nstruct T;\nimpl Tr for T {}\n";
    let result = run(&[("src/main.rs", src)]);
    assert_eq!(edges(&result, "IMPLEMENTS", "crate::T").len(), 1);
}

const ACTIX: &str = "use actix_web::{get, web, App};\n#[get(\"/p\")]\nasync fn p() {}\n";

#[test]
fn actix_scope_and_configure_prefixes_are_joined() {
    let src = format!(
        "{ACTIX}fn cfg(c: &mut web::ServiceConfig) {{ c.service(p); }}\nfn main() {{ let _ = App::new().service(web::scope(\"/api\").configure(cfg)).service(web::scope(\"/b\").service(p)); }}\n"
    );
    let mut got = routes(&run(&[("src/main.rs", &src)]));
    got.sort();
    assert_eq!(
        got,
        [
            ("GET /api/p".into(), "crate::p".into(), "verified".into()),
            ("GET /b/p".into(), "crate::p".into(), "verified".into()),
        ]
    );
}

#[test]
fn actix_scope_without_a_leading_slash_gets_one() {
    let src = format!(
        "{ACTIX}fn main() {{ let _ = App::new().service(web::scope(\"api\").service(p)); }}\n"
    );
    assert_eq!(routes(&run(&[("src/main.rs", &src)]))[0].0, "GET /api/p");
}

#[test]
fn an_unregistered_or_gated_handler_has_no_route() {
    let src = format!(
        "{ACTIX}#[get(\"/q\")]\nasync fn q() {{}}\n#[cfg(feature = \"x\")]\n#[get(\"/g\")]\nasync fn g() {{}}\nfn main() {{ let _ = App::new().service(p); }}\n"
    );
    let result = run(&[("src/main.rs", &src)]);
    let got = routes(&result);
    assert_eq!(got.len(), 1);
    assert_eq!(got[0].0, "GET /p");
    assert!(warned(&result, "RUST_ROUTE_NOT_REGISTERED"));
    assert!(warned(&result, "RUST_ROUTE_CFG_GATED"));
}

#[test]
fn a_private_configure_fn_that_nothing_applies_serves_nothing() {
    let src = format!(
        "{ACTIX}#[get(\"/hidden\")]\nasync fn hidden() {{}}\nfn unused(c: &mut web::ServiceConfig) {{ c.service(hidden); }}\nfn main() {{ let _ = App::new().service(p); }}\n"
    );
    let got = routes(&run(&[("src/main.rs", &src)]));
    assert_eq!(got.len(), 1);
    assert_eq!(got[0].0, "GET /p");
}

#[test]
fn without_any_registration_the_route_is_heuristic() {
    let got = routes(&run(&[("src/lib.rs", "#[get(\"/o\")]\nasync fn o() {}\n")]));
    assert_eq!(
        got,
        [("GET /o".into(), "crate::o".into(), "heuristic".into())]
    );
}

const ROCKET: &str = "#[macro_use] extern crate rocket;\n#[get(\"/p\")]\nfn p() {}\n#[get(\"/q?<a>&<b>\")]\nfn q(a: u8, b: u8) {}\n";

#[test]
fn rocket_mount_joins_the_base_and_drops_the_query() {
    let src = format!(
        "{ROCKET}fn main() {{ let _ = rocket::build().mount(\"/one\", routes![p, q]).mount(\"/two/\", routes![p]); }}\n"
    );
    let mut got = routes(&run(&[("src/main.rs", &src)]));
    got.sort();
    assert_eq!(
        got.iter().map(|r| r.0.as_str()).collect::<Vec<_>>(),
        ["GET /one/p", "GET /one/q", "GET /two/p"]
    );
    assert!(got.iter().all(|r| r.2 == "verified"));
}

#[test]
fn rocket_handler_never_mounted_has_no_route() {
    let src =
        format!("{ROCKET}fn main() {{ let _ = rocket::build().mount(\"/\", routes![p]); }}\n");
    let got = routes(&run(&[("src/main.rs", &src)]));
    assert_eq!(got.len(), 1);
    assert_eq!(got[0].0, "GET /p");
}

#[test]
fn a_non_literal_mount_base_gives_no_route_and_a_warning() {
    let src = format!("{ROCKET}fn main() {{ let base = \"/x\"; let _ = rocket::build().mount(base, routes![p]).mount(\"/ok\", routes![q]); }}\n");
    let result = run(&[("src/main.rs", &src)]);
    let got = routes(&result);
    assert_eq!(got.len(), 1, "{got:?}");
    assert_eq!(got[0].0, "GET /ok/q");
    assert!(warned(&result, "RUST_ROUTE_PREFIX_UNREADABLE"));
}

#[test]
fn a_non_literal_scope_or_unread_configure_gives_no_route_and_a_warning() {
    let src = format!(
        "{ACTIX}fn main() {{ let name = String::from(\"/a\"); let _ = App::new().service(web::scope(&name).service(p)); }}\n"
    );
    let result = run(&[("src/main.rs", &src)]);
    assert!(routes(&result).is_empty());
    assert!(warned(&result, "RUST_ROUTE_PREFIX_UNREADABLE"));
    // A public `configure` function that nothing in the request applies may be applied by a
    // crate outside it: its prefix is not read, so no partial path is claimed.
    let src = format!(
        "{ACTIX}pub fn cfg(c: &mut web::ServiceConfig) {{ c.service(p); }}\nfn main() {{ let _ = App::new(); }}\n"
    );
    let result = run(&[("src/main.rs", &src)]);
    assert!(routes(&result).is_empty());
    assert!(warned(&result, "RUST_ROUTE_PREFIX_UNREADABLE"));
}

#[test]
fn a_gated_registration_with_a_literal_prefix_stays_a_heuristic_route() {
    let src = format!(
        "{ACTIX}#[cfg(feature = \"x\")]\nfn main() {{ let _ = App::new().service(web::scope(\"/a\").service(p)); }}\n"
    );
    let got = routes(&run(&[("src/main.rs", &src)]));
    assert_eq!(
        got,
        [("GET /a/p".into(), "crate::p".into(), "heuristic".into())]
    );
}

#[test]
fn a_fact_that_holds_wherever_its_source_exists_stays_verified() {
    // Same gate on the caller and the callee (a feature-gated module): verified.
    let src = "#[cfg(feature = \"x\")]\nmod m {\n    pub fn a() {}\n    pub fn b() { a(); }\n}\n";
    let result = run(&[("src/main.rs", src)]);
    assert_eq!(verified_targets(&result, "crate::m::b"), ["crate::m::a"]);
    // A gated statement with the caller's own gate: verified; with another gate: capped.
    let src = "fn helper() {}\n#[cfg(feature = \"x\")]\nfn same() { #[cfg(feature = \"x\")] helper(); }\n#[cfg(feature = \"x\")]\nfn other() { #[cfg(feature = \"y\")] helper(); }\nfn plain() { #[cfg(feature = \"x\")] helper(); }\n";
    let result = run(&[("src/main.rs", src)]);
    assert_eq!(verified_targets(&result, "crate::same"), ["crate::helper"]);
    assert!(verified_targets(&result, "crate::other").is_empty());
    assert!(verified_targets(&result, "crate::plain").is_empty());
    // A gated callee reached from an ungated caller is capped; the reverse is verified.
    let src = "#[cfg(windows)]\nfn win() {}\nfn plain() {}\nfn up() { win(); }\n#[cfg(windows)]\nfn down() { plain(); }\n";
    let result = run(&[("src/main.rs", src)]);
    assert!(verified_targets(&result, "crate::up").is_empty());
    assert_eq!(verified_targets(&result, "crate::down"), ["crate::plain"]);
}

#[test]
fn a_gated_module_or_impl_is_capped_unless_its_source_has_the_gate() {
    let src = "#[cfg(windows)]\nmod win;\nmod all;\n";
    let result = run(&[
        ("src/main.rs", src),
        ("src/win.rs", "pub fn f() {}\n"),
        ("src/all.rs", "pub fn g() {}\n"),
    ]);
    let mut seen = 0;
    for e in result["edges"].as_array().unwrap() {
        if e["kind"] == "IMPORTS" && e["to"]["qualifiedName"] == "src/win.rs" {
            assert_ne!(e["resolution"], "verified", "{e}");
            seen += 1;
        }
        if e["kind"] == "IMPORTS" && e["to"]["qualifiedName"] == "src/all.rs" {
            assert_eq!(e["resolution"], "verified", "{e}");
            seen += 1;
        }
    }
    assert_eq!(seen, 2);
    let heritage = |src: &str| -> Vec<String> {
        let result = run(&[("src/main.rs", src)]);
        result["edges"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|e| e["kind"] == "IMPLEMENTS")
            .map(|e| e["resolution"].as_str().unwrap().to_string())
            .collect()
    };
    assert_eq!(
        heritage("trait Tr {}\nstruct S;\n#[cfg(feature = \"x\")]\nimpl Tr for S {}\n"),
        ["heuristic"]
    );
    assert_eq!(
        heritage("trait Tr {}\n#[cfg(feature = \"x\")]\nstruct S;\n#[cfg(feature = \"x\")]\nimpl Tr for S {}\n"),
        ["verified"]
    );
    // A gated trait implemented by an ungated type exists in fewer configurations than the type.
    assert_eq!(
        heritage("#[cfg(feature = \"x\")]\ntrait Tr {}\nstruct S;\nimpl Tr for S {}\n"),
        ["heuristic"]
    );
}

#[test]
fn file_level_cfg_is_a_gate_of_the_file_and_its_facts_stay_inside_it() {
    let result = run(&[
        ("src/main.rs", "#[cfg(feature = \"x\")]\nmod m;\n"),
        (
            "src/m.rs",
            "#![cfg(feature = \"x\")]\nfn a() {}\nfn b() { a(); }\n",
        ),
    ]);
    assert_eq!(verified_targets(&result, "crate::m::b"), ["crate::m::a"]);
    let imports: Vec<_> = edges(&result, "IMPORTS", "src/main.rs");
    assert!(!imports.is_empty());
    assert!(imports.iter().all(|e| e["resolution"] != "verified"));
}

#[test]
fn tests_the_runner_does_not_list_are_not_test_nodes() {
    let result = run(&[
        (
            "src/lib.rs",
            "#[cfg(test)]\nmod real { #[test] fn a() {} }\n#[test]\nfn takes(x: i32) { let _ = x; }\n#[cfg(feature = \"f\")]\nmod feat;\n#[cfg(test)]\nmod t {\n#[cfg(windows)]\n#[test]\nfn w() {}\n#[test]\nfn ok() {}\n}\n",
        ),
        ("src/orphan.rs", "#[test]\nfn lost() {}\n"),
        ("src/feat.rs", "#[test]\nfn off() {}\n"),
        ("examples/ex.rs", "#[test]\nfn in_example() {}\nfn main() {}\n"),
        ("tests/it.rs", "#[test]\nfn listed() {}\n"),
        ("tests/sub/helper.rs", "#[test]\nfn lost2() {}\n"),
    ]);
    let mut got = tests(&result);
    got.sort();
    assert_eq!(
        got,
        ["crate::real::a", "crate::t::ok", "crate::tests::it::listed"]
    );
    assert!(warned(&result, "RUST_TEST_NOT_COLLECTED"));
}
