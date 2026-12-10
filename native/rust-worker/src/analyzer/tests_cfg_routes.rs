//! Unit tests of `#[scope]` modules, registrations behind
//! statement-level gates, names bound by cfg-alternative `use` items, callers declared under
//! competing alternatives, block-level `use` in registrations, `configure` expansion cost, a bare
//! `scope(..)`, tuple services and deep test roots.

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

fn edges<'a>(result: &'a Value, kind: &str) -> Vec<&'a Value> {
    result["edges"]
        .as_array()
        .expect("edges")
        .iter()
        .filter(|e| e["kind"] == kind)
        .collect()
}

/// `(resolution, endpoint, handler)` of every route.
fn routes(result: &Value) -> Vec<(String, String, String)> {
    let mut out: Vec<_> = edges(result, "ROUTES_TO")
        .iter()
        .map(|e| {
            (
                e["resolution"].as_str().unwrap().to_string(),
                e["from"]["qualifiedName"].as_str().unwrap().to_string(),
                e["to"]["qualifiedName"].as_str().unwrap().to_string(),
            )
        })
        .collect();
    out.sort();
    out
}

fn route(resolution: &str, endpoint: &str, handler: &str) -> (String, String, String) {
    (resolution.into(), endpoint.into(), handler.into())
}

fn verified_calls(result: &Value, from: &str) -> Vec<String> {
    edges(result, "CALLS")
        .iter()
        .filter(|e| e["resolution"] == "verified" && e["from"]["qualifiedName"] == from)
        .map(|e| e["to"]["qualifiedName"].as_str().unwrap().to_string())
        .collect()
}

fn warned(result: &Value, code: &str) -> bool {
    result["warnings"]
        .as_array()
        .unwrap()
        .iter()
        .any(|w| w.as_str().is_some_and(|w| w.starts_with(code)))
}

const ACTIX: &str = "use actix_web::{get, web, App};\n#[get(\"/health\")]\nasync fn health() {}\n#[get(\"/m\")]\nasync fn metrics() {}\n";

#[test]
fn a_scope_attribute_prefixes_the_route_attributes_of_the_module_by_plain_concatenation() {
    let src = "use actix_web::{get, web, App};\n#[actix_web::scope(\"/api\")]\nmod api {\n    #[get(\"users\")]\n    pub async fn list() {}\n    pub mod inner {\n        #[get(\"/b\")]\n        pub async fn b() {}\n    }\n}\nfn main() { App::new().service(api::list).service(web::scope(\"/v1\").service(api::inner::b)); }\n";
    let result = run(&[("src/main.rs", src)]);
    assert_eq!(
        routes(&result),
        [
            route("verified", "GET /apiusers", "crate::api::list"),
            route("verified", "GET /v1/b", "crate::api::inner::b"),
        ]
    );
}

#[test]
fn a_scope_attribute_rewrites_only_the_bare_route_attributes() {
    // actix-web-codegen 4.6.0 `scope.rs`: `Path::is_ident` on the attribute (one segment, no
    // leading `::`, exact case) over the verbs, `route` and `ROUTE`.
    let src = "use actix_web::{get, route, routes, App};\nuse actix_web::get as GET;\nuse actix_web::route as ROUTE;\n#[actix_web::scope(\"/v1\")]\nmod v1 {\n    use actix_web::{get, route, routes};\n    #[get(\"/a\")]\n    pub async fn a() {}\n    #[actix_web::put(\"/b\")]\n    pub async fn b() {}\n    #[::actix_web::get(\"/c\")]\n    pub async fn c() {}\n    #[super::GET(\"/d\")]\n    pub async fn d() {}\n    #[super::ROUTE(\"/e\", method = \"GET\")]\n    pub async fn e() {}\n    #[actix_web::head(\"/f\")]\n    pub async fn f() {}\n    #[routes]\n    #[get(\"/g1\")]\n    #[post(\"/g2\")]\n    pub async fn g() {}\n    #[route(\"/h\", method = \"GET\")]\n    pub async fn h() {}\n}\nfn main() { App::new().service(v1::a).service(v1::b).service(v1::c).service(v1::d).service(v1::e).service(v1::f).service(v1::g).service(v1::h); }\n";
    let result = run(&[("src/main.rs", src)]);
    let got = routes(&result);
    for expected in [
        route("verified", "GET /v1/a", "crate::v1::a"),
        route("verified", "PUT /b", "crate::v1::b"),
        route("verified", "GET /c", "crate::v1::c"),
        route("verified", "GET /d", "crate::v1::d"),
        route("verified", "HEAD /f", "crate::v1::f"),
        route("verified", "GET /v1/g1", "crate::v1::g"),
        route("verified", "GET /v1/h", "crate::v1::h"),
    ] {
        assert!(got.contains(&expected), "{expected:?} in {got:?}");
    }
    // `super::ROUTE` is a path of two segments: not rewritten (only a bare `ROUTE` is).
    assert!(
        got.contains(&route("verified", "GET /e", "crate::v1::e")),
        "{got:?}"
    );
    assert!(
        got.iter().all(|r| r.0 == "verified" || r.0 == "heuristic"),
        "{got:?}"
    );
}

