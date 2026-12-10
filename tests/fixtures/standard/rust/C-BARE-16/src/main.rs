fn helper() { println!("BIND crate::helper"); }
fn probe() {
    println!("CALLER crate::probe");
    helper();
    let helper = 3;
    let _ = helper + 1;
}
fn main() { probe(); }
