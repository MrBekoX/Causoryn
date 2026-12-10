trait Tr {}
fn main() {}
#[cfg(test)]
mod tests {
    use super::*;
    struct Mock;
    impl Tr for Mock {}
    fn need<T: Tr>() {}
    #[test]
    fn t() { need::<Mock>(); }
}