#[test]
fn a_scope_attribute_the_macro_rejects_gives_no_route() {
    for attr in ["\"/api/\"", "PREFIX"] {
        let src = format!("use actix_web::{{get, App}};\nconst PREFIX: &str = \"/api\";\n#[actix_web::scope({attr})]\nmod api {{\n    #[get(\"/u\")]\n    pub async fn list() {{}}\n}}\nfn main() {{ App::new().service(api::list); }}\n");
        let result = run(&[("src/main.rs", &src)]);
        assert!(routes(&result).is_empty(), "{attr}");
        assert!(warned(&result, "RUST_ROUTE_PREFIX_UNREADABLE"), "{attr}");
    }
}

#[test]
fn a_registration_behind_a_statement_level_gate_is_a_heuristic_route() {
    let bodies = [
        "cfg.service(health);\n#[cfg(feature = \"f\")]\ncfg.service(metrics);",
        "cfg.service(health);\nif cfg!(feature = \"f\") { cfg.service(metrics); }",
        "cfg.service(health);\nif cfg!(feature = \"f\") { } else { cfg.service(metrics); }",
        "cfg.service(health);\n#[cfg(feature = \"f\")]\n{ cfg.service(metrics); }",
        "cfg.service(health);\nmatch 1 {\n#[cfg(feature = \"f\")]\n1 => { cfg.service(metrics); }\n_ => {} }",
    ];
    for body in bodies {
        let src = format!("{ACTIX}fn config(cfg: &mut web::ServiceConfig) {{\n{body}\n}}\nfn main() {{ App::new().configure(config); }}\n");
        let result = run(&[("src/main.rs", &src)]);
        assert_eq!(
            routes(&result),
            [
                route("heuristic", "GET /m", "crate::metrics"),
                route("verified", "GET /health", "crate::health"),
            ],
            "{body}"
        );
    }
}

#[test]
fn a_rocket_mount_on_a_value_not_built_here_is_heuristic_and_a_local_root_is_not() {
    let head = "#[macro_use] extern crate rocket;\n#[get(\"/\")]\nfn index() {}\n#[get(\"/s\")]\nfn stats() {}\n";
    let rooted = format!("{head}fn build() -> rocket::Rocket<rocket::Build> {{\n    let r = rocket::build();\n    let r = r.mount(\"/\", routes![index]);\n    r.mount(\"/x\", routes![stats])\n}}\n");
    assert_eq!(
        routes(&run(&[("src/main.rs", &rooted)])),
        [
            route("verified", "GET /", "crate::index"),
            route("verified", "GET /x/s", "crate::stats"),
        ]
    );
    let param = format!("{head}fn stage(r: rocket::Rocket<rocket::Build>) -> rocket::Rocket<rocket::Build> {{ r.mount(\"/x\", routes![stats]) }}\nfn build() -> rocket::Rocket<rocket::Build> {{ stage(rocket::build().mount(\"/\", routes![index])) }}\n");
    assert_eq!(
        routes(&run(&[("src/main.rs", &param)])),
        [
            route("heuristic", "GET /x/s", "crate::stats"),
            route("verified", "GET /", "crate::index"),
        ]
    );
    let gated = format!("{head}fn build() -> rocket::Rocket<rocket::Build> {{\n    let r = rocket::build().mount(\"/\", routes![index]);\n    #[cfg(feature = \"f\")]\n    let r = r.mount(\"/x\", routes![stats]);\n    r\n}}\n");
    assert_eq!(
        routes(&run(&[("src/main.rs", &gated)])),
        [
            route("heuristic", "GET /x/s", "crate::stats"),
            route("verified", "GET /", "crate::index"),
        ]
    );
}

