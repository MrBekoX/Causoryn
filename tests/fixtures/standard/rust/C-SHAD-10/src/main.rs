fn helper() { println!("BIND crate::helper"); }
fn probe() {
    println!("CALLER crate::probe");
    {
        fn helper() { println!("BIND crate::probe::<block>::helper"); }
        helper();
    }
}
fn main() { probe(); }
