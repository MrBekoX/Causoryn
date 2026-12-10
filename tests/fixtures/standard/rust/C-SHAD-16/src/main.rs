fn helper() { println!("BIND crate::helper"); }
fn one() { println!("BIND crate::one"); }
fn probe(opt: Option<fn()>) {
    println!("CALLER crate::probe");
    let Some(helper) = opt else { return };
    helper();
}
fn main() { probe(Some(one)); }