#[test]
fn a_name_bound_by_cfg_alternative_use_items_resolves_to_neither() {
    let mods = "mod x { pub struct T; }\nmod y { pub struct T; }\npub trait Tr {}\n";
    for uses in [
        "#[cfg(a)] use x::T;\n#[cfg(not(a))] use y::T;\n",
        "#[cfg(a)] use x::T as Alias;\n#[cfg(not(a))] use y::T as Alias;\n",
    ] {
        let name = if uses.contains("Alias") { "Alias" } else { "T" };
        let src = format!("{mods}{uses}impl Tr for {name} {{}}\n");
        let result = run(&[("src/main.rs", &src)]);
        assert!(
            edges(&result, "IMPLEMENTS")
                .iter()
                .all(|e| e["resolution"] != "verified"),
            "{uses}"
        );
    }
    // A single ungated `use` stays exact.
    let src = format!("{mods}use x::T;\nimpl Tr for T {{}}\n");
    let result = run(&[("src/main.rs", &src)]);
    let implements = edges(&result, "IMPLEMENTS");
    assert_eq!(implements.len(), 1);
    assert_eq!(implements[0]["resolution"], "verified");
}

#[test]
fn a_handler_bound_by_cfg_alternative_use_items_is_not_a_verified_route() {
    let src = "use actix_web::{get, web, App};\nmod v1 { use actix_web::get; #[get(\"/i\")] pub async fn items() {} }\nmod v2 { use actix_web::get; #[get(\"/v2/i\")] pub async fn items() {} }\n#[cfg(feature = \"f\")] use v2::items;\n#[cfg(not(feature = \"f\"))] use v1::items;\nfn config(cfg: &mut web::ServiceConfig) { cfg.service(items); }\nfn main() { App::new().configure(config); }\n";
    let result = run(&[("src/main.rs", src)]);
    assert!(routes(&result).iter().all(|r| r.0 != "verified"));
}

#[test]
fn calls_of_a_fn_declared_under_competing_alternatives_are_judged_per_declaration() {
    let pair = "#[cfg(a)]\nfn go() { fa(); shared(); }\n#[cfg(not(a))]\nfn go() { fb(); shared(); }\n#[cfg(a)]\nfn fa() {}\n#[cfg(not(a))]\nfn fb() {}\nfn shared() {}\n";
    let result = run(&[("src/main.rs", pair)]);
    assert_eq!(verified_calls(&result, "crate::go"), ["crate::shared"]);
    // One declaration makes the call: it exists only in that declaration's configurations.
    let one_sided = "#[cfg(a)]\nfn go() { common(); }\n#[cfg(not(a))]\nfn go() { common(); other(); }\nfn common() {}\nfn other() {}\n";
    let result = run(&[("src/main.rs", one_sided)]);
    assert_eq!(verified_calls(&result, "crate::go"), ["crate::common"]);
    // A single gated caller whose callee has the same gate keeps the call.
    let single =
        "#[cfg(feature = \"f\")]\nfn go() { inner(); }\n#[cfg(feature = \"f\")]\nfn inner() {}\n";
    let result = run(&[("src/main.rs", single)]);
    assert_eq!(verified_calls(&result, "crate::go"), ["crate::inner"]);
    // Competing modules: the call to a helper both declare stays verified.
    let modules = "#[cfg(a)]\nmod imp { pub fn f() { h(); } fn h() {} }\n#[cfg(not(a))]\nmod imp { pub fn f() { h(); } fn h() {} }\n";
    let result = run(&[("src/main.rs", modules)]);
    assert_eq!(verified_calls(&result, "crate::imp::f"), ["crate::imp::h"]);
}

