fn helper() { println!("BIND crate::helper"); }
fn one() { println!("BIND crate::one"); }
fn probe() {
    println!("CALLER crate::probe");
    let run = |helper: fn()| helper();
    run(one);
}
fn main() { probe(); }
