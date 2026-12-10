fn helper() { println!("BIND crate::helper"); }
fn main() { helper(); }
#[cfg(test)]
mod tests {
    fn helper() { println!("BIND crate::tests::helper"); }
    #[test]
    fn t() { println!("CALLER crate::tests::t"); helper(); }
}