#[test]
fn an_ungated_declaration_of_a_merged_caller_keeps_its_calls() {
    // An inherent `fmt` next to a feature-gated trait impl `fmt`: one node, but the inherent
    // declaration exists wherever the node does, so its call holds; the gated one stays capped.
    let src = "pub struct A;\nfn dec() {}\nfn only_gated() {}\nimpl A { pub fn fmt(&self) { dec(); } }\n#[cfg(feature = \"d\")]\nimpl std::fmt::Display for A {\n    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { only_gated(); Ok(()) }\n}\n";
    let result = run(&[("src/main.rs", src)]);
    assert_eq!(verified_calls(&result, "crate::A::fmt"), ["crate::dec"]);
    // Every declaration carries an extra gate: only the common call stays.
    let pair = "pub struct A;\nfn dec() {}\nfn only_gated() {}\n#[cfg(feature = \"a\")]\nimpl A { pub fn fmt(&self) { dec(); } }\n#[cfg(feature = \"b\")]\nimpl std::fmt::Display for A {\n    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { dec(); only_gated(); Ok(()) }\n}\n";
    let result = run(&[("src/main.rs", pair)]);
    assert_eq!(verified_calls(&result, "crate::A::fmt"), ["crate::dec"]);
}

#[test]
fn a_gate_on_a_statement_macro_a_field_or_any_expression_caps_the_calls_inside_it() {
    let g = "#[cfg(feature = \"f\")]";
    let ng = "#[cfg(not(feature = \"f\"))]";
    // A statement macro: the gate on `assert_eq!(..);` applies to its arguments.
    let src = format!(
        "fn a() {{ {g} assert_eq!(gated(), 1); {g} debug_assert!(gated2()); assert_ne!(plain(), 0); }}\nfn gated() -> u32 {{ 1 }}\nfn gated2() -> bool {{ true }}\nfn plain() -> u32 {{ 1 }}\n"
    );
    let result = run(&[("src/main.rs", &src)]);
    assert_eq!(verified_calls(&result, "crate::a"), ["crate::plain"]);
    // A struct-literal field (also in `Self {{ .. }}`) and a `return` / `break` pair.
    let src = format!(
        "struct S {{ x: u32, y: u32 }}\nimpl S {{ fn new() -> Self {{ Self {{ {g} x: fx(), {ng} x: fy(), y: fz() }} }} }}\nfn lit() -> S {{ S {{ {g} x: fx(), y: fz() }} }}\nfn ret() -> u32 {{ {g} return fx(); {ng} return fy(); }}\nfn brk() -> u32 {{ loop {{ {g} break fx(); {ng} break fy(); }} }}\nfn fx() -> u32 {{ 1 }}\nfn fy() -> u32 {{ 2 }}\nfn fz() -> u32 {{ 3 }}\n"
    );
    let result = run(&[("src/main.rs", &src)]);
    assert_eq!(verified_calls(&result, "crate::S::new"), ["crate::fz"]);
    assert_eq!(verified_calls(&result, "crate::lit"), ["crate::fz"]);
    assert!(verified_calls(&result, "crate::ret").is_empty());
    assert!(verified_calls(&result, "crate::brk").is_empty());
    // Array and tuple elements, a `let` initializer, a nested gate inside a gated block.
    let src = format!(
        "fn e() -> usize {{ let a: &[u32] = &[fz(), {g} fx()]; let t = (fz(), {g} fy()); {g} let _v = fx(); a.len() + t.0 as usize }}\nfn n() {{ {g} {{ {ng} fx(); fy(); }} fz(); }}\nfn fx() -> u32 {{ 1 }}\nfn fy() -> u32 {{ 2 }}\nfn fz() -> u32 {{ 3 }}\n"
    );
    let result = run(&[("src/main.rs", &src)]);
    assert_eq!(verified_calls(&result, "crate::e"), ["crate::fz"]);
    assert_eq!(verified_calls(&result, "crate::n"), ["crate::fz"]);
    // A `cfg_attr` that adds no `cfg` does not gate; the test edge follows the capped call.
    let src = format!(
        "fn c() {{ #[cfg_attr(feature = \"f\", allow(unused))] fz(); }}\nfn fz() -> u32 {{ 3 }}\n#[cfg(test)]\nmod tests {{ fn target() -> u32 {{ 1 }} fn other() -> u32 {{ 1 }}\n #[test]\n fn t() {{ assert_eq!(target(), 1); {g} assert_eq!(other(), 1); }} }}\n"
    );
    let result = run(&[("src/main.rs", &src)]);
    assert_eq!(verified_calls(&result, "crate::c"), ["crate::fz"]);
    let tests: Vec<_> = edges(&result, "TESTS")
        .iter()
        .filter(|e| e["resolution"] == "verified")
        .map(|e| e["to"]["qualifiedName"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(tests, ["crate::tests::target"]);
}

#[test]
fn a_gate_inside_a_route_handler_body_caps_its_calls_not_the_route() {
    let src = "use actix_web::{get, App, HttpServer};\n#[get(\"/x\")]\nasync fn h() -> String {\n    #[cfg(feature = \"f\")]\n    assert_eq!(gated(), 1);\n    plain();\n    String::new()\n}\nfn gated() -> u32 { 1 }\nfn plain() {}\nfn main() { App::new().service(h); }\n";
    let result = run(&[("src/main.rs", src)]);
    assert_eq!(verified_calls(&result, "crate::h"), ["crate::plain"]);
    assert_eq!(routes(&result), [route("verified", "GET /x", "crate::h")]);
}

#[test]
fn an_in_body_gate_in_one_declaration_does_not_make_the_other_declarations_call_common() {
    let g = "#[cfg(feature = \"f\")]";
    // Two declarations of one caller (unix / not(unix)): one makes the call only under a gated
    // `let`, a match arm, a struct field, an expression statement or a nested gate.
    let src = format!(
        "#[cfg(unix)] fn a() {{ {g} let _x = fx(); fz(); }}\n#[cfg(not(unix))] fn a() {{ let _x = fx(); fz(); }}\n\
#[cfg(unix)] fn b(n: u32) -> u32 {{ match n {{ {g} 0 => fx(), _ => fz() }} }}\n#[cfg(not(unix))] fn b(n: u32) -> u32 {{ match n {{ 0 => fx(), _ => fz() }} }}\n\
struct S {{ x: u32, {g} y: u32 }}\n#[cfg(unix)] fn c() -> u32 {{ let s = S {{ x: fz(), {g} y: fx() }}; s.x }}\n#[cfg(not(unix))] fn c() -> u32 {{ let s = S {{ x: fz(), y: fx() }}; s.x }}\n\
#[cfg(unix)] fn d() {{ {g} {{ #[cfg(unix)] fx(); }} fz(); }}\n#[cfg(not(unix))] fn d() {{ fx(); fz(); }}\n\
fn fx() -> u32 {{ 1 }}\nfn fz() -> u32 {{ 3 }}\n"
    );
    let result = run(&[("src/main.rs", &src)]);
    for caller in ["a", "b", "c", "d"] {
        assert_eq!(
            verified_calls(&result, &format!("crate::{caller}")),
            ["crate::fz"],
            "{caller}"
        );
    }
    // A body gate that is one of the declaration's own gates holds wherever it exists; a stricter
    // one does not; `cfg_attr` without a `cfg` is no gate.
    let src = "#[cfg(feature = \"f\")] fn s() { #[cfg(feature = \"f\")] fx(); }\n#[cfg(not(feature = \"f\"))] fn s() { fx(); }\n\
#[cfg(feature = \"f\")] fn t() { #[cfg(all(feature = \"f\", feature = \"g\"))] fx(); }\n#[cfg(not(feature = \"f\"))] fn t() { fx(); }\n\
#[cfg(feature = \"f\")] fn u() { #[cfg_attr(feature = \"g\", allow(unused))] fx(); }\n#[cfg(not(feature = \"f\"))] fn u() { fx(); }\n\
fn fx() -> u32 { 1 }\n";
    let result = run(&[("src/main.rs", src)]);
    assert_eq!(verified_calls(&result, "crate::s"), ["crate::fx"]);
    assert!(verified_calls(&result, "crate::t").is_empty());
    assert_eq!(verified_calls(&result, "crate::u"), ["crate::fx"]);
}

fn warning_of(result: &Value, name: &str) -> String {
    result["warnings"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|w| w.as_str())
        .find(|w| w.starts_with("RUST_TEST_NOT_COLLECTED") && w.contains(&format!("fn '{name}'")))
        .unwrap_or_else(|| panic!("no warning for {name}"))
        .to_string()
}

#[test]
fn a_test_attribute_with_arguments_names_the_macro_that_rewrites_the_fn() {
    let src = "#[test_case(3)]\n#[tokio::test]\nasync fn cased(x: u8) {}\n#[tokio::test]\n#[serial]\nasync fn serial(x: u8) {}\n#[test]\nfn lone(x: u8) {}\n#[tokio::test(flavor = \"multi_thread\")]\n#[ignore]\n#[should_panic]\nasync fn lone_async(x: u8) {}\n#[test]\n#[allow(unused)]\n#[cfg_attr(not(feature = \"f\"), inline)]\nfn lone_plain_attrs(x: u8) {}\n";
    let result = run(&[("src/lib.rs", src)]);
    let rewritten =
        "another attribute macro rewrites the fn; the tests it generates are not modelled";
    assert!(warning_of(&result, "cased").ends_with(rewritten));
    assert!(warning_of(&result, "serial").ends_with(rewritten));
    for lone in ["lone", "lone_async", "lone_plain_attrs"] {
        assert!(warning_of(&result, lone)
            .ends_with("a plain `#[test]` fn takes no arguments (rustc rejects it)"));
    }
    // No fact changes: every one of them stays a Function.
    assert!(result["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .all(|n| n["kind"] != "Test"));
}

#[test]
fn a_block_level_use_hides_the_module_handler_in_a_registration() {
    let src = "use actix_web::{get, web, App};\n#[get(\"/\")]\nasync fn index() {}\nmod admin {\n    use actix_web::get;\n    #[get(\"/a\")]\n    pub async fn index() {}\n}\nfn config(cfg: &mut web::ServiceConfig) {\n    use crate::admin::index;\n    cfg.service(index);\n}\nfn main() { App::new().configure(config); }\n";
    let result = run(&[("src/main.rs", src)]);
    assert!(
        routes(&result).iter().all(|r| r.0 != "verified"),
        "{:?}",
        routes(&result)
    );
    // The use ended with its block: the module handler is exact after it.
    let after = "use actix_web::{get, web, App};\n#[get(\"/\")]\nasync fn index() {}\nmod admin {\n    use actix_web::get;\n    #[get(\"/a\")]\n    pub async fn index() {}\n}\nfn config(cfg: &mut web::ServiceConfig) {\n    {\n        use crate::admin::*;\n    }\n    cfg.service(index);\n}\nfn main() { App::new().configure(config); }\n";
    let result = run(&[("src/main.rs", after)]);
    assert_eq!(
        routes(&result),
        [route("verified", "GET /", "crate::index")]
    );
}

#[test]
fn deep_configure_chains_are_expanded_once_per_function() {
    let mut src = String::from("use actix_web::{get, web, App};\n");
    for n in 0..40 {
        src.push_str(&format!("#[get(\"/h{n}\")]\nasync fn h{n}() {{}}\n"));
    }
    src.push_str("fn c0(cfg: &mut web::ServiceConfig) {\n");
    for n in 0..40 {
        src.push_str(&format!("    cfg.service(h{n});\n"));
    }
    src.push_str("}\n");
    for level in 1..=7 {
        src.push_str(&format!("fn c{level}(cfg: &mut web::ServiceConfig) {{\n"));
        for k in 0..8 {
            src.push_str(&format!(
                "    cfg.service(web::scope(\"/s{level}_{k}\").configure(c{}));\n",
                level - 1
            ));
        }
        src.push_str("}\n");
    }
    src.push_str("fn main() { App::new().configure(c7); }\n");
    let started = std::time::Instant::now();
    let result = run(&[("src/main.rs", &src)]);
    assert!(started.elapsed().as_secs() < 5, "{:?}", started.elapsed());
    assert!(edges(&result, "ROUTES_TO").len() <= 40 * 64);
}

#[test]
fn a_bare_scope_import_and_tuple_services_are_read() {
    let src = "use actix_web::web::scope;\nuse actix_web::{get, App};\n#[get(\"/a\")]\nasync fn a() {}\n#[get(\"/b\")]\nasync fn b() {}\n#[get(\"/c\")]\nasync fn c() {}\nfn main() { App::new().service(scope(\"/s\").service((a, b, scope(\"/t\").service(c)))); }\n";
    assert_eq!(
        routes(&run(&[("src/main.rs", src)])),
        [
            route("verified", "GET /s/a", "crate::a"),
            route("verified", "GET /s/b", "crate::b"),
            route("verified", "GET /s/t/c", "crate::c"),
        ]
    );
    // A `scope` that is not actix-web's (a local fn) is not read: no verified route.
    let local = "use actix_web::{get, web, App};\n#[get(\"/a\")]\nasync fn a() {}\nfn scope(p: &str) -> actix_web::Scope { web::scope(\"/other\") }\nfn main() { App::new().service(scope(\"/s\").service(a)); }\n";
    assert!(routes(&run(&[("src/main.rs", local)]))
        .iter()
        .all(|r| r.0 != "verified"));
}

#[test]
fn a_use_that_binds_the_called_name_under_its_own_gate_competes_with_the_fn() {
    let src = "mod sensor { pub fn read() {} }\n#[cfg(not(test))]\nuse crate::sensor::read;\n#[cfg(test)]\nfn read() {}\npub fn level() { read(); }\n";
    let result = run(&[("src/main.rs", src)]);
    assert!(verified_calls(&result, "crate::level").is_empty());
}

#[test]
fn a_root_two_levels_below_a_target_directory_is_not_a_cargo_target() {
    let result = run(&[
        ("src/lib.rs", "#[test]\nfn real() {}\n"),
        ("tests/ui/pass/main.rs", "#[test]\nfn deep() {}\n"),
        ("tests/sub/main.rs", "#[test]\nfn target() {}\n"),
        (
            "tests/fixtures/pkg/src/lib.rs",
            "#[test]\nfn fixture() {}\n",
        ),
    ]);
    let mut names: Vec<_> = result["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|n| n["kind"] == "Test")
        .map(|n| n["qualifiedName"].as_str().unwrap().to_string())
        .collect();
    names.sort();
    assert_eq!(names, ["crate::real", "crate::tests::sub::target"]);
    assert!(warned(&result, "RUST_TEST_NOT_COLLECTED"));
}

fn calls_of(result: &Value, from: &str) -> Vec<(String, String)> {
    edges(result, "CALLS")
        .iter()
        .filter(|e| e["from"]["qualifiedName"] == from)
        .map(|e| {
            (
                e["resolution"].as_str().unwrap().to_string(),
                e["to"]["qualifiedName"].as_str().unwrap().to_string(),
            )
        })
        .collect()
}

#[test]
fn a_qualified_self_call_is_never_a_bare_call_to_the_module_fn() {
    // `<X>::f()`, `<X as Trait>::f()`, `<[T]>::f()`, `<_>::f()`, one inside a macro argument and
    // one to a name that also exists as a fn of the module.
    let src = "fn deserialize(d: u8) -> u8 { d }\nfn new() -> u8 { 1 }\nfn to_vec() {}\nfn other() {}\n\
struct S;\nimpl S { fn new() -> S { S } }\ntrait Tr { fn other() {} }\n\
fn q1() { let _ = <S>::new(); }\nfn q2() { let _ = <u8 as Tr>::other(); }\nfn q3() { let _ = <[u8]>::to_vec(&[]); }\n\
fn q4(d: u8) -> u8 { <_>::deserialize(d) }\nfn q5(d: u8) { assert_eq!(<u8>::deserialize(d), 1); }\n\
fn q6<T: Tr>() { <T>::new(); <T as Tr>::other(); }\nfn plain() { new(); other(); }\n";
    let result = run(&[("src/main.rs", src)]);
    for caller in ["q1", "q2", "q3", "q4", "q5", "q6"] {
        assert!(
            verified_calls(&result, &format!("crate::{caller}")).is_empty(),
            "{caller}: {:?}",
            calls_of(&result, &format!("crate::{caller}"))
        );
    }
    // `<S>::new()` is the type-relative `S::new`, never the module's `new`.
    assert!(calls_of(&result, "crate::q1")
        .iter()
        .all(|(_, to)| to != "crate::new"));
    assert_eq!(verified_calls(&result, "crate::plain").len(), 2);
}

#[test]
fn a_trait_method_with_a_default_body_in_one_alternative_and_none_in_the_other_is_capped() {
    let src = "#[cfg(feature = \"a\")] trait Sink { fn flush(&self) { helper(); } }\n\
#[cfg(not(feature = \"a\"))] trait Sink { fn flush(&self); }\n\
trait Enc {\n    #[cfg(feature = \"a\")] fn seq(&self) { helper(); }\n    #[cfg(not(feature = \"a\"))] fn seq(&self);\n    fn both(&self) { helper(); }\n}\n\
trait Tm { #[cfg(unix)] fn tick(&self) { helper(); } #[cfg(not(unix))] fn tick(&self) { helper(); } }\n\
fn helper() {}\n";
    let result = run(&[("src/main.rs", src)]);
    for from in ["crate::Sink::flush", "crate::Enc::seq"] {
        assert!(verified_calls(&result, from).is_empty(), "{from}");
        assert_eq!(calls_of(&result, from).len(), 1, "{from} keeps its edge");
    }
    // The control: both alternatives have the body, and the ungated method is unaffected.
    assert_eq!(
        verified_calls(&result, "crate::Enc::both"),
        ["crate::helper"]
    );
    assert_eq!(
        verified_calls(&result, "crate::Tm::tick"),
        ["crate::helper"]
    );
}

#[test]
fn a_name_a_declaration_binds_locally_is_not_a_call_it_makes() {
    // Each first declaration binds `fx` (a nested fn, a block `use`, a parameter, a `let`
    // closure, a match arm, a `for` pattern, a closure parameter); the second calls the
    // module's `fx`. The call exists as the module's only in the second declaration.
    let bind = [
        "fn fx() -> u32 { 9 } fx();",
        "use other::fx; fx();",
        "fx();",
        "let fx = || 2; fx();",
        "match 1u32 { fx => { fx(); } }",
        "for fx in [|| 1] { fx(); }",
        "let _c = |fx: fn() -> u32| fx();",
    ];
    for (i, body) in bind.iter().enumerate() {
        let param = if i == 2 { "fx: fn() -> u32" } else { "" };
        let src = format!(
            "#[cfg(unix)] fn a({param}) {{ {body} }}\n#[cfg(not(unix))] fn a() {{ fx(); }}\nfn fx() -> u32 {{ 1 }}\n"
        );
        let result = run(&[("src/main.rs", &src)]);
        assert!(
            verified_calls(&result, "crate::a").is_empty(),
            "{body}: {:?}",
            calls_of(&result, "crate::a")
        );
    }
    // The control: no local binding, both declarations call the module's fn.
    let src =
        "#[cfg(unix)] fn a() { fx(); }\n#[cfg(not(unix))] fn a() { fx(); }\nfn fx() -> u32 { 1 }\n";
    let result = run(&[("src/main.rs", src)]);
    assert_eq!(verified_calls(&result, "crate::a"), ["crate::fx"]);
}

#[test]
fn a_qualified_self_path_is_no_registration_form() {
    // `<T>::scope("/p")` is not the imported `scope`, `<T>::h` is no handler path and
    // `<T>::cfg` no `configure` function: none of them yields a verified route.
    let src = "use actix_web::{get, web::scope, App};\nstruct T;\n#[get(\"/a\")]\nasync fn h() {}\n#[get(\"/b\")]\nasync fn g() {}\n\
fn cfg(c: &mut actix_web::web::ServiceConfig) { c.service(g); }\n\
fn main() {\n    App::new().service(<T>::scope(\"/p\").service(h));\n    App::new().service(<T as X>::h);\n    App::new().configure(<T>::cfg);\n}\n";
    let result = run(&[("src/main.rs", src)]);
    assert!(
        routes(&result).iter().all(|r| r.0 != "verified"),
        "{:?}",
        routes(&result)
    );
}
