#[cfg(test)]
mod tests {
    use proptest::prelude::*;
    proptest! {
        #[test]
        fn doubles(x in 0..100i32) { prop_assert_eq!(x * 2, x + x); }
    }
}
