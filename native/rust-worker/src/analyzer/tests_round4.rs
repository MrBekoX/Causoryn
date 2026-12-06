//! Review round 4 regressions (WP3 integration): the token-run guard also covers separators
//! that sit inside brackets, angle brackets or closure parameter lists, and glob resolution
//! does work proportional to the globs it follows (not to all globs of the module).

use std::time::{Duration, Instant};

use super::nesting::exceeds_nesting;
use super::tests_facts::{edges_of, run};
use super::tests_limits::{has_diagnostic, on_big_stack, raw};
use super::FileEntry;

/// Chains that recurse once per link and carry a `,` at the same bracket depth as the chain
/// (inside a pair of brackets that closes again, an angle bracket or a closure parameter list),
/// so the separator must not restart the token run. Checked against the release binary:
/// 100 000 repeats overflow the stack of the worker thread.
///
/// Round 2 of the integration review added the shapes that defeated the first version of the
/// rule: a bit-or between links (`|a, b| x | `), a stray bit-or before the chain (`1 | |a, b|`,
/// which inverted a pipe-parity heuristic) and a spaced higher-ranked binder
/// (`for < 'a, 'b >`, which was counted as a comparison and so did not protect its comma).
const COMMA_SHAPES: [(&str, &str); 14] = [
    ("fn f() { let _ = ", "|a, b| x | "),
    ("fn f() { let _ = 1 | ", "|a, b| "),
    ("fn f() { let _ = a | ", "|a: u8, b: u8| "),
    ("type T = ", "for < 'a, 'b > fn() -> "),
    ("fn f() { let _ = ", "for < 'a, 'b > |x| "),
    ("type T = ", "fn(u8,) -> "),
    ("type T = ", "fn(u8, u8) -> "),
    ("type T = ", "impl Fn(u8,) -> "),
    ("type T = ", "for<'a, 'b> fn() -> "),
    ("fn f() { let _ = ", "|a,| "),
    ("fn f() { let _ = ", "|a: u8,| "),
    ("fn f() { let _ = ", "move |a,| "),
    ("fn f() { let _ = ", "|a, b| "),
    ("fn f() { let _ = ", "|a: u8, b: u8| "),
];

/// `head` + `count` links + a tail that makes the whole item well formed.
fn chain(head: &str, link: &str, count: usize) -> String {
    let tail = if head.starts_with("type") {
        "u8;"
    } else {
        "1; }"
    };
    format!("{head}{}{tail}", link.repeat(count))
}

#[test]
fn chains_with_separators_inside_brackets_are_rejected_before_parsing() {
    for (head, link) in COMMA_SHAPES {
        assert!(
            exceeds_nesting(&chain(head, link, 90_000)),
            "90000 x {link:?} must be rejected"
        );
        assert!(
            !exceeds_nesting(&chain(head, link, 1_000)),
            "1000 x {link:?} is fine"
        );
    }
}

#[test]
fn the_comma_chains_end_in_a_nesting_diagnostic_not_an_abort() {
    for (head, link) in COMMA_SHAPES {
        let source = chain(head, link, 90_000);
        let result = on_big_stack(move || run(&[raw("src/lib.rs", source)]));
        assert!(has_diagnostic(&result, "PARSE_ERROR"), "{link:?}");
        let message = result["diagnostics"][0]["message"].as_str().unwrap();
        assert!(
            message.contains("nesting limit exceeded"),
            "{link:?}: {message}"
        );
    }
}

