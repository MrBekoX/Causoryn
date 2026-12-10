fn helper() { println!("BIND crate::helper"); }
fn one() { println!("BIND crate::one"); }
fn probe() {
    println!("CALLER crate::probe");
    let mut stack: Vec<fn()> = vec![one];
    while let Some(helper) = stack.pop() { helper(); }
}
fn main() { probe(); }
