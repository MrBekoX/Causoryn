#[cfg(test)]
mod tests {
    use rstest::rstest;
    #[rstest]
    #[case(1, 2)]
    #[case(2, 4)]
    fn double(#[case] a: i32, #[case] b: i32) { assert_eq!(a * 2, b); }
}
