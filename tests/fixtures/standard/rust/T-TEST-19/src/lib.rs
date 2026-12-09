#[cfg(test)]
mod tests {
    use rstest::rstest;
    #[rstest]
    #[case(1)]
    #[tokio::test]
    async fn runs(#[case] n: i32) { assert!(n > 0); }
}
