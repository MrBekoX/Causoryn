#[cfg(test)]
mod tests {
    use rstest::{fixture, rstest};
    #[fixture]
    fn base() -> i32 { 10 }
    #[rstest]
    fn adds(base: i32, #[values(1, 2)] n: i32) { assert!(base + n > 10); }
}
