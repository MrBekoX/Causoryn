pub fn setup() {
    #[test]
    fn inner() {}
}
#[cfg(test)]
mod tests { #[test] fn outer() {} }
