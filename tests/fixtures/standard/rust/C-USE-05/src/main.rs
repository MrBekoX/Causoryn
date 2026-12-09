fn helper() { println!("BIND crate::helper"); }
fn main() {}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn t() { println!("CALLER crate::tests::t"); helper(); }
}
