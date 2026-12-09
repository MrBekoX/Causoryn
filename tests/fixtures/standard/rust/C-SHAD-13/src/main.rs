fn main() {}
#[cfg(test)]
mod tests {
    fn helper() { println!("BIND crate::tests::helper"); }
    #[test]
    fn t() {
        println!("CALLER crate::tests::t");
        let helper = || println!("BIND crate::tests::t::<closure helper>");
        helper();
    }
}
