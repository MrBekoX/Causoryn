fn helper() { println!("BIND crate::helper"); }
fn one() { println!("BIND crate::one"); }
fn probe(x: Option<fn()>) {
    println!("CALLER crate::probe");
    match x { Some(helper) => helper(), None => {} }
}
fn main() { probe(Some(one)); }
