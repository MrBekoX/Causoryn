fn helper() { println!("BIND crate::helper"); }
fn probe() {
    println!("CALLER crate::probe");
    let helper = || println!("BIND crate::probe::<closure helper>");
    helper();
}
fn main() { probe(); }
