fn helper() { println!("BIND crate::helper"); }
macro_rules! twice { () => { helper(); } }
fn probe() { println!("CALLER crate::probe"); twice!(); }
fn main() { probe(); }
