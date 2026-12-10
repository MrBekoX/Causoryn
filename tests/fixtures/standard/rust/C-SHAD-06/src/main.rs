fn helper() { println!("BIND crate::helper"); }
fn probe(opt: Option<fn()>) {
    println!("CALLER crate::probe");
    if let Some(helper) = opt { helper(); }
}
fn other() { println!("BIND crate::other"); }
fn main() { probe(Some(other)); }
