mod other { pub fn helper() { println!("BIND crate::other::helper"); } }
fn helper() { println!("BIND crate::helper"); }
fn probe() {
    println!("CALLER crate::probe");
    use other::helper;
    helper();
}
fn main() { probe(); }