#[test]
fn valid_code_with_commas_inside_brackets_and_closures_is_not_rejected() {
    let cases = [
        // Closures with several parameters, in a long array and in a long call.
        format!("fn f() {{ let v = [{}]; }}", "|a, b| a + b, ".repeat(3000)),
        format!("fn f() {{ g({}0); }}", "|a, b| a + b, ".repeat(3000)),
        format!("fn f() {{ let v = [{}]; }}", "|a,| a, ".repeat(3000)),
        // Bit flags: one `|` per element, so the pipes never pair up.
        format!("fn f() {{ let v = [{}]; }}", "A | B, ".repeat(5000)),
        // Argument lists, generics with several parameters, struct and tuple fields.
        format!("fn f() {{ g({}0); }}", "h(1, 2), ".repeat(5000)),
        format!("struct S {{ {} }}", "a: Map<K, V>, ".repeat(3000)),
        format!("fn f() {{ let v = [{}]; }}", "(1, 2), ".repeat(5000)),
        format!(
            "fn f(x: u8) {{ match x {{ {}_ => {{}} }} }}",
            "1 | 2 => g(1, 2), ".repeat(3000)
        ),
        // A long method chain with arguments (one run per statement, about 4 tokens a link).
        format!("fn f() {{ a{}; }}", ".b(1, 2)".repeat(3000)),
        format!("fn f() {{ {} }}", "let _x = |a, b| a + b; ".repeat(3000)),
        // A bit-or is a binary operator after an operand, so it opens no parameter list and the
        // commas after it still end the run: long arrays and argument lists with one bit-or.
        format!("pub const X: [u32; 1] = [A | B, {}];", "1, ".repeat(12_000)),
        format!("fn f() {{ g(a | b, {}0); }}", "1, ".repeat(12_000)),
        format!("fn f() {{ g(1 | 2 | 3, {}0); }}", "1, ".repeat(12_000)),
        // A flat table is bounded only by the file size: no comma-blind token limit.
        format!("pub const X: [u32; 1] = [{}];", "1, ".repeat(100_000)),
        // Closures in arrays and calls, `||` closures, `|=`, closures returning closures.
        format!("fn f() {{ let v = [{}]; }}", "|a| |b| a + b, ".repeat(3000)),
        format!("fn f() {{ let v = [{}]; }}", "|| 1, ".repeat(5000)),
        format!("fn f() {{ g({}0); }}", "move || 1, ".repeat(5000)),
        format!("fn f() {{ let v = [{}]; }}", "x | y, ".repeat(5000)),
        format!("fn f() {{ let mut a = 0; {} }}", "a |= 1; ".repeat(5000)),
        format!("fn f() {{ let v = [{}]; }}", "(a |= 1, 2), ".repeat(100)),
        // Or-patterns (leading `|` too) in match arms, `let` and `if let`.
        format!(
            "fn f(x: u8) {{ match x {{ {}_ => {{}} }} }}",
            "| 1 | 2 | 3 => g(1, 2), ".repeat(2000)
        ),
        format!(
            "fn f(x: u8) {{ {} }}",
            "if let Some(1) | None = x { g(1, 2); } ".repeat(2000)
        ),
        format!(
            "fn f(x: (u8, u8)) {{ {} }}",
            "let (A | B, c) = x; ".repeat(2000)
        ),
        format!("fn f() {{ let v = [{}]; }}", "(A | B, 1), ".repeat(5000)),
    ];
    for (index, source) in cases.iter().enumerate() {
        assert!(!exceeds_nesting(source), "case {index} was rejected");
    }
}

/// Closure chains whose links are separated by `{}` blocks: a block restarts the token run of
/// its level, so only the count of closures opened since the last `,` / `;` / `=>` bounds them.
/// On the release worker about 40 000 links overflow the stack (`|| {} | ` at 41 600).
const BLOCK_SHAPES: [&str; 9] = [
    "|| {} | ",
    "|a| {} | ",
    "|a, b| {} | ",
    "move || {} | ",
    "async || {} | ",
    "async move |a| {} | ",
    "|x| x {} | ",
    "|| {} || ",
    "|| loop {} + ",
];

#[test]
fn closure_chains_separated_by_blocks_are_rejected_before_parsing() {
    for link in BLOCK_SHAPES {
        let head = "fn f(x: u8) { let _ = ";
        assert!(
            exceeds_nesting(&chain(head, link, 45_000)),
            "45000 x {link:?} must be rejected"
        );
        assert!(
            exceeds_nesting(&chain(head, link, 2_500)),
            "2500 x {link:?} must be rejected"
        );
        assert!(
            !exceeds_nesting(&chain(head, link, 1_000)),
            "1000 x {link:?} is fine"
        );
        let source = chain(head, link, 45_000);
        let result = on_big_stack(move || run(&[raw("src/lib.rs", source)]));
        let message = result["diagnostics"][0]["message"].as_str().unwrap();
        assert!(
            message.contains("nesting limit exceeded"),
            "{link:?}: {message}"
        );
    }
}

