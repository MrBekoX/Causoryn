//! Test function detection (attribute path match, CD2 label `Test`).

use syn::Attribute;

/// How a fn is marked as a test.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum TestAttr {
    /// Not a test.
    No,
    /// `#[test]`, `#[tokio::test]`, `#[async_std::test]`: the fn must take no arguments (the
    /// attribute expands to a fn item that the harness calls without any; `rustc` rejects a
    /// parameter list: "functions used as tests can not have any arguments").
    Plain,
    /// `#[rstest]`, `#[rstest::rstest]`: arguments are fixtures and cases.
    Rstest,
}

/// `#[test]`, `#[tokio::test]`, `#[async_std::test]`, `#[rstest]`, `#[rstest::rstest]`
/// (arguments such as `flavor = "..."` do not matter; only the attribute path does).
pub(super) fn test_attr(attrs: &[Attribute]) -> TestAttr {
    for attr in attrs {
        let segments: Vec<String> = attr
            .path()
            .segments
            .iter()
            .map(|segment| segment.ident.to_string())
            .collect();
        let parts: Vec<&str> = segments.iter().map(String::as_str).collect();
        match parts.as_slice() {
            ["test"] | ["tokio", "test"] | ["async_std", "test"] => return TestAttr::Plain,
            ["rstest"] | ["rstest", "rstest"] => return TestAttr::Rstest,
            _ => {}
        }
    }
    TestAttr::No
}

/// Attribute paths that leave the fn alone (compiler built-ins and the test attributes
/// themselves). Any other attribute that is not a tool attribute (`clippy::..`, `rustfmt::..`,
/// `rustc_..`) is a macro that may rewrite the fn: `test_case`, `test_matrix`, `rstest`,
/// `serial`, `tracing::instrument`, an in-house macro.
const INERT_ATTRIBUTES: [&str; 20] = [
    "test",
    "ignore",
    "should_panic",
    "cfg",
    "cfg_attr",
    "doc",
    "allow",
    "warn",
    "deny",
    "forbid",
    "expect",
    "inline",
    "cold",
    "must_use",
    "deprecated",
    "track_caller",
    "no_mangle",
    "export_name",
    "link_section",
    "automatically_derived",
];

/// True when the fn carries an attribute macro besides the plain test attributes: such a macro
/// rewrites the fn (it may turn the parameters into cases and generate the tests itself).
pub(super) fn has_other_attribute_macro(attrs: &[Attribute]) -> bool {
    attrs.iter().any(|attr| {
        let segments: Vec<String> = attr
            .path()
            .segments
            .iter()
            .map(|segment| segment.ident.to_string())
            .collect();
        let parts: Vec<&str> = segments.iter().map(String::as_str).collect();
        match parts.as_slice() {
            [one] => !INERT_ATTRIBUTES.contains(one) && !one.starts_with("rustc_"),
            ["tokio", "test"] | ["async_std", "test"] => false,
            ["clippy", ..] | ["rustfmt", ..] => false,
            _ => true,
        }
    })
}
