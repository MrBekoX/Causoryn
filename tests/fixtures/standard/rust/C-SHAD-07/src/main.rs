fn helper() { println!("BIND crate::helper"); }
fn one() { println!("BIND crate::one"); }
fn probe() {
    println!("CALLER crate::probe");
    for helper in [one as fn()] { helper(); }
}
fn main() { probe(); }
