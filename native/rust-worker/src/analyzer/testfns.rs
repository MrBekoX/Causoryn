//! Test function detection (attribute path match, CD2 label `Test`).

use syn::Attribute;

/// `#[test]`, `#[tokio::test]`, `#[async_std::test]`, `#[rstest]`, `#[rstest::rstest]`
/// (arguments such as `flavor = "..."` do not matter; only the attribute path does).
pub(super) fn is_test_fn(attrs: &[Attribute]) -> bool {
    attrs.iter().any(|attr| {
        let segments: Vec<String> = attr
            .path()
            .segments
            .iter()
            .map(|segment| segment.ident.to_string())
            .collect();
        let parts: Vec<&str> = segments.iter().map(String::as_str).collect();
        matches!(
            parts.as_slice(),
            ["test"]
                | ["tokio", "test"]
                | ["async_std", "test"]
                | ["rstest"]
                | ["rstest", "rstest"]
        )
    })
}