#[test]
fn many_closures_that_are_separated_are_not_rejected() {
    let cases = [
        // Arrays and argument lists: a `,` ends the count.
        format!("fn f() {{ let v = [{}]; }}", "|| {}, ".repeat(10_000)),
        format!("fn f() {{ g({}0); }}", "|a| {{ a }}, ".repeat(10_000)),
        format!(
            "fn f() {{ g({}0); }}",
            "move |a, b| {{ a }}, ".repeat(5_000)
        ),
        // Iterator chains: every closure sits in its own pair of parentheses.
        format!(
            "fn f() {{ x{}; }}",
            ".map(|x| x).filter(|x| *x > 1)".repeat(3_000)
        ),
        format!("fn f() {{ x{}; }}", ".map(|x| {{ x }})".repeat(6_000)),
        // Match arms: `=>` ends the count, even without commas after block arms.
        format!(
            "fn f(x: u8) {{ match x {{ {}_ => {{}} }} }}",
            "1 => |a| {} 2 => || {} ".repeat(5_000)
        ),
        // Statement sequences: `;` ends the count.
        format!("fn f() {{ {} }}", "let f = || {}; ".repeat(10_000)),
        format!("fn f() {{ {} }}", "let f = |a, b| {}; ".repeat(10_000)),
        // Items in one module: closures in separate consts and statics.
        "const F: fn() = || {}; ".repeat(10_000),
    ];
    for (index, source) in cases.iter().enumerate() {
        assert!(!exceeds_nesting(source), "case {index} was rejected");
    }
}

#[test]
fn a_two_megabyte_run_of_less_than_signs_is_rejected_in_linear_time() {
    // `x<<<<...`: a run of `<` used to be rescanned from every byte (quadratic, about 2 s).
    let hostile = format!("x{}", "<".repeat(2_000_000));
    let started = Instant::now();
    assert!(exceeds_nesting(&hostile));
    let spaced = format!("fn f() {{ a {} b; }}", "< ".repeat(1_000_000));
    assert!(exceeds_nesting(&spaced));
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_secs(1),
        "scanning 4 MB of `<` took {elapsed:?}"
    );
}

#[test]
fn a_spaced_less_than_is_an_angle_bracket_after_for_or_before_a_lifetime() {
    // `a < b` and `c < 'x'` (a char) stay comparisons: counted against the loose bound only.
    let comparisons = format!("fn f() {{ let _ = {}1; }}", "a < b && ".repeat(3000));
    assert!(!exceeds_nesting(&comparisons));
    let chars = format!(
        "fn f(c: char) {{ let _ = {}false; }}",
        "c < 'x' && ".repeat(3000)
    );
    assert!(!exceeds_nesting(&chars));
    // 2,001 unclosed `for < 'a` / `X < 'a` binders are generic arguments, so they pass the
    // 2,000-level bound (loose comparisons would be allowed 10,000).
    let binders = format!("type T = {}u8;", "for < 'a ".repeat(2001));
    assert!(exceeds_nesting(&binders));
    let generics = format!("type T = {}u8;", "X < 'a, ".repeat(2001));
    assert!(exceeds_nesting(&generics));
    let loose = format!("type T = {}u8;", "X < Y ".repeat(2001));
    assert!(!exceeds_nesting(&loose));
}

/* ------------------------------- glob resolution is bounded ------------------------------- */

const GLOBS: usize = 3000;

/// One module with `GLOBS` glob imports plus the same number of uses and an `impl` that all
/// resolve through its globs, so every resolution query walks the module's glob list.
fn glob_hub() -> Vec<FileEntry> {
    let mut hub = String::new();
    for n in 0..GLOBS {
        hub.push_str(&format!("use elsewhere{n}::*;\n"));
    }
    for n in 0..GLOBS {
        hub.push_str(&format!("use missing{n}::item{n};\n"));
    }
    hub.push_str("pub trait Marker {}\npub struct Hub;\nimpl Marker for Hub {}\n");
    vec![
        raw("src/lib.rs", "mod hub;\npub use hub::Hub;\n".to_string()),
        raw("src/hub.rs", hub),
    ]
}

#[test]
fn a_module_with_thousands_of_globs_resolves_in_bounded_time() {
    let files = glob_hub();
    let started = Instant::now();
    let result = on_big_stack(move || run(&files));
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_secs(10),
        "resolving {GLOBS} globs took {elapsed:?}"
    );
    // The module is "blind" (too many globs to follow): its uses stay unresolved, not guessed.
    let imports = edges_of(&result, "IMPORTS");
    let unresolved = imports
        .iter()
        .filter(|edge| edge["resolution"] == "unresolved")
        .count();
    assert_eq!(unresolved, 2 * GLOBS, "{} IMPORTS edges", imports.len());
    // The trait declared in the module itself still resolves.
    assert_eq!(edges_of(&result, "IMPLEMENTS").len(), 1);
}
