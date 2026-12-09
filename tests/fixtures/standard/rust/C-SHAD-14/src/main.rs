fn helper() { println!("BIND crate::helper"); }
fn probe() {
    println!("CALLER crate::probe");
    helper();
    fn helper() { println!("BIND crate::probe::helper"); }
}
fn main() { probe(); }
