#[cfg(test)]
mod tests {
    use test_case::test_case;
    #[test_case(1, 2; "one")]
    #[test_case(2, 4; "two")]
    fn double(a: i32, b: i32) { assert_eq!(a * 2, b); }
}
