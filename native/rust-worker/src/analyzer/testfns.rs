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
