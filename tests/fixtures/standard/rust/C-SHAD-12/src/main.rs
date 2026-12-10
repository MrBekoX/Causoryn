fn helper() { println!("BIND crate::helper"); }
#[cfg(test)]
mod tests {
    #[test]
    fn t() {
        println!("CALLER crate::tests::t");
        let helper = || println!("BIND crate::tests::t::<closure helper>");
        helper();
    }
}
fn main() {}
